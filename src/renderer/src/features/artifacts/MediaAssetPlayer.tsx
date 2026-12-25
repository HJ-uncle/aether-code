import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import { extensionOf, formatSize, videoAspectRatio } from '@renderer/core/editor/preview'
import {
  authorizeMediaStreamUrl,
  saveMediaAssetToFile,
  type MediaAssetRecord
} from '@renderer/core/engine/media'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { AudioPlayer } from '@renderer/ui/AudioPlayer'
import { VideoPlayer } from '@renderer/ui/VideoPlayer'
import {
  initialMediaPlayerLifecycle,
  mediaPlayerShouldAuthorize,
  mediaPlayerShouldMount,
  rememberMediaPlayerPosition,
  restoredMediaPlayerPosition,
  transitionMediaPlayer,
  type MediaPlayerZone
} from './media-player-visibility'
import { finalResultPreviewFormat } from './final-result-preview-format'
import './media-asset-player.css'

export interface MediaAssetPlayerProps {
  sessionId: string
  asset: MediaAssetRecord
  compact?: boolean
  className?: string
  active?: boolean
  positions?: Map<string, number>
  onVideoFrame?: (video: HTMLVideoElement) => boolean
  presentation?: 'conversation' | 'published'
  onCloseMediaPreview?: () => void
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
export function MediaAssetPlayer(props: MediaAssetPlayerProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  // A new asset or engine gets independent errors and playback progress even if a caller omits a key.
  return <MediaAssetPlayerView key={`${source}:${props.sessionId}:${props.asset.assetId}`} {...props} source={source} />
}

function MediaAssetPlayerView({ sessionId, asset, compact = false, className, active = true, source, positions, onVideoFrame, presentation, onCloseMediaPreview }: MediaAssetPlayerProps & { source: ReturnType<typeof getEngineSource> }): JSX.Element {
  const cardRef = useRef<HTMLDivElement>(null)
  const mediaRef = useRef<HTMLMediaElement | null>(null)
  const localPositions = useRef(new Map<string, number>())
  const positionRef = useRef((positions ?? localPositions.current).get(asset.assetId) ?? 0)
  const pendingRestore = useRef(positionRef.current > 0)
  const releasedMedia = useRef(new WeakSet<HTMLMediaElement>())
  const [zone, setZone] = useState<MediaPlayerZone>(() => typeof IntersectionObserver === 'undefined' ? 'visible' : 'outside')
  const [lifecycle, setLifecycle] = useState(initialMediaPlayerLifecycle)
  const [streamUrl, setStreamUrl] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const savingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (savingTimerRef.current) { clearTimeout(savingTimerRef.current); savingTimerRef.current = null }
  }, [])
  const [attempt, setAttempt] = useState(0)
  const [resolvedVideoRatio, setResolvedVideoRatio] = useState<number>()
  const isVideo = asset.kind === 'video'
  const sharedAudio = asset.kind === 'audio' && presentation !== undefined
  const videoRatio = isVideo ? resolvedVideoRatio ?? videoAspectRatio(asset.width, asset.height) : undefined
  const viewer = isVideo && onCloseMediaPreview ? { aspectRatio: videoRatio, onClose: onCloseMediaPreview } : undefined
  const streamMedia = isVideo || asset.kind === 'audio'
  const phase = !active && streamMedia ? 'idle' : streamMedia && typeof IntersectionObserver !== 'undefined' ? lifecycle.phase : 'active'
  const shouldAuthorize = mediaPlayerShouldAuthorize(phase)
  const mountedStreamUrl = phase === 'idle' ? null : streamUrl
  const shouldMount = mediaPlayerShouldMount(phase, Boolean(mountedStreamUrl))

  const rememberPosition = useCallback((media: HTMLMediaElement): void => {
    // A removed element can still deliver its queued pause after the replacement is attached.
    // The first visibility callback can also precede metadata restoration on a new element.
    if (!media.isConnected || releasedMedia.current.has(media) || pendingRestore.current) return
    positionRef.current = rememberMediaPlayerPosition({ phase: 'idle', currentTime: positionRef.current }, media.currentTime).currentTime
    ;(positions ?? localPositions.current).set(asset.assetId, positionRef.current)
  }, [asset.assetId, positions])

  const releaseMedia = useCallback((media: HTMLMediaElement): void => {
    rememberPosition(media)
    releasedMedia.current.add(media)
    media.pause()
    media.removeAttribute('src')
    media.load()
  }, [rememberPosition])

  const restorePosition = useCallback((media: HTMLMediaElement): void => {
    const position = restoredMediaPlayerPosition(positionRef.current, media.duration)
    pendingRestore.current = false
    if (position > 0 && Math.abs(media.currentTime - position) > 0.01) media.currentTime = position
  }, [])

  const attachMedia = useCallback((media: HTMLMediaElement | null): void => {
    if (mediaRef.current && mediaRef.current !== media) releaseMedia(mediaRef.current)
    // Re-mounted elements start at zero until metadata is read, even within one component instance.
    if (media && mediaRef.current !== media && positionRef.current > 0) pendingRestore.current = true
    mediaRef.current = media
    if (media && media.readyState >= 1) restorePosition(media)
  }, [releaseMedia, restorePosition])

  useEffect(() => {
    if (!active || !streamMedia || !cardRef.current || typeof IntersectionObserver === 'undefined') return
    let near = false
    let visible = false
    const updateZone = (): void => {
      const next: MediaPlayerZone = visible ? 'visible' : near ? 'near' : 'outside'
      const media = mediaRef.current
      if (media && next !== 'visible') {
        rememberPosition(media)
        media.pause()
      }
      setZone(next)
      setLifecycle(current => transitionMediaPlayer(rememberMediaPlayerPosition(current, positionRef.current), next))
      if (next === 'outside') setStreamUrl(null)
    }
    const visibility = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; updateZone() })
    const retention = new IntersectionObserver(([entry]) => { near = entry.isIntersecting; updateZone() }, { rootMargin: '240px' })
    visibility.observe(cardRef.current)
    retention.observe(cardRef.current)
    return () => { visibility.disconnect(); retention.disconnect() }
  }, [active, rememberPosition, streamMedia])

  useEffect(() => {
    if (!shouldAuthorize || streamUrl) return
    let current = true
    void authorizeMediaStreamUrl(sessionId, asset.assetId)
      .then(url => {
        if (current && source === getEngineSource()) setStreamUrl(url)
      })
      .catch(reason => {
        if (current && source === getEngineSource()) setError(reason instanceof Error ? reason.message : '无法加载媒体流')
      })
    return () => { current = false }
  }, [asset.assetId, attempt, phase, sessionId, shouldAuthorize, source, streamUrl])

  useEffect(() => {
    const media = mediaRef.current
    if (media && phase !== 'active') {
      rememberPosition(media)
      media.pause()
    }
  }, [phase, rememberPosition])

  const onVideoMetadata = (video: HTMLVideoElement): void => {
    const decodedRatio = videoAspectRatio(video.videoWidth, video.videoHeight)
    const ratio = viewer ? decodedRatio : videoRatio ?? decodedRatio
    if (ratio === undefined) {
      setError('无法读取视频画面尺寸，请重试。')
      return
    }
    setResolvedVideoRatio(ratio)
    restorePosition(video)
  }

  const activate = (): void => {
    if (active && streamMedia) setLifecycle(current => transitionMediaPlayer(current, 'visible', true))
  }

  const retry = (): void => {
    setError('')
    setStreamUrl(null)
    setAttempt(value => value + 1)
    activate()
  }

  const handleSave = async (): Promise<void> => {
    if (savingRef.current) return
    savingRef.current = true
    if (savingTimerRef.current) clearTimeout(savingTimerRef.current)
    savingTimerRef.current = setTimeout(() => { savingTimerRef.current = null; setSaving(true) }, 150)
    try {
      const res = await saveMediaAssetToFile(sessionId, asset)
      if (res.saved) {
        toast.info(`已保存：${asset.name}（${formatSize(res.bytes ?? asset.sizeBytes)}）`)
      }
    } catch (err) {
      toast.warning(err instanceof Error ? err.message : '另存失败，请重试')
    } finally {
      if (savingTimerRef.current) { clearTimeout(savingTimerRef.current); savingTimerRef.current = null }
      savingRef.current = false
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

  const saveButton = <button
    type="button"
    className={isVideo ? 'video-player__button video-player__button--label' : sharedAudio ? 'audio-player__button audio-player__button--label' : 'btn btn--sm'}
    disabled={saving || (sharedAudio && !active)}
    onClick={() => void handleSave()}
    data-testid={`save-media-asset-${asset.assetId}`}
    aria-label={`另存 ${asset.name}`}
  >
    {saving ? <Spinner size={12} /> : <Icon name="download" size={13} />}
    <span>另存原件</span>
  </button>
  const status = error ? (
    <div className="media-asset-player__status" role="alert"><ErrorText message={error} fallback="媒体暂时无法加载。" /><button type="button" className="btn btn--sm" onClick={retry}>重试</button></div>
  ) : !shouldMount ? (
    <div className="media-asset-player__status" role="status">
      <span>{phase === 'retained' ? '媒体已暂停，返回视口可继续。' : '进入视口后加载预览。'}</span>
      {phase !== 'retained' ? <button type="button" className="btn btn--sm" onClick={activate}>加载预览</button> : null}
    </div>
  ) : !mountedStreamUrl ? (
    <div className="media-asset-player__status" role="status"><Spinner size={14} /> 正在连接媒体流…</div>
  ) : null

  const video = isVideo ? <VideoPlayer
    name={asset.name}
    details={`${asset.mimeType.replace(/^video\//i, '').toUpperCase()} · ${formatSize(asset.sizeBytes)}`}
    detailsTitle={`${metaParts.join(' · ')}\nSHA-256: ${asset.sha256}`}
    src={status ? null : mountedStreamUrl}
    showVideo={videoRatio !== undefined}
    durationSec={asset.durationMs === undefined ? undefined : asset.durationMs / 1000}
    extendedControls
    hideControlsOnLeave={presentation === 'conversation'}
    viewer={viewer}
    actions={viewer ? saveButton : <div className="video-player__actions">{saveButton}</div>}
    fallback={status ?? <div className="media-asset-player__status" role="status"><Spinner size={14} /> 正在读取视频尺寸…</div>}
    onVideoRef={attachMedia}
    onMetadata={onVideoMetadata}
    onFrameReady={onVideoFrame}
    onPositionChange={rememberPosition}
    onError={() => setError('媒体内容无法解码或加载，请重试。')}
    videoTestId={`media-video-${asset.assetId}`}
  /> : null
  const audio = sharedAudio ? <AudioPlayer
    name={asset.name}
    details={`${extensionOf(finalResultPreviewFormat({ mimeType: asset.mimeType, path: asset.name })).toUpperCase()} · ${formatSize(asset.sizeBytes)}`}
    detailsTitle={`${metaParts.join(' · ')}\nSHA-256: ${asset.sha256}`}
    src={status ? null : mountedStreamUrl}
    durationSec={asset.durationMs === undefined ? undefined : asset.durationMs / 1000}
    visible={active}
    actions={saveButton}
    onClose={onCloseMediaPreview}
    fallback={status}
    onAudioRef={attachMedia}
    onMetadata={restorePosition}
    onPositionChange={rememberPosition}
    onError={() => setError('媒体内容无法解码或加载，请重试。')}
    audioTestId={`media-audio-${asset.assetId}`}
  /> : null

  return (
    <div
      ref={cardRef}
      className={`media-asset-player${isVideo ? ' media-asset-player--video' : sharedAudio ? ' media-asset-player--shared-audio' : ''}${compact ? ' media-asset-player--compact' : ''}${className ? ` ${className}` : ''}`}
      data-media-asset-id={asset.assetId}
      data-media-asset-kind={asset.kind}
      data-media-asset-sha256={asset.sha256}
      data-media-player-zone={streamMedia ? active ? zone : 'outside' : undefined}
      data-media-player-phase={streamMedia ? phase : undefined}
      onPointerDownCapture={activate}
      onFocusCapture={activate}
    >
      {!isVideo && !sharedAudio && <div className="media-asset-player__header">
        <div className="media-asset-player__title">
          <strong title={asset.name}>{asset.name}</strong>
          <span title={`SHA-256: ${asset.sha256}`}>{metaParts.join(' · ')}</span>
        </div>
        {saveButton}
      </div>}
      {viewer ? video : <div className={`media-asset-player__stage${isVideo ? ' media-asset-player__stage--video' : sharedAudio ? ' media-asset-player__stage--shared-audio' : ''}`}
        style={videoRatio === undefined ? undefined : { aspectRatio: String(videoRatio) }}>
        {isVideo ? video : sharedAudio ? audio : status ?? (mountedStreamUrl && (asset.kind === 'audio' ? (
          <audio
            key={mountedStreamUrl}
            ref={attachMedia}
            src={mountedStreamUrl}
            crossOrigin="anonymous"
            controls
            preload="metadata"
            onLoadedMetadata={event => restorePosition(event.currentTarget)}
            onPause={event => rememberPosition(event.currentTarget)}
            onSeeked={event => rememberPosition(event.currentTarget)}
            onError={() => setError('媒体内容无法解码或加载，请重试。')}
            data-testid={`media-audio-${asset.assetId}`}
          />
        ) : (
          <img
            key={mountedStreamUrl}
            src={mountedStreamUrl}
            alt={asset.name}
            decoding="async"
            data-testid={`media-image-${asset.assetId}`}
          />
        )))}
      </div>}
    </div>
  )
}
