/**
 * Packaged bundled engine archive manager.
 *
 * Packaged Windows builds ship `resources/engine/<platform>/engine.tar.zst` +
 * `engine-bundle.json` instead of tens of thousands of loose files. On first
 * launch (or after an upgrade to a new `buildId`), this module unpacks the
 * archive once into machine-local storage (`%LOCALAPPDATA%/aether-code/engine/bundled-runtimes`)
 * with SHA-256 verification, cross-process locking, disk-space preflight,
 * abortable streaming progress, and atomic directory publish.
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  closeSync
} from 'node:fs'
import { lstat, readdir, rm, statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { createZstdDecompress } from 'node:zlib'
import type { EngineInstallProgress } from '../../shared/ipc'
import { parseEngineManifest } from './protocol'
import { extractTarStream } from './tgz-extract'
import { logger } from './logger'

const BUNDLE_META_FILE = 'engine-bundle.json'
const READY_MARKER_FILE = '.ready.json'
const STALE_LOCK_MS = 10 * 60 * 1000
const LOCK_POLL_MS = 400
const PROGRESS_THROTTLE_MS = 120
const SPACE_HEADROOM_BYTES = 64 * 1024 * 1024

const REQUIRED_UNPACKED_FILES = [
  'dist/main.js',
  'dist/runtime/build-manifest.json',
  'dist/terminal/workspace-shell.mjs',
  'package.json',
  'SKILLs/skills.config.json',
  'stage-manifest.json'
] as const

export interface BundledEngineBundleMeta {
  schemaVersion: 1
  platform: string
  buildId: string
  engineVersion: string
  archive: string
  archiveBytes: number
  archiveSha256: string
  fileCount: number
  unpackedBytes: number
  skillCount?: number
  nodeVersion?: string
  pruneRuleHash?: string
  cacheKey?: string
}

interface ReadyMarker {
  schemaVersion: 1
  buildId: string
  archiveSha256: string
  engineVersion: string
  fileCount: number
  unpackedBytes: number
  readyAt: number
}

interface LockFileRecord {
  pid: number
  startedAt: number
  buildId: string
}

const inProcessTasks = new Map<string, Promise<string>>()

function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function bundledArchiveDir(resourcesPath: string, platform: string): string {
  return join(resourcesPath, 'engine', platform)
}

/** Machine-local (non-roaming) cache directory shared across isolated desktop profiles. */
export function bundledRuntimesRoot(): string {
  const override = process.env.AETHER_BUNDLED_RUNTIMES_DIR?.trim()
  if (override) return resolve(override)
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
    return join(localAppData, 'aether-code', 'engine', 'bundled-runtimes')
  }
  return join(homedir(), '.cache', 'aether-code', 'engine', 'bundled-runtimes')
}

export function bundledRuntimeDirName(buildId: string): string {
  const hex = buildId.startsWith('sha256:') ? buildId.slice('sha256:'.length) : buildId
  // Legacy clients recursively prune every b-* directory, ignoring leases.
  return `v2-${hex.slice(0, 16)}`
}

export function readBundledEngineBundle(resourcesPath: string, platform: string): BundledEngineBundleMeta | null {
  const metaPath = join(bundledArchiveDir(resourcesPath, platform), BUNDLE_META_FILE)
  if (!existsSync(metaPath)) return null
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>
  } catch {
    throw new Error('内置引擎归档清单已损坏，请重新安装完整的 Aether 客户端，或连接其他引擎。')
  }
  if (
    parsed.schemaVersion !== 1 ||
    typeof parsed.platform !== 'string' ||
    parsed.platform !== platform ||
    !isSha256Digest(parsed.buildId) ||
    typeof parsed.engineVersion !== 'string' ||
    !parsed.engineVersion.trim() ||
    parsed.archive !== 'engine.tar.zst' ||
    !isPositiveSafeInt(parsed.archiveBytes) ||
    !isSha256Digest(parsed.archiveSha256) ||
    !isPositiveSafeInt(parsed.fileCount) ||
    !isPositiveSafeInt(parsed.unpackedBytes)
  ) {
    throw new Error('内置引擎归档清单无效或不兼容，请重新安装完整的 Aether 客户端，或连接其他引擎。')
  }
  return parsed as unknown as BundledEngineBundleMeta
}

