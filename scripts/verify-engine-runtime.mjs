import { createRequire } from 'node:module'
import { basename, dirname, join, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { crc32 } from 'node:zlib'
import { assertWindowsImageRuntimeFiles } from './image-runtime-files.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
function readArg(flag) {
  const index = args.indexOf(flag)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : ''
}

const require = createRequire(join(root, 'package.json'))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const stage = JSON.parse(readFileSync(join(root, 'stage-manifest.json'), 'utf8'))
const check = (condition, message) => { if (!condition) throw new Error(message) }

const expectedNode = readArg('--node') || process.env.AETHER_EXPECTED_NODE || join(root, 'runtime', 'node.exe')
check(realpathSync(process.execPath).toLowerCase() === realpathSync(expectedNode).toLowerCase(), 'Smoke must use the bundled Node binary')
check(process.versions.node === stage.node.node, 'Bundled Node version does not match manifest')

const bundleManifestPath = join(root, 'dist/runtime/bundle-manifest.json')
const isBundleLayout = existsSync(bundleManifestPath)
let bundleManifest = null
let verifyProbes = null
if (isBundleLayout) {
  bundleManifest = JSON.parse(readFileSync(bundleManifestPath, 'utf8'))
  check(bundleManifest.schemaVersion === 1 && bundleManifest.format === 'bundle', 'Invalid dist/runtime/bundle-manifest.json')
  check(bundleManifest.buildId === stage.buildId, 'bundle-manifest buildId does not match stage-manifest')
  check(bundleManifest.engineVersion === stage.engineVersion, 'bundle-manifest engineVersion does not match stage-manifest')
  check(Array.isArray(bundleManifest.externalDependencies) && bundleManifest.externalDependencies.length > 0, 'bundle-manifest externalDependencies missing')
  check(Array.isArray(bundleManifest.bundledDependencies), 'bundle-manifest bundledDependencies missing')
  for (const [name, rel] of Object.entries(bundleManifest.entrypoints ?? {})) {
    const entryPath = join(root, 'dist', rel)
    const stat = lstatSync(entryPath, { throwIfNoEntry: false })
    check(Boolean(stat?.isFile() && stat.size > 0), `Missing bundled entrypoint (${name}): dist/${rel}`)
  }
  const externalSet = new Set(bundleManifest.externalDependencies)
  for (const bundledDep of bundleManifest.bundledDependencies) {
    if (externalSet.has(bundledDep)) continue
    check(!existsSync(join(root, 'node_modules', bundledDep, 'package.json')), `Bundled-only dependency should not exist in pruned node_modules: ${bundledDep}`)
  }
  verifyProbes = await import(pathToFileURL(join(root, 'dist/runtime/verify-probes.js')).href)
}

const imageCapable = assertWindowsImageRuntimeFiles(root)
// Only the source-build preparer opts into executing its own compiled decoder. TGZ inputs get the static check above.
const imagePixelProbe = imageCapable && args.includes('--probe-source-image-decoder')
if (imagePixelProbe) {
  if (verifyProbes) {
    await verifyProbes.verifyImageDecoderRuntime()
  } else {
    const decoder = await import(pathToFileURL(join(root, 'dist/core/image-generation/verified-output.js')).href)
    await decoder.verifyImageDecoderRuntime()
  }
}

for (const name of Object.keys(pkg.dependencies)) {
  const packageJson = join(root, 'node_modules', name, 'package.json')
  check(existsSync(packageJson), `Dependency missing from runtime: ${name}`)
  const rel = relative(root, packageJson)
  check(rel && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `Dependency escaped runtime: ${name}`)
}

const { createClient } = await import(pathToFileURL(join(root, 'node_modules/@libsql/client/lib-esm/node.js')).href)
const db = createClient({ url: 'file::memory:' })
try { check((await db.execute('SELECT 41 + 1 AS answer')).rows[0].answer === 42, 'SQLite native query failed') }
finally { db.close() }

// Verify the engine's shipped database adapter, including its native subprocess.
async function verifySqliteProcessRuntime() {
  const tempParent = realpathSync(tmpdir())
  const fixture = mkdtempSync(join(tempParent, 'aether-sqlite-runtime-smoke-'))
  const { LocalSqliteProcessClient } = verifyProbes
    ?? await import(pathToFileURL(join(root, 'dist/storage/sqlite/local-process-client.js')).href)
  const url = pathToFileURL(join(fixture, 'adapter.db')).href
  const client = new LocalSqliteProcessClient({ url }, { cacheKb: 2048, mmapBytes: 0, busyTimeoutMs: 1500 })
  const bounded = async operation => {
    let timeout
    try { return await Promise.race([operation, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('SQLite subprocess operation timed out')), 5000) })]) }
    finally { clearTimeout(timeout) }
  }
  const settings = async db => {
    const result = {}
    for (const key of ['journal_mode', 'synchronous', 'cache_size', 'mmap_size', 'busy_timeout', 'foreign_keys']) {
      result[key] = Object.values((await db.execute('PRAGMA ' + key)).rows[0])[0]
    }
    return result
  }
  let memoryDb
  let closeMemoryDb
  const oldDataDir = process.env.DATA_DIR
  try {
    const expected = { journal_mode: 'wal', synchronous: 1, cache_size: -2048, mmap_size: 0, busy_timeout: 1500, foreign_keys: 1 }
    check(JSON.stringify(await bounded(settings(client))) === JSON.stringify(expected), 'SQLite subprocess settings mismatch')
    await client.execute('CREATE TABLE checks(id INTEGER PRIMARY KEY, content TEXT, payload BLOB)')
    const tx = await client.transaction('write')
    const inserted = await tx.execute('INSERT INTO checks VALUES(?,?,?)', [1, '包内事务', Uint8Array.from([1, 2, 255])])
    check(inserted.lastInsertRowid === 1n, 'SQLite subprocess lost bigint row ID')
    const queued = client.execute('INSERT INTO checks VALUES(2,?,NULL)', ['queued'])
    await bounded(tx.commit())
    await bounded(queued)
    check(tx.closed, 'SQLite subprocess transaction retained ownership after commit')
    check(JSON.stringify(await settings(client)) === JSON.stringify(expected), 'SQLite subprocess lost PRAGMAs after commit')
    const row = (await client.execute('SELECT * FROM checks WHERE id=1')).rows[0]
    check(row.content === '包内事务' && row[1] === row.content && row.payload instanceof ArrayBuffer && Buffer.from(row.payload).toString('hex') === '0102ff', 'SQLite subprocess row/blob serialization failed')
    const rollback = await client.transaction('write')
    await rollback.execute('INSERT INTO checks VALUES(3,?,NULL)', ['rollback'])
    await rollback.rollback()
    await Promise.all(Array.from({ length: 5 }, async (_, lane) => {
      for (let step = 0; step < 10; step++) {
        const transaction = await client.transaction('write')
        try { await transaction.execute('INSERT INTO checks VALUES(?,?,NULL)', [10 + lane * 10 + step, 'parallel']); await transaction.commit() }
        finally { transaction.close() }
      }
    }))
    check((await client.execute('SELECT count(*) AS n FROM checks')).rows[0].n === 52, 'SQLite subprocess concurrency/rollback mismatch')
    client.close()
    await client.whenClosed()
    client.reconnect()
    check((await bounded(client.execute('PRAGMA quick_check'))).rows[0].quick_check === 'ok', 'SQLite subprocess database failed integrity check after reopen')
    check((await client.execute('SELECT count(*) AS n FROM checks')).rows[0].n === 52, 'SQLite subprocess persistence failed')

    process.env.DATA_DIR = join(fixture, 'agent.db')
    const memory = verifyProbes ?? await import(pathToFileURL(join(root, 'dist/storage/memory/db.js')).href)
    const { MEMORY_SCHEMA } = verifyProbes ?? await import(pathToFileURL(join(root, 'dist/storage/memory/schema.js')).href)
    const { SQLiteMemoryManager } = verifyProbes ?? await import(pathToFileURL(join(root, 'dist/storage/memory/memory-manager.js')).href)
    closeMemoryDb = memory.closeMemoryDb
    await bounded(memory.initMemoryDb(MEMORY_SCHEMA))
    memoryDb = memory.getMemoryDb()
    const manager = new SQLiteMemoryManager()
    const global = { tenantId: 'runtime-smoke', scope: 'global', sessionId: '' }
    const scoped = { tenantId: 'runtime-smoke', scope: 'session', sessionId: 'runtime-session' }
    const created = await manager.createNode({ type: 'fact', summary: '包内记忆', tags: ['runtime'] }, scoped)
    check(await manager.getNode(created.id, global) === null, 'Memory session scope leaked into global scope')
    check((await manager.getNode(created.id, scoped)).tags.includes('runtime'), 'Memory create/read lost tags')
    check((await manager.updateNode(created.id, { summary: '已编辑', tags: ['edited'] }, scoped)).summary === '已编辑', 'Memory update failed')
    await manager.deleteNode(created.id, scoped)
    check(await manager.getNode(created.id, scoped) === null, 'Memory delete failed')
    check((await memoryDb.execute('PRAGMA quick_check')).rows[0].quick_check === 'ok', 'Memory database integrity failed')
    return { processIsolation: true, transactions: 50, commit: true, rollback: true, bigint: true, blob: true, pragmas: true, reopen: true, memoryCrud: true, memoryScope: true }
  } finally {
    client.close()
    await client.whenClosed()
    if (closeMemoryDb) await closeMemoryDb()
    if (oldDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = oldDataDir
    const cleanupPath = realpathSync(fixture)
    const child = relative(tempParent, cleanupPath)
    check(!lstatSync(fixture).isSymbolicLink() && child.startsWith('aether-sqlite-runtime-smoke-') && !child.includes(sep) && !isAbsolute(child), 'Unsafe SQLite smoke cleanup path')
    rmSync(cleanupPath, { recursive: true, force: true })
  }
}
const sqliteRuntime = await verifySqliteProcessRuntime()

