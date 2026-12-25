import { normalizeRelativeDotSegments } from '@shared/path-safety'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type JSX } from 'react'
import { readFile, readSessionFile, readWorkspaceImageFile } from '@renderer/core/workspace/fs-client'
import { readWorkspaceImageThumbnail, cancelWorkspaceImageThumbnail } from '@renderer/core/engine/client'
import { getEngineSource, isEngineReady, subscribeEngineReadiness, subscribeEngineSource } from '@renderer/core/engine/source'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { isImageAttachment } from '@renderer/core/engine/chat-attachments'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { ImageViewerDialog } from './ImageViewerDialog'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'
import { resolveChatPath } from './chat-file-path'
import { pastedTextLabel } from '@shared/pasted-text-label'
import { AttachmentThumbnailStore, useSharedAttachmentThumbnail, isRetryableAttachmentThumbnailError,
  observeAttachmentThumbnailPriority, MAX_ATTACHMENT_THUMBNAIL_RETRIES,
  ATTACHMENT_THUMBNAIL_RETRY_DELAY_MS } from './attachment-thumbnail-store'
import type { ThumbnailPriority } from '@renderer/features/artifacts/thumbnail-priority-queue'
import { isManagedAttachmentPath } from '@shared/attachments'

const attachmentThumbnailStore = new AttachmentThumbnailStore({ cancel: cancelWorkspaceImageThumbnail })

export function attachmentThumbnailKey(source: number, root: string | null, file: Pick<ChatAttachment, 'path' | 'type'>, sessionId?: string): string {
  // The workspace/session/path binding is the cache identity. A ChatImage has
  // no attachment MIME metadata, so a guessed MIME type must not split the cache.
  return JSON.stringify([source, root, sessionId, file.path])
}

/** A preview may reuse a URL only while another mounted consumer owns its lease. */
export function peekAttachmentImageThumbnail(root: string | null, file: Pick<ChatAttachment, 'path' | 'type'>, sessionId?: string): string | null {
  const source = getEngineSource()
  return attachmentThumbnailStore.peek(attachmentThumbnailKey(source, root, file, sessionId), source)
}

export { isRetryableAttachmentThumbnailError }

export function useAttachmentImageThumbnail(root: string | null, file: ChatAttachment, sessionId?: string,
  priority: ThumbnailPriority | boolean | null = 'near', { allowLegacyProjectCopy = true } = {}): { src: string | null; error?: string; loading: boolean; retry: () => void } {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const enabled = isImageAttachment(file) && Boolean(root || sessionId) && (!sessionId || ready)
  const path = file.path
  const sessionKey = attachmentThumbnailKey(source, root, file, sessionId)
  const key = sessionId && !allowLegacyProjectCopy ? `${sessionKey}:session-only` : sessionKey
  const request = useMemo(() => enabled ? {
    key, source,
    read: (requestId: string) => readWorkspaceImageThumbnail({ requestId, sessionId,
      path: normalizeRelativeDotSegments(sessionId ? path : (resolveChatPath(path, root)?.filePath ?? path)),
      ...(sessionId && allowLegacyProjectCopy
        ? { localWorkspaceHint: isManagedAttachmentPath(path) ? root ?? undefined : undefined }
        : { workspaceRoot: root ?? undefined }) })
  } : null, [enabled, key, source, sessionId, path, root, allowLegacyProjectCopy])
  return useSharedAttachmentThumbnail(attachmentThumbnailStore, request,
    enabled ? (typeof priority === 'boolean' ? (priority ? 'near' : null) : priority) : null)
}

/** 字节数 → 人类可读（附件条上展示大小） */
export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 按工作区路径获取图片缩略图 URL（供引用选择器、行内 mention 等轻量展示使用） */
export function useAttachmentImageSrc(root: string | null, file: ChatAttachment, sessionId?: string): string | null {
  return useAttachmentImageThumbnail(root, file, sessionId, 'near').src
}