export function hasBundledEngineManifest(resourcesPath: string, platform: string): boolean {
  return existsSync(join(bundledArchiveDir(resourcesPath, platform), BUNDLE_META_FILE))
}

export function needsBundledEngineExtraction(resourcesPath: string | undefined, platform: string): boolean {
  if (!resourcesPath || !hasBundledEngineManifest(resourcesPath, platform)) return false
  return getReadyBundledRuntimeRoot(resourcesPath, platform) === null
}

export function hasBundledEngineArchive(resourcesPath: string, platform: string): boolean {
  try {
    const meta = readBundledEngineBundle(resourcesPath, platform)
    if (!meta) return false
    const archivePath = join(bundledArchiveDir(resourcesPath, platform), meta.archive)
    const stat = lstatSync(archivePath, { throwIfNoEntry: false })
    return Boolean(stat?.isFile() && !stat.isSymbolicLink() && stat.size === meta.archiveBytes)
  } catch {
    return false
  }
}

function isBundledRuntimeReady(targetDir: string, meta: BundledEngineBundleMeta): boolean {
  try {
    const dirStat = lstatSync(targetDir, { throwIfNoEntry: false })
    if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) return false
    const markerPath = join(targetDir, READY_MARKER_FILE)
    const markerStat = lstatSync(markerPath, { throwIfNoEntry: false })
    if (!markerStat?.isFile() || markerStat.isSymbolicLink()) return false
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<ReadyMarker>
    if (
      marker.schemaVersion !== 1 ||
      marker.buildId !== meta.buildId ||
      marker.archiveSha256 !== meta.archiveSha256
    ) {
      return false
    }
    verifyExtractedStage(targetDir, meta)
    return true
  } catch {
    return false
  }
}

/** Return the unpacked bundled engine root when already initialized on disk; null if unpacking is still needed or no archive exists. */
export function getReadyBundledRuntimeRoot(resourcesPath: string, platform: string): string | null {
  let meta: BundledEngineBundleMeta | null
  try {
    meta = readBundledEngineBundle(resourcesPath, platform)
  } catch {
    return null
  }
  if (!meta) return null
  const targetDir = join(bundledRuntimesRoot(), bundledRuntimeDirName(meta.buildId))
  return isBundledRuntimeReady(targetDir, meta) ? targetDir : null
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return code !== 'ESRCH'
  }
}

function tryAcquireLock(lockPath: string, buildId: string): boolean {
  try {
    const fd = openSync(lockPath, 'wx', 0o600)
    try {
      const record: LockFileRecord = { pid: process.pid, startedAt: Date.now(), buildId }
      writeFileSync(fd, JSON.stringify(record) + '\n', 'utf8')
    } finally {
      closeSync(fd)
    }
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code !== 'EEXIST') throw error
    try {
      const raw = readFileSync(lockPath, 'utf8')
      const record = JSON.parse(raw) as Partial<LockFileRecord>
      if (isPositiveSafeInt(record.pid) && !isProcessAlive(record.pid)) {
        rmSync(lockPath, { force: true })
        return tryAcquireLock(lockPath, buildId)
      }
    } catch {
      // Lock file disappeared or is unreadable mid-write; let caller retry.
    }
    return false
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('已取消引擎初始化'))
  return new Promise((resolvePromise, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('已取消引擎初始化'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function renameWithRetry(source: string, destination: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      renameSync(source, destination)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt === 19) throw error
      await sleep(250)
    }
  }
  throw lastError
}

