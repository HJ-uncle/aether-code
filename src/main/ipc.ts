/**
 * IPC 通道注册
 *
 * 通道刻意保持少而稳定：生命周期走具名通道，业务数据走一个通用 request 通道。
 * 这样后续接入 workspace / terminal / lsp 等路由时无需新增 IPC 协议。
 *
 * 流式对话例外：SSE 需要主进程持续推送，用 start/abort + 事件通道实现。
 */
import { app, clipboard, dialog, ipcMain, nativeImage, session, shell, webContents, BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { IPC, MAX_CLIPBOARD_IMAGE_BYTES } from '../shared/ipc'
import { readWindowVisibility } from './window-visibility'
import { updateTaskbarCompletionBadge } from './window-taskbar'
import {
  setRunningTaskCountForOwner,
  showDesktopNotification,
  startNativeFileDrag
} from './desktop-ux'
import { refreshBackgroundTrayStatus } from './plugin-background'
import { registerOfficeRender } from './office-render'
import { accountService, configureAccountService } from './account/service'
import { assertUpdateAdmission, observeRuntimeChanges } from './updates/admission'
import { registerSessionNextTurnQueue } from './session-next-turn-ipc'
import { disconnectBrowserClients } from './browser-ipc'
import type { AccountProfileInput } from '../shared/account'
import type {
  CopyIntoWorkspaceInput,
  EngineRequestInput,
  EngineConnectionInput,
  MeshEngineConnectInput,
  EngineLogEntry,
  EngineSnapshot,
  FilesExclude,
  LspMessage,
  LspStartInput,
  SearchOptions,
  StreamEvent,
  StreamStartInput,
  StreamStartResult,
  EngineWorkspaceImageThumbnailInput,
  TerminalCreateInput
} from '../shared/ipc'
import { engineRequest, engineUpload, isResultImageUnavailable, readResultImage, readResultImageThumbnail } from './engine/client'
import { cancelRemoteAttachmentUpload, uploadRemoteAttachment } from './engine/upload-remote-attachment'
import { saveWorkspaceFile } from './engine/save-workspace-file'
import {
  authorizeDroppedSessionBundle,
  estimateSessionExport,
  exportSessionBundle,
  importSessionBundle,
  inspectSessionBundle,
  pickSessionImportBundle,
  rollbackSessionImport
} from './engine/session-portability'
import { authorizeMediaAsset, saveMediaAsset } from './engine/media-stream'
import { cancelFfmpegInstall, clearManagedFfmpeg, installManagedFfmpeg, pickFfmpegDirectory } from './engine/ffmpeg-installer'
import { inspectLocalToolchains } from './local-toolchains-probe'
import { clearLocalThumbnailCache, getLocalThumbnailCacheStats } from './image-thumbnail'
import { readWorkspaceAttachment, readWorkspaceImageThumbnail } from './engine/read-workspace-attachment'
import { engineHost } from './engine/host'
import { openEngineAdmin } from './engine/admin-window'
import { StreamAcknowledgement } from './engine/stream-acknowledgement'
import { getEngineResourceSnapshot, getEngineStorageSnapshot } from './engine/diagnostics'
import type { EngineDiagnostics } from '../shared/engine-diagnostics'
import { getEngineLogHistory, onEngineLog } from './engine/logger'
import { createEngineLogBatcher } from './engine/log-batch'
import * as fileService from './fs/file-service'
import { watchDocuments } from './fs/document-watch'
import { readSelectedCodexCatalog } from './fs/codex-catalog-import'
import * as gitService from './git/git-service'
import { mainGitLeaseStatus, recoverMainGitLease } from './git/git-operation'
import { clearGitOutput, listGitOutput } from './git/git-output-log'
import { startDotGitWatch, stopDotGitWatch } from './git/git-dotgit-watcher'
import { ensureGitAskpass, resolveGitAskpassReply, setGitAskpassPrompter } from './git/git-askpass'
import { assertAllowed } from './fs/file-service'
import { repositoryFailureMetadata } from './git/repository-lease'
import * as lspServer from './lsp/server'
import {
  createTerminal,
  disposeTerminal,
  resizeTerminal,
  writeTerminal
} from './terminal/pty-service'
import { TerminalOutputCoalescer } from './terminal/output-coalescer'
import { remoteTerminalService } from './terminal/remote-terminal'
import { replaceWorkspace, resolveSearchToolsForUtilityAsync, searchWorkspace, previewReplaceWorkspace } from './search/search-service'
import { recordNativeDiagnostic } from './native-diagnostics'
import { backgroundUtilitySupervisor } from './utility/supervisor'
import { getSettings, updateSettings } from './settings-store'
import { getGraphicsSnapshot, onGraphicsChanged, publishGraphicsSnapshot, resetGraphicsRecovery } from './graphics'
import type { AppSettings, RemoteAuthCredential, RemoteAuthStatus, RemoteTokenStatus } from '../shared/ipc'
import type { GitCloneOptions, GitLogQuery, GitResult, GitWorktreeAddOptions, GitWorktreeRemoveOptions } from '../shared/git-types'
import { addSshKeyToAgent } from './git/ssh-agent'
import { cancelClone, cloneRepository } from './git/git-clone'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { assertLocalRuntimeAvailable, resolveBundledTlsEntry, resolveBundledToolchainNode, resolveRuntime } from './engine/runtime'
import { getEnvironmentRemoteInstanceToken, remoteInstanceTokenConfigured } from './engine/remote-token'
import { applyEngineConnection, connectMeshPeerEngine, applyServiceCredential, getServiceCredentialContext, assertEngineConnectionAvailable, cancelPendingEngineConnection, stopEngineConnection, connectionKeys, connectionInputForSettings } from './engine/connection'
import { remoteAuthStatus } from './engine/remote-auth'
import { importLocalRuntime } from './engine/import-local-runtime'
import { canImportLocalRuntime } from './engine/runtime-import-support'
import { getActiveRuntimeId, listLocalRuntimes, removeLocalRuntime, setActiveRuntimeId } from './engine/local-runtime-store'
import type { EngineImportProgress, EngineRuntimeCatalog } from '../shared/engine-import'
import { assertTrustedRenderer, handleTrusted } from './ipc-security'
import { registerApplicationIpc } from './application-menu'
import { engineIdentityOf, engineTargetError, normalizeEnginePath } from './engine/protocol'
import { ResultThumbnailRequests } from './engine/result-thumbnail-requests'
import { canvasBoardStore } from './canvas-board-store-instance'
import { nextStepCacheStore } from './next-step-cache-instance'

interface OwnedEngineStream {
  controller: AbortController
  sender: WebContents
  streamId: string
  routeId: string
  catalogue?: boolean
  rejection?: StreamStartResult['rejection']
  acknowledgement?: StreamAcknowledgement
}
/** Renderer stream names are local to a window, never global cancellation keys. */
const activeStreams = new Map<string, OwnedEngineStream>()
const streamRoutes = new Map<string, OwnedEngineStream>()
/** Invoke completion still needs non-admission evidence after a viewer detaches. */
const streamResults = new Map<string, OwnedEngineStream>()
/** One lifecycle listener per renderer, even when it owns many concurrent streams. */
const streamSenderDestroyHandlers = new Map<number, { sender: WebContents; listener: () => void }>()
let streamGeneration = 0
const engineStreamKey = (senderId: number, streamId: string): string => JSON.stringify([senderId, streamId])
const resultThumbnailRequests = new ResultThumbnailRequests()
const attachmentRequests = new ResultThumbnailRequests('附件')
const workspaceThumbnailRequests = new ResultThumbnailRequests('工作区缩略图')
let runtimeImportBusy = false
let runtimeActivationBusy = false
observeRuntimeChanges(() => runtimeImportBusy || runtimeActivationBusy)

function cleanupStreamSenderDestroyHandler(senderId: number): void {
  if ([...activeStreams.values()].some(owner => owner.sender.id === senderId)) return
  const owned = streamSenderDestroyHandlers.get(senderId)
  if (!owned) return
  owned.sender.removeListener('destroyed', owned.listener)
  owned.sender.removeListener('render-process-gone', owned.listener)
  streamSenderDestroyHandlers.delete(senderId)
}

function ensureStreamSenderDestroyHandler(sender: WebContents): void {
  if (streamSenderDestroyHandlers.has(sender.id)) return
  const listener = (): void => {
    for (const [key, owner] of activeStreams) {
      if (owner.sender.id !== sender.id) continue
      streamRoutes.delete(owner.routeId)
      owner.controller.abort()
      activeStreams.delete(key)
    }
    sender.removeListener('destroyed', listener)
    sender.removeListener('render-process-gone', listener)
    streamSenderDestroyHandlers.delete(sender.id)
  }
  streamSenderDestroyHandlers.set(sender.id, { sender, listener })
  sender.once('destroyed', listener)
  sender.once('render-process-gone', listener)
}

function ensureNotActivatingRuntime(): void {
  assertUpdateAdmission()
  if (runtimeActivationBusy || runtimeImportBusy) throw new Error('正在处理本地引擎，请稍后再试')
}

function broadcast(channel: string, payload: unknown): void {
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) wc.send(channel, payload)
  }
}

