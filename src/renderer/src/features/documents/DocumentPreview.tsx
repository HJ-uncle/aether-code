import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'
import { Icon } from '@renderer/ui/icons'
import { documentBytes, documentKindFor, previewErrorMessage } from './document-kind'
import { PreviewActions, PreviewMessage } from './preview-controls'
import { sendDocumentAnnotationToAi } from './document-annotation'
import './document-preview.css'

const PdfPreview = lazy(() => import('./PdfDocumentPreview'))
const OfficePreview = lazy(() => import('./OfficeDocumentPreview'))
const SpreadsheetPreview = lazy(() => import('./SpreadsheetDocumentPreview'))

export interface DocumentPreviewProps {
  name: string
  /** Parser identity is independent of the user-visible delivery name. */
  formatName?: string
  base64?: string
  /** Direct preview bytes avoid a base64 round trip for Office and PDF. */
  data?: ArrayBuffer
  size: number
  /** Include the task/source epoch when the surrounding panel is reused. */
  identityKey?: string
  /** Hidden previews retain their bounded parser and page for instant Work tab reuse. */
  active?: boolean
}

export function DocumentPreview({ active = true, ...props }: DocumentPreviewProps): JSX.Element | null {
  const host = useRef<HTMLDivElement>(null)
  const [annotationDraft, setAnnotationDraft] = useState<{ excerpt: string; comment: string } | null>(null)
  const [sentNotice, setSentNotice] = useState('')
  const openAnnotation = (initialExcerpt?: string): void => {
    let excerpt = initialExcerpt?.trim() ?? ''
    if (!excerpt && host.current) {
      const sel = host.current.ownerDocument.getSelection()
      if (sel && !sel.isCollapsed && sel.anchorNode && host.current.contains(sel.anchorNode)) {
        excerpt = sel.toString().trim()
      }
    }
    setAnnotationDraft({ excerpt, comment: '' })
  }
  useEffect(() => {
    setAnnotationDraft(null)
  }, [props.identityKey, props.name, props.formatName])
  useEffect(() => {
    if (!sentNotice) return
    const timer = window.setTimeout(() => setSentNotice(''), 2200)
    return () => window.clearTimeout(timer)
  }, [sentNotice])
  const submitAnnotation = (): void => {
    if (!annotationDraft?.comment.trim()) return
    const sent = sendDocumentAnnotationToAi({
      documentName: props.name,
      kind: documentKindFor(props.formatName ?? props.name) || undefined,
      excerpt: annotationDraft.excerpt || undefined,
      comment: annotationDraft.comment
    })
    if (sent) {
      setAnnotationDraft(null)
      setSentNotice('批注已发送到当前对话输入框')
    }
  }
  const { menu } = useDocumentContextMenu(host, {
    active,
    onAnnotateSelection: (text) => openAnnotation(text),
    getContentRoot: target => target?.closest<HTMLElement>('.document-preview__notes-content') ??
      host.current?.querySelector<HTMLElement>('.document-preview__body') ?? null
  })
  return (
    <>
      <div ref={host} className="document-preview-host" hidden={!active} tabIndex={0}>
        <PreviewActions>
          <button
            type="button"
            className="document-preview__annotate-trigger"
            title="针对当前文档或选中内容写一条批注发给 AI"
            aria-pressed={Boolean(annotationDraft)}
            onClick={() => (annotationDraft ? setAnnotationDraft(null) : openAnnotation())}
          >
            <Icon name="chat" size={13} />
            <span>批注</span>
          </button>
        </PreviewActions>
        {sentNotice ? (
          <p className="document-preview__annotation-toast" role="status">
            {sentNotice}
          </p>
        ) : null}
        {annotationDraft ? (
          <div className="document-preview__annotation-bar" aria-label="添加文档批注并发给 AI">
            <div className="document-preview__annotation-head">
              <span>批注：{props.name}{annotationDraft.excerpt ? '（已附选中内容）' : ''}</span>
              <button type="button" onClick={() => setAnnotationDraft(null)}>取消</button>
            </div>
            {annotationDraft.excerpt ? (
              <blockquote className="document-preview__annotation-excerpt" title={annotationDraft.excerpt}>
                {annotationDraft.excerpt.slice(0, 180)}{annotationDraft.excerpt.length > 180 ? '…' : ''}
              </blockquote>
            ) : null}
            <div className="document-preview__annotation-row">
              <textarea
                rows={2}
                autoFocus
                placeholder="写下针对这份文档的修改或提问意见（Ctrl+Enter 立即发给 AI）…"
                value={annotationDraft.comment}
                onChange={(event) => setAnnotationDraft((prev) => (prev ? { ...prev, comment: event.target.value } : null))}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setAnnotationDraft(null)
                  else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault()
                    submitAnnotation()
                  }
                }}
              />
              <button
                type="button"
                className="document-preview__annotation-send"
                disabled={!annotationDraft.comment.trim()}
                onClick={submitAnnotation}
              >
                发给 AI
              </button>
            </div>
          </div>
        ) : null}
        <DocumentPreviewContent key={JSON.stringify([props.identityKey, props.name, props.formatName])} {...props} active={active} />
      </div>
      {menu}
    </>
  )
}

class PreviewBoundary extends Component<{ children: ReactNode; onRetry: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true } }
  render(): ReactNode { return this.state.failed ? <PreviewMessage error="预览组件暂时无法加载。" onRetry={this.props.onRetry} /> : this.props.children }
}

function DocumentPreviewContent({ name, formatName = name, base64, data, size, identityKey, active }: Omit<DocumentPreviewProps, 'active'> & { active: boolean }): JSX.Element {
  const [attempt, retry] = useState(0)
  const kind = documentKindFor(formatName)
  const input = useMemo(() => {
    try { return data ? { data } : base64 !== undefined ? { data: documentBytes(base64, size) } : { error: '文件内容不完整，请重新读取后再试。' } }
    catch (reason: unknown) { return { error: previewErrorMessage(reason) } }
  }, [base64, data, size])
  return <section className="document-preview" data-document-preview={kind || 'unsupported'} aria-label={`${name}文档预览`}>
    <div className="document-preview__content" key={attempt}>
      {input.error || !kind || !input.data ? <PreviewMessage error={input.error || '此格式暂不支持预览。'} /> :
        <PreviewBoundary onRetry={() => retry(value => value + 1)}><Suspense fallback={<PreviewMessage />}>
          {kind === 'pdf' ? <PdfPreview data={input.data} name={name} sessionKey={identityKey || name} active={active} onRetry={() => retry(value => value + 1)} /> :
            kind === 'xlsx' ? <SpreadsheetPreview data={input.data} sessionKey={`${identityKey || name}:${attempt}`} active={active} onRetry={() => retry(value => value + 1)} /> : <OfficePreview data={input.data} kind={kind} name={name} sessionKey={identityKey || name} active={active} onRetry={() => retry(value => value + 1)} />}
        </Suspense></PreviewBoundary>}
    </div>
  </section>
}