async function safeRemoveChild(parent: string, childPath: string): Promise<void> {
  const resolvedParent = resolve(parent)
  const resolvedChild = resolve(childPath)
  const rel = relative(resolvedParent, resolvedChild)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep) || isAbsolute(rel)) {
    throw new Error(`拒绝清理越界目录：${childPath}`)
  }
  const info = await lstat(resolvedChild).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info || info.isSymbolicLink()) return
  await rm(resolvedChild, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

// Readers publish a unique pin before checking the writer lock. Writers take
// the lock before scanning pins. Neither side can miss the other and proceed.
export function pinBundledRuntime(resourcesPath: string, platform: string): {
  bind(pid: number | undefined, closed: Promise<unknown>): void
  release(): void
} | null {
  const meta = readBundledEngineBundle(resourcesPath, platform)
  if (!meta) return null
  const root = bundledRuntimesRoot()
  const name = bundledRuntimeDirName(meta.buildId)
  const pin = join(root, `.use-${name}-${randomUUID()}`)
  const host = `${pin}-${process.pid}`
  writeFileSync(host, '', { flag: 'wx' })
  let bound = false
  const remove = (file: string): void => {
    try { rmSync(file, { force: true }) } catch { /* stale pins expire by PID */ }
  }
  try {
    if (lstatSync(join(root, `.lock-${name}.json`), { throwIfNoEntry: false }) ||
        !isBundledRuntimeReady(join(root, name), meta)) {
      throw new Error('内置引擎缓存正在更新或已损坏，请稍后重试。')
    }
    return {
      bind(pid, closed) {
        const child = pid ? `${pin}-${pid}` : null
        bound = true
        void closed.then(() => {
          if (child) remove(child)
          remove(host)
        })
        if (child) writeFileSync(child, '', { flag: 'wx' })
      },
      release() { if (!bound) remove(host) }
    }
  } catch (error) {
    remove(host)
    throw error
  }
}

function inUse(root: string, name: string): boolean {
  for (const file of readdirSync(root)) {
    if (!file.startsWith(`.use-${name}-`)) continue
    const pid = Number(file.slice(file.lastIndexOf('-') + 1))
    if (!isPositiveSafeInt(pid) || isProcessAlive(pid)) return true
    rmSync(join(root, file), { force: true })
  }
  return false
}

async function cleanupStaleStagingDirs(root: string): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }
  const cutoff = Date.now() - STALE_LOCK_MS
  for (const name of entries) {
    const match = /^\.stage-(v2-[a-f0-9]{16})-/.exec(name)
    if (!match || existsSync(join(root, `.lock-${match[1]}.json`))) continue
    const full = join(root, name)
    try {
      const stat = await lstat(full)
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      if (stat.mtimeMs < cutoff) await safeRemoveChild(root, full)
    } catch {
      // Best-effort cleanup of abandoned staging directories.
    }
  }
}

async function cleanupOldVersions(root: string, keepDirName: string): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }
  for (const name of entries) {
    if (!/^v2-[a-f0-9]{16}$/.test(name) || name === keepDirName) continue
    const lock = join(root, `.lock-${name}.json`)
    try {
      if (!tryAcquireLock(lock, name)) continue
      try {
        const source = join(root, name)
        if (inUse(root, name) || !lstatSync(source).isDirectory()) continue
        // Keep the previous bundle through first boot; abandoned reservations expire.
        const reservation = join(root, `.rollback-${name}`)
        const pin = lstatSync(reservation, { throwIfNoEntry: false })
        if (pin?.isFile()) {
          if (Date.now() - pin.mtimeMs < 7 * 86400_000) continue
          await rm(reservation, { force: true })
        }
        const trash = join(root, `.stage-${name}-${randomUUID()}`)
        renameSync(source, trash)
        await safeRemoveChild(root, trash)
      } finally {
        await rm(lock, { force: true }).catch(() => {})
      }
    } catch {
      // Cleanup is opportunistic; never delete in place or fail a new launch.
    }
  }
}

