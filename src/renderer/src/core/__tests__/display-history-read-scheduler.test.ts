/** Read ordering and cancellation: no DOM or engine is needed for this contract. */
import { expect, test } from 'vitest'
import { DisplayHistoryReadScheduler } from '../engine/display-history-read-scheduler'

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test('queued explicit reads retain validity and request order', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const first = deferred()
  const events: string[] = []
  const one = scheduler.request(async current => {
    events.push('one:start')
    await first.promise
    events.push(`one:${current()}`)
    return current()
  })
  const two = scheduler.request(async current => {
    events.push(`two:${current()}`)
    return current()
  })
  await Promise.resolve()
  first.resolve()
  await expect(two).resolves.toBe(true)
  await expect(one).resolves.toBe(true)
  expect(events).toEqual(['one:start', 'one:true', 'two:true'])
})

test('idle scrolling retains only the newest background read', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const foreground = deferred()
  const explicit = scheduler.request(async () => {
    await foreground.promise
    return true
  })
  const calls: number[] = []
  const reads = [1, 2, 3].map(id => scheduler.request(async current => {
    calls.push(id)
    return current()
  }, true))
  foreground.resolve()
  await expect(explicit).resolves.toBe(true)
  expect(await Promise.all(reads)).toEqual([false, false, true])
  expect(calls).toEqual([3])
})

test('a new scroll read stops an active obsolete read without blocking foreground', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const first = deferred()
  const second = deferred()
  const old = scheduler.request(async current => {
    await first.promise
    return current()
  }, true)
  const replacement = scheduler.request(async () => {
    await second.promise
    return true
  }, true)
  const explicit = scheduler.request(async () => true)
  await expect(explicit).resolves.toBe(true)
  second.resolve()
  await expect(replacement).resolves.toBe(false)
  first.resolve()
  await expect(old).resolves.toBe(false)
})

test('session reset invalidates queued work and admits the next session', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const stale = deferred()
  const current = deferred()
  const old = scheduler.request(async valid => {
    await stale.promise
    return valid()
  })
  const next = scheduler.request(async valid => {
    await current.promise
    return valid()
  })
  scheduler.reset()
  current.resolve()
  stale.resolve()
  await expect(next).resolves.toBe(false)
  await expect(old).resolves.toBe(false)
})

test('canvas recovery waits for the viewport page to publish before reading gaps', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const gate = deferred()
  const pages: number[] = []
  const viewport = scheduler.request(async current => {
    await gate.promise
    if (current()) pages.push(10)
    return current()
  }, true)
  const recovery = scheduler.recover(async current => {
    if (!pages.includes(10)) pages.push(10)
    pages.push(0)
    return current()
  })
  gate.resolve()
  expect(await Promise.all([viewport, recovery])).toEqual([true, true])
  expect(pages).toEqual([10, 0])
})

test('reset drops queued recovery and invalidates the active viewport', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const gate = deferred()
  const viewport = scheduler.request(async current => { await gate.promise; return current() }, true)
  const recovery = scheduler.recover(async () => true)
  scheduler.reset()
  gate.resolve()
  expect(await Promise.all([viewport, recovery])).toEqual([false, false])
})

test('explicit navigation wins over an active background read', async () => {
  const scheduler = new DisplayHistoryReadScheduler()
  const background = deferred()
  const old = scheduler.request(async current => {
    await background.promise
    return current()
  }, true)
  const navigation = scheduler.request(async current => current())
  await expect(navigation).resolves.toBe(true)
  background.resolve()
  await expect(old).resolves.toBe(false)
})
