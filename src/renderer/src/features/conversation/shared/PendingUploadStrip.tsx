import { useEffect, useState, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { formatAttachmentBytes } from './AttachmentChip'
import './attachment-references.css'

export type PendingUploadStatus = 'queued' | 'waiting-workspace' | 'uploading' | 'failed'

export interface PendingUploadItem {
  id: string
  file: File
  status: PendingUploadStatus
  error?: string
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i

function isPendingImageFile(file: File): boolean {
  return (file.type || '').startsWith('image/') || IMAGE_EXT_RE.test(file.name || '')
}

function pendingUploadStatusText(item: PendingUploadItem): string {
  switch (item.status) {
    case 'queued':
      return '附件排队中…'
    case 'waiting-workspace':
      return '等待工作区就绪'
    case 'uploading':
      return '正在准备附件…'
    case 'failed': {
      const reason = item.error?.trim()
      return reason ? `上传失败：${reason}` : '上传失败'
    }
  }
}

function PendingUploadCard({
  item,
  onRetry,
  onRemove
}: {
  item: PendingUploadItem
  onRetry: (id: string) => void
  onRemove: (id: string) => void
}): JSX.Element {
  const isImage = isPendingImageFile(item.file)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewFailed, setPreviewFailed] = useState(false)

  useEffect(() => {
    setPreviewFailed(false)
    if (!isImage || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setPreviewUrl(null)
      return
    }
    let url: string | null = null
    try {
      url = URL.createObjectURL(item.file)
      setPreviewUrl(url)
    } catch {
      setPreviewUrl(null)
    }
    return () => {
      if (url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    }
  }, [item.file, isImage])

  const statusText = pendingUploadStatusText(item)
  const isFailed = item.status === 'failed'
  const sizeText = item.file.size > 0 ? formatAttachmentBytes(item.file.size) : ''

  return (
    <div
      role="listitem"
      data-testid="pending-upload"
      data-upload-id={item.id}
      data-upload-status={item.status}
      className={`pending-upload-card${isFailed ? ' pending-upload-card--failed' : ''}${isImage ? ' pending-upload-card--image' : ''}`}
      title={isFailed ? `${item.file.name}\n${statusText}` : `${item.file.name} · ${statusText}`}
    >
      <div className="pending-upload-card__preview">
        {isImage ? (
          previewUrl && !previewFailed ? (
            <img
              className="pending-upload-card__thumb"
              src={previewUrl}
              decoding="async"
              alt={item.file.name}
              draggable={false}
              onError={() => setPreviewFailed(true)}
            />
          ) : (
            <Icon name="image" size={18} />
          )
        ) : (
          <FileGlyph name={item.file.name} mimeType={item.file.type} />
        )}
      </div>
      <div className="pending-upload-card__meta">
        <div className="pending-upload-card__header">
          <span className="pending-upload-card__name">{item.file.name}</span>
          {sizeText ? <span className="pending-upload-card__size">{sizeText}</span> : null}
        </div>
        <div className="pending-upload-card__status" role={isFailed ? 'alert' : 'status'}>
          {isFailed ? <Icon name="alert-circle" size={12} /> : <Spinner size={12} />}
          <span className="pending-upload-card__status-text">{statusText}</span>
        </div>
      </div>
      <div className="pending-upload-card__actions">
        {isFailed ? (
          <button
            type="button"
            className="pending-upload-card__btn pending-upload-card__btn--retry"
            title={`重试上传 ${item.file.name}`}
            onClick={() => onRetry(item.id)}
          >
            重试
          </button>
        ) : null}
        <button
          type="button"
          className="pending-upload-card__btn pending-upload-card__btn--remove"
          title={`移除 ${item.file.name}`}
          onClick={() => onRemove(item.id)}
        >
          移除
        </button>
      </div>
    </div>
  )
}

export function PendingUploadStrip({
  items,
  onRetry,
  onRemove
}: {
  items: readonly PendingUploadItem[]
  onRetry: (id: string) => void
  onRemove: (id: string) => void
}): JSX.Element {
  return (
    <div className="pending-upload-strip" role="list" aria-label="待上传附件">
      {items.map(item => (
        <PendingUploadCard key={item.id} item={item} onRetry={onRetry} onRemove={onRemove} />
      ))}
    </div>
  )
}