async function assertDiskSpace(root: string, requiredBytes: number): Promise<void> {
  try {
    const stats = await statfs(root)
    const availableBytes = Number(stats.bavail) * Number(stats.bsize)
    if (Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
      const needMb = Math.ceil(requiredBytes / (1024 * 1024))
      const freeMb = Math.max(0, Math.floor(availableBytes / (1024 * 1024)))
      throw new Error(`磁盘空间不足，无法初始化内置引擎（至少需要 ${needMb} MB，当前可用 ${freeMb} MB）。请清理本地磁盘空间后重试。`)
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('磁盘空间不足')) throw error
    // Ignore unsupported filesystem errors on unusual drives.
  }
}

function resolveWindowsTarExecutable(): string | null {
  if (process.platform !== 'win32' || process.env.AETHER_BUNDLED_EXTRACT_FALLBACK === '1') return null
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  const candidate = join(sysRoot, 'System32', 'tar.exe')
  return existsSync(candidate) ? candidate : null
}

async function extractZstdArchive(
  archivePath: string,
  meta: BundledEngineBundleMeta,
  stageDir: string,
  signal: AbortSignal | undefined,
  onProgress?: (progress: EngineInstallProgress) => void
): Promise<string> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  let processedBytes = 0
  let lastEmitAt = 0
  let lastPercent = -1

  const emitExtractProgress = (force = false): void => {
    if (!onProgress) return
    const now = Date.now()
    const percent = Math.min(95, Math.floor((processedBytes / meta.archiveBytes) * 95))
    if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS && percent < lastPercent + 2) return
    lastEmitAt = now
    lastPercent = percent
    onProgress({
      phase: 'extracting',
      percent,
      message: `正在初始化内置引擎（${percent}%）…`
    })
  }

  emitExtractProgress(true)

  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk)
      processedBytes += chunk.length
      emitExtractProgress()
      callback(null, chunk)
    }
  })

  const source = createReadStream(archivePath, { highWaterMark: 256 * 1024 })
  const zstd = createZstdDecompress()
  const tarExe = resolveWindowsTarExecutable()

  if (tarExe) {
    await new Promise<void>((resolvePromise, reject) => {
      let settled = false
      let stderrTail = ''
      const child = spawn(tarExe, ['-xf', '-', '-C', stageDir], {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true
      })

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
        source.destroy()
        meter.destroy()
        zstd.destroy()
      }

      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        if (child.exitCode === null && !child.killed) {
          let finished = false
          const done = (): void => {
            if (finished) return
            finished = true
            clearTimeout(killTimer)
            reject(error)
          }
          const killTimer = setTimeout(done, 3_000)
          child.once('close', done)
          try {
            child.kill()
          } catch {
            done()
          }
          return
        }
        reject(error)
      }

      const onAbort = (): void => {
        fail(signal?.reason ?? new Error('已取消内置引擎初始化'))
      }

      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1024)
      })
      child.once('error', (error) => fail(new Error(`启动系统解压工具失败：${error.message}`)))
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        // EPIPE is handled via child close with non-zero exit code unless already aborted.
        if (error.code !== 'EPIPE') fail(error)
      })
      source.on('error', fail)
      meter.on('error', fail)
      zstd.on('error', (error) => fail(new Error(`内置引擎压缩包解压失败：${error.message}`)))

      child.once('close', (code, exitSignal) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        if (code === 0) {
          resolvePromise()
        } else {
          const detail = stderrTail.trim()
          reject(new Error(`内置引擎解压失败（退出码 ${code ?? exitSignal ?? '未知'}）${detail ? `：${detail}` : ''}`))
        }
      })

      source.pipe(meter).pipe(zstd).pipe(child.stdin)
    })
  } else {
    const onAbort = (): void => {
      source.destroy()
      meter.destroy()
      zstd.destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    source.on('error', (error) => zstd.destroy(error))
    meter.on('error', (error) => zstd.destroy(error))
    source.pipe(meter).pipe(zstd)
    try {
      await extractTarStream(zstd as AsyncIterable<Buffer>, stageDir, {
        allowDotPrefix: true,
        signal,
        limits: {
          maxExpandedBytes: Math.max(2 * 1024 * 1024 * 1024, meta.unpackedBytes * 2),
          maxEntries: Math.max(100_000, meta.fileCount * 2)
        }
      })
    } finally {
      signal?.removeEventListener('abort', onAbort)
      source.destroy()
      meter.destroy()
      zstd.destroy()
    }
  }

  return `sha256:${hash.digest('hex')}`
}

