import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type ReactNode, type RefObject } from 'react'
import { toast } from '@renderer/core/toast'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { Icon } from './icons'
import { formatMediaClock, MediaScrubber } from './MediaScrubber'
import './video-player.css'

interface VideoPlayerProps {
  className?: string
  name: string
  details: string
  detailsTitle?: string
  src?: string | null
  durationSec?: number
  showVideo?: boolean
  extendedControls?: boolean
  hideControlsOnLeave?: boolean
  viewer?: { aspectRatio?: number; onClose: () => void }
  actions?: ReactNode
  fallback?: ReactNode
  videoLabel?: string
  videoTestId?: string
  onVideoRef?: (video: HTMLVideoElement | null) => void
  onMetadata?: (video: HTMLVideoElement) => void
  onFrameReady?: (video: HTMLVideoElement) => boolean
  onPositionChange?: (video: HTMLVideoElement) => void
  onTogglePlayback?: (video: HTMLVideoElement) => void
  onError?: () => void
}

function VideoInfo({ name, details, detailsTitle }: Pick<VideoPlayerProps, 'details' | 'detailsTitle'> & { name?: string }): JSX.Element {
  return <div className="video-player__info">
    {name !== undefined && <span className="video-player__title" title={name}>{name}</span>}
    <span className="video-player__details" title={detailsTitle ?? details}>{details}</span>
  </div>
}

export function VideoPlayer({ className, name, details, detailsTitle, src, showVideo = true, hideControlsOnLeave, viewer, actions, fallback, ...props }: VideoPlayerProps): JSX.Element {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const [muted, setMuted] = useState(false)
  const showingVideo = Boolean(src) && showVideo
  const autoHide = Boolean(hideControlsOnLeave || viewer)
  const style = viewer ? { '--video-viewer-ratio': viewer.aspectRatio ?? 16 / 9 } as CSSProperties : undefined

  return <div className={`video-player${viewer ? ' video-player--viewer' : ''}${autoHide ? ' video-player--hide-controls-on-leave' : ''}${className ? ` ${className}` : ''}`} ref={surfaceRef} style={style}>
    {viewer ? <header className="video-player__viewer-header">
      <span className="video-player__viewer-title" title={name}>{name}</span>
      <div className="video-player__actions video-player__actions--viewer">
        {actions}
        <button type="button" className="video-player__button" aria-label="关闭" title="关闭" onClick={viewer.onClose}>
          <Icon name="close" size={14} />
        </button>
      </div>
    </header> : null}
    {src && <VideoPlayback key={src} {...props} name={name} details={details} detailsTitle={detailsTitle} src={src} showVideo={showVideo}
      viewer={viewer} hideControlsOnLeave={autoHide} surfaceRef={surfaceRef} muted={muted} setMuted={setMuted} />}
    {!showingVideo && fallback}
    {!showingVideo && props.extendedControls && <div className="video-player__hud video-player__hud--info">
      <VideoInfo name={viewer ? undefined : name} details={details} detailsTitle={detailsTitle} />
    </div>}
    {!viewer && actions}
  </div>
}

function mediaDuration(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]

