export type PrefetchDirection = 'up' | 'down' | 'idle'

export interface PrefetchRowMetric {
  top: number
  height: number
}

export interface PrefetchViewportRange {
  visibleStart: number
  visibleEnd: number
  prefetchStart: number
  prefetchEnd: number
  direction: PrefetchDirection
}

export interface PrefetchCatalogEntry {
  userMessageId: string
  forwardUserMessageId?: string
  loaded: boolean
}

const FORWARD_PREFETCH_SCREENS = 1.5
const BACKWARD_PREFETCH_SCREENS = 0.5
const IDLE_PREFETCH_SCREENS = 1.0

function firstRowAtOrAfter(rows: readonly PrefetchRowMetric[], coordinate: number): number {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (rows[middle].top + rows[middle].height <= coordinate) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Compute both the actually visible turn range and the directional prefetch
 * range in viewport-height multiples so turns load ahead of reading without
 * relying on fixed item counts.
 */
export function computePrefetchRange(
  rows: readonly PrefetchRowMetric[],
  viewportTop: number,
  viewportHeight: number,
  direction: PrefetchDirection = 'idle'
): PrefetchViewportRange {
  if (!rows.length) {
    return { visibleStart: 0, visibleEnd: 0, prefetchStart: 0, prefetchEnd: 0, direction }
  }
  const height = Math.max(1, viewportHeight)
  const visibleStart = Math.max(0, Math.min(rows.length - 1, firstRowAtOrAfter(rows, viewportTop)))
  const visibleEnd = Math.min(rows.length, Math.max(visibleStart + 1, firstRowAtOrAfter(rows, viewportTop + height) + 1))
  const aboveScreens = direction === 'up' ? FORWARD_PREFETCH_SCREENS : direction === 'down' ? BACKWARD_PREFETCH_SCREENS : IDLE_PREFETCH_SCREENS
  const belowScreens = direction === 'down' ? FORWARD_PREFETCH_SCREENS : direction === 'up' ? BACKWARD_PREFETCH_SCREENS : IDLE_PREFETCH_SCREENS
  const prefetchStart = Math.max(0, firstRowAtOrAfter(rows, viewportTop - height * aboveScreens) - 1)
  const prefetchEnd = Math.min(rows.length, firstRowAtOrAfter(rows, viewportTop + height * (1 + belowScreens)) + 1)
  return {
    visibleStart,
    visibleEnd,
    prefetchStart: Math.min(prefetchStart, visibleStart),
    prefetchEnd: Math.max(prefetchEnd, visibleEnd),
    direction
  }
}

function isEligible(
  entry: PrefetchCatalogEntry | undefined,
  loadedIds: ReadonlySet<string>,
  inFlightIds: ReadonlySet<string>,
  failedIds: ReadonlySet<string>
): entry is PrefetchCatalogEntry {
  if (!entry || entry.loaded || !entry.userMessageId) return false
  return !loadedIds.has(entry.userMessageId) &&
    !inFlightIds.has(entry.userMessageId) &&
    !failedIds.has(entry.userMessageId)
}

function scanForward(
  catalog: readonly PrefetchCatalogEntry[],
  start: number,
  end: number,
  loadedIds: ReadonlySet<string>,
  inFlightIds: ReadonlySet<string>,
  failedIds: ReadonlySet<string>
): string | null {
  const from = Math.max(0, start)
  const to = Math.min(catalog.length, end)
  for (let index = from; index < to; index++) {
    const entry = catalog[index]
    const forward = entry?.forwardUserMessageId ? { loaded: entry.loaded, userMessageId: entry.forwardUserMessageId } : entry
    if (isEligible(forward, loadedIds, inFlightIds, failedIds)) return forward.userMessageId
  }
  return null
}

function scanBackward(
  catalog: readonly PrefetchCatalogEntry[],
  start: number,
  end: number,
  loadedIds: ReadonlySet<string>,
  inFlightIds: ReadonlySet<string>,
  failedIds: ReadonlySet<string>
): string | null {
  const from = Math.max(0, start)
  const to = Math.min(catalog.length, end)
  for (let index = to - 1; index >= from; index--) {
    const entry = catalog[index]
    if (isEligible(entry, loadedIds, inFlightIds, failedIds)) return entry.userMessageId
  }
  return null
}

/**
 * Pick the next unloaded turn to prefetch by reading priority:
 * P1: currently visible turns (closest to the reading edge first),
 * P2: ahead in the current scroll direction (closest to the viewport first),
 * P3: trailing buffer behind the scroll direction.
 */
export function pickNextPrefetchTurnId(
  catalog: readonly PrefetchCatalogEntry[],
  range: PrefetchViewportRange,
  loadedIds: ReadonlySet<string>,
  inFlightIds: ReadonlySet<string>,
  failedIds: ReadonlySet<string>
): string | null {
  if (!catalog.length) return null
  // P1: currently visible turns
  const visible = range.direction === 'down'
    ? scanForward(catalog, range.visibleStart, range.visibleEnd, loadedIds, inFlightIds, failedIds)
    : scanBackward(catalog, range.visibleStart, range.visibleEnd, loadedIds, inFlightIds, failedIds)
  if (visible) return visible

  // P2: ahead in scroll direction, closest to the viewport first
  if (range.direction === 'down') {
    const ahead = scanForward(catalog, range.visibleEnd, range.prefetchEnd, loadedIds, inFlightIds, failedIds)
    if (ahead) return ahead
    return scanBackward(catalog, range.prefetchStart, range.visibleStart, loadedIds, inFlightIds, failedIds)
  }

  // Upward or idle: prioritize older turns just above the viewport, then below
  const above = scanBackward(catalog, range.prefetchStart, range.visibleStart, loadedIds, inFlightIds, failedIds)
  if (above) return above
  return scanForward(catalog, range.visibleEnd, range.prefetchEnd, loadedIds, inFlightIds, failedIds)
}
