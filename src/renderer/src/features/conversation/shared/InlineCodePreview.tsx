import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX, type MouseEvent as ReactMouseEvent, type WheelEvent as ReactWheelEvent } from 'react'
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
import {
  getDarkAppearanceSnapshot,
  observeViewportProximity,
  subscribeDarkAppearance,
  subscribeInlinePreviewHeight,
} from './viewport-gate'
import { ErrorText } from '@renderer/ui/ErrorText'
import './inline-code-preview.css'

function HtmlPreviewError({ message }: { message: string }): JSX.Element {
  return <div className="inline-preview__error" role="alert"
    style={{ maxHeight: '100%', minHeight: 0, minWidth: 0, overflow: 'auto', alignItems: 'safe center', overflowWrap: 'anywhere' }}>
    <ErrorText message={message} fallback="HTML 预览加载失败。" />
  </div>
}

const INLINE_PREVIEW_VIEWPORT_MARGIN = '400px'

export interface InlineCodePreviewProps {
  kind: InlinePreviewKind
  code: string
  streaming?: boolean
  readOnly?: boolean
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
  // 源码编辑先留在草稿里，切回预览时才提交；未修改时不重新加载预览。
  const [draft, setDraft] = useState<string | null>(null)
  const [committed, setCommitted] = useState<string | null>(null)
  const baseCode = committed ?? code
  const sourceCode = draft ?? baseCode
  useEffect(() => {
    setDraft(null)
    setCommitted(null)
  }, [code, kind])
  const [fullscreen, setFullscreen] = useState(false)
  const [copied, setCopied] = useState(false)
  const previewId = useId()
  const cardRef = useRef<HTMLDivElement>(null)
  const dark = useSyncExternalStore(subscribeDarkAppearance, getDarkAppearanceSnapshot, () => true)
  const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver === 'undefined')
  const [iframeHeight, setIframeHeight] = useState<number | null>(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewError, setPreviewError] = useState('')
  const inlineFrameRef = useRef<HTMLIFrameElement>(null)
  const modalFrameRef = useRef<HTMLIFrameElement>(null)
  const canUsePreviewProtocol =
    typeof window !== 'undefined' && typeof window.aether?.inlinePreview?.create === 'function'
  const declaredHeight = useMemo(
    () => (kind === 'html' ? extractDeclaredPreviewHeight(baseCode) : null),
    [kind, baseCode]
  )
  const declaredSvgHeight = useMemo(
    () => (kind === 'svg' ? extractDeclaredSvgHeight(baseCode) : null),
    [kind, baseCode]
  )

  // Fullscreen pan/zoom state for SVG
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number; blank: boolean } | null>(null)
  const blankReleased = useRef(false)

  const htmlReady = kind === 'html' && (!streaming || isHtmlPreviewComplete(code))
  // 源码视图下保持预览挂载并隐藏，切回时未修改不会重新加载。
  const mountInlineIframe = htmlReady && nearViewport
  const needHtmlDocument = htmlReady && (mountInlineIframe || fullscreen)

  useEffect(() => {
    if (kind !== 'html') return
    const element = cardRef.current
    if (!element) return
    return observeViewportProximity(element, INLINE_PREVIEW_VIEWPORT_MARGIN, setNearViewport)
  }, [kind])

  useEffect(() => {
    if (kind !== 'html' || declaredHeight !== null || !mountInlineIframe) return
    return subscribeInlinePreviewHeight(
      previewId,
      setIframeHeight,
      () => inlineFrameRef.current?.contentWindow ?? null,
    )
  }, [kind, declaredHeight, previewId, mountInlineIframe])

  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setFullscreen(false)
    }
    const onMessage = (event: MessageEvent): void => {
      if (kind !== 'html') return
      if (modalFrameRef.current && event.source !== modalFrameRef.current.contentWindow) return
      const data = event.data as { type?: string; id?: string } | null
      if (!data || data.type !== 'aether:inline-preview-escape' || data.id !== previewId) return
      setFullscreen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('message', onMessage)
    }
  }, [fullscreen, kind, previewId])

  const sanitizedSvg = useMemo(
    () => (kind === 'svg' ? sanitizeSvgMarkup(baseCode) : ''),
    [kind, baseCode]
  )

  const htmlSrcDoc = useMemo(
    () => (needHtmlDocument ? buildSandboxedHtmlSrcDoc(baseCode, dark, previewId) : ''),
    [needHtmlDocument, baseCode, dark, previewId]
  )

  useEffect(() => {
    if (kind !== 'html' || !htmlSrcDoc || !canUsePreviewProtocol) {
      setPreviewUrl('')
      setPreviewError('')
      return
    }
    let cancelled = false
    let createdUrl = ''
    setPreviewUrl('')
    setPreviewError('')
    void window.aether.inlinePreview.create(htmlSrcDoc).then(result => {
      if (cancelled) {
        void window.aether.inlinePreview.release(result.url).catch(() => {})
        return
      }
      createdUrl = result.url
      setPreviewUrl(result.url)
    }).catch(cause => {
      if (!cancelled) {
        setPreviewUrl('')
        setPreviewError(cause instanceof Error ? cause.message : String(cause))
      }
    })
    return () => {
      cancelled = true
      if (createdUrl) {
        void window.aether.inlinePreview.release(createdUrl).catch(() => {})
      }
    }
  }, [kind, htmlSrcDoc, canUsePreviewProtocol])

  const effectiveIframeHeight = declaredHeight ?? iframeHeight

  const handleCopy = useCallback((): void => {
    void navigator.clipboard.writeText(sourceCode).then(() => {
      setCopied(true)
      toast.success('已复制源码')
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [sourceCode])

  const handleDownload = useCallback((): void => {
    downloadTextFile(sourceCode, kind)
  }, [sourceCode, kind])

  const openFullscreen = useCallback((): void => {
    setZoom(1)
    setOffset({ x: 0, y: 0 })
    dragRef.current = null
    blankReleased.current = false
    setFullscreen(true)
  }, [])

  const handleSvgWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const delta = event.deltaY < 0 ? 0.15 : -0.15
    setZoom(prev => Math.min(4, Math.max(0.25, Number((prev + delta).toFixed(2)))))
  }, [])

  const handleSvgMouseDown = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    blankReleased.current = false
    if (event.button !== 0) return
    dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y, blank: event.target === event.currentTarget }
  }, [offset.x, offset.y])

  const handleSvgMouseMove = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    // A pan remains a pan even if the pointer returns to its starting position.
    if (drag.blank && Math.hypot(dx, dy) <= 4) return
    drag.blank = false
    setOffset({ x: drag.ox + dx, y: drag.oy + dy })
  }, [])

  const handleSvgMouseUp = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    dragRef.current = null
    blankReleased.current = !!drag?.blank && event.button === 0 && event.target === event.currentTarget &&
      Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4
  }, [])

  const handleShowPreview = useCallback((): void => {
    // 只有内容确实变化时才提交并触发预览重新加载。
    if (draft !== null) {
      if (draft !== baseCode) setCommitted(draft)
      setDraft(null)
    }
    setShowSource(false)
  }, [baseCode, draft])

  const title = kind === 'svg' ? 'SVG 预览' : 'HTML 预览'

  return (
    <div ref={cardRef} className="inline-preview" data-inline-preview={kind}>
      <div className="inline-preview__header">
        <span className="inline-preview__format">{kind.toUpperCase()}</span>
        <div className="inline-preview__modes" role="group" aria-label={`${kind.toUpperCase()} 视图`}>
          <button type="button" aria-label="切换到预览" aria-pressed={!showSource} onClick={handleShowPreview}>预览</button>
          <button type="button" aria-label="查看源码" aria-pressed={showSource} onClick={() => setShowSource(true)}>源码</button>
        </div>
        <div className="inline-preview__actions">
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
            <Icon name="fit-screen" size={14} />
          </button>
        </div>
      </div>

      <div className={showSource ? 'inline-preview__body inline-preview__body--source' : 'inline-preview__body'}>
        {showSource ? (
          <textarea
            className="inline-preview__source inline-preview__source-input"
            aria-label={`编辑 ${kind.toUpperCase()} 源码`}
            value={sourceCode}
            readOnly={readOnly}
            spellCheck={false}
            onChange={event => setDraft(event.target.value)}
          />
        ) : null}
        {kind === 'svg' ? (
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
          !mountInlineIframe ? (
            <div
              className="inline-preview__frame-placeholder"
              data-inline-preview-hibernated="true"
              style={effectiveIframeHeight ? { height: `${effectiveIframeHeight}px` } : undefined}
            >
              滚动到此处后加载预览
            </div>
          ) : previewError ? (
            <HtmlPreviewError message={previewError} />
          ) : canUsePreviewProtocol ? (
            previewUrl ? (
              <iframe
                ref={inlineFrameRef}
                className="inline-preview__frame"
                title="HTML 内联预览"
                sandbox="allow-scripts allow-forms"
                referrerPolicy="no-referrer"
                src={previewUrl}
                style={effectiveIframeHeight ? { height: `${effectiveIframeHeight}px` } : undefined}
              />
            ) : (
              <div
                className="inline-preview__frame"
                aria-busy="true"
                style={effectiveIframeHeight ? { height: `${effectiveIframeHeight}px` } : undefined}
              />
            )
          ) : (
            <iframe
              ref={inlineFrameRef}
              className="inline-preview__frame"
              title="HTML 内联预览"
              sandbox="allow-scripts allow-forms"
              referrerPolicy="no-referrer"
              srcDoc={htmlSrcDoc}
              style={effectiveIframeHeight ? { height: `${effectiveIframeHeight}px` } : undefined}
            />
          )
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
                    onMouseLeave={() => { dragRef.current = null; blankReleased.current = false }}
                    onClick={event => {
                      // Consume the click before unmounting so it cannot activate the conversation below.
                      const dismiss = blankReleased.current
                      blankReleased.current = false
                      if (dismiss && event.button === 0 && event.target === event.currentTarget) {
                        event.stopPropagation()
                        setFullscreen(false)
                      }
                    }}
                  >
                    <div
                      className="inline-preview-modal__svg-inner"
                      style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})` }}
                      dangerouslySetInnerHTML={{ __html: sanitizedSvg }}
                    />
                  </div>
                ) : canUsePreviewProtocol ? (
                  previewUrl ? (
                    <iframe
                      ref={modalFrameRef}
                      className="inline-preview-modal__frame"
                      title="HTML 全屏预览"
                      sandbox="allow-scripts allow-forms"
                      referrerPolicy="no-referrer"
                      src={previewUrl}
                    />
                  ) : (
                    previewError ? <HtmlPreviewError message={previewError} /> : (
                      <div className="inline-preview__skeleton" role="status">预览加载中…</div>
                    )
                  )
                ) : (
                  <iframe
                    ref={modalFrameRef}
                    className="inline-preview-modal__frame"
                    title="HTML 全屏预览"
                    sandbox="allow-scripts allow-forms"
                    referrerPolicy="no-referrer"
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
