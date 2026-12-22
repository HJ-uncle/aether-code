import { Arch } from 'electron-builder'
import { assertWindowsImageRuntimeFiles } from './image-runtime-files.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRetryableFsError, withFsRetry } from './fs-retry.mjs'

const lock = JSON.parse(readFileSync(new URL('windows-toolchains.lock.json', import.meta.url), 'utf8'))
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Only staged tools + Windows itself are on PATH. All caches, npm prefix, HOME and venv go under the probe, never the developer's profile.
export function verifyWindowsToolchains(nodeDir, pythonDir, scratch, tlsCli = '') {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This check requires Windows x64')
  for (const path of [join(root, '.e2e-tmp'), scratch]) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`Linked probe directory: ${path}`)
    mkdirSync(path, { recursive: true })
  }
  const parent = realpathSync(scratch)
  const probe = mkdtempSync(join(parent, 'offline smoke '))
  const gitRoot = join(dirname(pythonDir), 'git'), gitCmd = join(gitRoot, 'cmd'), git = join(gitCmd, 'git.exe')
  const ripgrepDir = join(dirname(pythonDir), 'ripgrep'), rg = join(ripgrepDir, 'rg.exe')
  const sysroot = process.env.SystemRoot
  const env = { SystemRoot: sysroot, WINDIR: sysroot, ComSpec: join(sysroot, 'System32', 'cmd.exe'),
    Path: [nodeDir, pythonDir, gitCmd, ripgrepDir, join(sysroot, 'System32')].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: probe, USERPROFILE: probe, APPDATA: probe, LOCALAPPDATA: probe, TEMP: probe, TMP: probe,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_ALLOW_PROTOCOL: 'file',
    PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', PIP_CONFIG_FILE: 'NUL', PIP_NO_INDEX: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1',
    NPM_CONFIG_OFFLINE: 'true', NPM_CONFIG_CACHE: join(probe, 'npm-cache'), NPM_CONFIG_PREFIX: join(probe, 'npm-prefix'), NPM_CONFIG_UPDATE_NOTIFIER: 'false' }
  function run(file, args) {
    const p = spawnSync(file, args, { cwd: probe, env, windowsHide: true, encoding: 'utf8', timeout: 90_000 })
    if (p.error) throw p.error
    if (p.status !== 0) throw new Error(`[offline toolchains] ${basename(file)}: ${(p.stderr || p.stdout).slice(-2000)}`)
    return p.stdout.trim()
  }
  function contains(actual, expected, what) {
    if (!actual.includes(expected)) throw new Error(`[offline toolchains] Unexpected ${what}: ${actual}`)
  }
  try {
    writeFileSync(join(probe, 'local.js'), 'console.log("aether-node:" + process.versions.node)')
    writeFileSync(join(probe, 'local.py'), 'import sqlite3, ssl, sys\nprint("aether-python:" + sys.version.split()[0])\n')
    contains(run(join(nodeDir, 'node.exe'), ['local.js']), `aether-node:${lock.node.version}`, 'Node script')
    for (const exe of ['python.exe', 'python3.exe']) contains(run(join(pythonDir, exe), ['-IB', 'local.py']), `aether-python:${lock.python.version}`, exe)
    if (tlsCli) {
      if (!existsSync(tlsCli)) throw new Error(`[offline toolchains] Missing typescript-language-server CLI: ${tlsCli}`)
      const tlsVer = run(join(nodeDir, 'node.exe'), [tlsCli, '--version'])
      if (!tlsVer) throw new Error('[offline toolchains] Empty typescript-language-server version')
    }
    // In particular, PowerShell must resolve the .cmd shims even with script execution restricted, and must not invoke system Node or a global npm.
    const powershell = join(sysroot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const commands = `foreach ($name in @('npm','npx','pip','git','rg')) { $cmd = Get-Command $name -ErrorAction Stop | Select-Object -First 1; $lines = @(& $name --version); if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; $output = ($lines | Select-Object -First 1); Write-Output ($cmd.Source + '|' + $output) }`
    const output = run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Restricted', '-Command', commands]).toLowerCase()
    for (const name of ['npm', 'npx']) contains(output, `${join(nodeDir, `${name}.cmd`)}|${lock.node.npm}`.toLowerCase(), name)
    contains(output, `${join(pythonDir, 'pip.cmd')}|pip `.toLowerCase(), 'pip shim')
    contains(output, (git + '|git version ' + lock.git.version).toLowerCase(), 'Git launcher')
    if (!existsSync(rg) || !existsSync(join(ripgrepDir, 'LICENSE-MIT'))) throw new Error('[offline toolchains] Missing bundled ripgrep files')
    contains(run(rg, ['--version']), `ripgrep ${lock.ripgrep.version}`, 'ripgrep')
    contains(output, (rg + '|ripgrep ' + lock.ripgrep.version).toLowerCase(), 'ripgrep launcher')
    // A CLI version alone does not exercise the helpers, templates or file transport of a relocated MinGit.
    for (const name of ['LICENSE.txt', 'etc/package-versions.txt', 'usr/bin/ssh.exe', 'usr/share/licenses/openssh/LICENCE',
      'ucrt64/bin/git-remote-https.exe', 'ucrt64/etc/ssl/certs/ca-bundle.crt', 'ucrt64/bin/git-credential-manager.exe',
      'ucrt64/doc/git-credential-manager/LICENSE', 'ucrt64/doc/git-credential-manager/NOTICE', 'ucrt64/share/git-core/templates/info/exclude']) {
      if (!existsSync(join(gitRoot, name))) throw new Error('[offline toolchains] Missing MinGit component: ' + name)
    }
    run(git, ['init', '--quiet', '--initial-branch=main', 'source'])
    writeFileSync(join(probe, 'source', 'example.txt'), 'offline git\n')
    run(git, ['-C', 'source', 'add', '--', 'example.txt'])
    run(git, ['-C', 'source', '-c', 'user.name=Aether test', '-c', 'user.email=probe@example.invalid', 'commit', '--quiet', '-m', 'Offline commit'])
    run(git, ['clone', '--quiet', '--no-local', 'source', 'copy'])
    const oid = run(git, ['-C', 'source', 'rev-parse', 'HEAD'])
    if (!/^[a-f0-9]{40}$/.test(oid) || run(git, ['-C', 'copy', 'rev-parse', 'HEAD']) !== oid ||
        run(git, ['-C', 'copy', 'show', 'HEAD:example.txt']) !== 'offline git') throw new Error('[offline toolchains] Git file transport failed')
    // Prove that a relocated install has a usable ensurepip wheel, can install outside the app tree and actually imports from that environment.
    const python = join(pythonDir, 'python.exe')
    contains(run(python, ['-IB', '-m', 'pip', '--version']), 'pip ', 'python -m pip')
    run(python, ['-B', '-m', 'venv', '.venv'])
    const venv = join(probe, '.venv')
    const vpython = join(venv, 'Scripts', 'python.exe')
    run(vpython, ['-B', '-m', 'pip', 'install', '--no-index', '--no-cache-dir', '--force-reinstall', '--find-links', join(pythonDir, 'Lib', 'ensurepip', '_bundled'), 'pip'])
    contains(run(vpython, ['-IB', '-c', 'import pathlib, pip, sys; assert sys.prefix != sys.base_prefix and pathlib.Path(pip.__file__).is_relative_to(sys.prefix); print(sys.prefix)']).toLowerCase(), venv.toLowerCase(), 'venv pip')
    console.log(`[toolchains] Offline Windows smoke passed: Node ${lock.node.version}, npm/npx ${lock.node.npm}, Python ${lock.python.version}, pip, venv, Git ${lock.git.version} (commit/clone), ripgrep ${lock.ripgrep.version}`)
  } finally {
    const cleanup = realpathSync(probe)
    if (dirname(cleanup) !== parent || !basename(cleanup).startsWith('offline smoke ') || lstatSync(probe).isSymbolicLink()) throw new Error('Unexpected probe cleanup path')
    try {
      withFsRetry(() => rmSync(cleanup, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }))
    } catch (error) {
      if (!isRetryableFsError(error)) throw error
      console.warn(`[toolchains] Probe directory left behind (${error.code}): ${cleanup}`)
    }
  }
}

