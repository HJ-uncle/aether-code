import type {
  BrowserConsoleEntry,
  BrowserContext,
  BrowserElement,
  BrowserExternalChannel,
  BrowserScreenshot,
  BrowserSettings,
  BrowserSnapshot,
  BrowserTabState,
  BrowserToolRequest,
  BrowserToolResult,
  BrowserViewport,
  ExternalBrowserLaunchCommand,
  ExternalBrowserStatus
} from '../../shared/browser'
import type { BrowserNetworkDetail, BrowserNetworkList } from '../../shared/browser-network'
import { CdpClient, type CdpVersionProbe, probeCdpEndpoint } from './cdp-client'
import {
  type BrowserDetectOptions,
  buildChrome136LaunchCommand,
  detectInstalledExternalBrowsers,
  getExternalProfileDir,
  launchPersistentProfileBrowser,
  probePersistentProfile,
  resolveExternalBrowserCandidate
} from './external-chrome'
import { BrowserNetworkCollector } from './network-collector'
import {
  ExternalBrowserError,
  browserError,
  isAllowedExternalPageUrl,
  normalizeBrowserUrl,
  validateLoopbackCdpUrl,
  validateViewport
} from './validation'

interface CdpTargetInfo {
  targetId: string
  type: string
  title?: string
  url?: string
  attached?: boolean
}

interface ExternalTabSession {
  targetId: string
  sessionId: string
  url: string
  title: string
  navigationId: number
  viewport: BrowserViewport | null
  console: BrowserConsoleEntry[]
  logId: number
  network: BrowserNetworkCollector
  refs: Map<string, number>
  unsubscribeEvents: () => void
}

interface RuntimeEvalResult<T> {
  result?: { value?: T; objectId?: string; description?: string }
  exceptionDetails?: {
    text?: string
    url?: string
    lineNumber?: number
    exception?: { description?: string }
  }
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_CONSOLE_ENTRIES = 200
const MAX_SNAPSHOT_ELEMENTS = 160
const MAX_SNAPSHOT_TEXT = 16000

const EXTERNAL_SNAPSHOT_SCRIPT = `(() => {
  const MAX_ELEMENTS = ${MAX_SNAPSHOT_ELEMENTS};
  const MAX_TEXT = ${MAX_SNAPSHOT_TEXT};
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[contenteditable="true"]';
  const nodes = Array.from(document.querySelectorAll(selector));
  const elements = [];
  const refs = [];
  let truncated = false;
  for (const el of nodes) {
    if (!(el instanceof HTMLElement)) continue;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (elements.length >= MAX_ELEMENTS) { truncated = true; break; }
    const ref = 'e' + (elements.length + 1);
    el.setAttribute('data-aether-ext-ref', ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : tag === 'input' ? (el.type || 'textbox') : 'generic');
    const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.innerText || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 160);
    const isPassword = (el instanceof HTMLInputElement && (el.type || '').toLowerCase() === 'password') ||
      /(?:^|\\s)(?:current-password|new-password|one-time-code)(?:\\s|$)/i.test(el.getAttribute('autocomplete') || '');
    let value;
    if (!isPassword && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
      value = String(el.value || '').slice(0, 160);
    }
    const bounds = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
    const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    elements.push({ ref, role, name, ...(value !== undefined ? { value } : {}), bounds, inViewport });
    refs.push(ref);
  }
  const rawText = (document.body?.innerText || document.documentElement?.innerText || '').trim();
  const text = rawText.length > MAX_TEXT ? rawText.slice(0, MAX_TEXT) : rawText;
  if (rawText.length > MAX_TEXT) truncated = true;
  return {
    url: location.href,
    title: document.title || location.href,
    text,
    elements,
    truncated,
    viewport: {
      width: innerWidth,
      height: innerHeight,
      deviceScaleFactor: devicePixelRatio || 1,
      scrollX: Math.round(scrollX || 0),
      scrollY: Math.round(scrollY || 0)
    }
  };
})()`

function stringifyConsoleArg(arg: { value?: unknown; description?: string; type?: string }): string {
  if (arg.value !== undefined) {
    if (typeof arg.value === 'string') return arg.value
    try { return JSON.stringify(arg.value) } catch { return String(arg.value) }
  }
  if (typeof arg.description === 'string') return arg.description
  return arg.type ?? ''
}

function buildKeyDefinition(key: string): { key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text?: string } {
  const parts = key.split('+')
  const raw = parts.pop()!
  let modifiers = 0
  for (const modifier of parts) {
    const flag = ({ Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Command: 4, Shift: 8 } as Record<string, number>)[modifier]
    if (!flag) throw new Error(`不支持的修饰键：${modifier}`)
    modifiers |= flag
  }
  const definitions: Record<string, [string, string, number]> = {
    Enter: ['Enter', 'Enter', 13],
    Tab: ['Tab', 'Tab', 9],
    Escape: ['Escape', 'Escape', 27],
    Backspace: ['Backspace', 'Backspace', 8],
    Delete: ['Delete', 'Delete', 46],
    ArrowLeft: ['ArrowLeft', 'ArrowLeft', 37],
    ArrowUp: ['ArrowUp', 'ArrowUp', 38],
    ArrowRight: ['ArrowRight', 'ArrowRight', 39],
    ArrowDown: ['ArrowDown', 'ArrowDown', 40],
    Home: ['Home', 'Home', 36],
    End: ['End', 'End', 35],
    PageUp: ['PageUp', 'PageUp', 33],
    PageDown: ['PageDown', 'PageDown', 34],
    Space: [' ', 'Space', 32]
  }
  const def =
    definitions[raw] ??
    (raw.length === 1
      ? ([raw, /^[a-z]$/i.test(raw) ? `Key${raw.toUpperCase()}` : '', raw.toUpperCase().charCodeAt(0)] as [string, string, number])
      : undefined)
  if (!def) throw new Error(`不支持的按键：${raw}`)
  const [keyValue, code, windowsVirtualKeyCode] = def
  const text = raw === 'Enter' ? '\r' : !modifiers && keyValue.length === 1 ? keyValue : undefined
  return { key: keyValue, code, windowsVirtualKeyCode, modifiers, ...(text ? { text } : {}) }
}

export interface ExternalBrowserBackendOptions {
  getSettings: () => BrowserSettings
  getUserDataDir: () => string
  detectOptions?: BrowserDetectOptions
}

/**
 * Native CDP backend for reusing login state in an external Chrome/Edge instance.
 * Enforces strict loopback validation, HTTP/HTTPS-only page visibility, owned-tab close protection,
 * and non-destructive disconnection (only detaches target sessions and closes the WebSocket).
 */
export class ExternalBrowserBackend {
  private client: CdpClient | null = null
  private activeChannel: 'chrome' | 'msedge' | undefined
  private activeEndpoint: string | undefined
  private activeProfileDir: string | undefined
  private browserProduct: string | undefined
  private readonly ownedTargetIds = new Set<string>()
  private readonly sessions = new Map<string, ExternalTabSession>()