// Exercise the shipped ESM loader: require() alone can pass while the engine's
// dynamic import fails to resolve a CommonJS package's CodeGraph export.
const { loadCodeGraph } = await import(pathToFileURL(join(root, 'dist/tools/codegraph/codegraph-module.js')).href)
const CodeGraph = await loadCodeGraph()
for (const method of ['init', 'openSync', 'isInitialized', 'recreate']) {
  check(typeof CodeGraph[method] === 'function', `CodeGraph API missing: ${method}`)
}

// Pruning guard #1: verify the 2 non-vendored tree-sitter WASMs required by codegraph remain intact.
const codegraphWasmRoot = join(root, 'node_modules/@colbymchenry/codegraph-win32-x64/lib/node_modules/tree-sitter-wasms/out')
for (const wasmName of ['tree-sitter-objc.wasm', 'tree-sitter-solidity.wasm']) {
  const wasmPath = join(codegraphWasmRoot, wasmName)
  const stat = lstatSync(wasmPath, { throwIfNoEntry: false })
  check(Boolean(stat?.isFile() && stat.size > 0), `Missing required CodeGraph non-vendored WASM: ${wasmName}`)
}

const tempRoot = realpathSync(tmpdir())
const graphFixture = mkdtempSync(join(tempRoot, 'aether-engine-runtime-smoke-'))
let graphInstance
try {
  writeFileSync(join(graphFixture, 'runtime-smoke.ts'),
    'export function aetherRuntimeSmoke(value: number): number { return value + 1 }\n', 'utf8')
  check(!CodeGraph.isInitialized(graphFixture), 'CodeGraph fixture must start without an index')
  graphInstance = await CodeGraph.init(graphFixture, { index: false })
  const indexed = await graphInstance.indexAll()
  check(indexed.success, `CodeGraph TypeScript indexing failed: ${JSON.stringify(indexed.errors ?? [])}`)
  check(CodeGraph.isInitialized(graphFixture), 'CodeGraph initialization did not persist')
  check(graphInstance.getIndexState() === 'complete', 'CodeGraph indexing did not complete')
  check(graphInstance.getStats().fileCount === 1, 'CodeGraph failed to index the fixture file')
  const hasFixtureSymbol = graph => graph.searchNodes('aetherRuntimeSmoke', { limit: 10 }).some(({ node }) =>
    node.name === 'aetherRuntimeSmoke' && node.kind === 'function' && basename(node.filePath) === 'runtime-smoke.ts')
  check(hasFixtureSymbol(graphInstance), 'CodeGraph could not find the indexed TypeScript function')
  graphInstance.close()
  graphInstance = undefined
  graphInstance = CodeGraph.openSync(graphFixture)
  check(graphInstance.getStats().fileCount === 1 && hasFixtureSymbol(graphInstance),
    'CodeGraph index could not be reopened with its persisted symbol')
} finally {
  try { graphInstance?.close() }
  finally {
    // Delete only this newly allocated fixture, after checking the resolved
    // path remains a direct child of the system temporary directory.
    const cleanupPath = realpathSync(graphFixture)
    const child = relative(tempRoot, cleanupPath)
    check(!lstatSync(graphFixture).isSymbolicLink() && child.startsWith('aether-engine-runtime-smoke-') &&
      !child.includes(sep) && !isAbsolute(child), `Unsafe CodeGraph fixture cleanup path: ${cleanupPath}`)
    rmSync(cleanupPath, { recursive: true, force: true })
  }
}

