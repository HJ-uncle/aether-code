import { app, Menu, Notification, powerMonitor, Tray, type BrowserWindow } from 'electron'
import { IPC, type DesktopNotificationClickPayload } from '../shared/ipc'
import { confirmCloseWithRunningTasks, setBackgroundCronActiveCount } from './desktop-ux'
import { engineHost } from './engine/host'

export interface CronRuntimeStatusSnapshot {
  schedulerRunning: boolean
  enabledJobCount: number
  activeRunCount: number
  waitingRunCount: number
  unreadNotificationCount: number
}

export interface BackgroundTrayState {
  mode: 'embedded' | 'remote'
  pluginTaskCount: number
  cron: CronRuntimeStatusSnapshot | null
}

const EMPTY_CRON_STATUS: CronRuntimeStatusSnapshot = {
  schedulerRunning: false,
  enabledJobCount: 0,
  activeRunCount: 0,
  waitingRunCount: 0,
  unreadNotificationCount: 0
}

/** Pure decision helper: embedded engines stay alive in tray for active plugin or Cron schedules. */
export function shouldKeepAliveInTray(state: BackgroundTrayState): boolean {
  if (state.pluginTaskCount > 0) return true
  if (state.mode !== 'embedded' || !state.cron?.schedulerRunning) return false
  return state.cron.enabledJobCount > 0 || state.cron.activeRunCount > 0 || state.cron.waitingRunCount > 0
}

let quitting = false
let tray: Tray | undefined
let cronTrayHintShown = false
let attachedWindow: BrowserWindow | null = null
let attachedIcon = ''

const show = (window: BrowserWindow): void => {
  if (!window.isDestroyed()) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
}

async function fetchJson<T>(baseUrl: string, path: string, headers: Record<string, string>, signal: AbortSignal): Promise<T | null> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2000)])
    })
    if (!response.ok || signal.aborted || engineHost.requestSignal !== signal) return null
    const result = (await response.json()) as { code?: number; data?: T }
    return result.code === 200 && result.data ? result.data : null
  } catch {
    return null
  }
}

export async function queryBackgroundTrayState(): Promise<BackgroundTrayState> {
  const snapshot = engineHost.getSnapshot()
  const signal = engineHost.requestSignal
  if (snapshot.phase !== 'ready' || !snapshot.baseUrl) {
    setBackgroundCronActiveCount(0)
    return { mode: snapshot.mode, pluginTaskCount: 0, cron: null }
  }
  const headers = await engineHost.prepareRequestHeaders(snapshot.baseUrl)
  const [pluginData, cronData] = await Promise.all([
    fetchJson<{ enabled?: boolean; tasks?: unknown[] }>(snapshot.baseUrl, '/api/v1/plugins/runtime/background', headers, signal),
    fetchJson<CronRuntimeStatusSnapshot>(snapshot.baseUrl, '/api/v1/cron/runtime/status', headers, signal)
  ])
  const pluginTaskCount = pluginData?.enabled === true && Array.isArray(pluginData.tasks) ? pluginData.tasks.length : 0
  const cron = cronData ?? EMPTY_CRON_STATUS
  setBackgroundCronActiveCount(cron.activeRunCount)
  return { mode: snapshot.mode, pluginTaskCount, cron: cronData }
}

