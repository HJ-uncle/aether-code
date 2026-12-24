import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { acquirePdfDocument, type PdfLease } from './pdf-preview-session'
import { cachePdfPageSize, cachedPdfPageSize, retainPdfPageBitmap, restorePdfPageBitmap } from './pdf-page-bitmap-cache'
import { pdfPreviewRenderIdentity } from './pdf-preview-render'
import { startPdfTextLayer, type PdfTextStatus } from './pdf-preview-text'
import { DOCUMENT_LIMITS, ensureMapGetOrInsertComputed, pdfCanvasSize, previewErrorMessage } from './document-kind'
import { PreviewMessage, PreviewPageCount, PreviewToolbar, PreviewZoom, usePreviewVisibility, usePreviewWidth } from './preview-controls'
import { clearContainerHighlights, DOCUMENT_SEARCH_LIMIT, DOCUMENT_SEARCH_YIELD_BUDGET_MS, DocumentSearchBar, DocumentSearchTrigger, highlightContainerMatches, searchSinglePageText, useDocumentSearchShortcut, type DocumentPageMatch } from './document-search'

type PdfPreviewProps = { data: ArrayBuffer; name: string; sessionKey: string; active?: boolean; onRetry?: () => void }

const PdfPage = memo(function PdfPage({ pdf, name, page, zoom, width, active, searchQuery, activeMatchInPage, onFailure, onActive }: {
  pdf: PDFDocumentProxy; name: string; page: number; zoom: number; width: number; active: boolean
  searchQuery: string; activeMatchInPage: number
  onFailure: (error: string) => void; onActive: (page: number) => void
}): JSX.Element {
  const shell = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null), textLayer = useRef<HTMLDivElement>(null)
  const pageRequest = useRef(0)
  const [visible, setVisible] = useState(false), [textStatus, setTextStatus] = useState<PdfTextStatus>('loading')
  const [near, setNear] = useState(page <= 2), [natural, setNatural] = useState(() => cachedPdfPageSize(pdf, page) ?? { width: 0, height: 0 }), [rendered, setRendered] = useState(0)
  const { scale, key: renderKey } = pdfPreviewRenderIdentity(zoom, width, natural.width, natural.height, devicePixelRatio || 1)
  const renderedKey = useRef('')
  useEffect(() => {
    const element = shell.current
    if (!element || !active) return
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        setNear(entry.isIntersecting)
        if (entry.isIntersecting && entry.intersectionRatio >= 0.4) onActive(page)
      }
    }, { root: element.closest('.document-preview__body'), rootMargin: '700px 0px', threshold: [0, 0.4] })
    // Bitmap prefetch keeps scrolling smooth. Text nodes exist only for pages
    // actually in view, so long PDFs and hidden tabs do not retain every glyph.
    const textObserver = new IntersectionObserver(entries => {
      for (const entry of entries) setVisible(entry.isIntersecting)
    }, { root: element.closest('.document-preview__body') })
    observer.observe(element)
    textObserver.observe(element)
    return () => { observer.disconnect(); textObserver.disconnect(); setVisible(false) }
  }, [page, onActive, active])
  useEffect(() => {
    if (natural.width) return
    let disposed = false
    const request = ++pageRequest.current
    void pdf.getPage(page).then(value => {
      if (disposed || request !== pageRequest.current) return
      const viewport = value.getViewport({ scale: 1 })
      if (!(viewport.width > 0 && viewport.height > 0 && Number.isFinite(viewport.width + viewport.height))) throw new Error('PDF 页面的尺寸无法预览。')
      setNatural({ width: viewport.width, height: viewport.height })
      cachePdfPageSize(pdf, page, { width: viewport.width, height: viewport.height })
    }).catch((reason: unknown) => { if (!disposed) onFailure(previewErrorMessage(reason)) })
    return () => { disposed = true; pageRequest.current++; renderedKey.current = '' }
  }, [pdf, page, onFailure, natural.width])
  useEffect(() => {
    if (!active || !near || !renderKey || renderedKey.current === renderKey) return
    const target = canvas.current
    if (target && restorePdfPageBitmap(pdf, page, target, renderKey)) {
      renderedKey.current = renderKey
      target.style.width = `${natural.width * scale}px`
      target.style.height = `${natural.height * scale}px`
      setRendered(page)
    }
  }, [active, near, pdf, page, natural.width, natural.height, scale, renderKey])
  useEffect(() => {
    const target = canvas.current
    if (near || !target) return
    target.width = 0
    target.height = 0
    renderedKey.current = ''
    setRendered(0)
  }, [near])
  useEffect(() => {
    const target = canvas.current
    if (!active || !near || !renderKey || !target || renderedKey.current === renderKey) return
    let disposed = false, rendering: RenderTask | undefined
    const timer = setTimeout(() => { disposed = true; rendering?.cancel(); onFailure('PDF 页面绘制超时，原文件已保留。') }, DOCUMENT_LIMITS.parseTimeoutMs)
    void (async () => {
      const documentPage = await pdf.getPage(page)
      if (disposed) return
      const viewport = documentPage.getViewport({ scale })
      const pixels = pdfCanvasSize(viewport.width, viewport.height, devicePixelRatio || 1)
      const renderViewport = documentPage.getViewport({ scale: scale * pixels.density })
      target.width = pixels.width; target.height = pixels.height
      target.style.width = `${viewport.width}px`; target.style.height = `${viewport.height}px`
      const context = target.getContext('2d')
      if (!context) throw new Error('无法准备 PDF 画布。')
      rendering = documentPage.render({ canvas: target, canvasContext: context, viewport: renderViewport })
      await rendering.promise
      if (!disposed) {
        renderedKey.current = renderKey
        // Snapshot only completed paints, outside React's blocking layout phase.
        // A restored or unchanged canvas never needs another full pixel copy.
        retainPdfPageBitmap(pdf, page, target, renderKey)
        setRendered(page)
      }
    })().catch((reason: unknown) => {
      if (!disposed && (!(reason instanceof Error) || reason.name !== 'RenderingCancelledException')) onFailure(previewErrorMessage(reason))
    }).finally(() => clearTimeout(timer))
    return () => { disposed = true; clearTimeout(timer); rendering?.cancel() }
  }, [pdf, page, scale, near, active, renderKey, onFailure])
  useEffect(() => {
    const target = textLayer.current
    if (!active || !visible || !renderKey || !target) return
    return startPdfTextLayer(target, async () => {
      const [documentPage, library] = await Promise.all([pdf.getPage(page), import('pdfjs-dist/legacy/build/pdf.mjs')])
      const viewport = documentPage.getViewport({ scale })
      // pdf.js uses logical page units for its text geometry; canvas DPR must
      // not multiply this overlay a second time.
      return () => {
        target.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit))
        return new library.TextLayer({ textContentSource: documentPage.streamTextContent(), container: target, viewport })
      }
    }, setTextStatus, DOCUMENT_LIMITS.parseTimeoutMs)
  }, [pdf, page, scale, active, visible, renderKey])
  useEffect(() => {
    const target = textLayer.current
    if (!target) return
    if (!active || !visible || textStatus !== 'ready' || !searchQuery.trim()) {
      clearContainerHighlights(target)
      return
    }
    const activeMark = highlightContainerMatches(target, searchQuery, activeMatchInPage)
    if (activeMark) activeMark.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [active, visible, textStatus, searchQuery, activeMatchInPage])
  const size = { width: natural.width * scale, height: natural.height * scale }
  const shellStyle: CSSProperties = { width: size.width || undefined, height: size.height || undefined }
  return <div className="document-preview__pdf-shell" ref={shell} style={shellStyle} data-document-page={page}>
    <canvas aria-label={`${name} · 第 ${page} 页`} data-rendered-page={rendered} ref={canvas} />
    <div className="document-preview__pdf-text textLayer" ref={textLayer} data-text-status={active && visible ? textStatus : 'inactive'} aria-label={`第 ${page} 页文字`} />
    {active && visible && textStatus === 'unavailable' ? <span className="document-preview__pdf-text-notice" role="status">此页文字暂时无法选择</span> : null}
  </div>
})