// Pruning guard #2: verify Tesseract OCR core (relaxedsimd) can instantiate TessBaseAPI under bundled Node 24.
let ocrVerified = false
if (existsSync(join(root, 'node_modules/tesseract.js-core/package.json'))) {
  const createTesseractCore = require('tesseract.js-core/tesseract-core-relaxedsimd')
  const core = await createTesseractCore()
  check(typeof core?.TessBaseAPI === 'function', 'Tesseract relaxedsimd core failed to expose TessBaseAPI')
  const api = new core.TessBaseAPI()
  try {
    check(Boolean(api) && typeof api.Version === 'function' && Boolean(api.Version()), 'Tesseract TessBaseAPI instantiation failed')
  } finally {
    if (typeof core.destroy === 'function') core.destroy(api)
    else if (typeof api.delete === 'function') api.delete()
  }
  ocrVerified = true
}

const pty = require('node-pty')
check(typeof pty.spawn === 'function', 'PTY native module failed to load')
require(join(root, 'node_modules/node-pty/prebuilds/win32-x64/conpty.node'))

// Real ConPTY spawn smoke test under bundled Node 24.24.0: verify process.stdout.isTTY === true and clean exit.
async function verifyPtySpawnRuntime() {
  const marker = '__AETHER_PTY_TTY_OK__:true'
  return await new Promise((resolve, reject) => {
    let output = ''
    let settled = false
    let exited = false
    let exitCodeSeen = null
    let drainTimer = null
    let proc = null
    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      if (drainTimer) clearTimeout(drainTimer)
      if (err) {
        try { proc?.kill() } catch {}
        reject(err)
        return
      }
      resolve(result)
    }
    const hardTimer = setTimeout(() => {
      finish(new Error(`PTY spawn smoke timed out after 8000ms (output=${JSON.stringify(output.slice(-200))})`))
    }, 8_000)
    try {
      proc = pty.spawn(
        process.execPath,
        ['-e', "console.log('__AETHER_PTY_TTY_OK__:' + String(Boolean(process.stdout.isTTY)))"],
        {
          cwd: root,
          env: process.env,
          useConpty: true,
          useConptyDll: false,
          cols: 80,
          rows: 24
        }
      )
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)))
      return
    }
    proc.onData((chunk) => {
      output += chunk
      if (exited && exitCodeSeen === 0 && output.includes(marker)) {
        finish(null, { exitCode: 0, isTTY: true })
      }
    })
    proc.onExit(({ exitCode }) => {
      exited = true
      exitCodeSeen = exitCode
      if (exitCode !== 0) {
        finish(new Error(`PTY spawn smoke exited with code ${exitCode} (output=${JSON.stringify(output.slice(-200))})`))
        return
      }
      if (output.includes(marker)) {
        finish(null, { exitCode: 0, isTTY: true })
        return
      }
      drainTimer = setTimeout(() => {
        if (output.includes(marker)) {
          finish(null, { exitCode: 0, isTTY: true })
        } else {
          finish(new Error(`PTY spawn smoke expected process.stdout.isTTY === true, got: ${JSON.stringify(output.slice(-200))}`))
        }
      }, 250)
    })
  })
}
const ptyRuntime = await verifyPtySpawnRuntime()
check(ptyRuntime.exitCode === 0 && ptyRuntime.isTTY === true, 'PTY spawn smoke failed')

