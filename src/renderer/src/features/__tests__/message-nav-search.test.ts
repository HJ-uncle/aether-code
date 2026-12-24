/** Pure navigation search: preserve ordered-prefix selection while bounding
 * geometry reads for large transcripts; no Electron or engine is launched. */
import { expect, test } from 'vitest'
import { resolveActiveNavId, resolveOrderedNavIndex, resolveScrubNavIndex, navWaveWindow } from '../conversation/shared/message-nav'

test('ordered search preserves the linear prefix rule at boundaries and equal tops', () => {
  const anchors = [-18.5, 0, 0, 35.25, 190, 190, 740].map((top, index) => ({ id: `turn-${index}`, top }))
  for (const probe of [-100, -18.5, -18.49, -.01, 0, .01, 35.249, 35.25, 189.99, 190, 740, 10000]) {
    const index = resolveOrderedNavIndex(anchors.length, probe, index => anchors[index].top)
    expect(anchors[index]?.id ?? null, `probe ${probe}`).toBe(resolveActiveNavId(anchors, probe))
  }
  expect(resolveOrderedNavIndex(0, 0, () => { throw new Error('Empty lists must not read geometry') })).toBe(-1)
})

test('1000 ordered turns use at most ten lazy geometry reads for any active turn', () => {
  const anchors = Array.from({ length: 1000 }, (_, index) => ({ id: `turn-${index}`, top: index * 31.5 }))
  for (const probe of [-1, ...anchors.flatMap(anchor => [anchor.top, anchor.top + 15.75]), 100000]) {
    const reads: number[] = []
    const index = resolveOrderedNavIndex(anchors.length, probe, index => { reads.push(index); return anchors[index].top })
    expect(anchors[index]?.id ?? null).toBe(resolveActiveNavId(anchors, probe))
    expect(reads.length, `geometry reads for ${probe}`).toBeLessThanOrEqual(10)
    expect(new Set(reads).size).toBe(reads.length)
  }
})

test('a fresh search follows disclosure height changes and does not reuse stale offsets', () => {
  const tops = [0, 90, 180, 270]
  expect(resolveOrderedNavIndex(tops.length, 200, index => tops[index])).toBe(2)
  // Opening the first turn pushes every later anchor below the reading probe.
  for (let index = 1; index < tops.length; index++) tops[index] += 350
  expect(resolveOrderedNavIndex(tops.length, 200, index => tops[index])).toBe(0)
  expect(resolveOrderedNavIndex(tops.length, 800, index => tops[index])).toBe(3)
})

test('long navigation keeps a bounded window while preserving absolute offsets and edge reachability', () => {
  for (const count of [0, 2, 26, 40, 41, 5000]) {
    for (const offset of [-20, 0, 299, 460.5, 480, 5100, 60001.5, 119520, 300000]) {
      const top = Math.min(Math.max(offset, 0), Math.max(0, count * 24 - 480))
      const { start, end, before, after } = navWaveWindow(count, offset)
      expect(start).toBeGreaterThanOrEqual(0)
      expect(end).toBeLessThanOrEqual(count)
      expect(end - start).toBe(Math.min(count, 40))
      expect(start).toBeLessThanOrEqual(Math.floor(top / 24))
      expect(end).toBeGreaterThanOrEqual(Math.min(count, Math.ceil((top + 480) / 24)))
      expect(before).toBe(24 * start)
      expect(before + 24 * (end - start) + after).toBe(count * 24)
    }
  }
})

test('scrub index maps vertical pointer position with scroll offset and clamps bounds', () => {
  expect(resolveScrubNavIndex(100, 100, 0, 24, 0)).toBe(-1)
  expect(resolveScrubNavIndex(50, 100, 0, 24, 5)).toBe(0)
  expect(resolveScrubNavIndex(100, 100, 0, 24, 5)).toBe(0)
  expect(resolveScrubNavIndex(123.9, 100, 0, 24, 5)).toBe(0)
  expect(resolveScrubNavIndex(124, 100, 0, 24, 5)).toBe(1)
  expect(resolveScrubNavIndex(124, 100, 48, 24, 5)).toBe(3)
  expect(resolveScrubNavIndex(500, 100, 48, 24, 5)).toBe(4)
})
