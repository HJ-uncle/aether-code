import { useEffect, useState, useSyncExternalStore, type JSX } from 'react'
import { formatSize } from '@renderer/core/editor/preview'
import {
  authorizeMediaStreamUrl,
  saveMediaAssetToFile,
  type MediaAssetRecord
} from '@renderer/core/engine/media'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import '../canvas/canvas-media-workflow.css'

export interface MediaAssetPlayerProps {
  sessionId: string
  asset: MediaAssetRecord
  compact?: boolean
  className?: string
}

function formatDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

/** Stream-backed preview + verified native save for immutable session media assets. */
export function MediaAssetPlayer({ sessionId, asset, compact = false, className }: MediaAssetPlayerProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [streamUrl, setStreamUrl] = useState<string | null>(null)
  const [error, setError] = useState<string>('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    setStreamUrl(null)
    setError('')
    void authorizeMediaStreamUrl(sessionId, asset.assetId)
      .then(url => {
        if (active && source === getEngineSource()) setStreamUrl(url)
      })
      .catch(err => {
        if (active && source === getEngineSource()) setError(err instanceof Error ? err.message : '无法加载媒体流')
      })
    return () => { active = false }
  }, [sessionId, asset.assetId, source])

  const handleSave = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    try {
      const res = await saveMediaAssetToFile(sessionId, asset)
      if (res.saved) {
        toast.info(`已保存：${asset.name}（${formatSize(res.bytes ?? asset.sizeBytes)}）`)
      }
    } catch (err) {
      toast.warning(err instanceof Error ? err.message : '另存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  const metaParts = [
    asset.mimeType,
    formatSize(asset.sizeBytes),
    asset.width && asset.height ? `${asset.width}×${asset.height}` : '',
    asset.fps ? `${Math.round(asset.fps)}fps` : '',
    formatDuration(asset.durationMs)
  ].filter(Boolean)

  return (
    <div
      className={`media-asset-player${compact ? ' media-asset-player--compact' : ''}${className ? ` ${className}` : ''}`}
      data-media-asset-id={asset.assetId}
      data-media-asset-kind={asset.kind}
      data-media-asset-sha256={asset.sha256}
    >
      <div className="media-asset-player__header">
        <div className="media-asset-player__title">
          <strong title={asset.name}>{asset.name}</strong>
          <span title={`SHA-256: ${asset.sha256}`}>{metaParts.join(' · ')}</span>
        </div>
        <button
          type="button"
          className="btn btn--sm"
          disabled={saving}
          onClick={() => void handleSave()}
          data-testid={`save-media-asset-${asset.assetId}`}
          aria-label={`另存 ${asset.name}`}
        >
          {saving ? <Spinner size={12} /> : <Icon name="download" size={13} />}
          <span>另存原件</span>
        </button>
      </div>
      <div className="media-asset-player__stage">
        {error ? (
          <div className="media-asset-player__status" role="alert">{error}</div>
        ) : !streamUrl ? (
          <div className="media-asset-player__status" role="status"><Spinner size={14} /> 正在连接媒体流…</div>
        ) : asset.kind === 'video' ? (
          <video
            key={streamUrl}
            src={streamUrl}
            controls
            preload="metadata"
            playsInline
            data-testid={`media-video-${asset.assetId}`}
          />
        ) : asset.kind === 'audio' ? (
          <audio
            key={streamUrl}
            src={streamUrl}
            controls
            preload="metadata"
            data-testid={`media-audio-${asset.assetId}`}
          />
        ) : (
          <img
            key={streamUrl}
            src={streamUrl}
            alt={asset.name}
            decoding="async"
            data-testid={`media-image-${asset.assetId}`}
          />
        )}
      </div>
    </div>
  )
}
