/**
 * Bundled engine single-archive first-launch extraction, verification, fallback,
 * cancellation, cleanup, and renderer presentation contract tests.
 *
 * Pure Node/esbuild tests (no Electron window required); all fixtures live under
 * `.e2e-tmp/bundled-engine-init/` and are cleaned up after each test.
 */
import { expect, test, beforeEach, afterEach } from 'vitest'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  bundledRuntimeDirName,
  ensureBundledEngineReady,
  getReadyBundledRuntimeRoot,
  hasBundledEngineArchive,
  needsBundledEngineExtraction,
  pinBundledRuntime,
  readBundledEngineBundle
} from '../engine/bundled-archive'
import { connectionLabel, installProgressSummary } from '../../renderer/src/core/engine/connection-status'
import { presentResourceHealth } from '../../renderer/src/features/monitoring/engine-resource-presentation'
import type { EngineInstallProgress, EngineSnapshot } from '../../shared/ipc'

const root = resolve(__dirname, '../../..')
const fixtureRoot = join(root, '.e2e-tmp', 'bundled-engine-init')
const PLATFORM = 'win32-x64'
const BUILD_ID_A = 'sha256:' + 'a'.repeat(64)
const BUILD_ID_B = 'sha256:' + 'b'.repeat(64)

let runDir = ''
let savedRuntimesDir: string | undefined
let savedFallback: string | undefined

function createSampleArchive(baseDir: string, buildId: string, extraFile = 'hello.txt'): {
  resourcesPath: string
  archivePath: string
  metaPath: string
  archiveSha256: string
} {
  const stage = join(baseDir, 'stage-src')
  const resourcesPath = join(baseDir, 'resources')
  const bundleDir = join(resourcesPath, 'engine', PLATFORM)
  mkdirSync(join(stage, 'dist', 'runtime'), { recursive: true })
  mkdirSync(join(stage, 'dist', 'terminal'), { recursive: true })
  mkdirSync(join(stage, 'SKILLs'), { recursive: true })
  mkdirSync(bundleDir, { recursive: true })

  writeFileSync(join(stage, 'dist', 'main.js'), 'console.log("stub engine")\n', 'utf8')
  writeFileSync(join(stage, 'dist', 'terminal', 'workspace-shell.mjs'), 'export {}\n', 'utf8')
  writeFileSync(join(stage, 'dist', 'runtime', 'build-manifest.json'), JSON.stringify({
    version: '1.2.3-test',
    buildId,
    protocolVersion: 1,
    toolProfiles: ['general'],
    subagentSchemaVersion: 1
  }, null, 2), 'utf8')
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: 'aether-engine-stub', version: '1.2.3-test' }), 'utf8')
  writeFileSync(join(stage, 'SKILLs', 'skills.config.json'), JSON.stringify({ skills: [] }), 'utf8')
  writeFileSync(join(stage, extraFile), `payload-${buildId}\n`, 'utf8')
  mkdirSync(join(stage, 'dist', 'chunks'))
  writeFileSync(join(stage, 'dist/chunks/attachment.mjs'), 'export default 42')
  const files = ['dist/main.js', 'dist/terminal/workspace-shell.mjs', 'dist/runtime/build-manifest.json',
    'package.json', 'SKILLs/skills.config.json', extraFile, 'dist/chunks/attachment.mjs']
    .map(path => ({ path, bytes: statSync(join(stage, path)).size }))
  writeFileSync(join(stage, 'stage-manifest.json'), JSON.stringify({ schemaVersion: 1, buildId, files }))

  const tarPath = join(baseDir, 'engine.tar')
  const tarExe = process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
  execFileSync(tarExe, ['-cf', tarPath, '-C', stage, '.'], { windowsHide: true })
  const tarBytes = readFileSync(tarPath)
  const compressed = zstdCompressSync(tarBytes)
  const archivePath = join(bundleDir, 'engine.tar.zst')
  writeFileSync(archivePath, compressed)
  const archiveSha256 = 'sha256:' + createHash('sha256').update(compressed).digest('hex')
  const metaPath = join(bundleDir, 'engine-bundle.json')
  writeFileSync(metaPath, JSON.stringify({
    schemaVersion: 1,
    platform: PLATFORM,
    buildId,
    engineVersion: '1.2.3-test',
    archive: 'engine.tar.zst',
    archiveBytes: compressed.length,
    archiveSha256,
    fileCount: files.length + 1,
    unpackedBytes: tarBytes.length
  }, null, 2), 'utf8')
  rmSync(stage, { recursive: true, force: true })
  rmSync(tarPath, { force: true })
  return { resourcesPath, archivePath, metaPath, archiveSha256 }
}

