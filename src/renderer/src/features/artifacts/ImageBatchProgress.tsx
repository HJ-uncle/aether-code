import { useEffect, useState, type JSX } from 'react'
import type { ImageBatch, ImageBatchFrame, ImageFrameState } from '@shared/root-run'
import { Icon } from '@renderer/ui/icons'
import { formatElapsedDuration } from '../conversation/shared/usage'

export interface ImageBatchProgressProps {
  batch: ImageBatch
  /** Aspect ratio (width / height) borrowed from the latest reference/output image when available. */
  referenceAspect?: number
  /** Run start timestamp (ms) used to display a live elapsed badge while a frame is running. */
  startedAt?: number
}

const DEFAULT_PLACEHOLDER_ASPECT = 16 / 9

function clampAspect(value?: number): number | undefined {
  if (!value || !Number.isFinite(value) || value <= 0) return undefined
  return Math.min(2.5, Math.max(0.5, value))
}

export function formatRatioLabel(aspect: number): string {
  const candidates: Array<[number, string]> = [
    [16 / 9, '16:9'],
    [9 / 16, '9:16'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [3 / 2, '3:2'],
    [2 / 3, '2:3'],
    [1, '1:1']
  ]
  for (const [ratio, label] of candidates) {
    if (Math.abs(aspect - ratio) <= 0.08) return label
  }
  return aspect >= 1 ? `${aspect.toFixed(1)}:1` : `1:${(1 / aspect).toFixed(1)}`
}

export function imageFrameStateLabel(state: ImageFrameState): string {
  switch (state) {
    case 'succeeded':
      return '已完成'
    case 'running':
      return '生成中'
    case 'queued':
      return '等待'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    case 'skipped':
      return '未执行'
  }
}

function formatStoppedSummary(stopped: readonly ImageBatchFrame[]): string {
  return stopped
    .map(
      (f) =>
        '第 ' +
        f.index +
        ' 帧' +
        (f.state === 'skipped' ? '未执行' : f.state === 'cancelled' ? '已取消' : '生成失败')
    )
    .join('，')
}

export function summarizeImageBatch(batch: ImageBatch): {
  done: number
  total: number
  running?: ImageBatchFrame
  waiting: number
  stopped: ImageBatchFrame[]
  isActive: boolean
  isErrorState: boolean
  statusText: string
} {
  const { frames } = batch
  const done = frames.filter((f) => f.state === 'succeeded').length
  const running = frames.find((f) => f.state === 'running')
  const waiting = frames.filter((f) => f.state === 'queued').length
  const stopped = frames.filter((f) => ['failed', 'cancelled', 'skipped'].includes(f.state))
  const isActive = Boolean(running || waiting > 0)
  const isErrorState = !isActive && stopped.length > 0
  const primaryLabel = running
    ? frames.length === 1
      ? '正在生成图片'
      : '正在生成第 ' + running.index + ' 帧'
    : waiting
      ? '等待生成图片'
      : '本次出图已结束'
  const countSuffix = frames.length > 1 ? ' · 已完成 ' + done + ' / ' + frames.length : ''
  const stoppedText = stopped.length > 0 ? formatStoppedSummary(stopped) : ''
  return {
    done,
    total: frames.length,
    running,
    waiting,
    stopped,
    isActive,
    isErrorState,
    statusText: `${primaryLabel}${countSuffix}${stoppedText}`
  }
}

export function useImageBatchElapsed(active: boolean, startedAt?: number): string | undefined {
  const validStart =
    typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0
      ? startedAt
      : undefined
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active || !validStart) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, validStart])
  if (!active || !validStart) return undefined
  return formatElapsedDuration(Math.max(0, now - validStart)) ?? undefined
}

/** Quiet single-ring spinner tuned for dark/light placeholder canvases. */
export function QuietRingSpinner({ size = 14 }: { size?: number }): JSX.Element {
  return (
    <span
      className="work-image-batch__ring"
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  )
}

/**
 * Single placeholder stage shared by standalone `0/N` image generation and
 * pending frame selection inside `GeneratedImageGallery` (`1/N` unified rail).
 */
