/**
 * IPC 通道注册
 *
 * 通道刻意保持少而稳定：生命周期走具名通道，业务数据走一个通用 request 通道。
 * 这样后续接入 workspace / terminal / lsp 等路由时无需新增 IPC 协议。
 *
 * 流式对话例外：SSE 需要主进程持续推送，用 start/abort + 事件通道实现。
 */
import { app, dialog, ipcMain, shell, webContents, BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { IPC } from '../shared/ipc'
import { readWindowVisibility } from './window-visibility'
import { updateTaskbarCompletionBadge } from './window-taskbar'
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
import { authorizeMediaAsset, saveMediaAsset } from './engine/media-stream'
import { cancelFfmpegInstall, installManagedFfmpeg, pickFfmpegDirectory } from './engine/ffmpeg-installer'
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
import { remoteTerminalService } from './terminal/remote-terminal'
import { replaceWorkspace, searchWorkspace, previewReplaceWorkspace } from './search/search-service'
import { getSettings, updateSettings } from './settings-store'
import { getGraphicsSnapshot, onGraphicsChanged, publishGraphicsSnapshot, resetGraphicsRecovery } from './graphics'
import type { AppSettings, RemoteAuthCredential, RemoteAuthStatus, RemoteTokenStatus } from '../shared/ipc'
import type { GitCloneOptions, GitLogQuery, GitResult } from '../shared/git-types'
import { addSshKeyToAgent } from './git/ssh-agent'
import { cancelClone, cloneRepository } from './git/git-clone'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { assertLocalRuntimeAvailable, resolveBundledTlsEntry, resolveBundledToolchainNode, resolveRuntime } from './engine/runtime'
import { getEnvironmentRemoteInstanceToken, remoteInstanceTokenConfigured } from './engine/remote-token'
import { applyEngineConnection, applyServiceCredential, getServiceCredentialContext, assertEngineConnectionAvailable, cancelPendingEngineConnection, stopEngineConnection, connectionKeys, connectionInputForSettings } from './engine/connection'
import { remoteAuthStatus } from './engine/remote-auth'
import { importLocalRuntime } from './engine/import-local-runtime'
import { canImportLocalRuntime } from './engine/runtime-import-support'
import { getActiveRuntimeId, listLocalRuntimes, removeLocalRuntime, setActiveRuntimeId } from './engine/local-runtime-store'
import type { EngineImportProgress, EngineRuntimeCatalog } from '../shared/engine-import'
import { assertTrustedRenderer } from './ipc-security'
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
  ipcMain.handle(IPC.invoke.graphicsGetSnapshot, getGraphicsSnapshot)
  ipcMain.handle(IPC.invoke.graphicsResetRecovery, resetGraphicsRecovery)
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
  // before-quit can be prevented for asynchronous cleanup. Keep capturing until
  // will-quit, and flush again on the eventual quit while windows still exist.
  app.on('before-quit', logBatches.flush)
  app.once('will-quit', () => {
    app.removeListener('before-quit', logBatches.flush)
    unsubscribeLogs()
    logBatches.dispose()
  })
  engineHost.on('snapshot', (snapshot: EngineSnapshot) => {
    if (snapshot.phase === 'idle' || snapshot.phase === 'error') logBatches.flush()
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
      await engineHost.stream(routeId, boundInput.path, boundInput.body, controller.signal, boundInput.method, boundInput.query, boundInput.expectedEngine, boundInput.toolProfile, boundInput.subagentProtocol,
        owner.acknowledgement ? (payload, signal) => owner.acknowledgement!.deliver(ackId => {
          if (owner.sender.isDestroyed()) { controller.abort(); return }
          owner.sender.send(IPC.event.streamEvent, { ...payload, streamId: owner.streamId, ackId })
        }, signal) : undefined)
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
    return { ok: owner?.acknowledgement?.acknowledge(ackId) ?? false }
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

  // ── 窗口控制（自绘标题栏）──
  // 无边框窗口没有系统按钮，最小化/最大化/关闭必须由渲染层显式调用。
  // 统一从 sender 反查窗口，避免依赖「当前主窗口」这类全局状态。
  const windowOf = (event: IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(event.sender)

  ipcMain.handle(IPC.invoke.windowMinimize, (event) => {
    windowOf(event)?.minimize()
  })
  ipcMain.handle(IPC.invoke.windowToggleMaximize, (event) => {
    const win = windowOf(event)
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  ipcMain.handle(IPC.invoke.windowClose, (event) => {
    windowOf(event)?.close()
  })
  ipcMain.handle(IPC.invoke.windowIsMaximized, (event) => windowOf(event)?.isMaximized() ?? false)
  ipcMain.handle(IPC.invoke.windowGetVisibility, event =>
    readWindowVisibility(assertTrustedRenderer(event, '窗口可见性读取')))
  ipcMain.handle(IPC.invoke.windowSetCompletionBadge, (event, value: unknown, appearance: unknown) => {
    const owner = assertTrustedRenderer(event, '任务栏完成标记更新')
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('任务栏完成标记无效')
    if (appearance !== 'dark' && appearance !== 'light') throw new Error('任务栏完成标记主题无效')
    updateTaskbarCompletionBadge(owner, value, appearance)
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

  ipcMain.handle(IPC.invoke.nextStepCacheRead, (event, target: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存读取')
    return nextStepCacheStore.read(parseNextStepTarget(target))
  })
  ipcMain.handle(IPC.invoke.nextStepCacheWrite, (event, target: unknown, items: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存写入')
    if (!Array.isArray(items)) throw new Error('下一步建议缓存内容无效')
    nextStepCacheStore.write(parseNextStepTarget(target), items)
  })
  ipcMain.handle(IPC.invoke.nextStepCacheInvalidate, (event, target: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存失效')
    nextStepCacheStore.invalidate(parseNextStepTarget(target))
  })
  ipcMain.handle(IPC.invoke.nextStepCacheDeleteSession, (event, engineScope: unknown, sessionId: unknown) => {
    assertTrustedRenderer(event, '下一步建议缓存删除')
    if (
      typeof engineScope !== 'string' || !engineScope || engineScope.length > 256 ||
      typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
    ) {
      throw new Error('下一步建议缓存会话标识无效')
    }
    nextStepCacheStore.deleteSession(engineScope, sessionId)
  })

  // ── 设置 ──
  ipcMain.handle(IPC.invoke.settingsGet, () => getSettings())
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
    const owner = BrowserWindow.fromWebContents(event.sender)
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
  ipcMain.handle(IPC.invoke.fsPickFile, async event => {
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
    const picked = await fileService.pickFile(owner)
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
  ipcMain.handle(IPC.invoke.fsAllowRoot, (_event, root: string) => fileService.allowRoot(root))
  ipcMain.handle(IPC.invoke.fsReadDir, (_event, dir: string) => fileService.readDirectory(dir))
  ipcMain.handle(IPC.invoke.fsReadFile, (_event, filePath: string) =>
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
  ipcMain.handle(IPC.invoke.fsWriteFile, (_event, filePath: string, content: string) =>
    fileService.writeFile(filePath, content)
  )
  ipcMain.handle(IPC.invoke.fsCreateFile, (_event, filePath: string) =>
    fileService.createFile(filePath)
  )
  ipcMain.handle(IPC.invoke.fsCreateFolder, (_event, folderPath: string) =>
    fileService.createFolder(folderPath)
  )
  ipcMain.handle(IPC.invoke.fsRename, (_event, src: string, dest: string) =>
    fileService.renamePath(src, dest)
  )
  ipcMain.handle(IPC.invoke.fsCopy, (_event, src: string, dest: string) =>
    fileService.copyPath(src, dest)
  )
  ipcMain.handle(IPC.invoke.fsTrash, (_event, target: string) => fileService.trashPath(target))
  ipcMain.handle(IPC.invoke.fsStat, (_event, target: string) => fileService.statPath(target))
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
  const documentWatchers = new Map<number, () => void>()
  const watcherOwners = new Set<number>()
  ipcMain.handle(IPC.invoke.fsWatchDocuments, (event, paths: string[]) => {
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
  ipcMain.handle(IPC.invoke.fsListAll, (_event, root: string) => fileService.listAllFiles(root))
  ipcMain.handle(IPC.invoke.fsCopyIntoWorkspace, (_event, input: CopyIntoWorkspaceInput) =>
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

  ipcMain.handle(IPC.invoke.gitInit, (_e, cwd: string) => guard(() => gitService.init(cwd)))
  ipcMain.handle(IPC.invoke.gitStatus, (_e, cwd: string) => guard(() => gitService.status(cwd)))
  ipcMain.handle(IPC.invoke.gitLeaseStatus, (_e, cwd: string) => guard(async () => ({success:true,lease:await mainGitLeaseStatus(cwd)})))
  ipcMain.handle(IPC.invoke.gitRecoverLease, (_e, cwd: string, generation: string) => guard(async () => ({success:true,lease:await recoverMainGitLease(cwd,generation)})))
  ipcMain.handle(IPC.invoke.gitOutputList, (_e, cwd?: string) => guard(async () => ({ success: true, entries: listGitOutput(cwd) })))
  ipcMain.handle(IPC.invoke.gitOutputClear, (_e, cwd?: string) => guard(async () => { clearGitOutput(cwd); return { success: true } }))
  ipcMain.handle(IPC.invoke.gitWatchStart, (e, cwd: string) => guard(async () => {
    const safeCwd = assertAllowed(cwd)
    const subId = `wc:${e.sender.id}`
    const started = startDotGitWatch(safeCwd, subId, (changedCwd) => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC.event.gitRepoChanged, { cwd: changedCwd })
    })
    if (started) e.sender.once('destroyed', () => stopDotGitWatch(subId))
    return { success: started }
  }))
  ipcMain.handle(IPC.invoke.gitWatchStop, (e, cwd?: string) => guard(async () => {
    stopDotGitWatch(`wc:${e.sender.id}`, cwd ? assertAllowed(cwd) : undefined)
    return { success: true }
  }))
  setGitAskpassPrompter((req) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.event.gitAskpassPrompt, req)
    } else {
      resolveGitAskpassReply(req.requestId, null)
    }
  })
  void ensureGitAskpass()
  ipcMain.handle(IPC.invoke.gitAskpassReply, (_e, requestId: string, value: string | null) => guard(async () => ({
    success: resolveGitAskpassReply(requestId, value)
  })))
  ipcMain.handle(IPC.invoke.gitDiff, (_e, cwd: string, path: string, staged: boolean, base?: 'index' | 'head', includeContent?: boolean) =>
    guard(() => gitService.diff(cwd, path, staged, base, includeContent))
  )
  ipcMain.handle(IPC.invoke.gitBranchInfo, (_e, cwd: string) => guard(() => gitService.branchInfo(cwd)))
  ipcMain.handle(IPC.invoke.gitStage, (_e, cwd: string, path: string) => guard(() => gitService.stage(cwd, path)))
  ipcMain.handle(IPC.invoke.gitUnstage, (_e, cwd: string, path: string) => guard(() => gitService.unstage(cwd, path)))
  ipcMain.handle(IPC.invoke.gitDiscardFile, (_e, cwd: string, path: string) =>
    guard(() => gitService.discardFile(cwd, path))
  )
  ipcMain.handle(IPC.invoke.gitDiscardWorktree, (_e, cwd: string, path: string) =>
    guard(() => gitService.discardWorktree(cwd, path))
  )
  ipcMain.handle(IPC.invoke.gitDiscardWorktreeFiles, (_e, cwd: string, paths: string[]) =>
    guard(() => gitService.discardWorktreeFiles(cwd, paths))
  )
  ipcMain.handle(IPC.invoke.gitStageFiles, (_e, cwd: string, paths: string[]) =>
    guard(() => gitService.stageFiles(cwd, paths))
  )
  ipcMain.handle(IPC.invoke.gitCheckIgnored, (_e, cwd: string, paths: string[]) =>
    guard(() => gitService.checkIgnored(cwd, paths))
  )
  ipcMain.handle(IPC.invoke.gitUnstageFiles, (_e, cwd: string, paths: string[]) =>
    guard(() => gitService.unstageFiles(cwd, paths))
  )
  ipcMain.handle(IPC.invoke.gitDiscardFiles, (_e, cwd: string, paths: string[]) =>
    guard(() => gitService.discardFiles(cwd, paths))
  )
  ipcMain.handle(IPC.invoke.gitHeadFile, (_e, cwd: string, path: string) =>
    guard(() => gitService.headFile(cwd, path))
  )
  ipcMain.handle(IPC.invoke.gitFetch, (_e, cwd: string) => guard(() => gitService.fetchRemote(cwd)))
  ipcMain.handle(IPC.invoke.gitPull, (_e, cwd: string) => guard(() => gitService.pull(cwd)))
  ipcMain.handle(IPC.invoke.gitPush, (_e, cwd: string) => guard(() => gitService.push(cwd)))
  ipcMain.handle(IPC.invoke.gitDivergence, (_e, cwd: string) => guard(() => gitService.divergence(cwd)))
  ipcMain.handle(IPC.invoke.gitPullMerge, (_e, cwd: string, remember: boolean) =>
    guard(() => gitService.pullMerge(cwd, remember))
  )
  ipcMain.handle(IPC.invoke.gitPullRebaseChoice, (_e, cwd: string, remember: boolean) =>
    guard(() => gitService.pullRebaseWithChoice(cwd, remember))
  )
  ipcMain.handle(IPC.invoke.gitAddSshKey, (_e, passphrase: string) => guard(() => addSshKeyToAgent(passphrase)))
  ipcMain.handle(IPC.invoke.gitBranches, (_e, cwd: string) => guard(() => gitService.listBranches(cwd)))
  ipcMain.handle(IPC.invoke.gitCheckout, (_e, cwd: string, branch: string) =>
    guard(() => gitService.checkout(cwd, branch))
  )
  ipcMain.handle(IPC.invoke.gitCreateBranch, (_e, cwd: string, name: string, startPoint?: string) =>
    guard(() => gitService.createBranch(cwd, name, startPoint))
  )
  ipcMain.handle(IPC.invoke.gitDiscardHunk, (_e, cwd: string, path: string, hunkId: string) =>
    guard(() => gitService.discardHunk(cwd, path, hunkId))
  )
  ipcMain.handle(IPC.invoke.gitCommit, (_e, cwd: string, message: string) =>
    guard(() => gitService.commit(cwd, message))
  )
  ipcMain.handle(IPC.invoke.gitStageAllAndCommit, (_e, cwd: string, message: string) =>
    guard(() => gitService.stageAllAndCommit(cwd, message))
  )
  ipcMain.handle(IPC.invoke.gitHeadFileContent, (_e, cwd: string, path: string) =>
    guard(() => gitService.getHeadFile(cwd, path))
  )
  ipcMain.handle(IPC.invoke.gitAppendGitignore, (_e, cwd: string, path: string) =>
    guard(() => gitService.appendGitignore(cwd, path))
  )
  ipcMain.handle(IPC.invoke.gitSuggestMessage, (_e, cwd: string) =>
    guard(() => gitService.suggestCommitMessage(cwd))
  )
  ipcMain.handle(IPC.invoke.gitCommitAmend, (_e, cwd: string) => guard(() => gitService.commitAmend(cwd)))
  ipcMain.handle(IPC.invoke.gitCommitAmendMessage, (_e, cwd: string, message: string) =>
    guard(() => gitService.commitAmendWithMessage(cwd, message))
  )
  ipcMain.handle(IPC.invoke.gitUndoCommit, (_e, cwd: string) => guard(() => gitService.undoCommit(cwd)))
  ipcMain.handle(IPC.invoke.gitCommitEmpty, (_e, cwd: string, message: string) =>
    guard(() => gitService.commitEmpty(cwd, message))
  )
  ipcMain.handle(IPC.invoke.gitSync, (_e, cwd: string) => guard(() => gitService.sync(cwd)))
  ipcMain.handle(IPC.invoke.gitPullRebase, (_e, cwd: string) => guard(() => gitService.pullRebase(cwd)))
  ipcMain.handle(IPC.invoke.gitPushForce, (_e, cwd: string) => guard(() => gitService.pushForce(cwd)))
  ipcMain.handle(IPC.invoke.gitPushTags, (_e, cwd: string) => guard(() => gitService.pushTags(cwd)))
  ipcMain.handle(IPC.invoke.gitPushTag, (_e, cwd: string, name: string) => guard(() => gitService.pushTag(cwd, name)))
  ipcMain.handle(IPC.invoke.gitPullFrom, (_e, cwd: string, remote: string, branch: string) =>
    guard(() => gitService.pullFrom(cwd, remote, branch))
  )
  ipcMain.handle(IPC.invoke.gitPushTo, (_e, cwd: string, remote: string, branch?: string) =>
    guard(() => gitService.pushTo(cwd, remote, branch))
  )
  ipcMain.handle(IPC.invoke.gitRemoteBranches, (_e, cwd: string) =>
    guard(() => gitService.listRemoteBranches(cwd))
  )
  ipcMain.handle(IPC.invoke.gitDeleteRemoteBranch, (_e, cwd: string, remote: string, branch: string) =>
    guard(() => gitService.deleteRemoteBranch(cwd, remote, branch))
  )
  ipcMain.handle(IPC.invoke.gitDeleteRemoteTag, (_e, cwd: string, name: string, remote?: string) =>
    guard(() => gitService.deleteRemoteTag(cwd, name, remote))
  )
  ipcMain.handle(IPC.invoke.gitDeleteBranch, (_e, cwd: string, name: string, force?: boolean) =>
    guard(() => gitService.deleteBranch(cwd, name, force))
  )
  ipcMain.handle(IPC.invoke.gitRenameBranch, (_e, cwd: string, oldName: string, newName: string) =>
    guard(() => gitService.renameBranch(cwd, oldName, newName))
  )
  ipcMain.handle(IPC.invoke.gitPublishBranch, (_e, cwd: string) => guard(() => gitService.publishBranch(cwd)))
  ipcMain.handle(IPC.invoke.gitMerge, (_e, cwd: string, ref: string) => guard(() => gitService.merge(cwd, ref)))
  ipcMain.handle(IPC.invoke.gitMergeAbort, (_e, cwd: string) => guard(() => gitService.mergeAbort(cwd)))
  ipcMain.handle(IPC.invoke.gitRebase, (_e, cwd: string, ref: string) => guard(() => gitService.rebase(cwd, ref)))
  ipcMain.handle(IPC.invoke.gitRebaseAbort, (_e, cwd: string) => guard(() => gitService.rebaseAbort(cwd)))
  ipcMain.handle(IPC.invoke.gitCherryPick, (_e, cwd: string, hash: string) =>
    guard(() => gitService.cherryPick(cwd, hash))
  )
  ipcMain.handle(IPC.invoke.gitCherryPickAbort, (_e, cwd: string) => guard(() => gitService.cherryPickAbort(cwd)))
  ipcMain.handle(IPC.invoke.gitRevertCommit, (_e, cwd: string, hash: string) =>
    guard(() => gitService.revertCommit(cwd, hash))
  )
  ipcMain.handle(IPC.invoke.gitRemotes, (_e, cwd: string) => guard(() => gitService.listRemotes(cwd)))
  ipcMain.handle(IPC.invoke.gitAddRemote, (_e, cwd: string, name: string, url: string) =>
    guard(() => gitService.addRemote(cwd, name, url))
  )
  ipcMain.handle(IPC.invoke.gitRemoveRemote, (_e, cwd: string, name: string) =>
    guard(() => gitService.removeRemote(cwd, name))
  )
  // 克隆：invoke 挂起至结束，期间进度经 event.sender 定向推回发起窗口
  ipcMain.handle(IPC.invoke.gitClone, (event, options: GitCloneOptions) =>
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
  ipcMain.handle(IPC.invoke.gitCloneCancel, (_e, cloneId: string) => cancelClone(cloneId))
  ipcMain.handle(IPC.invoke.gitStashList, (_e, cwd: string) => guard(() => gitService.listStashes(cwd)))
  ipcMain.handle(IPC.invoke.gitStashPush, (_e, cwd: string, message?: string, includeUntracked?: boolean) =>
    guard(() => gitService.stashPush(cwd, message, includeUntracked))
  )
  ipcMain.handle(IPC.invoke.gitStashPushStaged, (_e, cwd: string, message?: string) =>
    guard(() => gitService.stashPushStaged(cwd, message))
  )
  ipcMain.handle(IPC.invoke.gitStashPop, (_e, cwd: string, index?: number) =>
    guard(() => gitService.stashPop(cwd, index))
  )
  ipcMain.handle(IPC.invoke.gitStashApply, (_e, cwd: string, index?: number) =>
    guard(() => gitService.stashApply(cwd, index))
  )
  ipcMain.handle(IPC.invoke.gitStashDrop, (_e, cwd: string, index: number) =>
    guard(() => gitService.stashDrop(cwd, index))
  )
  ipcMain.handle(IPC.invoke.gitStashDropBatch, (_e, cwd: string, indexes: number[]) =>
    guard(() => gitService.stashDropBatch(cwd, indexes))
  )
  ipcMain.handle(IPC.invoke.gitStashClear, (_e, cwd: string) => guard(() => gitService.stashClear(cwd)))
  ipcMain.handle(IPC.invoke.gitStashShow, (_e, cwd: string, index: number) =>
    guard(() => gitService.stashShow(cwd, index))
  )
  ipcMain.handle(IPC.invoke.gitStashShowFiles, (_e, cwd: string, index: number) =>
    guard(() => gitService.stashShowFiles(cwd, index))
  )
  ipcMain.handle(IPC.invoke.gitTags, (_e, cwd: string) => guard(() => gitService.listTags(cwd)))
  ipcMain.handle(IPC.invoke.gitCreateTag, (_e, cwd: string, name: string, message?: string) =>
    guard(() => gitService.createTag(cwd, name, message))
  )
  ipcMain.handle(IPC.invoke.gitDeleteTag, (_e, cwd: string, name: string) =>
    guard(() => gitService.deleteTag(cwd, name))
  )
  ipcMain.handle(IPC.invoke.gitLog, (_e, cwd: string, limit?: number, skip?: number, query?: GitLogQuery) =>
    guard(() => gitService.log(cwd, limit, skip, query))
  )
  ipcMain.handle(IPC.invoke.gitIncoming, (_e, cwd: string, limit?: number) =>
    guard(() => gitService.incomingLog(cwd, limit))
  )
  ipcMain.handle(IPC.invoke.gitCommitShow, (_e, cwd: string, hash: string) =>
    guard(() => gitService.commitShow(cwd, hash))
  )
  ipcMain.handle(IPC.invoke.gitShowCommitFile, (_e, cwd: string, hash: string, path: string) =>
    guard(() => gitService.showCommitFile(cwd, hash, path))
  )
  ipcMain.handle(IPC.invoke.gitFileHistory, (_e, cwd: string, path: string, limit?: number, cursor?: string) =>
    guard(() => gitService.fileHistory(cwd, path, limit, cursor))
  )
  ipcMain.handle(IPC.invoke.gitBlame, (_e, cwd: string, path: string) => guard(() => gitService.blame(cwd, path)))
  ipcMain.handle(IPC.invoke.gitUserName, (_e, cwd: string) => guard(() => gitService.getUserName(cwd)))
  ipcMain.handle(IPC.invoke.gitListAuthors, (_e, cwd: string) => guard(() => gitService.listAuthors(cwd)))
  ipcMain.handle(IPC.invoke.gitConflictAuthors, (_e, cwd: string, path: string, incomingRef?: string) =>
    guard(() => gitService.conflictAuthors(cwd, path, incomingRef))
  )

  // ── 全局搜索 ──
  // 排除表由渲染层随选项一起传来（主进程不读设置，保持无状态）：
  // 渲染层手上有最新的 settings，改完设置立刻生效，无需等主进程缓存刷新。
  ipcMain.handle(
    IPC.invoke.searchQuery,
    (_event, root: string, query: string, options?: SearchOptions, excludes?: FilesExclude) =>
      searchWorkspace(root, query, options, excludes)
  )
  ipcMain.handle(
    IPC.invoke.searchReplace,
    (
      _event,
      root: string,
      query: string,
      options: SearchOptions,
      replaceText: string,
      excludes?: FilesExclude
    ) => replaceWorkspace(root, query, options, replaceText, excludes)
  )
  ipcMain.handle(
    IPC.invoke.searchReplacePreview,
    (
      _event,
      root: string,
      query: string,
      options: SearchOptions,
      replaceText: string,
      excludes?: FilesExclude
    ) => previewReplaceWorkspace(root, query, options, replaceText, excludes)
  )

  // ── 终端（node-pty，多实例按 id 路由）──
  // 数据回发绑定到发起窗口：单窗口应用下等价于全局广播，但语义上更准确。
  ipcMain.handle(IPC.invoke.terminalCreate, async (event, input: TerminalCreateInput) => {
    const sender = event.sender
    if (engineHost.getSnapshot().mode === 'remote') {
      await engineHost.prepareRequestHeaders()
      return remoteTerminalService.create(input, {
        onData: (id, chunk) => { if (!sender.isDestroyed()) sender.send(IPC.event.terminalData, { id, chunk }) },
        onExit: (info) => { if (!sender.isDestroyed()) sender.send(IPC.event.terminalExit, info) }
      })
    }
    return createTerminal(
      input,
      (id, chunk) => {
        if (!sender.isDestroyed()) sender.send(IPC.event.terminalData, { id, chunk })
      },
      (info) => {
        if (!sender.isDestroyed()) sender.send(IPC.event.terminalExit, info)
      }
    )
  })
  ipcMain.handle(IPC.invoke.terminalWrite, (_event, id: string, data: string) => {
    if (remoteTerminalService.owns(id)) return remoteTerminalService.write(id, data)
    return writeTerminal(id, data)
  })
  ipcMain.handle(IPC.invoke.terminalResize, (_event, id: string, cols: number, rows: number) => {
    if (remoteTerminalService.owns(id)) return remoteTerminalService.resize(id, cols, rows)
    return resizeTerminal(id, cols, rows)
  })
  ipcMain.handle(IPC.invoke.terminalDispose, (_event, id: string) => {
    if (remoteTerminalService.owns(id)) return remoteTerminalService.dispose(id)
    return disposeTerminal(id)
  })
  ipcMain.handle(IPC.invoke.terminalReconnect, async (_event, id: string) => {
    if (!remoteTerminalService.owns(id)) throw new Error('此终端无法恢复连接，请重新启动终端')
    await engineHost.prepareRequestHeaders()
    return remoteTerminalService.reconnect(id)
  })

  // ── TS 语言服务（typescript-language-server，单实例）──
  // 与引擎 SSE 同款双向长连接：渲染进程发 JSON-RPC 经 lsp:send 进 stdin，
  // stdout 解帧后经 lsp:message 广播回来。LSP 只有一个服务器进程，
  // 无需 streamId 路由 —— 所有窗口共享同一份诊断。
  ipcMain.handle(IPC.invoke.lspStart, (_event, input: LspStartInput) => {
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
  ipcMain.handle(IPC.invoke.lspStop, () => {
    lspServer.stopLsp()
    return { ok: true }
  })
  ipcMain.handle(IPC.invoke.lspSend, (_event, message: LspMessage) => {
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