function makeSnapshot(overrides: Partial<EngineSnapshot> = {}): EngineSnapshot {
  return {
    mode: 'embedded',
    phase: 'idle',
    baseUrl: '',
    port: null,
    pid: null,
    adopted: false,
    entryPath: null,
    runtimeSource: null,
    version: null,
    dataDir: null,
    error: null,
    installProgress: null,
    updatedAt: 1,
    ...overrides
  }
}

beforeEach(() => {
  savedRuntimesDir = process.env.AETHER_BUNDLED_RUNTIMES_DIR
  savedFallback = process.env.AETHER_BUNDLED_EXTRACT_FALLBACK
  mkdirSync(fixtureRoot, { recursive: true })
  runDir = mkdtempSync(join(fixtureRoot, 'case-'))
  process.env.AETHER_BUNDLED_RUNTIMES_DIR = join(runDir, 'bundled-runtimes')
  delete process.env.AETHER_BUNDLED_EXTRACT_FALLBACK
})

afterEach(() => {
  if (savedRuntimesDir === undefined) delete process.env.AETHER_BUNDLED_RUNTIMES_DIR
  else process.env.AETHER_BUNDLED_RUNTIMES_DIR = savedRuntimesDir
  if (savedFallback === undefined) delete process.env.AETHER_BUNDLED_EXTRACT_FALLBACK
  else process.env.AETHER_BUNDLED_EXTRACT_FALLBACK = savedFallback
  if (runDir && dirname(runDir) === fixtureRoot && basename(runDir).startsWith('case-')) {
    rmSync(runDir, { recursive: true, force: true })
  }
  runDir = ''
})

test('first-launch unpack extracts once, verifies SHA-256, reports progress, and reuses cache', async () => {
  const { resourcesPath } = createSampleArchive(runDir, BUILD_ID_A)
  expect(readBundledEngineBundle(resourcesPath, PLATFORM)?.buildId).toBe(BUILD_ID_A)
  expect(hasBundledEngineArchive(resourcesPath, PLATFORM)).toBe(true)
  expect(needsBundledEngineExtraction(resourcesPath, PLATFORM)).toBe(true)
  expect(getReadyBundledRuntimeRoot(resourcesPath, PLATFORM)).toBeNull()

  const progressEvents: EngineInstallProgress[] = []
  const unpacked = await ensureBundledEngineReady({
    resourcesPath,
    platform: PLATFORM,
    onProgress: (p) => progressEvents.push(p)
  })
  expect(unpacked).toBe(join(runDir, 'bundled-runtimes', bundledRuntimeDirName(BUILD_ID_A)))
  expect(existsSync(join(unpacked!, 'dist', 'main.js'))).toBe(true)
  expect(existsSync(join(unpacked!, '.ready.json'))).toBe(true)
  expect(readFileSync(join(unpacked!, 'hello.txt'), 'utf8')).toContain(BUILD_ID_A)
  expect(progressEvents.some(e => e.phase === 'preparing')).toBe(true)
  expect(progressEvents.some(e => e.phase === 'extracting')).toBe(true)
  expect(progressEvents.at(-1)).toMatchObject({ phase: 'verifying', percent: 100 })
  expect(needsBundledEngineExtraction(resourcesPath, PLATFORM)).toBe(false)
  expect(getReadyBundledRuntimeRoot(resourcesPath, PLATFORM)).toBe(unpacked)

  // Second launch must hit cache immediately with zero progress emissions.
  const secondEvents: EngineInstallProgress[] = []
  const cached = await ensureBundledEngineReady({
    resourcesPath,
    platform: PLATFORM,
    onProgress: (p) => secondEvents.push(p)
  })
  expect(cached).toBe(unpacked)
  expect(secondEvents).toEqual([])
})

