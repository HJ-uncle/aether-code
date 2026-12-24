/**
 * Read-only local toolchain inspector for the "Settings -> Runtime Environment" view.
 *
 * Mirrors the real resolution precedence used by localToolchainEnvironment():
 * explicit env override -> system PATH (skipping WindowsApps store aliases when
 * probing Python) -> user-configured / Aether-managed -> Aether bundled fallback.
 */
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { promisify } from 'node:util'
import { absoluteWindowsPathEntries, isFullyQualifiedWindowsPath } from './git/windows-git'
import { canOneClickInstallFfmpeg } from './engine/ffmpeg-installer'
import {
  ffmpegExeName,
  hasManagedFfmpegArtifacts,
  managedFfmpegRoot,
  resolveManagedFfmpegLocation
} from './engine/ffmpeg-paths'
import { darwinFallbackPathDirs } from './local-toolchains'
import type {
  LocalToolchainId,
  LocalToolchainSource,
  LocalToolchainStatus,
  LocalToolchainsSnapshot
} from '../shared/ipc'

const execFileAsync = promisify(execFile)
const PROBE_TIMEOUT_MS = 4_000

function resolveResourcesRoot(): string {
  if (app?.isPackaged) return process.resourcesPath
  const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  return join(appPath, 'resources')
}

function isFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function windowsPathKey(entry: string): string {
  return normalize(entry.trim().replace(/^"(.*)"$/, '$1')).replace(/[\\/]+$/, '').toLowerCase()
}

function systemPathDirs(skipWindowsApps = false): string[] {
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const raw = process.env[pathKey] ?? ''
  if (process.platform === 'win32') {
    const store = windowsPathKey(
      join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Microsoft', 'WindowsApps')
    )
    return absoluteWindowsPathEntries(raw).filter(dir => !skipWindowsApps || windowsPathKey(dir) !== store)
  }
  const dirs = raw.split(delimiter).map(part => part.trim()).filter(part => part.length > 0 && isAbsolute(part))
  if (process.platform === 'darwin') {
    const seen = new Set(dirs.map(dir => dir.replace(/\/+$/, '') || '/'))
    for (const fallback of darwinFallbackPathDirs(process.arch)) {
      const key = fallback.replace(/\/+$/, '') || '/'
      if (!seen.has(key)) {
        seen.add(key)
        dirs.push(fallback)
      }
    }
  }
  return dirs
}

function findInSystemPath(names: readonly string[], skipWindowsApps = false): string | null {
  for (const dir of systemPathDirs(skipWindowsApps)) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (isFile(candidate)) return resolve(candidate)
    }
  }
  return null
}

async function runVersionProbe(bin: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, [...args], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    })
    const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim()
    return text || null
  } catch {
    return null
  }
}

function firstLine(raw: string | null): string | undefined {
  if (!raw) return undefined
  const line = raw.split(/\r?\n/).map(item => item.trim()).find(Boolean)
  return line || undefined
}

function parseNodeVersion(raw: string | null): string | undefined {
  const line = firstLine(raw)
  if (!line) return undefined
  const match = line.match(/v?\d+\.\d+\.\d+/)
  return match ? (match[0].startsWith('v') ? match[0] : `v${match[0]}`) : line
}

function parsePythonVersion(raw: string | null): string | undefined {
  const line = firstLine(raw)
  if (!line) return undefined
  const match = line.match(/Python\s+([^\s]+)/i)
  return match ? match[1] : line
}

function parseGitVersion(raw: string | null): string | undefined {
  const line = firstLine(raw)
  if (!line) return undefined
  const match = line.match(/git version\s+(.+)/i)
  return match ? match[1].trim() : line
}

function parseRipgrepVersion(raw: string | null): string | undefined {
  const line = firstLine(raw)
  if (!line) return undefined
  const match = line.match(/ripgrep\s+([^\s]+)/i)
  return match ? match[1] : line
}

function parseFfmpegVersion(raw: string | null): string | undefined {
  const line = firstLine(raw)
  if (!line) return undefined
  const match = line.match(/ffmpeg version\s+([^\s]+)/i)
  return match ? match[1] : line
}

function resolveBundledPath(relativeSegments: readonly string[]): string | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null
  const candidate = join(resolveResourcesRoot(), 'toolchains', 'win32-x64', ...relativeSegments)
  return isFile(candidate) ? resolve(candidate) : null
}

