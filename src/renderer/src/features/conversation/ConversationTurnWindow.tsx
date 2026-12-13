import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import './conversation-turn-window.css'

export const CONVERSATION_WINDOW_THRESHOLD = 50
const MAX_MOUNTED_TURNS = 24
const ESTIMATED_TURN_HEIGHT = 160
const OVERSCAN = 480

export interface ConversationWindowItem {
  id: string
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

export function ConversationTurnWindow({ items, scrollRef, handleRef, onNearEdge, onReveal, onLayout }: {
  items: readonly ConversationWindowItem[]
  scrollRef: RefObject<HTMLDivElement | null>
  handleRef?: RefObject<ConversationTurnWindowHandle | null>
  onNearEdge?: (start: number, end: number) => void
  onReveal?: (turnId: string) => void
  onLayout?: (previousRows: readonly ConversationWindowRow[], rows: readonly ConversationWindowRow[]) => void
}): JSX.Element {
  const virtual = items.length > CONVERSATION_WINDOW_THRESHOLD
  const rootRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ top: 0, height: 600, ready: false })
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [target, setTarget] = useState<{ id: string; top: boolean; token: number; offset: number; onAligned?: () => void } | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const targetToken = useRef(0)
  const itemsRef = useRef(items)
  // A child navigation effect can run before this host's layout effects. The
  // freshly committed catalog must already be visible to its reveal request.
  itemsRef.current = items
  const { rows, total } = useMemo(() => conversationWindowRows(items.map(item => item.id), heights), [items, heights])
  const previousRows = useRef<readonly ConversationWindowRow[]>([])
  const layoutCallback = useRef(onLayout)
  useLayoutEffect(() => { layoutCallback.current = onLayout }, [onLayout])
  useLayoutEffect(() => {
    const previous = previousRows.current
    previousRows.current = rows
    // Revealing a distant row changes the measured window before it scrolls.
    // Compensating for the old reading anchor here would undo that explicit jump.
    if (previous.length && !target) layoutCallback.current?.(previous, rows)
  }, [rows])
  const { start, end } = virtual ? conversationWindowRange(rows, viewport.top, viewport.height) : { start: 0, end: rows.length }
  const visible = rows.slice(start, end)
  const focusedRow = focused && !visible.some(row => row.id === focused) ? rows.find(row => row.id === focused) : undefined
  if (focusedRow) visible.push(focusedRow)
  if (target && !visible.some(row => row.id === target.id)) {
    const row = rows.find(row => row.id === target.id)
    if (row) visible.push(row)
  }
  visible.sort((a, b) => a.index - b.index)
  const measure = useCallback((id: string, height: number): void => {
    if (height <= 0) return
    setHeights(previous => Math.abs((previous.get(id) ?? 0) - height) < 0.5 ? previous : new Map(previous).set(id, height))
  }, [])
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
    const root = rootRef.current, parent = scrollRef.current
    if (!root || !parent || !virtual) return
    let frame = 0
    const update = (): void => {
      frame = 0
      const bounds = root.getBoundingClientRect(), pane = parent.getBoundingClientRect()
      // The root is already displaced by the current scroll offset. Recover its
      // document-space viewport coordinate once, not once for each coordinate.
      const top = pane.top + parent.clientTop - bounds.top
      setViewport(previous => previous.ready && Math.abs(previous.top - top) < 0.5 && previous.height === parent.clientHeight ? previous : { top, height: parent.clientHeight, ready: true })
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
    const root = rootRef.current, parent = scrollRef.current
    const row = root?.querySelector<HTMLElement>(`:scope > [data-window-turn="${CSS.escape(target.id)}"] [data-turn-id]`)
    if (!root || !parent || !row) return
    const align = (): void => {
      parent.scrollTop = target.top ? 0 : Math.max(0, parent.scrollTop + row.getBoundingClientRect().top - parent.getBoundingClientRect().top - target.offset)
      setTarget(current => current?.token === target.token ? null : current)
      target.onAligned?.()
    }
    // ResizeObserver fires after layout; one frame includes the first real height.
    const frame = requestAnimationFrame(align)
    return () => cancelAnimationFrame(frame)
  }, [target, scrollRef])
  const byId = useMemo(() => new Map(items.map(item => [item.id, item])), [items])
  return <div ref={rootRef} className={`conversation-turn-window${virtual ? ' is-virtual' : ''}`}
    data-virtualized={virtual || undefined} data-window-start={start} data-window-end={end}
    style={virtual ? { height: total } : undefined}>
    {(virtual ? visible : rows).map(row => <div key={row.id} data-window-turn={row.id}
      className="conversation-turn-window__row" style={virtual ? { top: row.top } : undefined}
      onFocusCapture={() => setFocused(row.id)} onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(current => current === row.id ? null : current)
      }}>
      <MeasuredTurn id={row.id} onMeasure={measure}>{byId.get(row.id)!.node}</MeasuredTurn>
    </div>)}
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