/** 附件预览状态：图片放大时始终按需读取原图，不复用缩略图 */
export interface AttachmentPreview {
  file: ChatAttachment
  src: string | null
}

/** Image previews share the same annotation/export surface as tool receipts. */
export function AttachmentPreviewDialog({ root, preview, onClose, images = [], onNavigate, onApply, sessionId }: {
  root: string | null
  preview: AttachmentPreview
  onClose: () => void
  images?: ChatAttachment[]
  onNavigate?: (file: ChatAttachment) => void
  onApply?: (file: File) => Promise<void>
  sessionId?: string
}): JSX.Element {
  const { file, src: initialSrc } = preview
  const isImage = isImageAttachment(file)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const [attempt, setAttempt] = useState(0)
  const identity = JSON.stringify([source, ready, root, sessionId, file.path, file.type, attempt])
  const [loaded, setLoaded] = useState<{ identity: string; src: string | null; bytes?: ArrayBuffer; text: string | null; error?: string } | null>(null)
  const textRef = useRef<HTMLPreElement>(null)
  // The preview owns its thumbnail lease too: virtualized conversation rows may
  // unmount the originating chip while the original is still loading.
  const placeholder = useAttachmentImageThumbnail(root, file, sessionId, isImage && !initialSrc ? 'visible' : null)
  const placeholderSrc = isImage && !initialSrc ? placeholder.src : null
  useEffect(() => {
    let active = true
    let objectUrl: string | null = null
    if (isImage && initialSrc && !file.sourceImage && !file.sourceAttachment) return
    if (!root && !sessionId) return
    if (sessionId && !ready) return
    const request = isImage ? readWorkspaceImageFile(sessionId, file.path, root, { allowLegacyProjectCopy: true })
      : sessionId ? readSessionFile(sessionId, file.path, root) : readFile(resolveChatPath(file.path, root)?.filePath ?? file.path)
    void request.then(result => {
      if (!active || source !== getEngineSource()) return
      if (isImage) {
        const buffer = result.bytes
        if (!buffer?.byteLength) throw new Error('图片内容无法读取')
        objectUrl = URL.createObjectURL(new Blob([buffer], { type: file.type || 'image/png' }))
        const keepBytes = Boolean(file.sourceImage || file.sourceAttachment)
        setLoaded({
          identity,
          src: objectUrl,
          bytes: keepBytes ? buffer : undefined,
          text: null
        })
        return
      }
      setLoaded({
        identity,
        src: null,
        text: result.truncated ? `${result.content}\n\n…（内容过长已截断）` : result.content
      })
    }).catch(() => {
      if (active && source === getEngineSource()) setLoaded({ identity, src: null, text: '（读取失败）', error: '原图读取失败，请重试' })
    })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [root, sessionId, file.path, file.type, file.sourceImage, file.sourceAttachment, isImage, initialSrc, identity, ready, source])
  const result = loaded?.identity === identity ? loaded : null
  const resultBytes = result?.bytes
  const originalReference = useMemo(() => {
    if (!isImage || !resultBytes || (!file.sourceImage && !file.sourceAttachment)) return undefined
    return {
      bytes: resultBytes,
      mimeType: file.type || 'image/png',
      ...(file.sourceImage ? { source: file.sourceImage } : {}),
      ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {})
    }
  }, [isImage, resultBytes, file.type, file.sourceImage, file.sourceAttachment])
  const { menu } = useDocumentContextMenu(textRef, { identity: file.path, path: file.path, root,
    active: !isImage && result?.text != null, getText: () => result?.text ?? '' })
  const index = images.findIndex(item => item.path === file.path)
  const title = images.length > 1 && index >= 0 ? `${file.name}（${index + 1} / ${images.length}）` : file.name
  const stableAssetKey = isImage && !initialSrc
    ? JSON.stringify(['attachment', source, root ?? '', sessionId ?? '', file.path, attempt])
    : undefined
  if (isImage) return <ImageViewerDialog src={initialSrc ?? result?.src ?? null} placeholderSrc={placeholderSrc} title={file.name} onClose={onClose}
    positionLabel={images.length > 1 && index >= 0 ? `${index + 1} / ${images.length}` : undefined}
    root={root} filePath={file.path} immutableAssetKey={stableAssetKey} onApply={onApply} loadError={initialSrc ? undefined : result?.error}
    originalReference={originalReference}
    onRetry={initialSrc ? undefined : () => setAttempt(n => n + 1)}
    onPrevious={images.length > 1 ? () => { if (index > 0) onNavigate?.(images[index - 1]) } : undefined}
    onNext={images.length > 1 ? () => { if (index >= 0 && index < images.length - 1) onNavigate?.(images[index + 1]) } : undefined}
    canPrevious={index > 0} canNext={index >= 0 && index < images.length - 1} />
  return <Dialog title={title} width={960} onClose={onClose}>
    <pre ref={textRef} tabIndex={0} className="attachment-text-preview">{result?.text ?? '加载中…'}</pre>{menu}
  </Dialog>
}

