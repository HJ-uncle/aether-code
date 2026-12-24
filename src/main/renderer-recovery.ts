export type RendererRecoveryAction = 'ignore' | 'reload' | 'prompt'

const RECOVERABLE_REASONS = new Set([
  'crashed',
  'oom',
  'abnormal-exit',
  'launch-failed',
  'integrity-failure'
])

export interface RendererRecoveryOptions {
  maxAutoReloads?: number
  windowMs?: number
  gpuCooldownMs?: number
}

export interface UnresponsiveRendererTarget {
  isDestroyed(): boolean
  webContents: {
    isDestroyed(): boolean
    forcefullyCrashRenderer(): void
    reload(): void
  }
}

/**
 * A navigation request alone cannot recover a renderer whose event loop is
 * wedged. Terminate that renderer first; the caller reloads after the
 * render-process-gone event has been delivered.
 */
export function forceCrashUnresponsiveRenderer(
  target: UnresponsiveRendererTarget,
  onError?: (error: unknown) => void
): boolean {
  if (target.isDestroyed() || target.webContents.isDestroyed()) return false
  try {
    target.webContents.forcefullyCrashRenderer()
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

export function reloadRendererAfterCrash(
  target: UnresponsiveRendererTarget,
  onError?: (error: unknown) => void
): boolean {
  if (target.isDestroyed() || target.webContents.isDestroyed()) return false
  try {
    target.webContents.reload()
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

type UnresponsiveRecoveryDialogOptions = {
  type: 'warning'
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
  noLink: boolean
}

/**
 * Keep the unresponsive prompt independent from the hung BrowserWindow. The
 * native dialog must be able to receive a click even while its former owner is
 * not processing renderer input.
 */
export async function showUnresponsiveRecoveryDialog(
  showMessageBox: (options: UnresponsiveRecoveryDialogOptions) => Promise<{ response: number }>,
  onReload: () => void
): Promise<void> {
  const { response } = await showMessageBox({
    type: 'warning',
    title: 'Aether 页面暂时无响应',
    message: '界面长时间未响应，可能正在处理高分辨率大图或繁重渲染。',
    detail: '可以选择继续等待，或立即重新加载界面恢复操作（后台任务会继续运行）。',
    buttons: ['继续等待', '重新加载界面'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  if (response === 1) onReload()
}

/**
 * Decides whether a crashed renderer should auto-reload or escalate to a native
 * recovery dialog so a frameless window never stays permanently blank/black.
 */
export class RendererRecoveryTracker {
  private readonly maxAutoReloads: number
  private readonly windowMs: number
  private readonly gpuCooldownMs: number
  private crashTimestamps: number[] = []
  private lastGpuRecoveryAt = -Infinity

  constructor(options: RendererRecoveryOptions = {}) {
    this.maxAutoReloads = Math.max(0, options.maxAutoReloads ?? 2)
    this.windowMs = Math.max(1_000, options.windowMs ?? 60_000)
    this.gpuCooldownMs = Math.max(1_000, options.gpuCooldownMs ?? 15_000)
  }

  onRendererGone(reason: string, now = Date.now(), quitting = false): RendererRecoveryAction {
    if (quitting || !RECOVERABLE_REASONS.has(reason)) return 'ignore'
    this.prune(now)
    if (this.crashTimestamps.length < this.maxAutoReloads) {
      this.crashTimestamps.push(now)
      return 'reload'
    }
    return 'prompt'
  }

  shouldRecoverGpu(type: string, reason: string, now = Date.now(), quitting = false): boolean {
    if (quitting || type !== 'GPU' || !RECOVERABLE_REASONS.has(reason)) return false
    if (now - this.lastGpuRecoveryAt < this.gpuCooldownMs) return false
    this.lastGpuRecoveryAt = now
    return true
  }

  reset(): void {
    this.crashTimestamps = []
  }

  recentCrashCount(now = Date.now()): number {
    this.prune(now)
    return this.crashTimestamps.length
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs
    this.crashTimestamps = this.crashTimestamps.filter(ts => ts >= cutoff)
  }
}

export function describeRendererGoneReason(reason: string): string {
  switch (reason) {
    case 'oom':
      return '页面内存不足（常见于同时加载或编辑多张高分辨率大图）'
    case 'crashed':
      return '渲染进程意外退出'
    case 'abnormal-exit':
      return '渲染进程异常终止'
    case 'launch-failed':
      return '渲染进程启动失败'
    case 'integrity-failure':
      return '渲染进程完整性校验失败'
    default:
      return `渲染进程中断（${reason}）`
  }
}
