import { spawn } from 'node:child_process'
import { existsSync as fsExistsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BrowserExternalChannel,
  ExternalBrowserCandidate,
  ExternalBrowserLaunchCommand
} from '../../shared/browser'
import { type CdpVersionProbe, probeCdpEndpoint } from './cdp-client'
import { ExternalBrowserError, isAllowedExternalPageUrl, validateLoopbackCdpUrl } from './validation'

export interface DevToolsActivePortInfo {
  port: number
  wsPath: string
  httpUrl: string
  wsUrl: string
}

export interface PersistentProfileProbeResult {
  activePort: DevToolsActivePortInfo
  probe: CdpVersionProbe
}

export interface PersistentProfileLaunchResult {
  reused: boolean
  channel: 'chrome' | 'msedge'
  executablePath?: string
  profileDir: string
  port: number
  httpUrl: string
  wsUrl: string
  probe: CdpVersionProbe
}

export interface BrowserDetectOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  existsSync?: (path: string) => boolean
}

function uniquePaths(paths: Array<string | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of paths) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

function candidatePathsForChannel(
  channel: 'chrome' | 'msedge',
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): string[] {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA
    const programFiles = env.PROGRAMFILES ?? 'C:\\Program Files'
    const programFilesX86 = env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
    if (channel === 'chrome') {
      return uniquePaths([
        localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
        join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe')
      ])
    }
    return uniquePaths([
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      localAppData ? join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : undefined
    ])
  }

  if (platform === 'darwin') {
    if (channel === 'chrome') {
      return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    }
    return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
  }

  if (channel === 'chrome') {
    return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  }
  return ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']
}

/** Detects installed Google Chrome and Microsoft Edge executables in priority order (Chrome > Edge). */
export function detectInstalledExternalBrowsers(options?: BrowserDetectOptions): ExternalBrowserCandidate[] {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const exists = options?.existsSync ?? fsExistsSync
  const results: ExternalBrowserCandidate[] = []
  const channels: ReadonlyArray<{ channel: 'chrome' | 'msedge'; displayName: string }> = [
    { channel: 'chrome', displayName: 'Google Chrome' },
    { channel: 'msedge', displayName: 'Microsoft Edge' }
  ]

  for (const item of channels) {
    const match = candidatePathsForChannel(item.channel, platform, env).find((filePath) => {
      try {
        return exists(filePath)
      } catch {
        return false
      }
    })
    if (match) {
      results.push({
        channel: item.channel,
        displayName: item.displayName,
        executablePath: match
      })
    }
  }
  return results
}

export function resolveExternalBrowserCandidate(
  channel: BrowserExternalChannel,
  candidates: readonly ExternalBrowserCandidate[]
): ExternalBrowserCandidate | undefined {
  if (channel === 'auto') return candidates[0]
  return candidates.find((item) => item.channel === channel)
}

/**
 * Isolated persistent profile directory managed exclusively by Aether.
 * Never reads or modifies the system default Chrome/Edge `User Data` directory,
 * and natively satisfies Chrome 136+'s requirement for a non-default `--user-data-dir`.
 */
export function getExternalProfileDir(userDataDir: string, channel: 'chrome' | 'msedge'): string {
  return join(userDataDir, 'external-browser-profiles', channel)
}

/**
 * Parses Chromium's `<user-data-dir>/DevToolsActivePort` file:
 *   Line 1: TCP port (`1024..65535`)
 *   Line 2: WebSocket path (e.g. `/devtools/browser/<uuid>`)
 * Both resulting loopback URLs are verified via `validateLoopbackCdpUrl`.
 */
export function parseDevToolsActivePort(content: string): DevToolsActivePortInfo | null {
  if (typeof content !== 'string') return null
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length < 2) return null

  const portLine = lines[0]
  const wsPath = lines[1]
  if (!/^\d{4,5}$/.test(portLine) || !wsPath.startsWith('/')) return null

  const port = Number(portLine)
  try {
    const validatedHttp = validateLoopbackCdpUrl(`http://127.0.0.1:${port}`, { allowedProtocols: ['http:'] })
    const validatedWs = validateLoopbackCdpUrl(`ws://127.0.0.1:${port}${wsPath}`, { allowedProtocols: ['ws:'] })
    return {
      port: validatedHttp.port,
      wsPath,
      httpUrl: validatedHttp.origin,
      wsUrl: validatedWs.href
    }
  } catch {
    return null
  }
}

export function readDevToolsActivePort(profileDir: string): DevToolsActivePortInfo | null {
  try {
    const raw = readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8')
    return parseDevToolsActivePort(raw)
  } catch {
    return null
  }
}

/**
 * Checks whether an existing browser instance bound to `profileDir` is actively listening.
 * Returns `null` if `DevToolsActivePort` is absent or stale (process already exited).
 */
