import { app, dialog, nativeImage, Notification, powerMonitor, powerSaveBlocker, screen, type BrowserWindow, type Display, type WebContents } from 'electron'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import { IPC, type DesktopNotificationInput, type DesktopNotificationClickPayload } from '../shared/ipc'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface DisplayWorkArea {
  x: number
  y: number
  width: number
  height: number
}

const MIN_VISIBLE_HORIZONTAL = 160
const MIN_VISIBLE_TOP = 48
const NOTIFICATION_DEDUPE_WINDOW_MS = 2_000

/**
 * Clamp restored or displaced window bounds back inside the nearest display workArea.
 * Pure helper so multi-monitor recovery can be exhaustively unit tested.
 */
export function clampWindowBoundsToWorkArea(
  bounds: WindowBounds,
  workArea: DisplayWorkArea,
  minWidth = 940,
  minHeight = 600
): WindowBounds {
  const maxWidth = Math.max(200, workArea.width)
  const maxHeight = Math.max(200, workArea.height)
  const width = Math.min(Math.max(bounds.width, Math.min(minWidth, maxWidth)), maxWidth)
  const height = Math.min(Math.max(bounds.height, Math.min(minHeight, maxHeight)), maxHeight)

  // Keep enough horizontal grab area and keep the title bar firmly within the workArea.
  const minX = workArea.x - width + Math.min(MIN_VISIBLE_HORIZONTAL, width)
  const maxX = workArea.x + workArea.width - Math.min(MIN_VISIBLE_HORIZONTAL, width)
  const minY = workArea.y
  const maxY = workArea.y + Math.max(0, workArea.height - Math.min(MIN_VISIBLE_TOP, height))

  const x = Math.round(Math.min(Math.max(bounds.x, minX), maxX))
  const y = Math.round(Math.min(Math.max(bounds.y, minY), maxY))
  return { x, y, width: Math.round(width), height: Math.round(height) }
}

/**
 * Check whether at least a usable portion of `bounds` intersects any display workArea.
 */
export function hasVisibleDisplayOverlap(bounds: WindowBounds, displays: readonly DisplayWorkArea[]): boolean {
  return displays.some((area) => {
    const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)
    const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y)
    const titleBarVisible = bounds.y >= area.y - 8 && bounds.y <= area.y + area.height - MIN_VISIBLE_TOP
    return overlapX >= Math.min(MIN_VISIBLE_HORIZONTAL, bounds.width) && overlapY >= MIN_VISIBLE_TOP && titleBarVisible
  })
}

export function pickNearestDisplayWorkArea(bounds: WindowBounds, displays: readonly Display[]): DisplayWorkArea | null {
  if (displays.length === 0) return null
  try {
    const matched = screen.getDisplayMatching(bounds)
    if (matched) return matched.workArea
  } catch {
    // Fallback to manual center-distance matching below.
  }
  const cx = bounds.x + bounds.width / 2
  const cy = bounds.y + bounds.height / 2
  let best = displays[0].workArea
  let bestDistance = Number.POSITIVE_INFINITY
  for (const display of displays) {
    const area = display.workArea
    const dx = Math.max(area.x - cx, 0, cx - (area.x + area.width))
    const dy = Math.max(area.y - cy, 0, cy - (area.y + area.height))
    const distance = dx * dx + dy * dy
    if (distance < bestDistance) {
      bestDistance = distance
      best = area
    }
  }
  return best
}

export function ensureWindowWithinDisplays(win: BrowserWindow): boolean {
  if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return false
  const displays = screen.getAllDisplays()
  if (displays.length === 0) return false
  const current = win.getBounds()
  const areas = displays.map((d) => d.workArea)
  if (hasVisibleDisplayOverlap(current, areas)) return false
  const target = pickNearestDisplayWorkArea(current, displays)
  if (!target) return false
  const clamped = clampWindowBoundsToWorkArea(current, target)
  win.setBounds(clamped)
  return true
}

// ==================== Running tasks & powerSaveBlocker ====================

const runningTasksByWebContents = new Map<number, number>()
let backgroundCronActiveCount = 0
let powerBlockerId: number | null = null
let systemLocked = false
let systemSuspended = false
let powerMonitorBound = false
const activeNotifications = new Set<Notification>()
const lastNotificationAt = new Map<string, number>()

export function bindSystemPowerMonitor(): void {
  if (powerMonitorBound) return
  powerMonitorBound = true
  try {
    powerMonitor.on('lock-screen', () => { systemLocked = true })
    powerMonitor.on('unlock-screen', () => { systemLocked = false })
    powerMonitor.on('suspend', () => { systemSuspended = true })
    powerMonitor.on('resume', () => { systemSuspended = false })
  } catch {
    // Non-fatal in restricted or headless test hosts.
  }
}

export function getTotalRunningTaskCount(): number {
  let total = 0
  for (const count of runningTasksByWebContents.values()) {
    total += count
  }
  return total
}

function syncPowerSaveBlocker(): void {
  const running = getTotalRunningTaskCount() + backgroundCronActiveCount > 0
  if (running && powerBlockerId === null) {
    try {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    } catch {
      powerBlockerId = null
    }
    return
  }
  if (!running && powerBlockerId !== null) {
    const id = powerBlockerId
    powerBlockerId = null
    try {
      if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id)
    } catch {
      // Ignore already-stopped blocker.
    }
  }
}

