import { useCallback, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { toast } from '@renderer/core/toast'
import { Icon } from './icons'
import { formatMediaClock, MediaScrubber } from './MediaScrubber'
import { Popover } from './Popover'
import { Select } from './Select'
import { Spinner } from './ui-primitives'
import './audio-player.css'

interface AudioPlayerProps {
  name: string
  details: string
  detailsTitle?: string
  src?: string | null
  durationSec?: number
  compact?: boolean
  visible?: boolean
  loading?: boolean
  actions?: ReactNode
  fallback?: ReactNode
  audioLabel?: string
  audioTestId?: string
  onClose?: () => void
  onAudioRef?: (audio: HTMLAudioElement | null) => void
  onMetadata?: (audio: HTMLAudioElement) => void
  onPositionChange?: (audio: HTMLAudioElement) => void
  onTogglePlayback?: (audio: HTMLAudioElement | null) => void
  onError?: () => void
}

const AUDIO_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

export function AudioPlayer({
  name, details, detailsTitle, src, durationSec, compact, visible = true, loading, actions, fallback,
  audioLabel, audioTestId, onClose, onAudioRef, onMetadata, onPositionChange, onTogglePlayback, onError
}: AudioPlayerProps): JSX.Element {
  const audioRef = useRef<HTMLAudioElement>(null)
  const audibleVolume = useRef(1)
  const [previousSrc, setPreviousSrc] = useState(src)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(1)
  const [muted, setMuted] = useState(false)
  const [rate, setRate] = useState(1)
  if (src !== previousSrc) {
    setPreviousSrc(src)
    setPlaying(false)
    setCurrentTime(0)
    setDuration(0)
  }

  const attachAudio = useCallback((audio: HTMLAudioElement | null): void => {
    if (!audio && !onAudioRef) audioRef.current?.pause()
    audioRef.current = audio
    onAudioRef?.(audio)
  }, [onAudioRef])

  useLayoutEffect(() => {
    const audio = audioRef.current
    if (audio) audio.volume = volume
  }, [src, volume])

  useLayoutEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    audio.defaultPlaybackRate = rate
    audio.playbackRate = rate
  }, [src, rate])

  const updateDuration = (audio: HTMLAudioElement): void => {
    if (audio === audioRef.current) setDuration(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0)
  }
  const syncPosition = (audio: HTMLAudioElement): void => {
    if (audio !== audioRef.current) return
    setCurrentTime(audio.currentTime)
    onPositionChange?.(audio)
  }
  const togglePlayback = (): void => {
    const audio = audioRef.current
    if (onTogglePlayback) { onTogglePlayback(audio); return }
    if (!audio) return
    if (!audio.paused && !audio.ended) { audio.pause(); return }
    void audio.play().catch(error => {
      if (audioRef.current === audio && !(error instanceof DOMException && error.name === 'AbortError')) {
        toast.warning('暂时无法播放此音频，请重试。')
      }
    })
  }
  const seek = (ratio: number): void => {
    const audio = audioRef.current
    if (!audio || !duration) return
    audio.currentTime = Math.max(0, Math.min(duration, ratio * duration))
    syncPosition(audio)
  }
  const silent = muted || volume === 0
  const toggleMute = (): void => {
    if (volume === 0) setVolume(audibleVolume.current)
    setMuted(!silent)
  }
  const tabIndex = visible ? 0 : -1

  return <div className={`audio-player${compact ? ' audio-player--compact' : ''}`}>
    {src && <audio key={src} ref={attachAudio} src={src} crossOrigin="anonymous" preload="metadata" muted={muted}
      aria-label={audioLabel ?? name} data-testid={audioTestId}
      onLoadedMetadata={event => {
        const audio = event.currentTarget
        if (audio !== audioRef.current) return
        onMetadata?.(audio)
        updateDuration(audio)
        syncPosition(audio)
      }}
      onDurationChange={event => updateDuration(event.currentTarget)}
      onPlay={event => { if (event.currentTarget === audioRef.current) setPlaying(true) }}
      onPause={event => {
        if (event.currentTarget === audioRef.current) setPlaying(false)
        syncPosition(event.currentTarget)
      }}
      onEnded={event => {
        if (event.currentTarget === audioRef.current) setPlaying(false)
        syncPosition(event.currentTarget)
      }}
      onTimeUpdate={event => syncPosition(event.currentTarget)}
      onSeeked={event => syncPosition(event.currentTarget)}
      onError={event => { if (event.currentTarget === audioRef.current) onError?.() }} />}
    <button type="button" className="audio-player__button audio-player__play" tabIndex={tabIndex}
      disabled={!src && !(loading && onTogglePlayback)}
      aria-label={playing ? `暂停音频：${name}` : `播放音频：${name}`} title={playing ? '暂停' : '播放'} onClick={togglePlayback}>
      {loading && !src ? <Spinner size={15} /> : <Icon name={playing ? 'pause' : 'play'} size={16} />}
    </button>
    <div className="audio-player__body">
      <div className="audio-player__header">
        <div className="audio-player__label">
          <span className="audio-player__name" title={name}>{name}</span>
          <span className="audio-player__details" title={detailsTitle ?? details}>{details}</span>
        </div>
        {(actions || onClose) && <div className="audio-player__actions">
          {actions}
          {onClose && <button type="button" className="audio-player__button" aria-label="关闭" title="关闭" onClick={onClose}>
            <Icon name="close" size={14} />
          </button>}
        </div>}
      </div>
      {fallback ?? <div className="audio-player__track">
        <MediaScrubber kind="audio" name={name} visible={visible && Boolean(src)} currentTime={currentTime} duration={duration} onSeek={seek} />
        <span className="audio-player__clock">{formatMediaClock(currentTime)} / {formatMediaClock(duration || durationSec)}</span>
        {src && <>
          <button type="button" className="audio-player__button" tabIndex={tabIndex} aria-label={silent ? `取消静音：${name}` : `静音：${name}`}
            title={silent ? '取消静音' : '静音'} onClick={toggleMute}>
            <Icon name={silent ? 'volume-off' : 'volume-high'} size={14} />
          </button>
          <Popover placement="up" align="end" width={216} label="音频播放选项" panelClassName="audio-player__options" disabled={!visible}
            trigger={({ open }) => <button type="button" className="audio-player__button" tabIndex={tabIndex}
              aria-label="音频播放选项" title="音频播放选项" aria-haspopup="dialog" aria-expanded={open}>
              <Icon name="dots-horizontal" size={14} />
            </button>}>
            <label className="audio-player__volume"><span>音量</span>
              <input type="range" min={0} max={100} value={muted ? 0 : Math.round(volume * 100)} onChange={event => {
                const next = event.currentTarget.valueAsNumber / 100
                if (next > 0) audibleVolume.current = next
                setVolume(next)
                setMuted(false)
              }} />
            </label>
            <div className="audio-player__rate"><span>播放速度</span>
              <Select
                className="audio-player__rate-select"
                ariaLabel="播放速度"
                placement="up"
                align="end"
                width={112}
                value={String(rate)}
                options={AUDIO_RATES.map(value => ({ value: String(value), label: `${value}×` }))}
                onChange={value => setRate(Number(value))}
              />
            </div>
          </Popover>
        </>}
      </div>}
    </div>
  </div>
}