function VideoPlayback({ name, details, detailsTitle, src, durationSec = 0, showVideo, extendedControls, hideControlsOnLeave, viewer, videoLabel, videoTestId,
  onVideoRef, onMetadata, onFrameReady, onPositionChange, onTogglePlayback, onError, surfaceRef, muted, setMuted }: VideoPlayerProps & {
  src: string; showVideo: boolean; surfaceRef: RefObject<HTMLDivElement | null>; muted: boolean; setMuted: (muted: boolean) => void
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const [frameReady, setFrameReady] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(() => mediaDuration(durationSec))
  const [fullscreen, setFullscreen] = useState(false)
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; x: number; y: number } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const attachVideo = useCallback((video: HTMLVideoElement | null) => {
    if (!video && !onVideoRef) videoRef.current?.pause()
    videoRef.current = video
    onVideoRef?.(video)
  }, [onVideoRef])

  useEffect(() => {
    if (!extendedControls) return
    const sync = (): void => setFullscreen(document.fullscreenElement === surfaceRef.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [extendedControls, surfaceRef])

  useLayoutEffect(() => {
    const video = videoRef.current
    if (!video || !showVideo || !onFrameReady) return
    let captured = false
    let compositorFrame: number | undefined
    let paintFrame: number | undefined
    const cancel = (): void => {
      if (compositorFrame !== undefined) video.cancelVideoFrameCallback(compositorFrame)
      if (paintFrame !== undefined) cancelAnimationFrame(paintFrame)
      compositorFrame = paintFrame = undefined
    }
    const capture = (): boolean => {
      if (captured || video !== videoRef.current) return true
      captured = onFrameReady(video)
      if (captured) cancel()
      return captured
    }
    const watchFrame = (): void => {
      if (captured || compositorFrame !== undefined || typeof video.requestVideoFrameCallback !== 'function') return
      let remaining = 3
      const onPresented = (): void => {
        compositorFrame = undefined
        if (!capture() && --remaining > 0) compositorFrame = video.requestVideoFrameCallback(onPresented)
      }
      compositorFrame = video.requestVideoFrameCallback(onPresented)
    }
    const afterPaint = (): void => {
      if (captured || paintFrame !== undefined) return
      watchFrame()
      paintFrame = requestAnimationFrame(() => {
        paintFrame = requestAnimationFrame(() => {
          paintFrame = undefined
          capture()
        })
      })
    }
    const events = ['loadeddata', 'seeked', 'playing']
    for (const event of events) video.addEventListener(event, afterPaint)
    watchFrame()
    if (video.readyState >= video.HAVE_CURRENT_DATA) afterPaint()
    return () => {
      cancel()
      for (const event of events) video.removeEventListener(event, afterPaint)
    }
  }, [onFrameReady, showVideo])

  const syncPosition = (video: HTMLVideoElement): void => {
    if (video !== videoRef.current) return
    setCurrentTime(video.currentTime)
    onPositionChange?.(video)
  }

  const togglePlay = (): void => {
    const video = videoRef.current
    if (!video) return
    if (onTogglePlayback) { onTogglePlayback(video); return }
    if (!video.paused && !video.ended) { video.pause(); return }
    void video.play().catch(error => {
      if (videoRef.current === video && !(error instanceof DOMException && error.name === 'AbortError')) {
        toast.warning('暂时无法播放此视频，请重试。')
      }
    })
  }

  const seekTo = (ratio: number): void => {
    const video = videoRef.current
    if (!video || !duration) return
    video.currentTime = Math.max(0, Math.min(duration, ratio * duration))
    syncPosition(video)
  }

  const toggleFullscreen = (): void => {
    const surface = surfaceRef.current
    if (!surface) return
    const resize = document.fullscreenElement === surface ? document.exitFullscreen() : surface.requestFullscreen()
    void resize.catch(() => toast.warning('无法切换视频全屏。'))
  }

  const options = (): ContextMenuItem[] => {
    const video = videoRef.current
    if (!video) return []
    const items = PLAYBACK_RATES.map(rate => ({
      id: `speed-${rate}`, label: `播放速度 ${rate}×`,
      hint: rate === video.playbackRate ? '当前' : undefined,
      onSelect: () => { video.playbackRate = rate }
    }))
    if (document.pictureInPictureEnabled && video.readyState > 0 && video.videoWidth > 0) {
      const inPicture = document.pictureInPictureElement === video
      return [...items, { id: 'picture-in-picture', label: inPicture ? '退出画中画' : '画中画', separatorBefore: true, onSelect: () => {
        const action = inPicture ? document.exitPictureInPicture() : video.requestPictureInPicture()
        void action.catch(() => toast.warning('无法切换画中画。'))
      } }]
    }
    return items
  }

  return <>
    <video
      ref={attachVideo}
      className={`video-player__media${showVideo ? '' : ' video-player__media--pending'}`}
      src={src}
      crossOrigin="anonymous"
      preload="metadata"
      playsInline
      muted={muted}
      aria-label={videoLabel ?? name}
      data-testid={videoTestId}
      data-frame-ready={frameReady || undefined}
      onLoadedData={hideControlsOnLeave ? () => setFrameReady(true) : undefined}
      onLoadedMetadata={event => {
        const video = event.currentTarget
        onMetadata?.(video)
        setDuration(mediaDuration(video.duration))
        syncPosition(video)
      }}
      onDurationChange={event => setDuration(mediaDuration(event.currentTarget.duration))}
      onPlay={() => setPlaying(true)}
      onPause={event => { setPlaying(false); syncPosition(event.currentTarget) }}
      onEnded={event => { setPlaying(false); syncPosition(event.currentTarget) }}
      onTimeUpdate={event => syncPosition(event.currentTarget)}
      onSeeked={event => syncPosition(event.currentTarget)}
      onVolumeChange={event => setMuted(event.currentTarget.muted)}
      onError={onError}
    />
    {showVideo && !playing && <button
      type="button"
      className="video-player__center-play"
      aria-label="播放"
      title="播放"
      onClick={togglePlay}
    >
      <Icon name="play" size={22} />
    </button>}
    {showVideo && <div className="video-player__hud">
      <div className="video-player__row">
        <button type="button" className="video-player__button" aria-label={playing ? `暂停视频：${name}` : `播放视频：${name}`} title={playing ? '暂停' : '播放'} onClick={togglePlay}>
          <Icon name={playing ? 'pause' : 'play'} size={13} />
        </button>
        <VideoInfo name={viewer ? undefined : name} details={details} detailsTitle={detailsTitle} />
        <span className="video-player__time">{formatMediaClock(currentTime)} / {formatMediaClock(duration)}</span>
        <button type="button" className="video-player__button" aria-label={muted ? `取消静音：${name}` : `静音：${name}`} title={muted ? '取消静音' : '静音'} onClick={() => {
          const video = videoRef.current
          if (video) { video.muted = !video.muted; setMuted(video.muted) }
        }}>
          <Icon name={muted ? 'volume-off' : 'volume-high'} size={13} />
        </button>
        {extendedControls && document.fullscreenEnabled && <button type="button" className="video-player__button" aria-label={fullscreen ? '退出全屏' : '全屏'} title={fullscreen ? '退出全屏' : '全屏'} onClick={toggleFullscreen}>
          <Icon name="maximize" size={13} />
        </button>}
        {extendedControls && <button type="button" className="video-player__button" aria-label="视频播放选项" aria-haspopup="menu" aria-expanded={Boolean(menu)} title="视频播放选项" onClick={event => {
          const anchor = event.currentTarget
          const { left, bottom } = anchor.getBoundingClientRect()
          setMenu(menu ? null : { anchor, x: left, y: bottom + 3 })
        }}>
          <Icon name="dots-horizontal" size={14} />
        </button>}
      </div>
      <MediaScrubber kind="video" name={name} visible duration={duration} currentTime={currentTime} onSeek={seekTo} />
    </div>}
    {showVideo && menu && <ContextMenu {...menu} inline={fullscreen} ariaLabel="视频播放选项" items={options()} onClose={closeMenu} />}
  </>
}
