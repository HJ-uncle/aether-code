/** Main-process renderer crash & GPU recovery policy (pure-function test). */
import { test, expect } from '@playwright/test'
import { describeRendererGoneReason, RendererRecoveryTracker } from '../src/main/renderer-recovery'

test('RendererRecoveryTracker 在时间窗口内限制自动重载次数并升级到原生弹窗', () => {
  const tracker = new RendererRecoveryTracker({ maxAutoReloads: 2, windowMs: 60_000 })

  // Non-recoverable exits or quitting must be ignored.
  expect(tracker.onRendererGone('clean-exit', 1_000, false)).toBe('ignore')
  expect(tracker.onRendererGone('killed', 1_000, false)).toBe('ignore')
  expect(tracker.onRendererGone('oom', 1_000, true)).toBe('ignore')
  expect(tracker.recentCrashCount(1_000)).toBe(0)

  // First two recoverable crashes within 60s auto-reload.
  expect(tracker.onRendererGone('oom', 10_000)).toBe('reload')
  expect(tracker.onRendererGone('crashed', 25_000)).toBe('reload')
  expect(tracker.recentCrashCount(30_000)).toBe(2)

  // Third crash within the same 60s window escalates to native dialog.
  expect(tracker.onRendererGone('oom', 40_000)).toBe('prompt')

  // Once the first crash falls out of the window, auto-reload becomes available again.
  expect(tracker.onRendererGone('abnormal-exit', 71_000)).toBe('reload')
  expect(tracker.recentCrashCount(71_000)).toBe(2)

  // Reset clears the counter (e.g. after user clicks manual reload).
  tracker.reset()
  expect(tracker.recentCrashCount(72_000)).toBe(0)
  expect(tracker.onRendererGone('launch-failed', 72_000)).toBe('reload')
})

test('RendererRecoveryTracker 对 GPU 异常退出进行冷却防抖并忽略无关子进程', () => {
  const tracker = new RendererRecoveryTracker({ gpuCooldownMs: 15_000 })

  expect(tracker.shouldRecoverGpu('Utility', 'crashed', 1_000)).toBe(false)
  expect(tracker.shouldRecoverGpu('GPU', 'clean-exit', 1_000)).toBe(false)
  expect(tracker.shouldRecoverGpu('GPU', 'crashed', 1_000, true)).toBe(false)

  expect(tracker.shouldRecoverGpu('GPU', 'crashed', 10_000)).toBe(true)
  expect(tracker.shouldRecoverGpu('GPU', 'oom', 20_000)).toBe(false)
  expect(tracker.shouldRecoverGpu('GPU', 'oom', 25_000)).toBe(true)
})

test('describeRendererGoneReason 返回清晰的中文原因说明', () => {
  expect(describeRendererGoneReason('oom')).toContain('内存不足')
  expect(describeRendererGoneReason('crashed')).toContain('意外退出')
  expect(describeRendererGoneReason('abnormal-exit')).toContain('异常终止')
  expect(describeRendererGoneReason('launch-failed')).toContain('启动失败')
  expect(describeRendererGoneReason('integrity-failure')).toContain('完整性校验失败')
  expect(describeRendererGoneReason('custom-code')).toContain('custom-code')
})
