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
