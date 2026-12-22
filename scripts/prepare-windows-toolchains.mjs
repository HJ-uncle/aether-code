// Installer inputs are content-pinned. The first preparation can download them; users never need network access to run Python, Node or Git.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withFsRetry } from './fs-retry.mjs'

const selfPath = fileURLToPath(import.meta.url)
const root = resolve(dirname(selfPath), '..')
const lock = JSON.parse(readFileSync(new URL('windows-toolchains.lock.json', import.meta.url), 'utf8'))
const scratch = join(root, '.e2e-tmp', 'toolchains')
const archives = join(scratch, 'downloads')

// Staging/cleanup is confined to real directories owned by this checkout, including when a parent path has been replaced with a junction.
function ownedPath(path) {
  const rel = relative(root, path)
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) throw new Error(`Unexpected staging path: ${path}`)
  let next = root
  for (const segment of rel.split(sep)) {
    next = join(next, segment)
    if (existsSync(next) && lstatSync(next).isSymbolicLink()) throw new Error(`Linked staging path: ${next}`)
  }
  return path
}
function ownedDir(path) {
  mkdirSync(ownedPath(path), { recursive: true })
  return path
}
function removeOwned(path) {
  if (existsSync(ownedPath(path))) rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
function run(file, args, options = {}) {
  const p = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 120_000, ...options })
  if (p.error) throw p.error
  if (p.status !== 0) throw new Error(`${basename(file)} failed (${p.status}): ${(p.stderr || p.stdout).slice(-2000)}`)
  return p.stdout.trim()
}
function copyCleanTree(source, destination, keep = () => true) {
  cpSync(source, destination, {
    recursive: true,
    filter(file) {
      const rel = relative(source, file)
      const stat = lstatSync(file)
      if (stat.isSymbolicLink()) throw new Error(`Linked toolchain file is not allowed: ${file}`)
      const parts = rel.split(sep)
      if (parts.at(-1) === '.gitkeep' && stat.isFile() && stat.size === 0) return false
      if (parts.some(part => part === '.git' || part === '.env' || part.startsWith('.env.'))) return false
      return keep(file, rel, stat)
    }
  })
}
async function artifact(spec, override) {
  const filename = decodeURIComponent(basename(new URL(spec.url).pathname))
  const path = override ? realpathSync(resolve(override)) : ownedPath(join(ownedDir(archives), filename))
  let data
  if (existsSync(path)) {
    if (!lstatSync(path).isFile() || lstatSync(path).size !== spec.bytes) throw new Error(`Unexpected archive size: ${path}`)
    data = readFileSync(path)
  } else {
    console.log(`[toolchains] Downloading ${filename}`)
    const res = await fetch(spec.url, { signal: AbortSignal.timeout(180_000) })
    if (!res.ok || !res.url.startsWith('https://')) throw new Error(`[toolchains] Download failed: ${res.status} (${spec.url})`)
    data = Buffer.from(await res.arrayBuffer())
  }
  if (data.length !== spec.bytes || createHash('sha256').update(data).digest('hex') !== spec.sha256) {
    throw new Error(`[toolchains] Archive does not match the release lock: ${path}`)
  }
  // Do not cache a partial or corrupt download and do not overwrite an operator's offline archive.
  if (!override && !existsSync(path)) writeFileSync(path, data, { flag: 'wx' })
  return path
}

function readLockedTlsMeta() {
  const ideLock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  const entry = ideLock.packages?.['node_modules/typescript-language-server']
  if (!entry?.version) throw new Error('[toolchains] Missing typescript-language-server in package-lock.json')
  const source = join(root, 'node_modules', 'typescript-language-server')
  const pkgPath = join(source, 'package.json')
  if (!existsSync(pkgPath)) throw new Error('[toolchains] Missing installed typescript-language-server')
  const installed = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (installed.version !== entry.version) {
    throw new Error(`[toolchains] Installed typescript-language-server (${installed.version}) differs from lock (${entry.version})`)
  }
  return { source, version: entry.version, integrity: entry.integrity || '' }
}

