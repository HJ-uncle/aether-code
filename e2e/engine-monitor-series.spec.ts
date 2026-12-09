/** Pure monitor sampling, sparkline and process-order contracts; no Electron window. */
import { expect, test } from '@playwright/test'
import type { EngineDiagnostics, EngineResourceSnapshot } from '../src/shared/engine-diagnostics'
import { createManualDiagnosticsReader } from '../src/renderer/src/features/monitoring/manual-diagnostics'
import { appendMonitorSample, appendRuntimeSample, compareProcessValues, nextProcessSort, sparklineGeometry, sparklinePoints } from '../src/renderer/src/features/monitoring/monitor-series'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function diagnostics(sampledAt: number, cpu: number | null): EngineDiagnostics {
  const resources: EngineResourceSnapshot = {
    sampledAt, scope: 'engine-process', state: 'available', pid: 42,
    cpu: { percent: cpu, intervalMs: 5000, normalization: 'one-logical-core' },
    memory: { rssBytes: 100, privateBytes: 80 },
    io: { readBytes: 1000, writeBytes: 500, readBytesPerSecond: 20, writeBytesPerSecond: 10 },
    hostMemory: { totalBytes: 200, availableBytes: 50 },
    disk: { totalBytes: 1000, availableBytes: 400, path: 'D:\\' },
    processTree: { state: 'unavailable', reason: 'fixture', rootPid: null, rootIdentity: null, partial: false, processes: [], totals: { count: 0, cpu: { percent: null, intervalMs: null }, memory: { rssBytes: null, privateBytes: null }, io: { readBytes: null, writeBytes: null, readBytesPerSecond: null, writeBytesPerSecond: null } }, sampledAt: null, collection: { durationMs: 0, cached: false } },
    collection: { durationMs: 1, cached: false }
  }
  return { identity: 'fixture', resources, storage: { state: 'unavailable', path: null, totalBytes: null, files: 0, categories: [], partial: false, scannedAt: null, durationMs: 0, cached: false }, health: { history: [], lastSuccessAt: null, lastCheckedAt: null, lastLatencyMs: null, consecutiveFailures: 0, checkIntervalMs: 5000, failureThreshold: 3, activeStreams: 0 } }
}

test('visible sampling starts immediately and schedules one subsequent read', async () => {
  const calls: Array<[boolean, boolean]> = []
  const timers: Array<() => void> = []
  const reader = createManualDiagnosticsReader({
    current: () => true, intervalMs: 5000,
    schedule: callback => { timers.push(callback); return callback },
    cancel: () => {},
    read: async (refresh, storageOnly) => { calls.push([refresh, storageOnly]); return calls.length },
    publish: () => {}, error: () => {}, busy: () => {}
  })
  reader.setVisible(true)
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toEqual([false, false])
  expect(timers).toHaveLength(1)
  timers[0]()
  await expect.poll(() => calls.length).toBe(2)
  reader.dispose()
})

test('hiding while idle cancels the scheduled read', async () => {
  let cancelled: unknown
  const reader = createManualDiagnosticsReader({
    current: () => true, intervalMs: 5000,
    schedule: () => 'timer', cancel: timer => { cancelled = timer },
    read: async () => 1, publish: () => {}, error: () => {}, busy: () => {}
  })
  reader.setVisible(true)
  await expect.poll(() => cancelled).toBeUndefined()
  reader.setVisible(false)
  expect(cancelled).toBe('timer')
  reader.dispose()
})

test('hiding cancels the timer and suppresses a late result', async () => {
  const result = deferred<number>()
  const published: number[] = []
  const errors: unknown[] = []
  let reads = 0
  let cancelled: unknown
  const reader = createManualDiagnosticsReader({
    current: () => true, intervalMs: 5000,
    schedule: () => 'timer', cancel: timer => { cancelled = timer },
    read: async () => { reads += 1; return result.promise },
    publish: value => published.push(value), error: cause => errors.push(cause), busy: () => {}
  })
  reader.setVisible(true)
  await expect.poll(() => reads).toBe(1)
  reader.setVisible(false)
  expect(cancelled).toBeUndefined()
  result.resolve(7)
  await result.promise
  await Promise.resolve()
  expect(published).toEqual([])
  expect(errors).toEqual([])
  reader.dispose()
})

test('returning while an old read is in flight starts a fresh read after it settles', async () => {
  const first = deferred<number>()
  const published: number[] = []
  let reads = 0
  const reader = createManualDiagnosticsReader({
    current: () => true, intervalMs: 5000, schedule: () => 'timer', cancel: () => {},
    read: async () => { reads += 1; return reads === 1 ? first.promise : 9 },
    publish: value => published.push(value), error: () => {}, busy: () => {}
  })
  reader.setVisible(true)
  await expect.poll(() => reads).toBe(1)
  reader.setVisible(false)
  reader.setVisible(true)
  expect(reads).toBe(1)
  first.resolve(3)
  await expect.poll(() => reads).toBe(2)
  await expect.poll(() => published).toEqual([9])
  reader.dispose()
})

