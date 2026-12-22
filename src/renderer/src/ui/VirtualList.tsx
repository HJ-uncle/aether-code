import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type Key,
  type ReactNode
} from 'react'
import './virtual-primitives.css'

export const DEFAULT_VIRTUAL_LIST_THRESHOLD = 40

export interface VirtualListProps<T> {
  items: readonly T[]
  itemKey: (item: T, index: number) => Key
  itemHeight: number | ((item: T, index: number) => number)
  renderItem: (item: T, index: number) => ReactNode
  className?: string
  /** Optional CSS selector for the enclosing scrollable container. */
  scrollParentSelector?: string
  /** Optional explicit max-height to make the list itself scrollable. */
  maxHeight?: number
  overscan?: number
  threshold?: number
  /** Keys whose rows stay mounted even when scrolled out of viewport (e.g. expanded details). */
  retainedKeys?: ReadonlySet<Key>
}

interface PositionedRow<T> {
  item: T
  key: Key
  index: number
  top: number
  height: number
}

function findScrollParent(element: HTMLElement, selector?: string): HTMLElement | null {
  if (selector) {
    const matched = element.parentElement?.closest<HTMLElement>(selector)
    if (matched) return matched
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = getComputedStyle(parent).overflowY
    if (/(auto|scroll|overlay)/.test(overflowY)) return parent
  }
  return null
}

function firstVisibleIndex<T>(rows: readonly PositionedRow<T>[], coordinate: number): number {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const row = rows[middle]
    if (row.top + row.height <= coordinate) low = middle + 1
    else high = middle
  }
  return low
}

function MeasuredVirtualRow({
  rowKey,
  top,
  measurementVersion,
  onMeasure,
  children
}: {
  rowKey: Key
  top: number
  measurementVersion: number
  onMeasure: (key: Key, height: number) => void
  children: ReactNode
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = (): void => {
      const rect = element.getBoundingClientRect()
      if (rect.height > 0) onMeasure(rowKey, rect.height)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [rowKey, measurementVersion, onMeasure])

  return (
    <div
      ref={ref}
      className="ui-virtual-list__row"
      style={{ transform: `translateY(${top}px)` }}
    >
      {children}
    </div>
  )
}

/**
 * Shared zero-dependency virtual list primitive supporting variable measured row heights,
 * both parent-scroll and self-scroll containers, and retained mounted rows for expanded items.
 */
export function VirtualList<T>({
  items,
  itemKey,
  itemHeight,
  renderItem,
  className = '',
  scrollParentSelector,
  maxHeight,
  overscan = 240,
  threshold = DEFAULT_VIRTUAL_LIST_THRESHOLD,
  retainedKeys
}: VirtualListProps<T>): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const selfScroll = typeof maxHeight === 'number' && maxHeight > 0
  const [viewport, setViewport] = useState({ top: 0, height: selfScroll ? maxHeight : 600 })
  const [heights, setHeights] = useState<ReadonlyMap<Key, number>>(() => new Map())
  const [measurementVersion, setMeasurementVersion] = useState(0)
  const virtual = items.length > threshold

  const onMeasure = useCallback((key: Key, height: number): void => {
    if (height <= 0) return
    setHeights((previous) => {
      if (Math.abs((previous.get(key) ?? 0) - height) < 0.5) return previous
      const next = new Map(previous)
      next.set(key, height)
      return next
    })
  }, [])

  const { rows, rowsByKey, totalHeight } = useMemo(() => {
    let top = 0
    const nextRows = items.map((item, index): PositionedRow<T> => {
      const key = itemKey(item, index)
      const estimate = typeof itemHeight === 'number' ? itemHeight : itemHeight(item, index)
      const height = heights.get(key) ?? Math.max(1, estimate)
      const row = { item, key, index, top, height }
      top += height
      return row
    })
    return {
      rows: nextRows,
      rowsByKey: new Map(nextRows.map((row) => [row.key, row])),
      totalHeight: top
    }
  }, [items, itemKey, itemHeight, heights])

  useLayoutEffect(() => {
    const liveKeys = new Set(items.map(itemKey))
    setHeights((previous) => {
      if ([...previous.keys()].every((key) => liveKeys.has(key))) return previous
      return new Map([...previous].filter(([key]) => liveKeys.has(key)))
    })
  }, [items, itemKey])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root || !virtual) return
    const scroller = selfScroll ? root : findScrollParent(root, scrollParentSelector)
    if (!scroller) return
    let frame = 0
    let width = root.getBoundingClientRect().width

    const measure = (): void => {
      frame = 0
      const bounds = root.getBoundingClientRect()
      let top: number
      let height: number
      if (selfScroll) {
        top = scroller.scrollTop
        height = scroller.clientHeight || maxHeight
      } else {
        const scrollerBounds = scroller.getBoundingClientRect()
        top = scrollerBounds.top + scroller.clientTop - bounds.top
        height = scroller.clientHeight || 600
      }
      setViewport((previous) =>
        Math.abs(previous.top - top) < 0.5 && Math.abs(previous.height - height) < 0.5
          ? previous
          : { top, height }
      )
      if (Math.abs(width - bounds.width) >= 0.5) {
        width = bounds.width
        setHeights(new Map())
        setMeasurementVersion((v) => v + 1)
      }
    }

    const schedule = (): void => {
      if (frame) return
      frame = requestAnimationFrame(measure)
    }

    measure()
    scroller.addEventListener('scroll', schedule, { passive: true })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(root)
    if (!selfScroll) observer?.observe(scroller)

    return () => {
      scroller.removeEventListener('scroll', schedule)
      observer?.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [virtual, selfScroll, maxHeight, scrollParentSelector])

  if (!virtual) {
    return (
      <div className={className || undefined} data-virtualized="false">
        {items.map((item, index) => (
          <div key={itemKey(item, index)}>{renderItem(item, index)}</div>
        ))}
      </div>
    )
  }

  const start = firstVisibleIndex(rows, viewport.top - overscan)
  const end = firstVisibleIndex(rows, viewport.top + viewport.height + overscan)
  const rendered: PositionedRow<T>[] = []
  const seen = new Set<Key>()

  if (retainedKeys && retainedKeys.size > 0) {
    for (const key of retainedKeys) {
      const retained = rowsByKey.get(key)
      if (retained && !seen.has(retained.key)) {
        seen.add(retained.key)
        rendered.push(retained)
      }
    }
  }

  for (let i = start; i < end; i++) {
    const row = rows[i]
    if (!row || seen.has(row.key)) continue
    seen.add(row.key)
    rendered.push(row)
  }
  rendered.sort((a, b) => a.index - b.index)

  const containerStyle = selfScroll
    ? { maxHeight: `${maxHeight}px`, overflowY: 'auto' as const }
    : undefined

  return (
    <div
      ref={rootRef}
      className={`ui-virtual-list ${className}`.trim()}
      style={containerStyle}
      data-virtualized="true"
      data-total-items={items.length}
      data-rendered-items={rendered.length}
    >
      <div style={{ position: 'relative', height: `${totalHeight}px`, width: '100%' }}>
        {rendered.map((row) => (
          <MeasuredVirtualRow
            key={row.key}
            rowKey={row.key}
            top={row.top}
            measurementVersion={measurementVersion}
            onMeasure={onMeasure}
          >
            {renderItem(row.item, row.index)}
          </MeasuredVirtualRow>
        ))}
      </div>
    </div>
  )
}