function computeToolchainsCacheKey(tlsMeta) {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify({
      schemaVersion: 2,
      lock,
      tls: { version: tlsMeta.version, integrity: tlsMeta.integrity },
      scriptHash: createHash('sha256').update(readFileSync(selfPath)).digest('hex')
    }))
    .digest('hex')}`
}

function isCachedToolchainsValid(toolsTarget, expectedCacheKey, tlsMeta) {
  const metaPath = join(toolsTarget, 'toolchains.json')
  if (!existsSync(metaPath)) return false
  let meta
  try { meta = JSON.parse(readFileSync(metaPath, 'utf8')) } catch { return false }
  if (meta?.cacheKey !== expectedCacheKey) return false
  if (meta?.typescriptLanguageServer?.version !== tlsMeta.version) return false
  const sentinels = [
    'node/node.exe',
    'node/npm.cmd',
    'node/npx.cmd',
    'node/LICENSE',
    'node/node_modules/npm/LICENSE',
    'node/node_modules/npm/package.json',
    'typescript-language-server/package.json',
    'typescript-language-server/lib/cli.mjs',
    'python/python.exe',
    'python/python3.exe',
    'python/pip.cmd',
    'python/LICENSE.txt',
    'python/licenses/LICENSE.openssl-3.txt',
    'git/cmd/git.exe',
    'git/LICENSE.txt',
    'ripgrep/rg.exe',
    'ripgrep/LICENSE-MIT',
    'ripgrep/UNLICENSE',
    'ripgrep/COPYING'
  ]
  for (const rel of sentinels) {
    const full = join(toolsTarget, rel)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size === 0 || stat.isSymbolicLink()) return false
  }
  if (process.env.AETHER_NODE_BINARY) {
    if (!readFileSync(realpathSync(resolve(process.env.AETHER_NODE_BINARY))).equals(readFileSync(join(toolsTarget, 'node', 'node.exe')))) {
      throw new Error(`AETHER_NODE_BINARY must match the locked Windows Node ${lock.node.version}; use AETHER_NODE_ARCHIVE for an offline build`)
    }
  }
  return true
}

// `tar.exe` is the Windows libarchive executable. Never run archive-supplied scripts or fetch packages during installation.
export async function prepareWindowsToolchains() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows toolchain preparation requires Windows x64')
  const toolsTarget = join(root, 'resources', 'toolchains', 'win32-x64')
  const tlsMeta = readLockedTlsMeta()
  const cacheKey = computeToolchainsCacheKey(tlsMeta)
  const force = process.env.AETHER_FORCE_PREPARE === '1'
  const hasArchiveOverride = Boolean(
    process.env.AETHER_NODE_ARCHIVE ||
    process.env.AETHER_PYTHON_ARCHIVE ||
    process.env.AETHER_GIT_ARCHIVE ||
    process.env.AETHER_RIPGREP_ARCHIVE
  )

  if (!force && !hasArchiveOverride && isCachedToolchainsValid(toolsTarget, cacheKey, tlsMeta)) {
    console.log(`[toolchains] Reusing cached Windows toolchains (${cacheKey.slice(0, 19)})`)
    return {
      toolsTarget,
      nodeDir: join(toolsTarget, 'node'),
      nodeBinary: join(toolsTarget, 'node', 'node.exe'),
      tlsDir: join(toolsTarget, 'typescript-language-server'),
      tlsCli: join(toolsTarget, 'typescript-language-server', 'lib', 'cli.mjs'),
      pythonDir: join(toolsTarget, 'python'),
      gitDir: join(toolsTarget, 'git'),
      ripgrepDir: join(toolsTarget, 'ripgrep'),
      ripgrepBinary: join(toolsTarget, 'ripgrep', 'rg.exe'),
      cacheKey,
      cached: true,
      cleanup() {}
    }
  }

  const [nodeArchive, pythonArchive, gitArchive, ripgrepArchive] = await Promise.all([
    artifact(lock.node, process.env.AETHER_NODE_ARCHIVE),
    artifact(lock.python, process.env.AETHER_PYTHON_ARCHIVE),
    artifact(lock.git, process.env.AETHER_GIT_ARCHIVE),
    artifact(lock.ripgrep, process.env.AETHER_RIPGREP_ARCHIVE)
  ])
  const work = mkdtempSync(join(ownedDir(scratch), 'stage-'))
  const appTools = join(work, 'toolchains')
  const nodeDir = join(appTools, 'node')
  const tlsDir = join(appTools, 'typescript-language-server')
  const pythonDir = join(appTools, 'python')
  const gitDir = join(appTools, 'git')
  const ripgrepDir = join(appTools, 'ripgrep')
  try {
    ownedDir(nodeDir)
    ownedDir(tlsDir)
    ownedDir(pythonDir)
    ownedDir(gitDir)
    ownedDir(ripgrepDir)
    const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
    // MinGit is a relocatable distribution. Keep the official ZIP intact, including transport helpers, licenses and component versions.
    run(tar, ['-xf', gitArchive, '-C', gitDir])
    if (run(join(gitDir, 'cmd', 'git.exe'), ['--version']) !== `git version ${lock.git.version}`) throw new Error('Unexpected Git for Windows version')
    const rgTop = `ripgrep-${lock.ripgrep.version}-x86_64-pc-windows-msvc`
    run(tar, ['-xf', ripgrepArchive, '-C', ripgrepDir, '--strip-components', '1',
      ...['rg.exe', 'LICENSE-MIT', 'UNLICENSE', 'COPYING'].map(name => `${rgTop}/${name}`)])
    const rgExe = join(ripgrepDir, 'rg.exe')
    if (!existsSync(join(ripgrepDir, 'LICENSE-MIT'))) throw new Error('Incomplete ripgrep notices')
    const rgVersion = run(rgExe, ['--version'])
    if (!rgVersion.includes(`ripgrep ${lock.ripgrep.version}`)) throw new Error(`Unexpected ripgrep version: ${rgVersion}`)
    const rgPcre2 = spawnSync(rgExe, ['--pcre2-version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    if (rgPcre2.error) throw rgPcre2.error
    if (rgPcre2.status === 0 && !/PCRE2/i.test(rgPcre2.stdout)) {
      throw new Error(`Unexpected ripgrep PCRE2 output: ${rgPcre2.stdout}`)
    }
    const nodeTop = `node-v${lock.node.version}-win-x64`
    // Omitting the .ps1 shims lets npm/npx run under PowerShell's Restricted execution policy. Git Bash still needs the extensionless shims.
    run(tar, ['-xf', nodeArchive, '-C', nodeDir, '--strip-components', '1',
      ...['node.exe', 'LICENSE', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'node_modules/npm'].map(name => `${nodeTop}/${name}`)])
    // Prune non-runtime npm docs/man pages while preserving npm LICENSE and binaries.
    for (const extra of ['docs', 'man']) {
      const targetExtra = join(nodeDir, 'node_modules', 'npm', extra)
      if (existsSync(targetExtra)) rmSync(targetExtra, { recursive: true, force: true })
    }
    // Stage self-contained typescript-language-server alongside Node so engine archives stay decoupled from LSP runtime files.
    copyCleanTree(tlsMeta.source, tlsDir, (_file, rel, stat) => {
      const normalized = rel.replaceAll('\\', '/')
      if (!normalized) return true
      if (stat.isDirectory()) return !normalized.split('/').includes('node_modules')
      if (normalized.endsWith('.map')) return false
      return true
    })
    // The full upstream build includes the component notices. Keep the relocatable install tree and notices; omit only debug symbols.
    run(tar, ['-xf', pythonArchive, '-C', pythonDir, '--strip-components', '2', '--exclude', '*.pdb', 'python/install'])
    run(tar, ['-xf', pythonArchive, '-C', pythonDir, '--strip-components', '1', 'python/licenses'])
    // Many portable skill scripts use python3; the Windows distribution only names its launcher python.exe.
    copyFileSync(join(pythonDir, 'python.exe'), join(pythonDir, 'python3.exe'))
    // Standalone CPython includes pip and ensurepip but no relocatable pip.exe. Resolve the interpreter relative to the shim, even in a path with spaces.
    writeFileSync(join(pythonDir, 'pip.cmd'), '@echo off\r\n"%~dp0python.exe" -m pip %*\r\n')
    const packageJson = JSON.parse(readFileSync(join(nodeDir, 'node_modules/npm/package.json'), 'utf8'))
    if (packageJson.version !== lock.node.npm || !existsSync(join(nodeDir, 'node_modules/npm/LICENSE'))) throw new Error('Invalid bundled npm package')
    if (!existsSync(join(pythonDir, 'licenses/LICENSE.openssl-3.txt')) || !existsSync(join(pythonDir, 'LICENSE.txt'))) throw new Error('Incomplete Python notices')
    if (run(join(nodeDir, 'node.exe'), ['-p', 'process.version']) !== `v${lock.node.version}` ||
        run(join(pythonDir, 'python.exe'), ['-IB', '-c', 'import platform; print(platform.python_version())']) !== lock.python.version) throw new Error('Unexpected runtime version')
    const tlsVersion = run(join(nodeDir, 'node.exe'), [join(tlsDir, 'lib', 'cli.mjs'), '--version'])
    if (!tlsVersion) throw new Error('Invalid bundled typescript-language-server')
    if (process.env.AETHER_NODE_BINARY && !readFileSync(realpathSync(resolve(process.env.AETHER_NODE_BINARY))).equals(readFileSync(join(nodeDir, 'node.exe')))) {
      throw new Error(`AETHER_NODE_BINARY must match the locked Windows Node ${lock.node.version}; use AETHER_NODE_ARCHIVE for an offline build`)
    }
    writeFileSync(join(appTools, 'toolchains.json'), JSON.stringify({
      schemaVersion: 2,
      platform: 'win32-x64',
      cacheKey,
      ...lock,
      typescriptLanguageServer: { version: tlsMeta.version, integrity: tlsMeta.integrity }
    }, null, 2) + '\n')
    ownedDir(dirname(toolsTarget))
    // 删除与改名放在同一次重试里：上一次尝试可能只清掉了一半旧目录，重试时需先补删再改名。
    withFsRetry(() => { removeOwned(toolsTarget); renameSync(appTools, toolsTarget) })
    removeOwned(work)
    return {
      toolsTarget,
      nodeDir: join(toolsTarget, 'node'),
      nodeBinary: join(toolsTarget, 'node', 'node.exe'),
      tlsDir: join(toolsTarget, 'typescript-language-server'),
      tlsCli: join(toolsTarget, 'typescript-language-server', 'lib', 'cli.mjs'),
      pythonDir: join(toolsTarget, 'python'),
      gitDir: join(toolsTarget, 'git'),
      ripgrepDir: join(toolsTarget, 'ripgrep'),
      ripgrepBinary: join(toolsTarget, 'ripgrep', 'rg.exe'),
      cacheKey,
      cached: false,
      cleanup() { removeOwned(work) }
    }
  } catch (error) {
    removeOwned(work)
    throw error
  }
}