test('pure-JS tar stream fallback extracts ./-prefixed archive identically', async () => {
  process.env.AETHER_BUNDLED_EXTRACT_FALLBACK = '1'
  const { resourcesPath } = createSampleArchive(runDir, BUILD_ID_A, 'fallback-check.txt')
  const unpacked = await ensureBundledEngineReady({ resourcesPath, platform: PLATFORM })
  expect(unpacked).not.toBeNull()
  expect(readFileSync(join(unpacked!, 'fallback-check.txt'), 'utf8')).toContain(BUILD_ID_A)
  expect(existsSync(join(unpacked!, 'dist', 'runtime', 'build-manifest.json'))).toBe(true)
})

test('corrupted archive fails SHA-256 verification and cleans up staging and lock files', async () => {
  const { resourcesPath, metaPath } = createSampleArchive(runDir, BUILD_ID_A)
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
  meta.archiveSha256 = 'sha256:' + '0'.repeat(64)
  writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8')

  await expect(ensureBundledEngineReady({ resourcesPath, platform: PLATFORM })).rejects.toThrow(/SHA-256 不匹配/)
  const entries = readdirSync(join(runDir, 'bundled-runtimes'))
  expect(entries).toEqual([])
  expect(getReadyBundledRuntimeRoot(resourcesPath, PLATFORM)).toBeNull()
})

test('pre-aborted signal cancels before extraction and leaves no staging or lock artifacts', async () => {
  const { resourcesPath } = createSampleArchive(runDir, BUILD_ID_A)
  const controller = new AbortController()
  controller.abort(new Error('用户取消初始化'))

  await expect(ensureBundledEngineReady({
    resourcesPath,
    platform: PLATFORM,
    signal: controller.signal
  })).rejects.toThrow(/用户取消初始化/)
  const entries = existsSync(join(runDir, 'bundled-runtimes'))
    ? readdirSync(join(runDir, 'bundled-runtimes'))
    : []
  expect(entries).toEqual([])
})

test('upgrading to a new buildId unpacks the new runtime and removes stale old versions', async () => {
  const oldDir = join(runDir, 'bundled-runtimes', bundledRuntimeDirName(BUILD_ID_A))
  mkdirSync(oldDir, { recursive: true })
  writeFileSync(join(oldDir, 'stale.txt'), 'old', 'utf8')

  const { resourcesPath } = createSampleArchive(runDir, BUILD_ID_B, 'new-version.txt')
  const unpacked = await ensureBundledEngineReady({ resourcesPath, platform: PLATFORM })
  expect(unpacked).toBe(join(runDir, 'bundled-runtimes', bundledRuntimeDirName(BUILD_ID_B)))
  expect(existsSync(oldDir)).toBe(false)
  expect(statSync(join(unpacked!, 'new-version.txt')).isFile()).toBe(true)
})

test('first boot preserves the previous runtime reserved for rollback', async () => {
  const a = createSampleArchive(join(runDir, 'a'), BUILD_ID_A)
  const dir = (await ensureBundledEngineReady({ ...a, platform: PLATFORM }))!
  writeFileSync(join(dirname(dir), `.rollback-${bundledRuntimeDirName(BUILD_ID_A)}`), '1.1.3')
  const b = createSampleArchive(join(runDir, 'b'), BUILD_ID_B)
  await ensureBundledEngineReady({ ...b, platform: PLATFORM })
  expect(existsSync(dir)).toBe(true)
})