export default function PdfDocumentPreview({ data, name, sessionKey, active = true, onRetry }: PdfPreviewProps): JSX.Element {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null), [error, setError] = useState('')
  const [zoom, setZoom] = useState(0)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResult, setSearchResult] = useState<{ matches: DocumentPageMatch[]; truncated: boolean; searching: boolean }>({ matches: [], truncated: false, searching: false })
  const [activeMatchIndex, setActiveMatchIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const pageTextCache = useRef<Map<number, string>>(new Map())
  const [source, setSource] = useState(data)
  if (source !== data) { setSource(data); setPdf(null); setError(''); pageTextCache.current.clear() }
  const body = useRef<HTMLDivElement>(null)
  // 切回保留页签时立即采用有效宽度，连续调整分栏才等待稳定，避免先显示旧比例。
  const width = usePreviewWidth(body, Boolean(pdf) && active, 160), layoutReady = usePreviewVisibility(body, Boolean(pdf))
  const disposeDocument = useRef<() => void>(() => {})
  useEffect(() => {
    let disposed = false
    const loadingCleanup = { current: () => {} }
    let lease: PdfLease | undefined
    disposeDocument.current = () => { disposed = true; lease?.release(true); loadingCleanup.current() }
    const timer = setTimeout(() => { if (!disposed) { setError('此 PDF 解析超时，原文件已保留。'); disposeDocument.current() } }, DOCUMENT_LIMITS.parseTimeoutMs)
    void (async () => {
      ensureMapGetOrInsertComputed()
      const [library, source] = await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')])
      if (disposed) return
      lease = await acquirePdfDocument(sessionKey, data, async bytes => {
        if (disposed) throw new Error('PDF 预览已关闭。')
        const worker = new Worker(source.default, { type: 'module', name: 'aether-document-pdf' }), pdfWorker = library.PDFWorker.create({ port: worker })
        const task = library.getDocument({ data: bytes, worker: pdfWorker, enableXfa: false, useWorkerFetch: false, disableAutoFetch: true, disableStream: true,
          maxImageSize: 20_000_000, isOffscreenCanvasSupported: false, useSystemFonts: true, useWasm: false, stopAtErrors: true })
        const destroy = (): void => { void task.destroy().catch(() => {}); pdfWorker.destroy(); worker.terminate() }
        loadingCleanup.current = destroy
        try {
          const document = await task.promise
          if (disposed) { destroy(); throw new Error('PDF 预览已关闭。') }
          loadingCleanup.current = () => {}
          return { document, destroy }
        } catch (error) { destroy(); throw error }
      })
      if (disposed) { lease.release(); return }
      clearTimeout(timer); setPdf(lease.document)
    })().catch((reason: unknown) => {
      clearTimeout(timer)
      if (!disposed) setError(reason instanceof Error && reason.name === 'PasswordException' ? '此 PDF 已加密，Aether 暂不支持密码文档预览。' : previewErrorMessage(reason))
      lease?.release(true); loadingCleanup.current()
    })
    return () => { disposed = true; clearTimeout(timer); lease?.release(); loadingCleanup.current() }
  }, [data, sessionKey])
  const failure = useCallback((message: string) => { setError(message); disposeDocument.current() }, [])
  const onPageActive = useCallback(() => {}, [])
  const openSearch = useCallback(() => {
    setSearchOpen(true)
    requestAnimationFrame(() => { searchInputRef.current?.focus(); searchInputRef.current?.select() })
  }, [])
  useDocumentSearchShortcut(active, Boolean(pdf), body, openSearch)
  const scrollToPage = useCallback((pageIndex: number) => {
    const target = body.current?.querySelector<HTMLElement>(`[data-document-page="${pageIndex + 1}"]`)
    target?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [])
  useEffect(() => {
    if (!pdf || !searchOpen || !searchQuery.trim()) {
      setSearchResult({ matches: [], truncated: false, searching: false })
      setActiveMatchIndex(0)
      return
    }
    const controller = new AbortController()
    setSearchResult({ matches: [], truncated: false, searching: true })
    setActiveMatchIndex(0)
    const timer = setTimeout(() => {
      void (async () => {
        const needle = searchQuery.trim().toLowerCase()
        if (!needle) return
        const matches: DocumentPageMatch[] = []
        let truncated = false
        let scrolledFirst = false
        let reportedCount = 0
        let sliceStart = performance.now()

        for (let page = 1; page <= pdf.numPages; page++) {
          if (controller.signal.aborted) return
          let text = pageTextCache.current.get(page)
          if (text === undefined) {
            const docPage = await pdf.getPage(page)
            if (controller.signal.aborted) return
            const content = await docPage.getTextContent()
            if (controller.signal.aborted) return
            text = content.items.map(item => ('str' in item ? item.str : '')).join('')
            pageTextCache.current.set(page, text)
          }
          const pageResult = searchSinglePageText(text, page - 1, needle, DOCUMENT_SEARCH_LIMIT - matches.length)
          for (const match of pageResult.matches) matches.push(match)
          if (!scrolledFirst && matches.length > 0) {
            scrolledFirst = true
            scrollToPage(matches[0].page)
          }
          if (pageResult.truncated) {
            truncated = true
            break
          }
          if (page < pdf.numPages && performance.now() - sliceStart >= DOCUMENT_SEARCH_YIELD_BUDGET_MS) {
            if (matches.length !== reportedCount) {
              reportedCount = matches.length
              setSearchResult({ matches: [...matches], truncated: false, searching: true })
            }
            await new Promise<void>(resolve => setTimeout(resolve, 0))
            if (controller.signal.aborted) return
            sliceStart = performance.now()
          }
        }
        if (controller.signal.aborted) return
        setSearchResult({ matches, truncated, searching: false })
        if (!scrolledFirst && matches.length) scrollToPage(matches[0].page)
      })().catch(() => {
        if (!controller.signal.aborted) setSearchResult({ matches: [], truncated: false, searching: false })
      })
    }, 120)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [pdf, searchOpen, searchQuery, scrollToPage])
  const stepSearch = (delta: number): void => {
    const total = searchResult.matches.length
    if (!total) return
    const next = (activeMatchIndex + delta + total) % total
    setActiveMatchIndex(next)
    scrollToPage(searchResult.matches[next].page)
  }
  const activeMatch = searchOpen ? searchResult.matches[activeMatchIndex] : undefined
  if (error) return <PreviewMessage error={error} onRetry={onRetry} />
  if (!pdf) return <PreviewMessage />
  return <>
    <PreviewToolbar>
      <DocumentSearchTrigger open={searchOpen} onToggle={() => setSearchOpen(previous => {
        const next = !previous
        if (next) requestAnimationFrame(() => { searchInputRef.current?.focus(); searchInputRef.current?.select() })
        return next
      })} />
      <PreviewZoom zoom={zoom} onZoom={setZoom} />
      <PreviewPageCount pages={pdf.numPages} />
    </PreviewToolbar>
    {searchOpen ? <DocumentSearchBar inputRef={searchInputRef} query={searchQuery} placeholder="搜索 PDF 内容…" ariaLabel="PDF 搜索"
      searching={searchResult.searching} matchCount={searchResult.matches.length} activeIndex={activeMatchIndex} truncated={searchResult.truncated}
      onChange={setSearchQuery} onStep={stepSearch} onClose={() => setSearchOpen(false)} /> : null}
    <div className="document-preview__body document-preview__body--pdf document-preview__body--continuous" ref={body} data-document-pages={pdf.numPages}>
      {layoutReady ? Array.from({ length: pdf.numPages }, (_, index) => <PdfPage key={index + 1} pdf={pdf} name={name} page={index + 1} zoom={zoom} width={width} active={active}
        searchQuery={searchOpen ? searchQuery : ''} activeMatchInPage={activeMatch?.page === index ? activeMatch.indexInPage : -1}
        onFailure={failure} onActive={onPageActive} />) : <PreviewMessage />}
    </div>
  </>
}