export function ImageBatchFrameStage({
  frame,
  batch,
  referenceAspect,
  startedAt,
  fillStage = false,
  statusInStage = false
}: {
  frame: ImageBatchFrame
  batch: ImageBatch
  referenceAspect?: number
  startedAt?: number
  /** When embedded inside `DeliveryGallery` batch stage, fill the parent stage box height. */
  fillStage?: boolean
  /** Render the accessible `role="status" aria-label="图片生成进度"` node inside this stage. */
  statusInStage?: boolean
}): JSX.Element {
  const summary = summarizeImageBatch(batch)
  const isRunning = frame.state === 'running'
  const isError = ['failed', 'cancelled', 'skipped'].includes(frame.state)
  const elapsed = useImageBatchElapsed(isRunning, startedAt)
  const validRef = clampAspect(referenceAspect)
  const displayAspect = validRef ?? DEFAULT_PLACEHOLDER_ASPECT
  const badgeText = [
    validRef ? `沿用 ${formatRatioLabel(validRef)} 比例` : '默认 16:9 占位',
    summary.total > 1 ? `第 ${frame.index} / ${summary.total} 帧` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const titleText =
    frame.state === 'running'
      ? summary.statusText
      : frame.state === 'queued'
        ? `第 ${frame.index} 帧等待排队`
        : frame.state === 'failed'
          ? `第 ${frame.index} 帧生成失败`
          : frame.state === 'cancelled'
            ? `第 ${frame.index} 帧已取消`
            : `第 ${frame.index} 帧未执行`

  const progressPct =
    summary.total > 1
      ? Math.max(
          (summary.done / summary.total) * 100,
          summary.running ? Math.min(92, ((summary.done + 0.4) / summary.total) * 100) : 0
        )
      : isRunning
        ? 45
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
          <Icon name={isError ? 'warning' : 'image'} size={18} />
        </div>
        <div className="work-image-batch__title">
          {isRunning ? <QuietRingSpinner size={13} /> : null}
          {statusInStage ? (
            <span
              className="work-image-batch__status"
              role="status"
              aria-live="polite"
              aria-label="图片生成进度"
            >
              {summary.statusText}
            </span>
          ) : (
            <span className="work-image-batch__status">{titleText}</span>
          )}
        </div>
        {frame.state === 'failed' && frame.error ? (
          <p className="work-image-batch__prompt work-image-batch__prompt--error">{frame.error}</p>
        ) : (
          <p className="work-image-batch__prompt" title={frame.prompt}>
            {frame.prompt}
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
 * Quiet placeholder block shown before any generated image exists (`0/N`) or
 * as a fallback when mixed media galleries own the stage.
 *
 * Uses the exact same grid + right-side thumbnail rail geometry as
 * `DeliveryGallery` so `0/N → 1/N → N/N` transitions without layout shifts.
 */
export function ImageBatchProgress({
  batch,
  referenceAspect,
  startedAt
}: ImageBatchProgressProps): JSX.Element | null {
  const { frames } = batch
  const summary = summarizeImageBatch(batch)
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)

  if (summary.done === frames.length) return null

  const activeFrame =
    (selectedIndex !== null ? frames.find((f) => f.index === selectedIndex) : undefined) ??
    summary.running ??
    summary.stopped[0] ??
    frames.find((f) => f.state === 'queued') ??
    frames[0]

  return (
    <div
      className={`work-image-batch${summary.isErrorState ? ' is-error' : ''}`}
      data-image-batch-layout="hero"
    >
      <div className={`work-image-batch__layout${frames.length === 1 ? ' is-single' : ''}`}>
        <ImageBatchFrameStage
          frame={activeFrame}
          batch={batch}
          referenceAspect={referenceAspect}
          startedAt={startedAt}
          statusInStage
        />
        {frames.length > 1 ? (
          <div className="work-image-batch__rail" role="group" aria-label="出图帧槽位">
            {frames.map((frame) => {
              const selected = activeFrame.index === frame.index
              return (
                <button
                  key={frame.index}
                  type="button"
                  className={`work-image-batch__slot work-image-batch__slot--${frame.state}`}
                  aria-pressed={selected}
                  aria-label={`查看第 ${frame.index} 帧（${imageFrameStateLabel(frame.state)}）`}
                  title={`第 ${frame.index} 帧 · ${imageFrameStateLabel(frame.state)}`}
                  onClick={() => setSelectedIndex(frame.index)}
                >
                  {frame.state === 'running' ? (
                    <QuietRingSpinner size={14} />
                  ) : frame.state === 'succeeded' ? (
                    <Icon name="check" size={14} />
                  ) : (
                    <span>{imageFrameStateLabel(frame.state)}</span>
                  )}
                  <small aria-hidden="true">{frame.index}</small>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
      <div className="work-image-batch__caption" aria-hidden="true">
        <span>
          {summary.isErrorState
            ? '本次出图未全部完成'
            : activeFrame.state === 'queued' && activeFrame.index !== summary.running?.index
              ? `预览第 ${activeFrame.index} 帧描述 · 等待排队执行`
              : '完成后自动替换为原图'}
        </span>
        {frames.length > 1 ? (
          <span className="work-image-batch__caption-hint">点击右侧槽位可查看各帧描述</span>
        ) : null}
      </div>
    </div>
  )
}
