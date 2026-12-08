import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertWindowsImageRuntimeFiles } from './image-runtime-files.mjs'
import { prepareWindowsToolchains } from './prepare-windows-toolchains.mjs'
import { verifyWindowsToolchains } from './verify-windows-toolchains.mjs'
import { withFsRetry } from './fs-retry.mjs'

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempParent = join(appRoot, '.e2e-tmp', 'toolchains')
for (const directory of [dirname(tempParent), tempParent]) {
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error('Linked staging directory: ' + directory)
  mkdirSync(directory, { recursive: true })
}
const artifactPath = process.env.AETHER_ENGINE_TGZ ? realpathSync(resolve(process.env.AETHER_ENGINE_TGZ)) : ''
if (artifactPath && process.env.AETHER_ENGINE_SOURCE) throw new Error('[engine-runtime] AETHER_ENGINE_TGZ 与 AETHER_ENGINE_SOURCE 不能同时设置')
let extractedArtifactRoot = ''
let engineRoot
if (artifactPath) {
  if (!existsSync(artifactPath) || !lstatSync(artifactPath).isFile()) throw new Error(`[engine-runtime] 引擎 tgz 不存在：${artifactPath}`)
  extractedArtifactRoot = mkdtempSync(join(tempParent, 'engine-artifact-'))
  process.on('exit', () => {
    assertChild(realpathSync(tempParent), realpathSync(extractedArtifactRoot))
    rmSync(extractedArtifactRoot, { recursive: true, force: true, maxRetries: 3 })
  })
  // The release is an npm-style archive. Validate its member names before
  // extracting so a malformed artifact cannot write outside the temp directory.
  const entries = run('tar', ['-tzf', artifactPath], { maxBuffer: 128 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean)
  for (const entry of entries) {
    const normalized = entry.replaceAll('\\', '/')
    if (!normalized.startsWith('package/') || normalized.split('/').some(part => part === '..') || isAbsolute(normalized)) {
      throw new Error(`[engine-runtime] 引擎 tgz 包含不安全路径：${entry}`)
    }
  }
  run('tar', ['-xzf', artifactPath, '-C', extractedArtifactRoot])
  engineRoot = realpathSync(join(extractedArtifactRoot, 'package'))
} else {
  engineRoot = realpathSync(resolve(process.env.AETHER_ENGINE_SOURCE || join(appRoot, '..', 'ai-agent-engine')))
}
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
  const result = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, ...options })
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
  cpSync(source, destination, { recursive: true, filter(file) {
    const rel = relative(source, file)
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) fail(`symlinks are not packaged: ${file}`)
    // The packager drops empty Git placeholders. Leave them out of staging so the manifest still verifies every shipped file.
    if (rel.split(sep).at(-1) === '.gitkeep' && stat.isFile() && stat.size === 0) return false
    if (rel.split(sep).some(part => part === '.git' || part === '.env' || part.startsWith('.env.'))) return false
    return keep(file, rel)
  } })
}
function platformAllows(values, current) {
  if (!values?.length) return true
  return !values.includes(`!${current}`) && (values.every(value => value.startsWith('!')) || values.includes(current))
}