test('another build cannot prune a lazy import until child close; legacy caches stay untouched', async () => {
  const a = createSampleArchive(join(runDir, 'a'), BUILD_ID_A)
  const dir = (await ensureBundledEngineReady({ ...a, platform: PLATFORM }))!
  const legacy = join(dirname(dir), 'b-aaaaaaaaaaaaaaaa')
  mkdirSync(legacy)
  const pin = pinBundledRuntime(a.resourcesPath, PLATFORM)!
  const child = spawn(process.execPath, ['-e', `process.stdin.once('data', async () => {
    const m = await import(process.argv[1]); process.exit(m.default === 42 ? 0 : 1)
  })`, pathToFileURL(join(dir, 'dist/chunks/attachment.mjs')).href], { windowsHide: true })
  const closed = once(child, 'close')
  try {
    pin.bind(child.pid, closed)
    pin.release()
    const b = createSampleArchive(join(runDir, 'b'), BUILD_ID_B)
    await ensureBundledEngineReady({ ...b, platform: PLATFORM })
    expect(existsSync(legacy)).toBe(true)
    child.stdin.end('load')
    expect((await closed)[0]).toBe(0)
    const c = createSampleArchive(join(runDir, 'c'), 'sha256:' + 'c'.repeat(64))
    await ensureBundledEngineReady({ ...c, platform: PLATFORM })
    expect(existsSync(dir)).toBe(false)
  } finally {
    if (child.exitCode === null) child.kill()
    await closed
  }
})

test('rejects damaged cache even with ready marker, defers repair until last pin releases', async () => {
  const { resourcesPath } = createSampleArchive(runDir, BUILD_ID_A)
  const options = { resourcesPath, platform: PLATFORM }
  const dir = (await ensureBundledEngineReady(options))!
  const chunk = join(dir, 'dist/chunks/attachment.mjs')
  const pin = pinBundledRuntime(resourcesPath, PLATFORM)!
  writeFileSync(chunk, 'bad')
  expect(getReadyBundledRuntimeRoot(resourcesPath, PLATFORM)).toBeNull()
  await expect(ensureBundledEngineReady(options)).rejects.toThrow(/仍在使用/)
  expect(readFileSync(chunk, 'utf8')).toBe('bad')
  pin.release()
  rmSync(chunk)
  expect(needsBundledEngineExtraction(resourcesPath, PLATFORM)).toBe(true)
  await ensureBundledEngineReady(options)
  expect(readFileSync(chunk, 'utf8')).toBe('export default 42')
})

test('renderer connection-status and monitor presentation format installing progress cleanly', () => {
  const extracting = makeSnapshot({
    phase: 'installing',
    installProgress: { phase: 'extracting', percent: 42.4, message: '正在初始化内置引擎（42%）…' }
  })
  expect(connectionLabel(extracting)).toBe('初始化中 42%')
  expect(installProgressSummary(extracting)).toEqual({
    phase: 'extracting',
    percent: 42,
    message: '正在初始化内置引擎（42%）…'
  })
  expect(presentResourceHealth(extracting, null, Date.now(), false)).toEqual({
    label: '正在初始化',
    state: 'unknown'
  })

  const indeterminate = makeSnapshot({
    phase: 'installing',
    installProgress: { phase: 'preparing', percent: null, message: '等待另一实例完成内置引擎初始化…' }
  })
  expect(connectionLabel(indeterminate)).toBe('初始化中')
  expect(installProgressSummary(indeterminate)).toEqual({
    phase: 'preparing',
    percent: null,
    message: '等待另一实例完成内置引擎初始化…'
  })

  expect(installProgressSummary(makeSnapshot({ phase: 'ready' }))).toBeNull()
})
