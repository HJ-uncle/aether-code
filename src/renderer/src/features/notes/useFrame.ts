import { useEffect, useRef, useState, type PointerEvent } from 'react'

const key = 'aether.notes.frame.v1'
type Frame = { left: number; top: number; width: number; height: number }
const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), max)
function fit(frame: Frame): Frame {
  const width = clamp(frame.width, 350, innerWidth - 12)
  const height = clamp(frame.height, 240, innerHeight - 76)
  return { width, height, left: clamp(frame.left, 6, innerWidth - width - 6), top: clamp(frame.top, 40, innerHeight - height - 36) }
}
function initial() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null')
    if (saved && [saved.left, saved.top, saved.width, saved.height].every(Number.isFinite)) return fit(saved)
  } catch { /* Geometry is optional. */ }
  return fit({ width: 600, height: 380, left: 16, top: innerHeight - 424 })
}

export function useFrame() {
  const [frame, setFrame] = useState(initial)
  const drag = useRef<{ frame: Frame; x: number; y: number; edge: string; id: number } | null>(null)
  useEffect(() => {
    const resize = () => setFrame(fit)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  function handle(edge: string) {
    return {
      onPointerDown(e: PointerEvent<HTMLElement>) {
        if (e.button !== 0 || drag.current || (e.target as HTMLElement).closest('button')) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { frame, edge, x: e.clientX, y: e.clientY, id: e.pointerId }
      },
      onPointerMove(e: PointerEvent<HTMLElement>) {
        const d = drag.current
        if (!d || d.id !== e.pointerId) return
        const dx = e.clientX - d.x, dy = e.clientY - d.y
        const { left, top, width, height } = d.frame
        if (!edge) return setFrame(fit({ ...d.frame, left: left + dx, top: top + dy }))
        const x = edge.includes('w') ? clamp(dx, 6 - left, width - 350) : 0
        const y = edge.includes('n') ? clamp(dy, 40 - top, height - 240) : 0
        setFrame(fit({ left: left + x, top: top + y,
          width: edge.includes('e') ? Math.min(width + dx, innerWidth - left - 6) : width - x,
          height: edge.includes('s') ? Math.min(height + dy, innerHeight - top - 36) : height - y }))
      },
      onLostPointerCapture(e: PointerEvent<HTMLElement>) {
        if (drag.current?.id !== e.pointerId) return
        drag.current = null
        try { localStorage.setItem(key, JSON.stringify(frame)) } catch { /* Keep session geometry. */ }
      }
    }
  }
  return { frame, handle }
}