  constructor(private readonly options: ExternalBrowserBackendOptions) {}

  isConnected(): boolean {
    return this.client?.isOpen() ?? false
  }

  getOwnedTargetIds(): string[] {
    return [...this.ownedTargetIds]
  }

  getLaunchCommand(input?: { channel?: BrowserExternalChannel; cdpUrl?: string }): ExternalBrowserLaunchCommand {
    const settings = this.options.getSettings()
    return buildChrome136LaunchCommand({
      userDataDir: this.options.getUserDataDir(),
      channel: input?.channel ?? settings.externalChannel,
      cdpUrl: input?.cdpUrl ?? settings.cdpUrl,
      detectOptions: this.options.detectOptions
    })
  }

  async getStatus(): Promise<ExternalBrowserStatus> {
    const settings = this.options.getSettings()
    const installedBrowsers = detectInstalledExternalBrowsers(this.options.detectOptions)
    const connected = this.isConnected()

    let visibleTabCount = 0
    if (connected) {
      try {
        const visible = await this.listVisibleTargets(settings)
        visibleTabCount = visible.length
      } catch {
        visibleTabCount = 0
      }
    }

    const candidate = resolveExternalBrowserCandidate(settings.externalChannel, installedBrowsers)
    const inferredChannel: 'chrome' | 'msedge' =
      this.activeChannel ?? candidate?.channel ?? (settings.externalChannel === 'msedge' ? 'msedge' : 'chrome')
    const profileDir =
      this.activeProfileDir ??
      (settings.connectionMode === 'persistent-profile'
        ? getExternalProfileDir(this.options.getUserDataDir(), inferredChannel)
        : undefined)

    return {
      mode: settings.connectionMode,
      connected,
      ...(this.activeChannel ? { activeChannel: this.activeChannel } : {}),
      ...(this.browserProduct ? { browserProduct: this.browserProduct } : {}),
      ...(this.activeEndpoint ? { cdpEndpoint: this.activeEndpoint } : {}),
      ...(profileDir ? { profileDir } : {}),
      ownedTabCount: this.ownedTargetIds.size,
      visibleTabCount,
      installedBrowsers
    }
  }

  async testConnection(
    override?: Partial<Pick<BrowserSettings, 'connectionMode' | 'externalChannel' | 'cdpUrl'>>,
    signal?: AbortSignal
  ): Promise<ExternalBrowserStatus> {
    const current = this.options.getSettings()
    const effective: BrowserSettings = {
      ...current,
      ...(override?.connectionMode !== undefined ? { connectionMode: override.connectionMode } : {}),
      ...(override?.externalChannel !== undefined ? { externalChannel: override.externalChannel } : {}),
      ...(override?.cdpUrl !== undefined ? { cdpUrl: override.cdpUrl } : {})
    }
    const installedBrowsers = detectInstalledExternalBrowsers(this.options.detectOptions)

    if (effective.connectionMode === 'builtin') {
      return {
        mode: 'builtin',
        connected: false,
        ownedTabCount: 0,
        visibleTabCount: 0,
        installedBrowsers
      }
    }

    try {
      const probeResult = await this.probeForSettings(effective, signal)
      // Connect or verify live socket so we can report accurate visible tab count without disrupting tabs.
      if (!this.client?.isOpen() || this.activeEndpoint !== probeResult.httpOrigin) {
        await this.disconnect()
        await this.attachClient(probeResult.wsUrl, {
          endpoint: probeResult.httpOrigin,
          browserProduct: probeResult.browser,
          channel: probeResult.channel,
          profileDir: probeResult.profileDir,
          signal
        })
      }
      const visible = await this.listVisibleTargets(effective, signal)
      return {
        mode: effective.connectionMode,
        connected: true,
        ...(this.activeChannel ? { activeChannel: this.activeChannel } : {}),
        ...(this.browserProduct ? { browserProduct: this.browserProduct } : {}),
        ...(this.activeEndpoint ? { cdpEndpoint: this.activeEndpoint } : {}),
        ...(this.activeProfileDir ? { profileDir: this.activeProfileDir } : {}),
        ownedTabCount: this.ownedTargetIds.size,
        visibleTabCount: visible.length,
        installedBrowsers
      }
    } catch (error) {
      const extError = error instanceof ExternalBrowserError ? error : undefined
      const launchCmd =
        effective.connectionMode === 'external-cdp'
          ? buildChrome136LaunchCommand({
              userDataDir: this.options.getUserDataDir(),
              channel: effective.externalChannel,
              cdpUrl: effective.cdpUrl,
              detectOptions: this.options.detectOptions
            }).command
          : extError?.launchCommand
      const chrome136HintNeeded =
        extError?.chrome136HintNeeded ?? (effective.connectionMode === 'external-cdp' && extError?.code === 'EXTERNAL_BROWSER_UNREACHABLE')
      return {
        mode: effective.connectionMode,
        connected: false,
        ownedTabCount: this.ownedTargetIds.size,
        visibleTabCount: 0,
        installedBrowsers,
        ...(chrome136HintNeeded ? { chrome136HintNeeded: true } : {}),
        ...(launchCmd ? { launchCommand: launchCmd } : {}),
        errorCode: extError?.code ?? 'EXTERNAL_BROWSER_UNREACHABLE',
        errorMessage: browserError(error)
      }
    }
  }

