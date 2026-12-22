import type {
  BrowserConnectionMode, BrowserContext, BrowserExternalChannel,
  BrowserSettings, BrowserViewport, ExternalBrowserErrorCode
} from '../../shared/browser'
import type { BrowserConnectInput } from '../../shared/browser-api'

const LOOPBACK_CDP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const CONNECTION_MODES = new Set<BrowserConnectionMode>(['builtin', 'persistent-profile', 'external-cdp'])
const EXTERNAL_CHANNELS = new Set<BrowserExternalChannel>(['auto', 'chrome', 'msedge'])

export class ExternalBrowserError extends Error {
  readonly code: ExternalBrowserErrorCode
  readonly chrome136HintNeeded?: boolean
  readonly launchCommand?: string

  constructor(
    code: ExternalBrowserErrorCode,
    message: string,
    options?: { chrome136HintNeeded?: boolean; launchCommand?: string; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ExternalBrowserError'
    this.code = code
    if (options?.chrome136HintNeeded) this.chrome136HintNeeded = true
    if (options?.launchCommand) this.launchCommand = options.launchCommand
  }
}

export interface ValidatedLoopbackCdpUrl {
  href: string
  origin: string
  protocol: 'http:' | 'ws:'
  hostname: string
  port: number
}

/**
 * Strictly restricts CDP endpoints to local loopback (`127.0.0.1`, `localhost`, `[::1]`)
 * over `http:` or `ws:` on unprivileged ports (`1024..65535`) with no embedded credentials.
 * Blocks SSRF, obfuscated IPv4 literals, credential leaks, and privileged ports.
 */
export function validateLoopbackCdpUrl(
  input: string,
  options?: { allowedProtocols?: ReadonlyArray<'http:' | 'ws:'> }
): ValidatedLoopbackCdpUrl {
  if (typeof input !== 'string') {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址无效：必须是字符串')
  }
  const value = input.trim()
  if (!value || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址格式无效或包含空白/控制字符')
  }

  // Extract raw authority before URL parsing so obfuscated IPv4 forms like 127.1 or 0x7f000001
  // cannot sneak past WHATWG URL normalization into 127.0.0.1.
  const schemeMatch = /^(http|ws):\/\/([^/?#]+)/i.exec(value)
  if (!schemeMatch) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址仅支持 http:// 或 ws:// 协议')
  }
  const rawAuthority = schemeMatch[2]
  if (rawAuthority.includes('@')) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址不允许包含用户名或密码凭据')
  }
  let rawHost: string
  let rawPort: string
  if (rawAuthority.startsWith('[')) {
    const closeIdx = rawAuthority.indexOf(']')
    if (closeIdx === -1 || rawAuthority[closeIdx + 1] !== ':') {
      throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'IPv6 CDP 地址必须采用 [::1]:端口 格式')
    }
    rawHost = rawAuthority.slice(0, closeIdx + 1).toLowerCase()
    rawPort = rawAuthority.slice(closeIdx + 2)
  } else {
    const colonIdx = rawAuthority.lastIndexOf(':')
    if (colonIdx === -1) {
      throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址必须显式指定 1024–65535 范围内的端口')
    }
    rawHost = rawAuthority.slice(0, colonIdx).toLowerCase()
    rawPort = rawAuthority.slice(colonIdx + 1)
  }

