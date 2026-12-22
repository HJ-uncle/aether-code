import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import './virtual-primitives.css'

export const VIRTUAL_LOG_LINE_THRESHOLD = 200
const DEFAULT_LINE_HEIGHT_PX = 20
const DEFAULT_MAX_HEIGHT_PX = 400
const DEFAULT_OVERSCAN_LINES = 20

export interface VirtualLogEntry {
  seq?: number
  stream?: string
  text: string
}

export interface VirtualLogLine {
  text: string
  stream?: string
}

export interface VirtualLogProps {
  /** Plain text log payload (mutually exclusive with `entries`). */
  text?: string
  /** Structured stdout/stderr entries (preserves `data-stream` per line). */
  entries?: readonly VirtualLogEntry[]
  className?: string
  ariaLabel?: string
  tabIndex?: number
  threshold?: number
  lineHeight?: number
  maxHeight?: number
  overscanLines?: number
}

/**
 * Split plain text or structured stream entries into flat display lines while preserving
 * each entry's `stream` attribute (`stdout` / `stderr`) across embedded newlines.
 */
export function buildVirtualLogLines(
  text?: string,
  entries?: readonly VirtualLogEntry[]
): VirtualLogLine[] {
  if (entries && entries.length > 0) {
    const lines: VirtualLogLine[] = []
    let currentText = ''
    let currentStream: string | undefined = entries[0].stream
    let hasCurrent = false

    for (const entry of entries) {
      if (!entry.text) continue
      const parts = entry.text.split(/\r?\n/)
      for (let i = 0; i < parts.length; i++) {
        const segment = parts[i]
        if (i === 0 && hasCurrent && currentStream === entry.stream) {
          currentText += segment
        } else if (i === 0 && hasCurrent && currentStream !== entry.stream) {
          lines.push({ text: currentText, stream: currentStream })
          currentText = segment
          currentStream = entry.stream
        } else {
          if (hasCurrent) {
            lines.push({ text: currentText, stream: currentStream })
          }
          currentText = segment
          currentStream = entry.stream
          hasCurrent = true
        }
      }
    }
    if (hasCurrent) {
      lines.push({ text: currentText, stream: currentStream })
    }
    return lines
  }

  if (!text) return []
  return text.split(/\r?\n/).map((line) => ({ text: line }))
}

export function computeVirtualLogRange(
  totalLines: number,
  scrollTop: number,
  viewportHeight: number,
  lineHeight: number,
  overscanLines: number
): { start: number; end: number; offsetY: number; totalHeight: number } {
  const safeLineHeight = Math.max(1, lineHeight)
  const totalHeight = totalLines * safeLineHeight
  const visibleStart = Math.max(0, Math.floor(scrollTop / safeLineHeight) - overscanLines)
  const visibleCount = Math.ceil(Math.max(safeLineHeight, viewportHeight) / safeLineHeight)
  const visibleEnd = Math.min(totalLines, visibleStart + visibleCount + overscanLines * 2)
  return {
    start: visibleStart,
    end: visibleEnd,
    offsetY: visibleStart * safeLineHeight,
    totalHeight
  }
}

/**
 * Lightweight zero-dependency line-virtualized log viewer.
 * Renders a normal `<pre>` for short outputs (<= `threshold` lines) and transparently
 * switches to a fixed-row-height virtual window for multi-hundred/multi-thousand-line
 * command and tool outputs so DOM node count stays bounded (< 100 nodes).
 */
export const VirtualLog = memo(function VirtualLog({
  text,
  entries,
  className = '',
  ariaLabel,
  tabIndex,
  threshold = VIRTUAL_LOG_LINE_THRESHOLD,
  lineHeight = DEFAULT_LINE_HEIGHT_PX,
  maxHeight = DEFAULT_MAX_HEIGHT_PX,
  overscanLines = DEFAULT_OVERSCAN_LINES
}: VirtualLogProps): JSX.Element {
  const lines = useMemo(() => buildVirtualLogLines(text, entries), [text, entries])
  const virtualized = lines.length > threshold
  const viewportRef = useRef<HTMLPreElement>(null)
  const frameRef = useRef(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(maxHeight)

  const handleScroll = useCallback(() => {
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      const node = viewportRef.current
      if (!node) return
      setScrollTop(node.scrollTop)
      if (node.clientHeight > 0) setViewportHeight(node.clientHeight)
    })
  }, [])

  useLayoutEffect(() => {
    if (!virtualized) return
    const node = viewportRef.current
    if (!node) return
    if (node.clientHeight > 0) setViewportHeight(node.clientHeight)
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (node.clientHeight > 0) setViewportHeight(node.clientHeight)
          })
        : null
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      if (frameRef.current) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
    }
  }, [virtualized])

  if (!virtualized) {
    if (entries && entries.length > 0) {
      return (
        <pre className={className || undefined} tabIndex={tabIndex} aria-label={ariaLabel}>
          {entries.map((entry, index) => (
            <span key={`${entry.seq ?? index}:${index}`} data-stream={entry.stream}>
              {entry.text}
            </span>
          ))}
        </pre>
      )
    }
    return (
      <pre className={className || undefined} tabIndex={tabIndex} aria-label={ariaLabel}>
        {text ?? ''}
      </pre>
    )
  }

  const { start, end, offsetY, totalHeight } = computeVirtualLogRange(
    lines.length,
    scrollTop,
    viewportHeight,
    lineHeight,
    overscanLines
  )
  const visible = lines.slice(start, end)

  return (
    <div
      className="ui-virtual-log"
      data-virtualized="true"
      data-total-lines={lines.length}
      data-rendered-lines={visible.length}
    >
      <div className="ui-virtual-log__meta" aria-hidden="true">
        <span>共 {lines.length.toLocaleString()} 行输出</span>
        <span>
          显示第 {(start + 1).toLocaleString()}–{Math.max(start + 1, end).toLocaleString()} 行
        </span>
      </div>
      <pre
        ref={viewportRef}
        className={`ui-virtual-log__viewport ${className}`.trim()}
        style={{ maxHeight: `${maxHeight}px`, lineHeight: `${lineHeight}px` }}
        tabIndex={tabIndex ?? 0}
        aria-label={ariaLabel}
        onScroll={handleScroll}
      >
        <div className="ui-virtual-log__spacer" style={{ height: `${totalHeight}px` }}>
          <div
            className="ui-virtual-log__window"
            style={{ transform: `translateY(${offsetY}px)` }}
          >
            {visible.map((line, offset) => {
              const lineIndex = start + offset
              return (
                <span
                  key={lineIndex}
                  className="ui-virtual-log__line"
                  data-stream={line.stream}
                  style={{ height: `${lineHeight}px`, lineHeight: `${lineHeight}px` }}
                >
                  {line.text || '\u00A0'}
                </span>
              )
            })}
          </div>
        </div>
      </pre>
    </div>
  )
})