if (process.platform !== 'win32' || process.arch !== 'x64') fail('Run this Windows x64 preparation on Windows x64')
assertChild(stageParent, target)
for (const directory of [join(appRoot, '.e2e-tmp'), dirname(stageParent), stageParent, target]) {
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) fail(`staging path is a link: ${directory}`)
}
const pkg = json(join(engineRoot, 'package.json'))
const lockPath = join(engineRoot, 'package-lock.json')
const lock = artifactPath ? null : json(lockPath)
if (lock && (lock.lockfileVersion < 2 || !lock.packages)) fail('A package-lock v2/v3 and installed dependencies are required')
const manifestFile = join(engineRoot, 'dist', 'runtime', 'build-manifest.json')
const manifest = json(manifestFile)
if (!/^sha256:[a-f0-9]{64}$/.test(manifest.buildId || '') || manifest.protocolVersion !== 1) fail('Invalid engine build manifest')
if (!artifactPath) {
  const { createBuildManifest } = await import(pathToFileURL(join(engineRoot, 'dist/runtime/build-identity.js')).href)
  if (createBuildManifest(engineRoot).buildId !== manifest.buildId) fail('Engine source changed since its build. Build the engine before staging')
}
// Reject a missing platform binding before replacing the last usable staging directory.
assertWindowsImageRuntimeFiles(engineRoot)
const toolchains = await prepareWindowsToolchains()
process.on('exit', toolchains.cleanup)
const nodeSource = toolchains.nodeBinary
const nodeInfo = JSON.parse(run(nodeSource, ['-p', 'JSON.stringify({node:process.versions.node,modules:process.versions.modules,napi:process.versions.napi,platform:process.platform,arch:process.arch,electron:process.versions.electron})']))
if (nodeInfo.platform !== 'win32' || nodeInfo.arch !== 'x64' || nodeInfo.electron || Number(nodeInfo.node.split('.')[0]) < 22) fail('A standalone Windows x64 Node >=22 is required')

// Only this generated directory may be replaced. Realpath containment is checked before deletion.
if (existsSync(target)) { assertChild(realpathSync(stageParent), realpathSync(target)); withFsRetry(() => rmSync(target, { recursive: true, force: true })) }
mkdirSync(target, { recursive: true })
copyTree(join(engineRoot, 'dist'), join(target, 'dist'), (file, rel) =>
  !rel.split(sep).includes('__tests__') && !/\.(?:test|spec)\./.test(rel) && !/\.map$|\.d\.ts$/.test(rel))
if (!artifactPath) copyFile(join(engineRoot, 'src/terminal/workspace-shell.mjs'), join(target, 'dist/terminal/workspace-shell.mjs'))