/** 附件 chip：图片只显示缩略图（点击放大才读原图），文本类可点击查看内容，其它显示图标 + 名称 */
export function AttachmentChip({
  root,
  file,
  onRemove,
  onPreview,
  sessionId,
  referenceLabel,
  disabled = false
}: {
  root: string | null
  file: ChatAttachment
  onRemove?: () => void
  onPreview: (file: ChatAttachment, src: string | null) => void
  sessionId?: string
  referenceLabel?: string
  disabled?: boolean
}): JSX.Element {
  const isImage = isImageAttachment(file)
  const isText =
    !isImage &&
    (file.type.startsWith('text/') ||
      /\.(txt|md|markdown|json|jsonc|log|csv|tsv|xml|ya?ml|toml|ini)$/i.test(file.name))
  const chipRef = useRef<HTMLSpanElement>(null)
  const [priority, setPriority] = useState<ThumbnailPriority | null>(null)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const autoRetryRef = useRef<{ path: string; count: number }>({ path: file.path, count: 0 })
  const autoRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearAutoRetryTimer = (): void => {
    if (autoRetryTimerRef.current !== null) {
      clearTimeout(autoRetryTimerRef.current)
      autoRetryTimerRef.current = null
    }
  }
  useEffect(() => () => {
    if (autoRetryTimerRef.current !== null) {
      clearTimeout(autoRetryTimerRef.current)
      autoRetryTimerRef.current = null
    }
  }, [file.path])
  useEffect(() => {
    if (!isImage || !chipRef.current) return
    return observeAttachmentThumbnailPriority(chipRef.current, '240px', setPriority)
  }, [isImage])
  const { src, error, retry } = useAttachmentImageThumbnail(root, file, sessionId, isImage ? priority : null)
  const thumbFailed = Boolean(error || (src && failedSrc === src))
  const pastedLabel = pastedTextLabel(file.name, file.type)
  const dragOutPath = useMemo(() => {
    if (onRemove) return null
    const resolved = resolveChatPath(file.path, root)?.filePath
    if (resolved && /^(?:[A-Za-z]:[\\/]|\/)/.test(resolved)) return resolved
    return /^(?:[A-Za-z]:[\\/]|\/)/.test(file.path) ? file.path : null
  }, [onRemove, file.path, root])
  const handleNativeDragStart = dragOutPath
    ? (event: DragEvent<HTMLElement>): void => {
        event.preventDefault()
        void window.aether?.window?.startFileDrag?.(dragOutPath).catch(() => undefined)
      }
    : undefined

  if (isImage) {
    return (
      <span
        ref={chipRef}
        className={`attach-chip attach-chip--image${thumbFailed ? ' attach-chip--image-error' : ''}`}
        title={dragOutPath ? `${file.path}\n可拖出到桌面或其他应用` : file.path}
        draggable={Boolean(dragOutPath)}
        onDragStart={handleNativeDragStart}
      >
        <button
          type="button"
          className="attach-chip__image-btn"
          title={thumbFailed ? `查看原图 ${file.name}` : `点击查看原图 ${file.name}`}
          aria-label={`查看 ${file.name}`}
          onClick={() => onPreview(file, null)}
        >
          {src && !thumbFailed ? (
            <img
              className="attach-chip__thumb"
              src={src}
              alt={file.name}
              data-image-quality="thumbnail"
              draggable={false}
              loading="lazy"
              decoding="async"
              onError={() => {
                // A blob URL can be revoked or fail to decode during fast
                // session/queue handoff; retry up to 3 times before surfacing retry UI.
                const tracker = autoRetryRef.current.path === file.path
                  ? autoRetryRef.current
                  : { path: file.path, count: 0 }
                if (tracker.count < MAX_ATTACHMENT_THUMBNAIL_RETRIES) {
                  autoRetryRef.current = { path: file.path, count: tracker.count + 1 }
                  clearAutoRetryTimer()
                  setFailedSrc(null)
                  autoRetryTimerRef.current = setTimeout(() => {
                    autoRetryTimerRef.current = null
                    retry()
                  }, ATTACHMENT_THUMBNAIL_RETRY_DELAY_MS)
                  return
                }
                setFailedSrc(src)
              }}
            />
          ) : (
            <Icon name="image" size={18} />
          )}
        </button>
        {thumbFailed ? (
          <button
            type="button"
            className="attach-chip__retry"
            title={error || '缩略图加载失败，点击重试'}
            aria-label={`重新加载缩略图 ${file.name}`}
            onClick={() => {
              clearAutoRetryTimer()
              autoRetryRef.current = { path: file.path, count: 0 }
              setFailedSrc(null)
              retry()
            }}
          >
            重试
          </button>
        ) : null}
        {referenceLabel ? <span className="attach-chip__reference attach-chip__reference--image">{referenceLabel}</span> : null}
        {onRemove ? (
          <button
            type="button"
            className="attach-chip__remove"
            title="移除附件"
            aria-label={`移除附件 ${file.name}`}
            disabled={disabled}
            onClick={onRemove}
          >
            <Icon name="close" size={12} />
          </button>
        ) : null}
      </span>
    )
  }

  const body = (
    <>
      {isImage ? <Icon name="image" size={16} /> : <FileGlyph name={file.name} mimeType={file.type} />}
      {referenceLabel && !pastedLabel ? <span className="attach-chip__reference">{referenceLabel}</span> : null}
      <span className="attach-chip__name">{pastedLabel ?? file.name}</span>
      {file.size > 0 ? <span className="attach-chip__size">{formatAttachmentBytes(file.size)}</span> : null}
    </>
  )

  return (
    <span
      className={`attach-chip${isText || isImage ? ' attach-chip--clickable' : ''}`}
      title={dragOutPath ? `${file.path}\n可拖出到桌面或其他应用` : file.path}
      draggable={Boolean(dragOutPath)}
      onDragStart={handleNativeDragStart}
    >
      {isText || isImage ? (
        <button
          type="button"
          className="attach-chip__open"
          title={pastedLabel ? `${file.name}\n长文本已折叠，点击查看全文` : `查看 ${file.name}`}
          onClick={() => onPreview(file, null)}
        >
          {body}
        </button>
      ) : (
        <>{body}</>
      )}
      {onRemove ? (
        <button
          type="button"
          className="attach-chip__remove"
          title="移除附件"
          aria-label={`移除附件 ${file.name}`}
          disabled={disabled}
          onClick={onRemove}
        >
          <Icon name="close" size={12} />
        </button>
      ) : null}
    </span>
  )
}
