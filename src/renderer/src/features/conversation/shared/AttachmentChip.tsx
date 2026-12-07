import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { readFile, readSessionFile } from '@renderer/core/workspace/fs-client'
import { fileContentBytes } from '@renderer/core/workspace/file-content-bytes'
import { readWorkspaceImageThumbnail } from '@renderer/core/engine/client'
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

/** 字节数 → 人类可读（附件条上展示大小） */
export function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

interface CachedAttachmentThumb {
  src: string
  bytes: number
  width: number
  height: number
}

const ATTACHMENT_THUMB_COUNT = 200
const ATTACHMENT_THUMB_BYTES = 32 * 1024 * 1024
const attachmentThumbCache = new Map<string, CachedAttachmentThumb>()
const attachmentThumbInflight = new Map<string, Promise<CachedAttachmentThumb>>()
let attachmentThumbBytes = 0
let attachmentThumbSource = -1
let attachmentThumbReads = 0
const attachmentThumbQueue = new Set<() => void>()

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  const parts: string[] = []
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunk)))
  }
  return `data:${mimeType};base64,${btoa(parts.join(''))}`
}

async function withAttachmentThumbSlot<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (attachmentThumbReads < 4) attachmentThumbReads++
  else {
    await new Promise<void>((resolve, reject) => {
      const start = (): void => {
        attachmentThumbQueue.delete(start)
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => {
        attachmentThumbQueue.delete(start)
        reject(signal.reason)
      }
      attachmentThumbQueue.add(start)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  try {
    signal.throwIfAborted()
    return await work()
  } finally {
    const next = attachmentThumbQueue.values().next().value
    if (next) next()
    else attachmentThumbReads--
  }
}

function evictAttachmentThumb(key: string, entry: CachedAttachmentThumb): void {
  attachmentThumbCache.delete(key)
  attachmentThumbBytes -= entry.bytes
}

async function loadAttachmentThumb(
  key: string,
  source: number,
  root: string | null,
  file: ChatAttachment,
  sessionId: string | undefined,
  signal: AbortSignal
): Promise<CachedAttachmentThumb> {
  if (attachmentThumbSource !== source) {
    attachmentThumbCache.clear()
    attachmentThumbBytes = 0
    attachmentThumbInflight.clear()
    attachmentThumbSource = source
  }
  const hit = attachmentThumbCache.get(key)
  if (hit) {
    attachmentThumbCache.delete(key)
    attachmentThumbCache.set(key, hit)
    return hit
  }
  let pending = attachmentThumbInflight.get(key)
  if (!pending) {
    const taskController = new AbortController()
    pending = withAttachmentThumbSlot(taskController.signal, async () => {
      const targetPath = sessionId ? file.path : (resolveChatPath(file.path, root)?.filePath ?? file.path)
      const loaded = await readWorkspaceImageThumbnail({
        sessionId,
        path: targetPath,
        workspaceRoot: root ?? undefined
      })
      const entry: CachedAttachmentThumb = {
        src: bytesToDataUrl(loaded.bytes, loaded.mimeType),
        bytes: loaded.bytes.byteLength,
        width: loaded.width,
        height: loaded.height
      }
      attachmentThumbCache.set(key, entry)
      attachmentThumbBytes += entry.bytes
      for (const [oldKey, oldEntry] of attachmentThumbCache) {
        if (attachmentThumbCache.size <= ATTACHMENT_THUMB_COUNT && attachmentThumbBytes <= ATTACHMENT_THUMB_BYTES) break
        evictAttachmentThumb(oldKey, oldEntry)
      }
      return entry
    })
    attachmentThumbInflight.set(key, pending)
    const clearPending = (): void => {
      if (attachmentThumbInflight.get(key) === pending) attachmentThumbInflight.delete(key)
    }
    pending.then(clearPending, clearPending)
  }
  return await new Promise<CachedAttachmentThumb>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending!.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** 按工作区路径加载有界图片缩略图（不拉取原图到渲染层） */
export function useAttachmentImageThumbnail(
  root: string | null,
  file: ChatAttachment,
  sessionId?: string,
  enabled = true
): { src: string | null; error?: string; loading: boolean; retry: () => void } {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([source, root, sessionId, file.path, file.type])
  const identity = JSON.stringify([key, ready, attempt])
  const [loaded, setLoaded] = useState<{ identity: string; src: string | null; error?: string } | null>(null)
  const canLoad = enabled && isImageAttachment(file) && Boolean(root || sessionId) && (!sessionId || ready)

  useEffect(() => {
    if (!canLoad) return
    const controller = new AbortController()
    void loadAttachmentThumb(key, source, root, file, sessionId, controller.signal).then(entry => {
      if (controller.signal.aborted) return
      setLoaded({ identity, src: entry.src })
    }, error => {
      if (!controller.signal.aborted) {
        const raw = error instanceof Error ? error.message : ''
        const message = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
        setLoaded({ identity, src: null, error: message || '缩略图加载失败' })
      }
    })
    return () => controller.abort()
  }, [canLoad, key, source, root, file, sessionId, identity])

  const retry = useCallback(() => {
    const existing = attachmentThumbCache.get(key)
    if (existing) evictAttachmentThumb(key, existing)
    setAttempt(n => n + 1)
  }, [key])

  const settled = loaded?.identity === identity ? loaded : null
  return {
    src: settled?.src ?? null,
    error: settled?.error,
    loading: canLoad && !settled,
    retry
  }
}

/** 按工作区路径获取图片缩略图 URL（供引用选择器、行内 mention 等轻量展示使用） */
export function useAttachmentImageSrc(root: string | null, file: ChatAttachment, sessionId?: string): string | null {
  return useAttachmentImageThumbnail(root, file, sessionId, true).src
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
  useEffect(() => {
    let active = true
    if (isImage && initialSrc && !file.sourceImage && !file.sourceAttachment) return
    if (!root && !sessionId) return
    if (sessionId && !ready) return
    const request = sessionId ? readSessionFile(sessionId, file.path, root) : readFile(resolveChatPath(file.path, root)?.filePath ?? file.path)
    void request.then(result => {
      if (active) setLoaded({ identity, src: result.base64 ? `data:${file.type};base64,${result.base64}` : null,
        bytes: isImage && (result.bytes || result.base64) ? fileContentBytes(result).slice().buffer : undefined,
        error: isImage && !result.base64 ? '图片内容无法读取' : undefined,
        text: result.truncated ? `${result.content}\n\n…（内容过长已截断）` : result.content })
    }).catch(() => { if (active) setLoaded({ identity, src: null, text: '（读取失败）', error: '原图读取失败，请重试' }) })
    return () => { active = false }
  }, [root, sessionId, file.path, file.type, file.sourceImage, file.sourceAttachment, isImage, initialSrc, identity, ready])
  const result = loaded?.identity === identity ? loaded : null
  const originalReference = useMemo(() => {
    if (!isImage || !result?.bytes || (!file.sourceImage && !file.sourceAttachment)) return undefined
    return {
      bytes: result.bytes,
      mimeType: file.type || 'image/png',
      ...(file.sourceImage ? { source: file.sourceImage } : {}),
      ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {})
    }
  }, [isImage, result?.bytes, file.type, file.sourceImage, file.sourceAttachment])
  const { menu } = useDocumentContextMenu(textRef, { identity: file.path, path: file.path, root,
    active: !isImage && result?.text != null, getText: () => result?.text ?? '' })
  const index = images.findIndex(item => item.path === file.path)
  const title = images.length > 1 && index >= 0 ? `${file.name}（${index + 1} / ${images.length}）` : file.name
  if (isImage) return <ImageViewerDialog src={initialSrc ?? result?.src ?? null} title={file.name} onClose={onClose}
    positionLabel={images.length > 1 && index >= 0 ? `${index + 1} / ${images.length}` : undefined}
    root={root} filePath={file.path} onApply={onApply} loadError={initialSrc ? undefined : result?.error}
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
  const [inView, setInView] = useState(false)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  useEffect(() => {
    if (!isImage || !chipRef.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setInView(true)
    }, { rootMargin: '240px' })
    observer.observe(chipRef.current)
    return () => observer.disconnect()
  }, [isImage])
  const { src, error, retry } = useAttachmentImageThumbnail(root, file, sessionId, isImage && inView)
  const thumbFailed = Boolean(error || (src && failedSrc === src))
  const pastedLabel = pastedTextLabel(file.name, file.type)

  if (isImage) {
    return (
      <span ref={chipRef} className={`attach-chip attach-chip--image${thumbFailed ? ' attach-chip--image-error' : ''}`} title={file.path}>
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
              decoding="async"
              onError={() => setFailedSrc(src)}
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
    <span className={`attach-chip${isText || isImage ? ' attach-chip--clickable' : ''}`} title={file.path}>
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
