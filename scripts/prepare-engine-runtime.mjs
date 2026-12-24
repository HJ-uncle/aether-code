import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertWindowsImageRuntimeFiles } from './image-runtime-files.mjs'
import { getEnginePruneRulesHash, shouldKeepEngineNodeModuleEntry } from './engine-prune-rules.mjs'
import { prepareWindowsToolchains } from './prepare-windows-toolchains.mjs'
import { withFsRetry } from './fs-retry.mjs'

const selfPath = fileURLToPath(import.meta.url)
const appRoot = resolve(dirname(selfPath), '..')
const tempParent = join(appRoot, '.e2e-tmp', 'toolchains')
const bundleCacheRoot = join(tempParent, 'cache')
const ARCHIVE_FILENAME = 'engine.tar.zst'
const BUNDLE_MANIFEST_FILENAME = 'engine-bundle.json'
const COMPRESSION_PROFILE = 'tar-zstd-level-9'

for (const directory of [dirname(tempParent), tempParent, bundleCacheRoot]) {
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error('Linked staging directory: ' + directory)
  mkdirSync(directory, { recursive: true })
}

const artifactPath = process.env.AETHER_ENGINE_TGZ ? realpathSync(resolve(process.env.AETHER_ENGINE_TGZ)) : ''
if (artifactPath && process.env.AETHER_ENGINE_SOURCE) throw new Error('[engine-runtime] AETHER_ENGINE_TGZ 与 AETHER_ENGINE_SOURCE 不能同时设置')

const stageParent = resolve(appRoot, 'resources', 'engine')
const target = join(stageParent, 'win32-x64')
const fail = message => { throw new Error(`[engine-runtime] ${message}`) }
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const sha256 = file => `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`

function assertChild(parent, child) {
  const suffix = relative(parent, child)
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) fail(`unsafe output path: ${child}`)
}