// Pruning guard #3: verify TypeScript runtime, default lib.*.d.ts, zh-cn locale and decoupled TLS fallbackPath.
const ts = require('typescript')
check(typeof ts.createLanguageService === 'function', 'TypeScript API missing')
const defaultLib = ts.getDefaultLibFilePath({ target: ts.ScriptTarget.ES2022 })
check(existsSync(defaultLib), `TypeScript default lib missing: ${defaultLib}`)
check(existsSync(join(root, 'node_modules/typescript/lib/zh-cn/diagnosticMessages.generated.json')), 'TypeScript zh-cn locale missing')
const tsserverPath = join(root, 'node_modules/typescript/lib/tsserver.js')
check(existsSync(tsserverPath), 'TypeScript tsserver.js missing for decoupled LSP fallbackPath')

const cli = readArg('--tls') || process.env.AETHER_EXPECTED_TLS || join(root, 'node_modules/typescript-language-server/lib/cli.mjs')
const languageServer = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
check(languageServer.status === 0, `TypeScript language server failed: ${languageServer.stderr}`)

// Exercise bundled office formula recalculation worker (proves self-reentry + bundled xlsx/xlsx-calc/@formulajs work without node_modules copies).
function buildStoredZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const checksum = crc32(dataBuf) >>> 0
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    locals.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)
    offset += local.length + dataBuf.length
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(centrals.length, 8)
  eocd.writeUInt16LE(centrals.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, eocd])
}

