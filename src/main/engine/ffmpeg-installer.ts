/**
 * Desktop-managed FFmpeg / FFprobe installer and directory configurator.
 *
 * Installs official static builds (with libx264 + aac + mp4) into
 * `<AETHER_GLOBAL_DIR>/tools/ffmpeg/bin` on explicit user click, with streaming
 * progress, cancellation, safe archive extraction (no shell), and pre-commit
 * codec verification. Also lets users pick an existing local FFmpeg folder
 * whose validated paths are persisted to `<AETHER_GLOBAL_DIR>/tools/ffmpeg/config.json`.
 */
import { dialog, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ffmpegExeName, managedFfmpegRoot } from './ffmpeg-paths'
import { logger } from './logger'
import type {
  FfmpegClearResult,
  FfmpegInstallProgress,
  FfmpegInstallResult,
  FfmpegPickDirectoryResult
} from '../../shared/ipc'

export { managedFfmpegRoot }

const execFileAsync = promisify(execFile)

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024 // 512 MiB ceiling
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes
const EXTRACT_TIMEOUT_MS = 3 * 60 * 1000

const WINDOWS_X64_SOURCES = [
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
] as const

const LINUX_X64_SOURCES = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz'
] as const

let activeInstall: {
  controller: AbortController
  promise: Promise<FfmpegInstallResult>
} | null = null

function exeName(base: 'ffmpeg' | 'ffprobe'): string {
  return ffmpegExeName(base)
}

function isAllowedDownloadUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')) {
      return true
    }
    return false
  } catch {
    return false
  }
}

export function canOneClickInstallFfmpeg(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  downloadUrlOverride: string | undefined = process.env.AETHER_FFMPEG_DOWNLOAD_URL
): boolean {
  const override = downloadUrlOverride?.trim()
  if (override) {
    return isAllowedDownloadUrl(override)
  }
  return (platform === 'win32' && arch === 'x64') || (platform === 'linux' && arch === 'x64')
}

function resolveDownloadSources(): string[] {
  const override = process.env.AETHER_FFMPEG_DOWNLOAD_URL?.trim()
  if (override) {
    if (!isAllowedDownloadUrl(override)) {
      throw new Error('自定义 FFmpeg 下载地址仅支持 HTTPS 或本机回环 HTTP。')
    }
    return [override]
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    return [...WINDOWS_X64_SOURCES]
  }
  if (process.platform === 'linux' && process.arch === 'x64') {
    return [...LINUX_X64_SOURCES]
  }
  if (process.platform === 'darwin') {
    throw new Error('当前 macOS 平台暂不内置 FFmpeg 一键下载，推荐使用 Homebrew（brew install ffmpeg）全局安装，或手动安装后点击「选择已有目录」。')
  }
  throw new Error(`暂不支持当前平台（${process.platform}-${process.arch}）的一键下载，请安装 FFmpeg 后点击「选择已有目录」。`)
}

async function runBinary(bin: string, args: string[], timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true
  })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

interface VerifiedFfmpegPair {
  ffmpegPath: string
  ffprobePath: string
  ffmpegVersion: string
  videoEncoder: 'libx264' | 'h264_mf' | 'h264_videotoolbox'
}

