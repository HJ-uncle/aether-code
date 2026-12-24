import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { computePrefetchRange, type PrefetchDirection, type PrefetchViewportRange } from './conversation-history-prefetch'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import './conversation-turn-window.css'

export const CONVERSATION_WINDOW_THRESHOLD = 16
export const CONVERSATION_WINDOW_PINNED_TAIL = 6
const MAX_MOUNTED_TURNS = 24
const ESTIMATED_TURN_HEIGHT = 160
const OVERSCAN = 480

export interface ConversationWindowEntry {
  id: string
  gap?: boolean
  messages?: readonly ChatMessage[]
}

// Count existing strings only. Timeline items mirror content/thinking and should
// not charge the same text twice. Never scan message bodies or serialize tools.
const WINDOW_CONTENT_BUDGET = 32 * 1024
export function shouldWindowConversation(items: readonly ConversationWindowEntry[]): boolean {
  if (items.length > CONVERSATION_WINDOW_THRESHOLD || items.some(item => item.gap)) return true
  if (items.length < 4) return false
  let remaining = WINDOW_CONTENT_BUDGET
  for (const item of items) {
    if (!item.messages) continue
    for (const message of item.messages) {
      remaining -= message.content.length + message.thinking.length
      if (remaining <= 0) return true
      for (const tool of message.tools) {
        remaining -= tool.args.length + tool.result.length + (tool.error?.length ?? 0)
        if (remaining <= 0) return true
      }
    }
  }
  return false
}
export interface ConversationWindowItem extends ConversationWindowEntry {
  node: ReactNode
}
export interface ConversationTurnWindowHandle {
  /** Mount first, then use the real measured position to align the turn. */
  reveal: (turnId: string, top?: boolean, onAligned?: () => void, offset?: number) => boolean
}
export interface ConversationWindowRow {
  id: string
  index: number
  top: number
  height: number
}
export function conversationWindowRows(ids: readonly string[], heights: ReadonlyMap<string, number>, estimate = ESTIMATED_TURN_HEIGHT): { rows: ConversationWindowRow[]; total: number } {
  let top = 0
  const rows = ids.map((id, index) => {
    const height = heights.get(id) ?? estimate
    const row = { id, index, top, height }
    top += height
    return row
  })
  return { rows, total: top }
}
export function conversationWindowRange(rows: readonly ConversationWindowRow[], top: number, viewport: number, overscan = OVERSCAN, maximum = MAX_MOUNTED_TURNS): { start: number; end: number } {
  if (!rows.length) return { start: 0, end: 0 }
  const first = (coordinate: number): number => {
    let low = 0, high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (rows[middle].top + rows[middle].height <= coordinate) low = middle + 1
      else high = middle
    }
    return low
  }
  const center = first(Math.max(0, top))
  let start = Math.max(0, first(top - overscan) - 1)
  let end = Math.min(rows.length, first(top + viewport + overscan) + 1)
  if (end - start > maximum) {
    start = Math.max(0, Math.min(center - Math.floor(maximum / 3), rows.length - maximum))
    end = start + maximum
  }
  return { start, end }
}

/** Combine the viewport window with the pinned live tail and any focused/target row
 * so streaming turns at the bottom never unmount/remount while scrolling history,
 * while still honoring the bounded mount budget. */
export function conversationWindowVisibleRows(
  rows: readonly ConversationWindowRow[],
  start: number,
  end: number,
  extraIds?: readonly (string | null | undefined)[],
  pinnedTail = 0,
  maximum = MAX_MOUNTED_TURNS
): ConversationWindowRow[] {
  if (!rows.length) return []
  const included = new Set<number>()
  let clampedStart = Math.max(0, start)
  let clampedEnd = Math.min(rows.length, end)
  const tailCount = Math.min(rows.length, Math.max(0, pinnedTail))
  const tailStart = rows.length - tailCount
  if (tailCount > 0) {
    const overlap = Math.max(0, Math.min(clampedEnd, rows.length) - Math.max(clampedStart, tailStart))
    const tailAdded = tailCount - overlap
    const maxWindow = Math.max(1, maximum - tailAdded)
    if (clampedEnd - clampedStart > maxWindow) {
      const center = Math.floor((clampedStart + clampedEnd) / 2)
      clampedStart = Math.max(0, Math.min(center - Math.floor(maxWindow / 2), rows.length - maxWindow))
      clampedEnd = Math.min(rows.length, clampedStart + maxWindow)
    }
  }
  for (let index = clampedStart; index < clampedEnd; index++) included.add(index)
  for (let index = tailStart; index < rows.length; index++) included.add(index)
  if (extraIds?.length) {
    for (const id of extraIds) {
      if (!id) continue
      const found = rows.find(row => row.id === id)
      if (found) included.add(found.index)
    }
  }
  return [...included].sort((a, b) => a - b).map(index => rows[index])
}

