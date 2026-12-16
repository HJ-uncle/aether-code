import { ErrorText } from '@renderer/ui/ErrorText'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { Select } from '@renderer/ui/Select'
import './preview-controls.css'

// Undefined keeps standalone previews usable; null reserves a host toolbar
// while it mounts or while its retained file tab is inactive.
export const PreviewHeaderTargets = createContext<{ toolbar: HTMLElement | null; title: HTMLElement | null; actions: HTMLElement | null } | undefined>(undefined)

/** File actions and format controls share the owning file's title row. A
 * reserved, inactive host must not fall back to a second toolbar below it. */
export function PreviewActions({ children }: { children: ReactNode }): JSX.Element | null {
  const targets = useContext(PreviewHeaderTargets)
  return targets?.actions ? createPortal(children, targets.actions) : null
}

export function PreviewToolbar({ children }: { children: ReactNode }): JSX.Element | null {
  const targets = useContext(PreviewHeaderTargets)
  if (targets) return targets.toolbar ? createPortal(children, targets.toolbar) : null
  return <div className="document-preview__header">{children}</div>
}

export function PreviewPageCount({ pages }: { pages: number }): JSX.Element | null {
  const targets = useContext(PreviewHeaderTargets)
  const label = <span className="document-preview__page-label">{pages} 页</span>
  if (targets) return targets.title ? createPortal(label, targets.title) : null
  return label
}

export function PreviewMessage({ error, onRetry }: { error?: string; onRetry?: () => void }): JSX.Element {
  return <div className="document-preview__message" role={error ? 'alert' : 'status'}>
    {error ? <Icon name="alert-circle" size={22} /> : <Spinner size={18} />}
    <span>{error ? <ErrorText message={error} /> : '正在准备文档预览…'}</span>
    {error && onRetry ? <button type="button" onClick={onRetry}>重试预览</button> : null}
  </div>
}

export function PreviewZoom({ zoom, onZoom }: { zoom: number; onZoom: (zoom: number) => void }): JSX.Element {
  return <div className="document-preview__toolbar document-preview__toolbar--zoom" role="group" aria-label="文档缩放">
    <Select ariaLabel="缩放" className="document-preview__zoom-select" width={160} value={String(zoom)} onChange={value => onZoom(Number(value))}
      options={[{ value: '0', label: '适应宽度' }, ...[0.5, 0.75, 1, 1.25, 1.5, 2].map(value => ({ value: String(value), label: `${Math.round(value * 100)}%` }))]} />
  </div>
}

export function usePreviewWidth(ref: RefObject<HTMLDivElement | null>, enabled = true, resizeDelayMs = 0): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    if (!enabled) return
    const element = ref.current
    if (!element) return
    // A retained tab may return at a different width. Measure before paint so
    // its previous zoom is never shown while waiting for a resize debounce.
    const contentWidth = (): number => {
      const style = getComputedStyle(element)
      return Math.max(0, Math.round(element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)))
    }
    const initialWidth = contentWidth()
    let measured = initialWidth
    if (initialWidth > 0) setWidth(previous => previous === initialWidth ? previous : initialWidth)
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      const next = contentWidth()
      clearTimeout(timer)
      if (next <= 0 || next === measured) return
      const update = (): void => { measured = next; setWidth(previous => previous === next ? previous : next) }
      if (resizeDelayMs > 0 && measured > 0) timer = setTimeout(update, resizeDelayMs)
      else update()
    })
    observer.observe(element)
    return () => { clearTimeout(timer); observer.disconnect() }
  }, [ref, enabled, resizeDelayMs])
  return width
}

/** Keep the previous painted surface during a resize gesture. Only the first
 * real layout width and a settled later width trigger expensive repainting. */
export function useStablePreviewWidth(width: number, delayMs = 160): number {
  const [stable, setStable] = useState(width > 0 ? width : 0)
  const stableRef = useRef(stable)
  useEffect(() => {
    if (width <= 0 || stableRef.current === width) return
    const timer = setTimeout(() => {
      stableRef.current = width
      setStable(width)
    }, stableRef.current === 0 ? 0 : delayMs)
    return () => clearTimeout(timer)
  }, [width, delayMs])
  return stable
}

/**
 * Office resources can be mounted while their resource tab is still hidden.
 * An iframe created during that phase may keep a zero-sized child viewport
 * after the tab becomes visible. Wait for a real layout box before mounting
 * the document surface so the first paint uses the final dimensions.
 */
export function usePreviewVisibility(ref: RefObject<HTMLDivElement | null>, enabled = true): boolean {
  const [visibility, setVisibility] = useState({ enabled, visible: false })
  if (visibility.enabled !== enabled) setVisibility({ enabled, visible: false })
  const enabledRef = useRef(enabled)
  useEffect(() => {
    enabledRef.current = enabled
    if (!enabled) return
    const element = ref.current
    if (!element) return
    const update = (): void => {
      if (!enabledRef.current) return
      const rect = element.getBoundingClientRect()
      // Window resizing can transiently report a zero box. Once mounted, keep
      // the painted surface; hidden previews are unmounted by their active prop.
      if (rect.width > 0 && rect.height > 0) setVisibility({ enabled: true, visible: true })
    }
    const frame = requestAnimationFrame(update)
    const observer = new ResizeObserver(update)
    observer.observe(element)
    window.addEventListener('resize', update)
    return () => { cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener('resize', update) }
  }, [ref, enabled])
  return enabled && visibility.enabled && visibility.visible
}