function verifyPackagedArchive(engine) {
  const bundlePath = join(engine, 'engine-bundle.json')
  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'))
  if (bundle.schemaVersion !== 1 || bundle.platform !== 'win32-x64' || !/^sha256:[a-f0-9]{64}$/.test(bundle.buildId || '') ||
      bundle.archive !== 'engine.tar.zst' || typeof bundle.archiveBytes !== 'number' || bundle.archiveBytes <= 0 ||
      !/^sha256:[a-f0-9]{64}$/.test(bundle.archiveSha256 || '') || typeof bundle.fileCount !== 'number' || bundle.fileCount <= 0) {
    throw new Error('[toolchains] Invalid packaged engine-bundle.json')
  }
  const archivePath = join(engine, bundle.archive)
  const stat = lstatSync(archivePath, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size !== bundle.archiveBytes) {
    throw new Error(`[toolchains] Packaged engine archive size mismatch: expected ${bundle.archiveBytes}, got ${stat?.size ?? 'missing'}`)
  }
  const actualSha = `sha256:${createHash('sha256').update(readFileSync(archivePath)).digest('hex')}`
  if (actualSha !== bundle.archiveSha256) {
    throw new Error('[toolchains] Packaged engine archive SHA-256 mismatch')
  }

  const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
  const listed = spawnSync(tar, ['-tf', archivePath], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 128 * 1024 * 1024 })
  if (listed.error) throw listed.error
  if (listed.status !== 0) throw new Error(`[toolchains] Failed to inspect engine archive: ${listed.stderr || listed.stdout}`)

  const fileEntries = new Set()
  for (const rawLine of listed.stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const normalized = trimmed.replaceAll('\\', '/').replace(/^\.\//, '')
    if (!normalized || normalized === '.') continue
    if (isAbsolute(normalized) || normalized.split('/').includes('..') || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`[toolchains] Unsafe path inside engine archive: ${trimmed}`)
    }
    if (!normalized.endsWith('/')) fileEntries.add(normalized)
  }
  if (fileEntries.size !== bundle.fileCount) {
    throw new Error(`[toolchains] Engine archive file count mismatch: expected ${bundle.fileCount}, got ${fileEntries.size}`)
  }
  const isBundledDist = bundle.distFormat === 'bundle' || fileEntries.has('dist/runtime/bundle-manifest.json')
  const sentinels = [
    'dist/main.js',
    'dist/runtime/build-manifest.json',
    'dist/terminal/workspace-shell.mjs',
    'stage-manifest.json',
    'package.json',
    'SKILLs/skills.config.json',
    'node_modules/node-pty/.aether-node-pty-patch.json',
    'node_modules/node-pty/typings/node-pty.d.ts',
    'node_modules/node-pty/prebuilds/win32-x64/conpty.node',
    'node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node',
    'node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat',
    'node_modules/@colbymchenry/codegraph-win32-x64/lib/node_modules/tree-sitter-wasms/out/tree-sitter-objc.wasm',
    'node_modules/@colbymchenry/codegraph-win32-x64/lib/node_modules/tree-sitter-wasms/out/tree-sitter-solidity.wasm',
    'node_modules/typescript/lib/tsserver.js',
    'node_modules/typescript/lib/zh-cn/diagnosticMessages.generated.json',
    ...(isBundledDist
      ? [
          'dist/runtime/bundle-manifest.json',
          'dist/runtime/verify-probes.js',
          'dist/runtime/build-identity.js',
          'dist/cli.js',
          'dist/admin-cli.js',
          'dist/storage/dev-migration.js',
          'dist/tools/office/recalculate.js',
          'dist/workspace/search/worker.js',
          'dist/tools/codegraph/codegraph-module.js'
        ]
      : [])
  ]
  const missing = sentinels.filter(path => !fileEntries.has(path))
  if (missing.length) {
    throw new Error(`[toolchains] Engine archive missing sentinel entries: ${missing.join(', ')}`)
  }
  if (isBundledDist) {
    const forbiddenBundledPackages = [
      'node_modules/fastify/package.json',
      'node_modules/openai/package.json',
      'node_modules/@anthropic-ai/sdk/package.json',
      'node_modules/exceljs/package.json',
      'node_modules/docx/package.json',
      'node_modules/mammoth/package.json',
      'node_modules/pptxgenjs/package.json',
      'node_modules/xlsx/package.json',
      'node_modules/xlsx-calc/package.json',
      'node_modules/@formulajs/formulajs/package.json',
      'node_modules/ajv/package.json',
      'node_modules/zod/package.json'
    ]
    const leaked = forbiddenBundledPackages.filter(path => fileEntries.has(path))
    if (leaked.length) {
      throw new Error(`[toolchains] Bundled engine archive still contains bundled-only packages: ${leaked.join(', ')}`)
    }
  }
  console.log(`[toolchains] Verified packaged engine archive (${isBundledDist ? 'bundle' : 'tsc'}, ${bundle.fileCount} files, ${(bundle.archiveBytes / (1024 * 1024)).toFixed(1)} MiB, sha256 ok)`)
}