  if (!LOOPBACK_CDP_HOSTS.has(rawHost)) {
    throw new ExternalBrowserError(
      'EXTERNAL_CDP_INVALID_URL',
      `安全限制：CDP 地址仅允许本机回环地址（127.0.0.1 / localhost / [::1]），已拒绝 ${rawHost}`
    )
  }
  if (!/^\d{4,5}$/.test(rawPort)) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 端口必须为 1024–65535 之间的整数')
  }
  const numericPort = Number(rawPort)
  if (!Number.isInteger(numericPort) || numericPort < 1024 || numericPort > 65535) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', `CDP 端口超出允许范围（1024–65535）：${rawPort}`)
  }

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', '无法解析 CDP 地址')
  }

  const allowedProtocols = options?.allowedProtocols ?? (['http:', 'ws:'] as const)
  if ((url.protocol !== 'http:' && url.protocol !== 'ws:') || !allowedProtocols.includes(url.protocol)) {
    throw new ExternalBrowserError(
      'EXTERNAL_CDP_INVALID_URL',
      `CDP 地址协议不被允许：${url.protocol}（仅允许 ${allowedProtocols.join(' / ')}）`
    )
  }
  if (url.username || url.password) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址不允许包含用户名或密码凭据')
  }
  const parsedHost = url.hostname.toLowerCase()
  if (!LOOPBACK_CDP_HOSTS.has(parsedHost)) {
    throw new ExternalBrowserError(
      'EXTERNAL_CDP_INVALID_URL',
      `安全限制：CDP 地址仅允许本机回环地址（127.0.0.1 / localhost / [::1]），已拒绝 ${parsedHost}`
    )
  }
  const parsedPort = Number(url.port)
  if (!url.port || !Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535 || parsedPort !== numericPort) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 端口必须为 1024–65535 之间的整数')
  }
  if (url.hash) {
    throw new ExternalBrowserError('EXTERNAL_CDP_INVALID_URL', 'CDP 地址不允许包含片段标识符 (#)')
  }

  return {
    href: url.href,
    origin: `${url.protocol}//${parsedHost}:${parsedPort}`,
    protocol: url.protocol,
    hostname: parsedHost,
    port: parsedPort
  }
}

/**
 * Only standard web pages (`http:` / `https:`) are visible and operable in external browsers.
 * Strictly blocks `chrome://`, `edge://`, `chrome-extension://`, `file://`, `devtools://`, etc.
 */