export async function verifyFfmpegPair(ffmpegPath: string, ffprobePath: string): Promise<VerifiedFfmpegPair> {
  if (!existsSync(ffmpegPath)) throw new Error(`未找到 FFmpeg 可执行文件：${ffmpegPath}`)
  if (!existsSync(ffprobePath)) throw new Error(`未找到 FFprobe 可执行文件：${ffprobePath}`)

  const [ver, encodersRes, muxersRes] = await Promise.all([
    runBinary(ffmpegPath, ['-version']),
    runBinary(ffmpegPath, ['-hide_banner', '-encoders']),
    runBinary(ffmpegPath, ['-hide_banner', '-muxers']),
    runBinary(ffprobePath, ['-version'])
  ])

  const hasLibx264 = /\blibx264\b/.test(encodersRes.stdout)
  const hasH264Mf = /\bh264_mf\b/.test(encodersRes.stdout)
  const hasH264Vt = /\bh264_videotoolbox\b/.test(encodersRes.stdout)
  const videoEncoder = hasLibx264 ? 'libx264' : hasH264Mf ? 'h264_mf' : hasH264Vt ? 'h264_videotoolbox' : null
  const hasAac = /\b(?:aac|aac_at)\b/.test(encodersRes.stdout)
  const hasMp4 = /\bmp4\b/.test(muxersRes.stdout)

  const reasons: string[] = []
  if (!videoEncoder) reasons.push('缺少 H.264 编码器（libx264 / h264_mf / h264_videotoolbox）')
  if (!hasAac) reasons.push('缺少 AAC 音频编码器')
  if (!hasMp4) reasons.push('缺少 MP4 封装器')
  if (reasons.length) {
    throw new Error(`检测到的 FFmpeg 不满足导出要求：${reasons.join('、')}。`)
  }

  const ffmpegVersion = ver.stdout.split(/\r?\n/, 1)[0]?.trim() || 'unknown'
  return {
    ffmpegPath: resolve(ffmpegPath),
    ffprobePath: resolve(ffprobePath),
    ffmpegVersion,
    videoEncoder: videoEncoder!
  }
}

function findBinariesInTree(rootDir: string, maxDepth = 5): { ffmpegPath?: string; ffprobePath?: string } {
  const ffTarget = exeName('ffmpeg').toLowerCase()
  const fpTarget = exeName('ffprobe').toLowerCase()
  let ffmpegPath: string | undefined
  let ffprobePath: string | undefined

  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth || (ffmpegPath && ffprobePath)) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    const subdirs: string[] = []
    for (const name of entries) {
      const full = join(dir, name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isFile()) {
        const lower = name.toLowerCase()
        if (!ffmpegPath && lower === ffTarget) ffmpegPath = full
        else if (!ffprobePath && lower === fpTarget) ffprobePath = full
      } else if (st.isDirectory()) {
        subdirs.push(full)
      }
    }
    for (const sub of subdirs) {
      if (ffmpegPath && ffprobePath) break
      visit(sub, depth + 1)
    }
  }

  visit(rootDir, 0)
  return { ffmpegPath, ffprobePath }
}