function verifyExtractedStage(stageDir: string, meta: BundledEngineBundleMeta): void {
  for (const rel of REQUIRED_UNPACKED_FILES) {
    const full = join(stageDir, rel)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.isSymbolicLink()) {
      throw new Error(`内置引擎解压后缺少关键文件（${rel}），请重试或重新安装客户端。`)
    }
  }
  const manifestPath = join(stageDir, 'dist', 'runtime', 'build-manifest.json')
  let manifest: ReturnType<typeof parseEngineManifest>
  try {
    manifest = parseEngineManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
  } catch {
    throw new Error('内置引擎构建清单校验失败，请重新安装完整的 Aether 客户端。')
  }
  const inventory = JSON.parse(readFileSync(join(stageDir, 'stage-manifest.json'), 'utf8'))
  if (inventory.schemaVersion !== 1 || inventory.buildId !== meta.buildId ||
      !Array.isArray(inventory.files) || inventory.files.length !== meta.fileCount - 1) {
    throw new Error('内置引擎文件清单不完整，请重新安装客户端。')
  }
  const seen = new Set<string>()
  for (const { path, bytes } of inventory.files) {
    if (typeof path !== 'string' || !path || /[:\\]/.test(path) || path.split('/').some(part => !part || part === '..' || part === '.') || seen.has(path)) {
      throw new Error('内置引擎文件清单路径无效。')
    }
    seen.add(path)
    const stat = lstatSync(join(stageDir, path), { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size !== bytes) throw new Error(`内置引擎文件缺失或大小异常：${path}`)
  }
  if (manifest.buildId !== meta.buildId) {
    throw new Error('内置引擎构建标识与安装包清单不一致，请重新安装完整的 Aether 客户端。')
  }
}

