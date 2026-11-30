import { app, shell, type IpcMainInvokeEvent } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildApplicationDiagnostics, type ApplicationDiagnostics } from '../shared/application-diagnostics'
import { getGraphicsSnapshot } from './graphics'
import { engineHost } from './engine/host'
import type { HelpDocument, HelpDocumentKind } from '../shared/ipc'
import { assertTrustedRenderer } from './ipc-security'
export interface ApplicationMenuActions {
  quit: () => void
}

/** Only these build-owned documents bypass the workspace filesystem service. */
const helpDocuments: Record<HelpDocumentKind, { file: string; title: string }> = {
  'user-guide': { file: 'user-guide.md', title: 'Aether 用户指南' },
  'account-guide': { file: 'account-guide.md', title: '账号指南' }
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
  handle(channels.openHelp, async (event, kind: unknown): Promise<HelpDocument | boolean> => {
    assertTrustedRenderer(event, '应用帮助')
    if (kind === 'plugin-api') {
      const site = join(app.getAppPath(), 'docs', 'plugin-api', 'dist', 'index.html')
      // This static site has no engine or account dependency. Only the main
      // process knows its path; the renderer never receives local file URLs.
      const failure = await shell.openPath(site)
      if (failure) throw new Error('插件 API 文档尚未打包，无法打开。')
      return true
    }
    if (kind !== 'user-guide' && kind !== 'account-guide') throw new Error('不支持的帮助文档。')
    const document = helpDocuments[kind]
    let content: string
    try { content = await readFile(join(app.getAppPath(), 'docs', document.file), 'utf8') }
    catch { throw new Error(kind === 'account-guide' ? '当前版本尚未提供账号指南。' : '用户指南不可用，请重新安装应用后再试。') }
    return { kind, title: document.title, content }
  })
}
