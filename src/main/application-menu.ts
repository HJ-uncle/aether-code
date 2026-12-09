import { app, shell, type IpcMainInvokeEvent } from 'electron'
import { buildApplicationDiagnostics, type ApplicationDiagnostics } from '../shared/application-diagnostics'
import { getGraphicsSnapshot } from './graphics'
import { engineHost } from './engine/host'
import { assertTrustedRenderer } from './ipc-security'
import { documentationServer } from './docs-server'
export interface ApplicationMenuActions {
  quit: () => void
}

export function applicationDiagnostics(): ApplicationDiagnostics {
  return buildApplicationDiagnostics({
    desktopVersion: app.getVersion(), platform: process.platform, arch: process.arch,
    electronVersion: process.versions.electron, chromiumVersion: process.versions.chrome,
    nodeVersion: process.versions.node, engine: engineHost.getSnapshot(),
    graphicsMode: getGraphicsSnapshot().bootMode
  })
}

export function registerApplicationIpc(
  handle: (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void,
  channels: { quit: string; diagnostics: string; openDiagnostics: string; openHelp: string },
  actions: ApplicationMenuActions
): void {
  handle(channels.quit, (event) => { assertTrustedRenderer(event, '退出应用'); actions.quit() })
  handle(channels.diagnostics, (event) => { assertTrustedRenderer(event, '应用诊断'); return applicationDiagnostics() })
  handle(channels.openDiagnostics, async (event) => { assertTrustedRenderer(event, '日志目录'); return (await shell.openPath(app.getPath('logs'))) === '' })
  handle(channels.openHelp, async (event, kind: unknown): Promise<boolean> => {
    assertTrustedRenderer(event, '应用帮助')
    if (kind !== undefined && kind !== 'docs') throw new Error('不支持的帮助文档。')
    try {
      const url = await documentationServer.start()
      // This static site has no engine or account dependency. Only the main
      // process starts the loopback listener; no local path reaches the renderer.
      await shell.openExternal(url)
      return true
    } catch (error) {
      console.error('[docs] failed to open documentation:', error)
      if (error instanceof Error && error.message === 'Aether 文档尚未打包，无法打开。') throw error
      throw new Error('无法在本机启动文档服务或在系统浏览器中打开 Aether 文档。')
    }
  })
}