async function downloadFile(
  url: string,
  destPath: string,
  signal: AbortSignal,
  onProgress: (downloaded: number, total?: number) => void
): Promise<void> {
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(new Error('下载超时')), DOWNLOAD_TIMEOUT_MS)
  const combinedSignal = AbortSignal.any([signal, timeoutController.signal])

  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: combinedSignal,
      headers: { 'user-agent': 'Aether-Desktop/1.0' }
    })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`)
    }
    if (!isAllowedDownloadUrl(response.url)) {
      throw new Error('下载重定向目标不受信任，已中止。')
    }
    if (!response.body) {
      throw new Error('服务器未返回下载流。')
    }

    const contentLengthHeader = response.headers.get('content-length')
    const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : undefined
    const validTotal = totalBytes && Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : undefined
    if (validTotal && validTotal > MAX_ARCHIVE_BYTES) {
      throw new Error('下载包体积超出安全上限（512 MiB）。')
    }

    const writer = createWriteStream(destPath)
    const reader = response.body.getReader()
    let downloaded = 0
    let lastReport = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        downloaded += value.byteLength
        if (downloaded > MAX_ARCHIVE_BYTES) {
          throw new Error('下载包体积超出安全上限（512 MiB）。')
        }
        if (!writer.write(value)) {
          await new Promise<void>((res, rej) => {
            writer.once('drain', res)
            writer.once('error', rej)
          })
        }
        const now = Date.now()
        if (now - lastReport >= 120) {
          lastReport = now
          onProgress(downloaded, validTotal)
        }
      }
      onProgress(downloaded, validTotal)
      await new Promise<void>((res, rej) => {
        writer.once('finish', res)
        writer.once('error', rej)
        writer.end()
      })
    } catch (err) {
      writer.destroy()
      try { await reader.cancel() } catch { /* ignore */ }
      throw err
    }
  } finally {
    clearTimeout(timer)
  }
}

async function extractArchive(archivePath: string, extractDir: string): Promise<void> {
  mkdirSync(extractDir, { recursive: true })
  if (process.platform === 'win32') {
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    if (!existsSync(tar)) {
      throw new Error('系统缺少内置解压工具 tar.exe，请手动下载 FFmpeg 并使用「选择已有目录」。')
    }
    await runBinary(tar, ['-xf', archivePath, '-C', extractDir], EXTRACT_TIMEOUT_MS)
    return
  }
  if (archivePath.toLowerCase().endsWith('.zip')) {
    await runBinary('unzip', ['-q', '-o', archivePath, '-d', extractDir], EXTRACT_TIMEOUT_MS)
  } else {
    await runBinary('tar', ['-xf', archivePath, '-C', extractDir], EXTRACT_TIMEOUT_MS)
  }
}

function writeConfiguredPaths(ffmpegPath: string, ffprobePath: string): void {
  const root = managedFfmpegRoot()
  mkdirSync(root, { recursive: true })
  const cfgPath = join(root, 'config.json')
  const tmpPath = join(root, `config.${Date.now()}.tmp`)
  writeFileSync(tmpPath, JSON.stringify({
    ffmpegPath: resolve(ffmpegPath),
    ffprobePath: resolve(ffprobePath),
    updatedAt: Date.now()
  }, null, 2), 'utf8')
  renameSync(tmpPath, cfgPath)
}

function commitBinariesAtomically(sourceFfmpeg: string, sourceFfprobe: string): { ffmpegPath: string; ffprobePath: string } {
  const root = managedFfmpegRoot()
  mkdirSync(root, { recursive: true })
  const nextDir = join(root, `bin.next-${Date.now()}`)
  const targetDir = join(root, 'bin')
  const backupDir = join(root, `bin.old-${Date.now()}`)

  mkdirSync(nextDir, { recursive: true })
  try {
    const destFfmpeg = join(nextDir, exeName('ffmpeg'))
    const destFfprobe = join(nextDir, exeName('ffprobe'))
    copyFileSync(sourceFfmpeg, destFfmpeg)
    copyFileSync(sourceFfprobe, destFfprobe)
    if (process.platform !== 'win32') {
      chmodSync(destFfmpeg, 0o755)
      chmodSync(destFfprobe, 0o755)
    }

    // Copy any shared libraries (.dll/.so/.dylib) sitting beside ffmpeg if it is a shared build
    const srcDir = dirname(sourceFfmpeg)
    for (const entry of readdirSync(srcDir)) {
      if (/\.(dll|dylib)$/i.test(entry) || /\.so(\.\d+)*$/i.test(entry) || /^license/i.test(entry)) {
        const srcFile = join(srcDir, entry)
        try {
          if (statSync(srcFile).isFile()) {
            copyFileSync(srcFile, join(nextDir, entry))
          }
        } catch {
          // best-effort copy of sibling metadata
        }
      }
    }

    let movedOld = false
    if (existsSync(targetDir)) {
      renameSync(targetDir, backupDir)
      movedOld = true
    }
    try {
      renameSync(nextDir, targetDir)
    } catch (swapErr) {
      if (movedOld && existsSync(backupDir) && !existsSync(targetDir)) {
        try { renameSync(backupDir, targetDir) } catch { /* ignore */ }
      }
      throw swapErr
    }
    if (movedOld && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 })
    }

    const finalFfmpeg = join(targetDir, exeName('ffmpeg'))
    const finalFfprobe = join(targetDir, exeName('ffprobe'))
    writeConfiguredPaths(finalFfmpeg, finalFfprobe)
    return { ffmpegPath: finalFfmpeg, ffprobePath: finalFfprobe }
  } catch (err) {
    if (existsSync(nextDir)) rmSync(nextDir, { recursive: true, force: true })
    throw err
  }
}

export function cancelFfmpegInstall(): boolean {
  if (!activeInstall) return false
  activeInstall.controller.abort(new Error('用户已取消安装'))
  return true
}

export async function installManagedFfmpeg(
  emit: (progress: FfmpegInstallProgress) => void
): Promise<FfmpegInstallResult> {
  if (activeInstall) {
    return activeInstall.promise
  }

  const controller = new AbortController()
  const task = (async (): Promise<FfmpegInstallResult> => {
    const root = managedFfmpegRoot()
    mkdirSync(root, { recursive: true })
    const stagingDir = mkdtempSync(join(root, '.staging-'))

    const report = (p: FfmpegInstallProgress): void => {
      try { emit(p) } catch { /* ignore listener errors */ }
    }

    try {
      const sources = resolveDownloadSources()
      report({ stage: 'starting', message: '准备下载 FFmpeg（含 H.264 / AAC 编码器）…', percent: 0 })

      let archivePath = ''
      let lastDownloadErr: unknown = null

      for (let i = 0; i < sources.length; i++) {
        if (controller.signal.aborted) {
          throw new Error('用户已取消安装')
        }
        const url = sources[i]
        const ext = url.toLowerCase().endsWith('.tar.xz') ? '.tar.xz' : '.zip'
        const candidatePath = join(stagingDir, `ffmpeg-${i}${ext}`)
        try {
          logger.info(`[ffmpeg-installer] downloading from ${url}`)
          report({
            stage: 'downloading',
            message: i === 0 ? '正在下载 FFmpeg 通用版…' : '主源连接失败，正在切换备用镜像下载 FFmpeg…',
            bytesDownloaded: 0,
            percent: 0
          })
          await downloadFile(url, candidatePath, controller.signal, (downloaded, total) => {
            const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : undefined
            const mb = (downloaded / (1024 * 1024)).toFixed(1)
            const totalMb = total ? ` / ${(total / (1024 * 1024)).toFixed(1)} MB` : ''
            report({
              stage: 'downloading',
              message: `正在下载 FFmpeg（${mb} MB${totalMb}）…`,
              bytesDownloaded: downloaded,
              ...(total ? { totalBytes: total } : {}),
              ...(pct !== undefined ? { percent: pct } : {})
            })
          })
          archivePath = candidatePath
          break
        } catch (err) {
          lastDownloadErr = err
          if (controller.signal.aborted) throw err
          logger.warn(`[ffmpeg-installer] source ${url} failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (!archivePath) {
        const detail = lastDownloadErr instanceof Error ? lastDownloadErr.message : String(lastDownloadErr)
        throw new Error(`下载 FFmpeg 失败（请检查网络或代理，也可手动下载后点「选择已有目录」）：${detail}`)
      }

      if (controller.signal.aborted) throw new Error('用户已取消安装')
      report({ stage: 'extracting', message: '下载完成，正在解压 FFmpeg 与 FFprobe…' })
      const extractDir = join(stagingDir, 'extracted')
      await extractArchive(archivePath, extractDir)

      if (controller.signal.aborted) throw new Error('用户已取消安装')
      report({ stage: 'verifying', message: '正在核验 H.264 / AAC / MP4 编码能力…' })
      const located = findBinariesInTree(extractDir)
      if (!located.ffmpegPath || !located.ffprobePath) {
        throw new Error('压缩包中未找到完整的 ffmpeg 与 ffprobe 可执行文件。')
      }
      const verified = await verifyFfmpegPair(located.ffmpegPath, located.ffprobePath)
      controller.signal.throwIfAborted()

      const committed = commitBinariesAtomically(verified.ffmpegPath, verified.ffprobePath)
      logger.info(`[ffmpeg-installer] installed ${verified.ffmpegVersion} (${verified.videoEncoder}) to ${committed.ffmpegPath}`)

      report({ stage: 'done', message: `FFmpeg 安装并校验完成（${verified.videoEncoder}）`, percent: 100 })
      return {
        ok: true,
        ffmpegPath: committed.ffmpegPath,
        ffprobePath: committed.ffprobePath,
        ffmpegVersion: verified.ffmpegVersion,
        videoEncoder: verified.videoEncoder,
        message: `FFmpeg 已就绪（编码器：${verified.videoEncoder}）`
      }
    } catch (err) {
      const cancelled = controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')
      const message = cancelled
        ? '已取消 FFmpeg 安装。'
        : err instanceof Error ? err.message : '安装 FFmpeg 失败。'
      report({ stage: cancelled ? 'cancelled' : 'error', message })
      return { ok: false, ...(cancelled ? { cancelled: true } : {}), message }
    } finally {
      try {
        if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 })
      } catch {
        // ignore cleanup error
      }
      activeInstall = null
    }
  })()

  activeInstall = { controller, promise: task }
  return task
}

