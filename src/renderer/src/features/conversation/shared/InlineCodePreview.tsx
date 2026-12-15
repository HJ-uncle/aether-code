import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type JSX, type MouseEvent as ReactMouseEvent, type WheelEvent as ReactWheelEvent } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '@renderer/ui/icons'
import { toast } from '@renderer/core/toast'
import {
  buildSandboxedHtmlSrcDoc,
  extractDeclaredPreviewHeight,
  extractDeclaredSvgHeight,
  isHtmlPreviewComplete,
  sanitizeSvgMarkup,
  type InlinePreviewKind,
} from './inline-code-preview-utils'
import './inline-code-preview.css'

export interface InlineCodePreviewProps {
  kind: InlinePreviewKind
  code: string
  streaming?: boolean
  readOnly?: boolean
}

function isDarkAppearance(): boolean {
  if (typeof document === 'undefined') return true
  return document.documentElement.getAttribute('data-appearance') !== 'light'
}

function downloadTextFile(content: string, kind: InlinePreviewKind): void {
  const mime = kind === 'svg' ? 'image/svg+xml;charset=utf-8' : 'text/html;charset=utf-8'
  const ext = kind === 'svg' ? 'svg' : 'html'
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `preview.${ext}`
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

const InlineCodePreview = memo(function InlineCodePreview({
  kind,
  code,
  streaming = false,
  readOnly = false,
}: InlineCodePreviewProps): JSX.Element {
  const [showSource, setShowSource] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [copied, setCopied] = useState(false)
  const previewId = useId()
  const [dark, setDark] = useState(isDarkAppearance)
  const [iframeHeight, setIframeHeight] = useState<number | null>(null)
  const declaredHeight = useMemo(
    () => (kind === 'html' ? extractDeclaredPreviewHeight(code) : null),
    [kind, code]
  )
  const declaredSvgHeight = useMemo(
    () => (kind === 'svg' ? extractDeclaredSvgHeight(code) : null),
    [kind, code]
  )

  // Fullscreen pan/zoom state for SVG
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)

  useEffect(() => {
    if (kind !== 'html' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setDark(isDarkAppearance()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-appearance'] })
    return () => observer.disconnect()
  }, [kind])

  useEffect(() => {
    if (kind !== 'html' || declaredHeight !== null) return
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: string; id?: string; height?: number } | null
      if (!data || data.type !== 'aether:inline-preview-height') return
      if (data.id && data.id !== previewId) return
      const height = Number(data.height)
      if (!Number.isFinite(height) || height <= 0) return
      setIframeHeight(Math.max(120, Math.min(480, Math.ceil(height))))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [kind, declaredHeight, previewId])

  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [fullscreen])

  const htmlReady = kind === 'html' && (!streaming || isHtmlPreviewComplete(code))

  const sanitizedSvg = useMemo(
    () => (kind === 'svg' ? sanitizeSvgMarkup(code) : ''),
    [kind, code]
  )

  const htmlSrcDoc = useMemo(
    () => (kind === 'html' && htmlReady ? buildSandboxedHtmlSrcDoc(code, dark, previewId) : ''),
    [kind, htmlReady, code, dark, previewId]
  )
  const effectiveIframeHeight = declaredHeight ?? iframeHeight

  const handleCopy = useCallback((): void => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true)
      toast.success('已复制源码')
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [code])

  const handleDownload = useCallback((): void => {
    downloadTextFile(code, kind)
  }, [code, kind])

  const openFullscreen = useCallback((): void => {
    setZoom(1)
    setOffset({ x: 0, y: 0 })
    setFullscreen(true)
  }, [])

  const handleSvgWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const delta = event.deltaY < 0 ? 0.15 : -0.15
    setZoom(prev => Math.min(4, Math.max(0.25, Number((prev + delta).toFixed(2)))))
  }, [])

  const handleSvgMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y }
  }, [offset.x, offset.y])

  const handleSvgMouseMove = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return
    setOffset({
      x: dragRef.current.ox + (event.clientX - dragRef.current.x),
      y: dragRef.current.oy + (event.clientY - dragRef.current.y),
    })
  }, [])

  const handleSvgMouseUp = useCallback((): void => {
    dragRef.current = null
  }, [])

  const title = kind === 'svg' ? 'SVG 预览' : 'HTML 预览'

  return (
    <div className="inline-preview" data-inline-preview={kind}>
      <div className="inline-preview__header">
        <span className="inline-preview__title">{title}</span>
        <div className="inline-preview__actions">
          <button
            type="button"
            className={`inline-preview__btn${showSource ? ' inline-preview__btn--active' : ''}`}
            onClick={() => setShowSource(prev => !prev)}
            title={showSource ? '切换到预览' : '查看源码'}
            aria-label={showSource ? '切换到预览' : '查看源码'}
          >
            <Icon name={showSource ? 'eye-outline' : 'file'} size={14} />
            <span>{showSource ? '预览' : '源码'}</span>
          </button>
          {!readOnly ? (
            <button
              type="button"
              className="inline-preview__btn"
              onClick={handleCopy}
              title="复制源码"
              aria-label="复制源码"
            >
              <Icon name={copied ? 'check' : 'copy'} size={14} />
            </button>
          ) : null}
          <button
            type="button"
            className="inline-preview__btn"
            onClick={handleDownload}
            title={`下载 ${kind.toUpperCase()}`}
            aria-label={`下载 ${kind.toUpperCase()}`}
          >
            <Icon name="download" size={14} />
          </button>
          <button
            type="button"
            className="inline-preview__btn"
            onClick={openFullscreen}
            title="全屏查看"
            aria-label="全屏查看"
          >
            <Icon name="maximize" size={14} />
          </button>
        </div>
      </div>

      <div className="inline-preview__body">
        {showSource ? (
          <pre className="inline-preview__source">
            <code>{code}</code>
          </pre>
        ) : kind === 'svg' ? (
          sanitizedSvg ? (
            <div
              className="inline-preview__svg"
              title="双击全屏查看"
              style={declaredSvgHeight ? ({ '--inline-svg-max-height': `${declaredSvgHeight}px` } as CSSProperties) : undefined}
              onDoubleClick={openFullscreen}
              dangerouslySetInnerHTML={{ __html: sanitizedSvg }}
            />
          ) : (
            <div className="inline-preview__skeleton">
              {streaming ? 'SVG 生成中…' : 'SVG 内容无法预览'}
            </div>
          )
        ) : htmlReady ? (
          <iframe
            className="inline-preview__frame"
            title="HTML 内联预览"
            sandbox="allow-scripts"
            srcDoc={htmlSrcDoc}
            style={effectiveIframeHeight ? { height: `${effectiveIframeHeight}px` } : undefined}
          />
        ) : (
          <div className="inline-preview__skeleton">页面生成中…</div>
        )}
      </div>

      {fullscreen && typeof document !== 'undefined'
        ? createPortal(
            <div className="inline-preview-modal" role="dialog" aria-modal="true" aria-label={title}>
              <div className="inline-preview-modal__bar">
                <span className="inline-preview__title">
                  {title}{kind === 'svg' ? ` · ${Math.round(zoom * 100)}%` : ''}
                </span>
                <div className="inline-preview__actions">
                  {kind === 'svg' ? (
                    <button
                      type="button"
                      className="inline-preview__btn"
                      onClick={() => { setZoom(1); setOffset({ x: 0, y: 0 }) }}
                      title="重置缩放"
                      aria-label="重置缩放"
                    >
                      <Icon name="fit-screen" size={14} />
                      <span>重置</span>
                    </button>
                  ) : null}
                  {!readOnly ? (
                    <button
                      type="button"
                      className="inline-preview__btn"
                      onClick={handleCopy}
                      title="复制源码"
                      aria-label="复制源码"
                    >
                      <Icon name={copied ? 'check' : 'copy'} size={14} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="inline-preview__btn"
                    onClick={handleDownload}
                    title={`下载 ${kind.toUpperCase()}`}
                    aria-label={`下载 ${kind.toUpperCase()}`}
                  >
                    <Icon name="download" size={14} />
                  </button>
                  <button
                    type="button"
                    className="inline-preview__btn"
                    onClick={() => setFullscreen(false)}
                    title="关闭全屏 (Esc)"
                    aria-label="关闭全屏"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              </div>
              <div className="inline-preview-modal__stage">
                {kind === 'svg' ? (
                  <div
                    className="inline-preview-modal__svg-stage"
                    onWheel={handleSvgWheel}
                    onMouseDown={handleSvgMouseDown}
                    onMouseMove={handleSvgMouseMove}
                    onMouseUp={handleSvgMouseUp}
                    onMouseLeave={handleSvgMouseUp}
                  >
                    <div
                      className="inline-preview-modal__svg-inner"
                      style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})` }}
                      dangerouslySetInnerHTML={{ __html: sanitizedSvg }}
                    />
                  </div>
                ) : (
                  <iframe
                    className="inline-preview-modal__frame"
                    title="HTML 全屏预览"
                    sandbox="allow-scripts"
                    srcDoc={htmlSrcDoc}
                  />
                )}
              </div>
            </div>,
            document.body
          )
        : null}
    </div>
  )
})

export default InlineCodePreview
