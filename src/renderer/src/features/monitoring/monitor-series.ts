import type { EngineDiagnostics } from '@shared/engine-diagnostics'
import { resourceFraction, usableResourceNumber } from './engine-resource-presentation'

/** One visible sample every 5 seconds: the window spans about five minutes and
 * matches the pulse strip above the trend cards. */
export const MONITOR_HISTORY_LIMIT = 60

export interface MonitorResourceSample {
  sampledAt: number
  cpuPercent: number | null
  rssBytes: number | null
  readBytesPerSecond: number | null
  writeBytesPerSecond: number | null
  hostMemoryPercent: number | null
}

/** The same cached snapshot must not become a second point on a time series. */
export function appendMonitorSample(
  history: readonly MonitorResourceSample[],
  diagnostics: EngineDiagnostics,
  limit = MONITOR_HISTORY_LIMIT
): MonitorResourceSample[] {
  const resources = diagnostics.resources
  if (resources.state !== 'available' || !usableResourceNumber(resources.sampledAt) || resources.sampledAt === 0) {
    return [...history]
  }
  const hostMemoryUsed = usableResourceNumber(resources.hostMemory.totalBytes) && usableResourceNumber(resources.hostMemory.availableBytes)
    ? Math.max(0, resources.hostMemory.totalBytes - resources.hostMemory.availableBytes) : null
  const next: MonitorResourceSample = {
    sampledAt: resources.sampledAt,
    cpuPercent: resources.cpu.percent,
    rssBytes: resources.memory.rssBytes,
    readBytesPerSecond: resources.io.readBytesPerSecond,
    writeBytesPerSecond: resources.io.writeBytesPerSecond,
    hostMemoryPercent: resourceFraction(hostMemoryUsed, resources.hostMemory.totalBytes)
  }
  if (history.some(sample => sample.sampledAt >= next.sampledAt)) return [...history]
  return [...history, next].slice(-Math.max(1, limit))
}

function niceCeil(value: number): number {
  if (!(value > 0)) return 1
  const power = 10 ** Math.floor(Math.log10(value))
  const scaled = value / power
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * power
}

export interface SparklineGeometry {
  line: string
  area: string
  last: { x: number; y: number } | null
  /** Left edge of the drawn line; the baseline before it stays a placeholder. */
  from: number | null
}

/** Line and area share one scale so the filled region always matches the
 * stroke. The newest sample sits on the right edge and older ones step left by
 * a fixed slot. One slot left of its oldest reading the line opens at zero, so
 * the trend always grows out of nothing: a first reading, a missing leading
 * sample (rates need two consecutive samples) and a full window all start on
 * the baseline instead of floating at the first usable value. */
export function sparklineGeometry(values: readonly (number | null)[], width: number, height: number, fixedMax?: number, slots = values.length): SparklineGeometry {
  const shown = values.length > slots ? values.slice(-slots) : values
  const usable = shown.filter((value): value is number => usableResourceNumber(value))
  if (usable.length === 0) return { line: '', area: '', last: null, from: null }
  const max = fixedMax ?? niceCeil(Math.max(0, ...usable) * 1.15)
  const scale = max > 0 ? max : 1
  // The origin slot comes out of the window, so a full set of readings still
  // leaves room for the zero the line starts from.
  const step = width / Math.max(1, slots)
  const origin = width - (shown.length - 1) * step
  const segments: Array<Array<{ x: number; y: number }>> = []
  let current: Array<{ x: number; y: number }> = []
  shown.forEach((value, index) => {
    if (!usableResourceNumber(value)) {
      if (current.length) segments.push(current)
      current = []
      return
    }
    current.push({ x: origin + index * step, y: height - Math.min(1, Math.max(0, value / scale)) * height })
  })
  if (current.length) segments.push(current)
  // A leading gap pushes the oldest reading rightwards, so the origin follows
  // it; with a full window it lands on the left edge, where float rounding must
  // not turn a hair below zero into a "-0.00" coordinate.
  segments[0].unshift({ x: Math.max(0, segments[0][0].x - step), y: height })
  const point = (value: { x: number; y: number }): string => `${value.x.toFixed(2)},${value.y.toFixed(2)}`
  const line = segments.map(segment => segment.map((value, index) => `${index ? 'L' : 'M'}${point(value)}`).join(' ')).join(' ')
  const area = segments.map(segment => `M${segment[0].x.toFixed(2)},${height} ${segment.map(value => `L${point(value)}`).join(' ')} L${segment[segment.length - 1].x.toFixed(2)},${height} Z`).join(' ')
  const tail = segments[segments.length - 1]
  return { line, area, last: tail[tail.length - 1], from: segments[0][0].x }
}

export function sparklinePoints(values: readonly (number | null)[], width: number, height: number, fixedMax?: number, slots?: number): string {
  return sparklineGeometry(values, width, height, fixedMax, slots).line
}

export interface MonitorRuntimeSample {
  sampledAt: number
  utilization: number | null
}

/** The engine caches runtime reads for its own minimum interval; the same
 * sampledAt must never become a second point on the event-loop trend. */
export function appendRuntimeSample(
  history: readonly MonitorRuntimeSample[],
  sample: MonitorRuntimeSample,
  limit = MONITOR_HISTORY_LIMIT
): MonitorRuntimeSample[] {
  if (!usableResourceNumber(sample.sampledAt) || sample.sampledAt === 0) return [...history]
  if (history.some(existing => existing.sampledAt >= sample.sampledAt)) return [...history]
  return [...history, { sampledAt: sample.sampledAt, utilization: sample.utilization }].slice(-Math.max(1, limit))
}

export type ProcessSortKey = 'name' | 'cpu' | 'rss' | 'pid' | 'age'
export type ProcessSortDirection = 'asc' | 'desc'
export interface ProcessSort { key: ProcessSortKey; direction: ProcessSortDirection }

/** Clicking a new column starts with its useful direction; a third click on the
 * same column restores the real process-tree order. */
export function nextProcessSort(sort: ProcessSort | null, key: ProcessSortKey): ProcessSort | null {
  const initial: ProcessSortDirection = key === 'name' ? 'asc' : 'desc'
  if (!sort || sort.key !== key) return { key, direction: initial }
  if (sort.direction !== initial) return null
  return { key, direction: initial === 'asc' ? 'desc' : 'asc' }
}

export function compareProcessValues(
  a: number | string | null,
  b: number | string | null,
  direction: ProcessSortDirection
): number {
  if (a === null) return b === null ? 0 : 1
  if (b === null) return -1
  const sign = direction === 'asc' ? 1 : -1
  return typeof a === 'string' && typeof b === 'string' ? sign * a.localeCompare(b) : sign * (Number(a) - Number(b))
}
