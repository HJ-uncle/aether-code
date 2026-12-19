import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { FinalResultItem } from '@shared/final-result'
import { authorizeMediaStreamUrl } from '@renderer/core/engine/media'
import { getEngineSource } from '@renderer/core/engine/source'
import { Icon } from '@renderer/ui/icons'
import { loadVideoThumbnails, saveVideoThumbnail, videoThumbnailCacheKey } from './video-thumbnail-cache'

function readVideoThumbnail(video: HTMLVideoElement): string | undefined {
  if (video.seeking || video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return
  const scale = Math.min(144 / video.videoWidth, 112 / video.videoHeight, 1)
  const frame = document.createElement('canvas')
  frame.width = Math.max(1, Math.round(video.videoWidth * scale))
  frame.height = Math.max(1, Math.round(video.videoHeight * scale))
  const context = frame.getContext('2d')
  if (!context) return
  try {
    context.drawImage(video, 0, 0, frame.width, frame.height)
    const pixels = context.getImageData(0, 0, frame.width, frame.height).data
    for (let alpha = 3; alpha < pixels.length; alpha += 4) {
      if (pixels[alpha] !== 0) return frame.toDataURL('image/webp', 0.8)
    }
  } catch {
    return undefined
  }
  return undefined
}

// Keep selection and playback independent of the thumbnail queue.
let tail = Promise.resolve()

export function VideoThumbnail({ source, sessionId, item, active, remember }: {
  source: number; sessionId: string; item: FinalResultItem; active: boolean
  remember: (item: FinalResultItem, frame: string) => void
}): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  const { mediaAssetId, assetId, sha256 } = item
  useEffect(() => {
    if (!active || !ref.current || !mediaAssetId) return
    let pending: AbortController | undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) { pending?.abort(); pending = undefined; return }
      if (pending) return
      pending = new AbortController()
      const { signal } = pending
      tail = tail.then(async () => {
        if (signal.aborted || source !== getEngineSource()) return
        const url = await authorizeMediaStreamUrl(sessionId, mediaAssetId)
        if (signal.aborted || source !== getEngineSource()) return
        await new Promise<void>(resolve => {
          const video = document.createElement('video')
          const done = (): void => {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            video.onloadeddata = video.onerror = null
            video.removeAttribute('src')
            video.load()
            resolve()
          }
          const timer = setTimeout(done, 8000)
          signal.addEventListener('abort', done)
          video.onerror = done
          video.onloadeddata = () => {
            const frame = readVideoThumbnail(video)
            done()
            if (frame && source === getEngineSource()) remember(item, frame)
          }
          video.crossOrigin = 'anonymous'
          video.muted = true
          video.preload = 'auto'
          video.src = url
        })
      }).catch(() => { /* Selecting the video still retries through the full player. */ })
    })
    observer.observe(ref.current)
    return () => { observer.disconnect(); pending?.abort() }
  }, [active, source, sessionId, mediaAssetId, assetId, sha256, remember])
  return <span ref={ref}><Icon name="video" size={20} /></span>
}

export function useVideoFrames(source: number, sessionId: string, items: FinalResultItem[], selected?: FinalResultItem) {
  const [state, setState] = useState(() => ({ source, frames: new Map<string, string>() }))
  const frames = new Map<string, string>()
  if (source === state.source) for (const item of items) {
    const frame = state.frames.get(videoThumbnailCacheKey(item, sessionId))
    if (frame) frames.set(item.assetId, frame)
  }
  const signature = JSON.stringify(items.map(item => [item.mediaAssetId, item.sha256]))
  useEffect(() => {
    if (items.length < 2 || !items.some(item => item.mimeType.startsWith('video/'))) return
    const restored = loadVideoThumbnails(items, sessionId)
    setState(current => ({ source, frames: current.source === source ? new Map([...restored, ...current.frames]) : restored }))
  }, [source, sessionId, signature])
  const remember = useCallback((item: FinalResultItem, frame: string) => {
    if (source !== getEngineSource()) return
    const key = videoThumbnailCacheKey(item, sessionId)
    saveVideoThumbnail(key, frame)
    setState(current => ({ source, frames: new Map(current.source === source ? current.frames : []).set(key, frame) }))
  }, [source, sessionId])
  const capture = useCallback((video: HTMLVideoElement): boolean => {
    if (!selected || !video.isConnected || source !== getEngineSource()) return true
    const frame = readVideoThumbnail(video)
    if (!frame) return false
    remember(selected, frame)
    return true
  }, [selected, source, remember])
  return { frames, capture, remember }
}
