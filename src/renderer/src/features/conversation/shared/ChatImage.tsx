import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { assertEngineSource, getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { readWorkspaceImageFile } from '@renderer/core/workspace/fs-client'
import { ImageViewerDialog } from './ImageViewerDialog'
import { classifyChatImage, chatImageFileBlob } from './chat-image-source'
import { useAttachmentImageThumbnail } from './AttachmentChip'
import { observeAttachmentThumbnailPriority } from './attachment-thumbnail-store'
import type { ChatFileContext } from './chat-link'
import type { ThumbnailPriority } from '@renderer/features/artifacts/thumbnail-priority-queue'
import './chat-image.css'

const THUMBNAIL_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i

/** A reply image keeps the same session and engine as the text around it.
 * Only the session file API may resolve model-supplied paths; never fall back
 * to the active editor or the unrestricted external-file picker. */
export function ChatImage({ href, alt, title, context }: {
  href: string; alt: string; title?: string | null; context?: ChatFileContext
}): JSX.Element {
  const { engine } = useApp()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [ownerSource] = useState(getEngineSource)
  const sessionId = context?.sessionId, workspaceRoot = context?.workspaceRoot
  const target = useMemo(() => classifyChatImage(href, sessionId, engine.snapshot.baseUrl), [href, sessionId, engine.snapshot.baseUrl])
  const request = useMemo(() => ({ target, sessionId, workspaceRoot, source }), [target, sessionId, workspaceRoot, source])
  const useThumbnail = target.kind === 'file' && Boolean(sessionId) && THUMBNAIL_EXT_RE.test(target.path)
  const hostRef = useRef<HTMLSpanElement>(null)
  const [priority, setPriority] = useState<ThumbnailPriority | null>(null)
  const [originalLoaded, setOriginalLoaded] = useState<{ request: typeof request; src?: string; error?: string }>()
  const [fullLoaded, setFullLoaded] = useState<{ request: typeof request; src?: string; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const [fullAttempt, setFullAttempt] = useState(0)
  const [failedSource, setFailedSource] = useState('')
  const [expanded, setExpanded] = useState(false)
  const label = alt.trim() || title?.trim() || '结果图片'
  const current = ownerSource === source

  useEffect(() => {
    if (target.kind !== 'file' || !hostRef.current) return
    return observeAttachmentThumbnailPriority(hostRef.current, '280px', setPriority)
  }, [target.kind])

  const thumbnailFile = useMemo(() => ({
    path: target.kind === 'file' ? target.path : href,
    name: label,
    type: 'image/png',
    size: 0
  }), [target, href, label])
  const thumbnail = useAttachmentImageThumbnail(workspaceRoot ?? null, thumbnailFile, sessionId,
    useThumbnail && current ? (expanded ? 'visible' : priority) : null, { allowLegacyProjectCopy: false })

  // Non-thumbnail formats retain their original-only path; scrolling away drops
  // the URL and its element reference just like the shared thumbnail store.
  useEffect(() => {
    if (target.kind !== 'file' || !priority || useThumbnail || !current) return
    let active = true
    let objectUrl: string | null = null
    void (async () => {
      try {
        assertEngineSource(ownerSource)
        if (!sessionId) throw new Error('这张图片缺少所属会话信息')
        const file = await readWorkspaceImageFile(sessionId, target.path, workspaceRoot)
        assertEngineSource(ownerSource)
        if (!active) return
        objectUrl = URL.createObjectURL(chatImageFileBlob(file))
        setOriginalLoaded({ request, src: objectUrl })
      } catch (error) {
        if (active) setOriginalLoaded({ request, error: error instanceof Error ? error.message : '图片暂时无法加载' })
      }
    })()
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [request, target, sessionId, workspaceRoot, ownerSource, attempt, priority, useThumbnail, current])

  // Load full-resolution bytes on demand only while the lightbox is open, and drop them on close.
  useEffect(() => {
    if (!expanded || !useThumbnail || target.kind !== 'file' || !current) return
    let active = true, objectUrl: string | undefined
    void (async () => {
      try {
        assertEngineSource(ownerSource)
        if (!sessionId) throw new Error('这张图片缺少所属会话信息')
        const file = await readWorkspaceImageFile(sessionId, target.path, workspaceRoot)
        assertEngineSource(ownerSource)
        if (!active) return
        objectUrl = URL.createObjectURL(chatImageFileBlob(file))
        setFullLoaded({ request, src: objectUrl })
      } catch (error) {
        if (active) setFullLoaded({ request, error: error instanceof Error ? error.message : '原图加载失败，请重试' })
      }
    })()
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [expanded, useThumbnail, target, current, ownerSource, sessionId, workspaceRoot, request, fullAttempt])

  const result = useThumbnail
    ? { src: thumbnail.src ?? undefined, error: thumbnail.error }
    : priority && originalLoaded?.request === request ? originalLoaded : undefined
  const fullResult = expanded && current && fullLoaded?.request === request ? fullLoaded : undefined
  const src = target.kind === 'data' ? target.src : current ? result?.src : undefined
  const error = target.kind === 'unavailable' ? target.message
    : target.kind === 'file' && !current ? '图片所属连接已变化，请重新打开这条回复'
      : result?.error ?? (src && failedSource === src ? '图片内容无法解码' : undefined)
  const ready = !!src && !error
  const viewerSrc = useThumbnail ? (fullResult?.src ?? null) : (src ?? null)
  const viewerPlaceholder = useThumbnail ? (src ?? null) : null
  // Portal clicks still bubble through React ancestors. Keep preview controls
  // from activating a Markdown link that also contains surrounding text.
  return <span ref={hostRef} className="md-image" onClick={event => { event.preventDefault(); event.stopPropagation() }}>
    {ready ? <button type="button" className="md-image__preview" aria-label={`放大查看 ${label}`}
      title={title ?? undefined} onClick={event => { event.preventDefault(); event.stopPropagation(); setExpanded(true) }}>
      <img src={src} alt={label} data-image-quality={useThumbnail ? 'thumbnail' : undefined} loading="lazy" decoding="async" onError={() => setFailedSource(src)} />
    </button> : <span className="md-image__status" role="status" aria-label={label}>
      <span>{label}</span>
      <span className="md-image__hint">{error ?? '正在加载图片…'}</span>
      {target.kind === 'file' && current && error ? <button type="button" className="md-image__retry" onClick={() => {
        if (useThumbnail) thumbnail.retry()
        else { setOriginalLoaded(undefined); setAttempt(value => value + 1) }
        setFailedSource('')
      }}>重新加载图片</button> : null}
    </span>}
    <ImageViewerDialog
      src={viewerSrc}
      placeholderSrc={viewerPlaceholder}
      title={label}
      loadError={useThumbnail ? fullResult?.error : undefined}
      onRetry={useThumbnail && fullResult?.error ? () => { setFullLoaded(undefined); setFullAttempt(v => v + 1) } : undefined}
      open={expanded && ready}
      onClose={() => { setExpanded(false); setFullLoaded(undefined) }}
    />
  </span>
}