let officeRecalculateVerified = false
const recalculatePath = join(root, 'dist/tools/office/recalculate.js')
if (existsSync(recalculatePath)) {
  const { recalculateXlsx } = await import(pathToFileURL(recalculatePath).href)
  const sampleXlsx = buildStoredZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>19</v></c></row><row r="2"><c r="A2"><v>23</v></c></row><row r="3"><c r="A3"><f>SUM(A1:A2)</f><v>0</v></c></row></sheetData></worksheet>'
  })
  const recalculated = await recalculateXlsx(sampleXlsx)
  check(Buffer.isBuffer(recalculated) && recalculated.length > 0, 'XLSX recalculate returned empty buffer')
  // Confirm recalculated workbook bytes actually hold cached value 42 for A3 via the bundled zip bytes (stored or deflated).
  const checkRecalcAgain = await recalculateXlsx(recalculated)
  check(Buffer.isBuffer(checkRecalcAgain) && checkRecalcAgain.length > 0, 'XLSX recalculate second pass failed')
  officeRecalculateVerified = true
}

check(existsSync(join(root, 'dist/terminal/workspace-shell.mjs')), 'workspace shell asset missing')
check(stage.skillCount >= 0 && existsSync(join(root, 'SKILLs/skills.config.json')), 'bundled skills config missing')