export async function pickFfmpegDirectory(ownerWindow: BrowserWindow | null): Promise<FfmpegPickDirectoryResult> {
  const result = ownerWindow
    ? await dialog.showOpenDialog(ownerWindow, {
      title: '选择包含 FFmpeg 和 FFprobe 的文件夹',
      properties: ['openDirectory']
    })
    : await dialog.showOpenDialog({
      title: '选择包含 FFmpeg 和 FFprobe 的文件夹',
      properties: ['openDirectory']
    })

  if (result.canceled || !result.filePaths.length) {
    return { configured: false, cancelled: true, message: '已取消选择目录。' }
  }

  const pickedDir = result.filePaths[0]
  const located = findBinariesInTree(pickedDir, 3)
  if (!located.ffmpegPath || !located.ffprobePath) {
    return {
      configured: false,
      message: `在所选目录中未找到 ${exeName('ffmpeg')} 和 ${exeName('ffprobe')}，请选择解压后的 FFmpeg 文件夹或其 bin 子目录。`
    }
  }

  try {
    const verified = await verifyFfmpegPair(located.ffmpegPath, located.ffprobePath)
    writeConfiguredPaths(verified.ffmpegPath, verified.ffprobePath)
    return {
      configured: true,
      ffmpegPath: verified.ffmpegPath,
      ffprobePath: verified.ffprobePath,
      ffmpegVersion: verified.ffmpegVersion,
      videoEncoder: verified.videoEncoder,
      message: `已配置本机 FFmpeg（编码器：${verified.videoEncoder}）`
    }
  } catch (err) {
    return {
      configured: false,
      message: err instanceof Error ? err.message : '所选目录中的 FFmpeg 无法通过能力核验。'
    }
  }
}

export function clearManagedFfmpeg(globalDir?: string): FfmpegClearResult {
  if (activeInstall) {
    return {
      cleared: false,
      message: 'FFmpeg 正在安装中，请先取消安装后再移除。'
    }
  }
  const root = managedFfmpegRoot(globalDir)
  const cfgPath = join(root, 'config.json')
  const binDir = join(root, 'bin')
  let removedAny = false

  if (existsSync(cfgPath)) {
    rmSync(cfgPath, { force: true, maxRetries: 4, retryDelay: 80 })
    removedAny = true
  }
  if (existsSync(binDir)) {
    rmSync(binDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 })
    removedAny = true
  }
  if (!removedAny) {
    return {
      cleared: false,
      message: '当前没有可移除的 Aether 托管或自定义 FFmpeg 配置。'
    }
  }
  logger.info(`[ffmpeg-installer] cleared managed FFmpeg artifacts under ${root}`)
  return {
    cleared: true,
    message: '已移除 Aether 托管与自定义 FFmpeg 配置（不影响系统全局安装的版本）。'
  }
}