export async function probePersistentProfile(
  profileDir: string,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<PersistentProfileProbeResult | null> {
  const activePort = readDevToolsActivePort(profileDir)
  if (!activePort) return null
  try {
    const probe = await probeCdpEndpoint(activePort.httpUrl, {
      timeoutMs: options?.timeoutMs ?? 2000,
      signal: options?.signal
    })
    return { activePort, probe }
  } catch {
    return null
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('等待外部浏览器启动已取消')
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('等待外部浏览器启动已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Ensures an isolated Chrome/Edge persistent-profile instance is running and returns its CDP endpoint.
 * Reuses any live instance for `profileDir` without spawning duplicates.
 * Spawned processes are detached and unreferenced; Aether never terminates external browser processes.
 */
export async function launchPersistentProfileBrowser(options: {
  userDataDir: string
  channel: BrowserExternalChannel
  initialUrl?: string
  timeoutMs?: number
  signal?: AbortSignal
  detectOptions?: BrowserDetectOptions
}): Promise<PersistentProfileLaunchResult> {
  const candidates = detectInstalledExternalBrowsers(options.detectOptions)
  const candidate = resolveExternalBrowserCandidate(options.channel, candidates)
  if (!candidate) {
    const label = options.channel === 'chrome' ? 'Google Chrome' : options.channel === 'msedge' ? 'Microsoft Edge' : 'Chrome 或 Edge'
    throw new ExternalBrowserError(
      'EXTERNAL_BROWSER_NOT_FOUND',
      `未在本机检测到 ${label}，请先安装后重试，或切换为「外部 CDP 地址」手动连接。`
    )
  }

  const profileDir = getExternalProfileDir(options.userDataDir, candidate.channel)

  // Always reuse an already-running instance for this persistent profile directory.
  const existing = await probePersistentProfile(profileDir, {
    timeoutMs: 2000,
    signal: options.signal
  })
  if (existing) {
    return {
      reused: true,
      channel: candidate.channel,
      executablePath: candidate.executablePath,
      profileDir,
      port: existing.activePort.port,
      httpUrl: existing.activePort.httpUrl,
      wsUrl: existing.probe.wsUrl,
      probe: existing.probe
    }
  }

  mkdirSync(profileDir, { recursive: true })

  // Remove a stale DevToolsActivePort file only after confirming no live process is listening on it.
  const activePortFile = join(profileDir, 'DevToolsActivePort')
  try {
    rmSync(activePortFile, { force: true })
  } catch {
    /* ignore */
  }

  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check'
  ]
  if (options.initialUrl && isAllowedExternalPageUrl(options.initialUrl)) {
    args.push(options.initialUrl)
  }

  try {
    const child = spawn(candidate.executablePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.unref()
  } catch (cause) {
    throw new ExternalBrowserError(
      'EXTERNAL_BROWSER_UNREACHABLE',
      `无法启动 ${candidate.displayName}：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
  }

  const deadline = Date.now() + (options.timeoutMs ?? 15000)
  while (Date.now() < deadline) {
    const live = await probePersistentProfile(profileDir, {
      timeoutMs: 1500,
      signal: options.signal
    })
    if (live) {
      return {
        reused: false,
        channel: candidate.channel,
        executablePath: candidate.executablePath,
        profileDir,
        port: live.activePort.port,
        httpUrl: live.activePort.httpUrl,
        wsUrl: live.probe.wsUrl,
        probe: live.probe
      }
    }
    await sleep(150, options.signal)
  }

  throw new ExternalBrowserError(
    'EXTERNAL_BROWSER_UNREACHABLE',
    `已启动 ${candidate.displayName}，但在等待 DevToolsActivePort 就绪时超时。请确认浏览器窗口已正常打开后点击「测试连接」。`
  )
}

function quoteShellArg(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `"${value.replace(/"/g, '\\"')}"`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Generates a Chrome 136+ compatible manual launch command with an explicit non-default `--user-data-dir`,
 * loopback binding (`127.0.0.1`), and the configured debugging port.
 */
export function buildChrome136LaunchCommand(options: {
  userDataDir: string
  channel: BrowserExternalChannel
  cdpUrl?: string
  platform?: NodeJS.Platform
  detectOptions?: BrowserDetectOptions
}): ExternalBrowserLaunchCommand {
  const platform = options.platform ?? options.detectOptions?.platform ?? process.platform
  const candidates = detectInstalledExternalBrowsers({ ...options.detectOptions, platform })
  const resolvedCandidate = resolveExternalBrowserCandidate(options.channel, candidates)
  const effectiveChannel: 'chrome' | 'msedge' =
    resolvedCandidate?.channel ?? (options.channel === 'msedge' ? 'msedge' : 'chrome')

  let port = 9222
  if (options.cdpUrl) {
    try {
      port = validateLoopbackCdpUrl(options.cdpUrl, { allowedProtocols: ['http:'] }).port
    } catch {
      port = 9222
    }
  }

  const profileDir = getExternalProfileDir(options.userDataDir, effectiveChannel)
  const defaultBinary =
    platform === 'win32'
      ? effectiveChannel === 'chrome'
        ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
        : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
      : platform === 'darwin'
        ? effectiveChannel === 'chrome'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        : effectiveChannel === 'chrome'
          ? 'google-chrome'
          : 'microsoft-edge'

  const executable = resolvedCandidate?.executablePath ?? defaultBinary
  const flags = [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${quoteShellArg(profileDir, platform)}`,
    '--no-first-run',
    '--no-default-browser-check'
  ]
  const command = `${quoteShellArg(executable, platform)} ${flags.join(' ')}`

  return {
    channel: effectiveChannel,
    executablePath: resolvedCandidate?.executablePath,
    profileDir,
    cdpPort: port,
    command,
    platform
  }
}