  /**
   * Launches (or reuses) the isolated persistent-profile Chrome/Edge window so the user can sign in once.
   */
  async launchLoginWindow(
    input?: { channel?: BrowserExternalChannel; url?: string },
    signal?: AbortSignal
  ): Promise<ExternalBrowserStatus> {
    const settings = this.options.getSettings()
    const channel = input?.channel ?? settings.externalChannel
    const installedBrowsers = detectInstalledExternalBrowsers(this.options.detectOptions)
    const initialUrl =
      input?.url && isAllowedExternalPageUrl(input.url)
        ? input.url
        : settings.homeUrl && isAllowedExternalPageUrl(settings.homeUrl)
          ? settings.homeUrl
          : undefined

    const launched = await launchPersistentProfileBrowser({
      userDataDir: this.options.getUserDataDir(),
      channel,
      initialUrl,
      signal,
      detectOptions: this.options.detectOptions
    })

    if (!this.client?.isOpen() || this.activeEndpoint !== launched.httpUrl) {
      await this.disconnect()
      await this.attachClient(launched.wsUrl, {
        endpoint: launched.httpUrl,
        browserProduct: launched.probe.browser,
        channel: launched.channel,
        profileDir: launched.profileDir,
        signal
      })
    }

    const visible = await this.listVisibleTargets(settings, signal)
    return {
      mode: settings.connectionMode,
      connected: true,
      activeChannel: launched.channel,
      browserProduct: launched.probe.browser,
      cdpEndpoint: launched.httpUrl,
      profileDir: launched.profileDir,
      ownedTabCount: this.ownedTargetIds.size,
      visibleTabCount: visible.length,
      installedBrowsers
    }
  }

  /**
   * Safely disconnects the CDP WebSocket and detaches all attached sessions.
   * Never closes external browser windows, never kills external processes, and never clears cookies.
   */
  async disconnect(): Promise<void> {
    const client = this.client
    this.client = null
    for (const session of this.sessions.values()) {
      session.unsubscribeEvents()
      session.network.clear()
      session.refs.clear()
    }
    this.sessions.clear()
    this.ownedTargetIds.clear()
    this.activeEndpoint = undefined
    this.browserProduct = undefined
    this.activeChannel = undefined
    this.activeProfileDir = undefined
    if (client) {
      await client.disconnect()
    }
  }

  /** Alias for lifecycle cleanup; strictly performs non-destructive detach + ws.close(). */
  async dispose(): Promise<void> {
    await this.disconnect()
  }

