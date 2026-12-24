import { useEffect, useRef, useState, type JSX, type ReactNode, type PointerEvent } from 'react'
import './resizable-block.css'

type Size = { width?: number; height?: number }
const labels = { table: '表格', code: '代码块', svg: 'SVG 图形', html: 'HTML 预览', mermaid: 'Mermaid 图表' }
// Keep recent adjustments across transcript unmounts, not across app restarts.
const sizes = new Map<string, Size>()

function measure(node: HTMLElement) {
  const rect = node.getBoundingClientRect()
  const viewport = node.closest('.work-conversation__scroll') ?? node.parentElement!
  return {
    width: rect.width, height: rect.height,
    maxWidth: Math.max(rect.width, viewport.clientWidth - 32),
    maxHeight: Math.max(rect.height, viewport.clientHeight * 0.9)
  }
}

function adjust(base: Size, start: ReturnType<typeof measure>, dx: number, dy: number, minHeight: number): Size {
  const next = { ...base }
  // Both sides move about the center. A small wobble must not lock the other axis.
  if (Math.abs(dx) >= 3) next.width = Math.min(start.maxWidth, Math.max(280, start.width + 2 * dx))
  if (Math.abs(dy) >= 3) next.height = Math.min(start.maxHeight, Math.max(minHeight, start.height + dy))
  return next
}

export function ResizableBlock({ kind, cacheKey, children }: {
  kind: keyof typeof labels
  cacheKey: string
  children: ReactNode
}): JSX.Element {
  const block = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<Size>(() => sizes.get(cacheKey) ?? {})
  const [dragging, setDragging] = useState(false)
  const cancel = useRef<(() => void) | null>(null)
  const minHeight = kind === 'html' || kind === 'svg' || kind === 'mermaid' ? 120 : 100
  useEffect(() => () => cancel.current?.(), [])

  function commit(next: Size) {
    sizes.delete(cacheKey)
    if (next.width || next.height) sizes.set(cacheKey, next)
    if (sizes.size > 256) sizes.delete(sizes.keys().next().value!)
    setSize(next)
  }

  function begin(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary || cancel.current) return
    event.stopPropagation()
    const handle = event.currentTarget
    const { pointerId, clientX, clientY } = event
    const node = block.current!
    const start = measure(node)
    handle.setPointerCapture(pointerId)
    let frame = 0
    let next = size
    function move(e: globalThis.PointerEvent) {
      if (e.pointerId !== pointerId) return
      next = adjust(size, start, e.clientX - clientX, e.clientY - clientY, minHeight)
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0
        setDragging(true)
        setSize(next)
      })
    }
    function finish(save: boolean) {
      cancelAnimationFrame(frame)
      cancel.current = null
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('lostpointercapture', abort)
      handle.removeEventListener('pointercancel', abort)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', abort)
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      setDragging(false)
      if (save) commit(next)
      else setSize(size)
    }
    function up(e: globalThis.PointerEvent) {
      if (e.pointerId !== pointerId) return
      move(e)
      finish(true)
    }
    function abort() { finish(false) }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      abort()
    }
    cancel.current = abort
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('lostpointercapture', abort)
    handle.addEventListener('pointercancel', abort)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('blur', abort)
  }

  return <div ref={block} className="resizable-block" data-kind={kind} data-width={size.width} data-height={size.height}
    data-dragging={dragging || undefined} style={size}>
    {children}
    <button type="button" className="resize-handle" aria-label={`调整${labels[kind]}尺寸，方向键微调，回车恢复自动`}
      title="拖动调整宽高，双击恢复自动" onPointerDown={begin}
      onDoubleClick={e => { e.stopPropagation(); commit({}) }}
      onClick={e => { if (e.detail === 0) commit({}) }}
      onKeyDown={e => {
        const dx = e.key === 'ArrowLeft' ? -4 : e.key === 'ArrowRight' ? 4 : 0
        const dy = e.key === 'ArrowUp' ? -8 : e.key === 'ArrowDown' ? 8 : 0
        if (!dx && !dy) return
        e.preventDefault()
        e.stopPropagation()
        if (!cancel.current) commit(adjust(size, measure(block.current!), dx, dy, minHeight))
      }}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <path d="M2 12L12 2M6 12L12 6M10 12L12 10" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </button>
    {dragging && <span className="resize-size" aria-hidden="true">{size.width ? Math.round(size.width) : '自动'} × {size.height ? Math.round(size.height) : '自动'}</span>}
  </div>
}