async function performExtractWithLock(
  resourcesPath: string,
  platform: string,
  meta: BundledEngineBundleMeta,
  signal: AbortSignal | undefined,
  onProgress?: (progress: EngineInstallProgress) => void
): Promise<string> {
  const root = bundledRuntimesRoot()
  mkdirSync(root, { recursive: true })
  const dirName = bundledRuntimeDirName(meta.buildId)
  const targetDir = join(root, dirName)
  if (isBundledRuntimeReady(targetDir, meta)) return targetDir

  const lockPath = join(root, `.lock-${dirName}.json`)
  let hasLock = false
  let announcedWaiting = false
  while (!hasLock) {
    signal?.throwIfAborted()
    if (isBundledRuntimeReady(targetDir, meta)) return targetDir
    hasLock = tryAcquireLock(lockPath, meta.buildId)
    if (!hasLock) {
      if (!announcedWaiting) {
        announcedWaiting = true
        onProgress?.({
          phase: 'preparing',
          percent: null,
          message: '等待另一实例完成内置引擎初始化…'
        })
      }
      await sleep(LOCK_POLL_MS, signal)
    }
  }

  let stageDir = ''
  try {
    if (isBundledRuntimeReady(targetDir, meta)) return targetDir
    onProgress?.({
      phase: 'preparing',
      percent: 0,
      message: '正在准备初始化内置引擎…'
    })
    const archivePath = join(bundledArchiveDir(resourcesPath, platform), meta.archive)
    const archiveStat = lstatSync(archivePath, { throwIfNoEntry: false })
    if (!archiveStat?.isFile() || archiveStat.isSymbolicLink() || archiveStat.size !== meta.archiveBytes) {
      throw new Error('内置引擎压缩包缺失或大小不匹配，请重新安装完整的 Aether 客户端，或连接其他引擎。')
    }
    const requiredBytes = Math.ceil(meta.unpackedBytes * 1.5) + SPACE_HEADROOM_BYTES
    await assertDiskSpace(root, requiredBytes)
    await cleanupStaleStagingDirs(root)

    const startedAt = Date.now()
    stageDir = mkdtempSync(join(root, `.stage-${dirName}-`))
    const actualSha = await extractZstdArchive(archivePath, meta, stageDir, signal, onProgress)
    signal?.throwIfAborted()
    if (actualSha !== meta.archiveSha256) {
      throw new Error('内置引擎压缩包完整性校验失败（SHA-256 不匹配），请重新安装完整的 Aether 客户端。')
    }

    onProgress?.({
      phase: 'verifying',
      percent: 97,
      message: '正在校验内置引擎完整性…'
    })
    verifyExtractedStage(stageDir, meta)

    const marker: ReadyMarker = {
      schemaVersion: 1,
      buildId: meta.buildId,
      archiveSha256: meta.archiveSha256,
      engineVersion: meta.engineVersion,
      fileCount: meta.fileCount,
      unpackedBytes: meta.unpackedBytes,
      readyAt: Date.now()
    }
    writeFileSync(join(stageDir, READY_MARKER_FILE), JSON.stringify(marker, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600
    })

    signal?.throwIfAborted()
    let retired: string | undefined
    if (existsSync(targetDir)) {
      if (inUse(root, dirName)) throw new Error('内置引擎仍在使用，请关闭其他实例后重试修复。')
      retired = join(root, `.stage-${dirName}-${randomUUID()}`)
      await renameWithRetry(targetDir, retired)
    }
    try {
      await renameWithRetry(stageDir, targetDir)
      stageDir = ''
    } catch (error) {
      if (retired && !existsSync(targetDir)) await renameWithRetry(retired, targetDir)
      throw error
    }
    if (retired) {
      try { await safeRemoveChild(root, retired) } catch { /* retry on a later extraction */ }
    }

    onProgress?.({
      phase: 'verifying',
      percent: 100,
      message: '内置引擎初始化完成'
    })
    logger.info(
      `内置引擎首次初始化完成（version=${meta.engineVersion}, files=${meta.fileCount}, 耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`
    )
    await cleanupOldVersions(root, dirName)
    return targetDir
  } finally {
    if (stageDir && existsSync(stageDir)) {
      try {
        await safeRemoveChild(root, stageDir)
      } catch (cleanupError) {
        logger.warn(`清理引擎初始化临时目录失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      }
    }
    if (hasLock) {
      try {
        rmSync(lockPath, { force: true })
      } catch {
        // Ignore lock cleanup failure.
      }
    }
  }
}

/**
 * Ensure the packaged bundled engine archive (if present) is unpacked and verified.
 * Returns the ready runtime root directory, or `null` if this installation does not
 * use the bundled archive layout (e.g. dev mode or legacy flat layout).
 */
export async function ensureBundledEngineReady(options: {
  resourcesPath: string
  platform: string
  signal?: AbortSignal
  onProgress?: (progress: EngineInstallProgress) => void
}): Promise<string | null> {
  const meta = readBundledEngineBundle(options.resourcesPath, options.platform)
  if (!meta) return null

  const dirName = bundledRuntimeDirName(meta.buildId)
  const targetDir = join(bundledRuntimesRoot(), dirName)
  if (isBundledRuntimeReady(targetDir, meta)) return targetDir

  const key = `${resolve(options.resourcesPath)}::${options.platform}::${meta.buildId}`
  const existing = inProcessTasks.get(key)
  if (existing) return existing

  const task = performExtractWithLock(
    options.resourcesPath,
    options.platform,
    meta,
    options.signal,
    options.onProgress
  ).finally(() => {
    if (inProcessTasks.get(key) === task) inProcessTasks.delete(key)
  })
  inProcessTasks.set(key, task)
  return task
}
