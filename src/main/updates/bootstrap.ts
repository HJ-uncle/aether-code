import { app, BrowserWindow, ipcMain } from 'electron'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UPDATE_IPC, type UpdateSnapshot } from '../../shared/updates'
import { isTrustedWorkbenchUrl } from '../../shared/workbench-url'
import { assertTrustedRenderer, workbenchEntryUrl } from '../ipc-security'
import { getSettings } from '../settings-store'
import { engineHost } from '../engine/host'
import {
  bundledRuntimesRoot,
  bundledRuntimeDirName,
  readBundledEngineBundle
} from '../engine/bundled-archive'
import { UpdateManager, defaults, preferences } from './manager'
import { createProvider } from './provider'
import { subscribeLocalUpdates } from './local-notifications'
import { confirmHealthy, inspectInterruptedUpdate, isQuarantined, prepareHelper } from './helper'
import { acquireUpdateGate, inspectUpdateBlocker } from './readiness'
import { updateTaskbarDownloadProgress } from '../window-taskbar'

declare const __AETHER_RELEASE_UPDATES__: {
  url: string
  publicKey: string
  publisher: string
  localCertificate?: string
} | null
let manager: UpdateManager | undefined
let timer: NodeJS.Timeout | undefined
let unsubscribe: (() => void) | undefined
function configuration(): typeof __AETHER_RELEASE_UPDATES__ {
  if (
    !app.isPackaged ||
    process.platform !== 'win32' ||
    process.arch !== 'x64' ||
    !process.env.LOCALAPPDATA ||
    process.env.PLAYWRIGHT_TEST ||
    process.env.AETHER_DESKTOP_INSTANCE_ID ||
    process.env.ELECTRON_RENDERER_URL ||
    process.argv.some((arg) => /^--user-data-dir(?:=|$)/i.test(arg))
  )
    return null
  try {
    const config = __AETHER_RELEASE_UPDATES__
    if (
      !config ||
      typeof config.publisher !== 'string' ||
      !config.publisher.trim() ||
      typeof config.publicKey !== 'string' ||
      typeof config.url !== 'string' ||
      new URL(config.url).protocol !== 'https:' ||
      new URL(config.url).hostname === 'example.com'
    )
      return null
    return config
  } catch {
    return null
  }
}
function publish(state: UpdateSnapshot): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (
      !win.isDestroyed() &&
      !win.webContents.isDestroyed() &&
      isTrustedWorkbenchUrl(win.webContents.getURL(), workbenchEntryUrl())
    ) {
      updateTaskbarDownloadProgress(win, state)
      win.webContents.send(UPDATE_IPC.changed, state)
    }
  }
}
function watchHealth(directory: string, version: string): void {
  const window = BrowserWindow.getAllWindows()[0]
  if (!window) return
  let loaded = false
  const check = (): void => {
    if (!loaded || window.isDestroyed() || window.webContents.isCrashed()) return
    const settings = getSettings()
    if (
      settings.autoStartEngine &&
      settings.engineMode === 'embedded' &&
      engineHost.getSnapshot().phase !== 'ready'
    )
      return
    engineHost.off('snapshot', check)
    void confirmHealthy(directory, version)
      .then(() => manager?.reconcile())
      .catch(() => console.error('[updates] 无法确认新版本健康状态'))
  }
  engineHost.on('snapshot', check)
  window.once('closed', () => engineHost.off('snapshot', check))
  window.webContents.once('did-finish-load', () => {
    loaded = isTrustedWorkbenchUrl(window.webContents.getURL(), workbenchEntryUrl())
    check()
  })
}
export function startUpdates(): void {
  if (manager) return
  const version = app.getVersion()
  const directory = join(
    process.env.LOCALAPPDATA || app.getPath('userData'),
    'aether-code',
    'updates'
  )
  const prefsFile = join(app.getPath('userData'), 'update-preferences.json')
  const config = configuration()
  let prefs = defaults
  let provider: ReturnType<typeof createProvider> | null = null
  if (config) {
    try {
      try {
        prefs = preferences(defaults, JSON.parse(readFileSync(prefsFile, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      mkdirSync(directory, { recursive: true })
      provider = createProvider({ ...config, directory: join(directory, 'downloads') })
    } catch {
      console.error('[updates] 更新设置不可用，已禁用自动更新')
    }
  }
  const service = (manager = new UpdateManager(version, prefs, {
    provider,
    publish,
    blocked: inspectUpdateBlocker,
    acquire: acquireUpdateGate,
    interrupted: () => inspectInterruptedUpdate(directory, version),
    quit: () => app.quit(),
    quarantined: (target) => isQuarantined(directory, target),
    async prepare(input) {
      const bundle = readBundledEngineBundle(process.resourcesPath, 'win32-x64')
      const authorize = await prepareHelper({
        ...input,
        previousVersion: version,
        directory,
        publisher: config!.publisher
      })
      return (clean) => {
        if (clean && bundle) {
          const root = bundledRuntimesRoot()
          mkdirSync(root, { recursive: true })
          writeFileSync(
            join(root, `.rollback-${bundledRuntimeDirName(bundle.buildId)}`),
            input.version,
            { flush: true }
          )
        }
        authorize(clean)
      }
    },
    save(value) {
      writeFileSync(prefsFile + '.tmp', JSON.stringify(value), { flush: true })
      renameSync(prefsFile + '.tmp', prefsFile)
    }
  }))
  const actions = {
    snapshot: () => service.snapshot(),
    check: () => service.check(),
    download: () => service.download(),
    cancelDownload: () => service.cancel(),
    configure: service.configure.bind(service),
    install: service.install.bind(service)
  }
  for (const key of Object.keys(actions) as (keyof typeof actions)[]) {
    ipcMain.handle(UPDATE_IPC[key], (event, input) => {
      assertTrustedRenderer(event, '更新')
      return actions[key](input)
    })
  }
  if (!provider) return
  watchHealth(directory, version)
  void service.reconcile()
  if (config?.localCertificate) {
    unsubscribe = subscribeLocalUpdates(config.url, config.localCertificate, () => {
      const { preferences, phase } = service.snapshot()
      if (preferences.autoCheck && ['idle', 'available', 'failed'].includes(phase)) {
        void service.check(true).catch(() => console.error('[updates] 本机更新检查失败'))
      }
    })
    return
  }
  const scheduled = (): void => {
    void service.check(true).catch(() => console.error('[updates] 自动检查失败'))
    timer = setTimeout(scheduled, 6 * 3600_000).unref()
  }
  timer = setTimeout(scheduled, 30000 + Math.random() * 60000).unref()
}
export async function prepareUpdateExit(): Promise<boolean> {
  unsubscribe?.()
  clearTimeout(timer)
  return manager?.prepareExit() ?? false
}
export function finishUpdateExit(clean: boolean): void {
  manager?.finishExit(clean)
}