const dependencies = []
function copyPackage(sourceRoot, packagePath, locked) {
  if (!packagePath.startsWith('node_modules/') || packagePath.split('/').includes('..')) fail(`invalid locked package path ${packagePath}`)
  const source = join(sourceRoot, packagePath)
  if (!platformAllows(locked.os, 'win32') || !platformAllows(locked.cpu, 'x64')) return
  if (!existsSync(join(source, 'package.json'))) {
    if (locked.optional) return
    fail(`required installed package missing: ${packagePath}`)
  }
  const installed = json(join(source, 'package.json'))
  if (installed.version !== locked.version) fail(`installed version differs from lock: ${packagePath}`)
  const destination = join(target, packagePath)
  if (packagePath === 'node_modules/node-pty') {
    // node-pty's guarded receipt, typings and native assets must remain byte
    // complete; the generic runtime filter intentionally drops declarations.
    cpSync(source, destination, { recursive: true, dereference: false })
  } else {
    copyTree(source, destination, (_file, rel) => !rel.split(sep).includes('node_modules'))
  }
  dependencies.push({ path: packagePath.replaceAll('\\', '/'), name: installed.name, version: installed.version,
    integrity: locked.integrity, license: installed.license })
}
if (artifactPath) {
  const bundledDependencies = join(engineRoot, 'node_modules')
  if (!existsSync(bundledDependencies)) fail('引擎 tgz 缺少 node_modules')
  copyTree(bundledDependencies, join(target, 'node_modules'))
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
if (existsSync(codegraphBundleDeps)) {
  copyTree(codegraphBundleDeps, join(target, 'node_modules/@colbymchenry/codegraph-win32-x64/lib/node_modules'))
}
// TS is needed by engine diagnostics; the IDE's language-server distribution is self-contained.
if (!artifactPath) copyPackage(engineRoot, 'node_modules/typescript', lock.packages['node_modules/typescript'])
const ideLock = json(join(appRoot, 'package-lock.json'))
copyPackage(appRoot, 'node_modules/typescript-language-server', ideLock.packages['node_modules/typescript-language-server'])
const runtimeDependencies = Object.fromEntries(Object.keys(pkg.dependencies ?? {}).map(name => [name, json(join(target, 'node_modules', name, 'package.json')).version]))
runtimeDependencies.typescript = json(join(target, 'node_modules/typescript/package.json')).version
runtimeDependencies['typescript-language-server'] = json(join(target, 'node_modules/typescript-language-server/package.json')).version
writeFileSync(join(target, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module', private: true, dependencies: runtimeDependencies }, null, 2) + '\n')

// node-pty is a native lifecycle dependency. The engine build carries an exact
// guarded patch receipt; staging must verify the copied files and may not mutate
// an immutable TGZ during import.
const patchScript = join(engineRoot, 'scripts', 'apply-node-pty-patch.mjs')
if (!existsSync(patchScript)) fail('引擎制品缺少 node-pty patch guard')
const stagedPty = join(target, 'node_modules/node-pty')
if (!existsSync(join(stagedPty, 'package.json'))) fail('引擎制品缺少 node-pty')
const patchCheck = run(nodeSource, [patchScript, '--package-dir', stagedPty, '--check'], { cwd: target })
console.log(`[engine-runtime] node-pty patch verified: ${patchCheck}`)

const trackedSkills = artifactPath
  ? readdirSync(join(engineRoot, 'SKILLs'), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name === 'SKILL.md').map(entry => entry.name)
  : run('git', ['-C', engineRoot, 'ls-files', '-z', '--', '.aether/skills']).split('\0').filter(Boolean)
if (!trackedSkills.some(file => file.endsWith('SKILL.md'))) fail('No bundled skills found')
if (artifactPath) copyTree(join(engineRoot, 'SKILLs'), join(target, 'SKILLs'))
else for (const file of trackedSkills) copyFile(join(engineRoot, file), join(target, 'SKILLs', relative('.aether/skills', file)))
copyTree(toolchains.nodeDir, join(target, 'runtime'))
copyFile(join(appRoot, 'scripts', 'verify-engine-runtime.mjs'), join(target, 'verify-runtime.mjs'))
copyFile(join(appRoot, 'scripts', 'image-runtime-files.mjs'), join(target, 'image-runtime-files.mjs'))

verifyWindowsToolchains(join(target, 'runtime'), toolchains.pythonDir, tempParent)

const files = []
function stableStat(file) {
  let last
  // Large archives can still be materializing through Windows filesystem
  // filters after cpSync returns; allow the final inventory to settle.
  for (let attempt = 0; attempt < 200; attempt++) {
    try { return lstatSync(file) } catch (error) { last = error; if (error?.code !== 'ENOENT') throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50) }
  }
  throw last
}
function inventory(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(directory, item.name)
    if (item.isDirectory()) inventory(full)
    else { const stat = stableStat(full); files.push({ path: relative(target, full).replaceAll('\\', '/'), bytes: stat.size, sha256: sha256(full) }) }
  }
}
inventory(target)
writeFileSync(join(target, 'stage-manifest.json'), JSON.stringify({ schemaVersion: 1, platform: 'win32-x64', buildId: manifest.buildId,
  engineVersion: manifest.version, node: nodeInfo, lockSha256: sha256(artifactPath || lockPath),
  dependencies, skillCount: trackedSkills.filter(file => file.endsWith('SKILL.md')).length, files }, null, 2) + '\n')
console.log(run(join(target, 'runtime/node.exe'), [join(target, 'verify-runtime.mjs'), ...(!artifactPath ? ['--probe-source-image-decoder'] : [])], { cwd: target,
  env: { SystemRoot: process.env.SystemRoot, TEMP: tempParent, TMP: tempParent, PATH: join(target, 'runtime') } }))
console.log(JSON.stringify({ target, buildId: manifest.buildId, packages: dependencies.length, files: files.length,
  bytes: files.reduce((total, item) => total + item.bytes, 0), node: nodeInfo }))