export function ConversationTurnWindow<T extends ConversationWindowEntry = ConversationWindowItem>({
  items,
  catalogCount = items.length,
  renderItem,
  sessionKey,
  initialHeights,
  onHeightsChange,
  pinTail = 0,
  followTail = false,
  scrollRef,
  handleRef,
  onNearEdge,
  onViewportRange,
  onReveal,
  onLayout
}: {
  items: readonly T[]
  catalogCount?: number
  renderItem?: (item: T, index: number) => ReactNode
  /** Identifies the active session so reusing this window instance swaps height caches cleanly. */
  sessionKey?: string
  /** Cached real turn heights from a previous visit to this session, avoiding 160px cold-estimate jumps. */
  initialHeights?: ReadonlyMap<string, number>
  /** Persists measured turn heights so switching back to this session renders at real heights on frame 1. */
  onHeightsChange?: (heights: ReadonlyMap<string, number>) => void
  /** Number of trailing turns to keep mounted during active streaming in virtual mode. */
  pinTail?: number
  followTail?: boolean
  scrollRef: RefObject<HTMLDivElement | null>
  handleRef?: RefObject<ConversationTurnWindowHandle | null>
  onNearEdge?: (start: number, end: number) => void
  onViewportRange?: (range: PrefetchViewportRange) => void
  onReveal?: (turnId: string) => void
  onLayout?: (previousRows: readonly ConversationWindowRow[], rows: readonly ConversationWindowRow[]) => void
}): JSX.Element {
  // Keep the measured subtree (including focus and open process panels) when
  // the last gap disappears. A different session makes its own layout choice.
  const layoutMode = useRef({ sessionKey, virtual: false })
  const virtual = useMemo(() => shouldWindowConversation(items), [items]) ||
    (layoutMode.current.sessionKey === sessionKey && layoutMode.current.virtual)
  useLayoutEffect(() => { layoutMode.current = { sessionKey, virtual } }, [sessionKey, virtual])
  const rootRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState<{ top: number; height: number; ready: boolean; direction: PrefetchDirection }>({ top: 0, height: 600, ready: false, direction: 'idle' })
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => (initialHeights?.size ? new Map(initialHeights) : new Map()))
  const heightsRef = useRef<ReadonlyMap<string, number>>(heights)
  heightsRef.current = heights
  const heightsChangeCallback = useRef(onHeightsChange)
  const activeSessionKeyRef = useRef(sessionKey)
  useLayoutEffect(() => { heightsChangeCallback.current = onHeightsChange }, [onHeightsChange])
  const [target, setTarget] = useState<{ id: string; top: boolean; token: number; offset: number; onAligned?: () => void } | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const targetToken = useRef(0)
  const itemsRef = useRef(items)
  // A child navigation effect can run before this host's layout effects. The
  // freshly committed catalog must already be visible to its reveal request.
  itemsRef.current = items
  const idsCache = useRef<readonly string[]>([])
  const itemIds = useMemo(() => {
    const previous = idsCache.current
    if (previous.length === items.length && items.every((item, index) => item.id === previous[index])) {
      return previous
    }
    const next = items.map(item => item.id)
    idsCache.current = next
    return next
  }, [items])
  const { rows, total } = useMemo(
    () => (virtual ? conversationWindowRows(itemIds, heights) : { rows: [] as ConversationWindowRow[], total: 0 }),
    [virtual, itemIds, heights]
  )
  const previousRows = useRef<readonly ConversationWindowRow[]>([])
  const layoutCallback = useRef(onLayout)
  useLayoutEffect(() => { layoutCallback.current = onLayout }, [onLayout])
  useLayoutEffect(() => {
    if (activeSessionKeyRef.current === sessionKey) return
    // Persist the outgoing session's measured heights before switching to the incoming cache.
    if (measureFrameRef.current) {
      cancelAnimationFrame(measureFrameRef.current)
      measureFrameRef.current = 0
    }
    if (pendingHeightsRef.current.size > 0) {
      const merged = new Map(heightsRef.current)
      for (const [id, height] of pendingHeightsRef.current) merged.set(id, height)
      heightsRef.current = merged
      pendingHeightsRef.current.clear()
    }
    if (heightsRef.current.size > 0) heightsChangeCallback.current?.(heightsRef.current)
    activeSessionKeyRef.current = sessionKey
    previousRows.current = []
    const restored = initialHeights?.size ? new Map(initialHeights) : new Map<string, number>()
    heightsRef.current = restored
    setHeights(restored)
    setTarget(null)
    setFocused(null)
  }, [sessionKey, initialHeights])
  useLayoutEffect(() => {
    const previous = previousRows.current
    previousRows.current = rows
    // Revealing a distant row changes the measured window before it scrolls.
    // Compensating for the old reading anchor here would undo that explicit jump.
    if (virtual && rows.length && !target && previous !== rows) layoutCallback.current?.(previous, rows)
  }, [virtual, rows, target])
  // During follow, scroll events describe the previous height map. Anchor the
  // window to its end instead of chasing those coordinates through old turns.
  const atTail = followTail && !target
  const windowTop = atTail ? Math.max(0, total - viewport.height) : viewport.top
  const { start, end } = virtual ? conversationWindowRange(rows, windowTop, viewport.height) : { start: 0, end: items.length }
  const visible = useMemo(
    () => (virtual ? conversationWindowVisibleRows(rows, start, end, [focused, target?.id], pinTail) : []),
    [virtual, rows, start, end, focused, target?.id, pinTail]
  )
  // Coalesce concurrent ResizeObserver callbacks into one state update per frame.
  const pendingHeightsRef = useRef<Map<string, number>>(new Map())
  const measureFrameRef = useRef(0)
  const flushPendingHeights = useCallback((): void => {
    if (measureFrameRef.current) {
      cancelAnimationFrame(measureFrameRef.current)
      measureFrameRef.current = 0
    }
    const pending = pendingHeightsRef.current
    if (pending.size === 0) return
    pendingHeightsRef.current = new Map()
    setHeights(previous => {
      let next: Map<string, number> | null = null
      for (const [id, height] of pending) {
        if (Math.abs((previous.get(id) ?? 0) - height) < 0.5) continue
        next ??= new Map(previous)
        next.set(id, height)
      }
      if (next) {
        // Gap identities change as pages arrive. They are not durable anchors.
        const gaps = new Set(itemsRef.current.filter(item => item.gap).map(item => item.id))
        for (const id of next.keys()) if (id.startsWith('gap:') && !gaps.has(id)) next.delete(id)
        heightsRef.current = next
        heightsChangeCallback.current?.(next)
        return next
      }
      return previous
    })
  }, [])
  const measure = useCallback((id: string, height: number): void => {
    if (height <= 0) return
    pendingHeightsRef.current.set(id, height)
    if (!measureFrameRef.current) {
      measureFrameRef.current = requestAnimationFrame(flushPendingHeights)
    }
  }, [flushPendingHeights])
  useLayoutEffect(() => {
    if (!virtual) {
      if (measureFrameRef.current) {
        cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = 0
      }
      pendingHeightsRef.current.clear()
    }
    return () => {
      if (measureFrameRef.current) {
        cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = 0
      }
      if (pendingHeightsRef.current.size > 0) {
        const merged = new Map(heightsRef.current)
        for (const [id, height] of pendingHeightsRef.current) merged.set(id, height)
        heightsRef.current = merged
        pendingHeightsRef.current.clear()
      }
      if (heightsRef.current.size > 0) heightsChangeCallback.current?.(heightsRef.current)
    }
  }, [virtual])
  // Child layout effects have measured the newly mounted rows. Commit their
  // heights before paint; later observer notifications still coalesce per frame.
  useLayoutEffect(() => {
    if (virtual && atTail && pendingHeightsRef.current.size) flushPendingHeights()
  }, [virtual, atTail, start, end, itemIds, flushPendingHeights])
  const revealCallback = useRef(onReveal)
  useLayoutEffect(() => { revealCallback.current = onReveal }, [onReveal])
  useImperativeHandle(handleRef, () => ({
    reveal: (turnId, top = false, onAligned, offset = 8) => {
      if (!itemsRef.current.some(item => item.id === turnId)) return false
      revealCallback.current?.(turnId)
      setTarget({ id: turnId, top, token: ++targetToken.current, onAligned, offset })
      return true
    }
  }), [])
  useLayoutEffect(() => {
    if (!virtual || !onNearEdge || !viewport.ready) return
    // The host checks every row in this window, including holes between the
    // ten-turn pages. It owns de-duplication so failed reads remain retryable.
    if (end > start) onNearEdge(start, end)
  }, [virtual, onNearEdge, start, end, viewport.ready])
  useLayoutEffect(() => {
    if (!onViewportRange || !items.length) return
    if (!virtual) {
      onViewportRange({
        visibleStart: 0,
        visibleEnd: items.length,
        prefetchStart: 0,
        prefetchEnd: items.length,
        // All rows are mounted. Read from the first gap because display pages
        // extend forward from the anchor, even when opening at the bottom.
        direction: 'down'
      })
      return
    }
    if (!viewport.ready || target) return
    // Never queue a gap read using the estimates from before the first layout.
    // A settled tail only fills actual holes on screen, not an idle buffer
    // behind it (which can otherwise compete with the next session click).
    if (atTail && visible.some(row => !heights.has(row.id))) return
    const range = computePrefetchRange(rows, windowTop, viewport.height, viewport.direction)
    onViewportRange(atTail ? { ...range, direction: 'idle', prefetchStart: range.visibleStart } : range)
  }, [virtual, onViewportRange, items, rows, windowTop, viewport.height, viewport.ready, viewport.direction, atTail, heights, visible, target])
  // A cache hit can mount the virtual list in the same commit as its scroll
  // parent. The parent's ref is not attached yet in the child's layout effect.
  // Subscribe after refs are attached, then sample the already restored position.
  useEffect(() => {
    const root = rootRef.current, parent = scrollRef.current
    if (!root || !parent || !virtual) return
    let frame = 0
    const update = (): void => {
      frame = 0
      const bounds = root.getBoundingClientRect(), pane = parent.getBoundingClientRect()
      // The root is already displaced by the current scroll offset. Recover its
      // document-space viewport coordinate once, not once for each coordinate.
      const top = pane.top + parent.clientTop - bounds.top
      setViewport(previous => {
        if (previous.ready && Math.abs(previous.top - top) < 0.5 && previous.height === parent.clientHeight) return previous
        const delta = previous.ready ? top - previous.top : 0
        const direction: PrefetchDirection = delta < -1 ? 'up' : delta > 1 ? 'down' : previous.direction
        return { top, height: parent.clientHeight, ready: true, direction }
      })
    }
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(update) }
    const observer = new ResizeObserver(schedule)
    observer.observe(root)
    observer.observe(parent)
    parent.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    update()
    return () => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      parent.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [virtual, scrollRef])
  useLayoutEffect(() => {
    if (!target) return
    if (virtual && pendingHeightsRef.current.size > 0) flushPendingHeights()
    const root = rootRef.current, parent = scrollRef.current
    const row = root?.querySelector<HTMLElement>(`:scope > [data-window-turn="${CSS.escape(target.id)}"] [data-turn-id]`)
    if (!root || !parent || !row) return
    const align = (): void => {
      parent.scrollTop = target.top ? 0 : Math.max(0, parent.scrollTop + row.getBoundingClientRect().top - parent.getBoundingClientRect().top - target.offset)
      // Keep the new viewport mounted when dropping the explicit target, even
      // if the native scroll event arrives a frame later.
      if (virtual) {
        const scrollTop = parent.getBoundingClientRect().top + parent.clientTop - root.getBoundingClientRect().top
        setViewport(previous => ({ ...previous, top: scrollTop }))
      }
      setTarget(current => current?.token === target.token ? null : current)
      target.onAligned?.()
    }
    // If the target row already has a measured height (e.g. restored from session
    // height cache), align synchronously before paint to avoid a one-frame jump.
    if (!virtual || heightsRef.current.has(target.id)) {
      align()
      return
    }
    // ResizeObserver fires after layout; one frame includes the first real height.
    const frame = requestAnimationFrame(align)
    return () => cancelAnimationFrame(frame)
  }, [target, scrollRef, virtual, flushPendingHeights])
  const renderEntry = (item: T, index: number): ReactNode =>
    renderItem ? renderItem(item, index) : (item as unknown as ConversationWindowItem).node
  return <div ref={rootRef} className={`conversation-turn-window${virtual ? ' is-virtual' : ''}`}
    data-virtualized={virtual || undefined} data-window-start={start} data-window-end={end}
    data-window-count={catalogCount} data-layout-count={items.length}
    style={virtual ? { height: total } : undefined}>
    {virtual
      ? visible.map(row => {
          const item = items[row.index]
          if (!item) return null
          return (
            <div key={row.id} data-window-turn={row.id}
              className="conversation-turn-window__row" style={{ top: row.top }}
              onFocusCapture={() => setFocused(row.id)} onBlurCapture={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setFocused(current => current === row.id ? null : current)
              }}>
              <MeasuredTurn id={row.id} onMeasure={measure}>{renderEntry(item, row.index)}</MeasuredTurn>
            </div>
          )
        })
      : items.map((item, index) => (
          <div key={item.id} data-window-turn={item.id} className="conversation-turn-window__row">
            {renderEntry(item, index)}
          </div>
        ))}
  </div>
}
function MeasuredTurn({ id, onMeasure, children }: { id: string; onMeasure: (id: string, height: number) => void; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const update = (): void => {
      const child = element.firstElementChild
      const margin = child ? Number.parseFloat(getComputedStyle(child).marginBottom) || 0 : 0
      onMeasure(id, element.getBoundingClientRect().height + margin)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    update()
    return () => observer.disconnect()
  }, [id, onMeasure])
  return <div ref={ref} className="conversation-turn-window__measure">{children}</div>
}