function run(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true, timeout: 180_000, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) fail(`${binary} failed (${result.status}): ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

function copyFile(source, destination) {
  if (lstatSync(source).isSymbolicLink()) fail(`symlinks are not packaged: ${source}`)
  mkdirSync(dirname(destination), { recursive: true })
  cpSync(source, destination)
}

function copyTree(source, destination, keep = () => true) {
  cpSync(source, destination, {
    recursive: true,
    filter(file) {
      const rel = relative(source, file)
      const stat = lstatSync(file)
      if (stat.isSymbolicLink()) fail(`symlinks are not packaged: ${file}`)
      // The packager drops empty Git placeholders. Leave them out of staging so the manifest still verifies every shipped file.
      if (rel.split(sep).at(-1) === '.gitkeep' && stat.isFile() && stat.size === 0) return false
      if (rel.split(sep).some(part => part === '.git' || part === '.env' || part.startsWith('.env.'))) return false
      return keep(file, rel, stat)
    }
  })
}

function platformAllows(values, current) {
  if (!values?.length) return true
  return !values.includes(`!${current}`) && (values.every(value => value.startsWith('!')) || values.includes(current))
}

function resolveLockfilePackageKey(lockPackages, parentKey, depName) {
  let current = parentKey
  while (current) {
    const candidate = `${current}/node_modules/${depName}`
    if (lockPackages[candidate]) return candidate
    const idx = current.lastIndexOf('/node_modules/')
    current = idx >= 0 ? current.slice(0, idx) : ''
  }
  const top = `node_modules/${depName}`
  return lockPackages[top] ? top : null
}

function resolveExternalDependencyClosure(lockPackages, externalDependencies, sourceRoot) {
  const visited = new Set()
  const queue = []
  for (const seed of externalDependencies) {
    const key = resolveLockfilePackageKey(lockPackages, '', seed)
    if (!key) fail(`bundle-manifest external dependency missing from lockfile: ${seed}`)
    if (!visited.has(key)) {
      visited.add(key)
      queue.push(key)
    }
  }
  while (queue.length > 0) {
    const key = queue.shift()
    const locked = lockPackages[key]
    if (!locked) continue
    if (locked.link) fail(`linked dependency is not reproducible: ${key}`)
    if (!platformAllows(locked.os, 'win32') || !platformAllows(locked.cpu, 'x64')) continue
    for (const dep of Object.keys(locked.dependencies ?? {})) {
      const target = resolveLockfilePackageKey(lockPackages, key, dep)
      if (!target) fail(`transitive dependency missing from lockfile: ${dep} (required by ${key})`)
      if (!visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
    for (const dep of Object.keys(locked.optionalDependencies ?? {})) {
      const target = resolveLockfilePackageKey(lockPackages, key, dep)
      if (!target) continue
      const targetLocked = lockPackages[target]
      if (!targetLocked || !platformAllows(targetLocked.os, 'win32') || !platformAllows(targetLocked.cpu, 'x64')) continue
      if (!existsSync(join(sourceRoot, target, 'package.json'))) continue
      if (!visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
    for (const dep of Object.keys(locked.peerDependencies ?? {})) {
      const target = resolveLockfilePackageKey(lockPackages, key, dep)
      if (!target) continue
      const targetLocked = lockPackages[target]
      if (!targetLocked || targetLocked.dev) continue
      if (!platformAllows(targetLocked.os, 'win32') || !platformAllows(targetLocked.cpu, 'x64')) continue
      if (!existsSync(join(sourceRoot, target, 'package.json'))) continue
      if (!visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
  }
  return [...visited].sort((a, b) => a.localeCompare(b))
}

function validateEngineBundleManifest(bundleManifest, buildManifest, sourceDistDir) {
  if (!bundleManifest || bundleManifest.schemaVersion !== 1 || bundleManifest.format !== 'bundle') {
    fail('Invalid engine bundle-manifest.json')
  }
  if (bundleManifest.buildId !== buildManifest.buildId) {
    fail(`Engine bundle-manifest buildId (${bundleManifest.buildId}) differs from build-manifest (${buildManifest.buildId})`)
  }
  if (bundleManifest.engineVersion !== buildManifest.version) {
    fail(`Engine bundle-manifest version (${bundleManifest.engineVersion}) differs from build-manifest (${buildManifest.version})`)
  }
  if (!Array.isArray(bundleManifest.externalDependencies) || bundleManifest.externalDependencies.length === 0) {
    fail('Engine bundle-manifest.json must declare non-empty externalDependencies')
  }
  if (!Array.isArray(bundleManifest.bundledDependencies)) {
    fail('Engine bundle-manifest.json must declare bundledDependencies')
  }
  if (!bundleManifest.entrypoints || typeof bundleManifest.entrypoints !== 'object') {
    fail('Engine bundle-manifest.json must declare entrypoints')
  }
  for (const [name, rel] of Object.entries(bundleManifest.entrypoints)) {
    if (typeof rel !== 'string' || !rel || rel.split('/').includes('..') || isAbsolute(rel)) {
      fail(`Invalid entrypoint in bundle-manifest.json: ${name} -> ${rel}`)
    }
    const full = join(sourceDistDir, rel)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size === 0) {
      fail(`Missing bundle entrypoint declared in bundle-manifest.json: ${rel}`)
    }
  }
}

function hashSkills(engineRoot, trackedSkills, isTgz) {
  const hash = createHash('sha256')
  const sorted = [...trackedSkills].sort((a, b) => a.localeCompare(b))
  for (const rel of sorted) {
    const full = isTgz ? join(engineRoot, 'SKILLs', rel) : join(engineRoot, rel)
    hash.update(rel.replaceAll('\\', '/')).update('\0')
    hash.update(readFileSync(full)).update('\0')
  }
  return `sha256:${hash.digest('hex')}`
}

function isBundleDirValid(dir, expectedCacheKey, expectedBuildId) {
  const manifestPath = join(dir, BUNDLE_MANIFEST_FILENAME)
  const archiveFile = join(dir, ARCHIVE_FILENAME)
  if (!existsSync(manifestPath) || !existsSync(archiveFile)) return null
  let bundle
  try { bundle = json(manifestPath) } catch { return null }
  if (bundle?.schemaVersion !== 1 || bundle?.platform !== 'win32-x64') return null
  if (bundle.cacheKey !== expectedCacheKey || bundle.buildId !== expectedBuildId) return null
  if (bundle.archive !== ARCHIVE_FILENAME) return null
  const stat = lstatSync(archiveFile, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size !== bundle.archiveBytes) return null
  if (sha256(archiveFile) !== bundle.archiveSha256) return null
  return bundle
}

function publishBundleDirectory(sourceDir, destinationDir) {
  assertChild(stageParent, destinationDir)
  mkdirSync(dirname(destinationDir), { recursive: true })
  const stagingOut = mkdtempSync(join(stageParent, '.publish-'))
  try {
    copyFileSync(join(sourceDir, ARCHIVE_FILENAME), join(stagingOut, ARCHIVE_FILENAME))
    copyFileSync(join(sourceDir, BUNDLE_MANIFEST_FILENAME), join(stagingOut, BUNDLE_MANIFEST_FILENAME))
    withFsRetry(() => {
      if (existsSync(destinationDir)) {
        assertChild(realpathSync(stageParent), realpathSync(destinationDir))
        rmSync(destinationDir, { recursive: true, force: true })
      }
      renameSync(stagingOut, destinationDir)
    })
  } catch (error) {
    if (existsSync(stagingOut)) rmSync(stagingOut, { recursive: true, force: true })
    throw error
  }
}

function saveBundleToCache(sourceDir, cacheKey) {
  const cacheDir = join(bundleCacheRoot, `engine-${cacheKey.replace('sha256:', '').slice(0, 16)}`)
  const tmpCache = mkdtempSync(join(bundleCacheRoot, '.engine-tmp-'))
  try {
    copyFileSync(join(sourceDir, ARCHIVE_FILENAME), join(tmpCache, ARCHIVE_FILENAME))
    copyFileSync(join(sourceDir, BUNDLE_MANIFEST_FILENAME), join(tmpCache, BUNDLE_MANIFEST_FILENAME))
    withFsRetry(() => {
      if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true })
      renameSync(tmpCache, cacheDir)
    })
  } catch {
    if (existsSync(tmpCache)) rmSync(tmpCache, { recursive: true, force: true })
  }
  // Retain at most 2 recent cached engine bundles so branch switching stays fast without disk bloat.
  const entries = readdirSync(bundleCacheRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('engine-'))
    .map(entry => {
      const full = join(bundleCacheRoot, entry.name)
      return { full, mtimeMs: lstatSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const stale of entries.slice(2)) {
    try { rmSync(stale.full, { recursive: true, force: true }) } catch { /* ignore best-effort GC */ }
  }
}

if (process.platform !== 'win32' || process.arch !== 'x64') fail('Run this Windows x64 preparation on Windows x64')
assertChild(stageParent, target)
for (const directory of [join(appRoot, '.e2e-tmp'), dirname(stageParent), stageParent, target]) {
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) fail(`staging path is a link: ${directory}`)
}

let extractedArtifactRoot = ''
let engineRoot
if (artifactPath) {
  if (!existsSync(artifactPath) || !lstatSync(artifactPath).isFile()) fail(`引擎 tgz 不存在：${artifactPath}`)
  extractedArtifactRoot = mkdtempSync(join(tempParent, 'engine-artifact-'))
  process.on('exit', () => {
    if (existsSync(extractedArtifactRoot)) {
      assertChild(realpathSync(tempParent), realpathSync(extractedArtifactRoot))
      rmSync(extractedArtifactRoot, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  // The release is an npm-style archive. Validate its member names before
  // extracting so a malformed artifact cannot write outside the temp directory.
  const entries = run('tar', ['-tzf', artifactPath], { maxBuffer: 128 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean)
  for (const entry of entries) {
    const normalized = entry.replaceAll('\\', '/')
    if (!normalized.startsWith('package/') || normalized.split('/').some(part => part === '..') || isAbsolute(normalized)) {
      fail(`引擎 tgz 包含不安全路径：${entry}`)
    }
  }
  run('tar', ['-xzf', artifactPath, '-C', extractedArtifactRoot])
  engineRoot = realpathSync(join(extractedArtifactRoot, 'package'))
} else {
  engineRoot = realpathSync(resolve(process.env.AETHER_ENGINE_SOURCE || join(appRoot, '..', 'ai-agent-engine')))
}

const pkg = json(join(engineRoot, 'package.json'))
const lockPath = join(engineRoot, 'package-lock.json')
const lock = artifactPath ? null : json(lockPath)
if (lock && (lock.lockfileVersion < 2 || !lock.packages)) fail('A package-lock v2/v3 and installed dependencies are required')

const distMode = (process.env.AETHER_ENGINE_DIST_MODE || 'auto').trim().toLowerCase()
if (!['auto', 'bundle', 'tsc'].includes(distMode)) {
  fail(`Invalid AETHER_ENGINE_DIST_MODE="${distMode}" (expected auto, bundle, or tsc)`)
}

// Auto-build the sibling engine before staging so every desktop package always ships fresh engine code.
if (!artifactPath && process.env.AETHER_SKIP_ENGINE_BUILD !== '1') {
  const buildScript = distMode === 'tsc'
    ? 'build'
    : (pkg.scripts?.['build:bundle'] ? 'build:bundle' : 'build')
  console.log(`[prepare:engine] Building engine (${buildScript}) in ${engineRoot}...`)
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const buildResult = spawnSync(npmCmd, ['run', buildScript], {
    cwd: engineRoot,
    stdio: 'inherit',
    windowsHide: true,
    shell: process.platform === 'win32',
    timeout: 600_000
  })
  if (buildResult.error) fail(`Failed to run engine ${buildScript}: ${buildResult.error.message}`)
  if (buildResult.status !== 0) fail(`Engine ${buildScript} failed with exit code ${buildResult.status}`)
}

let sourceDistRel = 'dist'
let distFormat = 'tsc'
if (artifactPath) {
  const hasTgzBundleManifest = existsSync(join(engineRoot, 'dist', 'runtime', 'bundle-manifest.json'))
  if (distMode === 'bundle' && !hasTgzBundleManifest) fail('AETHER_ENGINE_DIST_MODE=bundle requires dist/runtime/bundle-manifest.json inside TGZ')
  if (distMode === 'tsc' && hasTgzBundleManifest) fail('AETHER_ENGINE_DIST_MODE=tsc cannot be used with a bundled engine TGZ')
  distFormat = hasTgzBundleManifest ? 'bundle' : 'tsc'
} else {
  const hasDistBundle = existsSync(join(engineRoot, 'dist-bundle', 'runtime', 'bundle-manifest.json'))
  if (distMode === 'bundle') {
    if (!hasDistBundle) fail('AETHER_ENGINE_DIST_MODE=bundle requires dist-bundle/runtime/bundle-manifest.json; run npm run build:bundle in engine')
    sourceDistRel = 'dist-bundle'
    distFormat = 'bundle'
  } else if (distMode === 'auto' && hasDistBundle) {
    sourceDistRel = 'dist-bundle'
    distFormat = 'bundle'
  }
}

const sourceDistDir = join(engineRoot, sourceDistRel)
const manifestFile = join(sourceDistDir, 'runtime', 'build-manifest.json')
const manifest = json(manifestFile)
if (!/^sha256:[a-f0-9]{64}$/.test(manifest.buildId || '') || manifest.protocolVersion !== 1) fail('Invalid engine build manifest')
if (!artifactPath) {
  const { createBuildManifest } = await import(pathToFileURL(join(sourceDistDir, 'runtime/build-identity.js')).href)
  if (createBuildManifest(engineRoot).buildId !== manifest.buildId) fail('Engine source changed since its build. Build the engine before staging')
}

let engineBundleManifest = null
let engineBundleManifestSha256 = null
if (distFormat === 'bundle') {
  const engineBundleManifestPath = join(sourceDistDir, 'runtime', 'bundle-manifest.json')
  engineBundleManifest = json(engineBundleManifestPath)
  validateEngineBundleManifest(engineBundleManifest, manifest, sourceDistDir)
  engineBundleManifestSha256 = sha256(engineBundleManifestPath)
}

// Reject a missing platform binding before replacing the last usable staging directory.
assertWindowsImageRuntimeFiles(engineRoot, { distDir: sourceDistRel })

const toolchains = await prepareWindowsToolchains()
process.on('exit', toolchains.cleanup)
const nodeSource = toolchains.nodeBinary
const nodeInfo = JSON.parse(run(nodeSource, ['-p', 'JSON.stringify({node:process.versions.node,modules:process.versions.modules,napi:process.versions.napi,platform:process.platform,arch:process.arch,electron:process.versions.electron})']))
if (nodeInfo.platform !== 'win32' || nodeInfo.arch !== 'x64' || nodeInfo.electron || Number(nodeInfo.node.split('.')[0]) < 22) fail('A standalone Windows x64 Node >=22 is required')

const trackedSkills = artifactPath
  ? readdirSync(join(engineRoot, 'SKILLs'), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => relative(join(engineRoot, 'SKILLs'), join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  : run('git', ['-C', engineRoot, 'ls-files', '-z', '--', '.aether/skills']).split('\0').filter(Boolean)
if (!trackedSkills.some(file => file.endsWith('skills.config.json'))) fail('No bundled skills config found')

const lockSha256 = sha256(artifactPath || lockPath)
const pruneRuleHash = getEnginePruneRulesHash()
const skillsHash = hashSkills(engineRoot, trackedSkills, Boolean(artifactPath))
const engineBundleKey = `sha256:${createHash('sha256')
  .update(JSON.stringify({
    schemaVersion: 1,
    distFormat,
    bundleManifestSha256: engineBundleManifestSha256,
    buildId: manifest.buildId,
    engineVersion: manifest.version,
    lockSha256,
    skillsHash,
    pruneRuleHash,
    nodeVersion: nodeInfo.node,
    prepareHash: sha256(selfPath),
    verifyHash: sha256(join(appRoot, 'scripts', 'verify-engine-runtime.mjs')),
    imageHash: sha256(join(appRoot, 'scripts', 'image-runtime-files.mjs')),
    compression: COMPRESSION_PROFILE
  }))
  .digest('hex')}`

const forcePrepare = process.env.AETHER_FORCE_PREPARE === '1'
if (!forcePrepare) {
  const existingTargetBundle = isBundleDirValid(target, engineBundleKey, manifest.buildId)
  if (existingTargetBundle) {
    console.log(`[engine-runtime] Reusing cached engine bundle (${engineBundleKey.slice(0, 19)})`)
    console.log(JSON.stringify({ target, cached: 'target', ...existingTargetBundle }))
    process.exit(0)
  }
  const cachedDir = join(bundleCacheRoot, `engine-${engineBundleKey.replace('sha256:', '').slice(0, 16)}`)
  const existingCacheBundle = isBundleDirValid(cachedDir, engineBundleKey, manifest.buildId)
  if (existingCacheBundle) {
    publishBundleDirectory(cachedDir, target)
    console.log(`[engine-runtime] Restored engine bundle from cache (${engineBundleKey.slice(0, 19)})`)
    console.log(JSON.stringify({ target, cached: 'scratch', ...existingCacheBundle }))
    process.exit(0)
  }
}

// Stage, prune, verify, and compress inside tempParent so resources/engine/win32-x64 only receives the verified archive.
const stageWork = mkdtempSync(join(tempParent, 'engine-stage-'))
const stageDir = join(stageWork, 'tree')
const outDir = join(stageWork, 'out')
mkdirSync(stageDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

try {
  copyTree(sourceDistDir, join(stageDir, 'dist'), (_file, rel) =>
    !rel.split(sep).includes('__tests__') && !/\.(?:test|spec)\./.test(rel) && !/\.map$|\.d\.ts$/.test(rel))
  if (!artifactPath) copyFile(join(engineRoot, 'src/terminal/workspace-shell.mjs'), join(stageDir, 'dist/terminal/workspace-shell.mjs'))

  const dependencies = []
  const copiedPackages = new Set()
  function copyPackage(sourceRoot, packagePath, locked) {
    if (copiedPackages.has(packagePath)) return
    if (!packagePath.startsWith('node_modules/') || packagePath.split('/').includes('..')) fail(`invalid locked package path ${packagePath}`)
    const source = join(sourceRoot, packagePath)
    if (!platformAllows(locked.os, 'win32') || !platformAllows(locked.cpu, 'x64')) return
    if (!existsSync(join(source, 'package.json'))) {
      if (locked.optional) return
      fail(`required installed package missing: ${packagePath}`)
    }
    const installed = json(join(source, 'package.json'))
    if (installed.version !== locked.version) fail(`installed version differs from lock: ${packagePath}`)
    const destination = join(stageDir, packagePath)
    const relPkgRoot = packagePath.slice('node_modules/'.length)
    copyTree(source, destination, (_file, rel, stat) => {
      if (!rel) return true
      if (rel.split(sep).includes('node_modules')) return false
      const fullRel = `${relPkgRoot}/${rel.replaceAll('\\', '/')}`
      return shouldKeepEngineNodeModuleEntry(fullRel, stat.isDirectory())
    })
    copiedPackages.add(packagePath)
    dependencies.push({
      path: packagePath.replaceAll('\\', '/'),
      name: installed.name,
      version: installed.version,
      integrity: locked.integrity,
      license: installed.license
    })
  }

  if (artifactPath) {
    const bundledDependencies = join(engineRoot, 'node_modules')
    if (!existsSync(bundledDependencies)) fail('引擎 tgz 缺少 node_modules')
    copyTree(bundledDependencies, join(stageDir, 'node_modules'), (_file, rel, stat) => {
      if (!rel) return true
      return shouldKeepEngineNodeModuleEntry(rel, stat.isDirectory())
    })
  } else if (distFormat === 'bundle') {
    const closure = resolveExternalDependencyClosure(lock.packages, engineBundleManifest.externalDependencies, engineRoot)
    for (const packagePath of closure) {
      copyPackage(engineRoot, packagePath, lock.packages[packagePath])
    }
    console.log(`[engine-runtime] Bundle manifest closure pruned node_modules to ${dependencies.length} packages (${engineBundleManifest.externalDependencies.length} external roots, ${engineBundleManifest.bundledDependencies.length} bundled deps dropped)`)
  } else {
    for (const [packagePath, locked] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
      if (!packagePath || locked.dev) continue
      if (locked.link) fail(`linked dependency is not reproducible: ${packagePath}`)
      copyPackage(engineRoot, packagePath, locked)
    }
  }

  // codegraph's Windows bundle carries its own production dependencies inside lib/node_modules;
  // they are deliberately absent from the root lockfile and must travel with that native package.
  const codegraphBundleDeps = join(engineRoot, 'node_modules/@colbymchenry/codegraph-win32-x64/lib/node_modules')
  if (existsSync(codegraphBundleDeps) && existsSync(join(stageDir, 'node_modules/@colbymchenry/codegraph-win32-x64/package.json'))) {
    copyTree(codegraphBundleDeps, join(stageDir, 'node_modules/@colbymchenry/codegraph-win32-x64/lib/node_modules'), (_file, rel, stat) => {
      if (!rel) return true
      const fullRel = `@colbymchenry/codegraph-win32-x64/lib/node_modules/${rel.replaceAll('\\', '/')}`
      return shouldKeepEngineNodeModuleEntry(fullRel, stat.isDirectory())
    })
  }

  // TypeScript is required by engine diagnostics and decoupled LSP fallbackPath.
  if (!artifactPath) copyPackage(engineRoot, 'node_modules/typescript', lock.packages['node_modules/typescript'])
  const declaredDependencyNames = distFormat === 'bundle'
    ? [...new Set([...engineBundleManifest.externalDependencies, 'typescript'])].sort((a, b) => a.localeCompare(b))
    : [...new Set([...Object.keys(pkg.dependencies ?? {}), 'typescript'])].sort((a, b) => a.localeCompare(b))
  const runtimeDependencies = Object.fromEntries(
    declaredDependencyNames.map(name => [name, json(join(stageDir, 'node_modules', name, 'package.json')).version])
  )
  writeFileSync(
    join(stageDir, 'package.json'),
    JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module', private: true, dependencies: runtimeDependencies }, null, 2) + '\n'
  )

  // Verify guarded node-pty patch AFTER pruning so protected files (including typings/node-pty.d.ts) stay byte-exact.
  const patchScript = join(engineRoot, 'scripts', 'apply-node-pty-patch.mjs')
  if (!existsSync(patchScript)) fail('引擎制品缺少 node-pty patch guard')
  const stagedPty = join(stageDir, 'node_modules/node-pty')
  if (!existsSync(join(stagedPty, 'package.json'))) fail('引擎制品缺少 node-pty')
  const patchCheck = run(nodeSource, [patchScript, '--package-dir', stagedPty, '--check'], { cwd: stageDir })
  console.log(`[engine-runtime] node-pty patch verified: ${patchCheck}`)

  if (artifactPath) copyTree(join(engineRoot, 'SKILLs'), join(stageDir, 'SKILLs'))
  else for (const file of trackedSkills) copyFile(join(engineRoot, file), join(stageDir, 'SKILLs', relative('.aether/skills', file)))
  copyFile(join(appRoot, 'scripts', 'verify-engine-runtime.mjs'), join(stageDir, 'verify-runtime.mjs'))
  copyFile(join(appRoot, 'scripts', 'image-runtime-files.mjs'), join(stageDir, 'image-runtime-files.mjs'))

  const files = []
  function stableStat(file) {
    let last
    for (let attempt = 0; attempt < 200; attempt++) {
      try { return lstatSync(file) } catch (error) { last = error; if (error?.code !== 'ENOENT') throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50) }
    }
    throw last
  }
  function inventory(directory) {
    for (const item of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(directory, item.name)
      if (item.isDirectory()) inventory(full)
      else {
        const stat = stableStat(full)
        files.push({ path: relative(stageDir, full).replaceAll('\\', '/'), bytes: stat.size, sha256: sha256(full) })
      }
    }
  }
  inventory(stageDir)
  const unpackedBytes = files.reduce((total, item) => total + item.bytes, 0)
  const skillCount = trackedSkills.filter(file => file.endsWith('SKILL.md')).length
  const stageManifestPath = join(stageDir, 'stage-manifest.json')
  writeFileSync(
    stageManifestPath,
    JSON.stringify({
      schemaVersion: 1,
      platform: 'win32-x64',
      distFormat,
      ...(engineBundleManifestSha256 ? { bundleManifestSha256: engineBundleManifestSha256 } : {}),
      buildId: manifest.buildId,
      engineVersion: manifest.version,
      node: nodeInfo,
      lockSha256,
      pruneRuleHash,
      dependencies,
      skillCount,
      files
    }, null, 2) + '\n'
  )

  // Smoke-verify the pruned engine tree using decoupled toolchain Node + TLS before compressing.
  const verifyArgs = [
    join(stageDir, 'verify-runtime.mjs'),
    '--node', nodeSource,
    '--tls', toolchains.tlsCli,
    ...(!artifactPath ? ['--probe-source-image-decoder'] : [])
  ]
  console.log(run(nodeSource, verifyArgs, {
    cwd: stageDir,
    env: { SystemRoot: process.env.SystemRoot, TEMP: tempParent, TMP: tempParent, PATH: toolchains.nodeDir }
  }))

  // Release signing gate: verify all staged Windows native helpers carry approved Authenticode signatures
  // and match bundle-manifest.json digests before sealing engine.tar.zst.
  const requireSignedNativeHelpers = process.env.AETHER_REQUIRE_SIGNED_NATIVE_HELPERS === '1'
  const signedNativeAssets = distFormat === 'bundle' && engineBundleManifest?.nativeAssets?.signed === true
  if (requireSignedNativeHelpers && !signedNativeAssets) {
    fail('正式发行要求引擎原生辅助程序均已完成代码签名（bundle-manifest.json nativeAssets.signed !== true）')
  }
  if (requireSignedNativeHelpers || (signedNativeAssets && process.env.AETHER_WIN_SIGNTOOL && process.env.AETHER_WIN_SIGN_THUMBPRINT && process.env.AETHER_WIN_SIGN_SUBJECT)) {
    const { default: windowsRelease } = await import('./sign-windows-release.cjs')
    const signOpts = windowsRelease.signingOptions()
    if (engineBundleManifest.nativeAssets.publisher?.thumbprint !== signOpts.thumbprint ||
        engineBundleManifest.nativeAssets.publisher?.subject !== signOpts.subject) {
      fail('引擎原生辅助程序的签名证书信息与当前发行配置不一致')
    }
    for (const helper of windowsRelease.nativeEngineHelpers) {
      const stagedHelper = join(stageDir, 'dist', ...helper.relExe.split('/'))
      const expectedDigest = engineBundleManifest.nativeAssets.files?.[helper.relExe]?.sha256
      if (!expectedDigest) fail(`bundle-manifest.json 缺少原生辅助程序摘要：${helper.relExe}`)
      windowsRelease.runVerification('File', ['-Artifact', stagedHelper, '-ExpectedInstallerSha256', expectedDigest])
    }
    console.log(`[engine-runtime] Verified Authenticode signatures for ${windowsRelease.nativeEngineHelpers.length} Windows native helpers`)
  }

  // Compress the verified engine tree into a single Zstd tar archive.
  const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
  const archiveOut = join(outDir, ARCHIVE_FILENAME)
  run(tar, ['-cf', archiveOut, '--zstd', '--options', 'zstd:compression-level=9,zstd:threads=0', '-C', stageDir, '.'], { timeout: 300_000 })
  const archiveStat = lstatSync(archiveOut)
  if (!archiveStat.isFile() || archiveStat.size <= 0) fail('Failed to create engine.tar.zst archive')
  const archiveSha256 = sha256(archiveOut)

  // Count archived file entries (including stage-manifest.json itself).
  const archivedFileCount = files.length + 1
  const stageManifestBytes = lstatSync(stageManifestPath).size
  const bundleManifest = {
    schemaVersion: 1,
    platform: 'win32-x64',
    distFormat,
    ...(engineBundleManifestSha256 ? { bundleManifestSha256: engineBundleManifestSha256 } : {}),
    buildId: manifest.buildId,
    engineVersion: manifest.version,
    archive: ARCHIVE_FILENAME,
    archiveBytes: archiveStat.size,
    archiveSha256,
    fileCount: archivedFileCount,
    unpackedBytes: unpackedBytes + stageManifestBytes,
    skillCount,
    nodeVersion: nodeInfo.node,
    pruneRuleHash,
    cacheKey: engineBundleKey
  }
  writeFileSync(join(outDir, BUNDLE_MANIFEST_FILENAME), JSON.stringify(bundleManifest, null, 2) + '\n')

  publishBundleDirectory(outDir, target)
  saveBundleToCache(outDir, engineBundleKey)
  console.log(JSON.stringify({ target, cached: false, packages: dependencies.length, ...bundleManifest }))
} finally {
  if (existsSync(stageWork)) {
    assertChild(realpathSync(tempParent), realpathSync(stageWork))
    try { withFsRetry(() => rmSync(stageWork, { recursive: true, force: true })) } catch { /* leave scratch cleanup best-effort */ }
  }
}