export function registerIpcHandlers(quitApplication: () => void): void {
  registerOfficeRender()
  registerApplicationIpc(ipcMain.handle.bind(ipcMain), {
    quit: IPC.invoke.appQuit,
    diagnostics: IPC.invoke.appGetDiagnostics,
    openDiagnostics: IPC.invoke.appOpenDiagnostics,
    openHelp: IPC.invoke.appOpenHelp
  }, { quit: quitApplication })
  registerSessionNextTurnQueue()
  onGraphicsChanged(snapshot => broadcast(IPC.event.graphicsChanged, snapshot))
  handleTrusted(IPC.invoke.graphicsGetSnapshot, '读取图形状态', () => getGraphicsSnapshot())
  handleTrusted(IPC.invoke.graphicsResetRecovery, '重置图形恢复状态', () => resetGraphicsRecovery())
  const readHttpCacheSize = async (): Promise<number> => {
    try {
      const bytes = await session.defaultSession.getCacheSize()
      return Number.isFinite(bytes) && bytes > 0 ? bytes : 0
    } catch {
      return 0
    }
  }
  handleTrusted(IPC.invoke.cacheGetStats, '读取缓存统计', async () => {
    const [thumb, httpCacheBytes] = await Promise.all([getLocalThumbnailCacheStats(), readHttpCacheSize()])
    return {
      thumbnailFiles: thumb.files,
      thumbnailBytes: thumb.bytes,
      httpCacheBytes
    }
  })
  handleTrusted(IPC.invoke.cacheClear, '清理缓存', async () => {
    const beforeHttp = await readHttpCacheSize()
    const [thumb] = await Promise.all([
      clearLocalThumbnailCache(),
      session.defaultSession.clearCache().catch(() => {})
    ])
    const [afterThumb, afterHttp] = await Promise.all([getLocalThumbnailCacheStats(), readHttpCacheSize()])
    return {
      removedThumbnailFiles: thumb.removedFiles,
      freedThumbnailBytes: thumb.freedBytes,
      freedHttpCacheBytes: Math.max(0, beforeHttp - afterHttp),
      after: {
        thumbnailFiles: afterThumb.files,
        thumbnailBytes: afterThumb.bytes,
        httpCacheBytes: afterHttp
      }
    }
  })
  configureAccountService({
    target: () => engineHost.accountTarget(),
    changed: state => broadcast(IPC.event.accountChanged, state),
    beforeIdentityChange: async () => {
      assertUpdateAdmission()
      cancelPendingEngineConnection()
      abortAllStreams()
      const [terminalFailures, browserFailures] = await Promise.all([
        remoteTerminalService.disposeForIdentityChange(), disconnectBrowserClients()
      ])
      const failures = [...terminalFailures, ...browserFailures]
      return failures.length ? '旧账号资源清理未完成：' + failures.join('；') + '。连接恢复后可重试清理。' : null
    },
    transportChanged: async (trusted) => {
      cancelPendingEngineConnection()
      const snapshot = engineHost.getSnapshot()
      if (trusted && snapshot.connectionIssue !== 'http-trust-required') return
      if (!trusted) {
        abortAllStreams()
        engineHost.accountIdentityChanged()
        if (snapshot.phase === 'idle') return
        await engineHost.stop()
      }
      const settings = getSettings()
      await engineHost.start(settings.engineMode, settings.remoteBaseUrl, settings.remoteWorkspaceRoot)
    },
    identityChanged: async () => {
      abortAllStreams()
      engineHost.accountIdentityChanged()
      // The account credential is committed; cleanup cannot reject this transition.
      await remoteTerminalService.disposeForIdentityChange()
      if (engineHost.getSnapshot().phase !== 'ready') {
        const settings = getSettings()
        await engineHost.start(settings.engineMode, settings.remoteBaseUrl, settings.remoteWorkspaceRoot)
      }
    }
  })
  ipcMain.handle(IPC.invoke.accountAction, async (event, action: unknown, ...args: unknown[]) => {
    // Expected account failures are data, so Electron does not log a stack or
    // prepend its IPC implementation details to the user's error message.
    assertTrustedRenderer(event, '账号操作')
    const invoke = (): unknown => {
    switch (action) {
      case 'getState': return accountService.getState()
      case 'family': return accountService.family(args[0])
      case 'createChild': return accountService.createChild(args[0], args[1])
      case 'setChildStatus': return accountService.setChildStatus(args[0], args[1], args[2])
      case 'enterChild': return accountService.enterChild(args[0], args[1])
      case 'getServiceCredentialContext': return getServiceCredentialContext(args[0] as string)
      case 'applyServiceCredential':
        ensureNotActivatingRuntime()
        return applyServiceCredential(args[0] as string, args[1] as number, args[2] as RemoteAuthCredential | null)
      case 'setHttpTrust': return accountService.setHttpTrust(args[0] as string, args[1] as boolean, BrowserWindow.fromWebContents(event.sender))
      case 'bootstrap': return accountService.bootstrap(args[0] as { name?: string; email?: string } | undefined)
      case 'activatePrimary': return accountService.activatePrimary(args[0])
      case 'register': return accountService.register(args[0])
      case 'login': return accountService.login(args[0] as string)
      case 'childPasswordLogin': return accountService.childPasswordLogin(args[0], args[1], args[2])
      case 'copyChildResetCode': return accountService.copyChildResetCode(args[0], args[1])
      case 'childPasswordRecover': return accountService.childPasswordRecover(args[0], args[1], args[2], args[3])
      case 'getChildLoginInfo': return accountService.getChildLoginInfo(args[0], args[1])
      case 'setManagedChildLogin': return accountService.setManagedChildLogin(args[0], args[1], args[2])
      case 'changeOwnChildPassword': return accountService.changeOwnChildPassword(args[0], args[1], args[2])
      case 'reauthenticate': return accountService.reauthenticate(args[0] as string)
      case 'updateProfile': return accountService.updateProfile(args[0] as AccountProfileInput)
      case 'logout': return accountService.logout(args[0] === true)
      case 'sessions': return accountService.sessions()
      case 'revokeSession': return accountService.revokeSession(args[0] as string)
      case 'exportRecovery': return accountService.exportRecovery(BrowserWindow.fromWebContents(event.sender))
      case 'regenerateRecovery': return accountService.regenerateRecovery()
      case 'copyRecovery': return accountService.copyRecovery()
      case 'importRecovery': return accountService.importRecovery(BrowserWindow.fromWebContents(event.sender))
      case 'externalLogin': return accountService.externalLogin(args[0] as string, args[1] as 'login' | 'link' | 'reauth', args[2] as string | undefined, args[3])
      case 'cancelExternalLogin': return accountService.cancelExternalLogin()
      case 'unlink': return accountService.unlink(args[0] as string)
      default: throw new Error('未知账号操作。')
    }
    }
    try { return { ok: true, value: await invoke() } }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : '账号操作失败，请重试。' } }
  })
  // ── 引擎状态广播 ──
  const logBatches = createEngineLogBatcher((batch) => broadcast(IPC.event.engineLogs, batch))
  const unsubscribeLogs = onEngineLog(logBatches.append)
  const unsubscribeEngineNotifications = engineHost.onNotification((notification) => {
    broadcast(IPC.event.engineNotification, notification)
    if (notification.method === 'cron.run.updated') {
      refreshBackgroundTrayStatus()
    }
    if (notification.method === 'cron.notification.created') {
      refreshBackgroundTrayStatus()
      const params = notification.params as {
        notification?: {
          id?: unknown
          runId?: unknown
          payload?: { jobId?: unknown; jobName?: unknown; status?: unknown; sessionId?: unknown }
        }
      } | undefined
      const item = params?.notification
      const payload = item?.payload
      const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed())
      if (win && typeof item?.id === 'string' && typeof item?.runId === 'string'
        && typeof payload?.jobId === 'string' && typeof payload?.jobName === 'string'
        && typeof payload?.sessionId === 'string' && typeof payload?.status === 'string') {
        const status = payload.status
        const kind = status === 'waiting' ? 'approval' : 'completed'
        const title = status === 'waiting'
          ? '自动化等待你的确认'
          : status === 'failed' || status === 'interrupted'
            ? '自动化执行失败'
            : '自动化已完成'
        const body = status === 'waiting'
          ? `「${payload.jobName}」需要你的审批或回复`
          : status === 'failed' || status === 'interrupted'
            ? `「${payload.jobName}」运行失败，点击查看详情`
            : `「${payload.jobName}」已完成运行`
        showDesktopNotification(win, {
          kind,
          sessionId: payload.sessionId,
          title,
          body,
          mode: 'unfocused',
          dedupeKey: `cron:${item.id}`,
          automation: { jobId: payload.jobId, runId: item.runId, notificationId: item.id }
        })
      }
    }
    if (notification.method === 'subagent.lifecycle' && backgroundUtilitySupervisor.isRunning()) {
      const params = notification.params as { runId?: unknown; parentSessionId?: unknown } | undefined
      const runId = typeof params?.runId === 'string' ? params.runId.trim() : ''
      const parentSessionId =
        typeof params?.parentSessionId === 'string' ? params.parentSessionId.trim() : undefined
      if (runId) {
        void engineHost
          .prepareSubagentWatchEndpoint('general')
          .then((endpoint) => {
            backgroundUtilitySupervisor.notifySubagentLifecycle({
              runId,
              parentSessionId,
              ...(endpoint ? endpoint : {})
            })
          })
          .catch(() => {
            backgroundUtilitySupervisor.notifySubagentLifecycle({ runId, parentSessionId })
          })
      }
    }
  })
  // before-quit can be prevented for asynchronous cleanup. Keep capturing until
  // will-quit, and flush again on the eventual quit while windows still exist.
  app.on('before-quit', logBatches.flush)
  app.once('will-quit', () => {
    app.removeListener('before-quit', logBatches.flush)
    unsubscribeLogs()
    unsubscribeEngineNotifications()
    logBatches.dispose()
  })
  let lastSubagentEngineIdentity = ''
  engineHost.on('snapshot', (snapshot: EngineSnapshot) => {
    if (snapshot.phase === 'idle' || snapshot.phase === 'error') logBatches.flush()
    const nextIdentity =
      snapshot.phase === 'ready'
        ? `${snapshot.mode}|${snapshot.baseUrl}|${snapshot.instanceId ?? ''}|${snapshot.accountId ?? ''}`
        : ''
    if (nextIdentity !== lastSubagentEngineIdentity) {
      lastSubagentEngineIdentity = nextIdentity
      backgroundUtilitySupervisor.resetSubagentAggregator()
      refreshBackgroundTrayStatus()
    }
    broadcast(IPC.event.engineSnapshot, snapshot)
  })
  engineHost.on('stream', (event: StreamEvent) => {
    const completion = streamResults.get(event.streamId)
    if (completion && event.type === 'error' && event.requestRejected) completion.rejection = { message: event.message, status: event.status, code: event.code }
    const owner = streamRoutes.get(event.streamId)
    if (!owner) return
    if (owner.sender.isDestroyed()) {
      owner.controller.abort()
      return
    }
    // A payload can contain private conversation text. Only its originating
    // window receives it, even when another window reused the public streamId.
    owner.sender.send(IPC.event.streamEvent, { ...event, streamId: owner.streamId })
  })
  // ── 生命周期 ──
  ipcMain.handle(IPC.invoke.engineOpenAdmin, async (event) => {
    assertTrustedRenderer(event, '打开引擎管理后台')
    const parent = BrowserWindow.fromWebContents(event.sender)
    if (!parent) return { ok: false, message: '当前窗口已关闭。' }
    try { await openEngineAdmin(parent); return { ok: true } }
    catch (err) { return { ok: false, message: err instanceof Error ? err.message : '打开管理后台失败。' } }
  })
  ipcMain.handle(IPC.invoke.engineGetSnapshot, (event) => {
    assertTrustedRenderer(event, '引擎状态读取')
    return engineHost.getSnapshot()
  })
  ipcMain.handle(IPC.invoke.engineGetLogHistory, (event): readonly EngineLogEntry[] => {
    assertTrustedRenderer(event, '引擎日志历史读取')
    return getEngineLogHistory()
  })
  ipcMain.handle(IPC.invoke.engineDiagnostics, async (event, input: unknown): Promise<EngineDiagnostics> => {
    assertTrustedRenderer(event, '引擎诊断')
    const snapshot = engineHost.getSnapshot()
    const identityOf = (value: EngineSnapshot): string => JSON.stringify([
      value.mode, value.baseUrl, value.instanceId ?? null, value.accountId ?? null, value.pid, value.dataDir ?? null
    ])
    const identity = identityOf(snapshot)
    const refreshAll = input !== null && typeof input === 'object' && 'refresh' in input && input.refresh === true
    const refreshResources = refreshAll || (input !== null && typeof input === 'object' && 'refreshResources' in input && input.refreshResources === true)
    const refreshStorage = refreshAll || (input !== null && typeof input === 'object' && 'refreshStorage' in input && input.refreshStorage === true)
    const [resources, storage] = await Promise.all([
      getEngineResourceSnapshot(snapshot, refreshResources), getEngineStorageSnapshot(snapshot, refreshStorage)
    ])
    if (identity !== identityOf(engineHost.getSnapshot())) throw new Error('引擎连接已变化，正在重新读取资源指标。')
    return { identity, resources, storage, health: { ...engineHost.getHealthDiagnostics(), activeStreams: activeStreams.size } }
  })

  ipcMain.handle(IPC.invoke.engineApplyConnection, async (event, input: EngineConnectionInput) => {
    assertTrustedRenderer(event, '应用引擎连接')
    try {
      ensureNotActivatingRuntime()
      return { ok: true, snapshot: await applyEngineConnection(input) }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '连接失败，请重试。' }
    }
  })

  ipcMain.handle(IPC.invoke.engineConnectMeshPeer, async (event, input: MeshEngineConnectInput) => {
    assertTrustedRenderer(event, '切换为主机引擎')
    try {
      ensureNotActivatingRuntime()
      return { ok: true, snapshot: await connectMeshPeerEngine(input) }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '无法接管目标主机引擎，请确认对方在线且已授权。' }
    }
  })

  ipcMain.handle(IPC.invoke.engineStart, async (event) => {
    assertTrustedRenderer(event, '引擎启动')
    ensureNotActivatingRuntime()
    assertEngineConnectionAvailable()
    const settings = getSettings()
    return engineHost.start(settings.engineMode, settings.remoteBaseUrl, settings.remoteWorkspaceRoot)
  })

  ipcMain.handle(IPC.invoke.engineStop, (event) => {
    assertTrustedRenderer(event, '引擎停止')
    ensureNotActivatingRuntime()
    return stopEngineConnection()
  })

  ipcMain.handle(IPC.invoke.engineRestart, async (event) => {
    assertTrustedRenderer(event, '引擎重启')
    ensureNotActivatingRuntime()
    assertEngineConnectionAvailable()
    const settings = getSettings()
    try {
      await engineHost.stop()
    } catch {
      // Let start() verify whether owned processes actually closed and recover,
      // or reject if an unclosed process still remains.
    }
    return engineHost.start(settings.engineMode, settings.remoteBaseUrl, settings.remoteWorkspaceRoot)
  })

  ipcMain.handle(IPC.invoke.engineGetLocalRuntimes, (event): EngineRuntimeCatalog => {
    assertTrustedRenderer(event, '本地引擎读取')
    return {
      canImport: canImportLocalRuntime(),
      activeId: getActiveRuntimeId(app.getPath('userData')),
      runtimes: listLocalRuntimes(app.getPath('userData'))
    }
  })

  // Only the native picker can supply import paths; the renderer cannot invoke
  // archive extraction against arbitrary filesystem locations through this IPC.
  ipcMain.handle(IPC.invoke.engineImportLocalRuntime, async (event) => {
    assertTrustedRenderer(event, '本地引擎导入')
    assertUpdateAdmission()
    assertEngineConnectionAvailable()
    if (runtimeImportBusy || runtimeActivationBusy) throw new Error('正在处理本地引擎，请稍后再试')
    if (!canImportLocalRuntime()) throw new Error('此客户端无法导入本机引擎包，请使用完整的 Windows x64 客户端，或连接其他引擎。')
    // Import only installs a version. It must be possible to repair a missing local
    // runtime while an external connection remains active.
    runtimeImportBusy = true
    try {
      const options: Electron.OpenDialogOptions = {
        title: '导入本地引擎包',
        buttonLabel: '导入引擎',
        filters: [{ name: '引擎包', extensions: ['tgz'] }],
        properties: ['openFile']
      }
      const parent = BrowserWindow.fromWebContents(event.sender)
      const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
      if (picked.canceled || !picked.filePaths[0]) return null
      const sendProgress = (progress: EngineImportProgress): void => {
        if (!event.sender.isDestroyed()) event.sender.send(IPC.event.engineImportProgress, progress)
      }
      return await importLocalRuntime(picked.filePaths[0], sendProgress)
    } finally {
      runtimeImportBusy = false
    }
  })

  ipcMain.handle(IPC.invoke.engineActivateLocalRuntime, async (event, id: unknown) => {
    assertTrustedRenderer(event, '本地引擎切换')
    assertUpdateAdmission()
    assertEngineConnectionAvailable()
    if (runtimeImportBusy || runtimeActivationBusy) throw new Error('正在处理本地引擎，请稍后再试')
    if (id !== null && typeof id !== 'string') throw new Error('无效的本地引擎标识')
    const settings = getSettings()
    const userData = app.getPath('userData')
    const previousId = getActiveRuntimeId(userData)
    const previous = engineHost.getSnapshot()
    if (previous.phase === 'starting' || previous.phase === 'stopping' || previous.phase === 'installing') {
      throw new Error('引擎正在启动或停止，请等待完成后再切换')
    }
    const restartRunningLocal = settings.engineMode === 'embedded' && previous.mode === 'embedded' && previous.phase === 'ready' && !previous.adopted
    let pointerChanged = false
    let stopped = false
    runtimeActivationBusy = true
    try {
      if (id !== previousId) {
        setActiveRuntimeId(userData, id)
        pointerChanged = true
      }
      // Resolve before stopping the existing engine so missing assets cannot
      // interrupt a working session. Failed activation restores the pointer.
      assertLocalRuntimeAvailable()
      // Selecting an installed version for a local draft is preparation only.
      // The separate connection action owns stopping the current external service connection.
      if (!restartRunningLocal || !pointerChanged) return previous
      abortAllStreams()
      stopped = true
      await engineHost.stop()
      const next = await engineHost.start('embedded')
      if (next.phase !== 'ready') throw new Error(next.error || '新引擎未能启动')
      return next
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const recoveryErrors: string[] = []
      let pointerRestored = !pointerChanged
      if (pointerChanged) {
        try {
          setActiveRuntimeId(userData, previousId)
          pointerRestored = true
        } catch (rollbackError) {
          recoveryErrors.push(`恢复原引擎选择失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
        }
      }
      if (stopped) {
        try {
          await engineHost.stop()
          if (restartRunningLocal && pointerRestored) {
            const restored = await engineHost.start(settings.engineMode, settings.remoteBaseUrl, settings.remoteWorkspaceRoot)
            if (restored.phase !== 'ready') recoveryErrors.push(`原引擎重新启动失败：${restored.error || '引擎未就绪'}`)
          }
        } catch (rollbackError) {
          recoveryErrors.push(`恢复原引擎运行状态失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
        }
      }
      if (recoveryErrors.length) throw new Error(`切换引擎失败：${message}；${recoveryErrors.join('；')}`)
      throw new Error(`切换引擎失败，${stopped ? '已恢复原引擎选择' : '当前引擎未被停止'}：${message}`)
    } finally {
      runtimeActivationBusy = false
    }
  })

  ipcMain.handle(IPC.invoke.engineDeleteLocalRuntime, (event, id: unknown): void => {
    assertTrustedRenderer(event, '本地引擎删除')
    assertEngineConnectionAvailable()
    if (runtimeImportBusy || runtimeActivationBusy) throw new Error('正在处理本地引擎，请稍后再试')
    if (typeof id !== 'string') throw new Error('无效的本地引擎标识')
    const userData = app.getPath('userData')
    if (getActiveRuntimeId(userData) === id) throw new Error('当前使用的本地引擎不能删除，请先切换到默认引擎')
    removeLocalRuntime(userData, id)
  })

  // ── 业务请求 ──
  ipcMain.handle(IPC.invoke.engineRequest, (event, input: EngineRequestInput) => {
    assertTrustedRenderer(event, '引擎请求')
    const snapshot = engineHost.getSnapshot()
    return engineRequest(input.expectedEngine ? input : { ...input, expectedEngine: engineIdentityOf(snapshot) })
  })
  ipcMain.handle(IPC.invoke.engineUpload, (event, input) => {
    assertTrustedRenderer(event, '引擎上传')
    const snapshot = engineHost.getSnapshot()
    const senderId = event.sender.id
    const signal = attachmentRequests.register(input.requestId, event.sender)
    return engineUpload(input.expectedEngine ? input : { ...input, expectedEngine: engineIdentityOf(snapshot) }, signal)
      .finally(() => attachmentRequests.release(input.requestId, senderId, signal))
  })
  ipcMain.handle(IPC.invoke.engineUploadAttachment, (event, input) => {
    assertTrustedRenderer(event, '附件上传')
    return uploadRemoteAttachment(input, event.sender.id)
  })
  ipcMain.handle(IPC.invoke.engineReadWorkspaceAttachment, async (event, input) => {
    assertTrustedRenderer(event, '资料读取')
    const controller = new AbortController()
    const closed = (): void => controller.abort(new Error('读取资料的窗口已关闭'))
    event.sender.once('destroyed', closed)
    try { return await readWorkspaceAttachment(input, controller.signal) }
    finally { event.sender.removeListener('destroyed', closed) }
  })
  ipcMain.handle(IPC.invoke.engineReadWorkspaceImageThumbnail, async (event, input: EngineWorkspaceImageThumbnailInput) => {
    assertTrustedRenderer(event, '图片缩略图读取')
    const signal = workspaceThumbnailRequests.register(input?.requestId, event.sender)
    const controller = new AbortController()
    const closed = (): void => controller.abort(new Error('读取缩略图的窗口已关闭'))
    if (!signal) event.sender.once('destroyed', closed)
    try { return await readWorkspaceImageThumbnail(input, signal ?? controller.signal) }
    catch (error) {
      if (workspaceThumbnailRequests.wasCancelled(input?.requestId, event.sender.id, error, signal)) return { aborted: true }
      throw error
    }
    finally {
      if (!signal) event.sender.removeListener('destroyed', closed)
      workspaceThumbnailRequests.release(input?.requestId, event.sender.id, signal)
    }
  })
  ipcMain.handle(IPC.invoke.engineCancelWorkspaceImageThumbnail, (event, requestId: unknown) =>
    (assertTrustedRenderer(event, '工作区缩略图取消'), { cancelled: workspaceThumbnailRequests.cancel(requestId, event.sender.id) })
  )
  ipcMain.handle(IPC.invoke.engineReadResultImage, async (event, input) => {
    assertTrustedRenderer(event, '成果图片读取')
    const controller = new AbortController()
    const closed = (): void => controller.abort(new Error('读取图片的窗口已关闭'))
    event.sender.once('destroyed', closed)
    try { return await readResultImage(input, controller.signal) }
    finally { event.sender.removeListener('destroyed', closed) }
  })
  ipcMain.handle(IPC.invoke.engineReadResultImageThumbnail, async (event, input) => {
    assertTrustedRenderer(event, '成果缩略图读取')
    const requestId = input?.requestId as unknown
    const signal = resultThumbnailRequests.register(requestId, event.sender)
    const controller = new AbortController()
    const closed = (): void => controller.abort(new Error('读取缩略图的窗口已关闭'))
    if (!signal) event.sender.once('destroyed', closed)
    try {
      return await readResultImageThumbnail(input, signal ?? controller.signal)
    } catch (error) {
      // Revoked/expired assets and camera-driven cancellation are expected states.
      if (isResultImageUnavailable(error)) return { unavailable: true, message: error.message }
      if (resultThumbnailRequests.wasCancelled(requestId, event.sender.id, error, signal)) return { aborted: true }
      throw error
    } finally {
      if (!signal) event.sender.removeListener('destroyed', closed)
      resultThumbnailRequests.release(requestId, event.sender.id, signal)
    }
  })
  ipcMain.handle(IPC.invoke.engineCancelResultImageThumbnail, (event, requestId: unknown) =>
    (assertTrustedRenderer(event, '成果缩略图取消'), { cancelled: resultThumbnailRequests.cancel(requestId, event.sender.id) })
  )
  ipcMain.handle(IPC.invoke.engineSaveWorkspaceFile, (event, input) => {
    const owner = assertTrustedRenderer(event, '成果下载')
    return saveWorkspaceFile(input, owner)
  })
  ipcMain.handle(IPC.invoke.sessionExportEstimate, (event, input) => {
    assertTrustedRenderer(event, '会话导出预估')
    return estimateSessionExport(input)
  })
  ipcMain.handle(IPC.invoke.sessionExportBundle, (event, input) => {
    const owner = assertTrustedRenderer(event, '导出会话包')
    return exportSessionBundle(input, owner)
  })
  ipcMain.handle(IPC.invoke.sessionPickImportBundle, (event) => {
    const owner = assertTrustedRenderer(event, '选择会话包')
    return pickSessionImportBundle(owner)
  })
  ipcMain.handle(IPC.invoke.sessionAuthorizeDroppedBundle, (event, filePath: unknown) => {
    const owner = assertTrustedRenderer(event, '拖入会话包')
    return authorizeDroppedSessionBundle(filePath, owner)
  })
  ipcMain.handle(IPC.invoke.sessionInspectBundle, (event, input) => {
    const owner = assertTrustedRenderer(event, '预检会话包')
    return inspectSessionBundle(input, owner)
  })
  ipcMain.handle(IPC.invoke.sessionImportBundle, (event, input) => {
    const owner = assertTrustedRenderer(event, '导入会话包')
    return importSessionBundle(input, owner)
  })
  ipcMain.handle(IPC.invoke.sessionRollbackImport, (event, input) => {
    assertTrustedRenderer(event, '撤回会话导入')
    return rollbackSessionImport(input)
  })
  ipcMain.handle(IPC.invoke.engineAuthorizeMediaAsset, (event, input) => {
    const owner = assertTrustedRenderer(event, '媒体流式播放')
    return authorizeMediaAsset(input, owner)
  })
  ipcMain.handle(IPC.invoke.engineSaveMediaAsset, (event, input) => {
    const owner = assertTrustedRenderer(event, '媒体原件另存')
    return saveMediaAsset(input, owner)
  })
  ipcMain.handle(IPC.invoke.mediaInstallFfmpeg, (event) => {
    assertTrustedRenderer(event, '一键安装 FFmpeg')
    return installManagedFfmpeg((progress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(IPC.event.mediaFfmpegInstallProgress, progress)
      }
    })
  })
  ipcMain.handle(IPC.invoke.mediaCancelFfmpegInstall, (event) => {
    assertTrustedRenderer(event, '取消安装 FFmpeg')
    return { cancelled: cancelFfmpegInstall() }
  })
  ipcMain.handle(IPC.invoke.mediaPickFfmpegDirectory, (event) => {
    const owner = assertTrustedRenderer(event, '选择 FFmpeg 目录')
    return pickFfmpegDirectory(owner)
  })
  ipcMain.handle(IPC.invoke.mediaClearFfmpeg, (event) => {
    assertTrustedRenderer(event, '移除托管 FFmpeg 配置')
    return clearManagedFfmpeg()
  })
  ipcMain.handle(IPC.invoke.localToolchainsInspect, (event) => {
    assertTrustedRenderer(event, '检测本机运行环境')
    return inspectLocalToolchains()
  })
  ipcMain.handle(IPC.invoke.engineCancelAttachmentUpload, (event, requestId: unknown) =>
    (assertTrustedRenderer(event, '附件上传取消'), attachmentRequests.cancel(requestId, event.sender.id), cancelRemoteAttachmentUpload(requestId, event.sender.id))
  )

  // ── 流式请求 ──
  ipcMain.handle(IPC.invoke.engineStreamStart, async (event, input: StreamStartInput) => {
    assertTrustedRenderer(event, '引擎流式请求')
    if (typeof input.streamId !== 'string' || !input.streamId.trim() || input.streamId.length > 256)
      throw new Error('无效的引擎流标识')
    if (input.flowControl !== undefined && input.flowControl !== 'ack') throw new Error('无效的流量控制协议')
    const boundInput = input.expectedEngine ? input : { ...input, expectedEngine: engineIdentityOf(engineHost.getSnapshot()) }
    const catalogue = boundInput.method === 'GET' && normalizeEnginePath(boundInput.path).split('?')[0] === '/api/v1/plugins/runtime/changes'
    // A reloaded/crashed renderer may not release its app-lifetime subscription.
    // Each window owns one catalogue feed; chat streams keep their independent IDs.
    if (catalogue && !engineTargetError(engineHost.getSnapshot(), boundInput.expectedEngine)) for (const [oldKey, owner] of activeStreams) {
      if (!owner.catalogue || owner.sender.id !== event.sender.id) continue
      streamRoutes.delete(owner.routeId); owner.controller.abort(); activeStreams.delete(oldKey)
    }
    const key = engineStreamKey(event.sender.id, boundInput.streamId)
    const previous = activeStreams.get(key)
    if (previous) {
      streamRoutes.delete(previous.routeId)
      previous.controller.abort()
    }

    const controller = new AbortController()
    const routeId = JSON.stringify([event.sender.id, boundInput.streamId, ++streamGeneration])
    const owner: OwnedEngineStream = { controller, sender: event.sender, streamId: boundInput.streamId, routeId, catalogue,
      ...(boundInput.flowControl === 'ack' ? { acknowledgement: new StreamAcknowledgement() } : {}) }
    activeStreams.set(key, owner)
    streamRoutes.set(routeId, owner)
    streamResults.set(routeId, owner)
    ensureStreamSenderDestroyHandler(event.sender)

    try {
      const useUtilityBridge = backgroundUtilitySupervisor.attachClient(event.sender)
      if (useUtilityBridge) {
        const prepared = await engineHost.prepareStreamRequest(
          boundInput.streamId,
          boundInput.path,
          boundInput.body,
          controller.signal,
          boundInput.method,
          boundInput.query,
          boundInput.expectedEngine,
          'general',
          boundInput.subagentProtocol
        )
        if (!prepared.ok) {
          if (prepared.errorEvent) {
            if (prepared.errorEvent.type === 'error' && prepared.errorEvent.requestRejected) {
              owner.rejection = {
                message: prepared.errorEvent.message,
                status: prepared.errorEvent.status,
                code: prepared.errorEvent.code
              }
            }
            if (!owner.sender.isDestroyed()) {
              owner.sender.send(IPC.event.streamEvent, { ...prepared.errorEvent, streamId: owner.streamId })
            }
          }
        } else {
          let startedOnUtility = false
          await new Promise<void>((resolveStream) => {
            const onAbort = (): void => {
              backgroundUtilitySupervisor.abortStream(routeId)
            }
            const finish = (): void => {
              prepared.requestSignal.removeEventListener('abort', onAbort)
              resolveStream()
            }
            prepared.requestSignal.addEventListener('abort', onAbort, { once: true })
            startedOnUtility = backgroundUtilitySupervisor.startStream(
              event.sender,
              {
                routeId,
                streamId: boundInput.streamId,
                url: prepared.url,
                method: prepared.method,
                headers: prepared.headers,
                body: prepared.body,
                flowControl: boundInput.flowControl,
                mode: prepared.mode
              },
              {
                onFallbackEvent: (fallbackEvent) => {
                  if (owner.sender.isDestroyed()) {
                    controller.abort()
                    return
                  }
                  owner.sender.send(IPC.event.streamEvent, { ...fallbackEvent, streamId: owner.streamId })
                },
                onEnd: ({ rejection, httpRejected }) => {
                  if (rejection) owner.rejection = rejection
                  if (httpRejected) {
                    recordNativeDiagnostic('engine-stream-http-rejected', {
                      mode: httpRejected.mode,
                      status: httpRejected.status,
                      requestId: httpRejected.requestId
                    })
                  }
                  finish()
                },
                onCrash: (reason) => {
                  if (!controller.signal.aborted && !owner.sender.isDestroyed()) {
                    owner.sender.send(IPC.event.streamEvent, {
                      streamId: owner.streamId,
                      type: 'error',
                      message: `生成中断：${reason}`
                    })
                  }
                  finish()
                }
              }
            )
            if (!startedOnUtility) {
              finish()
            } else if (prepared.requestSignal.aborted) {
              onAbort()
            }
          })
          if (!startedOnUtility) {
            backgroundUtilitySupervisor.recordMainFallbackStream()
            recordNativeDiagnostic('engine-stream-main-fallback', {
              reason: 'utility-start-failed',
              path: normalizeEnginePath(boundInput.path).split('?')[0]
            })
            await engineHost.stream(routeId, boundInput.path, boundInput.body, controller.signal, boundInput.method, boundInput.query, boundInput.expectedEngine, 'general', boundInput.subagentProtocol,
              owner.acknowledgement ? (payload, signal) => owner.acknowledgement!.deliver(ackId => {
                if (owner.sender.isDestroyed()) { controller.abort(); return }
                owner.sender.send(IPC.event.streamEvent, { ...payload, streamId: owner.streamId, ackId })
              }, signal) : undefined)
          }
        }
      } else {
        backgroundUtilitySupervisor.recordMainFallbackStream()
        recordNativeDiagnostic('engine-stream-main-fallback', {
          reason: backgroundUtilitySupervisor.isInCooldown() ? 'utility-cooldown' : 'utility-unavailable',
          path: normalizeEnginePath(boundInput.path).split('?')[0]
        })
        await engineHost.stream(routeId, boundInput.path, boundInput.body, controller.signal, boundInput.method, boundInput.query, boundInput.expectedEngine, 'general', boundInput.subagentProtocol,
          owner.acknowledgement ? (payload, signal) => owner.acknowledgement!.deliver(ackId => {
            if (owner.sender.isDestroyed()) { controller.abort(); return }
            owner.sender.send(IPC.event.streamEvent, { ...payload, streamId: owner.streamId, ackId })
          }, signal) : undefined)
      }
    } finally {
      streamRoutes.delete(routeId)
      streamResults.delete(routeId)
      // An aborted older request may finish after its replacement started.
      if (activeStreams.get(key) === owner) activeStreams.delete(key)
      cleanupStreamSenderDestroyHandler(event.sender.id)
    }
    return owner.rejection ? { ok: false, rejection: owner.rejection } : { ok: true }
  })

  ipcMain.handle(IPC.invoke.engineStreamAck, (event, streamId: unknown, ackId: unknown) => {
    assertTrustedRenderer(event, '引擎流式消费确认')
    if (typeof streamId !== 'string' || typeof ackId !== 'string') return { ok: false }
    const owner = activeStreams.get(engineStreamKey(event.sender.id, streamId))
    if (!owner) return { ok: false }
    if (owner.acknowledgement?.acknowledge(ackId)) return { ok: true }
    return { ok: backgroundUtilitySupervisor.acknowledgeStream(owner.routeId, ackId) }
  })

  ipcMain.handle(IPC.invoke.engineStreamAbort, (event, streamId: string) => {
    assertTrustedRenderer(event, '引擎流式请求取消')
    const key = engineStreamKey(event.sender.id, streamId)
    const owner = activeStreams.get(key)
    if (!owner) return { ok: false }
    streamRoutes.delete(owner.routeId)
    owner.controller.abort()
    activeStreams.delete(key)
    cleanupStreamSenderDestroyHandler(event.sender.id)
    return { ok: true }
  })

  ipcMain.handle(
    IPC.invoke.subagentWatchStart,
    async (event, input: { sessionId?: unknown; selectedRunId?: unknown; intervalMs?: unknown }) => {
      assertTrustedRenderer(event, '子代理后台轮询订阅')
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
      if (!sessionId || sessionId.length > 256) return { ok: false, delegated: false }
      const selectedRunId =
        typeof input?.selectedRunId === 'string' && input.selectedRunId.trim()
          ? input.selectedRunId.trim()
          : undefined
      const intervalMs =
        typeof input?.intervalMs === 'number' && Number.isFinite(input.intervalMs) && input.intervalMs >= 1000
          ? Math.trunc(input.intervalMs)
          : undefined
      const endpoint = await engineHost.prepareSubagentWatchEndpoint('general')
      if (!endpoint) return { ok: true, delegated: false }
      const delegated = backgroundUtilitySupervisor.startSubagentWatch(event.sender, {
        sessionId,
        selectedRunId,
        ...endpoint,
        intervalMs
      })
      return { ok: true, delegated }
    }
  )

  backgroundUtilitySupervisor.configureKvDir(join(app.getPath('userData'), 'utility-kv'))
  backgroundUtilitySupervisor.configureNextStepCachePath(
    join(app.getPath('userData'), 'next-step-recommendations.db')
  )

  ipcMain.handle(IPC.invoke.kvLoadAll, async (event) => {
    assertTrustedRenderer(event, '异步持久化状态读取')
    backgroundUtilitySupervisor.attachClient(event.sender)
    const entries = await backgroundUtilitySupervisor.loadAllKvEntries()
    return { ok: entries !== null, entries: entries ?? {} }
  })

  ipcMain.handle(IPC.invoke.kvFlush, async (event) => {
    assertTrustedRenderer(event, '异步持久化刷盘')
    const ok = await backgroundUtilitySupervisor.flushKvStore()
    return { ok }
  })

  ipcMain.handle(IPC.invoke.subagentWatchStop, (event, sessionId?: unknown) => {
    assertTrustedRenderer(event, '取消子代理后台轮询订阅')
    const normalized = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined
    backgroundUtilitySupervisor.stopSubagentWatch(event.sender.id, normalized)
    return { ok: true }
  })

  // ── 窗口控制（自绘标题栏）──
  // 无边框窗口没有系统按钮，最小化/最大化/关闭必须由渲染层显式调用。
  // 统一校验发起方为主工作台窗口主帧，并直接使用校验返回的窗口实例。
  ipcMain.handle(IPC.invoke.windowMinimize, (event) => {
    assertTrustedRenderer(event, '窗口最小化').minimize()
  })
  ipcMain.handle(IPC.invoke.windowToggleMaximize, (event) => {
    const win = assertTrustedRenderer(event, '窗口最大化切换')
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.handle(IPC.invoke.windowClose, (event) => {
    assertTrustedRenderer(event, '窗口关闭').close()
  })
  ipcMain.handle(IPC.invoke.windowIsMaximized, (event) =>
    assertTrustedRenderer(event, '读取窗口最大化状态').isMaximized()
  )
  ipcMain.handle(IPC.invoke.windowGetVisibility, event =>
    readWindowVisibility(assertTrustedRenderer(event, '窗口可见性读取')))
  ipcMain.handle(IPC.invoke.windowSetCompletionBadge, (event, value: unknown, appearance: unknown) => {
    const owner = assertTrustedRenderer(event, '任务栏完成标记更新')
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('任务栏完成标记无效')
    if (appearance !== 'dark' && appearance !== 'light') throw new Error('任务栏完成标记主题无效')
    updateTaskbarCompletionBadge(owner, value, appearance)
  })
  ipcMain.handle(IPC.invoke.windowSetRunningTaskCount, (event, count: unknown) => {
    const owner = assertTrustedRenderer(event, '运行中任务数同步')
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) throw new Error('运行中任务数无效')
    setRunningTaskCountForOwner(owner.webContents.id, count)
  })
  ipcMain.handle(IPC.invoke.windowSetIgnoreMenuShortcuts, (event, ignore: unknown) => {
    const owner = assertTrustedRenderer(event, '快捷键录制屏蔽切换')
    if (typeof ignore !== 'boolean') throw new Error('快捷键屏蔽参数无效')
    owner.webContents.setIgnoreMenuShortcuts(ignore)
  })
  ipcMain.handle(IPC.invoke.windowNotifyTask, (event, rawInput: unknown) => {
    const owner = assertTrustedRenderer(event, '桌面通知发送')
    if (!rawInput || typeof rawInput !== 'object') throw new Error('桌面通知参数无效')
    const input = rawInput as Record<string, unknown>
    const kind = input.kind
    const sessionId = input.sessionId
    const title = input.title
    const body = input.body
    const mode = input.mode
    if (
      (kind !== 'completed' && kind !== 'approval' && kind !== 'question') ||
      typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 ||
      typeof title !== 'string' || typeof body !== 'string' ||
      (mode !== undefined && mode !== 'unfocused' && mode !== 'always' && mode !== 'off')
    ) {
      throw new Error('桌面通知参数无效')
    }
    return showDesktopNotification(owner, {
      kind,
      sessionId,
      title,
      body,
      mode,
      silent: Boolean(input.silent)
    })
  })
  ipcMain.handle(IPC.invoke.windowStartFileDrag, (event, filePath: unknown) => {
    const owner = assertTrustedRenderer(event, '原生文件拖出')
    if (typeof filePath !== 'string' || !filePath || filePath.length > 4096) throw new Error('拖出文件路径无效')
    return startNativeFileDrag(owner.webContents, filePath)
  })

  ipcMain.handle(IPC.invoke.canvasBoardRead, (event, key: unknown, legacy: unknown) => {
    assertTrustedRenderer(event, '画布读取')
    if (typeof key !== 'string' || key.length > 256 || (legacy !== null && typeof legacy !== 'string')) throw new Error('画布标识无效')
    return canvasBoardStore.read(key, legacy)
  })
  ipcMain.handle(IPC.invoke.canvasBoardWrite, (event, key: unknown, serialized: unknown) => {
    assertTrustedRenderer(event, '画布保存')
    if (typeof key !== 'string' || key.length > 256 || typeof serialized !== 'string') throw new Error('画布内容无效')
    return canvasBoardStore.write(key, serialized)
  })
  ipcMain.handle(IPC.invoke.canvasBoardRemove, (event, key: unknown) => {
    assertTrustedRenderer(event, '画布删除')
    if (typeof key !== 'string' || key.length > 256) throw new Error('画布标识无效')
    return canvasBoardStore.remove(key)
  })

  const parseNextStepTarget = (raw: unknown): { engineScope: string; sessionId: string; answerKey: string } => {
    if (!raw || typeof raw !== 'object') throw new Error('下一步建议缓存目标无效')
    const { engineScope, sessionId, answerKey } = raw as Record<string, unknown>
    if (
      typeof engineScope !== 'string' || !engineScope || engineScope.length > 256 ||
      typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 ||
      typeof answerKey !== 'string' || !answerKey || answerKey.length > 256
    ) {
      throw new Error('下一步建议缓存目标无效')
    }
    return { engineScope, sessionId, answerKey }
  }

  ipcMain.handle(IPC.invoke.nextStepCacheRead, async (event, target: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存读取')
    const parsed = parseNextStepTarget(target)
    const delegated = await backgroundUtilitySupervisor.readNextStepCache(parsed)
    if (delegated !== null) return delegated
    return nextStepCacheStore.read(parsed)
  })
  ipcMain.handle(IPC.invoke.nextStepCacheWrite, (event, target: unknown, items: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存写入')
    if (!Array.isArray(items)) throw new Error('下一步建议缓存内容无效')
    const parsed = parseNextStepTarget(target)
    if (!backgroundUtilitySupervisor.writeNextStepCache(parsed, items)) {
      nextStepCacheStore.write(parsed, items)
    }
  })
  ipcMain.handle(IPC.invoke.nextStepCacheInvalidate, (event, target: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存失效')
    const parsed = parseNextStepTarget(target)
    if (!backgroundUtilitySupervisor.invalidateNextStepCache(parsed)) {
      nextStepCacheStore.invalidate(parsed)
    }
  })
  ipcMain.handle(IPC.invoke.nextStepCacheDeleteSession, (event, engineScope: unknown, sessionId: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存删除')
    if (
      typeof engineScope !== 'string' || !engineScope || engineScope.length > 256 ||
      typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
    ) {
      throw new Error('下一步建议缓存会话标识无效')
    }
    if (!backgroundUtilitySupervisor.deleteNextStepCacheSession(engineScope, sessionId)) {
      nextStepCacheStore.deleteSession(engineScope, sessionId)
    }
  })

  // ── 设置 ──
  handleTrusted(IPC.invoke.settingsGet, '读取设置', () => getSettings())
  ipcMain.handle(IPC.invoke.settingsUpdate, async (event, patch: Partial<AppSettings>) => {
    assertTrustedRenderer(event, '更新设置')
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置格式无效')
    // Keep connection settings and credentials out of the generic preferences writer.
    const saved = getSettings()
    const ordinary: Partial<AppSettings> = {}
    for (const key of Object.keys(saved) as (keyof AppSettings)[]) {
      if (Object.hasOwn(patch, key) && !connectionKeys.some(value => value === key)) Object.assign(ordinary, { [key]: patch[key] })
    }
    if (connectionKeys.some(key => Object.hasOwn(patch, key) && patch[key] !== saved[key])) {
      ensureNotActivatingRuntime()
      await applyEngineConnection(connectionInputForSettings(saved, patch))
    }
    const next = Object.keys(ordinary).length ? updateSettings(ordinary) : getSettings()
    if (ordinary.graphicsMode !== undefined || ordinary.visualEffects !== undefined) publishGraphicsSnapshot()
    return next
  })
  const remoteTokenStatus = (url = getSettings().remoteBaseUrl): RemoteTokenStatus => {
    if (typeof url !== 'string') throw new Error('服务地址必须是字符串')
    if (!url.trim()) return { configured: false, source: 'none' }
    const source = remoteInstanceTokenConfigured(url) ? 'stored' : getEnvironmentRemoteInstanceToken(url) ? 'environment' : 'none'
    return { configured: source !== 'none', source }
  }
  ipcMain.handle(IPC.invoke.settingsRemoteTokenStatus, (event, url?: string) => {
    assertTrustedRenderer(event, '实例令牌状态')
    return remoteTokenStatus(url)
  })
  ipcMain.handle(IPC.invoke.settingsRemoteAuthStatus, (event, url: string): RemoteAuthStatus => {
    assertTrustedRenderer(event, '用户认证状态')
    if (typeof url !== 'string') throw new Error('服务地址必须是字符串')
    return remoteAuthStatus(url)
  })
  // Older callers must follow the same validation and commit rules as the settings page.
  async function applySavedToken(token: string): Promise<RemoteTokenStatus> {
    ensureNotActivatingRuntime()
    const saved = getSettings()
    if (saved.engineMode !== 'remote' || !saved.remoteBaseUrl) throw new Error('请先选择要连接的服务。')
    await applyEngineConnection({ ...saved, instanceToken: token })
    return remoteTokenStatus(saved.remoteBaseUrl)
  }
  ipcMain.handle(IPC.invoke.settingsSetRemoteToken, (event, token: string) => {
    assertTrustedRenderer(event, '设置实例令牌')
    return applySavedToken(token)
  })
  ipcMain.handle(IPC.invoke.settingsClearRemoteToken, (event) => {
    assertTrustedRenderer(event, '清除实例令牌')
    return applySavedToken('')
  })
  ipcMain.handle(IPC.invoke.settingsSaveEngine, async (event, patch: Partial<AppSettings>, token?: string, auth?: RemoteAuthCredential | null) => {
    assertTrustedRenderer(event, '保存引擎连接')
    ensureNotActivatingRuntime()
    await applyEngineConnection({ ...connectionInputForSettings(getSettings(), patch), instanceToken: token, userCredential: auth })
    return getSettings()
  })

  // ── 文件系统 ──
  // 这些 handler 直接抛错：文件操作失败原因（不存在/无权限/越界）需要原样
  // 传到界面，包一层 result 信封反而会丢掉调用栈与错误类型。
  ipcMain.handle(IPC.invoke.fsPickFolder, async (event) => {
    // Parent the native dialog to the invoking window.  This is important for
    // Work's folder chip: an unowned Windows dialog can open behind Electron,
    // so clicking the chip appears to have no effect and the selected project
    // never reaches the Work composer.
    const owner = assertTrustedRenderer(event, '选择工作区文件夹')
    const folder = await fileService.pickFolder(owner)
    // 记住选择，下次启动可直接恢复并保持授权
    if (folder) updateSettings({ lastFolder: folder })
    return folder
  })
  ipcMain.handle(IPC.invoke.modelImportReadCatalog, (event, config: unknown, reference: unknown) => {
    assertTrustedRenderer(event, '导入模型清单')
    return readSelectedCodexCatalog(config, reference)
  })
  type PickedFile = NonNullable<Awaited<ReturnType<typeof fileService.pickFile>>>
  const pickedFileOwners = new WeakMap<WebContents, { generation: number; files: Map<string, PickedFile> }>()
  ipcMain.handle(IPC.invoke.fsPickFile, async (event, defaultPath?: unknown) => {
    const owner = assertTrustedRenderer(event, '打开本机文件')
    const sender = event.sender
    let state = pickedFileOwners.get(sender)
    if (!state) {
      const tracked = { generation: 0, files: new Map<string, PickedFile>() }
      const clear = (): void => { tracked.generation++; tracked.files.clear() }
      sender.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) clear() })
      sender.on('render-process-gone', clear)
      sender.once('destroyed', clear)
      pickedFileOwners.set(sender, tracked)
      state = tracked
    }
    const generation = state.generation
    const picked = await fileService.pickFile(owner, typeof defaultPath === 'string' ? defaultPath : undefined)
    assertTrustedRenderer(event, '打开本机文件')
    if (!picked || generation !== state.generation) return null
    if (state.files.size >= 2048) throw new Error('已打开过多本机文件，请先关闭不需要的标签')
    const token = randomUUID()
    state.files.set(token, picked)
    return { token, path: picked.path }
  })
  ipcMain.handle(IPC.invoke.fsReadPickedFile, async (event, token: unknown, purpose: unknown) => {
    assertTrustedRenderer(event, '读取已选本机文件')
    if (typeof token !== 'string' || (purpose !== 'preview' && purpose !== 'attachment')) throw new Error('本机文件引用无效')
    const files = pickedFileOwners.get(event.sender)?.files
    const picked = files?.get(token)
    if (!picked) throw new Error('本机文件引用已失效，请重新打开')
    const result = await fileService.readPickedFile(picked, purpose)
    assertTrustedRenderer(event, '读取已选本机文件')
    if (files?.get(token) !== picked) throw new Error('本机文件引用已失效，请重新打开')
    return result
  })
  ipcMain.handle(IPC.invoke.fsReleasePickedFile, (event, token: unknown) => {
    assertTrustedRenderer(event, '关闭本机文件')
    if (typeof token === 'string') pickedFileOwners.get(event.sender)?.files.delete(token)
  })
  handleTrusted(IPC.invoke.fsAllowRoot, '授权工作区目录', (_event, root: string) => fileService.allowRoot(root))
  handleTrusted(IPC.invoke.fsReadDir, '读取工作区目录', (_event, dir: string) => fileService.readDirectory(dir))
  handleTrusted(IPC.invoke.fsReadFile, '读取工作区文件', (_event, filePath: string) =>
    fileService.readFile(filePath)
  )
  ipcMain.handle(IPC.invoke.fsReadExternalFile, async (event, filePath: string) => {
    const assertLocalRecovery = (): void => {
      assertTrustedRenderer(event, '读取本机恢复文件')
      if (getSettings().engineMode === 'remote' || engineHost.getSnapshot().mode === 'remote') {
        throw new Error('远端引擎不能读取本机恢复文件')
      }
    }
    assertLocalRecovery()
    const result = await fileService.readExternalFile(filePath)
    assertLocalRecovery()
    return result
  })
  ipcMain.handle(IPC.invoke.fsWriteExternalFile, async (event, filePath: string, content: string) => {
    const assertLocalExternalWrite = (): void => {
      assertTrustedRenderer(event, '写入本机外部文件')
      if (getSettings().engineMode === 'remote' || engineHost.getSnapshot().mode === 'remote') {
        throw new Error('远端引擎不能编辑本机外部文件')
      }
    }
    assertLocalExternalWrite()
    const result = await fileService.writeExternalFile(filePath, content)
    assertLocalExternalWrite()
    return result
  })
  handleTrusted(IPC.invoke.fsWriteFile, '写入工作区文件', (_event, filePath: string, content: string) =>
    fileService.writeFile(filePath, content)
  )
  handleTrusted(IPC.invoke.fsCreateFile, '创建工作区文件', (_event, filePath: string) =>
    fileService.createFile(filePath)
  )
  handleTrusted(IPC.invoke.fsCreateFolder, '创建工作区目录', (_event, folderPath: string) =>
    fileService.createFolder(folderPath)
  )
  handleTrusted(IPC.invoke.fsRename, '重命名工作区路径', (_event, src: string, dest: string) =>
    fileService.renamePath(src, dest)
  )
  handleTrusted(IPC.invoke.fsCopy, '复制工作区路径', (_event, src: string, dest: string) =>
    fileService.copyPath(src, dest)
  )
  handleTrusted(IPC.invoke.clipboardWriteText, '写入剪贴板', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('剪贴板内容无效')
    clipboard.writeText(text)
  })
  handleTrusted(IPC.invoke.clipboardWriteImage, '写入剪贴板图片', (_event, bytes: unknown) => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('图片内容无效，无法复制到剪贴板')
    if (bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) throw new Error('图片过大，请改用“保存图片”后复制文件')
    // Preserve exact pixel dimensions on high-DPI displays instead of scaling as DIP.
    const image = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { scaleFactor: 1 })
    if (image.isEmpty()) throw new Error('图片内容无效，无法复制到剪贴板')
    clipboard.writeImage(image)
  })
  handleTrusted(IPC.invoke.fsTrash, '删除工作区路径', (_event, target: string) => fileService.trashPath(target))
  handleTrusted(IPC.invoke.fsStat, '读取工作区路径信息', (_event, target: string) => fileService.statPath(target))
  ipcMain.handle(IPC.invoke.fsReveal, async (event, target: unknown) => {
    const assertLocalWorkbench = (): void => {
      assertTrustedRenderer(event, '在文件资源管理器中显示')
      if (getSettings().engineMode === 'remote' || engineHost.getSnapshot().mode === 'remote') {
        throw new Error('远程工作区的文件无法在本机文件资源管理器中显示')
      }
    }
    assertLocalWorkbench()
    const localPath = await fileService.resolveRevealTarget(target)
    assertLocalWorkbench()
    shell.showItemInFolder(localPath)
  })
  ipcMain.handle(IPC.invoke.fsOpenInSystem, async (event, target: unknown) => {
    assertTrustedRenderer(event, '在系统中打开文件')
    const localPath = await fileService.resolveSystemOpenTarget(target)
    assertTrustedRenderer(event, '在系统中打开文件')
    const openError = await shell.openPath(localPath)
    if (openError) throw new Error(`在系统中打开失败：${openError}`)
  })
  const documentWatchers = new Map<number, () => void>()
  const watcherOwners = new Set<number>()
  handleTrusted(IPC.invoke.fsWatchDocuments, '监听工作区文档变化', (event, paths: string[]) => {
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) throw new Error('文件监听路径无效')
    const sender = event.sender
    const dispose = watchDocuments(paths, (changed) => {
      if (!sender.isDestroyed()) sender.send(IPC.event.fsDocumentsChanged, changed)
    })
    documentWatchers.get(sender.id)?.()
    documentWatchers.set(sender.id, dispose)
    if (!watcherOwners.has(sender.id)) {
      watcherOwners.add(sender.id)
      sender.once('destroyed', () => {
        documentWatchers.get(sender.id)?.()
        documentWatchers.delete(sender.id)
        watcherOwners.delete(sender.id)
      })
    }
  })
  handleTrusted(IPC.invoke.fsListAll, '列举工作区文件', (_event, root: string) => fileService.listAllFiles(root))
  handleTrusted(IPC.invoke.fsCopyIntoWorkspace, '复制文件到工作区', (_event, input: CopyIntoWorkspaceInput) =>
    fileService.copyIntoWorkspace(input)
  )

  // ── 版本控制（Git 面板）──
  // 全部走 { success, error?, errorCode? } 信封（见 shared/git-types.ts）：
  // git 操作失败是常态（冲突、网络、权限），渲染层需要按 errorCode 给用户出路，
  // 而不是靠解析抛错的文案。cwd 由服务层过工作区白名单校验。
  /** 包一层兜底：服务层漏出的异常（如路径越界）也归一成信封，不抛给渲染层 */
  const guard = <T extends GitResult>(run: () => Promise<T>): Promise<T> =>
    run().catch((error: unknown) => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
      ...repositoryFailureMetadata(error)
    }) as T)
  /** 所有 Git 通道先校验主窗口来源，再走 guard 错误信封 */
  const handleGit = <Args extends unknown[], T extends GitResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: Args) => Promise<T>
  ): void => handleTrusted(channel, 'Git 操作', (event, ...args: Args) => guard(() => handler(event, ...args)))

  handleGit(IPC.invoke.gitInit, (_e, cwd: string) => gitService.init(cwd))
  handleGit(IPC.invoke.gitStatus, (_e, cwd: string, options?: { mode?: 'complete' | 'tracked' }) => gitService.status(cwd, options))
  handleGit(IPC.invoke.gitLeaseStatus, async (_e, cwd: string) => ({ success: true, lease: await mainGitLeaseStatus(cwd) }))
  handleGit(IPC.invoke.gitRecoverLease, async (_e, cwd: string, generation: string) => ({ success: true, lease: await recoverMainGitLease(cwd, generation) }))
  handleGit(IPC.invoke.gitOutputList, async (_e, cwd?: string) => ({ success: true, entries: listGitOutput(cwd) }))
  handleGit(IPC.invoke.gitOutputClear, async (_e, cwd?: string) => { clearGitOutput(cwd); return { success: true } })
  handleGit(IPC.invoke.gitWatchStart, async (e, cwd: string) => {
    const safeCwd = assertAllowed(cwd)
    const subId = `wc:${e.sender.id}`
    const started = startDotGitWatch(safeCwd, subId, (changedCwd) => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC.event.gitRepoChanged, { cwd: changedCwd })
    })
    if (started) e.sender.once('destroyed', () => stopDotGitWatch(subId))
    return { success: started }
  })
  handleGit(IPC.invoke.gitWatchStop, async (e, cwd?: string) => {
    stopDotGitWatch(`wc:${e.sender.id}`, cwd ? assertAllowed(cwd) : undefined)
    return { success: true }
  })
  setGitAskpassPrompter((req) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.event.gitAskpassPrompt, req)
    } else {
      resolveGitAskpassReply(req.requestId, null)
    }
  })
  void ensureGitAskpass()
  handleGit(IPC.invoke.gitAskpassReply, async (_e, requestId: string, value: string | null) => ({
    success: resolveGitAskpassReply(requestId, value)
  }))
  handleGit(IPC.invoke.gitDiff, (_e, cwd: string, path: string, staged: boolean, base?: 'index' | 'head', includeContent?: boolean) =>
    gitService.diff(cwd, path, staged, base, includeContent)
  )
  handleGit(IPC.invoke.gitBranchInfo, (_e, cwd: string) => gitService.branchInfo(cwd))
  handleGit(IPC.invoke.gitStage, (_e, cwd: string, path: string) => gitService.stage(cwd, path))
  handleGit(IPC.invoke.gitUnstage, (_e, cwd: string, path: string) => gitService.unstage(cwd, path))
  handleGit(IPC.invoke.gitDiscardFile, (_e, cwd: string, path: string) =>
    gitService.discardFile(cwd, path)
  )
  handleGit(IPC.invoke.gitDiscardWorktree, (_e, cwd: string, path: string) =>
    gitService.discardWorktree(cwd, path)
  )
  handleGit(IPC.invoke.gitDiscardWorktreeFiles, (_e, cwd: string, paths: string[]) =>
    gitService.discardWorktreeFiles(cwd, paths)
  )
  handleGit(IPC.invoke.gitStageFiles, (_e, cwd: string, paths: string[]) =>
    gitService.stageFiles(cwd, paths)
  )
  handleGit(IPC.invoke.gitCheckIgnored, (_e, cwd: string, paths: string[]) =>
    gitService.checkIgnored(cwd, paths)
  )
  handleGit(IPC.invoke.gitUnstageFiles, (_e, cwd: string, paths: string[]) =>
    gitService.unstageFiles(cwd, paths)
  )
  handleGit(IPC.invoke.gitDiscardFiles, (_e, cwd: string, paths: string[]) =>
    gitService.discardFiles(cwd, paths)
  )
  handleGit(IPC.invoke.gitHeadFile, (_e, cwd: string, path: string) =>
    gitService.headFile(cwd, path)
  )
  handleGit(IPC.invoke.gitFetch, (_e, cwd: string) => gitService.fetchRemote(cwd))
  handleGit(IPC.invoke.gitPull, (_e, cwd: string) => gitService.pull(cwd))
  handleGit(IPC.invoke.gitPush, (_e, cwd: string) => gitService.push(cwd))
  handleGit(IPC.invoke.gitDivergence, (_e, cwd: string) => gitService.divergence(cwd))
  handleGit(IPC.invoke.gitPullMerge, (_e, cwd: string, remember: boolean) =>
    gitService.pullMerge(cwd, remember)
  )
  handleGit(IPC.invoke.gitPullRebaseChoice, (_e, cwd: string, remember: boolean) =>
    gitService.pullRebaseWithChoice(cwd, remember)
  )
  handleGit(IPC.invoke.gitAddSshKey, (_e, passphrase: string) => addSshKeyToAgent(passphrase))
  handleGit(IPC.invoke.gitBranches, (_e, cwd: string) => gitService.listBranches(cwd))
  handleGit(IPC.invoke.gitCheckout, (_e, cwd: string, branch: string) =>
    gitService.checkout(cwd, branch)
  )
  handleGit(IPC.invoke.gitCreateBranch, (_e, cwd: string, name: string, startPoint?: string) =>
    gitService.createBranch(cwd, name, startPoint)
  )
  handleGit(IPC.invoke.gitDiscardHunk, (_e, cwd: string, path: string, hunkId: string) =>
    gitService.discardHunk(cwd, path, hunkId)
  )
  handleGit(IPC.invoke.gitCommit, (_e, cwd: string, message: string) =>
    gitService.commit(cwd, message)
  )
  handleGit(IPC.invoke.gitStageAllAndCommit, (_e, cwd: string, message: string) =>
    gitService.stageAllAndCommit(cwd, message)
  )
  handleGit(IPC.invoke.gitHeadFileContent, (_e, cwd: string, path: string) =>
    gitService.getHeadFile(cwd, path)
  )
  handleGit(IPC.invoke.gitAppendGitignore, (_e, cwd: string, path: string) =>
    gitService.appendGitignore(cwd, path)
  )
  handleGit(IPC.invoke.gitSuggestMessage, (_e, cwd: string) =>
    gitService.suggestCommitMessage(cwd)
  )
  handleGit(IPC.invoke.gitCommitAmend, (_e, cwd: string) => gitService.commitAmend(cwd))
  handleGit(IPC.invoke.gitCommitAmendMessage, (_e, cwd: string, message: string) =>
    gitService.commitAmendWithMessage(cwd, message)
  )
  handleGit(IPC.invoke.gitUndoCommit, (_e, cwd: string) => gitService.undoCommit(cwd))
  handleGit(IPC.invoke.gitCommitEmpty, (_e, cwd: string, message: string) =>
    gitService.commitEmpty(cwd, message)
  )
  handleGit(IPC.invoke.gitSync, (_e, cwd: string) => gitService.sync(cwd))
  handleGit(IPC.invoke.gitPullRebase, (_e, cwd: string) => gitService.pullRebase(cwd))
  handleGit(IPC.invoke.gitPushForce, (_e, cwd: string) => gitService.pushForce(cwd))
  handleGit(IPC.invoke.gitPushTags, (_e, cwd: string) => gitService.pushTags(cwd))
  handleGit(IPC.invoke.gitPushTag, (_e, cwd: string, name: string) => gitService.pushTag(cwd, name))
  handleGit(IPC.invoke.gitPullFrom, (_e, cwd: string, remote: string, branch: string) =>
    gitService.pullFrom(cwd, remote, branch)
  )
  handleGit(IPC.invoke.gitPushTo, (_e, cwd: string, remote: string, branch?: string) =>
    gitService.pushTo(cwd, remote, branch)
  )
  handleGit(IPC.invoke.gitRemoteBranches, (_e, cwd: string) =>
    gitService.listRemoteBranches(cwd)
  )
  handleGit(IPC.invoke.gitDeleteRemoteBranch, (_e, cwd: string, remote: string, branch: string) =>
    gitService.deleteRemoteBranch(cwd, remote, branch)
  )
  handleGit(IPC.invoke.gitDeleteRemoteTag, (_e, cwd: string, name: string, remote?: string) =>
    gitService.deleteRemoteTag(cwd, name, remote)
  )
  handleGit(IPC.invoke.gitDeleteBranch, (_e, cwd: string, name: string, force?: boolean) =>
    gitService.deleteBranch(cwd, name, force)
  )
  handleGit(IPC.invoke.gitRenameBranch, (_e, cwd: string, oldName: string, newName: string) =>
    gitService.renameBranch(cwd, oldName, newName)
  )
  handleGit(IPC.invoke.gitPublishBranch, (_e, cwd: string) => gitService.publishBranch(cwd))
  handleGit(IPC.invoke.gitMerge, (_e, cwd: string, ref: string) => gitService.merge(cwd, ref))
  handleGit(IPC.invoke.gitMergeAbort, (_e, cwd: string) => gitService.mergeAbort(cwd))
  handleGit(IPC.invoke.gitRebase, (_e, cwd: string, ref: string) => gitService.rebase(cwd, ref))
  handleGit(IPC.invoke.gitRebaseAbort, (_e, cwd: string) => gitService.rebaseAbort(cwd))
  handleGit(IPC.invoke.gitCherryPick, (_e, cwd: string, hash: string) =>
    gitService.cherryPick(cwd, hash)
  )
  handleGit(IPC.invoke.gitCherryPickAbort, (_e, cwd: string) => gitService.cherryPickAbort(cwd))
  handleGit(IPC.invoke.gitRevertCommit, (_e, cwd: string, hash: string) =>
    gitService.revertCommit(cwd, hash)
  )
  handleGit(IPC.invoke.gitRemotes, (_e, cwd: string) => gitService.listRemotes(cwd))
  handleGit(IPC.invoke.gitAddRemote, (_e, cwd: string, name: string, url: string) =>
    gitService.addRemote(cwd, name, url)
  )
  handleGit(IPC.invoke.gitRemoveRemote, (_e, cwd: string, name: string) =>
    gitService.removeRemote(cwd, name)
  )
  // 克隆：invoke 挂起至结束，期间进度经 event.sender 定向推回发起窗口
  handleTrusted(IPC.invoke.gitClone, 'Git 克隆', (event, options: GitCloneOptions) =>
    cloneRepository(options, (payload) => {
      if (!event.sender.isDestroyed()) {
        try {
          event.sender.send(IPC.event.gitCloneProgress, payload)
        } catch {
          // 发送失败（窗口销毁中）不影响克隆本身
        }
      }
    })
  )
  handleTrusted(IPC.invoke.gitCloneCancel, '取消 Git 克隆', (_e, cloneId: string) => cancelClone(cloneId))
  handleGit(IPC.invoke.gitStashList, (_e, cwd: string) => gitService.listStashes(cwd))
  handleGit(IPC.invoke.gitStashPush, (_e, cwd: string, message?: string, includeUntracked?: boolean) =>
    gitService.stashPush(cwd, message, includeUntracked)
  )
  handleGit(IPC.invoke.gitStashPushStaged, (_e, cwd: string, message?: string) =>
    gitService.stashPushStaged(cwd, message)
  )
  handleGit(IPC.invoke.gitStashPop, (_e, cwd: string, index?: number) =>
    gitService.stashPop(cwd, index)
  )
  handleGit(IPC.invoke.gitStashApply, (_e, cwd: string, index?: number) =>
    gitService.stashApply(cwd, index)
  )
  handleGit(IPC.invoke.gitStashDrop, (_e, cwd: string, index: number) =>
    gitService.stashDrop(cwd, index)
  )
  handleGit(IPC.invoke.gitStashDropBatch, (_e, cwd: string, indexes: number[]) =>
    gitService.stashDropBatch(cwd, indexes)
  )
  handleGit(IPC.invoke.gitStashClear, (_e, cwd: string) => gitService.stashClear(cwd))
  handleGit(IPC.invoke.gitStashShow, (_e, cwd: string, index: number) =>
    gitService.stashShow(cwd, index)
  )
  handleGit(IPC.invoke.gitStashShowFiles, (_e, cwd: string, index: number) =>
    gitService.stashShowFiles(cwd, index)
  )
  handleGit(IPC.invoke.gitTags, (_e, cwd: string) => gitService.listTags(cwd))
  handleGit(IPC.invoke.gitCreateTag, (_e, cwd: string, name: string, message?: string) =>
    gitService.createTag(cwd, name, message)
  )
  handleGit(IPC.invoke.gitDeleteTag, (_e, cwd: string, name: string) =>
    gitService.deleteTag(cwd, name)
  )
  handleGit(IPC.invoke.gitLog, (_e, cwd: string, limit?: number, skip?: number, query?: GitLogQuery) =>
    gitService.log(cwd, limit, skip, query)
  )
  handleGit(IPC.invoke.gitIncoming, (_e, cwd: string, limit?: number) =>
    gitService.incomingLog(cwd, limit)
  )
  handleGit(IPC.invoke.gitCommitShow, (_e, cwd: string, hash: string) =>
    gitService.commitShow(cwd, hash)
  )
  handleGit(IPC.invoke.gitShowCommitFile, (_e, cwd: string, hash: string, path: string) =>
    gitService.showCommitFile(cwd, hash, path)
  )
  handleGit(IPC.invoke.gitCompareBranch, (_e, cwd: string, baseRef: string) =>
    gitService.compareBranch(cwd, baseRef)
  )
  handleGit(IPC.invoke.gitFileHistory, (_e, cwd: string, path: string, limit?: number, cursor?: string) =>
    gitService.fileHistory(cwd, path, limit, cursor)
  )
  handleGit(IPC.invoke.gitBlame, (_e, cwd: string, path: string) => gitService.blame(cwd, path))
  handleGit(IPC.invoke.gitUserName, (_e, cwd: string) => gitService.getUserName(cwd))
  handleGit(IPC.invoke.gitListAuthors, (_e, cwd: string) => gitService.listAuthors(cwd))
  handleGit(IPC.invoke.gitConflictAuthors, (_e, cwd: string, path: string, incomingRef?: string) =>
    gitService.conflictAuthors(cwd, path, incomingRef)
  )
  handleGit(IPC.invoke.gitWorktreeList, (_e, cwd: string) => gitService.listWorktrees(cwd))
  handleGit(IPC.invoke.gitWorktreeAdd, (_e, cwd: string, options: GitWorktreeAddOptions) =>
    gitService.addWorktree(cwd, options)
  )
  handleGit(
    IPC.invoke.gitWorktreeRemove,
    (_e, cwd: string, worktreePath: string, options?: GitWorktreeRemoveOptions) =>
      gitService.removeWorktree(cwd, worktreePath, options)
  )
  handleGit(IPC.invoke.gitWorktreeLock, (_e, cwd: string, worktreePath: string, reason?: string) =>
    gitService.lockWorktree(cwd, worktreePath, reason)
  )
  handleGit(IPC.invoke.gitWorktreeUnlock, (_e, cwd: string, worktreePath: string) =>
    gitService.unlockWorktree(cwd, worktreePath)
  )
  handleGit(IPC.invoke.gitWorktreePrune, (_e, cwd: string) => gitService.pruneWorktrees(cwd))

  // ── 全局搜索 ──
  // 排除表由渲染层随选项一起传来（主进程不读设置，保持无状态）：
  // 渲染层手上有最新的 settings，改完设置立刻生效，无需等主进程缓存刷新。
  handleTrusted(
    IPC.invoke.searchQuery,
    '工作区全局搜索',
    async (_event, root: string, query: string, options?: SearchOptions, excludes?: FilesExclude) => {
      const safeRoot = fileService.assertAllowed(root)
      const resolvedOptions: SearchOptions = options ?? {
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
        include: '',
        exclude: ''
      }
      const resolvedExcludes: FilesExclude = excludes ?? {}
      const utilityPromise = backgroundUtilitySupervisor.searchWorkspace(
        safeRoot,
        query,
        resolvedOptions,
        resolvedExcludes,
        await resolveSearchToolsForUtilityAsync()
      )
      if (utilityPromise) {
        try {
          return await utilityPromise
        } catch {
          // Transparently fall back to main-process search if utility exited or timed out.
        }
      }
      return searchWorkspace(safeRoot, query, resolvedOptions, resolvedExcludes)
    }
  )
  handleTrusted(
    IPC.invoke.searchReplace,
    '工作区全局替换',
    (
      _event,
      root: string,
      query: string,
      options: SearchOptions,
      replaceText: string,
      excludes?: FilesExclude
    ) => replaceWorkspace(root, query, options, replaceText, excludes)
  )
  handleTrusted(
    IPC.invoke.searchReplacePreview,
    '工作区替换预览',
    async (
      _event,
      root: string,
      query: string,
      options: SearchOptions,
      replaceText: string,
      excludes?: FilesExclude
    ) => {
      const safeRoot = fileService.assertAllowed(root)
      const resolvedExcludes: FilesExclude = excludes ?? {}
      const utilityPromise = backgroundUtilitySupervisor.previewReplaceWorkspace(
        safeRoot,
        query,
        options,
        replaceText,
        resolvedExcludes,
        await resolveSearchToolsForUtilityAsync()
      )
      if (utilityPromise) {
        try {
          return await utilityPromise
        } catch {
          // Transparently fall back to main-process preview if utility exited or timed out.
        }
      }
      return previewReplaceWorkspace(safeRoot, query, options, replaceText, resolvedExcludes)
    }
  )

  // ── 终端（node-pty，多实例按 id 路由）──
  // 数据回发绑定到发起窗口：单窗口应用下等价于全局广播，但语义上更准确。
  // 高频输出按发起窗口走 16ms 合帧背压，退出/关闭前先同步冲刷确保不丢尾字节。
  const terminalCoalescers = new Map<number, TerminalOutputCoalescer>()
  const terminalCoalescerFor = (sender: WebContents): TerminalOutputCoalescer => {
    const existing = terminalCoalescers.get(sender.id)
    if (existing) return existing
    const created = new TerminalOutputCoalescer({
      emit: (id, chunk) => {
        if (!sender.isDestroyed()) sender.send(IPC.event.terminalData, { id, chunk })
      }
    })
    terminalCoalescers.set(sender.id, created)
    sender.once('destroyed', () => {
      created.dispose()
      if (terminalCoalescers.get(sender.id) === created) terminalCoalescers.delete(sender.id)
    })
    return created
  }

  handleTrusted(IPC.invoke.terminalCreate, '创建终端', async (event, input: TerminalCreateInput) => {
    const sender = event.sender
    const coalescer = terminalCoalescerFor(sender)
    if (engineHost.getSnapshot().mode === 'remote') {
      await engineHost.prepareRequestHeaders()
      return remoteTerminalService.create(input, {
        onData: (id, chunk) => { coalescer.push(id, chunk) },
        onExit: (info) => {
          coalescer.flush(info.id)
          if (!sender.isDestroyed()) sender.send(IPC.event.terminalExit, info)
        }
      })
    }
    return createTerminal(
      input,
      (id, chunk) => {
        coalescer.push(id, chunk)
      },
      (info) => {
        coalescer.flush(info.id)
        if (!sender.isDestroyed()) sender.send(IPC.event.terminalExit, info)
      }
    )
  })
  handleTrusted(IPC.invoke.terminalWrite, '写入终端', (_event, id: string, data: string) => {
    if (remoteTerminalService.owns(id)) return remoteTerminalService.write(id, data)
    return writeTerminal(id, data)
  })
  handleTrusted(IPC.invoke.terminalResize, '调整终端尺寸', (_event, id: string, cols: number, rows: number) => {
    if (remoteTerminalService.owns(id)) return remoteTerminalService.resize(id, cols, rows)
    return resizeTerminal(id, cols, rows)
  })
  handleTrusted(IPC.invoke.terminalDispose, '关闭终端', (event, id: string) => {
    terminalCoalescers.get(event.sender.id)?.drop(id)
    if (remoteTerminalService.owns(id)) return remoteTerminalService.dispose(id)
    return disposeTerminal(id)
  })
  handleTrusted(IPC.invoke.terminalReconnect, '重连终端', async (_event, id: string) => {
    if (!remoteTerminalService.owns(id)) throw new Error('此终端无法恢复连接，请重新启动终端')
    await engineHost.prepareRequestHeaders()
    return remoteTerminalService.reconnect(id)
  })

  // ── TS 语言服务（typescript-language-server，单实例）──
  // 与引擎 SSE 同款双向长连接：渲染进程发 JSON-RPC 经 lsp:send 进 stdin，
  // stdout 解帧后经 lsp:message 广播回来。LSP 只有一个服务器进程，
  // 无需 streamId 路由 —— 所有窗口共享同一份诊断。
  handleTrusted(IPC.invoke.lspStart, '启动语言服务', (_event, input: LspStartInput) => {
    try {
      // Dev uses the installed dependency. Packaged builds ship typescript-language-server
      // under resources/toolchains (or fall back to the runtime's node_modules for legacy installs).
      let entry: string
      let nodePath: string | undefined
      let tsserverFallbackPath: string | undefined
      if (app.isPackaged) {
        const runtime = resolveRuntime()
        const decoupledTls = resolveBundledTlsEntry()
        const runtimeTls = runtime ? join(runtime.root, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs') : ''
        entry = decoupledTls ?? runtimeTls
        nodePath = runtime?.nodePath ?? resolveBundledToolchainNode() ?? undefined
        if (!entry) throw new Error('配套 TypeScript 语言服务不存在，无法启动语言服务')
        if (runtime) {
          const candidateTsserver = join(runtime.root, 'node_modules', 'typescript', 'lib', 'tsserver.js')
          if (existsSync(candidateTsserver)) tsserverFallbackPath = candidateTsserver
        }
      } else {
        entry = input.serverEntry || require.resolve('typescript-language-server/lib/cli.mjs')
        nodePath = input.nodePath
      }
      if (!existsSync(entry)) throw new Error(`TypeScript 语言服务入口不存在：${entry}`)
      lspServer.startLsp(entry, {
        onMessage: (message: LspMessage) => broadcast(IPC.event.lspMessage, message),
        onExit: (info) => broadcast(IPC.event.lspExit, info)
      }, nodePath)
      return tsserverFallbackPath ? { ok: true, tsserverFallbackPath } : { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  handleTrusted(IPC.invoke.lspStop, '停止语言服务', () => {
    lspServer.stopLsp()
    return { ok: true }
  })
  handleTrusted(IPC.invoke.lspSend, '发送语言服务消息', (_event, message: LspMessage) => {
    return { ok: lspServer.sendToLsp(message) }
  })
}

/** 应用退出时中止所有流，避免 reader 悬挂 */
export function abortAllStreams(): void {
  for (const owner of activeStreams.values()) owner.controller.abort()
  activeStreams.clear()
  streamRoutes.clear()
  for (const { sender, listener } of streamSenderDestroyHandlers.values()) sender.removeListener('destroyed', listener)
  streamSenderDestroyHandlers.clear()
}

/** 应用退出时停掉语言服务进程 */
export function disposeLsp(): void {
  lspServer.stopLsp()
}
