/** Pure scheduling: foreground priority, shared-slot promotion, bounded warming and cancellation. */
import { expect, test } from '@playwright/test'
import { ThumbnailPriorityQueue, type ThumbnailPriority } from '../src/renderer/src/features/artifacts/thumbnail-priority-queue'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function run(queue: ThumbnailPriorityQueue, name: string, priority: ThumbnailPriority,
  started: string[], gate: Promise<void>, signal = new AbortController().signal): ReturnType<ThumbnailPriorityQueue['run']> {
  return queue.run(signal, priority, async () => { started.push(name); await gate })
}

test('background warming uses at most two slots and resumes after foreground work finishes', async () => {
  const queue = new ThumbnailPriorityQueue(), started: string[] = []
  const first = deferred(), second = deferred(), last = deferred()
  const foreground = Array.from({ length: 4 }, () => deferred())
  run(queue, 'warm-1', 'background', started, first.promise)
  run(queue, 'warm-2', 'background', started, second.promise)
  run(queue, 'warm-3', 'background', started, last.promise)
  const tasks = foreground.map((gate, index) => run(queue, `visible-${index}`, 'visible', started, gate.promise))
  expect(started).toEqual(['warm-1', 'warm-2', 'visible-0', 'visible-1'])
  foreground[0].resolve(); foreground[1].resolve()
  await Promise.all([tasks[0].result, tasks[1].result])
  expect(started).not.toContain('warm-3')
  foreground[2].resolve(); foreground[3].resolve()
  await Promise.all(tasks.map(task => task.result))
  expect(started).not.toContain('warm-3')
  first.resolve()
  await expect.poll(() => started.at(-1)).toBe('warm-3')
  second.resolve(); last.resolve()
})

test('visible work jumps queued near and background tasks', async () => {
  const queue = new ThumbnailPriorityQueue(), started: string[] = []
  const active = Array.from({ length: 4 }, () => deferred()), rest = deferred()
  const initial = active.map((gate, index) => run(queue, `active-${index}`, 'visible', started, gate.promise))
  const warm = run(queue, 'warm', 'background', started, rest.promise)
  const near = run(queue, 'near', 'near', started, rest.promise)
  const visible = run(queue, 'visible', 'visible', started, rest.promise)
  active[0].resolve(); await initial[0].result
  expect(started.at(-1)).toBe('visible')
  active[1].resolve(); await initial[1].result
  expect(started.at(-1)).toBe('near')
  active[2].resolve(); await initial[2].result
  expect(started).not.toContain('warm')
  rest.resolve()
  await expect.poll(() => started.at(-1)).toBe('warm')
  active[3].resolve(); await initial[3].result
  rest.resolve()
  await Promise.all([warm.result, near.result, visible.result])
})

test('promotion only raises priority and lets a promoted warmer use a foreground slot', async () => {
  const queue = new ThumbnailPriorityQueue(), started: string[] = []
  const active = Array.from({ length: 4 }, () => deferred()), rest = deferred()
  const initial = active.map((gate, index) => run(queue, `active-${index}`, 'visible', started, gate.promise))
  const promoted = run(queue, 'warm-visible', 'background', started, rest.promise)
  const near = run(queue, 'near', 'near', started, rest.promise)
  promoted.promote('visible')
  promoted.promote('background')
  expect(started).toHaveLength(4)
  active[0].resolve(); await initial[0].result
  expect(started.at(-1)).toBe('warm-visible')
  for (const gate of active) gate.resolve()
  rest.resolve()
  await Promise.all([promoted.result, near.result])
})

test('cancelling a queued task rejects it without starting its loader or consuming a slot', async () => {
  const queue = new ThumbnailPriorityQueue(), started: string[] = []
  const gates = Array.from({ length: 4 }, () => deferred())
  const initial = gates.map((gate, index) => run(queue, `visible-${index}`, 'visible', started, gate.promise))
  const controller = new AbortController()
  let loads = 0
  const cancelled = queue.run(controller.signal, 'background', async () => { loads++ })
  controller.abort()
  await expect(cancelled.result).rejects.toMatchObject({ name: 'AbortError' })
  for (const gate of gates) gate.resolve()
  await Promise.all(initial.map(task => task.result))
  expect(loads).toBe(0)
  expect(started).toHaveLength(4)
  const final = run(queue, 'after-cancel', 'visible', started, Promise.resolve())
  await final.result
  expect(started.at(-1)).toBe('after-cancel')
})
