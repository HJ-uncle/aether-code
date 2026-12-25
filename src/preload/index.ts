import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import type { EngineRpcNotification } from '../shared/engine-rpc'
import type { CodexCatalogLookup } from '../shared/model-catalog-import'
import type {
  SessionBundleInspection,
  SessionExportBundleInput,
  SessionExportBundleResult,
  SessionExportEstimate,
  SessionExportEstimateInput,
  SessionImportBundleInput,
  SessionImportInspectInput,
  SessionImportPickResult,
  SessionImportResult,
  SessionImportRollbackInput,
  SessionImportRollbackResult
} from '../shared/session-portability'
import { isTrustedPreloadDocument, parseWorkbenchPreloadArgs } from '../shared/workbench-url'

const preloadArgs = parseWorkbenchPreloadArgs(process.argv)
import { IPC, type DesktopNotificationClickPayload, type DesktopNotificationInput } from '../shared/ipc'

/**
 * Exclusive MessagePort bridge to the resident Electron `utilityProcess`.
 * Kept strictly inside preload closure scope (never exposed onto `window`),
 * keeping `window.aether.engine.*` API signatures 100% unchanged and zero
 * Node built-ins required under `sandbox: true`.
 */
let utilityStreamPort: MessagePort | null = null
const streamEventListeners = new Set<(event: StreamEvent) => void>()
const subagentPatchListeners = new Set<(patch: SubagentPatchPayload) => void>()
const pendingUtilityStreamAcks = new Map<string, string>()

function streamAckKey(streamId: string, ackId: string): string {
  return `${streamId}\0${ackId}`
}

function clearPendingStreamAcksForStream(streamId: string): void {
  const prefix = `${streamId}\0`
  for (const key of pendingUtilityStreamAcks.keys()) {
    if (key.startsWith(prefix)) pendingUtilityStreamAcks.delete(key)
  }
}

function dispatchStreamEvent(event: StreamEvent): void {
  if (event.type === 'done' || event.type === 'error') {
    clearPendingStreamAcksForStream(event.streamId)
  }
  for (const listener of streamEventListeners) {
    listener(event)
  }
}

ipcRenderer.on(IPC.event.streamEvent, (_e, event: StreamEvent) => {
  dispatchStreamEvent(event)
})

ipcRenderer.on(IPC.event.utilityPort, (event) => {
  const nextPort = event.ports?.[0]
  if (!nextPort) return
  if (utilityStreamPort) {
    utilityStreamPort.onmessage = null
    try {
      utilityStreamPort.close()
    } catch {
      // Ignore close failure on replaced port.
    }
  }
  pendingUtilityStreamAcks.clear()
  utilityStreamPort = nextPort
  const deliverUtilityEvent = (routeId: string | undefined, streamEvent: StreamEvent): void => {
    if (
      streamEvent.type === 'payload' &&
      typeof streamEvent.ackId === 'string' &&
      streamEvent.ackId &&
      typeof routeId === 'string' &&
      routeId
    ) {
      pendingUtilityStreamAcks.set(
        streamAckKey(streamEvent.streamId, streamEvent.ackId),
        routeId
      )
    }
    dispatchStreamEvent(streamEvent)
  }
  nextPort.onmessage = (msgEvent: MessageEvent) => {
    const data = msgEvent?.data as
      | {
          type?: string
          streamId?: string
          routeId?: string
          event?: StreamEvent
          events?: StreamEvent[]
          patch?: SubagentPatchPayload
        }
      | undefined
    if (!data) return
    if (data.type === 'stream-event' && data.event) {
      deliverUtilityEvent(data.routeId, data.event)
      return
    }
    if (data.type === 'stream-batch' && Array.isArray(data.events)) {
      for (const streamEvent of data.events) {
        if (streamEvent) deliverUtilityEvent(data.routeId, streamEvent)
      }
      return
    }
    if (data.type === 'subagent-patch' && data.patch) {
      for (const listener of subagentPatchListeners) {
        listener(data.patch)
      }
    }
  }
  nextPort.start()
})
import { UPDATE_IPC, type UpdateSnapshot, type UpdatesApi } from '../shared/updates'
import { OFFICE_RENDER_IPC, type OfficePageRenderInput, type OfficePageRenderResult } from '../shared/office-render'
import type { ConversationLink } from '../shared/conversation-link'
import { SESSION_QUEUE_IPC, type SessionNextTurnApi, type SessionQueueInvokeResult } from '../shared/session-next-turn-api'
import type { GraphicsSnapshot } from '../shared/graphics'
import { PLUGIN_UI_IPC, type PluginUiApi } from '../shared/plugin-ui'
import { INLINE_PREVIEW_IPC, type InlinePreviewApi } from '../shared/inline-preview'
import { PLUGIN_HOST_IPC, type PluginHostApi } from '../shared/plugin-host'
import { BROWSER_IPC, type BrowserApi, type BrowserConnectionState } from '../shared/browser-api'
import type { BrowserEvent } from '../shared/browser'
import type { AccountApi, AccountBootstrapInput, AccountState } from '../shared/account'
import { NATIVE_APPLICATION_MENU_IPC, type NativeMenuInvoke, type NativeMenuSnapshot } from '../shared/native-application-menu'
import type { EngineImportProgress, EngineRuntimeCatalog, EngineRuntimeInfo } from '../shared/engine-import'
import type { EngineDiagnostics, EngineDiagnosticsInput } from '../shared/engine-diagnostics'
import type { ApplicationDiagnostics } from '../shared/application-diagnostics'
import type {
  AppSettings,
  SubagentPatchPayload,
  SubagentWatchInput,
  SubagentWatchResult,
  HelpKind,
  OpenWithApp,
  OpenWithAppId,
  OpenWithOptions,
  CopyIntoWorkspaceInput,
  CopyIntoWorkspaceResult,
  EngineLogEntry,
  EngineLogBatch,
  EngineRequestInput,
  EngineConnectionInput,
  MeshEngineConnectInput,
  EngineUploadInput,
  EngineFileSaveInput,
  EngineFileSaveResult,
  EngineMediaAuthorizeInput,
  EngineMediaAuthorizeResult,
  EngineMediaSaveInput,
  CanvasBoardReadResult,
  NextStepCacheItem,
  NextStepCacheReadResult,
  NextStepCacheTarget,
  FfmpegClearResult,
  FfmpegInstallProgress,
  FfmpegInstallResult,
  FfmpegPickDirectoryResult,
  LocalToolchainsSnapshot,
  EngineWorkspaceAttachmentInput,
  EngineWorkspaceImageThumbnailInput,
  EngineResultImageInput,
  ImageThumbnailResult,
  ResultImageThumbnailResult,
  WorkspaceImageThumbnailResult,
  ClientCacheStats,
  ClientCacheClearResult,
  RemoteAttachmentInput,
  RemoteAttachmentResult,
  EngineRequestResult,
  EngineSnapshot,
  FsEntry,
  FsFileContent,
  LocalFileSelection,
  FsStat,
  FilesExclude,
  LspExitInfo,
  LspMessage,
  LspStartInput,
  LspStartResult,
  ReplaceOutcome,
  ReplacePreviewOutcome,
  SearchOptions,
  SearchOutcome,
  StreamEvent,
  StreamStartInput,
  StreamStartResult,
  TerminalCreateInput,
  TerminalDataEvent,
  TerminalExitInfo,
  RemoteTokenStatus,
  RemoteAuthCredential,
  RemoteAuthStatus
} from '../shared/ipc'
import type {
  GitBlameResult,
  GitBranchCompareResult,
  GitOutputListResult,
  GitLeaseResult,
  GitBranchInfoResult,
  GitBranchListResult,
  GitCloneOptions,
  GitCloneProgressPayload,
  GitCloneResult,
  GitCommitInfoResult,
  GitConflictAuthorsResult,
  GitWorktreeAddOptions,
  GitWorktreeAddResult,
  GitWorktreeListResult,
  GitWorktreeRemoveOptions,
  GitDiffResult,
  GitDivergenceResult,
  GitFileHistoryResult,
  GitHeadFileResult,
  GitIgnoreCheckResult,
  GitLogQuery,
  GitLogResult,
  GitRemoteBranchListResult,
  GitRemoteListResult,
  GitResult,
  GitStashListResult,
  GitStatusResult,
  GitSuggestMessageResult,
  GitTagListResult,
  GitUserListResult,
  GitUserResult
} from '../shared/git-types'

