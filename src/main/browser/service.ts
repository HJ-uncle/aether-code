import { app, BrowserWindow, nativeImage, session, WebContentsView } from 'electron'
import type { Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type {
  BrowserAction, BrowserBoundsInput, BrowserClickInteraction, BrowserConsoleEntry, BrowserContext, BrowserCreateInput,
  BrowserElement, BrowserEvent, BrowserExecutionIdentity, BrowserExternalChannel, BrowserLocalFileContent, BrowserLocalFileInfo, BrowserReadKind, BrowserScreenshot,
  BrowserSettings, BrowserSnapshot, BrowserSurfaceOwner, BrowserTabPresentation, BrowserTabState, BrowserToolRequest, BrowserToolResult, BrowserUnavailableSnapshot,
  ExternalBrowserLaunchCommand, ExternalBrowserStatus
} from '../../shared/browser'
import { BrowserSettingsStore } from './settings'
import { ExternalBrowserBackend } from './external-backend'
import { BrowserNetworkCollector } from './network-collector'
import type { BrowserNetworkDetail, BrowserNetworkDetailOptions, BrowserNetworkList, BrowserNetworkQuery } from '../../shared/browser-network'
import type { BrowserConnectInput, BrowserPickedElement } from '../../shared/browser-api'
import { browserError, clampBounds, contextsMatch, normalizeBrowserUrl, pendingBrowserEngineMatches, validateContext, validateViewport, validateZoom } from './validation'
import { BrowserInputQueueError, OwnedBrowserInputQueue, type BrowserInputLease } from './owned-input-queue'
import { BrowserLocalFiles, isLocalFileUrl, userLocalPath, type LocalBrowserGrant } from './local-files'
import { readLocalFileContent } from './local-file-content'
import { inspectLocalDirectoryEntry, readLocalDirectory, type LocalDirectoryGrant, type LocalDirectoryTarget } from './local-directory'
import { BrowserPresentationRegistry, BrowserSurfaceOwnership, validatePresentation } from './surface-ownership'

interface BrowserEntry {
  owner: BrowserWindow
  view: WebContentsView
  state: BrowserTabState
  pendingEngine?: BrowserConnectInput['expectedEngine']
  /** Display continuity only; this never participates in AI adoption or context binding. */
  localPresentationEngine?: BrowserConnectInput['expectedEngine']
  visible: boolean
  layoutVersion: number
  bounds: { x: number; y: number; width: number; height: number }
  emulationScale: number
  console: BrowserConsoleEntry[]
  network: BrowserNetworkCollector
  networkInterrupted: boolean
  initialization: Promise<void>
  initializationState: 'starting' | 'ready' | 'failed'
  navigationVersion: number
  closed: AbortController
  refs: Map<string, number>
  ready?: Promise<void>
  visibilityWaiters: Map<string, (error?: Error) => void>
  queue: Promise<unknown>
  logId: number
  localFile?: LocalBrowserGrant
  localDirectory?: { grant: LocalDirectoryGrant; history: string[]; index: number }
}

interface AXNode {
  ignored?: boolean
  backendDOMNodeId?: number
  role?: { value?: string }
  name?: { value?: string }
  value?: { value?: string | number }
  properties?: { name: string; value: { value?: unknown } }[]
}

interface RuntimeResult<T> {
  result?: { value?: T; objectId?: string; description?: string }
  exceptionDetails?: { text?: string; exception?: { description?: string } }
}

/** Only layout fields may enter the public snapshot; CDP string-table/input-value data stays private. */
interface DOMLayoutSnapshot {
  strings: string[]
  documents: {
    scrollOffsetX?: number
    scrollOffsetY?: number
    nodes: { backendNodeId?: number[]; parentIndex?: number[]; attributes?: number[][] }
    layout: { nodeIndex: number[]; bounds: number[][]; styles?: number[][] }
  }[]
}

interface PageLayoutMetrics {
  visualViewport: { clientWidth: number; clientHeight: number }
  cssVisualViewport: { clientWidth: number; clientHeight: number }
}

const MAX_LOGS = 300
const MAX_ELEMENTS = 500
const MAX_TEXT = 24000
const MAX_PREVIEW_EDGE = 1600
const MAX_PREVIEW_BYTES = 1024 * 1024
const CAPTURE_ATTEMPT_TIMEOUT_MS = 3000
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

interface BrowserPageFrame {
  pageUrl: string
  viewport: BrowserSnapshot['viewport']
}

interface BrowserReadBudget {
  deadline: number
  assertActive: () => void
  signal?: AbortSignal
}

const PAGE_FRAME_EXPRESSION = `({pageUrl:location.href,viewport:{width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio,scrollX,scrollY}})`

interface ClickPreparation { attempted: boolean; scrolled?: boolean }

// Physical hit-testing differs from AX visibility: aria-hidden alone may hide a
// visually usable control from assistive tech. Composed hidden/inert still apply.
const CLICK_TARGET_CHECK_FUNCTION = `function(element){
  if(!(element instanceof Element)||!element.isConnected) throw new Error('元素已离开页面');
  if(element.matches(':disabled,[aria-disabled="true"]')) throw new Error('元素已禁用');
  const own=getComputedStyle(element);
  if(own.visibility==='hidden'||own.visibility==='collapse') throw new Error('元素不可见');
  for(let node=element;node instanceof Element;node=node.parentElement||node.getRootNode().host){
    if(node.hasAttribute('inert')||node.hasAttribute('hidden'))
      throw new Error('元素位于已隐藏或关闭的区域');
    const style=getComputedStyle(node);
    if(style.display==='none'||style.contentVisibility==='hidden') throw new Error('元素不可见');
  }
  if(!element.getClientRects().length) throw new Error('元素不可见');
}`

// Both target modes capture geometry, URL and a bounded label in the same page evaluation.
// Text extraction excludes form/editable contents so click diagnostics never read input values.
const CLICK_CONTEXT_FUNCTION = `function(element,x,y){
  const viewport={width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio,scrollX,scrollY};
  const result={x,y,pageUrl:location.href,viewport};
  if(!(element instanceof Element)) return result;
  const clean=value=>String(value||'').replace(/\\s+/g,' ').trim().slice(0,500);
  const readableText=root=>{
    if(!(root instanceof Element)) return '';
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    let node,output='',count=0;
    while((node=walker.nextNode())&&count++<256&&output.length<500){
      const parent=node.parentElement;
      if(!parent||parent.closest('input,textarea,select,script,style')||parent.isContentEditable) continue;
      output+=' '+(node.nodeValue||'').slice(0,500-output.length);
    }
    return clean(output);
  };
  const labelledBy=(element.getAttribute('aria-labelledby')||'').trim().split(/\\s+/).slice(0,8)
    .map(id=>readableText(document.getElementById(id))).filter(Boolean).join(' ');
  const labels=element.labels?Array.from(element.labels).slice(0,8).map(readableText).join(' '):'';
  const name=clean(element.getAttribute('aria-label')||labelledBy||labels||element.getAttribute('alt')||
    element.getAttribute('title')||readableText(element)||element.getAttribute('placeholder'));
  const tag=element.tagName.toLowerCase(),inputType=(element.getAttribute('type')||'text').toLowerCase();
  let role=clean(element.getAttribute('role')).split(' ')[0];
  if(!role){
    const inputRoles={checkbox:'checkbox',radio:'radio',button:'button',submit:'button',reset:'button',range:'slider',number:'spinbutton',search:'searchbox'};
    const tagRoles={button:'button',textarea:'textbox',select:element.hasAttribute('multiple')?'listbox':'combobox',img:'img',canvas:'canvas',summary:'button'};
    if(tag==='a'&&element.hasAttribute('href')) role='link';
    else if(tag==='input') role=Object.hasOwn(inputRoles,inputType)?inputRoles[inputType]:'textbox';
    else role=Object.hasOwn(tagRoles,tag)?tagRoles[tag]:(/^h[1-6]$/.test(tag)?'heading':'generic');
  }
  const bounds=element.getBoundingClientRect();
  result.target={name,role,bounds:{x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height}};
  return result;
}`

function boundedPush<T>(entries: T[], value: T): void {
  entries.push(value)
  if (entries.length > MAX_LOGS) entries.splice(0, entries.length - MAX_LOGS)
}

function text(value: unknown, limit = 4000): string { return String(value ?? '').slice(0, limit) }

function duration(value: number | undefined): number {
  // Waiting for a page condition is a user-observable operation.  Omission or
  // zero means wait until the condition, cancellation, tab close, or bridge
  // disconnect; a positive value remains an explicit caller deadline.
  if (value === undefined || value === 0) return Number.POSITIVE_INFINITY
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('等待时间应为非负整数毫秒')
  return value
}

/** Only this service owns guest pages; neither page JS nor the AI receives a raw CDP socket. */
export class BrowserService {
  private readonly tabs = new Map<string, BrowserEntry>()
  private readonly configuredSessions = new Set<Session>()
  private readonly owners = new WeakSet<BrowserWindow>()
  private readonly settings = new BrowserSettingsStore()
  private readonly temporaryPartition = `aether-browser-${randomUUID()}`
  private readonly localPartition = `aether-local-browser-${randomUUID()}`
  private readonly localFiles = new BrowserLocalFiles()
  private readonly inputQueue = new OwnedBrowserInputQueue()
  private readonly surfaceOwnership = new BrowserSurfaceOwnership()
  private readonly presentations = new BrowserPresentationRegistry()
  private readonly external = new ExternalBrowserBackend({
    getSettings: () => this.settings.get(),
    getUserDataDir: () => app.getPath('userData')
  })
  private disposed = false

  constructor(private readonly getWindow: () => BrowserWindow | undefined, private readonly emit: (event: BrowserEvent) => void,
    private readonly workspacePreview?: (context: BrowserContext, url: string) => Promise<string | undefined>) {}

  getSettings(): BrowserSettings { return this.settings.get() }

  updateSettings(patch: Partial<BrowserSettings>): BrowserSettings {
    const previous = this.settings.get()
    const next = this.settings.update(patch)
    if (
      !next.aiEnabled ||
      next.connectionMode === 'builtin' ||
      next.connectionMode !== previous.connectionMode ||
      next.externalChannel !== previous.externalChannel ||
      next.cdpUrl !== previous.cdpUrl
    ) {
      void this.external.disconnect()
    }
    return next
  }

  externalStatus(): Promise<ExternalBrowserStatus> {
    return this.external.getStatus()
  }

  externalTestConnection(
    override?: Partial<Pick<BrowserSettings, 'connectionMode' | 'externalChannel' | 'cdpUrl'>>
  ): Promise<ExternalBrowserStatus> {
    return this.external.testConnection(override)
  }

  externalLaunchLoginWindow(input?: { channel?: BrowserExternalChannel; url?: string }): Promise<ExternalBrowserStatus> {
    return this.external.launchLoginWindow(input)
  }

  async externalDisconnect(): Promise<ExternalBrowserStatus> {
    await this.external.disconnect()
    return this.external.getStatus()
  }

  externalLaunchCommand(input?: { channel?: BrowserExternalChannel; cdpUrl?: string }): ExternalBrowserLaunchCommand {
    return this.external.getLaunchCommand(input)
  }

  list(): BrowserTabState[] { return [...this.tabs.values()].map((entry) => this.state(entry)) }

  async create(input: BrowserCreateInput = {}, pendingEngine?: BrowserConnectInput['expectedEngine'], onCreated?: () => void,
    presentation?: BrowserTabPresentation, authorizedLocalFile?: LocalBrowserGrant, userLocalFile?: BrowserLocalFileInfo,
    localPresentationEngine?: BrowserConnectInput['expectedEngine'], localDirectory?: BrowserEntry['localDirectory']): Promise<BrowserTabState> {
    if (this.disposed) throw new Error('浏览器服务已关闭')
    const owner = this.getWindow()
    if (!owner || owner.isDestroyed()) throw new Error('编辑器窗口尚未就绪')
    const context = !userLocalFile && input.context ? validateContext(input.context) : undefined
    pendingEngine = !userLocalFile && pendingEngine ? structuredClone(pendingEngine) : undefined
    // UI and popup callers capture this before any async file/navigation work;
    // a background AI tab never borrows whichever surface is selected later.
    presentation = presentation ? validatePresentation(presentation) : this.presentations.get(context)
    const settings = this.settings.get()
    const requestedUrl = input.url ?? settings.homeUrl
    if (isLocalFileUrl(requestedUrl) && context) {
      let mode: unknown
      try { mode = JSON.parse(context.engineId)[0] } catch { /* Unknown transports cannot open this machine's files. */ }
      if (mode !== 'embedded') throw new Error('远端引擎不能通过文件地址访问本机文件，请使用客户端可访问的网页地址')
    }
    if (isLocalFileUrl(requestedUrl) && pendingEngine?.mode === 'remote') throw new Error('远端会话不能通过文件地址访问本机文件')
    // Capabilities are supplied only by main-process duplication or explicit user-file authorization.
    const localFile = authorizedLocalFile ?? (!userLocalFile && isLocalFileUrl(requestedUrl) ? await this.localFiles.open(requestedUrl) : undefined)
    const url = localFile?.url ?? (userLocalFile ? this.localFiles.fileUrl(userLocalFile) : normalizeBrowserUrl(requestedUrl))
    // Registration may have finished during file authorization, before the
    // new native entry existed for rememberPresentation to update.
    presentation ??= this.presentations.get(context)
    const partition = localFile || userLocalFile ? this.localPartition : settings.persistSession ? 'persist:aether-browser' : this.temporaryPartition
    const browserSession = session.fromPartition(partition)
    if (localFile) this.localFiles.attach(browserSession, (webContentsId, target) => {
      const owner = [...this.tabs.values()].find(tab => tab.view.webContents.id === webContentsId)
      if (!owner?.localFile) return false
      try { this.localFiles.normalize(target, owner.localFile); return true } catch { return false }
    })
    this.configureSession(browserSession)
    const view = new WebContentsView({ webPreferences: {
      session: browserSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, webSecurity: true, allowRunningInsecureContent: false,
      spellcheck: false, backgroundThrottling: false, safeDialogs: true
    } })
    const entry: BrowserEntry = {
      owner, view, localFile, localDirectory, pendingEngine: !context && pendingEngine ? structuredClone(pendingEngine) : undefined,
      localPresentationEngine: userLocalFile && localPresentationEngine ? structuredClone(localPresentationEngine) : undefined,
      visible: false, layoutVersion: 0, bounds: { x: 0, y: 0, width: 800, height: 600 }, emulationScale: 1, console: [],
      network: new BrowserNetworkCollector(async (method, params) => { await this.ensureInitialized(entry); await this.debugger(entry); return this.command(entry, method, params) }),
      networkInterrupted: false, initialization: Promise.resolve(), initializationState: 'starting', navigationVersion: 0, closed: new AbortController(), refs: new Map(),
      queue: Promise.resolve(), logId: 0, visibilityWaiters: new Map(),
      state: { tabId: randomUUID(), url, title: userLocalFile?.name ?? '浏览器', loading: true, canGoBack: false, canGoForward: false,
        zoomFactor: settings.zoomFactor, viewport: settings.defaultViewport, navigationId: 0, ...(context ? { context } : {}),
        ...(presentation ? { presentation } : {}), ...(userLocalFile ? { localFile: { ...userLocalFile } } : {}) }
    }
    this.tabs.set(entry.state.tabId, entry)
    onCreated?.()
    owner.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, width: 800, height: 600 })
    view.setVisible(false)
    this.observeOwner(owner)
    this.observe(entry)
    // Publish a usable lifecycle barrier before exposing the tab to the renderer.
    // The renderer may submit an address immediately in response to `created`.
    entry.initialization = this.initialize(entry, settings)
    this.emit({ type: 'created', tabId: entry.state.tabId, tab: this.state(entry) })
    try {
      await entry.initialization
      // A user address submitted during initialization takes precedence over homeUrl.
      if (url !== 'about:blank' && (!userLocalFile || localFile) && entry.navigationVersion === 0) await this.navigate(entry, url)
      else this.changed(entry)
    } catch (error) {
      if (!view.webContents.isDestroyed()) {
        entry.state.error = browserError(error)
        entry.state.loading = false
        this.changed(entry)
      }
    }
    this.entry(entry.state.tabId)
    return this.state(entry)
  }

  /** Only the trusted workbench IPC calls this; AI browser_open keeps workspace authorization. */
  async openLocalFile(input: string, presentation?: BrowserTabPresentation, localPresentationEngine?: BrowserConnectInput['expectedEngine'], directoryOnly = false): Promise<BrowserTabState> {
    const authorized = await this.localFiles.openUserFile(input, directoryOnly)
    const directory = authorized.directory ? { grant: authorized.directory, history: [authorized.info.path], index: 0 } : undefined
    try { return await this.create({}, undefined, undefined, presentation, authorized.grant, authorized.info, localPresentationEngine, directory) }
    catch (error) { if (authorized.grant) this.localFiles.revoke(authorized.grant); throw error }
  }

  async openLocalEntry(tabId: string, input: string): Promise<BrowserTabState> {
    const entry = this.entry(tabId), directory = entry.localDirectory
    if (!directory || entry.state.localFile?.kind !== 'directory') throw new Error('此标签没有本地目录授权')
    const version = ++entry.navigationVersion
    const target = await inspectLocalDirectoryEntry(directory.grant, userLocalPath(input))
    this.entry(tabId)
    if (version !== entry.navigationVersion) return this.state(entry)
    if (target.kind === 'directory') {
      this.commitLocalDirectory(entry, target)
      return this.state(entry)
    }
    const authorized = await this.localFiles.openUserFile(target.path)
    try {
      // File authorization must still refer to the selected root after its asynchronous canonicalization.
      const checked = await inspectLocalDirectoryEntry(directory.grant, authorized.info.path)
      if (checked.kind !== 'file' || authorized.info.kind === 'directory') throw new Error('目录条目已变化，请刷新后重试')
      this.entry(tabId)
      if (version !== entry.navigationVersion) {
        if (authorized.grant) this.localFiles.revoke(authorized.grant)
        return this.state(entry)
      }
      return await this.create({}, undefined, undefined, entry.state.presentation, authorized.grant, authorized.info, entry.localPresentationEngine)
    } catch (error) { if (authorized.grant) this.localFiles.revoke(authorized.grant); throw error }
  }

  async readLocalFile(tabId: string): Promise<BrowserLocalFileContent> {
    const entry = this.entry(tabId), info = entry.state.localFile
    if (!info || info.kind === 'html') throw new Error('此标签没有可读取的本地文件授权')
    const navigationId = entry.state.navigationId
    if (info.kind === 'directory' && !entry.localDirectory) throw new Error('此标签没有本地目录授权')
    const result = info.kind === 'directory'
      ? await readLocalDirectory(entry.localDirectory!.grant, info.path)
      : await readLocalFileContent(info)
    if (this.entry(tabId) !== entry || entry.state.navigationId !== navigationId || entry.state.localFile?.path !== info.path) {
      throw new Error('本地文件预览已切换，请重新读取')
    }
    if (result.kind !== 'directory') entry.state.localFile = { ...info, size: result.size }
    return result
  }

  async duplicate(tabId: string): Promise<BrowserTabState> {
    const source = this.entry(tabId)
    if (!this.surfaceOwnership.canPresent(source.state.presentation)) throw new Error('请在该标签所属的会话中复制标签页')
    const original = this.state(source)
    const localFile = source.localFile && original.url.startsWith(`${source.localFile.origin}/`)
      ? this.localFiles.duplicate(original.url, source.localFile) : undefined
    try {
      const copy = await this.create({ url: original.url, context: original.context }, source.pendingEngine,
        undefined, original.presentation, localFile, original.localFile, source.localPresentationEngine,
        source.localDirectory ? structuredClone(source.localDirectory) : undefined)
      await this.action({ tabId: copy.tabId, action: 'viewport', viewport: original.viewport })
      return await this.action({ tabId: copy.tabId, action: 'zoom', zoomFactor: original.zoomFactor })
    } catch (error) {
      if (localFile) this.localFiles.revoke(localFile)
      throw error
    }
  }

  async action(input: BrowserAction): Promise<BrowserTabState> {
    const entry = this.entry(input.tabId)
    const wc = entry.view.webContents
    if (input.action === 'navigate') {
      await this.navigate(entry, input.url)
      this.changed(entry)
      return this.state(entry)
    }
    const changesNavigation = ['back', 'forward', 'reload', 'stop'].includes(input.action)
    const version = changesNavigation ? ++entry.navigationVersion : entry.navigationVersion
    await this.ensureInitialized(entry)
    if (changesNavigation && version !== entry.navigationVersion) return this.state(entry)
    if (entry.localDirectory && ['back', 'forward', 'reload'].includes(input.action)) {
      const directory = entry.localDirectory
      const index = directory.index + (input.action === 'back' ? -1 : input.action === 'forward' ? 1 : 0)
      if (index < 0 || index >= directory.history.length) return this.state(entry)
      const target = await inspectLocalDirectoryEntry(directory.grant, directory.history[index])
      this.entry(input.tabId)
      if (version !== entry.navigationVersion) return this.state(entry)
      if (target.kind !== 'directory') throw new Error('目录已变化，请重新选择目录')
      this.commitLocalDirectory(entry, target, index)
      return this.state(entry)
    }
    switch (input.action) {
      case 'back': if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break
      case 'forward': if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break
      case 'reload':
        entry.state.error = undefined
        if (entry.state.localFile && !entry.localFile) { entry.state.navigationId += 1; break }
        // An explicit browser refresh starts a new document capture even when
        // Chromium has a cached response for the same URL. Bypass that cache so
        // the page, console, and network timeline are all actually reloaded.
        wc.reloadIgnoringCache()
        break
      case 'stop': wc.stop(); break
      case 'zoom': entry.state.zoomFactor = validateZoom(input.zoomFactor); wc.setZoomFactor(input.zoomFactor); break
      case 'viewport': entry.state.viewport = validateViewport(input.viewport); await this.applyViewport(entry); break
      case 'devtools': if (wc.isDevToolsOpened()) wc.closeDevTools(); else wc.openDevTools({ mode: 'detach' }); break
      default: throw new Error('未知浏览器操作')
    }
    this.changed(entry)
    return this.state(entry)
  }

  activateSurface(owner: BrowserSurfaceOwner, verifiedEngine?: BrowserConnectInput['expectedEngine']): void {
    if (!this.surfaceOwnership.activate(owner)) return
    this.hideSurfaces()
    // A ready engine can fill a startup page's missing display identity, even
    // before a conversation exists. This does not grant AI tool access.
    if (owner.engineId && verifiedEngine) for (const entry of this.tabs.values()) {
      const presentation = entry.state.presentation
      if (!entry.state.context && presentation && presentation.mode === owner.mode
        && presentation.sessionId === (owner.sessionId ?? null) && presentation.engineId === undefined
        && pendingBrowserEngineMatches(entry.state.localFile ? entry.localPresentationEngine : entry.pendingEngine, verifiedEngine)) {
        entry.state.presentation = { mode: presentation.mode, sessionId: presentation.sessionId, engineId: owner.engineId }
        this.changed(entry)
      }
    }
  }

  currentSurface(): BrowserSurfaceOwner | undefined { return this.surfaceOwnership.currentOwner() }

  currentPresentation(): BrowserTabPresentation | undefined { return this.surfaceOwnership.currentPresentation() }

  acceptsSurface(owner: BrowserSurfaceOwner): boolean { return this.surfaceOwnership.accepts(owner) }

  rememberPresentation(context: BrowserContext, mode: 'code' | 'work'): void {
    context = validateContext(context)
    const presentation = this.presentations.remember(context, mode)
    for (const entry of this.tabs.values()) if (!entry.state.presentation && contextsMatch(entry.state.context, context)) {
      entry.state.presentation = { ...presentation }
      this.changed(entry)
    }
  }

  resetSurface(): void {
    this.surfaceOwnership.reset()
    this.hideSurfaces()
  }

  private hideSurfaces(): void {
    for (const entry of this.tabs.values()) {
      entry.layoutVersion++
      entry.visible = false
      entry.view.setVisible(false)
    }
  }

  setBounds(input: BrowserBoundsInput): void {
    // Old RAFs and async hide requests cannot show the previous mode's page or
    // hide a page after the user has switched back to a newer generation.
    if (!this.surfaceOwnership.accepts(input.surface)) return
    const entry = this.entry(input.tabId)
    if (!this.surfaceOwnership.canPresent(entry.state.presentation)) return
    const layoutVersion = ++entry.layoutVersion
    const [width, height] = entry.owner.getContentSize()
    const bounds = clampBounds(input.bounds, { width, height })
    if (bounds.width > 0 && bounds.height > 0) entry.bounds = bounds
    entry.visible = !(entry.state.localFile && entry.state.localFile.kind !== 'html') && input.visible === true && bounds.width > 0 && bounds.height > 0
    entry.view.setVisible(entry.visible)
    if (bounds.width > 0 && bounds.height > 0) {
      // A visible flag is not an acknowledgement until native geometry and
      // emulation have settled. Never dispatch input against the previous layout.
      this.applyViewport(entry).then(() => {
        if (entry.layoutVersion === layoutVersion && entry.visible && input.revealRequestId) {
          entry.visibilityWaiters.get(input.revealRequestId)?.()
        }
      }).catch((error: unknown) => {
        this.log(entry, 'error', browserError(error))
        if (entry.layoutVersion === layoutVersion && input.revealRequestId) {
          entry.visibilityWaiters.get(input.revealRequestId)?.(new Error(`浏览器显示区域未准备完成，尚未执行页面操作：${browserError(error)}`))
        }
      })
    }
  }

  close(tabId: string): void {
    const entry = this.tabs.get(tabId)
    if (!entry) return
    this.tabs.delete(tabId)
    if (entry.localFile) this.localFiles.revoke(entry.localFile)
    entry.closed.abort()
    for (const resolve of [...entry.visibilityWaiters.values()]) resolve(new Error('浏览器标签已关闭'))
    if (!entry.owner.isDestroyed()) entry.owner.contentView.removeChildView(entry.view)
    if (!entry.view.webContents.isDestroyed()) {
      if (entry.view.webContents.debugger.isAttached()) entry.view.webContents.debugger.detach()
      // No page beforeunload handler may keep a closed editor tab alive.
      entry.view.webContents.close({ waitForBeforeUnload: false })
    }
    entry.refs.clear()
    entry.network.clear()
    this.emit({ type: 'closed', tabId })
  }

  /** Called only by the explicit renderer share action with the trusted active context. */
  bindContext(tabId: string, context: BrowserContext): BrowserTabState {
    const entry = this.entry(tabId)
    if (entry.state.localFile) throw new Error('用户本地文件预览不能添加到 AI 会话')
    entry.state.context = validateContext(context)
    entry.pendingEngine = undefined
    this.changed(entry)
    return this.state(entry)
  }

  /** Session startup can finish after the user opens a page; existing ownership is never reassigned. */
  adoptUnboundTabs(context: BrowserContext, engine: BrowserConnectInput['expectedEngine']): void {
    if (!this.settings.get().aiEnabled) return
    validateContext(context)
    const presentation = this.presentations.get(context)
    for (const entry of this.tabs.values()) {
      const candidate = entry.state.presentation
      if (!entry.state.localFile && !entry.state.context && candidate && presentation
        && candidate.mode === presentation.mode && candidate.sessionId === presentation.sessionId
        && (candidate.engineId === undefined || candidate.engineId === presentation.engineId)
        && pendingBrowserEngineMatches(entry.pendingEngine, engine)) {
        entry.state.presentation = { ...presentation }
        this.bindContext(entry.state.tabId, context)
      }
    }
  }

  async clearData(): Promise<void> {
    const sessions = new Set(this.configuredSessions)
    sessions.add(session.fromPartition('persist:aether-browser'))
    for (const browserSession of sessions) {
      await browserSession.clearStorageData()
      await browserSession.clearCache()
      await browserSession.clearAuthCache()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    void this.external.dispose()
    this.inputQueue.dispose()
    this.localFiles.dispose()
    this.presentations.clear()
    for (const id of [...this.tabs.keys()]) this.close(id)
  }

  whenInputIdle(): Promise<void> { return this.inputQueue.whenIdle() }

  async read(tabId: string, kind: BrowserReadKind): Promise<BrowserToolResult> {
    try { return { success: true, output: await this.readEntry(this.entry(tabId), kind) } }
    catch (error) { return { success: false, error: browserError(error) } }
  }

  /**
   * One-shot element picker for Site Annotation. Injects a temporary hover highlight overlay
   * via executeJavaScript (zero resident script, never steals DevTools CDP) and tears it down
   * on click, Escape, navigation, tab close or explicit cancelPickElement.
   */
  async pickElement(tabId: string): Promise<BrowserPickedElement | null> {
    const entry = this.entry(tabId)
    if (entry.localFile || entry.localDirectory) {
      throw new Error('本地文件预览不支持网页元素点选，可直接写整页批注')
    }
    const url = entry.view.webContents.getURL() || entry.state.url || ''
    if (!url || /^(?:about:|chrome:|devtools:|edge:|view-source:)/i.test(url)) {
      throw new Error('当前页面不支持元素点选，请打开普通网页或直接写整页批注')
    }
    const wc = entry.view.webContents
    if (wc.isDestroyed()) return null
    await this.cancelPickElement(tabId).catch(() => undefined)

    const pickerScript = `(() => {
      const KEY = '__aetherElementPicker';
      if (window[KEY] && typeof window[KEY].cancel === 'function') {
        try { window[KEY].cancel(); } catch {}
      }
      return new Promise((resolve) => {
        const host = document.createElement('div');
        host.setAttribute('data-aether-picker', '1');
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;pointer-events:none;box-sizing:border-box;border:2px solid #3b82f6;background:rgba(59,130,246,0.14);border-radius:3px;display:none;';
        const badge = document.createElement('div');
        badge.style.cssText = 'position:fixed;pointer-events:none;padding:2px 6px;border-radius:3px;background:#1e3a8a;color:#fff;font:11px/1.35 system-ui,sans-serif;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;display:none;';
        host.appendChild(box);
        host.appendChild(badge);
        (document.documentElement || document.body).appendChild(host);

        const cssEscape = (v) => {
          if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(v);
          return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
        };
        const buildSelector = (el) => {
          const parts = [];
          let cur = el;
          for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
            const tag = cur.tagName.toLowerCase();
            if (cur.id) {
              parts.unshift('#' + cssEscape(cur.id));
              break;
            }
            const testId = cur.getAttribute('data-testid');
            if (testId) {
              parts.unshift(tag + '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]');
              break;
            }
            let seg = tag;
            if (typeof cur.className === 'string' && cur.className.trim()) {
              const cls = cur.className.trim().split(/\\s+/).slice(0, 2).map(cssEscape).join('.');
              if (cls) seg += '.' + cls;
            }
            const parent = cur.parentElement;
            if (parent) {
              const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (sameTag.length > 1) {
                seg += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
              }
            }
            parts.unshift(seg);
            if (tag === 'body' || tag === 'main') break;
            cur = parent;
          }
          return parts.join(' > ');
        };
        const safeText = (el) => {
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable) return '';
          const raw = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          return raw.slice(0, 240);
        };

        let settled = false;
        const cleanup = (value) => {
          if (settled) return;
          settled = true;
          window.removeEventListener('mousemove', onMove, true);
          window.removeEventListener('click', onClick, true);
          window.removeEventListener('keydown', onKeyDown, true);
          try { host.remove(); } catch {}
          if (window[KEY] && window[KEY].cancel === cancel) delete window[KEY];
          resolve(value);
        };
        const cancel = () => cleanup(null);
        window[KEY] = { cancel };

        const onMove = (e) => {
          const target = document.elementFromPoint(e.clientX, e.clientY);
          if (!target || host.contains(target)) {
            box.style.display = 'none';
            badge.style.display = 'none';
            return;
          }
          const r = target.getBoundingClientRect();
          box.style.display = 'block';
          box.style.left = r.left + 'px';
          box.style.top = r.top + 'px';
          box.style.width = Math.max(2, r.width) + 'px';
          box.style.height = Math.max(2, r.height) + 'px';
          badge.style.display = 'block';
          badge.textContent = buildSelector(target);
          badge.style.left = Math.max(4, Math.min(window.innerWidth - 180, r.left)) + 'px';
          badge.style.top = (r.top > 24 ? r.top - 22 : r.bottom + 4) + 'px';
        };
        const onClick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          const target = document.elementFromPoint(e.clientX, e.clientY);
          if (!target || host.contains(target)) { cleanup(null); return; }
          const r = target.getBoundingClientRect();
          const cs = window.getComputedStyle(target);
          cleanup({
            selector: buildSelector(target),
            tag: target.tagName.toLowerCase(),
            id: target.id || undefined,
            className: typeof target.className === 'string' && target.className.trim() ? target.className.trim().slice(0, 160) : undefined,
            text: safeText(target) || undefined,
            pageUrl: location.href,
            pageTitle: document.title || undefined,
            rect: { x: r.left, y: r.top, width: r.width, height: r.height },
            styles: {
              color: cs.color || undefined,
              backgroundColor: cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : undefined,
              fontSize: cs.fontSize || undefined,
              padding: cs.padding && cs.padding !== '0px' ? cs.padding : undefined,
              margin: cs.margin && cs.margin !== '0px' ? cs.margin : undefined
            }
          });
        };
        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cleanup(null);
          }
        };
        window.addEventListener('mousemove', onMove, true);
        window.addEventListener('click', onClick, true);
        window.addEventListener('keydown', onKeyDown, true);
      });
    })()`

    return await new Promise<BrowserPickedElement | null>((resolve, reject) => {
      let done = false
      const finish = (value: BrowserPickedElement | null, error?: unknown): void => {
        if (done) return
        done = true
        wc.removeListener('did-start-navigation', onCancel)
        wc.removeListener('destroyed', onCancel)
        entry.closed.signal.removeEventListener('abort', onCancel)
        if (error !== undefined) reject(error)
        else resolve(value)
      }
      const onCancel = (): void => finish(null)
      wc.once('did-start-navigation', onCancel)
      wc.once('destroyed', onCancel)
      entry.closed.signal.addEventListener('abort', onCancel, { once: true })
      wc.focus()
      wc.executeJavaScript(pickerScript, true)
        .then((result) => finish((result as BrowserPickedElement | null) ?? null))
        .catch((error) => {
          if (wc.isDestroyed() || entry.closed.signal.aborted) finish(null)
          else finish(null, error)
        })
    })
  }

  async cancelPickElement(tabId: string): Promise<void> {
    const entry = this.tabs.get(tabId)
    if (!entry || entry.view.webContents.isDestroyed()) return
    await entry.view.webContents
      .executeJavaScript(`(() => { const p = window.__aetherElementPicker; if (p && typeof p.cancel === 'function') p.cancel(); })()`, true)
      .catch(() => undefined)
  }

  network(tabId: string, query?: BrowserNetworkQuery): BrowserNetworkList {
    const entry = this.entry(tabId)
    return { ...entry.network.list(this.state(entry), query), warnings: this.networkWarnings(entry) }
  }

  async networkRequest(tabId: string, requestId: string, options?: BrowserNetworkDetailOptions): Promise<BrowserNetworkDetail> {
    const entry = this.entry(tabId)
    // Already captured metadata remains useful while DevTools owns CDP. Only the
    // collector's lazy body read needs the debugger, and it reports failure in body.state.
    const result = await entry.network.detail(this.state(entry), requestId, options)
    return { ...result, warnings: [...result.warnings, ...this.networkWarnings(entry)] }
  }

  private networkWarnings(entry: BrowserEntry): string[] {
    if (entry.initializationState === 'starting') return ['浏览器正在初始化，Network.enable 尚未就绪；当前网络列表可能为空']
    if (entry.initializationState === 'failed') return ['浏览器初始化失败，网络捕获未就绪；请关闭此标签后重新打开']
    if (entry.view.webContents.isDevToolsOpened()) return ['开发者工具正在占用调试连接，网络捕获已暂停；已采集记录仍可查看，关闭开发者工具后继续捕获']
    if (!entry.view.webContents.debugger.isAttached()) return ['网络调试连接尚未就绪或已断开，当前列表不是实时完整记录']
    return entry.networkInterrupted ? ['网络捕获曾暂停；暂停期间的请求可能未被采集'] : []
  }

  async execute(request: BrowserToolRequest, context: BrowserContext, signal?: AbortSignal,
    owner?: { execution: Readonly<BrowserExecutionIdentity>; requestId: string }): Promise<BrowserToolResult> {
    let dispatched = false
    const clickPreparation: ClickPreparation = { attempted: false }
    let targetEntry: BrowserEntry | undefined
    const metadata = (success: boolean): NonNullable<BrowserToolResult['metadata']> => ({
      code: success ? dispatched ? 'BROWSER_OPERATION_COMPLETE' : 'BROWSER_OBSERVATION_COMPLETE' : dispatched ? 'BROWSER_OPERATION_UNCONFIRMED' : 'BROWSER_OPERATION_NOT_PERFORMED',
      operationPerformed: success ? dispatched : dispatched ? 'unknown' : false
    })
    try {
      const assertConnection = (): void => {
        if (signal?.aborted) throw new Error('浏览器工具连接已切换，当前操作已取消')
      }
      assertConnection()
      context = Object.freeze(validateContext(context))
      if (owner) owner = { execution: Object.freeze({ ...owner.execution }), requestId: owner.requestId }
      if (owner && (owner.execution.rootSessionId !== context.sessionId || !owner.requestId)) throw new Error('浏览器任务身份与当前页面归属不一致')
      if (!this.settings.get().aiEnabled) throw new Error('内置浏览器的 AI 操作已在设置中关闭')
      if (!request || typeof request !== 'object') throw new Error('浏览器工具请求无效')
      request = structuredClone(request)
      if (this.settings.get().connectionMode !== 'builtin') {
        const builtinTabHit = Boolean(request.tabId && this.tabs.has(request.tabId))
        if (!builtinTabHit) {
          if (request.action === 'open') {
            const isLocal = request.url !== undefined && isLocalFileUrl(request.url)
            const previewUrl = !isLocal && request.url !== undefined ? await this.workspacePreview?.(context, request.url) : undefined
            assertConnection()
            // Local HTML files and workspace previews always remain isolated in the builtin browser.
            if (!isLocal && !previewUrl) {
              return await this.external.execute(request, context, signal)
            }
          } else {
            return await this.external.execute(request, context, signal)
          }
        }
      }
      if (request.action === 'tabs') return { success: true, output: this.list().filter((tab) => contextsMatch(tab.context, context)), metadata: metadata(true) }
      if (request.action === 'open') {
        const url = request.url === undefined ? undefined : await this.workspacePreview?.(context, request.url)
        assertConnection()
        const tab = await this.create({ url: url ?? request.url, context }, undefined, () => { dispatched = true })
        assertConnection()
        return tab.error ? { success: false, output: tab, error: tab.error, metadata: metadata(false) } : { success: true, output: tab, metadata: metadata(true) }
      }
      if (!request.tabId) throw new Error('必须指定 browser_open 或 browser_tabs 返回的 tabId')
      const entry = this.entry(request.tabId)
      if (!contextsMatch(entry.state.context, context)) throw new Error('这个浏览器标签尚未添加到当前会话，请让用户在标签右键菜单中选择“添加到当前会话”，无需重新打开网页')
      targetEntry = entry
      const assertActive = (): void => {
        assertConnection()
        if (!this.settings.get().aiEnabled) throw new Error('内置浏览器的 AI 操作已在设置中关闭')
        if (!contextsMatch(entry.state.context, context)) throw new Error('浏览器标签已交给其他会话，当前操作已取消')
      }
      const run = async (lease?: BrowserInputLease): Promise<unknown> => {
        this.entry(entry.state.tabId)
        assertActive()
        // Closing addresses the owned tab, not an element in its current document.
        if (request.action !== 'close' && request.navigationId !== undefined && request.navigationId !== entry.state.navigationId) throw new Error('页面已经变化，请重新读取快照后操作')
        const operationSignal = lease?.signal ?? signal
        const assertOperation = (): void => {
          assertActive()
          if (operationSignal?.aborted) throw operationSignal.reason ?? new Error('浏览器操作已取消')
        }
        const markDispatch = (): void => { assertOperation(); lease?.markInputDispatched(); dispatched = true }
        return this.executeEntry(entry, request, assertOperation, operationSignal, markDispatch, clickPreparation)
      }
      const task = entry.queue.then(() => {
        // Reads and waits do not seize the window. Inputs on different roots
        // share this window's fair queue through their exact admitted identity.
        if (!['click', 'fill', 'press_key', 'scroll'].includes(request.action)) return run()
        return this.inputQueue.run({ signal, owner: { engineId: context.engineId, rootSessionId: context.sessionId,
          runId: owner?.execution.rootRunId ?? `legacy:${context.sessionId}`, requestId: owner?.requestId ?? randomUUID() } }, run)
      })
      entry.queue = task.catch(() => undefined)
      const output = await task
      assertActive()
      return { success: true, output, metadata: metadata(true) }
    } catch (error) {
      // Ownership may change while awaiting native work. Recheck it before
      // disclosing state, including when a user explicitly shares the tab away.
      const preparation = request?.action === 'click' && !dispatched && clickPreparation.attempted
        ? `；未发送鼠标点击。${clickPreparation.scrolled === true ? '定位时已滚动页面或容器' : clickPreparation.scrolled === false ? '定位时未发生滚动' : '已尝试定位滚动，是否发生滚动无法确认'}` : ''
      return { success: false, error: browserError(error) + preparation, ...(targetEntry && contextsMatch(targetEntry.state.context, context) ? { output: this.state(targetEntry) } : {}), metadata: error instanceof BrowserInputQueueError
        ? { code: error.operationPerformed === false ? 'BROWSER_INPUT_NOT_PERFORMED' : 'BROWSER_INPUT_UNCONFIRMED', operationPerformed: error.operationPerformed }
        : metadata(false) }
    }
  }

  private entry(tabId: string): BrowserEntry {
    const entry = this.tabs.get(tabId)
    if (!entry || entry.view.webContents.isDestroyed()) throw new Error('浏览器标签已关闭，请重新打开')
    return entry
  }

  private state(entry: BrowserEntry): BrowserTabState {
    const window = entry.owner.isDestroyed() ? 'closed' : entry.owner.isMinimized() ? 'minimized'
      : entry.owner.isVisible() ? 'visible' : 'hidden'
    const visible = !entry.view.webContents.isDestroyed() && entry.visible && entry.view.getVisible()
    const interaction = entry.initializationState === 'failed' || window === 'closed' ? 'unavailable'
      : window !== 'visible' ? 'needs_user' : visible ? 'ready' : 'needs_reveal'
    return { ...structuredClone(entry.state), availability: { window, surface: visible ? 'visible' : 'hidden',
      initialization: entry.initializationState, interaction } }
  }

  private async initialize(entry: BrowserEntry, settings: BrowserSettings): Promise<void> {
    // Chromium needs a document before Runtime.enable. Navigations wait for this
    // initial document and Network.enable, so first-load traffic cannot disappear.
    try {
      await this.withLifetime(entry, entry.view.webContents.loadURL('about:blank'), '初始化空白页', 15000)
      await this.debugger(entry)
      entry.view.webContents.setZoomFactor(settings.zoomFactor)
      await this.applyViewport(entry)
      entry.initializationState = 'ready'
    } catch (error) { entry.initializationState = 'failed'; throw error }
  }

  private async ensureInitialized(entry: BrowserEntry): Promise<void> {
    await entry.initialization
    this.entry(entry.state.tabId)
  }

  private changed(entry: BrowserEntry): void {
    if (!this.tabs.has(entry.state.tabId) || entry.view.webContents.isDestroyed()) return
    const wc = entry.view.webContents
    const staticLocal = entry.state.localFile && !entry.localFile
    entry.state.canGoBack = entry.localDirectory ? entry.localDirectory.index > 0 : !staticLocal && wc.navigationHistory.canGoBack()
    entry.state.canGoForward = entry.localDirectory ? entry.localDirectory.index < entry.localDirectory.history.length - 1 : !staticLocal && wc.navigationHistory.canGoForward()
    entry.state.loading = !staticLocal && wc.isLoading()
    this.emit({ type: 'changed', tabId: entry.state.tabId, tab: this.state(entry) })
  }

  private commitLocalDirectory(entry: BrowserEntry, target: LocalDirectoryTarget, historyIndex?: number): void {
    const directory = entry.localDirectory
    if (!directory || target.kind !== 'directory') throw new Error('此标签没有本地目录授权')
    if (historyIndex === undefined) {
      if (directory.history[directory.index] !== target.path) {
        directory.history = [...directory.history.slice(0, directory.index + 1), target.path]
        directory.index = directory.history.length - 1
      }
    } else directory.index = historyIndex
    entry.state.localFile = { path: target.path, name: target.name, kind: 'directory', size: 0 }
    entry.state.url = this.localFiles.fileUrl(entry.state.localFile)
    entry.state.title = target.name
    entry.state.navigationId += 1
    entry.state.error = undefined
    this.changed(entry)
  }

  private log(entry: BrowserEntry, level: string, message: string, source?: string, line?: number): void {
    boundedPush(entry.console, { id: ++entry.logId, timestamp: Date.now(), level, message: text(message), source, line })
  }

  private configureSession(browserSession: Session): void {
    if (this.configuredSessions.has(browserSession)) return
    this.configuredSessions.add(browserSession)
    browserSession.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write')
    browserSession.setPermissionRequestHandler((wc, permission, callback) => {
      const allowed = permission === 'clipboard-sanitized-write'
      callback(allowed)
      if (!allowed) {
        const entry = [...this.tabs.values()].find((tab) => tab.view.webContents === wc)
        if (entry) this.log(entry, 'warning', `网页请求的 ${permission} 权限未授权`)
      }
    })
    browserSession.on('will-download', (_event, item) => {
      // Electron presents a save dialog; the page cannot choose an arbitrary filesystem path.
      item.setSaveDialogOptions({ defaultPath: join(app.getPath('downloads'), item.getFilename()) })
    })
  }

  private observeOwner(owner: BrowserWindow): void {
    if (this.owners.has(owner)) return
    this.owners.add(owner)
    owner.once('closed', () => {
      for (const entry of this.tabs.values()) if (entry.owner === owner) this.close(entry.state.tabId)
    })
    owner.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
      if (!mainFrame) return
      for (const entry of this.tabs.values()) if (entry.owner === owner) {
        entry.visible = false
        entry.view.setVisible(false)
      }
    })
  }

  private observe(entry: BrowserEntry): void {
    const wc = entry.view.webContents
    wc.on('focus', () => this.emit({ type: 'focused', tabId: entry.state.tabId }))
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return
      const key = input.key.toLowerCase()
      if (!['l', 'r', 't', 'w', 'p'].includes(key)) return
      event.preventDefault()
      if (input.isAutoRepeat) return
      if (key === 'r') {
        if (input.shift) {
          const version = ++entry.navigationVersion
          this.ensureInitialized(entry).then(() => { if (version === entry.navigationVersion) wc.reloadIgnoringCache() }).catch((error: unknown) => this.log(entry, 'error', browserError(error)))
        }
        else this.action({ tabId: entry.state.tabId, action: 'reload' }).catch((error: unknown) => this.log(entry, 'error', browserError(error)))
      } else if (key === 't') {
        this.create({ context: entry.state.context }, entry.pendingEngine, undefined, entry.state.presentation).then((tab) => {
          this.focusOwner(entry)
          this.emit({ type: 'focus-address', tabId: tab.tabId })
        }).catch((error: unknown) => this.log(entry, 'error', browserError(error)))
      } else if (key === 'w') {
        this.focusOwner(entry)
        this.close(entry.state.tabId)
      } else if (key === 'l') {
        this.focusOwner(entry)
        this.emit({ type: 'focus-address', tabId: entry.state.tabId })
      } else {
        // A native child view cannot bubble keyboard events to the IDE document.
        // Forward only the two workbench commands, never arbitrary page input.
        this.focusOwner(entry)
        const modifiers: ('control' | 'meta' | 'shift')[] = [input.meta ? 'meta' : 'control', ...(input.shift ? ['shift' as const] : [])]
        entry.owner.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'P', modifiers })
        entry.owner.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'P', modifiers })
      }
    })
    wc.on('will-navigate', (event, url) => {
      if (entry.state.localFile && /^https?:/i.test(url)) {
        event.preventDefault()
        this.create({ url }, undefined, undefined, entry.state.presentation).catch((error: unknown) => this.log(entry, 'error', browserError(error)))
        return
      }
      try { this.normalizeEntryUrl(entry, url); entry.navigationVersion += 1 } catch (error) { event.preventDefault(); entry.state.error = browserError(error); this.changed(entry) }
    })
    wc.on('will-redirect', (event, url) => {
      try { this.normalizeEntryUrl(entry, url) } catch (error) { event.preventDefault(); entry.state.error = browserError(error); this.changed(entry) }
    })
    wc.setWindowOpenHandler(({ url }) => {
      // Keep popup ownership explicit, including the AI session that opened the parent.
      try {
        const target = normalizeBrowserUrl(url)
        this.create({ url: target, context: entry.state.context }, entry.pendingEngine, undefined, entry.state.presentation).catch((error: unknown) => this.log(entry, 'error', browserError(error)))
      } catch (error) { this.log(entry, 'warning', browserError(error)) }
      return { action: 'deny' }
    })
    wc.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
      if (!mainFrame) return
      if (entry.state.localFile && url === 'about:blank') return
      entry.state.url = url
      entry.state.error = undefined
      if (!inPlace) {
        // A top-level document gets a fresh console/network timeline. Same-
        // document hash/history changes keep the current page diagnostics.
        entry.state.navigationId += 1
        entry.refs.clear()
        entry.console.length = 0
        entry.network.beginNavigation(entry.state.navigationId, url)
        entry.state.title = entry.state.localFile?.name ?? '加载中…'
      }
      this.changed(entry)
    })
    wc.on('did-navigate', (_event, url) => {
      if (entry.state.localFile && url === 'about:blank') return
      entry.state.url = url
      this.refreshLocalFileInfo(entry, url)
      this.changed(entry)
    })
    wc.on('did-navigate-in-page', (_event, url, mainFrame) => {
      if (mainFrame && !(entry.state.localFile && url === 'about:blank')) {
        entry.state.url = url
        this.refreshLocalFileInfo(entry, url)
        this.changed(entry)
      }
    })
    wc.on('page-title-updated', (_event, title) => {
      if (entry.state.localFile && (!entry.localFile || wc.getURL() === 'about:blank')) return
      entry.state.title = title || entry.state.localFile?.name || '浏览器'; this.changed(entry)
    })
    wc.on('did-start-loading', () => this.changed(entry))
    wc.on('did-stop-loading', () => {
      if (!wc.isDestroyed()) {
        entry.state.title = entry.state.localFile && (!entry.localFile || wc.getURL() === 'about:blank')
          ? entry.state.localFile.name : wc.getTitle() || entry.state.localFile?.name || (wc.getURL() === 'about:blank' ? '新标签页' : '浏览器')
        this.changed(entry)
      }
    })
    wc.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (!mainFrame || code === -3) return
      entry.state.error = `网页加载失败：${description} (${code})`
      this.changed(entry)
    })
    wc.on('render-process-gone', (_event, details) => {
      entry.state.error = `网页进程已退出 (${details.reason})，请刷新页面`
      entry.state.loading = false
      entry.refs.clear()
      this.changed(entry)
    })
    wc.on('console-message', (details) => this.log(entry, details.level, details.message, details.sourceId, details.lineNumber))
    wc.on('destroyed', () => {
      entry.closed.abort()
      if (entry.localFile) this.localFiles.revoke(entry.localFile)
      entry.network.clear()
      if (!this.tabs.delete(entry.state.tabId)) return
      this.emit({ type: 'closed', tabId: entry.state.tabId })
    })
    wc.debugger.on('detach', () => { entry.ready = undefined; entry.networkInterrupted = true })
    wc.on('devtools-closed', () => {
      if (!this.tabs.has(entry.state.tabId) || wc.isDestroyed()) return
      this.ensureInitialized(entry).then(() => this.debugger(entry)).catch((error: unknown) => this.log(entry, 'warning', `网络捕获恢复失败：${browserError(error)}`))
    })
    wc.debugger.on('message', (_event, method, params: Record<string, unknown>) => this.debuggerEvent(entry, method, params))
  }

  private debuggerEvent(entry: BrowserEntry, method: string, params: Record<string, unknown>): void {
    if (method.startsWith('Network.')) entry.network.event(method, params, entry.state.navigationId)
    else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails as { text?: string; exception?: { description?: string }; url?: string; lineNumber?: number } | undefined
      if (details) this.log(entry, 'error', text(details.exception?.description ?? details.text), details.url, details.lineNumber)
    }
  }

  private async debugger(entry: BrowserEntry): Promise<void> {
    const wc = entry.view.webContents
    if (wc.isDevToolsOpened()) throw new Error('请先关闭此网页的开发者工具，再让 AI 操作浏览器')
    if (entry.ready && wc.debugger.isAttached()) return entry.ready
    entry.ready = undefined
    entry.ready = (async () => {
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      await this.command(entry, 'Runtime.enable')
      await this.command(entry, 'Network.enable', { maxTotalBufferSize: 24 * 1024 * 1024, maxResourceBufferSize: 8 * 1024 * 1024, maxPostDataSize: 2 * 1024 * 1024 })
    })().catch((error: unknown) => { entry.ready = undefined; throw error })
    return entry.ready
  }

  private readTimeout(budget?: BrowserReadBudget, maximum = 12000): number {
    budget?.assertActive()
    const timeout = Math.min(maximum, budget ? budget.deadline - Date.now() : maximum)
    if (timeout <= 0) throw new Error('页面快照等待超时，请稍后重新读取快照')
    return timeout
  }

  private async command<T = Record<string, unknown>>(entry: BrowserEntry, method: string, params?: Record<string, unknown>, budget?: BrowserReadBudget): Promise<T> {
    const timeout = this.readTimeout(budget)
    return this.withLifetime(entry, entry.view.webContents.debugger.sendCommand(method, params) as Promise<T>, method, timeout, budget?.signal)
  }

  private async withLifetime<T>(entry: BrowserEntry, operation: Promise<T>, label: string, timeout: number, signal?: AbortSignal): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    let abort: (() => void) | undefined
    let disconnect: (() => void) | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(new Error('浏览器标签已关闭，操作已取消'))
          if (entry.closed.signal.aborted) { abort(); return }
          entry.closed.signal.addEventListener('abort', abort, { once: true })
          disconnect = () => reject(new Error('浏览器工具连接已切换，当前操作已取消'))
          if (signal?.aborted) { disconnect(); return }
          signal?.addEventListener('abort', disconnect, { once: true })
          timer = setTimeout(() => reject(new Error(`浏览器操作超时：${label}`)), timeout)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
      if (abort) entry.closed.signal.removeEventListener('abort', abort)
      if (disconnect) signal?.removeEventListener('abort', disconnect)
    }
  }

  private async evaluate<T>(entry: BrowserEntry, expression: string, budget?: BrowserReadBudget): Promise<T> {
    await this.debugger(entry)
    const result = await this.command<RuntimeResult<T>>(entry, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, budget)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '网页状态读取失败')
    return result.result?.value as T
  }

  private async navigate(entry: BrowserEntry, url: string): Promise<void> {
    if (entry.state.localFile && !entry.localFile) throw new Error('请在新标签中打开其它文件或网页')
    if (isLocalFileUrl(url) && !entry.localFile) throw new Error('请用 browser_open 为本地 HTML 新建独立文件标签')
    const target = isLocalFileUrl(url) ? await this.localFiles.fromFile(url, entry.localFile!) : this.normalizeEntryUrl(entry, url)
    const version = ++entry.navigationVersion
    await this.ensureInitialized(entry)
    if (version !== entry.navigationVersion) return
    entry.state.error = undefined
    entry.state.url = target
    try { await entry.view.webContents.loadURL(target) }
    catch (error) {
      // A later address intentionally cancels the earlier load; it is not a page error.
      if (version !== entry.navigationVersion) return
      if (!entry.view.webContents.isDestroyed()) { entry.state.error = browserError(error); this.changed(entry) }
      throw error
    }
  }

  private normalizeEntryUrl(entry: BrowserEntry, url: string): string {
    if (entry.state.localFile && !url.startsWith('aether-local:')) throw new Error('请在新标签中打开网页，本地预览仅访问已授权目录')
    return entry.localFile && url.startsWith('aether-local:') ? this.localFiles.normalize(url, entry.localFile) : normalizeBrowserUrl(url)
  }

  private refreshLocalFileInfo(entry: BrowserEntry, url: string): void {
    if (!entry.state.localFile || !entry.localFile) return
    const navigationId = entry.state.navigationId
    this.localFiles.fileInfo(url, entry.localFile).then(info => {
      if (!this.tabs.has(entry.state.tabId) || entry.state.url !== url || entry.state.navigationId !== navigationId) return
      entry.state.localFile = info
      this.changed(entry)
    }).catch((error: unknown) => {
      if (!this.tabs.has(entry.state.tabId) || entry.state.url !== url || entry.state.navigationId !== navigationId) return
      entry.state.error = browserError(error)
      this.changed(entry)
    })
  }

  private async applyViewport(entry: BrowserEntry): Promise<void> {
    const wc = entry.view.webContents
    if (wc.isDestroyed()) return
    const viewport = entry.state.viewport
    if (viewport) {
      const bounds = entry.bounds
      const scale = Math.min(1, bounds.width / viewport.width, bounds.height / viewport.height)
      const width = Math.max(1, Math.round(viewport.width * scale))
      const height = Math.max(1, Math.round(viewport.height * scale))
      entry.view.setBounds({ x: bounds.x + Math.round((bounds.width - width) / 2), y: bounds.y, width, height })
      wc.enableDeviceEmulation({
        screenPosition: viewport.mobile ? 'mobile' : 'desktop', screenSize: { width: viewport.width, height: viewport.height },
        viewPosition: { x: 0, y: 0 }, viewSize: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: viewport.deviceScaleFactor,
        scale
      })
      entry.emulationScale = scale
    } else {
      if (entry.bounds.width > 0 && entry.bounds.height > 0) entry.view.setBounds(entry.bounds)
      wc.disableDeviceEmulation()
      entry.emulationScale = 1
    }
    if (wc.debugger.isAttached()) await this.command(entry, 'Emulation.setTouchEmulationEnabled', { enabled: !!viewport?.mobile, maxTouchPoints: 1 })
  }

  private async readEntry(entry: BrowserEntry, kind: BrowserReadKind): Promise<unknown> {
    switch (kind) {
      case 'console': return { tab: this.state(entry), entries: structuredClone(entry.console) }
      case 'network': return this.network(entry.state.tabId)
      case 'snapshot': return this.snapshot(entry)
      case 'screenshot': return this.screenshot(entry)
      default: throw new Error('未知浏览器读取类型')
    }
  }

  private async snapshot(entry: BrowserEntry, budget?: BrowserReadBudget): Promise<BrowserSnapshot> {
    this.readTimeout(budget)
    await this.ensureInitialized(entry)
    await this.debugger(entry)
    const navigationId = entry.state.navigationId
    const tree = await this.command<{ nodes: AXNode[] }>(entry, 'Accessibility.getFullAXTree', undefined, budget)
    // A single layout capture also covers text nodes; resolving every AX node separately
    // would add hundreds of round trips and collect geometry from different page states.
    const layout = await this.command<DOMLayoutSnapshot>(entry, 'DOMSnapshot.captureSnapshot', { computedStyles: ['display', 'content-visibility'] }, budget)
    const metrics = await this.command<PageLayoutMetrics>(entry, 'Page.getLayoutMetrics', undefined, budget)
    const page = await this.evaluate<BrowserPageFrame & { text: string }>(entry,
      `({...${PAGE_FRAME_EXPRESSION},text:(document.body?.innerText||'').slice(0,${MAX_TEXT + 1})})`, budget)
    if (entry.state.navigationId !== navigationId || entry.state.url !== page.pageUrl) throw new Error('页面正在导航，请重新读取快照')
    // DOMSnapshot exposes physical layout units. Device emulation can override the
    // page's DPR without changing these units, so derive the conversion from CDP's
    // paired physical/CSS visual viewport sizes (layout viewport sizes are rounded).
    const layoutScale = (['clientWidth', 'clientHeight'] as const).map(dimension => {
      const physical = metrics.visualViewport?.[dimension]
      const css = metrics.cssVisualViewport?.[dimension]
      return Number.isFinite(physical) && physical > 0 && Number.isFinite(css) && css > 0 ? physical / css : NaN
    }).find(scale => Number.isFinite(scale) && scale > 0)
    if (layoutScale === undefined) throw new Error('无法读取页面布局比例，请重新读取快照')
    const boundsByNode = new Map<number, NonNullable<BrowserElement['bounds']>>()
    const hiddenNodes = new Set<number>()
    // Preserve normal below-the-fold controls. Only explicit hidden ancestry is
    // removed; a viewport flag below describes geometry without promising a hit.
    for (const captured of layout.documents) {
      const hidden = new Set<number>(), styleHidden = new Set<number>()
      for (let index = 0; index < captured.layout.nodeIndex.length; index += 1) {
        const styles = captured.layout.styles?.[index]
        if (styles && (layout.strings[styles[0]] === 'none' || layout.strings[styles[1]] === 'hidden')) styleHidden.add(captured.layout.nodeIndex[index])
      }
      for (let index = 0; index < (captured.nodes.backendNodeId?.length ?? 0); index += 1) {
        const attributes = captured.nodes.attributes?.[index] ?? []
        let explicitlyHidden = styleHidden.has(index)
        for (let attr = 0; attr < attributes.length; attr += 2) {
          const name = layout.strings[attributes[attr]], value = layout.strings[attributes[attr + 1]]
          explicitlyHidden ||= name === 'hidden' || name === 'inert' || name === 'aria-hidden' && value?.toLowerCase() === 'true'
        }
        // DOMSnapshot's flattened tree visits each parent before its children.
        if (explicitlyHidden || hidden.has(captured.nodes.parentIndex?.[index] ?? -1)) {
          hidden.add(index)
          hiddenNodes.add(captured.nodes.backendNodeId![index])
        }
      }
    }
    // CDP guarantees documents[0] is the root document. Child-frame bounds use a
    // different coordinate space, so never label them as main-page viewport positions.
    const document = layout.documents[0]
    if (document && Number.isFinite(document.scrollOffsetX) && Number.isFinite(document.scrollOffsetY)) {
      const scrollX = document.scrollOffsetX! / layoutScale, scrollY = document.scrollOffsetY! / layoutScale
      // Blink's layout scale passes through float32; large offsets need a relative
      // tolerance so harmless conversion precision does not masquerade as scrolling.
      const scrollChanged = (captured: number, current: number): boolean =>
        Math.abs(captured - current) > Math.max(0.01, Math.abs(captured) * 2e-7, Math.abs(current) * 2e-7)
      if (scrollChanged(scrollX, page.viewport.scrollX) || scrollChanged(scrollY, page.viewport.scrollY)) {
        throw new Error('页面正在滚动，请重新读取快照')
      }
      for (let index = 0; index < document.layout.nodeIndex.length; index += 1) {
        const nodeIndex = document.layout.nodeIndex[index]
        const backendNodeId = document.nodes.backendNodeId?.[nodeIndex]
        const rect = document.layout.bounds[index]
        if (!backendNodeId || !rect || rect.length !== 4 || !rect.every(Number.isFinite) || rect[2] < 0 || rect[3] < 0) continue
        const bounds = {
          x: (rect[0] - document.scrollOffsetX!) / layoutScale,
          y: (rect[1] - document.scrollOffsetY!) / layoutScale,
          width: rect[2] / layoutScale,
          height: rect[3] / layoutScale
        }
        const previous = boundsByNode.get(backendNodeId)
        if (previous) {
          const x = Math.min(previous.x, bounds.x), y = Math.min(previous.y, bounds.y)
          boundsByNode.set(backendNodeId, { x, y,
            width: Math.max(previous.x + previous.width, bounds.x + bounds.width) - x,
            height: Math.max(previous.y + previous.height, bounds.y + bounds.height) - y })
        } else boundsByNode.set(backendNodeId, bounds)
      }
    }
    entry.refs.clear()
    const elements: BrowserElement[] = []
    for (const node of tree.nodes) {
      if (node.ignored || node.backendDOMNodeId && hiddenNodes.has(node.backendDOMNodeId)) continue
      const role = node.role?.value ?? ''
      const name = text(node.name?.value, 1000)
      if (!role || (['generic', 'none', 'InlineTextBox'].includes(role) && !name)) continue
      const element: BrowserElement = { role, name, bounds: node.backendDOMNodeId ? boundsByNode.get(node.backendDOMNodeId) ?? null : null }
      if (element.bounds) {
        const { x, y, width, height } = element.bounds
        element.inViewport = width > 0 && height > 0 && x < page.viewport.width && y < page.viewport.height && x + width > 0 && y + height > 0
      }
      if (node.backendDOMNodeId) {
        element.ref = `${navigationId}:${node.backendDOMNodeId}`
        entry.refs.set(element.ref, node.backendDOMNodeId)
      }
      let protectedValue = node.properties?.some((property) => property.name === 'protected' && property.value.value === true) ?? false
      if (node.value?.value !== undefined && ['textbox', 'textField', 'searchbox'].includes(role)) {
        // AX does not consistently expose the password protection property. Inspect
        // only attributes so ordinary form values remain testable without reading secrets.
        protectedValue ||= await this.isProtectedInput(entry, node.backendDOMNodeId, budget)
      }
      if (node.value?.value !== undefined && !protectedValue) element.value = text(node.value.value, 1000)
      elements.push(element)
      if (elements.length >= MAX_ELEMENTS) break
    }
    const preview = await this.viewportScreenshot(entry, navigationId, page, budget)
    if (entry.state.navigationId !== navigationId || entry.state.url !== page.pageUrl) throw new Error('页面正在导航，请重新读取快照')
    return { tab: this.state(entry), text: page.text.slice(0, MAX_TEXT), viewport: page.viewport, elements,
      ...preview, truncated: page.text.length > MAX_TEXT || elements.length >= MAX_ELEMENTS }
  }

  private async viewportScreenshot(entry: BrowserEntry, navigationId: number, expected: BrowserPageFrame, budget?: BrowserReadBudget): Promise<Pick<BrowserSnapshot, 'screenshot' | 'screenshotUnavailable'>> {
    try {
      const wc = entry.view.webContents
      const zoom = wc.getZoomFactor(), emulationScale = entry.emulationScale
      const viewBounds = entry.view.getBounds()
      const isCurrent = (frame: BrowserPageFrame): boolean => entry.state.navigationId === navigationId
        && frame.pageUrl === expected.pageUrl && wc.getZoomFactor() === zoom && entry.emulationScale === emulationScale
        && (['x', 'y', 'width', 'height'] as const).every(key => entry.view.getBounds()[key] === viewBounds[key])
        && (['width', 'height', 'deviceScaleFactor', 'scrollX', 'scrollY'] as const).every(key => frame.viewport[key] === expected.viewport[key])
      if (!isCurrent(await this.evaluate<BrowserPageFrame>(entry, PAGE_FRAME_EXPRESSION, budget))) return { screenshotUnavailable: '页面视口在截图时发生变化，请重新截图' }
      // Capture the whole guest surface: Electron already applies native density,
      // page zoom and device fit scaling. Multiplying these again would crop the view.
      let png = await this.capturePng(entry, budget)
      if (!isCurrent(await this.evaluate<BrowserPageFrame>(entry, PAGE_FRAME_EXPRESSION, budget))) return { screenshotUnavailable: '页面视口在截图时发生变化，请重新截图' }
      if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return { screenshotUnavailable: '浏览器未返回有效 PNG 截图' }
      let width = png.readUInt32BE(16), height = png.readUInt32BE(20)
      if (!width || !height) return { screenshotUnavailable: '浏览器返回的截图尺寸无效' }
      // NativeImage.getSize() may be in DIP. Rehydrate at scale 1 before resizing,
      // then record IHDR pixel sizes so the renderer never guesses a DPR conversion.
      let preview = nativeImage.createFromBuffer(png, { scaleFactor: 1 })
      for (let attempt = 0; attempt < 5 && (Math.max(width, height) > MAX_PREVIEW_EDGE || png.length > MAX_PREVIEW_BYTES); attempt += 1) {
        const scale = Math.min(MAX_PREVIEW_EDGE / Math.max(width, height), png.length > MAX_PREVIEW_BYTES ? 0.7 : 1)
        preview = preview.resize({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), quality: 'best' })
        png = preview.toPNG()
        if (png.length < 24) return { screenshotUnavailable: '截图预览生成失败，请重新截图' }
        width = png.readUInt32BE(16); height = png.readUInt32BE(20)
      }
      if (!width || !height || Math.max(width, height) > MAX_PREVIEW_EDGE || png.length > MAX_PREVIEW_BYTES) return { screenshotUnavailable: '截图超出预览大小限制，请缩小视口后重新截图' }
      return { screenshot: { dataUrl: `data:image/png;base64,${png.toString('base64')}`, width, height } }
    } catch (error) {
      budget?.assertActive()
      if (entry.closed.signal.aborted || budget?.signal?.aborted || entry.view.webContents.isDestroyed()) throw error
      // Failed pixels do not undo a successful action, but callers need to
      // distinguish a text observation from captured visual evidence.
      return { screenshotUnavailable: `未能获取页面截图：${browserError(error)}` }
    }
  }

  private async isProtectedInput(entry: BrowserEntry, backendNodeId: number | undefined, budget?: BrowserReadBudget): Promise<boolean> {
    if (!backendNodeId) return true
    try {
      const result = await this.command<{ node?: { attributes?: string[] } }>(entry, 'DOM.describeNode', { backendNodeId, depth: 0 }, budget)
      if (!result.node) return true
      const attributes = result.node.attributes ?? []
      for (let index = 0; index < attributes.length; index += 2) {
        if (attributes[index].toLowerCase() === 'type' && attributes[index + 1]?.toLowerCase() === 'password') return true
        if (attributes[index].toLowerCase() === 'autocomplete' && /(?:^|\s)(?:current-password|new-password|one-time-code)(?:\s|$)/i.test(attributes[index + 1] ?? '')) return true
      }
      return false
    } catch { return true }
  }

  private async capturePng(entry: BrowserEntry, budget?: BrowserReadBudget): Promise<Buffer> {
    // Reserve a bounded second attempt. A native timeout must not consume the
    // fallback's entire allowance, while an outer action deadline still wins.
    const captureBudget: BrowserReadBudget = { deadline: Math.min(budget?.deadline ?? Infinity, Date.now() + CAPTURE_ATTEMPT_TIMEOUT_MS * 2),
      assertActive: budget?.assertActive ?? (() => {}), signal: budget?.signal }
    try {
      const nativeTimeout = this.readTimeout(captureBudget, CAPTURE_ATTEMPT_TIMEOUT_MS)
      const image = await this.withLifetime(entry, entry.view.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true }),
        '页面截图', nativeTimeout, captureBudget.signal)
      if (!image.isEmpty()) return image.toPNG()
    } catch (error) {
      budget?.assertActive()
      if (entry.closed.signal.aborted || budget?.signal?.aborted || entry.view.webContents.isDestroyed()) throw error
    }
    // Electron's native capture can lack a display surface in a hidden tab.
    // CDP captures that same page without showing a window or replaying input.
    try {
      const connectionTimeout = this.readTimeout(captureBudget)
      await this.withLifetime(entry, this.debugger(entry), '截图连接', connectionTimeout, captureBudget.signal)
      const fallbackBudget = { ...captureBudget, deadline: Math.min(captureBudget.deadline, Date.now() + CAPTURE_ATTEMPT_TIMEOUT_MS) }
      const { data } = await this.command<{ data: string }>(entry, 'Page.captureScreenshot',
        { format: 'png', fromSurface: true, captureBeyondViewport: false }, fallbackBudget)
      if (typeof data !== 'string' || data.length > 12 * 1024 * 1024) throw new Error('截图内容无效或过大')
      const png = Buffer.from(data, 'base64')
      if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('截图内容不是有效 PNG')
      return png
    } catch (error) {
      budget?.assertActive()
      if (entry.closed.signal.aborted || budget?.signal?.aborted) throw error
      throw new Error(`浏览器截图表面不可用；可继续读取页面快照，恢复窗口后再截图。${browserError(error)}`)
    }
  }

  private async screenshot(entry: BrowserEntry, budget?: BrowserReadBudget): Promise<BrowserScreenshot> {
    await this.ensureInitialized(entry)
    const navigationId = entry.state.navigationId
    const viewport = await this.evaluate<BrowserScreenshot['viewport']>(entry, '({width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio})', budget)
    const png = await this.capturePng(entry, budget)
    if (entry.state.navigationId !== navigationId) throw new Error('页面正在导航，请重新截图')
    if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('页面尚未完成绘制，请稍后重试截图')
    return { tab: this.state(entry), dataUrl: `data:image/png;base64,${png.toString('base64')}`, mimeType: 'image/png', filename: `browser-${entry.state.tabId}.png`, size: png.byteLength,
      width: png.readUInt32BE(16), height: png.readUInt32BE(20), viewport }
  }

  private async executeEntry(entry: BrowserEntry, request: BrowserToolRequest, assertActive: () => void, signal?: AbortSignal, markDispatch = (): void => {}, clickPreparation: ClickPreparation = { attempted: false }): Promise<unknown> {
    if (!['navigate', 'close', 'network', 'network_detail', 'console'].includes(request.action)) {
      await this.ensureInitialized(entry)
      assertActive()
    }
    switch (request.action) {
      case 'snapshot': return this.snapshot(entry, { deadline: Infinity, assertActive, signal })
      case 'screenshot': return this.screenshot(entry, { deadline: Infinity, assertActive, signal })
      case 'console': return this.readEntry(entry, request.action)
      case 'network': return this.network(entry.state.tabId, request.query)
      case 'network_detail': return this.networkRequest(entry.state.tabId, request.requestId ?? '', { bodyTarget: request.bodyTarget, bodyOffset: request.bodyOffset, bodyLimit: request.bodyLimit })
      case 'close': markDispatch(); this.close(entry.state.tabId); return { tabId: entry.state.tabId, closed: true }
      case 'navigate': if (!request.url) throw new Error('请提供网页地址'); markDispatch(); await this.navigate(entry, request.url); return this.snapshot(entry, { deadline: Infinity, assertActive, signal })
      case 'viewport': {
        const viewport = validateViewport(request.viewport ?? null)
        markDispatch()
        entry.state.viewport = viewport
        await this.applyViewport(entry); this.changed(entry); return this.snapshot(entry, { deadline: Infinity, assertActive, signal })
      }
      case 'click': {
        const interaction = await this.click(entry, request, assertActive, signal, markDispatch, clickPreparation)
        return { ...await this.postActionSnapshot(entry, assertActive, signal), interaction }
      }
      case 'fill': await this.fill(entry, request, assertActive, signal, markDispatch); return this.postActionSnapshot(entry, assertActive, signal)
      case 'press_key': await this.pressKey(entry, request.key, assertActive, signal, markDispatch); return this.postActionSnapshot(entry, assertActive, signal)
      case 'scroll': await this.scroll(entry, request, assertActive, signal, markDispatch); return this.snapshot(entry, { deadline: Infinity, assertActive, signal })
      case 'wait': return this.waitFor(entry, request, assertActive, signal)
      default: throw new Error('未知浏览器工具操作')
    }
  }

  private async postActionSnapshot(entry: BrowserEntry, assertActive: () => void, signal?: AbortSignal): Promise<BrowserSnapshot | BrowserUnavailableSnapshot> {
    const budget: BrowserReadBudget = { deadline: Date.now() + 8000, assertActive, signal }
    let reason = '页面仍在导航，请稍后重新读取快照'
    // Only the observation is retried. Replaying the input here could submit a form
    // or purchase twice after its successful click had already navigated the page.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assertActive()
      const navigationId = entry.state.navigationId
      try {
        await this.waitForDocument(entry, budget)
        return await this.snapshot(entry, budget)
      } catch (error) {
        assertActive()
        reason = browserError(error)
        if (entry.closed.signal.aborted || Date.now() >= budget.deadline || entry.view.webContents.isDestroyed()) break
        const navigating = navigationId !== entry.state.navigationId || entry.view.webContents.isLoadingMainFrame()
          || /页面正在导航|Cannot find (?:default execution )?context|Execution context was destroyed|Inspected target navigated/i.test(reason)
        if (!navigating) break
      }
    }
    return { tab: this.state(entry), text: '', elements: [], truncated: false,
      snapshotUnavailable: `请读取新快照，不要重复已完成的操作。${reason}` }
  }

  private async waitForDocument(entry: BrowserEntry, budget: BrowserReadBudget): Promise<void> {
    const timeout = this.readTimeout(budget)
    const wc = entry.view.webContents
    if (wc.isDestroyed()) throw new Error('浏览器标签已关闭，页面快照不可用')
    if (!wc.isLoadingMainFrame()) return
    let ready: (() => void) | undefined
    try {
      const operation = new Promise<void>(resolve => {
        ready = resolve
        wc.once('dom-ready', ready)
        wc.once('did-stop-loading', ready)
        // Covers a load that ended just before listeners were installed.
        if (!wc.isLoadingMainFrame()) resolve()
      })
      await this.withLifetime(entry, operation, '等待导航后的页面', timeout, budget.signal)
    } finally {
      if (ready) { wc.removeListener('dom-ready', ready); wc.removeListener('did-stop-loading', ready) }
    }
  }

  private assertInputWindow(entry: BrowserEntry, assertActive: () => void): void {
    assertActive()
    this.entry(entry.state.tabId)
    if (entry.owner.isDestroyed()) throw new Error('编辑器窗口已关闭，尚未执行页面操作')
    if (entry.owner.isMinimized()) throw new Error('编辑器窗口已最小化，尚未执行页面操作；请恢复窗口后重试')
    if (!entry.owner.isVisible()) throw new Error('编辑器窗口当前不可见，尚未执行页面操作；请显示窗口后重试')
  }

  private assertInputVisible(entry: BrowserEntry, assertActive: () => void): void {
    this.assertInputWindow(entry, assertActive)
    if (!entry.visible || !entry.view.getVisible()) throw new Error('目标浏览器标签当前不可见，尚未执行页面操作；请重新显示目标页面后重试')
  }

  private async focus(entry: BrowserEntry, assertActive: () => void, signal?: AbortSignal): Promise<void> {
    this.assertInputWindow(entry, assertActive)
    const requestId = randomUUID()
    // Even a currently visible native view can belong to the previous React frame.
    // Require a fresh acknowledgement of this exact tab/request before dispatching.
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const aborted = (): void => finished(new Error('浏览器工具连接已切换，当前操作已取消'))
      const closed = (): void => finished(new Error('浏览器标签已关闭，尚未执行页面操作'))
      const finished = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        entry.visibilityWaiters.delete(requestId)
        signal?.removeEventListener('abort', aborted)
        entry.closed.signal.removeEventListener('abort', closed)
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => finished(new Error('目标浏览器标签未能显示，尚未执行页面操作；请关闭遮挡窗口或恢复编辑器后重试')), 5000)
      entry.visibilityWaiters.set(requestId, finished)
      signal?.addEventListener('abort', aborted, { once: true })
      entry.closed.signal.addEventListener('abort', closed, { once: true })
      if (signal?.aborted) { aborted(); return }
      if (entry.closed.signal.aborted) { closed(); return }
      try {
        this.assertInputWindow(entry, assertActive)
        this.emit({ type: 'reveal', tabId: entry.state.tabId, tab: this.state(entry), requestId })
      } catch (error) { finished(error instanceof Error ? error : new Error(String(error))) }
    })
    this.assertInputVisible(entry, assertActive)
    await this.debugger(entry)
    this.assertInputVisible(entry, assertActive)
    entry.view.webContents.focus()
  }

  private focusOwner(entry: BrowserEntry): void {
    if (entry.owner.isDestroyed()) return
    entry.owner.focus()
    entry.owner.webContents.focus()
  }

  private assertNavigation(entry: BrowserEntry, expected: number): void {
    if (entry.state.navigationId !== expected) throw new Error('页面已经变化，请重新读取快照后操作')
  }

  private async elementObject(entry: BrowserEntry, request: BrowserToolRequest): Promise<string> {
    await this.debugger(entry)
    if (request.ref) {
      const id = entry.refs.get(request.ref)
      if (!id || !request.ref.startsWith(`${entry.state.navigationId}:`)) throw new Error('元素引用已过期，请重新读取页面快照')
      const result = await this.command<{ object?: { objectId?: string } }>(entry, 'DOM.resolveNode', { backendNodeId: id })
      if (!result.object?.objectId) throw new Error('元素已离开页面，请重新读取快照')
      return result.object.objectId
    }
    if (typeof request.selector !== 'string' || !request.selector || request.selector.length > 2000) throw new Error('请提供快照中的 ref 或 CSS selector')
    const result = await this.command<RuntimeResult<unknown>>(entry, 'Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(request.selector)})`, returnByValue: false })
    if (result.exceptionDetails) throw new Error('CSS 选择器无效')
    if (!result.result?.objectId) throw new Error('未找到匹配元素')
    return result.result.objectId
  }

  private async withElement<T>(entry: BrowserEntry, request: BrowserToolRequest, functionDeclaration: string, assertActive?: () => void): Promise<T> {
    const objectId = await this.elementObject(entry, request)
    try {
      assertActive?.()
      const result = await this.command<RuntimeResult<T>>(entry, 'Runtime.callFunctionOn', { objectId, functionDeclaration, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? '元素操作失败')
      return result.result?.value as T
    } finally { this.command(entry, 'Runtime.releaseObject', { objectId }).catch(() => undefined) }
  }

  private async click(entry: BrowserEntry, request: BrowserToolRequest, assertActive: () => void, signal?: AbortSignal, markDispatch = (): void => {}, preparation: ClickPreparation = { attempted: false }): Promise<BrowserClickInteraction> {
    const navigationId = entry.state.navigationId
    await this.focus(entry, assertActive, signal)
    this.assertInputVisible(entry, assertActive)
    let capture: RuntimeResult<unknown>
    if (request.ref || request.selector) {
      const objectId = await this.elementObject(entry, request)
      try {
        this.assertInputVisible(entry, assertActive)
        const preflight = await this.command<RuntimeResult<unknown>>(entry, 'Runtime.callFunctionOn', { objectId, returnByValue: true,
          functionDeclaration: `function(){(${CLICK_TARGET_CHECK_FUNCTION})(this)}` })
        if (preflight.exceptionDetails) throw new Error(preflight.exceptionDetails.exception?.description ?? preflight.exceptionDetails.text ?? '元素不可见')
        this.assertInputVisible(entry, assertActive)
        // A scroll is observable preparation, not a dispatched click. Keep it
        // separate even when cancellation wins before CDP returns its result.
        preparation.attempted = true
        capture = await this.command<RuntimeResult<unknown>>(entry, 'Runtime.callFunctionOn', { objectId, returnByValue: false, functionDeclaration: `function(){
          const ancestors=[];
          for(let node=this;node instanceof Element;node=node.parentElement||node.getRootNode().host)
            ancestors.push({node,x:node.scrollLeft,y:node.scrollTop});
          const beforeX=scrollX,beforeY=scrollY;
          let context,error;
          try{
            (${CLICK_TARGET_CHECK_FUNCTION})(this);
            this.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
            (${CLICK_TARGET_CHECK_FUNCTION})(this);
            const visible=Array.from(this.getClientRects()).map(r=>({left:Math.max(0,r.left),right:Math.min(innerWidth,r.right),
              top:Math.max(0,r.top),bottom:Math.min(innerHeight,r.bottom)})).find(r=>r.right>r.left&&r.bottom>r.top);
            if(!visible) throw new Error('元素在视口外，定位滚动后仍不可见；区域可能已关闭，请重新读取快照');
            const x=(visible.left+visible.right)/2,y=(visible.top+visible.bottom)/2;
            const top=document.elementFromPoint(x,y);
            if(top!==this&&!this.contains(top)) throw new Error('元素被其他内容遮挡');
            context=(${CLICK_CONTEXT_FUNCTION})(this,x,y);
          }catch(cause){error=String(cause?.message||cause);}
          const scrolled=scrollX!==beforeX||scrollY!==beforeY||ancestors.some(item=>item.node.scrollLeft!==item.x||item.node.scrollTop!==item.y);
          return {element:this,context,error,scrolled};
        }` })
        if (capture.result?.objectId) {
          try {
            const state = await this.command<RuntimeResult<{ scrolled: boolean; error?: string }>>(entry, 'Runtime.callFunctionOn', {
              objectId: capture.result.objectId, returnByValue: true, functionDeclaration: 'function(){return {scrolled:this.scrolled,error:this.error}}'
            })
            if (state.exceptionDetails || typeof state.result?.value?.scrolled !== 'boolean') throw new Error('无法确认定位滚动结果')
            preparation.scrolled = state.result.value.scrolled
            if (state.result.value.error) throw new Error(state.result.value.error)
          } catch (error) {
            this.command(entry, 'Runtime.releaseObject', { objectId: capture.result.objectId }).catch(() => undefined)
            throw error
          }
        }
      } finally { this.command(entry, 'Runtime.releaseObject', { objectId }).catch(() => undefined) }
    } else {
      if (!Number.isFinite(request.x) || !Number.isFinite(request.y) || request.x! < 0 || request.y! < 0) throw new Error('点击坐标无效')
      capture = await this.command<RuntimeResult<unknown>>(entry, 'Runtime.evaluate', { returnByValue: false, expression: `(()=>{
        const x=${request.x!},y=${request.y!};
        if(x>=innerWidth||y>=innerHeight) throw new Error('点击坐标超出页面视口');
        const element=document.elementFromPoint(x,y);
        return {element,context:(${CLICK_CONTEXT_FUNCTION})(element,x,y)};
      })()` })
    }
    if (capture.exceptionDetails) throw new Error(capture.exceptionDetails.exception?.description ?? capture.exceptionDetails.text ?? '无法读取点击目标')
    const objectId = capture.result?.objectId
    if (!objectId) throw new Error('无法读取点击目标')
    try {
      const result = await this.command<RuntimeResult<Omit<BrowserClickInteraction, 'type' | 'navigationId'>>>(entry, 'Runtime.callFunctionOn', {
        objectId, returnByValue: true, functionDeclaration: 'function(){return this.context}'
      })
      if (result.exceptionDetails || !result.result?.value) throw new Error('无法读取点击目标')
      const captured = result.result.value
      this.assertNavigation(entry, navigationId)
      this.assertInputVisible(entry, assertActive)
      const interaction: BrowserClickInteraction = { ...captured, type: 'click', navigationId,
        ...(captured.target ? { target: { ...captured.target, ...(request.ref ? { ref: request.ref } : {}), ...(request.selector ? { selector: request.selector } : {}) } } : {}) }
      Object.assign(interaction, await this.viewportScreenshot(entry, navigationId, captured, { deadline: Infinity, assertActive, signal }))
      // Keep the original node alive while capturing. Re-resolving a selector could
      // silently click a replacement; scrolling it again would invalidate the image.
      const validation = await this.command<RuntimeResult<boolean>>(entry, 'Runtime.callFunctionOn', { objectId, returnByValue: true, functionDeclaration: `function(){
        const {element,context}=this,frame=${PAGE_FRAME_EXPRESSION};
        if(frame.pageUrl!==context.pageUrl||Object.keys(context.viewport).some(key=>frame.viewport[key]!==context.viewport[key]))
          throw new Error('页面视口已变化，请重新读取快照后点击');
        const top=document.elementFromPoint(context.x,context.y);
        if(!element){if(top) throw new Error('点击目标已变化，请重新读取快照后点击');return true;}
        (${CLICK_TARGET_CHECK_FUNCTION})(element);
        if(!element.isConnected||top!==element&&!element.contains(top)) throw new Error('点击目标已变化，请重新读取快照后点击');
        const bounds=element.getBoundingClientRect();
        if(context.target?.bounds&&Object.keys(context.target.bounds).some(key=>bounds[key]!==context.target.bounds[key]))
          throw new Error('点击目标位置已变化，请重新读取快照后点击');
        return true;
      }` })
      if (validation.exceptionDetails) throw new Error(validation.exceptionDetails.exception?.description ?? validation.exceptionDetails.text ?? '点击目标已变化')
      if (validation.result?.value !== true) throw new Error('无法校验点击目标')
      this.assertNavigation(entry, navigationId)
      this.assertInputVisible(entry, assertActive)
      // Electron's device-emulation fit scale is outside CDP's CSS coordinate conversion.
      // Apply it only to dispatch; saved evidence stays in the page's CSS coordinate space.
      const x = interaction.x * entry.emulationScale, y = interaction.y * entry.emulationScale
      markDispatch()
      await this.command(entry, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await this.command(entry, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
      return interaction
    } finally { this.command(entry, 'Runtime.releaseObject', { objectId }).catch(() => undefined) }
  }

  private async fill(entry: BrowserEntry, request: BrowserToolRequest, assertActive: () => void, signal?: AbortSignal, markDispatch = (): void => {}): Promise<void> {
    const navigationId = entry.state.navigationId
    if (typeof request.text !== 'string' || request.text.length > 100000) throw new Error('输入内容无效或过长')
    await this.focus(entry, assertActive, signal)
    this.assertInputVisible(entry, assertActive)
    markDispatch()
    await this.withElement(entry, request, `function(){
      if (!(this instanceof HTMLElement) || !this.isConnected) throw new Error('元素已离开页面');
      if (this.matches(':disabled,[readonly],[aria-disabled="true"]')) throw new Error('输入框不可编辑');
      if(this instanceof HTMLInputElement&&['file','hidden','checkbox','radio','button','submit'].includes(this.type)) throw new Error('此元素不支持文本输入');
      if(!(this instanceof HTMLInputElement)&&!(this instanceof HTMLTextAreaElement)&&!this.isContentEditable) throw new Error('目标不是输入框');
      this.scrollIntoView({block:'center',behavior:'instant'}); this.focus();
      if(this.isContentEditable){const r=document.createRange();r.selectNodeContents(this);const s=getSelection();s.removeAllRanges();s.addRange(r)}
      else if(typeof this.select==='function') this.select();
      return true;
    }`, () => this.assertInputVisible(entry, assertActive))
    this.assertNavigation(entry, navigationId)
    this.assertInputVisible(entry, assertActive)
    await this.command(entry, 'Input.insertText', { text: request.text })
  }

  private async pressKey(entry: BrowserEntry, key: string | undefined, assertActive: () => void, signal?: AbortSignal, markDispatch = (): void => {}): Promise<void> {
    const navigationId = entry.state.navigationId
    if (!key || key.length > 80) throw new Error('按键无效')
    await this.focus(entry, assertActive, signal)
    this.assertInputVisible(entry, assertActive)
    const parts = key.split('+')
    const raw = parts.pop()!
    let modifiers = 0
    for (const modifier of parts) {
      const flag = ({ Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Command: 4, Shift: 8 } as Record<string, number>)[modifier]
      if (!flag) throw new Error(`不支持的修饰键：${modifier}`)
      modifiers |= flag
    }
    const definitions: Record<string, [string, string, number]> = {
      Enter: ['Enter', 'Enter', 13], Tab: ['Tab', 'Tab', 9], Escape: ['Escape', 'Escape', 27],
      Backspace: ['Backspace', 'Backspace', 8], Delete: ['Delete', 'Delete', 46],
      ArrowLeft: ['ArrowLeft', 'ArrowLeft', 37], ArrowUp: ['ArrowUp', 'ArrowUp', 38], ArrowRight: ['ArrowRight', 'ArrowRight', 39], ArrowDown: ['ArrowDown', 'ArrowDown', 40],
      Home: ['Home', 'Home', 36], End: ['End', 'End', 35], PageUp: ['PageUp', 'PageUp', 33], PageDown: ['PageDown', 'PageDown', 34], Space: [' ', 'Space', 32]
    }
    const definition = definitions[raw] ?? (raw.length === 1 ? [raw, /^[a-z]$/i.test(raw) ? `Key${raw.toUpperCase()}` : '', raw.toUpperCase().charCodeAt(0)] as [string, string, number] : undefined)
    if (!definition) throw new Error(`不支持的按键：${raw}`)
    const [keyValue, code, windowsVirtualKeyCode] = definition
    const input = { key: keyValue, code, windowsVirtualKeyCode, modifiers }
    this.assertNavigation(entry, navigationId)
    this.assertInputVisible(entry, assertActive)
    markDispatch()
    await this.command(entry, 'Input.dispatchKeyEvent', { type: 'keyDown', ...input, ...(raw === 'Enter' ? { text: '\r' } : !modifiers && keyValue.length === 1 ? { text: keyValue } : {}) })
    await this.command(entry, 'Input.dispatchKeyEvent', { type: 'keyUp', ...input })
  }

  private async scroll(entry: BrowserEntry, request: BrowserToolRequest, assertActive: () => void, signal?: AbortSignal, markDispatch = (): void => {}): Promise<void> {
    const navigationId = entry.state.navigationId
    const navigationVersion = entry.navigationVersion
    // Scrolling addresses this owned document directly and never uses OS input.
    // Requiring a visible surface would make background Work sessions compete
    // with the user's selected document, even though their pages are isolated.
    const assertTarget = (): void => {
      assertActive()
      this.entry(entry.state.tabId)
      this.assertNavigation(entry, navigationId)
      if (entry.navigationVersion !== navigationVersion) throw new Error('页面已经变化，请重新读取快照后操作')
    }
    const beforeDispatch = (): void => { assertTarget(); markDispatch() }
    assertTarget()
    const deltaX = request.deltaX ?? 0
    const deltaY = request.deltaY ?? 600
    if (![deltaX, deltaY].every((value) => Number.isFinite(value) && Math.abs(value) <= 10000)) throw new Error('滚动距离无效')
    if (request.ref || request.selector) {
      await this.withElement(entry, request, `function(){this.scrollBy({left:${deltaX},top:${deltaY},behavior:'instant'});return true}`, beforeDispatch)
    } else {
      await this.evaluate(entry, `window.scrollBy({left:${deltaX},top:${deltaY},behavior:'instant'})`,
        { deadline: Date.now() + 12000, assertActive: beforeDispatch, signal })
    }
    assertTarget()
  }

  private async waitFor(entry: BrowserEntry, request: BrowserToolRequest, assertActive: () => void, signal?: AbortSignal): Promise<BrowserSnapshot> {
    if (!request.selector && !request.text) throw new Error('等待需要 selector 或 text 条件')
    if (request.selector && request.selector.length > 2000 || request.text && request.text.length > 4000) throw new Error('等待条件过长')
    const timeout = duration(request.timeoutMs)
    const deadline = Date.now() + timeout
    const budget: BrowserReadBudget = { deadline, assertActive, signal }
    while (Date.now() < deadline || timeout === Number.POSITIVE_INFINITY) {
      this.entry(entry.state.tabId)
      assertActive()
      const matched = await this.evaluate<boolean>(entry, `(()=>{${request.selector ? `const element=document.querySelector(${JSON.stringify(request.selector)});if(!element||!element.getClientRects().length)return false;` : ''}${request.text ? `if(!(document.body?.innerText||'').includes(${JSON.stringify(request.text)}))return false;` : ''}return true})()`, budget)
      if (matched) return this.snapshot(entry, budget)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, 100)
        const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new Error('浏览器工具连接已切换，当前操作已取消')) }
        if (signal?.aborted) { abort(); return }
        signal?.addEventListener('abort', abort, { once: true })
        timer.unref?.()
      })
    }
    throw new Error(`等待页面条件超时 (${timeout}ms)`)
  }
}