test('resource history rejects duplicate and stale timestamps and keeps the latest 60', () => {
  let history = appendMonitorSample([], diagnostics(1000, 12))
  history = appendMonitorSample(history, diagnostics(1000, 99))
  expect(history).toHaveLength(1)
  expect(history[0].cpuPercent).toBe(12)
  history = appendMonitorSample(history, diagnostics(900, 8))
  expect(history.map(sample => sample.sampledAt)).toEqual([1000])
  expect(history[0].hostMemoryPercent).toBe(75)
  for (let index = 1; index <= 125; index += 1) history = appendMonitorSample(history, diagnostics(1000 + index * 1000, index))
  expect(history).toHaveLength(60)
  expect(history[0].sampledAt).toBe(67000)
  expect(history.at(-1)?.sampledAt).toBe(126000)
})

test('sparklines break at missing samples and clamp percentage trends', () => {
  expect(sparklinePoints([0, null, 50, 150], 300, 40, 100)).toBe('M0.00,40.00 L75.00,40.00 M225.00,20.00 L300.00,0.00')
  expect(sparklinePoints([null, null], 200, 32)).toBe('')
})

test('a fresh trend opens at zero on the right edge and grows leftwards', () => {
  // The first reading already draws a rise from zero instead of a lone dot.
  const single = sparklineGeometry([10], 200, 32, undefined, 60)
  expect(single.line).toBe('M196.67,32.00 L200.00,16.00')
  expect(single.last).toEqual({ x: 200, y: 16 })
  // The baseline is solid only under the drawn line; `from` is where the dashed
  // placeholder ends.
  expect(single.from).toBeCloseTo(196.67, 2)
  const pair = sparklineGeometry([10, 30], 200, 32, undefined, 60)
  expect(pair.line).toBe('M193.33,32.00 L196.67,25.60 L200.00,12.80')
  expect(pair.area).toBe('M193.33,32 L193.33,32.00 L196.67,25.60 L200.00,12.80 L200.00,32 Z')
  expect(pair.last).toEqual({ x: 200, y: 12.8 })
  expect(pair.from).toBeCloseTo(193.33, 2)
  const empty = sparklineGeometry([null], 200, 32)
  expect(empty).toEqual({ line: '', area: '', last: null, from: null })
})

test('the line opens at zero after a leading gap and in a full window', () => {
  // Rates need two consecutive samples, so the first slot is empty: the line
  // still starts on the baseline instead of floating at the first reading.
  const gap = sparklineGeometry([null, 10], 200, 32, undefined, 60)
  expect(gap.line).toBe('M196.67,32.00 L200.00,16.00')
  expect(gap.from).toBeCloseTo(196.67, 2)
  // A full window keeps room for the origin on the left edge.
  const full = sparklineGeometry(Array.from({ length: 60 }, () => 10), 200, 32, undefined, 60)
  expect(full.line.startsWith('M0.00,32.00')).toBe(true)
  expect(full.line.endsWith('L200.00,16.00')).toBe(true)
  expect(full.from).toBe(0)
})

test('a trend longer than its window keeps only the newest samples', () => {
  expect(sparklinePoints([1, 2, 3], 200, 32, 100, 2)).toBe('M0.00,32.00 L100.00,31.36 L200.00,31.04')
  expect(sparklineGeometry([1, 2, 3], 200, 32, 100, 2).from).toBe(0)
})

test('event-loop history ignores repeated and older engine samples', () => {
  let history = appendRuntimeSample([], { sampledAt: 1000, utilization: 4 })
  history = appendRuntimeSample(history, { sampledAt: 1000, utilization: 9 })
  history = appendRuntimeSample(history, { sampledAt: 500, utilization: 1 })
  expect(history).toEqual([{ sampledAt: 1000, utilization: 4 }])
  history = appendRuntimeSample(history, { sampledAt: 2000, utilization: null })
  expect(history).toHaveLength(2)
  expect(history[1].utilization).toBeNull()
})

test('process sorting cycles direction then original order and keeps missing values last', () => {
  expect(nextProcessSort(null, 'cpu')).toEqual({ key: 'cpu', direction: 'desc' })
  expect(nextProcessSort({ key: 'cpu', direction: 'desc' }, 'cpu')).toEqual({ key: 'cpu', direction: 'asc' })
  expect(nextProcessSort({ key: 'cpu', direction: 'asc' }, 'cpu')).toBeNull()
  expect(nextProcessSort(null, 'name')).toEqual({ key: 'name', direction: 'asc' })
  expect(compareProcessValues(null, 2, 'asc')).toBeGreaterThan(0)
  expect(compareProcessValues(null, 2, 'desc')).toBeGreaterThan(0)
  expect(compareProcessValues(4, 2, 'desc')).toBeLessThan(0)
})