/**
 * 暴露给渲染进程的窄接口。
 *
 * 刻意不暴露通用的 ipcRenderer.send/invoke：渲染层只能调用下面这些具名方法，
 * 通道被写死在 preload 里，页面代码无法自行拼通道名。
 */
async function invokeAccount<T>(action: string, ...args: unknown[]): Promise<T> {
  const result: { ok: true; value: T } | { ok: false; message: string } = await ipcRenderer.invoke(IPC.invoke.accountAction, action, ...args)
  if (!result.ok) throw new Error(result.message)
  return result.value
}

async function invokeBrowser<T>(method: string, ...args: unknown[]): Promise<T> {
  const result: { ok: true; value: T } | { ok: false; message: string } = await ipcRenderer.invoke(BROWSER_IPC.invoke, method, ...args)
  if (!result.ok) throw new Error(result.message)
  return result.value
}

const workQueue: SessionNextTurnApi = {
  invoke: async input => {
    // contextBridge strips custom Error fields; the renderer owns typed error construction.
    return await ipcRenderer.invoke(SESSION_QUEUE_IPC.invoke, input) as SessionQueueInvokeResult
  },
  onChanged: listener => {
    const handler = (_event: unknown, payload: Parameters<Parameters<SessionNextTurnApi['onChanged']>[0]>[0]): void => listener(payload)
    ipcRenderer.on(SESSION_QUEUE_IPC.changed, handler)
    return () => ipcRenderer.removeListener(SESSION_QUEUE_IPC.changed, handler)
  }
}
const browserApi: BrowserApi = {
  getHostZoomFactor: () => webFrame.getZoomFactor(),
  list: () => invokeBrowser('list'),
  create: input => invokeBrowser('create', input),
  openInSystemBrowser: url => invokeBrowser('openInSystemBrowser', url),
  duplicate: tabId => invokeBrowser('duplicate', tabId),
  action: input => invokeBrowser('action', input),
  activateSurface: owner => invokeBrowser('activateSurface', owner),
  setBounds: input => invokeBrowser('setBounds', input),
  close: tabId => invokeBrowser('close', tabId),
  share: (tabId, expectedContext) => invokeBrowser('share', tabId, expectedContext),
  getSettings: () => invokeBrowser('getSettings'),
  updateSettings: patch => invokeBrowser('updateSettings', patch),
  clearData: () => invokeBrowser('clearData'),
  externalStatus: () => invokeBrowser('externalStatus'),
  externalTestConnection: override => invokeBrowser('externalTestConnection', override),
  externalLaunchLoginWindow: input => invokeBrowser('externalLaunchLoginWindow', input),
  externalDisconnect: () => invokeBrowser('externalDisconnect'),
  externalLaunchCommand: input => invokeBrowser('externalLaunchCommand', input),
  read: (tabId, kind) => invokeBrowser('read', tabId, kind),
  pickElement: tabId => invokeBrowser('pickElement', tabId),
  cancelPickElement: tabId => invokeBrowser('cancelPickElement', tabId),
  network: (tabId, query) => invokeBrowser('network', tabId, query),
  networkRequest: (tabId, requestId, options) => invokeBrowser('networkRequest', tabId, requestId, options),
    openFile: (filePath, workspaceRoot, options) => invokeBrowser('openFile', filePath, workspaceRoot, options),
  openLocalFile: path => invokeBrowser('openLocalFile', path),
  openLocalDirectory: path => invokeBrowser('openLocalDirectory', path),
  openLocalEntry: (tabId, path) => invokeBrowser('openLocalEntry', tabId, path),
  readLocalFile: tabId => invokeBrowser('readLocalFile', tabId),
  connect: input => invokeBrowser('connect', input),
  disconnect: () => invokeBrowser('disconnect'),
  getConnection: () => invokeBrowser('getConnection'),
  onEvent: listener => {
    const handler = (_event: unknown, value: BrowserEvent): void => listener(value)
    ipcRenderer.on(BROWSER_IPC.event, handler)
    return () => ipcRenderer.removeListener(BROWSER_IPC.event, handler)
  },
  onConnection: listener => {
    const handler = (_event: unknown, value: BrowserConnectionState): void => listener(value)
    ipcRenderer.on(BROWSER_IPC.connection, handler)
    return () => ipcRenderer.removeListener(BROWSER_IPC.connection, handler)
  }
}

const updates: UpdatesApi = {
  getSnapshot: () => ipcRenderer.invoke(UPDATE_IPC.snapshot),
  check: () => ipcRenderer.invoke(UPDATE_IPC.check),
  download: () => ipcRenderer.invoke(UPDATE_IPC.download),
  cancelDownload: () => ipcRenderer.invoke(UPDATE_IPC.cancelDownload),
  install: input => ipcRenderer.invoke(UPDATE_IPC.install, input),
  configure: patch => ipcRenderer.invoke(UPDATE_IPC.configure, patch),
  onChanged: listener => {
    const handler = (_event: unknown, snapshot: UpdateSnapshot): void => listener(snapshot)
    ipcRenderer.on(UPDATE_IPC.changed, handler)
    return () => { ipcRenderer.removeListener(UPDATE_IPC.changed, handler) }
  }
}

