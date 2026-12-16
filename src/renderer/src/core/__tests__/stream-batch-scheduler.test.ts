import { describe, expect, test } from 'vitest'
import { createStreamBatchScheduler, STREAM_BATCH_MAX_WAIT_MS } from '../engine/stream-batch-scheduler'

function createFakeTimers() {
  let nextTimerId = 1
  let nextFrameId = 1
  const timers = new Map<number, { fn: () => void; ms: number }>()
  const frames = new Map<number, () => void>()
  return {
    timers,
    frames,
    api: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++
        timers.set(id, { fn, ms })
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        timers.delete(handle as unknown as number)
      },
      requestAnimationFrame: (fn: () => void) => {
        const id = nextFrameId++
        frames.set(id, fn)
        return id
      },
      cancelAnimationFrame: (handle: number) => {
        frames.delete(handle)
      }
    }
  }
}

describe('stream-batch-scheduler', () => {
  test('coalesces repeated schedule calls and flushes once when rAF wins in foreground', () => {
    const fake = createFakeTimers()
    let flushes = 0
    const scheduler = createStreamBatchScheduler(() => { flushes++ }, STREAM_BATCH_MAX_WAIT_MS, fake.api)

    scheduler.schedule()
    scheduler.schedule()
    scheduler.schedule()

    expect(scheduler.isScheduled()).toBe(true)
    expect(fake.frames.size).toBe(1)
    expect(fake.timers.size).toBe(1)
    expect([...fake.timers.values()][0].ms).toBe(STREAM_BATCH_MAX_WAIT_MS)

    const [frameId, frameCallback] = [...fake.frames.entries()][0]
    fake.frames.delete(frameId)
    frameCallback()

    expect(flushes).toBe(1)
    expect(scheduler.isScheduled()).toBe(false)
    // Winning rAF must disarm the fallback timer so it does not double-flush.
    expect(fake.timers.size).toBe(0)
  })

  test('falls back to bounded 48ms timer when rAF is throttled in background tabs', () => {
    const fake = createFakeTimers()
    let flushes = 0
    const scheduler = createStreamBatchScheduler(() => { flushes++ }, STREAM_BATCH_MAX_WAIT_MS, fake.api)

    scheduler.schedule()
    const [timerId, entry] = [...fake.timers.entries()][0]
    fake.timers.delete(timerId)
    entry.fn()

    expect(flushes).toBe(1)
    expect(scheduler.isScheduled()).toBe(false)
    // Winning timer must cancel the stale rAF handle.
    expect(fake.frames.size).toBe(0)
  })

  test('cancel and flushNow clear all pending handles cleanly', () => {
    const fake = createFakeTimers()
    let flushes = 0
    const scheduler = createStreamBatchScheduler(() => { flushes++ }, STREAM_BATCH_MAX_WAIT_MS, fake.api)

    scheduler.schedule()
    scheduler.cancel()
    expect(flushes).toBe(0)
    expect(scheduler.isScheduled()).toBe(false)
    expect(fake.frames.size).toBe(0)
    expect(fake.timers.size).toBe(0)

    scheduler.schedule()
    scheduler.flushNow()
    expect(flushes).toBe(1)
    expect(scheduler.isScheduled()).toBe(false)
    expect(fake.frames.size).toBe(0)
    expect(fake.timers.size).toBe(0)
  })

  test('works without requestAnimationFrame in non-DOM environments', () => {
    const fake = createFakeTimers()
    let flushes = 0
    const scheduler = createStreamBatchScheduler(() => { flushes++ }, 48, {
      setTimeout: fake.api.setTimeout,
      clearTimeout: fake.api.clearTimeout
    })

    scheduler.schedule()
    expect(fake.frames.size).toBe(0)
    expect(fake.timers.size).toBe(1)
    const [timerId, entry] = [...fake.timers.entries()][0]
    fake.timers.delete(timerId)
    entry.fn()
    expect(flushes).toBe(1)
  })
})