export function setRunningTaskCountForOwner(ownerId: number, rawCount: number): number {
  const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.min(999, Math.floor(rawCount)) : 0
  if (count === 0) runningTasksByWebContents.delete(ownerId)
  else runningTasksByWebContents.set(ownerId, count)
  syncPowerSaveBlocker()
  return getTotalRunningTaskCount()
}

export function setBackgroundCronActiveCount(rawCount: number): number {
  backgroundCronActiveCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.min(999, Math.floor(rawCount)) : 0
  syncPowerSaveBlocker()
  return backgroundCronActiveCount
}

export function clearRunningTasksForOwner(ownerId: number): void {
  if (!runningTasksByWebContents.delete(ownerId)) return
  syncPowerSaveBlocker()
}

export function disposeDesktopUx(): void {
  runningTasksByWebContents.clear()
  backgroundCronActiveCount = 0
  syncPowerSaveBlocker()
  activeNotifications.clear()
  lastNotificationAt.clear()
}

export function isPowerSaveBlockerActive(): boolean {
  return powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)
}

/**
 * Confirm before closing a window when there are active running tasks.
 * Returns `true` when closing is allowed, `false` when the user cancels.
 */
export function confirmCloseWithRunningTasks(win: BrowserWindow, isQuitting: boolean): boolean {
  if (isQuitting || win.isDestroyed()) return true
  const running = getTotalRunningTaskCount()
  if (running <= 0) return true
  const response = dialog.showMessageBoxSync(win, {
    type: 'warning',
    title: '仍有任务正在运行',
    message: `当前有 ${running} 个任务正在运行，确定关闭窗口吗？`,
    detail: '关闭窗口将中断正在进行中的本地操作。建议等待任务完成，或先在会话中停止任务。',
    buttons: ['继续运行', '仍然关闭'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return response === 1
}

// ==================== Native Desktop Notifications ====================

export function isWindowEffectivelyFocused(win: BrowserWindow): boolean {
  if (systemLocked || systemSuspended) return false
  if (win.isDestroyed()) return false
  return win.isVisible() && !win.isMinimized() && win.isFocused()
}

export function showDesktopNotification(win: BrowserWindow, input: DesktopNotificationInput): { shown: boolean } {
  bindSystemPowerMonitor()
  const mode = input.mode ?? 'unfocused'
  if (mode === 'off') return { shown: false }
  if (mode === 'unfocused' && isWindowEffectivelyFocused(win)) return { shown: false }
  if (!Notification.isSupported()) return { shown: false }

  const title = input.title.trim().slice(0, 120)
  const body = input.body.trim().slice(0, 300)
  if (!title) return { shown: false }

  const dedupeKey = input.dedupeKey?.trim() || `${input.sessionId}:${input.kind}`
  const now = Date.now()
  const previous = lastNotificationAt.get(dedupeKey) ?? 0
  if (now - previous < NOTIFICATION_DEDUPE_WINDOW_MS) return { shown: false }
  lastNotificationAt.set(dedupeKey, now)

  const notification = new Notification({
    title,
    body,
    silent: Boolean(input.silent)
  })
  activeNotifications.add(notification)

  const cleanup = (): void => {
    activeNotifications.delete(notification)
  }

  notification.on('click', () => {
    cleanup()
    if (win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    const payload: DesktopNotificationClickPayload = {
      sessionId: input.sessionId,
      kind: input.kind,
      ...(input.automation ? { automation: input.automation } : {})
    }
    try {
      win.webContents.send(IPC.event.desktopNotificationClicked, payload)
    } catch {
      // Window may be navigating or closing.
    }
  })
  notification.on('close', cleanup)
  notification.on('failed', cleanup)

  notification.show()
  return { shown: true }
}

// ==================== Native File Drag Out ====================

let fallbackDragIcon: Electron.NativeImage | null = null

function getFallbackDragIcon(): Electron.NativeImage {
  if (fallbackDragIcon) return fallbackDragIcon
  // Minimal 16x16 subtle document icon as PNG data URL so Electron startDrag always receives a valid non-empty icon on Windows/macOS.
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><rect x="4" y="2" width="16" height="20" rx="2.5" fill="#2d6cdf" stroke="#ffffff" stroke-width="1.5"/><path d="M8 9h8M8 13h8M8 17h5" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"/></svg>'
  fallbackDragIcon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)
  if (fallbackDragIcon.isEmpty()) {
    // 1x1 transparent PNG fallback in case SVG decoding is unavailable in a minimal test environment.
    fallbackDragIcon = nativeImage.createFromDataURL(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
    )
  }
  return fallbackDragIcon
}

export async function startNativeFileDrag(webContents: WebContents, rawFilePath: string): Promise<boolean> {
  if (webContents.isDestroyed()) return false
  const trimmed = rawFilePath.trim()
  if (!trimmed || !isAbsolute(trimmed)) return false
  const normalized = normalize(trimmed)
  if (!existsSync(normalized)) return false
  try {
    const stat = statSync(normalized)
    if (!stat.isFile()) return false
  } catch {
    return false
  }

  let icon: Electron.NativeImage | null = null
  try {
    const fileIcon = await app.getFileIcon(normalized, { size: 'normal' })
    if (fileIcon && !fileIcon.isEmpty()) icon = fileIcon
  } catch {
    // Fall back to built-in icon below.
  }

  if (webContents.isDestroyed()) return false
  webContents.startDrag({
    file: normalized,
    icon: icon ?? getFallbackDragIcon()
  })
  return true
}