const api = {
  updates,
  canvasBoard: {
    read: (key: string, legacy: string | null): Promise<CanvasBoardReadResult> => ipcRenderer.invoke(IPC.invoke.canvasBoardRead, key, legacy),
    write: (key: string, payload: Record<string, unknown>): Promise<void> => ipcRenderer.invoke(IPC.invoke.canvasBoardWrite, key, JSON.stringify(payload)),
    remove: (key: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.canvasBoardRemove, key)
  },
  nextStepCache: {
    read: (target: NextStepCacheTarget): Promise<NextStepCacheReadResult> => ipcRenderer.invoke(IPC.invoke.nextStepCacheRead, target),
    write: (target: NextStepCacheTarget, items: readonly NextStepCacheItem[]): Promise<void> => ipcRenderer.invoke(IPC.invoke.nextStepCacheWrite, target, items),
    invalidate: (target: NextStepCacheTarget): Promise<void> => ipcRenderer.invoke(IPC.invoke.nextStepCacheInvalidate, target),
    deleteSession: (engineScope: string, sessionId: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.nextStepCacheDeleteSession, engineScope, sessionId)
  },
  application: {
    quit: (): Promise<void> => ipcRenderer.invoke(IPC.invoke.appQuit),
    getDiagnostics: (): Promise<ApplicationDiagnostics> => ipcRenderer.invoke(IPC.invoke.appGetDiagnostics),
    openDiagnostics: (): Promise<boolean> => ipcRenderer.invoke(IPC.invoke.appOpenDiagnostics),
    openHelp: (kind: HelpKind = 'docs'): Promise<boolean> => ipcRenderer.invoke(IPC.invoke.appOpenHelp, kind)
  },
  nativeMenu: {
    sync: (snapshot: NativeMenuSnapshot): Promise<void> => ipcRenderer.invoke(NATIVE_APPLICATION_MENU_IPC.sync, snapshot),
    onInvoke: (listener: (request: NativeMenuInvoke) => void): (() => void) => {
      const handler = (_event: unknown, request: NativeMenuInvoke): void => listener(request)
      ipcRenderer.on(NATIVE_APPLICATION_MENU_IPC.invoke, handler)
      return () => ipcRenderer.removeListener(NATIVE_APPLICATION_MENU_IPC.invoke, handler)
    }
  },
  pluginHost: {
    dialog: (identity, input) => ipcRenderer.invoke(PLUGIN_HOST_IPC.dialog, identity, input),
    notify: (identity, input) => ipcRenderer.invoke(PLUGIN_HOST_IPC.notify, identity, input),
    clipboard: (identity, input) => ipcRenderer.invoke(PLUGIN_HOST_IPC.clipboard, identity, input)
  } satisfies PluginHostApi,
  pluginUi: {
    create: html => ipcRenderer.invoke(PLUGIN_UI_IPC.create, html),
    release: url => ipcRenderer.invoke(PLUGIN_UI_IPC.release, url),
    download: (url, input) => ipcRenderer.invoke(PLUGIN_UI_IPC.download, url, input)
  } satisfies PluginUiApi,
  inlinePreview: {
    create: html => ipcRenderer.invoke(INLINE_PREVIEW_IPC.create, html),
    release: url => ipcRenderer.invoke(INLINE_PREVIEW_IPC.release, url)
  } satisfies InlinePreviewApi,
  office: { renderPage: (input: OfficePageRenderInput): Promise<OfficePageRenderResult> => ipcRenderer.invoke(OFFICE_RENDER_IPC, input) },
  system: {
    getOpenWithApps: (): Promise<OpenWithApp[]> => ipcRenderer.invoke(IPC.invoke.systemGetOpenWithApps),
    openWith: (path: string, app: OpenWithAppId, options?: OpenWithOptions): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.systemOpenWith, path, app, options)
  },
  conversationLinks: {
    takePending: (): Promise<ConversationLink[]> => ipcRenderer.invoke(IPC.invoke.conversationLinksTake),
    onAvailable: (listener: () => void): (() => void) => {
      const handler = (): void => listener()
      ipcRenderer.on(IPC.event.conversationLinkAvailable, handler)
      return () => ipcRenderer.removeListener(IPC.event.conversationLinkAvailable, handler)
    }
  },
  workQueue,
  browser: browserApi,
  account: {
    getState: () => invokeAccount('getState'),
    family: scope => invokeAccount('family', scope),
    createChild: (scope, name) => invokeAccount('createChild', scope, name),
    setChildStatus: (scope, id, enabled) => invokeAccount('setChildStatus', scope, id, enabled),
    enterChild: (scope, id) => invokeAccount('enterChild', scope, id),
    getServiceCredentialContext: url => invokeAccount('getServiceCredentialContext', url),
    applyServiceCredential: (url, revision, credential) => invokeAccount('applyServiceCredential', url, revision, credential),
    setHttpTrust: (url, trusted) => invokeAccount('setHttpTrust', url, trusted),
    bootstrap: (input?: AccountBootstrapInput) => invokeAccount('bootstrap', input),
    activatePrimary: activation => invokeAccount('activatePrimary', activation),
    register: activation => invokeAccount('register', activation),
    login: (key: string) => invokeAccount('login', key),
    childPasswordLogin: (...args) => invokeAccount('childPasswordLogin', ...args),
    copyChildResetCode: (...args) => invokeAccount('copyChildResetCode', ...args),
    childPasswordRecover: (...args) => invokeAccount('childPasswordRecover', ...args),
    getChildLoginInfo: (...args) => invokeAccount('getChildLoginInfo', ...args),
    setManagedChildLogin: (...args) => invokeAccount('setManagedChildLogin', ...args),
    changeOwnChildPassword: (...args) => invokeAccount('changeOwnChildPassword', ...args),
    reauthenticate: (key: string) => invokeAccount('reauthenticate', key),
    updateProfile: (input) => invokeAccount('updateProfile', input),
    logout: (all?: boolean) => invokeAccount('logout', all),
    sessions: () => invokeAccount('sessions'),
    revokeSession: (id: string) => invokeAccount('revokeSession', id),
    exportRecovery: () => invokeAccount('exportRecovery'),
    regenerateRecovery: () => invokeAccount('regenerateRecovery'),
    copyRecovery: () => invokeAccount('copyRecovery'),
    importRecovery: () => invokeAccount('importRecovery'),
    externalLogin: (...[id, mode, credential, activation]: Parameters<AccountApi['externalLogin']>) => activation === undefined ? invokeAccount('externalLogin', id, mode, credential) : invokeAccount('externalLogin', id, mode, credential, activation),
    cancelExternalLogin: () => invokeAccount('cancelExternalLogin'),
    unlink: (id: string) => invokeAccount('unlink', id),
    onChanged: (listener: (state: AccountState) => void) => {
      const handler = (_event: unknown, state: AccountState): void => listener(state)
      ipcRenderer.on(IPC.event.accountChanged, handler)
      return () => ipcRenderer.removeListener(IPC.event.accountChanged, handler)
    }
  } satisfies AccountApi,
  engine: {
    getSnapshot: (): Promise<EngineSnapshot> => ipcRenderer.invoke(IPC.invoke.engineGetSnapshot),
    getLogHistory: (): Promise<readonly EngineLogEntry[]> =>
      ipcRenderer.invoke(IPC.invoke.engineGetLogHistory),
    openAdmin: (): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke(IPC.invoke.engineOpenAdmin),
    diagnostics: (input?: EngineDiagnosticsInput): Promise<EngineDiagnostics> => ipcRenderer.invoke(IPC.invoke.engineDiagnostics, input),
    applyConnection: async (input: EngineConnectionInput): Promise<EngineSnapshot> => {
      const result = await ipcRenderer.invoke(IPC.invoke.engineApplyConnection, input) as
        | { ok: true; snapshot: EngineSnapshot } | { ok: false; message: string }
      if (!result.ok) throw new Error(result.message)
      return result.snapshot
    },
    connectMeshPeer: async (input: MeshEngineConnectInput): Promise<EngineSnapshot> => {
      const result = await ipcRenderer.invoke(IPC.invoke.engineConnectMeshPeer, input) as
        | { ok: true; snapshot: EngineSnapshot } | { ok: false; message: string }
      if (!result.ok) throw new Error(result.message)
      return result.snapshot
    },
    start: (): Promise<EngineSnapshot> => ipcRenderer.invoke(IPC.invoke.engineStart),
    stop: (): Promise<EngineSnapshot> => ipcRenderer.invoke(IPC.invoke.engineStop),
    restart: (): Promise<EngineSnapshot> => ipcRenderer.invoke(IPC.invoke.engineRestart),
    getLocalRuntimes: (): Promise<EngineRuntimeCatalog> => ipcRenderer.invoke(IPC.invoke.engineGetLocalRuntimes),
    importLocalRuntime: (): Promise<EngineRuntimeInfo | null> => ipcRenderer.invoke(IPC.invoke.engineImportLocalRuntime),
    activateLocalRuntime: (id: string | null): Promise<EngineSnapshot> => ipcRenderer.invoke(IPC.invoke.engineActivateLocalRuntime, id),
    deleteLocalRuntime: (id: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.engineDeleteLocalRuntime, id),
    onImportProgress: (listener: (progress: EngineImportProgress) => void): (() => void) => {
      const handler = (_event: unknown, progress: EngineImportProgress): void => listener(progress)
      ipcRenderer.on(IPC.event.engineImportProgress, handler)
      return () => ipcRenderer.removeListener(IPC.event.engineImportProgress, handler)
    },

    request: <T = unknown>(input: EngineRequestInput): Promise<EngineRequestResult<T>> =>
      ipcRenderer.invoke(IPC.invoke.engineRequest, input),
    upload: <T = unknown>(input: EngineUploadInput): Promise<EngineRequestResult<T>> =>
      ipcRenderer.invoke(IPC.invoke.engineUpload, input),
    uploadAttachment: (input: RemoteAttachmentInput): Promise<RemoteAttachmentResult> =>
      ipcRenderer.invoke(IPC.invoke.engineUploadAttachment, input),
    readWorkspaceAttachment: (input: EngineWorkspaceAttachmentInput): Promise<Uint8Array> =>
      ipcRenderer.invoke(IPC.invoke.engineReadWorkspaceAttachment, input),
    readWorkspaceImageThumbnail: async (input: EngineWorkspaceImageThumbnailInput): Promise<ImageThumbnailResult> => {
      const result: WorkspaceImageThumbnailResult = await ipcRenderer.invoke(IPC.invoke.engineReadWorkspaceImageThumbnail, input)
      if ('aborted' in result) throw new DOMException('工作区缩略图读取已取消', 'AbortError')
      return result
    },
    cancelWorkspaceImageThumbnail: (requestId: string): Promise<{ cancelled: boolean }> =>
      ipcRenderer.invoke(IPC.invoke.engineCancelWorkspaceImageThumbnail, requestId),
    readResultImage: (input: EngineResultImageInput): Promise<Uint8Array<ArrayBuffer>> =>
      ipcRenderer.invoke(IPC.invoke.engineReadResultImage, input),
    readResultImageThumbnail: async (input: EngineResultImageInput): Promise<ImageThumbnailResult> => {
      const result: ResultImageThumbnailResult = await ipcRenderer.invoke(IPC.invoke.engineReadResultImageThumbnail, input)
      // The main process reports expected "asset revoked" states as data so it
      // does not log a handler stack; restore the rejection the renderer expects.
      if ('unavailable' in result) throw new Error(result.message)
      if ('aborted' in result) throw new DOMException('成果缩略图读取已取消', 'AbortError')
      return result
    },
    cancelResultImageThumbnail: (requestId: string): Promise<{ cancelled: boolean }> =>
      ipcRenderer.invoke(IPC.invoke.engineCancelResultImageThumbnail, requestId),
    saveWorkspaceFile: (input: EngineFileSaveInput): Promise<EngineFileSaveResult> =>
      ipcRenderer.invoke(IPC.invoke.engineSaveWorkspaceFile, input),
    authorizeMediaAsset: (input: EngineMediaAuthorizeInput): Promise<EngineMediaAuthorizeResult> =>
      ipcRenderer.invoke(IPC.invoke.engineAuthorizeMediaAsset, input),
    saveMediaAsset: (input: EngineMediaSaveInput): Promise<EngineFileSaveResult> =>
      ipcRenderer.invoke(IPC.invoke.engineSaveMediaAsset, input),
    installFfmpeg: (): Promise<FfmpegInstallResult> =>
      ipcRenderer.invoke(IPC.invoke.mediaInstallFfmpeg),
    cancelFfmpegInstall: (): Promise<{ cancelled: boolean }> =>
      ipcRenderer.invoke(IPC.invoke.mediaCancelFfmpegInstall),
    pickFfmpegDirectory: (): Promise<FfmpegPickDirectoryResult> =>
      ipcRenderer.invoke(IPC.invoke.mediaPickFfmpegDirectory),
    clearFfmpeg: (): Promise<FfmpegClearResult> =>
      ipcRenderer.invoke(IPC.invoke.mediaClearFfmpeg),
    inspectLocalToolchains: (): Promise<LocalToolchainsSnapshot> =>
      ipcRenderer.invoke(IPC.invoke.localToolchainsInspect),
    onFfmpegInstallProgress: (listener: (progress: FfmpegInstallProgress) => void): (() => void) => {
      const handler = (_e: unknown, progress: FfmpegInstallProgress): void => listener(progress)
      ipcRenderer.on(IPC.event.mediaFfmpegInstallProgress, handler)
      return () => ipcRenderer.removeListener(IPC.event.mediaFfmpegInstallProgress, handler)
    },
    cancelAttachmentUpload: (requestId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.engineCancelAttachmentUpload, requestId),

    stream: {
      start: (input: StreamStartInput): Promise<StreamStartResult> =>
        ipcRenderer.invoke(IPC.invoke.engineStreamStart, input),
      abort: (streamId: string): Promise<{ ok: boolean }> => {
        clearPendingStreamAcksForStream(streamId)
        return ipcRenderer.invoke(IPC.invoke.engineStreamAbort, streamId)
      },
      ack: (streamId: string, ackId: string): Promise<{ ok: boolean }> => {
        const key = streamAckKey(streamId, ackId)
        const routeId = pendingUtilityStreamAcks.get(key)
        if (utilityStreamPort && routeId) {
          pendingUtilityStreamAcks.delete(key)
          try {
            utilityStreamPort.postMessage({ type: 'stream-ack', streamId, routeId, ackId })
            return Promise.resolve({ ok: true })
          } catch {
            // Fall back to main-process IPC ack if port closed mid-flight.
          }
        }
        return ipcRenderer.invoke(IPC.invoke.engineStreamAck, streamId, ackId)
      }
    },

    /** 订阅状态变更，返回取消订阅函数 */
    onSnapshot: (listener: (snapshot: EngineSnapshot) => void): (() => void) => {
      const handler = (_e: unknown, snapshot: EngineSnapshot): void => listener(snapshot)
      ipcRenderer.on(IPC.event.engineSnapshot, handler)
      return () => ipcRenderer.removeListener(IPC.event.engineSnapshot, handler)
    },

    onLog: (listener: (entry: EngineLogEntry) => void): (() => void) => {
      const handler = (_e: unknown, entry: EngineLogEntry): void => listener(entry)
      const batchHandler = (_e: unknown, entries: EngineLogBatch): void => {
        for (const entry of entries) listener(entry)
      }
      ipcRenderer.on(IPC.event.engineLog, handler)
      ipcRenderer.on(IPC.event.engineLogs, batchHandler)
      return () => {
        ipcRenderer.removeListener(IPC.event.engineLog, handler)
        ipcRenderer.removeListener(IPC.event.engineLogs, batchHandler)
      }
    },

    onStreamEvent: (listener: (event: StreamEvent) => void): (() => void) => {
      streamEventListeners.add(listener)
      return () => {
        streamEventListeners.delete(listener)
      }
    },

    onNotification: (listener: (notification: EngineRpcNotification) => void): (() => void) => {
      const handler = (_e: unknown, notification: EngineRpcNotification): void => listener(notification)
      ipcRenderer.on(IPC.event.engineNotification, handler)
      return () => ipcRenderer.removeListener(IPC.event.engineNotification, handler)
    },

    subagent: {
      watch: (input: SubagentWatchInput): Promise<SubagentWatchResult> =>
        ipcRenderer.invoke(IPC.invoke.subagentWatchStart, input),
      unwatch: (sessionId?: string): Promise<{ ok: boolean }> =>
        ipcRenderer.invoke(IPC.invoke.subagentWatchStop, sessionId),
      onPatch: (listener: (patch: SubagentPatchPayload) => void): (() => void) => {
        subagentPatchListeners.add(listener)
        return () => {
          subagentPatchListeners.delete(listener)
        }
      },
      isUtilityConnected: (): boolean => utilityStreamPort !== null
    }
  },

  graphics: {
    getSnapshot: (): Promise<GraphicsSnapshot> => ipcRenderer.invoke(IPC.invoke.graphicsGetSnapshot),
    resetRecovery: (): Promise<GraphicsSnapshot> => ipcRenderer.invoke(IPC.invoke.graphicsResetRecovery),
    onChanged: (listener: (snapshot: GraphicsSnapshot) => void): (() => void) => {
      const handler = (_event: unknown, snapshot: GraphicsSnapshot): void => listener(snapshot)
      ipcRenderer.on(IPC.event.graphicsChanged, handler)
      return () => ipcRenderer.removeListener(IPC.event.graphicsChanged, handler)
    }
  },

  cache: {
    getStats: (): Promise<ClientCacheStats> => ipcRenderer.invoke(IPC.invoke.cacheGetStats),
    clear: (): Promise<ClientCacheClearResult> => ipcRenderer.invoke(IPC.invoke.cacheClear)
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke(IPC.invoke.settingsGet),
    update: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC.invoke.settingsUpdate, patch),
    saveEngine: (patch: Partial<AppSettings>, token?: string, auth?: RemoteAuthCredential | null): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC.invoke.settingsSaveEngine, patch, token, auth),
    remoteAuthStatus: (url: string): Promise<RemoteAuthStatus> =>
      ipcRenderer.invoke(IPC.invoke.settingsRemoteAuthStatus, url),
    remoteTokenStatus: (url?: string): Promise<RemoteTokenStatus> =>
      ipcRenderer.invoke(IPC.invoke.settingsRemoteTokenStatus, url),
    setRemoteToken: (token: string): Promise<RemoteTokenStatus> =>
      ipcRenderer.invoke(IPC.invoke.settingsSetRemoteToken, token),
    clearRemoteToken: (): Promise<RemoteTokenStatus> =>
      ipcRenderer.invoke(IPC.invoke.settingsClearRemoteToken)
  },

  modelImport: {
    // A synthesized browser File has no disk path. It cannot authorize a sibling read.
    readCodexCatalog: (config: File, reference: string): Promise<CodexCatalogLookup> =>
      ipcRenderer.invoke(IPC.invoke.modelImportReadCatalog, webUtils.getPathForFile(config), reference)
  },

  sessionPortability: {
    estimate: (input: SessionExportEstimateInput): Promise<SessionExportEstimate> =>
      ipcRenderer.invoke(IPC.invoke.sessionExportEstimate, input),
    exportBundle: (input: SessionExportBundleInput): Promise<SessionExportBundleResult> =>
      ipcRenderer.invoke(IPC.invoke.sessionExportBundle, input),
    pickImportBundle: (): Promise<SessionImportPickResult> =>
      ipcRenderer.invoke(IPC.invoke.sessionPickImportBundle),
    authorizeDroppedBundle: (file: File): Promise<SessionImportPickResult> =>
      ipcRenderer.invoke(IPC.invoke.sessionAuthorizeDroppedBundle, webUtils.getPathForFile(file)),
    inspectBundle: (input: SessionImportInspectInput): Promise<SessionBundleInspection> =>
      ipcRenderer.invoke(IPC.invoke.sessionInspectBundle, input),
    importBundle: (input: SessionImportBundleInput): Promise<SessionImportResult> =>
      ipcRenderer.invoke(IPC.invoke.sessionImportBundle, input),
    rollbackImport: (input: SessionImportRollbackInput): Promise<SessionImportRollbackResult> =>
      ipcRenderer.invoke(IPC.invoke.sessionRollbackImport, input)
  },
  /**
   * 文件系统（IDE 本地实现）。
   * 主进程侧有「工作区根目录白名单」校验，未授权的路径会被拒绝。
   */
  fs: {
    pickFolder: (): Promise<string | null> => ipcRenderer.invoke(IPC.invoke.fsPickFolder),
    pickFile: (defaultPath?: string): Promise<LocalFileSelection | null> => ipcRenderer.invoke(IPC.invoke.fsPickFile, defaultPath),
    readPickedFile: (token: string): Promise<FsFileContent> => ipcRenderer.invoke(IPC.invoke.fsReadPickedFile, token, 'preview'),
    readPickedFileBytes: (token: string): Promise<ArrayBuffer> => ipcRenderer.invoke(IPC.invoke.fsReadPickedFile, token, 'attachment'),
    releasePickedFile: (token: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsReleasePickedFile, token),
    allowRoot: (root: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsAllowRoot, root),
    readDir: (dir: string): Promise<FsEntry[]> => ipcRenderer.invoke(IPC.invoke.fsReadDir, dir),
    readFile: (path: string): Promise<FsFileContent> =>
      ipcRenderer.invoke(IPC.invoke.fsReadFile, path),
    readExternalFile: (path: string): Promise<FsFileContent> =>
      ipcRenderer.invoke(IPC.invoke.fsReadExternalFile, path),
    writeExternalFile: (path: string, content: string): Promise<FsStat> =>
      ipcRenderer.invoke(IPC.invoke.fsWriteExternalFile, path, content),
    writeFile: (path: string, content: string): Promise<FsStat> =>
      ipcRenderer.invoke(IPC.invoke.fsWriteFile, path, content),
    createFile: (path: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsCreateFile, path),
    createFolder: (path: string): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.fsCreateFolder, path),
    rename: (src: string, dest: string): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.fsRename, src, dest),
    copy: (src: string, dest: string): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.fsCopy, src, dest),
    trash: (path: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsTrash, path),
    stat: (path: string): Promise<FsStat> => ipcRenderer.invoke(IPC.invoke.fsStat, path),
    reveal: (path: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsReveal, path),
    openInSystem: (path: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsOpenInSystem, path),
    watchDocuments: (paths: string[]): Promise<void> => ipcRenderer.invoke(IPC.invoke.fsWatchDocuments, paths),
    onDocumentsChanged: (listener: (paths: string[]) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, paths: string[]): void => listener(paths)
      ipcRenderer.on(IPC.event.fsDocumentsChanged, handler)
      return () => ipcRenderer.removeListener(IPC.event.fsDocumentsChanged, handler)
    },
    listAll: (root: string): Promise<string[]> => ipcRenderer.invoke(IPC.invoke.fsListAll, root),
    copyIntoWorkspace: (input: CopyIntoWorkspaceInput): Promise<CopyIntoWorkspaceResult> =>
      ipcRenderer.invoke(IPC.invoke.fsCopyIntoWorkspace, input)
  },

  clipboard: {
    writeText: (text: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.clipboardWriteText, text),
    writeImage: (pngBytes: Uint8Array): Promise<void> => ipcRenderer.invoke(IPC.invoke.clipboardWriteImage, pngBytes)
  },

  /**
   * 版本控制（Git 面板）。主进程直接调用 git，cwd 受工作区白名单限制。
   * 全部方法返回 { success, error?, errorCode? } 信封（见 shared/git-types.ts），
   * 失败不抛异常 —— 渲染层按 errorCode 给用户出路。
   */
  git: {
    init: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitInit, cwd),
    status: (cwd: string, options?: { mode?: 'complete' | 'tracked' }): Promise<GitStatusResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStatus, cwd, options),
    leaseStatus: (cwd: string): Promise<GitLeaseResult> => ipcRenderer.invoke(IPC.invoke.gitLeaseStatus, cwd),
    recoverLease: (cwd: string, generation: string): Promise<GitLeaseResult> => ipcRenderer.invoke(IPC.invoke.gitRecoverLease, cwd, generation),
    outputList: (cwd?: string): Promise<GitOutputListResult> => ipcRenderer.invoke(IPC.invoke.gitOutputList, cwd),
    outputClear: (cwd?: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitOutputClear, cwd),
    watchStart: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitWatchStart, cwd),
    watchStop: (cwd?: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitWatchStop, cwd),
    onRepoChanged: (listener: (payload: { cwd: string }) => void): (() => void) => {
      const handler = (_e: unknown, payload: { cwd: string }): void => listener(payload)
      ipcRenderer.on(IPC.event.gitRepoChanged, handler)
      return () => ipcRenderer.removeListener(IPC.event.gitRepoChanged, handler)
    },
    onAskpassPrompt: (listener: (payload: { requestId: string; prompt: string; kind: 'username' | 'password' | 'ssh-passphrase' | 'ssh-host-key' | 'other'; secret: boolean }) => void): (() => void) => {
      const handler = (_e: unknown, payload: { requestId: string; prompt: string; kind: 'username' | 'password' | 'ssh-passphrase' | 'ssh-host-key' | 'other'; secret: boolean }): void => listener(payload)
      ipcRenderer.on(IPC.event.gitAskpassPrompt, handler)
      return () => ipcRenderer.removeListener(IPC.event.gitAskpassPrompt, handler)
    },
    replyAskpass: (requestId: string, value: string | null): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitAskpassReply, requestId, value),
    diff: (cwd: string, path: string, staged: boolean, base?: 'index' | 'head', includeContent?: boolean): Promise<GitDiffResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDiff, cwd, path, staged, base, includeContent),
    branchInfo: (cwd: string): Promise<GitBranchInfoResult> =>
      ipcRenderer.invoke(IPC.invoke.gitBranchInfo, cwd),
    stage: (cwd: string, path: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStage, cwd, path),
    unstage: (cwd: string, path: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitUnstage, cwd, path),
    discardFile: (cwd: string, path: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDiscardFile, cwd, path),
    discardWorktree: (cwd: string, path: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDiscardWorktree, cwd, path),
    discardWorktreeFiles: (cwd: string, paths: string[]): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDiscardWorktreeFiles, cwd, paths),
    stageFiles: (cwd: string, paths: string[]): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStageFiles, cwd, paths),
    checkIgnored: (cwd: string, paths: string[]): Promise<GitIgnoreCheckResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCheckIgnored, cwd, paths),
    unstageFiles: (cwd: string, paths: string[]): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitUnstageFiles, cwd, paths),
    discardFiles: (cwd: string, paths: string[]): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDiscardFiles, cwd, paths),
    headFile: (cwd: string, path: string): Promise<GitHeadFileResult> =>
      ipcRenderer.invoke(IPC.invoke.gitHeadFile, cwd, path),
    fetch: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitFetch, cwd),
    pull: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitPull, cwd),
    push: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitPush, cwd),
    divergence: (cwd: string): Promise<GitDivergenceResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDivergence, cwd),
    pullMerge: (cwd: string, remember: boolean): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitPullMerge, cwd, remember),
    pullRebaseWithChoice: (cwd: string, remember: boolean): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitPullRebaseChoice, cwd, remember),
    addSshKey: (passphrase: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitAddSshKey, passphrase),
    listBranches: (cwd: string): Promise<GitBranchListResult> =>
      ipcRenderer.invoke(IPC.invoke.gitBranches, cwd),
    checkout: (cwd: string, branch: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCheckout, cwd, branch),
    createBranch: (cwd: string, name: string, startPoint?: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCreateBranch, cwd, name, startPoint),
    discardHunk: (cwd: string, path: string, hunkId: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDiscardHunk, cwd, path, hunkId),
    commit: (cwd: string, message: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCommit, cwd, message),
    stageAllAndCommit: (cwd: string, message: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStageAllAndCommit, cwd, message),
    getHeadFile: (cwd: string, path: string): Promise<GitHeadFileResult> =>
      ipcRenderer.invoke(IPC.invoke.gitHeadFileContent, cwd, path),
    appendGitignore: (cwd: string, path: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitAppendGitignore, cwd, path),
    suggestCommitMessage: (cwd: string): Promise<GitSuggestMessageResult> =>
      ipcRenderer.invoke(IPC.invoke.gitSuggestMessage, cwd),
    commitAmend: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitCommitAmend, cwd),
    commitAmendWithMessage: (cwd: string, message: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCommitAmendMessage, cwd, message),
    undoCommit: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitUndoCommit, cwd),
    commitEmpty: (cwd: string, message: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCommitEmpty, cwd, message),
    sync: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitSync, cwd),
    pullRebase: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitPullRebase, cwd),
    pushForce: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitPushForce, cwd),
    pushTags: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitPushTags, cwd),
    pushTag: (cwd: string, name: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitPushTag, cwd, name),
    pullFrom: (cwd: string, remote: string, branch: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitPullFrom, cwd, remote, branch),
    pushTo: (cwd: string, remote: string, branch?: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitPushTo, cwd, remote, branch),
    listRemoteBranches: (cwd: string): Promise<GitRemoteBranchListResult> =>
      ipcRenderer.invoke(IPC.invoke.gitRemoteBranches, cwd),
    deleteRemoteBranch: (cwd: string, remote: string, branch: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDeleteRemoteBranch, cwd, remote, branch),
    deleteRemoteTag: (cwd: string, name: string, remote?: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDeleteRemoteTag, cwd, name, remote),
    deleteBranch: (cwd: string, name: string, force?: boolean): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDeleteBranch, cwd, name, force),
    renameBranch: (cwd: string, oldName: string, newName: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitRenameBranch, cwd, oldName, newName),
    publishBranch: (cwd: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitPublishBranch, cwd),
    merge: (cwd: string, ref: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitMerge, cwd, ref),
    mergeAbort: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitMergeAbort, cwd),
    rebase: (cwd: string, ref: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitRebase, cwd, ref),
    rebaseAbort: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitRebaseAbort, cwd),
    cherryPick: (cwd: string, hash: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCherryPick, cwd, hash),
    cherryPickAbort: (cwd: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCherryPickAbort, cwd),
    revertCommit: (cwd: string, hash: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitRevertCommit, cwd, hash),
    listRemotes: (cwd: string): Promise<GitRemoteListResult> =>
      ipcRenderer.invoke(IPC.invoke.gitRemotes, cwd),
    addRemote: (cwd: string, name: string, url: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitAddRemote, cwd, name, url),
    removeRemote: (cwd: string, name: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitRemoveRemote, cwd, name),
    clone: (options: GitCloneOptions): Promise<GitCloneResult> =>
      ipcRenderer.invoke(IPC.invoke.gitClone, options),
    cancelClone: (cloneId: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCloneCancel, cloneId),
    /** 订阅克隆进度，返回取消订阅函数（与 terminal.onData 同构） */
    onCloneProgress: (listener: (payload: GitCloneProgressPayload) => void): (() => void) => {
      const handler = (_e: unknown, payload: GitCloneProgressPayload): void => listener(payload)
      ipcRenderer.on(IPC.event.gitCloneProgress, handler)
      return () => ipcRenderer.removeListener(IPC.event.gitCloneProgress, handler)
    },
    listStashes: (cwd: string): Promise<GitStashListResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashList, cwd),
    stashPush: (cwd: string, message?: string, includeUntracked?: boolean): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashPush, cwd, message, includeUntracked),
    stashPushStaged: (cwd: string, message?: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashPushStaged, cwd, message),
    stashPop: (cwd: string, index?: number): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashPop, cwd, index),
    stashApply: (cwd: string, index?: number): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashApply, cwd, index),
    stashDrop: (cwd: string, index: number): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashDrop, cwd, index),
    stashDropBatch: (cwd: string, indexes: number[]): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashDropBatch, cwd, indexes),
    stashClear: (cwd: string): Promise<GitResult> => ipcRenderer.invoke(IPC.invoke.gitStashClear, cwd),
    stashShow: (cwd: string, index: number): Promise<GitHeadFileResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashShow, cwd, index),
    stashShowFiles: (cwd: string, index: number): Promise<GitHeadFileResult> =>
      ipcRenderer.invoke(IPC.invoke.gitStashShowFiles, cwd, index),
    listTags: (cwd: string): Promise<GitTagListResult> => ipcRenderer.invoke(IPC.invoke.gitTags, cwd),
    createTag: (cwd: string, name: string, message?: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCreateTag, cwd, name, message),
    deleteTag: (cwd: string, name: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitDeleteTag, cwd, name),
    log: (cwd: string, limit?: number, skip?: number, query?: GitLogQuery): Promise<GitLogResult> =>
      ipcRenderer.invoke(IPC.invoke.gitLog, cwd, limit, skip, query),
    incoming: (cwd: string, limit?: number): Promise<GitLogResult> =>
      ipcRenderer.invoke(IPC.invoke.gitIncoming, cwd, limit),
    commitShow: (cwd: string, hash: string): Promise<GitCommitInfoResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCommitShow, cwd, hash),
    showCommitFile: (cwd: string, hash: string, path: string): Promise<GitHeadFileResult> =>
      ipcRenderer.invoke(IPC.invoke.gitShowCommitFile, cwd, hash, path),
    compareBranch: (cwd: string, baseRef: string): Promise<GitBranchCompareResult> =>
      ipcRenderer.invoke(IPC.invoke.gitCompareBranch, cwd, baseRef),
    fileHistory: (cwd: string, path: string, limit?: number, cursor?: string): Promise<GitFileHistoryResult> =>
      ipcRenderer.invoke(IPC.invoke.gitFileHistory, cwd, path, limit, cursor),
    blame: (cwd: string, path: string): Promise<GitBlameResult> =>
      ipcRenderer.invoke(IPC.invoke.gitBlame, cwd, path),
    getUserName: (cwd: string): Promise<GitUserResult> => ipcRenderer.invoke(IPC.invoke.gitUserName, cwd),
    listAuthors: (cwd: string): Promise<GitUserListResult> =>
      ipcRenderer.invoke(IPC.invoke.gitListAuthors, cwd),
    conflictAuthors: (cwd: string, path: string, incomingRef?: string): Promise<GitConflictAuthorsResult> =>
      ipcRenderer.invoke(IPC.invoke.gitConflictAuthors, cwd, path, incomingRef),
    worktreeList: (cwd: string): Promise<GitWorktreeListResult> =>
      ipcRenderer.invoke(IPC.invoke.gitWorktreeList, cwd),
    worktreeAdd: (cwd: string, options: GitWorktreeAddOptions): Promise<GitWorktreeAddResult> =>
      ipcRenderer.invoke(IPC.invoke.gitWorktreeAdd, cwd, options),
    worktreeRemove: (
      cwd: string,
      worktreePath: string,
      options?: GitWorktreeRemoveOptions
    ): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitWorktreeRemove, cwd, worktreePath, options),
    worktreeLock: (cwd: string, worktreePath: string, reason?: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitWorktreeLock, cwd, worktreePath, reason),
    worktreeUnlock: (cwd: string, worktreePath: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitWorktreeUnlock, cwd, worktreePath),
    worktreePrune: (cwd: string): Promise<GitResult> =>
      ipcRenderer.invoke(IPC.invoke.gitWorktreePrune, cwd)
  },

  /** 全局搜索：git 仓库用 git grep，其余退回文件遍历 */
  search: {
    query: (
      root: string,
      query: string,
      options: SearchOptions,
      excludes: FilesExclude
    ): Promise<SearchOutcome> =>
      ipcRenderer.invoke(IPC.invoke.searchQuery, root, query, options, excludes),
    replace: (
      root: string,
      query: string,
      options: SearchOptions,
      replaceText: string,
      excludes: FilesExclude
    ): Promise<ReplaceOutcome> =>
      ipcRenderer.invoke(IPC.invoke.searchReplace, root, query, options, replaceText, excludes),
    preview: (
      root: string,
      query: string,
      options: SearchOptions,
      replaceText: string,
      excludes: FilesExclude
    ): Promise<ReplacePreviewOutcome> =>
      ipcRenderer.invoke(
        IPC.invoke.searchReplacePreview,
        root,
        query,
        options,
        replaceText,
        excludes
      )
  },

  /**
   * 终端（node-pty，多实例）。create 返回会话 id，后续读写均按 id 路由。
   * onData/onExit 返回取消订阅函数，与 engine 的事件订阅同构。
   */
  terminal: {
    create: (input: TerminalCreateInput): Promise<{ id: string }> =>
      ipcRenderer.invoke(IPC.invoke.terminalCreate, input),
    write: (id: string, data: string): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.terminalWrite, id, data),
    resize: (id: string, cols: number, rows: number): Promise<void> =>
      ipcRenderer.invoke(IPC.invoke.terminalResize, id, cols, rows),
    dispose: (id: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.terminalDispose, id),
    reconnect: (id: string): Promise<void> => ipcRenderer.invoke(IPC.invoke.terminalReconnect, id),
    onData: (listener: (event: TerminalDataEvent) => void): (() => void) => {
      const handler = (_e: unknown, event: TerminalDataEvent): void => listener(event)
      ipcRenderer.on(IPC.event.terminalData, handler)
      return () => ipcRenderer.removeListener(IPC.event.terminalData, handler)
    },
    onExit: (listener: (info: TerminalExitInfo) => void): (() => void) => {
      const handler = (_e: unknown, info: TerminalExitInfo): void => listener(info)
      ipcRenderer.on(IPC.event.terminalExit, handler)
      return () => ipcRenderer.removeListener(IPC.event.terminalExit, handler)
    }
  },

  /**
   * TS 语言服务（typescript-language-server，单实例）。
   * 渲染进程发 JSON-RPC 经 send 进 stdin，服务器消息经 onMessage 推回；
   * onExit 在服务器进程退出时触发（渲染端据此降级或重启）。
   */
  lsp: {
    start: (input: LspStartInput): Promise<LspStartResult> =>
      ipcRenderer.invoke(IPC.invoke.lspStart, input),
    stop: (): Promise<{ ok: boolean }> => ipcRenderer.invoke(IPC.invoke.lspStop),
    send: (message: LspMessage): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC.invoke.lspSend, message),
    onMessage: (listener: (message: LspMessage) => void): (() => void) => {
      const handler = (_e: unknown, message: LspMessage): void => listener(message)
      ipcRenderer.on(IPC.event.lspMessage, handler)
      return () => ipcRenderer.removeListener(IPC.event.lspMessage, handler)
    },
    onExit: (listener: (info: LspExitInfo) => void): (() => void) => {
      const handler = (_e: unknown, info: LspExitInfo): void => listener(info)
      ipcRenderer.on(IPC.event.lspExit, handler)
      return () => ipcRenderer.removeListener(IPC.event.lspExit, handler)
    }
  },

  /** 窗口控制：无边框窗口下由自绘标题栏按钮驱动 */
  window: {
    isDevInstance: preloadArgs.isDevInstance,
    minimize: (): Promise<void> => ipcRenderer.invoke(IPC.invoke.windowMinimize),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke(IPC.invoke.windowToggleMaximize),
    close: (): Promise<void> => ipcRenderer.invoke(IPC.invoke.windowClose),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke(IPC.invoke.windowIsMaximized),
    getVisibility: (): Promise<boolean> => ipcRenderer.invoke(IPC.invoke.windowGetVisibility),
    setCompletionBadge: (count: number, appearance: 'dark' | 'light'): Promise<void> => ipcRenderer.invoke(IPC.invoke.windowSetCompletionBadge, count, appearance),
    setRunningTaskCount: (count: number): Promise<void> => ipcRenderer.invoke(IPC.invoke.windowSetRunningTaskCount, count),
    setIgnoreMenuShortcuts: (ignore: boolean): Promise<void> => ipcRenderer.invoke(IPC.invoke.windowSetIgnoreMenuShortcuts, ignore),
    notifyTask: (input: DesktopNotificationInput): Promise<{ shown: boolean }> => ipcRenderer.invoke(IPC.invoke.windowNotifyTask, input),
    startFileDrag: (filePath: string): Promise<boolean> => ipcRenderer.invoke(IPC.invoke.windowStartFileDrag, filePath),
    onNotificationClicked: (listener: (payload: DesktopNotificationClickPayload) => void): (() => void) => {
      const handler = (_event: unknown, payload: unknown): void => {
        if (payload && typeof payload === 'object' && typeof (payload as DesktopNotificationClickPayload).sessionId === 'string') {
          listener(payload as DesktopNotificationClickPayload)
        }
      }
      ipcRenderer.on(IPC.event.desktopNotificationClicked, handler)
      return () => ipcRenderer.removeListener(IPC.event.desktopNotificationClicked, handler)
    },
    onVisibility: (listener: (visible: boolean) => void): (() => void) => {
      const handler = (_event: unknown, visible: unknown): void => { if (typeof visible === 'boolean') listener(visible) }
      ipcRenderer.on(IPC.event.windowVisibility, handler)
      return () => ipcRenderer.removeListener(IPC.event.windowVisibility, handler)
    }
  },

  /**
   * 离主线程异步防抖大对象 KV 存储（经 MessagePort 直发 utilityProcess 序列化并原子落盘，
   * 绕过渲染端阻塞型 localStorage LevelDB）。
   */
  storage: {
    set: (key: string, value: unknown): boolean => {
      if (!utilityStreamPort || typeof key !== 'string' || !key) return false
      try {
        utilityStreamPort.postMessage({ type: 'kv-set', key, value })
        return true
      } catch {
        return false
      }
    },
    delete: (key: string): boolean => {
      if (!utilityStreamPort || typeof key !== 'string' || !key) return false
      try {
        utilityStreamPort.postMessage({ type: 'kv-delete', key })
        return true
      } catch {
        return false
      }
    },
    flush: (): void => {
      if (utilityStreamPort) {
        try {
          utilityStreamPort.postMessage({ type: 'kv-flush' })
          return
        } catch {
          // Fall back to IPC flush below.
        }
      }
      void ipcRenderer.invoke(IPC.invoke.kvFlush).catch(() => {})
    },
    loadAll: (): Promise<{ ok: boolean; entries: Record<string, unknown> }> =>
      ipcRenderer.invoke(IPC.invoke.kvLoadAll),
    isAvailable: (): boolean => utilityStreamPort !== null
  }
}

export type AetherIdeApi = typeof api

const trustedDocument = isTrustedPreloadDocument(process.isMainFrame, location.href, preloadArgs)

// A generic Electron bridge exposes arbitrary IPC and a copy of process.env.
// Only the explicit business contract is needed by the workbench document.
if (trustedDocument && process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('aether', api)
  } catch (error) {
    console.error(error)
  }
} else if (trustedDocument) {
  Object.assign(window, { aether: api })
}
