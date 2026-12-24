import { useState, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { formatRatioLabel, QuietRingSpinner, useImageBatchElapsed } from './ImageBatchProgress'
import {
  formatAudioMetaTag,
  mediaToolStateLabel,
  type MediaToolProgressItem
} from './media-tool-progress'

const DEFAULT_VIDEO_ASPECT = 16 / 9
const AUDIO_WAVE_HEIGHTS = [7, 13, 10, 16, 8, 15, 11, 17, 9, 14, 12, 16, 7, 13, 9, 12]

function clampAspect(value?: number): number | undefined {
  if (!value || !Number.isFinite(value) || value <= 0) return undefined
  return Math.min(2.5, Math.max(0.5, value))
}

function summarizeVideos(items: readonly MediaToolProgressItem[]): {
  done: number
  total: number
  running?: MediaToolProgressItem
  stopped: MediaToolProgressItem[]
  isActive: boolean
  isErrorState: boolean
  statusText: string
} {
  const done = items.filter(item => item.state === 'succeeded').length
  const running = items.find(item => item.state === 'running')
  const stopped = items.filter(item =>
    item.state === 'failed' || item.state === 'cancelled' || item.state === 'interrupted'
  )
  const isActive = Boolean(running)
  const isErrorState = !isActive && stopped.length > 0
  const primary = running
    ? items.length === 1
      ? '正在生成视频'
      : `正在生成第 ${running.index} 段视频`
    : '本次视频生成未完成'
  const countSuffix = items.length > 1 ? ` · 已完成 ${done} / ${items.length}` : ''
  const stoppedText = stopped.length > 0
    ? stopped.map(item => `第 ${item.index} 段${mediaToolStateLabel(item.state)}`).join('，')
    : ''
  return {
    done,
    total: items.length,
    running,
    stopped,
    isActive,
    isErrorState,
    statusText: `${primary}${countSuffix}${isActive ? '' : stoppedText ? ` · ${stoppedText}` : ''}`
  }
}

/**
 * Single placeholder stage shared by standalone `0/N` video generation and
 * pending video selection inside `StreamMediaGallery` (`1/N` unified rail).
 * Reuses the quiet breathing glow and thin neutral spinner from `ImageBatchProgress`.
 */
export function VideoBatchFrameStage({
  item,
  items,
  referenceAspect,
  fillStage = false,
  statusInStage = false
}: {
  item: MediaToolProgressItem
  items: readonly MediaToolProgressItem[]
  referenceAspect?: number
  fillStage?: boolean
  statusInStage?: boolean
}): JSX.Element {
  const summary = summarizeVideos(items)
  const isRunning = item.state === 'running'
  const isError = item.state === 'failed' || item.state === 'cancelled' || item.state === 'interrupted'
  const elapsed = useImageBatchElapsed(isRunning, item.startedAt)
  const resolvedAspect = clampAspect(item.aspectRatio) ?? clampAspect(referenceAspect)
  const displayAspect = resolvedAspect ?? DEFAULT_VIDEO_ASPECT
  const aspectLabel = item.aspectLabel ?? (resolvedAspect ? `沿用 ${formatRatioLabel(resolvedAspect)}` : '默认 16:9')
  const badgeText = [
    aspectLabel,
    item.duration,
    item.resolution,
    summary.total > 1 ? `第 ${item.index} / ${summary.total} 段` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const titleText =
    item.state === 'running'
      ? summary.statusText
      : item.state === 'failed'
        ? `第 ${item.index} 段视频生成失败`
        : item.state === 'cancelled'
          ? `第 ${item.index} 段视频已取消`
          : item.state === 'interrupted'
            ? `第 ${item.index} 段视频已中断`
            : `第 ${item.index} 段视频待确认`

  const progressPct =
    summary.total > 1
      ? Math.max(
          (summary.done / summary.total) * 100,
          summary.running ? Math.min(92, ((summary.done + 0.45) / summary.total) * 100) : 0
        )
      : isRunning
        ? 48
        : 0

  return (
    <div
      className={`work-image-batch__main${fillStage ? ' is-fill' : ''}${isRunning ? ' is-breathing' : ''}${isError ? ' is-error' : ''}`}
      style={fillStage ? undefined : { aspectRatio: String(displayAspect) }}
    >
      <span className="work-image-batch__badge" aria-hidden="true">
        {badgeText}
      </span>
      {elapsed ? (
        <span className="work-image-batch__time" aria-hidden="true">
          {elapsed}
        </span>
      ) : null}
      <div className="work-image-batch__overlay">
        <div className={`work-image-batch__icon${isError ? ' is-error' : ''}`} aria-hidden="true">
          <Icon name={isError ? 'warning' : 'video'} size={18} />
        </div>
        <div className="work-image-batch__title">
          {isRunning ? <QuietRingSpinner size={13} /> : null}
          {statusInStage ? (
            <span
              className="work-image-batch__status"
              role="status"
              aria-live="polite"
              aria-label="视频生成进度"
            >
              {summary.statusText}
            </span>
          ) : (
            <span className="work-image-batch__status">{titleText}</span>
          )}
        </div>
        {isError && item.error ? (
          <p className="work-image-batch__prompt work-image-batch__prompt--error">{item.error}</p>
        ) : (
          <p className="work-image-batch__prompt" title={item.prompt}>
            {item.prompt}
          </p>
        )}
      </div>
      {summary.isActive ? (
        <div className="work-image-batch__bar" aria-hidden="true">
          <i style={{ width: `${progressPct}%` }} />
        </div>
      ) : null}
    </div>
  )
}

/**
 * Quiet placeholder block shown before any generated video exists (`0/N`) or
 * as a fallback when mixed media galleries own the stage.
 * Shares exact geometry with `ImageBatchProgress` and `DeliveryGallery`.
 */
export function VideoBatchProgress({
  items,
  referenceAspect
}: {
  items: readonly MediaToolProgressItem[]
  referenceAspect?: number
}): JSX.Element | null {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  if (!items.length) return null
  const summary = summarizeVideos(items)
  if (summary.done === items.length) return null

  const activeItem =
    (selectedId ? items.find(item => item.id === selectedId) : undefined) ??
    summary.running ??
    summary.stopped[0] ??
    items[0]

  return (
    <div
      className={`work-image-batch work-video-batch${summary.isErrorState ? ' is-error' : ''}`}
      data-media-batch-kind="video"
      data-video-batch-layout="hero"
    >
      <div className={`work-image-batch__layout${items.length === 1 ? ' is-single' : ''}`}>
        <VideoBatchFrameStage
          item={activeItem}
          items={items}
          referenceAspect={referenceAspect}
          statusInStage
        />
        {items.length > 1 ? (
          <div className="work-image-batch__rail" role="group" aria-label="视频生成槽位">
            {items.map(item => {
              const selected = activeItem.id === item.id
              const slotState = item.state === 'succeeded' ? 'succeeded' : item.state === 'running' ? 'running' : item.state === 'failed' || item.state === 'cancelled' || item.state === 'interrupted' ? 'failed' : 'queued'
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`work-image-batch__slot work-image-batch__slot--${slotState}`}
                  aria-pressed={selected}
                  aria-label={`查看第 ${item.index} 段视频（${mediaToolStateLabel(item.state)}）`}
                  title={`第 ${item.index} 段 · ${mediaToolStateLabel(item.state)}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  {item.state === 'running' ? (
                    <QuietRingSpinner size={14} />
                  ) : item.state === 'succeeded' ? (
                    <Icon name="check" size={14} />
                  ) : (
                    <span>{mediaToolStateLabel(item.state)}</span>
                  )}
                  <small aria-hidden="true">{item.index}</small>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
      <div className="work-image-batch__caption" aria-hidden="true">
        <span>
          {summary.isErrorState ? '本次视频生成未全部完成' : '完成后自动替换为视频播放器'}
        </span>
        {items.length > 1 ? (
          <span className="work-image-batch__caption-hint">点击右侧槽位可查看各段描述</span>
        ) : null}
      </div>
    </div>
  )
}

function AudioGenerationCard({
  item,
  total
}: {
  item: MediaToolProgressItem
  total: number
}): JSX.Element {
  const isRunning = item.state === 'running'
  const isError = item.state === 'failed' || item.state === 'cancelled' || item.state === 'interrupted'
  const elapsed = useImageBatchElapsed(isRunning, item.startedAt)
  const isMusic = item.subtype === 'music'
  const baseLabel = isMusic ? '音乐' : '配音'
  const title = isRunning
    ? total > 1
      ? `正在生成${baseLabel} · 第 ${item.index} / ${total} 段`
      : `正在生成${isMusic ? '音乐' : '配音'}`
    : `${baseLabel}${mediaToolStateLabel(item.state)}${total > 1 ? ` · 第 ${item.index} / ${total} 段` : ''}`
  const tag = formatAudioMetaTag(item)

  return (
    <div
      className={`work-media-audio${isRunning ? ' is-breathing' : ''}${isError ? ' is-error' : ''}`}
      role="status"
      aria-live="polite"
      aria-label={isMusic ? '音乐生成进度' : '配音生成进度'}
      data-media-batch-kind="audio"
      data-media-subtype={item.subtype}
    >
      <div className={`work-media-audio__lead${isError ? ' is-error' : ''}`} aria-hidden="true">
        {isRunning ? (
          <QuietRingSpinner size={15} />
        ) : isError ? (
          <Icon name="warning" size={16} />
        ) : (
          <Icon name={isMusic ? 'music' : 'mic'} size={16} />
        )}
      </div>
      <div className="work-media-audio__body">
        <div className="work-media-audio__head">
          <span className="work-media-audio__title">{title}</span>
          {tag ? <span className="work-media-audio__tag">{tag}</span> : null}
          {elapsed ? <span className="work-media-audio__time">{elapsed}</span> : null}
        </div>
        <div className="work-media-audio__mid">
          <span className={`work-media-audio__wave${isRunning ? '' : ' is-muted'}`} aria-hidden="true">
            {AUDIO_WAVE_HEIGHTS.map((height, idx) => (
              <b key={idx} style={{ height: `${height}px` }} />
            ))}
          </span>
          <span
            className={`work-media-audio__desc${isError ? ' is-error' : ''}`}
            title={isError && item.error ? item.error : item.prompt}
          >
            {isError && item.error ? item.error : item.prompt}
          </span>
        </div>
      </div>
      {isRunning ? (
        <div className="work-image-batch__bar" aria-hidden="true">
          <i style={{ width: isMusic ? '52%' : '45%' }} />
        </div>
      ) : null}
    </div>
  )
}

/**
 * Horizontal ~82px audio generation cards matching `AudioPlayer` height to avoid layout jumps.
 */
export function AudioGenerationProgress({
  items,
  totalCount
}: {
  items: readonly MediaToolProgressItem[]
  totalCount: number
}): JSX.Element | null {
  if (!items.length) return null
  return (
    <div className="work-media-audio-stack" data-media-audio-stack>
      {items.map(item => (
        <AudioGenerationCard key={item.id} item={item} total={Math.max(totalCount, items.length)} />
      ))}
    </div>
  )
}
