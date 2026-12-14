import type { JSX } from 'react'
import './media-scrubber.css'

export function formatMediaClock(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return '--:--'
  const rounded = Math.floor(sec)
  const m = Math.floor(rounded / 60)
  const s = rounded % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function MediaScrubber({ kind, name, visible, currentTime, duration, onSeek }: {
  kind: 'video' | 'audio'; name: string; visible: boolean; currentTime: number; duration: number; onSeek: (ratio: number) => void
}): JSX.Element {
  const enabled = visible && duration > 0
  const time = Math.max(0, Math.min(currentTime, duration))
  const seekAt = (element: HTMLElement, clientX: number): void => {
    const rect = element.getBoundingClientRect()
    if (rect.width > 0) onSeek((clientX - rect.left) / rect.width)
  }
  return <div
    className={`media-scrubber${kind === 'audio' ? ' media-scrubber--audio' : ''}`}
    data-media-scrubber role="slider" tabIndex={enabled ? 0 : -1}
    aria-label={`调整${kind === 'video' ? '视频' : '音频'}进度：${name}`}
    aria-disabled={!enabled} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={time}
    aria-valuetext={`${formatMediaClock(time)} / ${formatMediaClock(duration)}`}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary || !enabled) return
      event.stopPropagation()
      event.currentTarget.focus({ preventScroll: true })
      event.currentTarget.setPointerCapture(event.pointerId)
      seekAt(event.currentTarget, event.clientX)
    }}
    onPointerMove={event => {
      if (enabled && event.currentTarget.hasPointerCapture(event.pointerId)) seekAt(event.currentTarget, event.clientX)
    }}
    onPointerUp={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
      if (enabled) seekAt(event.currentTarget, event.clientX)
      event.currentTarget.releasePointerCapture(event.pointerId)
    }}
    onKeyDown={event => {
      if (!enabled) return
      const target = event.key === 'Home' ? 0 : event.key === 'End' ? duration
        : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? time + 2
          : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? time - 2 : undefined
      if (target === undefined) return
      event.preventDefault(); event.stopPropagation()
      onSeek(target / duration)
    }}
  >
    <span className="media-scrubber__track">
      <span className="media-scrubber__fill" style={{ width: `${duration ? time / duration * 100 : 0}%` }} />
    </span>
  </div>
}
