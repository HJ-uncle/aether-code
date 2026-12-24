import { app, type BrowserWindow, nativeImage, screen } from 'electron'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { normalizeTaskbarBadgeCount, taskbarBadgeText, type TaskbarBadgeAppearance } from '../shared/taskbar'
import type { UpdateSnapshot } from '../shared/updates'

type CreateCanvasFn = typeof import('@napi-rs/canvas').createCanvas
let cachedCreateCanvas: CreateCanvasFn | undefined

/** 按需加载 @napi-rs/canvas，避免冷启动即加载原生 Skia 绑定，同时保持任务栏角标同步更新语义。 */
function loadCreateCanvas(): CreateCanvasFn {
  if (!cachedCreateCanvas) {
    const base = typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json')
    const mod = createRequire(base)('@napi-rs/canvas') as typeof import('@napi-rs/canvas')
    cachedCreateCanvas = mod.createCanvas
  }
  return cachedCreateCanvas
}

export interface TaskbarDownloadProgress {
  progress: number
  mode: 'none' | 'normal' | 'indeterminate' | 'error'
}

export function resolveTaskbarDownloadProgress(
  state: Pick<UpdateSnapshot, 'phase' | 'receivedBytes' | 'totalBytes'>,
  wasDownloading = false
): TaskbarDownloadProgress {
  if (state.phase === 'downloading') {
    if (typeof state.totalBytes === 'number' && state.totalBytes > 0) {
      const ratio = Math.min(0.99, Math.max(0.01, state.receivedBytes / state.totalBytes))
      return { progress: Math.round(ratio * 100) / 100, mode: 'normal' }
    }
    return { progress: 2, mode: 'indeterminate' }
  }
  if (state.phase === 'failed' && wasDownloading) {
    return { progress: 1, mode: 'error' }
  }
  return { progress: -1, mode: 'none' }
}

const progressTrackers = new WeakMap<
  BrowserWindow,
  { lastProgress: number; lastMode: TaskbarDownloadProgress['mode']; lastSentAt: number; wasDownloading: boolean; errorTimer?: ReturnType<typeof setTimeout> }
>()

export function updateTaskbarDownloadProgress(
  window: BrowserWindow,
  state: Pick<UpdateSnapshot, 'phase' | 'receivedBytes' | 'totalBytes'>
): void {
  if (window.isDestroyed()) return
  const tracker = progressTrackers.get(window) ?? {
    lastProgress: -1,
    lastMode: 'none' as const,
    lastSentAt: 0,
    wasDownloading: false
  }
  const next = resolveTaskbarDownloadProgress(state, tracker.wasDownloading)
  tracker.wasDownloading = state.phase === 'downloading'
  const now = Date.now()

  if (tracker.errorTimer && next.mode !== 'error') {
    clearTimeout(tracker.errorTimer)
    tracker.errorTimer = undefined
  }

  const unchanged = tracker.lastMode === next.mode && tracker.lastProgress === next.progress
  const throttled =
    next.mode === 'normal' &&
    tracker.lastMode === 'normal' &&
    now - tracker.lastSentAt < 150 &&
    Math.abs(next.progress - tracker.lastProgress) < 0.02

  progressTrackers.set(window, tracker)
  if (unchanged || throttled) return

  tracker.lastMode = next.mode
  tracker.lastProgress = next.progress
  tracker.lastSentAt = now
  try {
    window.setProgressBar(next.progress, { mode: next.mode })
  } catch {
    /* Non-supported desktop environments safely ignore progress bar updates. */
  }
  if (next.mode === 'error') {
    tracker.errorTimer = setTimeout(() => {
      tracker.errorTimer = undefined
      if (window.isDestroyed()) return
      tracker.lastMode = 'none'
      tracker.lastProgress = -1
      try { window.setProgressBar(-1, { mode: 'none' }) } catch { /* ignore */ }
    }, 3000)
    tracker.errorTimer.unref?.()
  }
}

const BADGE_SIZE = 16
const BADGE_DARK = '#1b1b20'
const BADGE_LIGHT = '#ffffff'

export function updateTaskbarCompletionBadge(window: BrowserWindow, value: number, appearance: TaskbarBadgeAppearance): void {
  const count = normalizeTaskbarBadgeCount(value)
  if (process.platform === 'win32') {
    setWindowsBadge(window, count, appearance)
    return
  }
  if (process.platform === 'darwin') {
    app.dock?.setBadge(count > 0 ? taskbarBadgeText(count) : '')
    return
  }
  if (process.platform === 'linux') {
    app.setBadgeCount(count)
  }
}

function setWindowsBadge(window: BrowserWindow, count: number, appearance: TaskbarBadgeAppearance): void {
  if (window.isDestroyed()) return
  if (!count) {
    window.setOverlayIcon(null, '')
    return
  }

  const label = taskbarBadgeText(count)
  const description = `${label} 个已完成会话待查看`
  // Even asynchronous execFile must create its child synchronously on Windows.
  // Use the native overlay directly so a completion cannot block the next click.
  const scale = Math.max(2, screen.getPrimaryDisplay().scaleFactor)
  const png = createBadgePng(label, Math.round(BADGE_SIZE * scale), appearance)
  window.setOverlayIcon(nativeImage.createFromBuffer(png), description)
}

function createBadgePng(label: string, size: number, appearance: TaskbarBadgeAppearance): Buffer {
  const createCanvas = loadCreateCanvas()
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  const center = size / 2
  ctx.fillStyle = appearance === 'dark' ? BADGE_DARK : BADGE_LIGHT
  ctx.beginPath()
  ctx.arc(center, center, center, 0, Math.PI * 2)
  ctx.fill()

  const fontSize = label.length === 1 ? 13 : label.length === 2 ? 11 : 9
  ctx.fillStyle = appearance === 'dark' ? BADGE_LIGHT : BADGE_DARK
  ctx.font = `500 ${fontSize * size / BADGE_SIZE}px "Segoe UI"`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, center, center + size * 0.08, size * 0.94)

  return canvas.toBuffer('image/png')
}