export function isAllowedExternalPageUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** Address input accepts a hostname, but never promotes executable/local protocols. */
export function normalizeBrowserUrl(input: string): string {
  if (typeof input !== 'string' || input.length > 8192) throw new Error('浏览器地址无效')
  const value = input.trim()
  if (!value || value === 'about:blank') return 'about:blank'
  if (/[\u0000-\u0020\u007f]/.test(value)) throw new Error('浏览器地址不能包含空白或控制字符')
  const local = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)
  const withScheme = local ? `http://${value}` : /^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`
  let url: URL
  try { url = new URL(withScheme) } catch { throw new Error('请输入有效的网页地址') }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error('内置浏览器仅支持 HTTP、HTTPS 和 about:blank 地址')
  if (url.username || url.password) throw new Error('请在网页中登录，不要将账号密码放入地址')
  return url.href
}

export function validateViewport(value: BrowserViewport | null): BrowserViewport | null {
  if (value === null) return null
  if (!value || typeof value !== 'object') throw new Error('浏览器视口参数无效')
  for (const dimension of [value.width, value.height]) {
    if (!Number.isInteger(dimension) || dimension < 240 || dimension > 3840) throw new Error('视口宽高应为 240–3840 像素之间的整数')
  }
  if (typeof value.mobile !== 'boolean' || !Number.isFinite(value.deviceScaleFactor) || value.deviceScaleFactor < 1 || value.deviceScaleFactor > 3) throw new Error('设备模拟参数无效')
  return { width: value.width, height: value.height, mobile: value.mobile, deviceScaleFactor: value.deviceScaleFactor }
}

export function validateZoom(value: number): number {
  if (!Number.isFinite(value) || value < 0.25 || value > 3) throw new Error('页面缩放应为 25%–300%')
  return value
}

export function validateContext(value: BrowserContext): BrowserContext {
  if (!value || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 500 || typeof value.engineId !== 'string' || !value.engineId || value.engineId.length > 1000) throw new Error('浏览器会话身份无效')
  return { sessionId: value.sessionId, engineId: value.engineId }
}

export function contextsMatch(left: BrowserContext | undefined, right: BrowserContext): boolean {
  return !!left && left.sessionId === right.sessionId && left.engineId === right.engineId
}

/** A page opened before session bootstrap may join that engine, never a different account/server. */
export function pendingBrowserEngineMatches(pending: BrowserConnectInput['expectedEngine'] | undefined, target: BrowserConnectInput['expectedEngine']): boolean {
  const address = (value: string): string => {
    try { return new URL(value).href.replace(/\/+$/, '') } catch { return value.replace(/\/+$/, '') }
  }
  return !!pending && pending.mode === target.mode &&
    (pending.mode === 'embedded' && !pending.baseUrl ||
      !!pending.baseUrl && address(pending.baseUrl) === address(target.baseUrl)) &&
    (pending.accountId ?? null) === (target.accountId ?? null) &&
    (pending.instanceId == null || pending.instanceId === target.instanceId)
}

export function validateSettings(previous: BrowserSettings, patch: Partial<BrowserSettings>): BrowserSettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('浏览器设置无效')
  const next = { ...previous }
  if (patch.homeUrl !== undefined) next.homeUrl = normalizeBrowserUrl(patch.homeUrl)
  if (patch.zoomFactor !== undefined) next.zoomFactor = validateZoom(patch.zoomFactor)
  if (patch.defaultViewport !== undefined) next.defaultViewport = validateViewport(patch.defaultViewport)
  for (const name of ['persistSession', 'aiEnabled', 'externalAutoAttachExistingTabs'] as const) {
    if (patch[name] !== undefined) {
      if (typeof patch[name] !== 'boolean') throw new Error('浏览器设置开关无效')
      next[name] = patch[name]
    }
  }
  if (patch.connectionMode !== undefined) {
    if (typeof patch.connectionMode !== 'string' || !CONNECTION_MODES.has(patch.connectionMode as BrowserConnectionMode)) {
      throw new Error('浏览器连接模式无效')
    }
    next.connectionMode = patch.connectionMode as BrowserConnectionMode
  }
  if (patch.externalChannel !== undefined) {
    if (typeof patch.externalChannel !== 'string' || !EXTERNAL_CHANNELS.has(patch.externalChannel as BrowserExternalChannel)) {
      throw new Error('外部浏览器通道无效')
    }
    next.externalChannel = patch.externalChannel as BrowserExternalChannel
  }
  if (patch.cdpUrl !== undefined) {
    const validated = validateLoopbackCdpUrl(patch.cdpUrl, { allowedProtocols: ['http:'] })
    next.cdpUrl = validated.origin
  }
  return next
}

/**
 * Backward-compatible loader for persisted `browser-settings.json`.
 * Preserves legacy 5-field files and falls back per-field to defaults when a single field is corrupt.
 */
export function sanitizeStoredBrowserSettings(defaults: BrowserSettings, raw: unknown): BrowserSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...defaults }
  const source = raw as Record<string, unknown>
  let result: BrowserSettings = { ...defaults }
  const keys: ReadonlyArray<keyof BrowserSettings> = [
    'homeUrl',
    'zoomFactor',
    'persistSession',
    'aiEnabled',
    'defaultViewport',
    'connectionMode',
    'externalChannel',
    'cdpUrl',
    'externalAutoAttachExistingTabs'
  ]
  for (const key of keys) {
    if (source[key] === undefined) continue
    try {
      result = validateSettings(result, { [key]: source[key] } as Partial<BrowserSettings>)
    } catch {
      /* Preserve defaults for corrupted individual fields while keeping valid legacy fields. */
    }
  }
  return result
}

export function clampBounds(bounds: { x: number; y: number; width: number; height: number }, window: { width: number; height: number }): { x: number; y: number; width: number; height: number } {
  if (!bounds || [bounds.x, bounds.y, bounds.width, bounds.height].some((value) => !Number.isFinite(value))) throw new Error('浏览器区域尺寸无效')
  const x = Math.min(window.width, Math.max(0, Math.round(bounds.x)))
  const y = Math.min(window.height, Math.max(0, Math.round(bounds.y)))
  return { x, y, width: Math.min(window.width - x, Math.max(0, Math.round(bounds.width))), height: Math.min(window.height - y, Math.max(0, Math.round(bounds.height))) }
}

export function browserError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