function updateTrayMenu(window: BrowserWindow, icon: string, state: BackgroundTrayState): void {
  if (!tray) {
    tray = new Tray(icon)
    tray.on('double-click', () => show(window))
    tray.on('click', () => show(window))
  }
  const cron = state.cron
  const tooltipParts: string[] = []
  if (cron && state.mode === 'embedded' && cron.schedulerRunning) {
    if (cron.activeRunCount > 0) tooltipParts.push(`${cron.activeRunCount} 个自动化运行中`)
    else if (cron.enabledJobCount > 0) tooltipParts.push(`${cron.enabledJobCount} 个自动化计划`)
    if (cron.waitingRunCount > 0) tooltipParts.push(`${cron.waitingRunCount} 个待确认`)
  }
  if (state.pluginTaskCount > 0) tooltipParts.push(`${state.pluginTaskCount} 个后台插件任务`)
  tray.setToolTip(tooltipParts.length ? `Aether · ${tooltipParts.join('，')}` : 'Aether 后台运行中')

  const cronSummary = cron && state.mode === 'embedded' && cron.schedulerRunning
    ? `自动化：${cron.enabledJobCount} 个已启用${cron.activeRunCount > 0 ? ` · ${cron.activeRunCount} 个运行中` : ''}${cron.waitingRunCount > 0 ? ` · ${cron.waitingRunCount} 个待确认` : ''}`
    : null
  const openAutomationsInbox = (): void => {
    show(window)
    const payload: DesktopNotificationClickPayload = { sessionId: '', kind: 'completed', openAutomationsInbox: true }
    try { window.webContents.send(IPC.event.desktopNotificationClicked, payload) } catch { /* ignore */ }
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Aether', click: () => show(window) },
    ...(cronSummary ? [{ type: 'separator' as const }, { label: cronSummary, enabled: false }] : []),
    ...(cron && state.mode === 'embedded' && cron.schedulerRunning
      ? [{ label: cron.unreadNotificationCount > 0 ? `查看自动化通知（未读 ${cron.unreadNotificationCount}）` : '查看自动化通知', click: openAutomationsInbox }]
      : []),
    ...(state.pluginTaskCount > 0 ? [{ type: 'separator' as const }, { label: `${state.pluginTaskCount} 个后台插件任务`, enabled: false }] : []),
    { type: 'separator' },
    { label: '刷新状态', click: () => { void queryBackgroundTrayState().then(next => { if (tray && !window.isDestroyed()) updateTrayMenu(window, icon, next) }) } },
    { label: '退出 Aether', click: () => app.quit() }
  ]))
}

export function refreshBackgroundTrayStatus(): void {
  void queryBackgroundTrayState().then(state => {
    if (tray && attachedWindow && !attachedWindow.isDestroyed() && attachedIcon) {
      updateTrayMenu(attachedWindow, attachedIcon, state)
    }
  }).catch(() => undefined)
}

export function nudgeEmbeddedCronScheduler(): void {
  const snapshot = engineHost.getSnapshot()
  const signal = engineHost.requestSignal
  if (snapshot.phase !== 'ready' || snapshot.mode !== 'embedded' || !snapshot.baseUrl) return
  void engineHost.prepareRequestHeaders(snapshot.baseUrl).then(headers =>
    fetch(`${snapshot.baseUrl.replace(/\/+$/, '')}/api/v1/cron/runtime/nudge`, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)])
    })
  ).catch(() => undefined)
}

let resumeHookBound = false
function bindResumeNudge(): void {
  if (resumeHookBound) return
  resumeHookBound = true
  try {
    powerMonitor?.on?.('resume', () => {
      nudgeEmbeddedCronScheduler()
      refreshBackgroundTrayStatus()
    })
  } catch { /* non-fatal in headless test hosts */ }
}

/** Closing a window keeps active embedded plugin/Cron schedules alive in tray; Quit always stops the process. */
export function attachPluginBackground(window: BrowserWindow, icon: string): void {
  bindResumeNudge()
  attachedWindow = window
  attachedIcon = icon
  let closing = false
  let allowClose = false
  window.on('close', event => {
    if (quitting || allowClose) return
    event.preventDefault()
    if (closing) return
    closing = true
    void queryBackgroundTrayState().then(state => {
      if (window.isDestroyed() || quitting) return
      if (shouldKeepAliveInTray(state)) {
        updateTrayMenu(window, icon, state)
        window.hide()
        if (!cronTrayHintShown && state.pluginTaskCount === 0 && Notification.isSupported()) {
          cronTrayHintShown = true
          try {
            new Notification({
              title: 'Aether 已最小化到系统托盘',
              body: '自动化计划将在后台继续运行。如需彻底退出，请在托盘菜单选择「退出 Aether」。',
              silent: true
            }).show()
          } catch { /* ignore notification errors */ }
        }
        return
      }
      if (!confirmCloseWithRunningTasks(window, false)) return
      allowClose = true
      window.close()
    }).catch(() => {
      if (window.isDestroyed() || quitting) return
      if (!confirmCloseWithRunningTasks(window, false)) return
      allowClose = true
      window.close()
    }).finally(() => { closing = false })
  })
}
app?.on?.('before-quit', () => { quitting = true })
app?.on?.('will-quit', () => { tray?.destroy(); tray = undefined; attachedWindow = null })