function assertNonEmptyHelperBinary(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`[toolchains] Missing unpacked engine native helper: ${label} (${filePath})`)
  }
  const stat = lstatSync(filePath)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
    throw new Error(`[toolchains] Engine native helper must be a non-empty regular file: ${label} (${filePath})`)
  }
  const shaPath = filePath.replace(/\.exe$/i, '.sha256')
  if (existsSync(shaPath)) {
    const expected = readFileSync(shaPath, 'utf8').trim().toLowerCase()
    if (/^[a-f0-9]{64}$/.test(expected)) {
      const actual = createHash('sha256').update(readFileSync(filePath)).digest('hex')
      if (actual !== expected) {
        throw new Error(`[toolchains] Engine native helper SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`)
      }
    }
  }
}

export function verifyUnpackedEngineNativeHelpers(engineDir) {
  if (!existsSync(engineDir)) return
  const candidateSpecs = [
    { dir: join(engineDir, 'dist', 'core', 'command-jobs', 'assets'), helpers: ['command-supervisor.exe', 'aether-sandbox-runner.exe'], requireWhenDirExists: false },
    { dir: join(engineDir, 'core', 'command-jobs', 'assets'), helpers: ['command-supervisor.exe', 'aether-sandbox-runner.exe'], requireWhenDirExists: false },
    { dir: join(engineDir, 'dist', 'core', 'sandbox', 'assets'), helpers: ['aether-sandbox-runner.exe'], requireWhenDirExists: false },
    { dir: join(engineDir, 'dist', 'sandbox', 'assets'), helpers: ['aether-sandbox-runner.exe'], requireWhenDirExists: false },
    { dir: join(engineDir, 'dist', 'tools', 'desktop', 'assets'), helpers: ['aether-desktop-cua.exe'], requireWhenDirExists: true },
    { dir: join(engineDir, 'tools', 'desktop', 'assets'), helpers: ['aether-desktop-cua.exe'], requireWhenDirExists: true }
  ]
  const verified = []
  for (const { dir, helpers, requireWhenDirExists } of candidateSpecs) {
    if (!existsSync(dir)) continue
    const entries = new Set(readdirSync(dir))
    for (const helperName of helpers) {
      const baseName = helperName.slice(0, -4)
      const hasAnyHelperAsset = [...entries].some(name => name === helperName || name.startsWith(`${baseName}.`))
      if (!requireWhenDirExists && !hasAnyHelperAsset) continue
      assertNonEmptyHelperBinary(join(dir, helperName), helperName)
      verified.push(relative(engineDir, join(dir, helperName)).split(sep).join('/'))
    }
  }
  if (verified.length > 0) {
    console.log(`[toolchains] Verified unpacked engine native helpers: ${verified.join(', ')}`)
  }
}