  async execute(
    request: BrowserToolRequest,
    context: BrowserContext,
    signal?: AbortSignal
  ): Promise<BrowserToolResult> {
    const settings = this.options.getSettings()
    let dispatched = false
    const metadata = (
      success: boolean,
      errorCode?: string,
      extra?: { chrome136HintNeeded?: boolean; launchCommand?: string }
    ): NonNullable<BrowserToolResult['metadata']> => ({
      code:
        errorCode ??
        (success
          ? dispatched
            ? 'BROWSER_OPERATION_COMPLETE'
            : 'BROWSER_OBSERVATION_COMPLETE'
          : dispatched
            ? 'BROWSER_OPERATION_UNCONFIRMED'
            : 'BROWSER_OPERATION_NOT_PERFORMED'),
      operationPerformed: success ? dispatched : dispatched ? 'unknown' : false,
      backend: settings.connectionMode,
      ...(extra?.chrome136HintNeeded ? { chrome136HintNeeded: true } : {}),
      ...(extra?.launchCommand ? { launchCommand: extra.launchCommand } : {})
    })

    try {
      if (signal?.aborted) throw new Error('外部浏览器操作已取消')
      if (!settings.aiEnabled) throw new Error('浏览器的 AI 操作已在设置中关闭')
      if (settings.connectionMode === 'builtin') {
        throw new ExternalBrowserError('EXTERNAL_BROWSER_UNREACHABLE', '当前浏览器连接模式为内置浏览器')
      }

      if (request.action === 'tabs') {
        await this.ensureConnected(settings, false, signal)
        const targets = await this.listVisibleTargets(settings, signal)
        const tabs = targets.map((target) => this.toTabState(target, context))
        return { success: true, output: tabs, metadata: metadata(true) }
      }

      if (request.action === 'open') {
        const rawUrl = request.url ?? (isAllowedExternalPageUrl(settings.homeUrl) ? settings.homeUrl : 'https://example.com')
        const normalized = normalizeBrowserUrl(rawUrl)
        if (!isAllowedExternalPageUrl(normalized)) {
          throw new ExternalBrowserError(
            'EXTERNAL_PAGE_FORBIDDEN',
            `外部浏览器模式仅允许打开 HTTP/HTTPS 网页地址，已拒绝：${rawUrl}`
          )
        }
        await this.ensureConnected(settings, true, signal)
        dispatched = true
        const created = await this.client!.send<{ targetId?: string }>(
          'Target.createTarget',
          { url: normalized },
          { signal }
        )
        if (!created.targetId) throw new Error('外部浏览器未能创建新标签页')
        this.ownedTargetIds.add(created.targetId)
        const session = await this.ensureTabSession(created.targetId, normalized, normalized, signal)
        await this.waitBrieflyForLoad(session, signal)
        const target = await this.findTargetInfo(created.targetId, signal)
        return {
          success: true,
          output: this.toTabState(
            target ?? { targetId: created.targetId, type: 'page', url: session.url, title: session.title },
            context
          ),
          metadata: metadata(true)
        }
      }

      if (!request.tabId) throw new Error('请先提供有效的外部浏览器 tabId')
      await this.ensureConnected(settings, false, signal)

      if (request.action === 'close') {
        await this.closeOwnedTarget(request.tabId, signal)
        dispatched = true
        return { success: true, output: { closed: true, tabId: request.tabId }, metadata: metadata(true) }
      }

      const target = await this.assertOperableTarget(request.tabId, settings, signal)
      const session = await this.ensureTabSession(target.targetId, target.url ?? '', target.title ?? '', signal)

      switch (request.action) {
        case 'navigate': {
          dispatched = true
          const output = await this.navigateSession(session, request.url, context, signal)
          return { success: true, output, metadata: metadata(true) }
        }
        case 'snapshot': {
          const output = await this.captureSnapshot(session, context, signal)
          return { success: true, output, metadata: metadata(true) }
        }
        case 'screenshot': {
          const output = await this.captureScreenshot(session, context, signal)
          return { success: true, output, metadata: metadata(true) }
        }
        case 'click': {
          dispatched = true
          await this.clickInSession(session, request, signal)
          const snapshot = await this.captureSnapshot(session, context, signal)
          return { success: true, output: snapshot, metadata: metadata(true) }
        }
        case 'fill': {
          dispatched = true
          await this.fillInSession(session, request, signal)
          const snapshot = await this.captureSnapshot(session, context, signal)
          return { success: true, output: snapshot, metadata: metadata(true) }
        }
        case 'scroll': {
          dispatched = true
          await this.scrollInSession(session, request, signal)
          const snapshot = await this.captureSnapshot(session, context, signal)
          return { success: true, output: snapshot, metadata: metadata(true) }
        }
        case 'press_key': {
          dispatched = true
          await this.pressKeyInSession(session, request.key, signal)
          const snapshot = await this.captureSnapshot(session, context, signal)
          return { success: true, output: snapshot, metadata: metadata(true) }
        }
        case 'wait': {
          await this.waitInSession(session, request, signal)
          const snapshot = await this.captureSnapshot(session, context, signal)
          return { success: true, output: snapshot, metadata: metadata(true) }
        }
        case 'console': {
          return { success: true, output: [...session.console], metadata: metadata(true) }
        }
        case 'network': {
          const list: BrowserNetworkList = session.network.list(this.sessionTabState(session, context), request.query)
          return { success: true, output: list, metadata: metadata(true) }
        }
        case 'network_detail': {
          if (!request.requestId) throw new Error('请提供要查看的网络请求 ID')
          const detail: BrowserNetworkDetail = await session.network.detail(
            this.sessionTabState(session, context),
            request.requestId,
            {
              bodyTarget: request.bodyTarget,
              bodyOffset: request.bodyOffset,
              bodyLimit: request.bodyLimit
            }
          )
          return { success: true, output: detail, metadata: metadata(true) }
        }
        case 'viewport': {
          const viewport = validateViewport(request.viewport ?? null)
          dispatched = true
          await this.applyViewport(session, viewport, signal)
          return { success: true, output: this.sessionTabState(session, context), metadata: metadata(true) }
        }
        default:
          throw new Error(`外部浏览器不支持此操作：${String((request as { action: unknown }).action)}`)
      }
    } catch (error) {
      if (error instanceof ExternalBrowserError) {
        return {
          success: false,
          error: error.message,
          metadata: metadata(false, error.code, {
            chrome136HintNeeded: error.chrome136HintNeeded,
            launchCommand: error.launchCommand
          })
        }
      }
      return {
        success: false,
        error: browserError(error),
        metadata: metadata(false)
      }
    }
  }

