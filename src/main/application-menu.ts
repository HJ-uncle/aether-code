import { app, shell, type IpcMainInvokeEvent } from 'electron'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildApplicationDiagnostics, type ApplicationDiagnostics } from '../shared/application-diagnostics'
import { getGraphicsSnapshot } from './graphics'
import { engineHost } from './engine/host'
import { assertTrustedRenderer } from './ipc-security'
export interface ApplicationMenuActions {
  quit: () => void
}

const DOCS_CENTER_SEGMENTS = ['docs', 'plugin-api', 'dist', 'index.html'] as const

/**
 * Resolve the offline docs center entry on real disk.
 * Packaged builds unpack docs/plugin-api/dist beside app.asar so the OS browser
 * can open the HTML directly without trying to read inside an ASAR archive.
 * Direct entry launches (e.g. `electron out/main/index.js`) set appPath to
 * `out/main`, so development mode also checks two levels above the main bundle.
 */
export function resolveDocsCenterPath(options: {
  appPath?: string
  isPackaged?: boolean
  mainDir?: string
  exists?: (target: string) => boolean
} = {}): string {
  const appPath = options.appPath ?? app.getAppPath()
  const isPackaged = options.isPackaged ?? app.isPackaged
  const mainDir = options.mainDir ?? __dirname
  const exists = options.exists ?? existsSync

  if (isPackaged) {
    const root = appPath.endsWith('.asar') ? `${appPath}.unpacked` : appPath
    return join(root, ...DOCS_CENTER_SEGMENTS)
  }

  const fromAppPath = join(appPath, ...DOCS_CENTER_SEGMENTS)
  if (exists(fromAppPath)) return fromAppPath
  const fromMainDir = resolve(mainDir, '..', '..', ...DOCS_CENTER_SEGMENTS)
  if (exists(fromMainDir)) return fromMainDir
  return fromAppPath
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
    const site = resolveDocsCenterPath()
    if (!existsSync(site)) throw new Error('文档中心尚未打包，无法打开。')
    // This static site has no engine or account dependency. Only the main
    // process knows its path; the renderer never receives local file URLs.
    const failure = await shell.openPath(site)
    if (failure) throw new Error('无法在系统浏览器中打开文档中心。')
    return true
  })
}