function verifyPackagedFlatInventory(engine) {
  const manifest = JSON.parse(readFileSync(join(engine, 'stage-manifest.json'), 'utf8'))
  if (manifest.schemaVersion !== 1 || manifest.platform !== 'win32-x64' || !Array.isArray(manifest.files) || !manifest.files.some(file => file.path.startsWith('node_modules/'))) {
    throw new Error('[toolchains] Incomplete engine inventory')
  }
  const copied = new Set(readdirSync(engine, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(engine, join(entry.parentPath, entry.name)).split(sep).join('/')))
  const missing = manifest.files.filter(file => !copied.has(file.path))
  if (missing.length) throw new Error('[toolchains] Engine files missing after packaging (' + missing.length + '): ' + missing.slice(0, 5).map(file => file.path).join(', '))
  assertWindowsImageRuntimeFiles(engine)
  verifyUnpackedEngineNativeHelpers(engine)
  console.log('[toolchains] Verified all ' + manifest.files.length + ' engine files in the release directory')
}

function verifyResources(resources) {
  if (existsSync(join(resources, 'app.asar'))) {
    const helper = join(resources, 'app.asar.unpacked', 'out', 'main', 'chunks', 'repository-supervisor.exe')
    const expected = readFileSync(join(root, 'src', 'main', 'git', 'assets', 'repository-supervisor.sha256'), 'utf8').trim()
    if (!existsSync(helper) || createHash('sha256').update(readFileSync(helper)).digest('hex') !== expected) {
      throw new Error('[toolchains] The Git panel requires its hash-verified native supervisor outside app.asar')
    }
    for (const bundle of ['queue-storage-worker.cjs', 'background-utility.cjs']) {
      const unpacked = join(resources, 'app.asar.unpacked', 'out', 'main', bundle)
      if (!existsSync(unpacked)) {
        throw new Error(`[toolchains] Missing unpacked main runtime artifact outside app.asar: ${bundle}`)
      }
    }
  }
  for (const name of ['engine', 'toolchains']) {
    if (existsSync(join(resources, 'app.asar.unpacked', 'resources', name))) throw new Error('Duplicate Windows runtime in app.asar.unpacked: ' + name)
  }
  const engine = join(resources, 'engine', 'win32-x64')
  const toolchainsRoot = join(resources, 'toolchains', 'win32-x64')
  const isArchiveLayout = existsSync(join(engine, 'engine-bundle.json'))
  if (isArchiveLayout) {
    verifyPackagedArchive(engine)
    verifyUnpackedEngineNativeHelpers(engine)
  } else {
    verifyPackagedFlatInventory(engine)
  }

  const decoupledNodeDir = join(toolchainsRoot, 'node')
  const nodeDir = existsSync(join(decoupledNodeDir, 'node.exe')) ? decoupledNodeDir : join(engine, 'runtime')
  const tlsCli = existsSync(join(toolchainsRoot, 'typescript-language-server', 'lib', 'cli.mjs'))
    ? join(toolchainsRoot, 'typescript-language-server', 'lib', 'cli.mjs')
    : ''
  verifyWindowsToolchains(nodeDir, join(toolchainsRoot, 'python'), join(root, '.e2e-tmp', 'toolchains'), tlsCli)
}

export function afterPack(context) {
  if (context.electronPlatformName === 'win32' && context.arch === Arch.x64) verifyResources(join(context.appOutDir, 'resources'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyResources(process.argv[2] ? resolve(process.argv[2]) : join(root, 'resources'))
}