  private async probeForSettings(
    settings: BrowserSettings,
    signal?: AbortSignal
  ): Promise<CdpVersionProbe & { channel?: 'chrome' | 'msedge'; profileDir?: string }> {
    if (settings.connectionMode === 'external-cdp') {
      const validated = validateLoopbackCdpUrl(settings.cdpUrl, { allowedProtocols: ['http:'] })
      try {
        const probe = await probeCdpEndpoint(validated.origin, { timeoutMs: 4000, signal })
        return probe
      } catch (error) {
        if (error instanceof ExternalBrowserError && error.code === 'EXTERNAL_CDP_INVALID_URL') {
          throw error
        }
        const cmd = buildChrome136LaunchCommand({
          userDataDir: this.options.getUserDataDir(),
          channel: settings.externalChannel,
          cdpUrl: validated.origin,
          detectOptions: this.options.detectOptions
        })
        throw new ExternalBrowserError(
          'EXTERNAL_BROWSER_UNREACHABLE',
          `无法连接到外部 CDP 地址 (${validated.origin})。Chrome 136+ 禁止对默认用户数据目录开启远程调试，请使用独立的 --user-data-dir 启动浏览器后重试。`,
          { chrome136HintNeeded: true, launchCommand: cmd.command, cause: error }
        )
      }
    }

    // persistent-profile mode
    const candidates = detectInstalledExternalBrowsers(this.options.detectOptions)
    const candidate = resolveExternalBrowserCandidate(settings.externalChannel, candidates)
    if (!candidate) {
      throw new ExternalBrowserError(
        'EXTERNAL_BROWSER_NOT_FOUND',
        '未在本机检测到可用的 Chrome 或 Edge，请先安装或切换到「外部 CDP 地址」模式。'
      )
    }
    const profileDir = getExternalProfileDir(this.options.getUserDataDir(), candidate.channel)
    const live = await probePersistentProfile(profileDir, { timeoutMs: 2500, signal })
    if (!live) {
      throw new ExternalBrowserError(
        'EXTERNAL_BROWSER_UNREACHABLE',
        `尚未检测到运行中的 ${candidate.displayName} 独立登录窗口。请点击「打开登录窗口」启动并登录后重试。`
      )
    }
    return {
      ...live.probe,
      channel: candidate.channel,
      profileDir
    }
  }

  private async ensureConnected(
    settings: BrowserSettings,
    autoLaunchPersistent: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    if (this.client?.isOpen()) return

    if (settings.connectionMode === 'persistent-profile' && autoLaunchPersistent) {
      const launched = await launchPersistentProfileBrowser({
        userDataDir: this.options.getUserDataDir(),
        channel: settings.externalChannel,
        signal,
        detectOptions: this.options.detectOptions
      })
      await this.attachClient(launched.wsUrl, {
        endpoint: launched.httpUrl,
        browserProduct: launched.probe.browser,
        channel: launched.channel,
        profileDir: launched.profileDir,
        signal
      })
      return
    }

    const probe = await this.probeForSettings(settings, signal)
    await this.attachClient(probe.wsUrl, {
      endpoint: probe.httpOrigin,
      browserProduct: probe.browser,
      channel: probe.channel,
      profileDir: probe.profileDir,
      signal
    })
  }

  private async attachClient(
    wsUrl: string,
    info: {
      endpoint: string
      browserProduct?: string
      channel?: 'chrome' | 'msedge'
      profileDir?: string
      signal?: AbortSignal
    }
  ): Promise<void> {
    const client = await CdpClient.connect(wsUrl, { signal: info.signal })
    this.client = client
    this.activeEndpoint = info.endpoint
    this.browserProduct = info.browserProduct
    this.activeChannel = info.channel
    this.activeProfileDir = info.profileDir
    client.onClose(() => {
      if (this.client !== client) return
      this.client = null
      for (const session of this.sessions.values()) {
        session.unsubscribeEvents()
        session.network.clear()
        session.refs.clear()
      }
      this.sessions.clear()
    })
  }

  private async getAllPageTargets(signal?: AbortSignal): Promise<CdpTargetInfo[]> {
    if (!this.client?.isOpen()) {
      throw new ExternalBrowserError('EXTERNAL_BROWSER_UNREACHABLE', '外部浏览器未连接')
    }
    const result = await this.client.send<{ targetInfos?: CdpTargetInfo[] }>('Target.getTargets', undefined, { signal })
    const infos = Array.isArray(result.targetInfos) ? result.targetInfos : []
    return infos.filter((item) => item && item.type === 'page' && typeof item.targetId === 'string')
  }

  private async findTargetInfo(targetId: string, signal?: AbortSignal): Promise<CdpTargetInfo | undefined> {
    const pages = await this.getAllPageTargets(signal)
    return pages.find((item) => item.targetId === targetId)
  }

  /**
   * Lists external page targets visible to AI:
   * - Strictly filters to `http:` and `https:` URLs (blocking `chrome://`, `edge://`, `file://`, `chrome-extension://`, `devtools://`).
   * - When `externalAutoAttachExistingTabs` is false (default), restricts visibility to `ownedTargetIds`.
   */
  async listVisibleTargets(settings = this.options.getSettings(), signal?: AbortSignal): Promise<CdpTargetInfo[]> {
    const pages = await this.getAllPageTargets(signal)
    return pages.filter((target) => {
      if (!isAllowedExternalPageUrl(target.url ?? '')) return false
      if (!settings.externalAutoAttachExistingTabs && !this.ownedTargetIds.has(target.targetId)) return false
      return true
    })
  }

