import { dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { BROWSER_IPC, type BrowserConnectInput, type BrowserFileOpenOptions } from '../shared/browser-api'
import type { BrowserAction, BrowserBoundsInput, BrowserContext, BrowserCreateInput, BrowserExternalChannel, BrowserReadKind, BrowserSettings, BrowserSurfaceOwner } from '../shared/browser'
import type { BrowserNetworkQuery, BrowserNetworkDetailOptions } from '../shared/browser-network'
import { BrowserService } from './browser/service'
import { BrowserEngineBridge, browserEngineId } from './browser-bridge'
import { contextsMatch, validateContext } from './browser/validation'
import { presentationsMatch } from './browser/surface-ownership'
import { reusePreview } from './browser/reuse-preview'
import { BrowserPreviewServer } from './browser-preview'
import { sessionPreviewAccess, workspacePreviewUrl } from './browser-workspace-preview'
import { engineIdentityOf } from './engine/protocol'
import { engineHost } from './engine/host'
import { authenticationIdentity } from './engine/remote-auth'
import { NativeBrowserHostManager } from './browser/native-host-manager'
import { assertTrustedRenderer } from './ipc-security'

const bridges = new Set<BrowserEngineBridge>()
const nativeHosts = new Set<NativeBrowserHostManager>()

function pendingBrowserEngine(): BrowserConnectInput['expectedEngine'] | undefined {
  const snapshot = engineHost.getSnapshot()
  if (snapshot.phase === 'ready') return { mode: snapshot.mode, baseUrl: snapshot.baseUrl, instanceId: snapshot.instanceId, accountId: snapshot.accountId }
  // The public engine snapshot deliberately has no URL before its handshake.
  // Capture the selected server/account now instead of treating an empty URL as
  // permission to hand this page to whichever remote server connects next.
  try {
    const target = engineHost.accountTarget()
    return {
      mode: target.scope === 'embedded' ? 'embedded' : 'remote',
      baseUrl: target.scope === 'embedded' ? '' : target.url,
      accountId: authenticationIdentity(target.scope)
    }
  } catch {
    // Invalid server settings or locked account storage must not break ordinary
    // browsing. An unknown owner requires the user's later explicit share action.
    return undefined
  }
}
export async function disconnectBrowserClients(): Promise<string[]> {
  const messages = await Promise.all([
    ...[...bridges].map(bridge => bridge.disconnectAndWait()),
    ...[...nativeHosts].map(host => host.disconnectAndWait())
  ])
  return messages.filter((message): message is string => message !== null)
}

/** The embedded website has no preload and never receives the IDE's IPC capabilities. */
export function registerBrowserIpc(window: BrowserWindow): { dispose: () => void; openWeb: (url: string) => Promise<void> } {
  const send = (channel: string, value: unknown): void => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, value)
  }
  const preview = new BrowserPreviewServer()
  let chatPreview: { sessionId: string; engineId: string; access: Awaited<ReturnType<typeof sessionPreviewAccess>> } | undefined
  const service = new BrowserService(() => window.isDestroyed() ? undefined : window, event => send(BROWSER_IPC.event, event),
    (context, url) => workspacePreviewUrl(context, url, preview))
  service.resetSurface()
  const bridge = new BrowserEngineBridge(service, state => send(BROWSER_IPC.connection, state))
  const nativeHost = new NativeBrowserHostManager(service, () => engineHost.nativeBrowserHostTransports())
  const refreshNativeHost = (): void => { void nativeHost.refresh().catch(() => { /* Transport handshakes remain unavailable until their owner is ready. */ }) }
  engineHost.on('snapshot', refreshNativeHost)
  nativeHosts.add(nativeHost)
  refreshNativeHost()
  bridges.add(bridge)
  const creationScope = () => {
    const surface = service.currentSurface(), context = bridge.getContext()
    return { surface, presentation: surface && { mode: surface.mode, sessionId: surface.sessionId ?? null,
      ...(surface.engineId ? { engineId: surface.engineId } : {}), ...(surface.pendingSourceId ? { pendingSourceId: surface.pendingSourceId } : {}) },
      pendingEngine: pendingBrowserEngine(),
      context: context && surface?.sessionId === context.sessionId && surface.engineId === context.engineId ? context : undefined }
  }
  const handler = async (event: IpcMainInvokeEvent, method: string, ...args: unknown[]): Promise<unknown> => {
    try {
      const owner = assertTrustedRenderer(event, '浏览器操作')
      if (window.isDestroyed() || owner.id !== window.id) {
        throw new Error('浏览器操作只能从 Aether 工作台发起')
      }
      let value: unknown
      switch (method) {
        case 'list': value = service.list(); break
        case 'create': {
          const scope = creationScope()
          value = await service.create({ url: (args[0] as BrowserCreateInput | undefined)?.url, context: scope.context }, scope.pendingEngine, undefined, scope.presentation); break
        }
        case 'openInSystemBrowser': {
          assertTrustedRenderer(event, '在系统浏览器中打开网页')
          const input = args[0]
          const invalid = '仅支持不含账号密码的有效 HTTP(S) 网页地址'
          if (typeof input !== 'string' || !/^https?:\/\/[^\s/?#\\]/i.test(input) || /[\u0000-\u001f\u007f\\]/.test(input) || !URL.canParse(input)) {
            throw new Error(invalid)
          }
          const url = new URL(input)
          if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password) throw new Error(invalid)
          await shell.openExternal(url.href)
          break
        }
        case 'action': value = await service.action(args[0] as BrowserAction); break
        case 'duplicate': value = await service.duplicate(String(args[0])); break
        case 'activateSurface': {
          const surface = args[0] as BrowserSurfaceOwner, current = engineHost.getSnapshot()
          value = service.activateSurface(surface, current.phase === 'ready' && surface.engineId === browserEngineId(current) ? current : undefined); break
        }
        case 'setBounds': {
          const input = args[0] as BrowserBoundsInput
          const zoom = event.sender.getZoomFactor()
          value = service.setBounds({ ...input, bounds: {
            x: input.bounds.x * zoom, y: input.bounds.y * zoom,
            width: input.bounds.width * zoom, height: input.bounds.height * zoom
          } }); break
        }
        case 'close': value = service.close(String(args[0])); break
        case 'share': {
          const context = bridge.getContext()
          if (!context) throw new Error('请先连接引擎并选择会话')
          if (!contextsMatch(context, validateContext(args[1] as BrowserContext))) throw new Error('当前会话或引擎已变化，请重新选择“添加到当前会话”')
          if (!service.getSettings().aiEnabled) throw new Error('请先在浏览器设置中启用 AI 操作')
          value = service.bindContext(String(args[0]), context); break
        }
        case 'getSettings': value = service.getSettings(); break
        case 'updateSettings': value = service.updateSettings(args[0] as Partial<BrowserSettings>); await bridge.refresh(); await nativeHost.refresh(); break
        case 'clearData': value = await service.clearData(); break
        case 'read': value = await service.read(String(args[0]), args[1] as BrowserReadKind); break
        case 'pickElement': value = await service.pickElement(String(args[0])); break
        case 'cancelPickElement': value = await service.cancelPickElement(String(args[0])); break
        case 'network': value = await service.network(String(args[0]), args[1] as BrowserNetworkQuery | undefined); break
        case 'networkRequest': value = await service.networkRequest(String(args[0]), String(args[1]), args[2] as BrowserNetworkDetailOptions | undefined); break
        case 'openLocalFile':
        case 'openLocalDirectory': {
          const presentation = service.currentPresentation()
          const localPresentationEngine = pendingBrowserEngine()
          let path = args[0]
          if (path === undefined) {
            const selected = await dialog.showOpenDialog(window, {
              title: method === 'openLocalDirectory' ? '打开本地目录' : '打开本地文件',
              properties: [method === 'openLocalDirectory' ? 'openDirectory' : 'openFile']
            })
            if (selected.canceled || !selected.filePaths[0]) { value = null; break }
            path = selected.filePaths[0]
          }
          if (typeof path !== 'string' || !path.trim()) throw new Error('请选择有效的本机文件')
          value = await service.openLocalFile(path, presentation, localPresentationEngine, method === 'openLocalDirectory'); break
        }
        case 'readLocalFile': value = await service.readLocalFile(String(args[0])); break
        case 'openLocalEntry': {
          if (typeof args[1] !== 'string') throw new Error('目录条目路径无效')
          value = await service.openLocalEntry(String(args[0]), args[1]); break
        }
        case 'openFile': {
          if (engineHost.getSnapshot().mode === 'remote') throw new Error('远端项目请启动开发服务器，并使用本机可访问的预览地址')
          const options = args[2] as BrowserFileOpenOptions | undefined
          const assertOwner = (): void => {
            if (options !== undefined && (!options?.owner || !service.acceptsSurface(options.owner))) {
              throw new Error('会话或引擎已切换，请在当前工作区重新运行')
            }
          }
          assertOwner()
          const scope = creationScope()
          let access
          if (options?.sessionId !== undefined) {
            const snapshot = engineHost.getSnapshot()
            const engineId = browserEngineId(snapshot)
            if (typeof options.sessionId !== 'string' || !options.sessionId.trim() ||
                options.owner.mode !== 'work' || options.owner.sessionId !== options.sessionId ||
                options.owner.engineId !== engineId || snapshot.phase !== 'ready') {
              throw new Error('当前会话的工作区已变化，请重新打开文件')
            }
            // Reuse only a live binding: validate rechecks engine, root and epoch.
            const previous = chatPreview
            if (previous?.sessionId === options.sessionId && previous.engineId === engineId) {
              try {
                await previous.access.validate()
                access = previous.access
              } catch (error) {
                if (chatPreview === previous) chatPreview = undefined
                if (options.autoPreview) throw error
              }
            }
            if (!access) {
              access = await sessionPreviewAccess(options.sessionId, engineIdentityOf(snapshot))
              chatPreview = { sessionId: options.sessionId, engineId, access }
            }
          }
          assertOwner()
          const url = await preview.open(String(args[0]), String(args[1]), access)
          assertOwner()
          value = await (reusePreview(service, url, scope.presentation, options?.autoPreview) ??
            service.create({ url, context: scope.context }, scope.pendingEngine, undefined, scope.presentation)); break
        }
        case 'connect': value = await bridge.connect(args[0] as BrowserConnectInput); break
        case 'disconnect': bridge.disconnect(); break
        case 'getConnection': value = bridge.getState(); break
        case 'externalStatus': value = await service.externalStatus(); break
        case 'externalTestConnection':
          value = await service.externalTestConnection(
            args[0] as Partial<Pick<BrowserSettings, 'connectionMode' | 'externalChannel' | 'cdpUrl'>> | undefined
          ); break
        case 'externalLaunchLoginWindow':
          value = await service.externalLaunchLoginWindow(
            args[0] as { channel?: BrowserExternalChannel; url?: string } | undefined
          ); break
        case 'externalDisconnect': value = await service.externalDisconnect(); break
        case 'externalLaunchCommand':
          value = service.externalLaunchCommand(
            args[0] as { channel?: BrowserExternalChannel; cdpUrl?: string } | undefined
          ); break
        default: throw new Error('不支持的浏览器操作')
      }
      return { ok: true, value }
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) } }
  }
  ipcMain.handle(BROWSER_IPC.invoke, handler)
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    ipcMain.removeHandler(BROWSER_IPC.invoke)
    bridges.delete(bridge)
    nativeHosts.delete(nativeHost)
    engineHost.off('snapshot', refreshNativeHost)
    nativeHost.dispose()
    bridge.dispose()
    service.dispose()
    preview.dispose()
  }
  window.once('closed', dispose)
  // Reload removes the DOM geometry and its selected session until bootstrap completes again.
  window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    service.resetSurface()
    bridge.disconnect()
  })
  return { dispose, openWeb: async url => {
    const scope = creationScope(), presentation = scope.presentation
    if (!presentation) throw new Error('当前工作区尚未准备好，请稍后重试')
    const target = new URL(url)
    if (!['http:', 'https:'].includes(target.protocol)) throw new Error('只能在内置浏览器中打开网页地址')
    // Popup routing uses the same session identity as the workbench UI. A web
    // page never supplies a session or workspace through this trusted entry.
    const existing = service.list().find(tab => {
      if (!presentationsMatch(tab.presentation, presentation)) return false
      try { return new URL(tab.url).href === target.href } catch { return tab.url === target.href }
    })
    const tab = existing ?? await service.create({ url: target.href, context: scope.context }, scope.pendingEngine, undefined, presentation)
    if (!scope.surface || !service.acceptsSurface(scope.surface)) return
    send(BROWSER_IPC.event, { type: 'reveal', tabId: tab.tabId, tab, requestId: `ui:${randomUUID()}` })
  } }
}