async function probeNode(): Promise<LocalToolchainStatus> {
  const id: LocalToolchainId = 'node'
  const name = 'Node.js'
  const candidates: Array<{ path: string; source: LocalToolchainSource }> = []

  const sys = findInSystemPath(process.platform === 'win32' ? ['node.exe'] : ['node'])
  if (sys) candidates.push({ path: sys, source: 'system' })

  const bundled = resolveBundledPath(['node', 'node.exe'])
  if (bundled) candidates.push({ path: bundled, source: 'bundled' })

  const legacyBundled = process.platform === 'win32' && process.arch === 'x64'
    ? join(resolveResourcesRoot(), 'engine', 'win32-x64', 'runtime', 'node.exe')
    : null
  if (legacyBundled && isFile(legacyBundled)) {
    candidates.push({ path: resolve(legacyBundled), source: 'bundled' })
  }

  for (const item of candidates) {
    const version = parseNodeVersion(await runVersionProbe(item.path, ['-v']))
    if (version) {
      return { id, name, available: true, source: item.source, version, path: item.path }
    }
  }
  return { id, name, available: false, source: 'missing', detail: '未在系统 PATH 或内置工具链中检测到 Node.js' }
}

async function probePython(): Promise<LocalToolchainStatus> {
  const id: LocalToolchainId = 'python'
  const name = 'Python'
  const candidates: Array<{ path: string; source: LocalToolchainSource }> = []

  const venv = process.env.VIRTUAL_ENV?.trim()
  if (venv) {
    const venvBin = process.platform === 'win32'
      ? (isFullyQualifiedWindowsPath(venv) ? join(venv, 'Scripts', 'python.exe') : '')
      : (isAbsolute(venv) ? join(venv, 'bin', 'python3') : '')
    if (venvBin && isFile(venvBin)) {
      candidates.push({ path: resolve(venvBin), source: 'env' })
    }
  }

  const sysNames = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
  const sys = findInSystemPath(sysNames, true)
  if (sys) candidates.push({ path: sys, source: 'system' })

  const bundled = resolveBundledPath(['python', 'python.exe'])
  if (bundled) candidates.push({ path: bundled, source: 'bundled' })

  for (const item of candidates) {
    const version = parsePythonVersion(await runVersionProbe(item.path, ['--version']))
    if (version) {
      return { id, name, available: true, source: item.source, version, path: item.path }
    }
  }
  return { id, name, available: false, source: 'missing', detail: '未在系统 PATH 或内置工具链中检测到 Python' }
}

async function probeGit(): Promise<LocalToolchainStatus> {
  const id: LocalToolchainId = 'git'
  const name = 'Git'
  const candidates: Array<{ path: string; source: LocalToolchainSource }> = []

  const sys = findInSystemPath(process.platform === 'win32' ? ['git.exe'] : ['git'])
  if (sys) candidates.push({ path: sys, source: 'system' })

  const bundled = resolveBundledPath(['git', 'cmd', 'git.exe'])
  if (bundled) candidates.push({ path: bundled, source: 'bundled' })

  for (const item of candidates) {
    const version = parseGitVersion(await runVersionProbe(item.path, ['--version']))
    if (version) {
      return { id, name, available: true, source: item.source, version, path: item.path }
    }
  }
  return { id, name, available: false, source: 'missing', detail: '未在系统 PATH 或内置工具链中检测到 Git' }
}

async function probeRipgrep(): Promise<LocalToolchainStatus> {
  const id: LocalToolchainId = 'ripgrep'
  const name = 'ripgrep (rg)'
  const candidates: Array<{ path: string; source: LocalToolchainSource }> = []

  const envRg = process.env.AETHER_RG_PATH?.trim()
  if (envRg && isFile(envRg)) {
    candidates.push({ path: resolve(envRg), source: 'env' })
  }

  const sys = findInSystemPath(process.platform === 'win32' ? ['rg.exe'] : ['rg'])
  if (sys) candidates.push({ path: sys, source: 'system' })

  const bundled = resolveBundledPath(['ripgrep', 'rg.exe'])
  if (bundled) candidates.push({ path: bundled, source: 'bundled' })

  for (const item of candidates) {
    const version = parseRipgrepVersion(await runVersionProbe(item.path, ['--version']))
    if (version) {
      return { id, name, available: true, source: item.source, version, path: item.path }
    }
  }
  return { id, name, available: false, source: 'missing', detail: '未检测到 ripgrep，将退回较慢的纯文本遍历' }
}

