export const STREAM_BATCH_MAX_WAIT_MS = 48

export interface StreamBatchScheduler {
  /** Schedule one coalesced flush; repeated calls while pending are no-ops. */
  schedule: () => void
  /** Cancel pending frame/timer handles without running the callback. */
  cancel: () => void
  /** Cancel pending handles and invoke the flush callback immediately. */
  flushNow: () => void
  /** Whether a frame/timer race is currently armed. */
  isScheduled: () => boolean
}

export interface StreamBatchSchedulerTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void
  requestAnimationFrame?: (fn: () => void) => number
  cancelAnimationFrame?: (handle: number) => void
}

/**
 * Race requestAnimationFrame against a bounded timer fallback:
 * - Foreground windows flush aligned to display vsync (~16 ms) for smooth streaming.
 * - Background/occluded tabs where rAF pauses still flush within maxWaitMs so patches never pile up.
 */
export function createStreamBatchScheduler(
  onFlush: () => void,
  maxWaitMs = STREAM_BATCH_MAX_WAIT_MS,
  timers?: StreamBatchSchedulerTimers
): StreamBatchScheduler {
  const setTimer = timers?.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearTimer = timers?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle))
  const requestFrame =
    timers !== undefined
      ? timers.requestAnimationFrame
      : typeof globalThis.requestAnimationFrame === 'function'
        ? (fn: () => void) => globalThis.requestAnimationFrame(fn)
        : undefined
  const cancelFrame =
    timers !== undefined
      ? timers.cancelAnimationFrame
      : typeof globalThis.cancelAnimationFrame === 'function'
        ? (handle: number) => globalThis.cancelAnimationFrame(handle)
        : undefined

  let timerHandle: ReturnType<typeof setTimeout> | null = null
  let frameHandle: number | null = null

  const cancel = (): void => {
    if (timerHandle !== null) {
      clearTimer(timerHandle)
      timerHandle = null
    }
    if (frameHandle !== null) {
      cancelFrame?.(frameHandle)
      frameHandle = null
    }
  }

  const flushNow = (): void => {
    cancel()
    onFlush()
  }

  const schedule = (): void => {
    if (timerHandle !== null || frameHandle !== null) return
    timerHandle = setTimer(flushNow, maxWaitMs)
    if (requestFrame) {
      frameHandle = requestFrame(flushNow)
    }
  }

  return {
    schedule,
    cancel,
    flushNow,
    isScheduled: () => timerHandle !== null || frameHandle !== null
  }
}