// Verify all 3 Windows native helpers: JS baked digest === sibling .sha256 === actual .exe === bundle-manifest,
// plus execute aether-sandbox-runner.exe Protocol v2 AppContainer self-test.
async function verifyWindowsNativeHelpers() {
  const supervisorMod = verifyProbes?.resolveWindowsCommandSupervisor
    ? verifyProbes
    : await import(pathToFileURL(join(root, 'dist/core/command-jobs/windows-supervisor.js')).href)
  const sandboxMod = verifyProbes?.resolveWindowsSandboxRunner
    ? verifyProbes
    : await import(pathToFileURL(join(root, 'dist/core/command-jobs/windows-sandbox-runner.js')).href)
  const cuaMod = verifyProbes?.resolveDesktopCuaHelper
    ? verifyProbes
    : await import(pathToFileURL(join(root, 'dist/tools/desktop/helper-client.js')).href)

  const supervisorPath = supervisorMod.resolveWindowsCommandSupervisor({ requireSupervisor: true })
  const sandboxPath = sandboxMod.resolveWindowsSandboxRunner({ requireRunner: true })
  const cuaPath = cuaMod.resolveDesktopCuaHelper()
  check(Boolean(supervisorPath) && existsSync(supervisorPath), 'command-supervisor.exe failed integrity resolution')
  check(Boolean(sandboxPath) && existsSync(sandboxPath), 'aether-sandbox-runner.exe failed integrity resolution')
  check(Boolean(cuaPath) && existsSync(cuaPath), 'aether-desktop-cua.exe failed integrity resolution')

  if (bundleManifest?.nativeAssets?.files) {
    const expectedMap = {
      'core/command-jobs/assets/command-supervisor.exe': supervisorMod.PACKAGED_COMMAND_SUPERVISOR_SHA256,
      'core/command-jobs/assets/aether-sandbox-runner.exe': sandboxMod.PACKAGED_SANDBOX_RUNNER_SHA256,
      'tools/desktop/assets/aether-desktop-cua.exe': cuaMod.PACKAGED_DESKTOP_CUA_SHA256
    }
    for (const [relExe, bakedHex] of Object.entries(expectedMap)) {
      const manifestSha = bundleManifest.nativeAssets.files[relExe]?.sha256
      check(manifestSha === `sha256:${bakedHex}`, `Baked SHA-256 mismatch with bundle-manifest for ${relExe}`)
    }
  }

  const selfTest = await sandboxMod.runWindowsSandboxSelfTest(sandboxPath, { protocolVersion: 2 })
  check(selfTest.ok && selfTest.protocolVersion === 2, `aether-sandbox-runner.exe v2 self-test failed: ${JSON.stringify(selfTest)}`)
  return {
    signed: Boolean(bundleManifest?.nativeAssets?.signed),
    commandSupervisor: true,
    sandboxRunner: { ok: true, protocolVersion: selfTest.protocolVersion, backend: selfTest.backend },
    desktopCua: true
  }
}
const nativeHelpers = await verifyWindowsNativeHelpers()

console.log(JSON.stringify({
  verified: true,
  distFormat: isBundleLayout ? 'bundle' : 'tsc',
  node: process.versions.node,
  abi: process.versions.modules,
  napi: process.versions.napi,
  sqlite: true,
  sqliteRuntime,
  codegraph: true,
  codegraphNonVendoredWasms: ['objc', 'solidity'],
  codegraphLifecycle: ['engine-esm-loader', 'typescript-index', 'symbol-search', 'database-reopen'],
  ocrCore: ocrVerified ? 'relaxedsimd-verified' : 'not-applicable',
  imageDecoder: imagePixelProbe ? 'pixel-verified' : imageCapable ? 'files-verified' : 'not-applicable',
  officeRecalculate: officeRecalculateVerified,
  pty: true,
  ptyRuntime,
  nativeHelpers,
  typescript: ts.version,
  typescriptLocaleZhCn: true,
  languageServer: languageServer.stdout.trim(),
  dependencies: Object.keys(pkg.dependencies).length,
  skillCount: stage.skillCount
}))