async function probeFfmpeg(): Promise<LocalToolchainStatus> {
  const id: LocalToolchainId = 'ffmpeg'
  const name = 'FFmpeg'
  const hasManagedConfig = hasManagedFfmpegArtifacts()
  const candidates: Array<{ path: string; ffprobePath?: string; source: LocalToolchainSource }> = []

  const envFfmpeg = process.env.AETHER_FFMPEG_PATH?.trim()
  if (envFfmpeg && isFile(envFfmpeg)) {
    const envFfprobe = process.env.AETHER_FFPROBE_PATH?.trim()
    candidates.push({
      path: resolve(envFfmpeg),
      ffprobePath: envFfprobe && isFile(envFfprobe) ? resolve(envFfprobe) : join(dirname(envFfmpeg), ffmpegExeName('ffprobe')),
      source: 'env'
    })
  }

  if (process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY !== '1') {
    const sys = findInSystemPath([ffmpegExeName('ffmpeg')])
    if (sys) {
      const siblingProbe = join(dirname(sys), ffmpegExeName('ffprobe'))
      const sysProbe = isFile(siblingProbe) ? siblingProbe : (findInSystemPath([ffmpegExeName('ffprobe')]) ?? undefined)
      candidates.push({ path: sys, ffprobePath: sysProbe, source: 'system' })
    }
  }

  const managed = resolveManagedFfmpegLocation()
  if (managed) {
    candidates.push({
      path: managed.ffmpegPath,
      ffprobePath: managed.ffprobePath,
      source: managed.source
    })
  }

  for (const item of candidates) {
    const versionRaw = await runVersionProbe(item.path, ['-version'])
    const version = parseFfmpegVersion(versionRaw)
    if (!version) continue

    const encodersRaw = await runVersionProbe(item.path, ['-hide_banner', '-encoders'])
    const hasLibx264 = Boolean(encodersRaw && /\blibx264\b/.test(encodersRaw))
    const hasH264Mf = Boolean(encodersRaw && /\bh264_mf\b/.test(encodersRaw))
    const hasH264Vt = Boolean(encodersRaw && /\bh264_videotoolbox\b/.test(encodersRaw))
    const hasAac = Boolean(encodersRaw && /\b(?:aac|aac_at)\b/.test(encodersRaw))
    const hasProbe = Boolean(item.ffprobePath && isFile(item.ffprobePath))

    const details: string[] = []
    if (hasLibx264) details.push('H.264 (libx264)')
    else if (hasH264Mf) details.push('H.264 (h264_mf)')
    else if (hasH264Vt) details.push('H.264 (VideoToolbox)')
    else details.push('缺少 H.264 编码器')
    if (hasAac) details.push('AAC')
    else details.push('缺少 AAC')
    if (!hasProbe) details.push('缺少 ffprobe')

    return {
      id,
      name,
      available: true,
      source: item.source,
      version,
      path: item.path,
      detail: details.join(' · '),
      hasManagedConfig
    }
  }

  return {
    id,
    name,
    available: false,
    source: 'missing',
    detail: '未检测到 FFmpeg；点击下方「一键安装」或「选择已有目录」后即可在终端与 AI 命令中使用',
    hasManagedConfig
  }
}

async function safeProbe(
  id: LocalToolchainId,
  name: string,
  fn: () => Promise<LocalToolchainStatus>
): Promise<LocalToolchainStatus> {
  try {
    return await fn()
  } catch (err) {
    return {
      id,
      name,
      available: false,
      source: 'missing',
      detail: err instanceof Error ? `检测异常：${err.message}` : '检测异常'
    }
  }
}

export async function inspectLocalToolchains(): Promise<LocalToolchainsSnapshot> {
  const tools = await Promise.all([
    safeProbe('node', 'Node.js', probeNode),
    safeProbe('python', 'Python', probePython),
    safeProbe('git', 'Git', probeGit),
    safeProbe('ripgrep', 'ripgrep (rg)', probeRipgrep),
    safeProbe('ffmpeg', 'FFmpeg', probeFfmpeg)
  ])
  return {
    platform: process.platform,
    arch: process.arch,
    checkedAt: Date.now(),
    tools,
    managedFfmpegRoot: managedFfmpegRoot(),
    ffmpegOneClickSupported: canOneClickInstallFfmpeg()
  }
}