  private async assertOperableTarget(
    targetId: string,
    settings: BrowserSettings,
    signal?: AbortSignal
  ): Promise<CdpTargetInfo> {
    const target = await this.findTargetInfo(targetId, signal)
    if (!target) {
      this.sessions.delete(targetId)
      this.ownedTargetIds.delete(targetId)
      throw new Error(`找不到外部浏览器标签页：${targetId}`)
    }
    if (!settings.externalAutoAttachExistingTabs && !this.ownedTargetIds.has(targetId)) {
      throw new ExternalBrowserError(
        'EXTERNAL_PAGE_FORBIDDEN',
        '当前仅允许操作 Aether 新建的外部标签页；如需访问已有网页标签，请在浏览器设置中开启「允许接管已有网页标签」。'
      )
    }
    if (!isAllowedExternalPageUrl(target.url ?? '')) {
      throw new ExternalBrowserError(
        'EXTERNAL_PAGE_FORBIDDEN',
        `安全限制：外部浏览器模式下禁止访问敏感或本地协议页面 (${target.url || 'unknown'})`
      )
    }
    return target
  }

  /**
   * Strictly enforces external tab close safety:
   * 1. Only tabs recorded in `ownedTargetIds` may be closed.
   * 2. Refuses closing if total page targets across the browser <= 1 (prevents exiting user's browser).
   */
  private async closeOwnedTarget(targetId: string, signal?: AbortSignal): Promise<void> {
    if (!this.ownedTargetIds.has(targetId)) {
      throw new ExternalBrowserError(
        'EXTERNAL_TAB_CLOSE_DENIED',
        '安全限制：外部浏览器模式下禁止关闭非 Aether 新建的标签页'
      )
    }
    const allPages = await this.getAllPageTargets(signal)
    if (allPages.length <= 1) {
      throw new ExternalBrowserError(
        'EXTERNAL_TAB_CLOSE_DENIED',
        '安全限制：禁止关闭外部浏览器的最后一个标签页，以避免导致浏览器退出'
      )
    }
    const existingSession = this.sessions.get(targetId)
    if (existingSession) {
      existingSession.unsubscribeEvents()
      existingSession.network.clear()
      existingSession.refs.clear()
      this.sessions.delete(targetId)
      await this.client?.detachFromTarget(existingSession.sessionId)
    }
    await this.client!.send('Target.closeTarget', { targetId }, { signal })
    this.ownedTargetIds.delete(targetId)
  }

  private async ensureTabSession(
    targetId: string,
    url: string,
    title: string,
    signal?: AbortSignal
  ): Promise<ExternalTabSession> {
    const existing = this.sessions.get(targetId)
    if (existing && this.client?.isOpen()) {
      existing.url = url || existing.url
      existing.title = title || existing.title
      return existing
    }
    const client = this.client!
    const sessionId = await client.attachToTarget(targetId, signal)
    const session: ExternalTabSession = {
      targetId,
      sessionId,
      url,
      title: title || url || '外部浏览器标签',
      navigationId: 1,
      viewport: null,
      console: [],
      logId: 0,
      network: new BrowserNetworkCollector((method, params) =>
        client.send(method, params, { sessionId })
      ),
      refs: new Map(),
      unsubscribeEvents: () => {}
    }

    session.unsubscribeEvents = client.onSessionEvent(sessionId, (method, params) => {
      if (method.startsWith('Network.')) {
        session.network.event(method, params, session.navigationId)
        return
      }
      if (method === 'Page.frameNavigated') {
        const frame = params.frame as { parentId?: string; url?: string } | undefined
        if (frame && !frame.parentId && typeof frame.url === 'string') {
          session.url = frame.url
          session.navigationId += 1
          session.refs.clear()
        }
        return
      }
      if (method === 'Runtime.consoleAPICalled') {
        const level = typeof params.type === 'string' ? params.type : 'log'
        const args = Array.isArray(params.args)
          ? (params.args as Array<{ value?: unknown; description?: string; type?: string }>)
          : []
        const message = args.map(stringifyConsoleArg).join(' ').slice(0, 2000)
        this.pushConsole(session, level, message)
        return
      }
      if (method === 'Runtime.exceptionThrown') {
        const details = params.exceptionDetails as
          | { text?: string; exception?: { description?: string }; url?: string; lineNumber?: number }
          | undefined
        if (details) {
          this.pushConsole(
            session,
            'error',
            (details.exception?.description ?? details.text ?? 'Uncaught exception').slice(0, 2000),
            details.url,
            details.lineNumber
          )
        }
      }
    })

    this.sessions.set(targetId, session)

    // Enable core CDP domains (ignore optional domain errors on minimal mocks).
    await Promise.allSettled([
      client.send('Page.enable', undefined, { sessionId, signal }),
      client.send('Runtime.enable', undefined, { sessionId, signal }),
      client.send('DOM.enable', undefined, { sessionId, signal }),
      client.send(
        'Network.enable',
        { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 4 * 1024 * 1024, maxPostDataSize: 2 * 1024 * 1024 },
        { sessionId, signal }
      )
    ])

    return session
  }

  private pushConsole(session: ExternalTabSession, level: string, message: string, source?: string, line?: number): void {
    session.console.push({
      id: ++session.logId,
      timestamp: Date.now(),
      level,
      message,
      ...(source ? { source } : {}),
      ...(typeof line === 'number' ? { line } : {})
    })
    if (session.console.length > MAX_CONSOLE_ENTRIES) {
      session.console.splice(0, session.console.length - MAX_CONSOLE_ENTRIES)
    }
  }

  private async evalInSession<T>(session: ExternalTabSession, expression: string, signal?: AbortSignal): Promise<T> {
    const result = await this.client!.send<RuntimeEvalResult<T>>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      { sessionId: session.sessionId, signal }
    )
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '网页脚本执行失败')
    }
    return result.result?.value as T
  }

  private async waitBrieflyForLoad(session: ExternalTabSession, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      if (signal?.aborted) return
      try {
        const state = await this.evalInSession<string>(session, 'document.readyState', signal)
        if (state === 'interactive' || state === 'complete') return
      } catch {
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
  }

  private async navigateSession(
    session: ExternalTabSession,
    rawUrl: string | undefined,
    context: BrowserContext,
    signal?: AbortSignal
  ): Promise<BrowserTabState> {
    if (!rawUrl) throw new Error('请提供要跳转的网页地址')
    const normalized = normalizeBrowserUrl(rawUrl)
    if (!isAllowedExternalPageUrl(normalized)) {
      throw new ExternalBrowserError(
        'EXTERNAL_PAGE_FORBIDDEN',
        `外部浏览器模式仅允许跳转到 HTTP/HTTPS 网页地址，已拒绝：${rawUrl}`
      )
    }
    const nav = await this.client!.send<{ errorText?: string }>(
      'Page.navigate',
      { url: normalized },
      { sessionId: session.sessionId, signal }
    )
    if (nav.errorText) {
      throw new Error(`网页跳转失败：${nav.errorText}`)
    }
    session.url = normalized
    session.navigationId += 1
    session.refs.clear()
    await this.waitBrieflyForLoad(session, signal)
    const target = await this.findTargetInfo(session.targetId, signal)
    if (target?.title) session.title = target.title
    if (target?.url) session.url = target.url
    return this.sessionTabState(session, context)
  }

  private async captureSnapshot(
    session: ExternalTabSession,
    context: BrowserContext,
    signal?: AbortSignal
  ): Promise<BrowserSnapshot> {
    const data = await this.evalInSession<{
      url: string
      title: string
      text: string
      elements: BrowserElement[]
      truncated: boolean
      viewport: BrowserSnapshot['viewport']
    }>(session, EXTERNAL_SNAPSHOT_SCRIPT, signal)
    if (data?.url && !isAllowedExternalPageUrl(data.url)) {
      throw new ExternalBrowserError(
        'EXTERNAL_PAGE_FORBIDDEN',
        `安全限制：当前外部标签页已跳转至非 HTTP/HTTPS 地址 (${data.url})`
      )
    }
    if (data?.url) session.url = data.url
    if (data?.title) session.title = data.title
    return {
      tab: this.sessionTabState(session, context),
      text: data?.text ?? '',
      elements: Array.isArray(data?.elements) ? data.elements : [],
      truncated: Boolean(data?.truncated),
      viewport: data?.viewport ?? { width: 1280, height: 800, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 }
    }
  }

  private async captureScreenshot(
    session: ExternalTabSession,
    context: BrowserContext,
    signal?: AbortSignal
  ): Promise<BrowserScreenshot> {
    const viewport = await this.evalInSession<BrowserScreenshot['viewport']>(
      session,
      '({ width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio || 1 })',
      signal
    )
    const captured = await this.client!.send<{ data?: string }>(
      'Page.captureScreenshot',
      { format: 'png', fromSurface: true },
      { sessionId: session.sessionId, signal }
    )
    if (typeof captured.data !== 'string' || !captured.data) {
      throw new Error('外部浏览器未返回有效的截图数据')
    }
    const png = Buffer.from(captured.data, 'base64')
    if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new Error('外部浏览器返回的截图不是有效的 PNG 图像')
    }
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    return {
      tab: this.sessionTabState(session, context),
      dataUrl: `data:image/png;base64,${captured.data}`,
      mimeType: 'image/png',
      filename: `external-browser-${Date.now()}.png`,
      size: png.length,
      width,
      height,
      viewport: viewport ?? { width, height, deviceScaleFactor: 1 }
    }
  }

  private resolveSelectorExpression(request: BrowserToolRequest): string {
    if (request.ref) {
      return `document.querySelector('[data-aether-ext-ref=${JSON.stringify(request.ref)}]')`
    }
    if (request.selector) {
      return `document.querySelector(${JSON.stringify(request.selector)})`
    }
    throw new Error('请提供要操作元素的 ref 或 selector')
  }

  private async clickInSession(
    session: ExternalTabSession,
    request: BrowserToolRequest,
    signal?: AbortSignal
  ): Promise<void> {
    let x: number
    let y: number
    if (request.ref || request.selector) {
      const lookup = this.resolveSelectorExpression(request)
      const coords = await this.evalInSession<{ x: number; y: number }>(
        session,
        `(() => {
          const el = ${lookup};
          if (!(el instanceof HTMLElement) || !el.isConnected) throw new Error('找不到目标元素，请重新读取页面快照');
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) throw new Error('目标元素当前不可见');
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`,
        signal
      )
      x = coords.x
      y = coords.y
    } else if (typeof request.x === 'number' && typeof request.y === 'number' && Number.isFinite(request.x) && Number.isFinite(request.y)) {
      x = request.x
      y = request.y
    } else {
      throw new Error('点击操作需要提供 ref、selector 或有效坐标 (x, y)')
    }

    await this.client!.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
      { sessionId: session.sessionId, signal }
    )
    await this.client!.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
      { sessionId: session.sessionId, signal }
    )
  }

  private async fillInSession(
    session: ExternalTabSession,
    request: BrowserToolRequest,
    signal?: AbortSignal
  ): Promise<void> {
    if (typeof request.text !== 'string' || request.text.length > 100000) {
      throw new Error('输入内容无效或过长')
    }
    const lookup = this.resolveSelectorExpression(request)
    await this.evalInSession<boolean>(
      session,
      `(() => {
        const el = ${lookup};
        if (!(el instanceof HTMLElement) || !el.isConnected) throw new Error('找不到目标输入框，请重新读取页面快照');
        if (el.matches(':disabled,[readonly],[aria-disabled="true"]')) throw new Error('目标输入框不可编辑');
        const isPassword = (el instanceof HTMLInputElement && (el.type || '').toLowerCase() === 'password') ||
          /(?:^|\\s)(?:current-password|new-password|one-time-code)(?:\\s|$)/i.test(el.getAttribute('autocomplete') || '');
        if (isPassword) throw new Error('安全限制：禁止 AI 直接填写密码或一次性验证码输入框，请在外部浏览器窗口中手动输入');
        if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement) && !el.isContentEditable) {
          throw new Error('目标元素不是可编辑输入框');
        }
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.focus();
        if (el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        } else if (typeof el.select === 'function') {
          el.select();
        }
        return true;
      })()`,
      signal
    )
    await this.client!.send(
      'Input.insertText',
      { text: request.text },
      { sessionId: session.sessionId, signal }
    )
  }

  private async scrollInSession(
    session: ExternalTabSession,
    request: BrowserToolRequest,
    signal?: AbortSignal
  ): Promise<void> {
    const deltaX = Number.isFinite(request.deltaX) ? request.deltaX! : 0
    const deltaY = Number.isFinite(request.deltaY) ? request.deltaY! : 400
    if (request.ref || request.selector) {
      const lookup = this.resolveSelectorExpression(request)
      await this.evalInSession<void>(
        session,
        `(() => {
          const el = ${lookup};
          if (!(el instanceof HTMLElement) || !el.isConnected) throw new Error('找不到滚动目标元素');
          el.scrollBy(${deltaX}, ${deltaY});
        })()`,
        signal
      )
    } else {
      await this.evalInSession<void>(session, `window.scrollBy(${deltaX}, ${deltaY})`, signal)
    }
  }

  private async pressKeyInSession(
    session: ExternalTabSession,
    key: string | undefined,
    signal?: AbortSignal
  ): Promise<void> {
    if (!key || key.length > 80) throw new Error('按键参数无效')
    const def = buildKeyDefinition(key)
    await this.client!.send(
      'Input.dispatchKeyEvent',
      { type: 'keyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, modifiers: def.modifiers, ...(def.text ? { text: def.text } : {}) },
      { sessionId: session.sessionId, signal }
    )
    await this.client!.send(
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, modifiers: def.modifiers },
      { sessionId: session.sessionId, signal }
    )
  }

  private async waitInSession(
    session: ExternalTabSession,
    request: BrowserToolRequest,
    signal?: AbortSignal
  ): Promise<void> {
    const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 5000, 100), 30000)
    const deadline = Date.now() + timeoutMs
    if (!request.selector && !request.text) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(new Error('等待已取消')); return }
        const onAbort = (): void => { clearTimeout(timer); reject(new Error('等待已取消')) }
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, Math.min(timeoutMs, 10000))
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      return
    }
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('等待已取消')
      const matched = await this.evalInSession<boolean>(
        session,
        `(() => {
          const okSelector = ${request.selector ? `Boolean(document.querySelector(${JSON.stringify(request.selector)}))` : 'true'};
          const okText = ${request.text ? `(document.body?.innerText || '').includes(${JSON.stringify(request.text)})` : 'true'};
          return okSelector && okText;
        })()`,
        signal
      )
      if (matched) return
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    throw new Error(`等待页面条件超时 (${timeoutMs}ms)`)
  }

  private async applyViewport(
    session: ExternalTabSession,
    viewport: BrowserViewport | null,
    signal?: AbortSignal
  ): Promise<void> {
    if (!viewport) {
      await this.client!.send('Emulation.clearDeviceMetricsOverride', undefined, {
        sessionId: session.sessionId,
        signal
      })
      session.viewport = null
      return
    }
    await this.client!.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        mobile: viewport.mobile
      },
      { sessionId: session.sessionId, signal }
    )
    session.viewport = viewport
  }

  private toTabState(target: CdpTargetInfo, context: BrowserContext): BrowserTabState {
    const session = this.sessions.get(target.targetId)
    return {
      tabId: target.targetId,
      url: target.url ?? session?.url ?? '',
      title: target.title || session?.title || target.url || '外部浏览器标签',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      viewport: session?.viewport ?? null,
      navigationId: session?.navigationId ?? 1,
      context
    }
  }

  private sessionTabState(session: ExternalTabSession, context: BrowserContext): BrowserTabState {
    return {
      tabId: session.targetId,
      url: session.url,
      title: session.title,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      viewport: session.viewport,
      navigationId: session.navigationId,
      context
    }
  }
}
