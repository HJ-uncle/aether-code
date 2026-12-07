import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent } from 'react'
import { isGeneratedImageOutput, type FinalResult } from '@shared/final-result'
import { isImageReferenceMime } from '@shared/model-kind'
import { formatSize } from '@renderer/core/editor/preview'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { authorizeMediaStreamUrl, getMediaJob, type MediaJobRecord } from '@renderer/core/engine/media'
import { formatElapsedDuration, formatTimestamp } from '../conversation/shared/usage'
import { imageToolTiming, imageTurnDetails, imageUsedModel, mediaReceiptDetails, type CanvasModelCatalogEntry } from './legacy-image-prompts'
import { useModels } from '@renderer/core/engine/model-store'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { dismissOutsideOverlays, wasDismissedByOverlay } from '@renderer/ui/overlay'
import { CanvasImageViewer } from './CanvasImageViewer'
import { CanvasPromptInspector, type ImageDetailRow } from './CanvasPromptInspector'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useFinalAssetUrl, useFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { Dialog } from '@renderer/ui/Dialog'
import { FinalResult as FinalResultPreview } from '../artifacts/FinalResult'
import { canvasImageLinks, centerCamera, fitCamera, isRemovableImageFrame, isRemovableNode, MAX_CANVAS_NODES, MAX_NOTE_LENGTH, MAX_ZOOM, MIN_ZOOM, zoomCamera, type CanvasBoard, type CanvasCamera, type CanvasImage, type CanvasImageFrame, type CanvasMedia, type CanvasNode, type CanvasNote, type CanvasPoint } from './canvas-board'
import { canvasEdgePath } from './canvas-edge'
import { CanvasMediaWorkflow } from './CanvasMediaWorkflow'
import './session-canvas.css'

type Size = { width: number; height: number }
type MediaMeta = { width?: number; height?: number; durationSec?: number }
type CanvasPlayback = {
  request: () => number
  play: (element: HTMLMediaElement, ticket: number, failure: string) => void
}
type MarqueeRect = { left: number; top: number; width: number; height: number }
const imageKey = (node: CanvasImage): string => {
  const { assetId, sha256 } = node.result.items[0]
  return JSON.stringify([node.result.runId, assetId, sha256])
}
const mediaItemKey = (node: CanvasMedia): string => {
  const { assetId, mediaAssetId, sha256 } = node.result.items[0]
  return JSON.stringify([node.result.runId, assetId, mediaAssetId ?? '', sha256])
}
type Preview = { board: CanvasBoard } & (
  | { kind: 'camera'; camera: CanvasCamera }
  | { kind: 'nodes'; ids: ReadonlySet<string>; origins: ReadonlyMap<string, CanvasPoint>; delta: CanvasPoint }
  | { kind: 'marquee'; rect: MarqueeRect }
)
type CanvasMenu =
  | { board: CanvasBoard; kind: 'single'; node: CanvasImage | CanvasImageFrame | CanvasMedia; x: number; y: number; anchor?: HTMLElement | null; seq: number }
  | { board: CanvasBoard; kind: 'multi'; x: number; y: number; seq: number }
interface Gesture {
  id: number
  capture: HTMLElement
  kind: 'pan' | 'nodes' | 'marquee'
  start: CanvasPoint
  viewportRect: { left: number; top: number }
  camera: CanvasCamera
  nodeIds: readonly string[]
  origins: ReadonlyMap<string, CanvasPoint>
  narrowOnClick?: string
  additive?: boolean
  baseSelection?: readonly string[]
  moved: boolean
  primary: boolean
}
const interactive = 'button, textarea, input, select, a[href], [contenteditable="true"], [data-canvas-interactive]'

const generatedImageName = /^图片-\d{4}-\d{2}-\d{2}-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(?:png|jpg|webp)$/i

const OPERATION_LABELS: Record<string, string> = {
  'image-to-video': '图生视频',
  'text-to-video': '文生视频',
  'first-last-frame-to-video': '首尾帧生视频',
  'text-to-speech': '文本配音',
  'audio-transcription': '音频转写',
  'text-to-music': '音乐生成',
  'video.image_to_video': '图生视频',
  'video.text_to_video': '文生视频',
  'video.first_last_frame_to_video': '首尾帧生视频',
  'audio.tts': '文本配音',
  'audio.transcription': '音频转写',
  'audio.music': '音乐生成',
}

const INPUT_PORT_LABELS: Record<string, string> = {
  first_frame: '首帧',
  last_frame: '尾帧',
  audio_source: '音频输入',
}

const PARAM_LABELS: Record<string, string> = {
  duration: '时长',
  durationSec: '时长(秒)',
  aspect_ratio: '画幅',
  aspectRatio: '画幅',
  resolution: '清晰度',
  voice_id: '音色',
  voiceId: '音色',
  output_format: '输出格式',
  language_code: '语言',
  speed: '语速',
  generate_audio: '生成原声',
  seed: '种子',
}

function formatMediaClock(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return '--:--'
  const rounded = Math.floor(sec)
  const m = Math.floor(rounded / 60)
  const s = rounded % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function formatMediaDurationLabel(ms?: number): string | undefined {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return undefined
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)} 秒`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m} 分 ${String(s).padStart(2, '0')} 秒`
}

function useCanvasMediaSource(node: CanvasMedia, visible: boolean, mediaReady: boolean): {
  src?: string
  loading: boolean
  error?: string
  current: boolean
  retry: () => void
} {
  const item = node.result.items[0]
  const streamAssetId = item.mediaAssetId
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [streamAttempt, setStreamAttempt] = useState(0)
  const [streamState, setStreamState] = useState<{ key: string; url?: string; error?: string }>()
  const key = JSON.stringify([source, node.result.sessionId, mediaItemKey(node)])
  const [activatedKey, setActivatedKey] = useState<string>()
  if (!mediaReady && (activatedKey || streamState)) {
    setActivatedKey(undefined)
    setStreamState(undefined)
  } else if (visible && mediaReady && activatedKey !== key) {
    setActivatedKey(key)
  }
  const activeEnabled = mediaReady && (visible || activatedKey === key)
  const streamKey = `${key}:${streamAttempt}`

  useEffect(() => {
    if (!activeEnabled || !streamAssetId) return
    let active = true
    void authorizeMediaStreamUrl(node.result.sessionId, streamAssetId)
      .then(url => {
        if (active && source === getEngineSource()) setStreamState({ key: streamKey, url })
      })
      .catch(err => {
        if (active && source === getEngineSource()) {
          setStreamState({ key: streamKey, error: err instanceof Error ? err.message : '无法加载媒体流' })
        }
      })
    return () => { active = false }
  }, [activeEnabled, streamAssetId, node.result.sessionId, source, streamKey])

  const legacy = useFinalResultAsset(node.result, item, activeEnabled && !streamAssetId)
  const legacyUrl = useFinalAssetUrl(streamAssetId ? undefined : legacy.asset)

  if (streamAssetId) {
    const matched = streamState?.key === streamKey ? streamState : undefined
    return {
      src: activeEnabled ? matched?.url : undefined,
      loading: activeEnabled && !matched,
      error: matched?.error,
      current: true,
      retry: () => setStreamAttempt(v => v + 1)
    }
  }
  return {
    src: activeEnabled ? legacyUrl : undefined,
    loading: legacy.loading,
    error: legacy.error,
    current: legacy.current,
    retry: legacy.retry
  }
}

function imageCaption(node: CanvasImage): string {
  const { name } = node.result.items[0]
  // A user may upload a file with any name, including a copy of an older generation.
  if (!generatedImageName.test(name) || (node.input ? !node.upstream : node.result.presentation !== 'generated-image')) return name
  if (node.input) return '参考原图'
  const frame = node.result.items[0].imageFrame
  if (frame && frame.index > 1) return `第 ${frame.index} 帧`
  const count = node.result.imageInputs?.length ?? 0
  return count > 1 ? '合成结果' : count === 1 ? '编辑结果' : '生成原图'
}

function imageSourceDescription(node: CanvasImage): string | undefined {
  if (node.input) return node.upstream ? '来自当前会话的参考原图。' : '作为参考使用的上传图片。'
  const inputs = node.result.imageInputs
  if (!inputs?.length) return undefined
  const names = inputs.map(item => item.sourceImage && generatedImageName.test(item.name) ? '会话原图' : item.name)
  return `由 ${inputs.length} 张参考图${inputs.length > 1 ? '合成' : '编辑'}：${names.join('、')}。`
}

function NodeImage({ node, onDecode }: { node: CanvasImage; onDecode?: (node: CanvasImage, image: HTMLImageElement) => void }): JSX.Element {
  const item = node.result.items[0]
  const { asset, current, error, retry } = useFinalResultAsset(node.result, item, true)
  const src = useFinalAssetUrl(asset), [badUrl, setBadUrl] = useState('')
  const image = useRef<HTMLImageElement>(null)
  useLayoutEffect(() => {
    if (image.current?.complete) onDecode?.(node, image.current)
  }, [node, onDecode, src])
  const failure = error || (src && badUrl === src ? '图片暂时无法显示' : '')
  return (
    <div className="session-canvas__image-area">
      {failure ? <div className="session-canvas__image-state" role="status"><span>{failure}</span>
        {current && <button type="button" onClick={() => { setBadUrl(''); retry() }}>重新加载图片</button>}</div>
        : src ? <img ref={image} alt={item.name} src={src} draggable={false} decoding="async" onError={() => setBadUrl(src)}
          onLoad={event => onDecode?.(node, event.currentTarget)} />
        : <div className="session-canvas__image-state" role="status"><Spinner />正在加载图片…</div>}
    </div>
  )
}

const frameLabel = { queued: '等待生成', running: '正在生成', succeeded: '正在载入原图', failed: '未能生成', cancelled: '已取消', skipped: '未执行' } as const

function imageDetails(
  node: CanvasImage | CanvasImageFrame,
  size: Size | undefined,
  messages: readonly ChatMessage[],
  models: readonly CanvasModelCatalogEntry[]
): ImageDetailRow[] {
  if (node.kind === 'image-frame') return [
    { label: '帧号', value: `第 ${node.index} 帧` },
    { label: '状态', value: frameLabel[node.state] },
    ...(node.error ? [{ label: '原因', value: node.error }] : [])
  ]
  const { result } = node
  const item = result.items[0], frame = item.imageFrame
  const format = item.mimeType === 'image/webp' ? 'WebP' : item.mimeType.slice('image/'.length).toUpperCase()
  const rows: ImageDetailRow[] = [
    { label: '文件名', value: item.name },
    { label: '格式', value: <span title={item.mimeType}>{format}</span> },
    { label: '文件大小', value: <span title={`${item.size.toLocaleString()} 字节`}>{formatSize(item.size)}</span> }
  ]
  if (size) rows.push({ label: '像素尺寸', value: `${size.width} × ${size.height}` })
  if (node.input) {
    rows.push({ label: '来源', value: node.upstream ? '会话原图的参考快照' : '参考图快照' })
    return rows
  }
  if (!isGeneratedImageOutput(result, item)) return rows
  const usedModel = imageUsedModel(result, messages, models)
  if (usedModel) rows.push({ label: '使用模型', value: usedModel.title ? <span title={usedModel.title}>{usedModel.label}</span> : usedModel.label })
  if (frame) rows.push({ label: '帧号', value: `第 ${frame.index} 帧` }, { label: '状态', value: '已生成' })
  const inputs = result.imageInputs ?? []
  if (inputs.length) rows.push({ label: `实际参考图（${inputs.length}）`, value: <ol>{inputs.map(input =>
    <li key={input.assetId}>{input.name}{input.sourceImage ? ' · 会话原图' : ''}</li>)}</ol> })
  else if (frame) rows.push({ label: '实际参考图', value: '未使用参考图' })
  const published = formatTimestamp(result.publishedAt)
  if (published) rows.push({ label: '成果发布时间', value: published })
  const answer = messages.find(message => message.id === result.assistantMessageId && message.finalResult?.sessionId === result.sessionId)
  const tool = answer && imageToolTiming(answer, item)
  const toolDuration = formatElapsedDuration(tool?.durationMs)
  if (toolDuration) rows.push({ label: tool?.batch ? '出图工具耗时（整批）' : '出图工具耗时', value: toolDuration })
  const turn = imageTurnDetails(messages, result), duration = formatElapsedDuration(turn.durationMs)
  if (duration) rows.push({ label: '本轮耗时', value: duration })
  if (turn.tokens !== undefined) rows.push({ label: '本轮 Token',
    value: <span title="会话用量可能包含估算，不代表单张图片的用量。">{turn.tokens.toLocaleString()}{turn.partialTokens ? '（部分用量）' : ''}</span> })
  return rows
}

function mediaDetails(
  node: CanvasMedia,
  meta: MediaMeta | undefined,
  job: MediaJobRecord | null | undefined,
  messages: readonly ChatMessage[],
  models: readonly CanvasModelCatalogEntry[]
): { rows: ImageDetailRow[]; prompt?: string; generated: boolean } {
  const { result } = node
  const item = result.items[0]
  const receipt = mediaReceiptDetails(messages, result, item, node.mediaKind, models)
  const snap = job?.snapshot
  const prompt = snap?.prompt?.trim() || receipt.prompt
  const generated = Boolean(item.mediaJobId || job || receipt.prompt || receipt.model || receipt.operation)

  const rows: ImageDetailRow[] = [
    { label: '文件名', value: item.name },
    { label: '格式', value: <span title={item.mimeType}>{node.format.toUpperCase()}</span> },
    { label: '文件大小', value: <span title={`${item.size.toLocaleString()} 字节`}>{formatSize(item.size)}</span> }
  ]

  const width = meta?.width ?? item.width ?? job?.outputAsset?.width
  const height = meta?.height ?? item.height ?? job?.outputAsset?.height
  if (node.mediaKind === 'video' && width && height) {
    rows.push({ label: '分辨率', value: `${width} × ${height}` })
  }

  const durationMs = meta?.durationSec !== undefined && Number.isFinite(meta.durationSec) && meta.durationSec > 0
    ? Math.round(meta.durationSec * 1000)
    : (item.durationMs ?? job?.outputAsset?.durationMs)
  const durationLabel = formatMediaDurationLabel(durationMs)
  if (durationLabel) rows.push({ label: '时长', value: durationLabel })

  if (snap?.modelId) {
    const matched = models.find(m => m.id === snap.modelRecordId)
    const label = matched?.displayName?.trim() || snap.modelId
    const title = label !== snap.modelId ? `模型 ID：${snap.modelId}` : undefined
    rows.push({ label: '使用模型', value: title ? <span title={title}>{label}</span> : label })
  } else if (receipt.model) {
    rows.push({ label: '使用模型', value: receipt.model.title ? <span title={receipt.model.title}>{receipt.model.label}</span> : receipt.model.label })
  }

  const op = snap?.operation ?? job?.operation ?? receipt.operation
  if (op) rows.push({ label: '任务类型', value: OPERATION_LABELS[op] ?? op })

  const paramsSource = snap?.params && Object.keys(snap.params).length ? snap.params : receipt.params
  if (paramsSource) {
    const pairs = Object.entries(paramsSource)
      .filter(([k, v]) => k !== 'extraParams' && v !== undefined && v !== null && v !== '')
      .slice(0, 8)
      .map(([k, v]) => `${PARAM_LABELS[k] ?? k}：${typeof v === 'boolean' ? (v ? '是' : '否') : String(v)}`)
    if (pairs.length) rows.push({ label: '生成参数', value: pairs.join(' · ') })
  }

  if (snap?.inputs?.length) {
    rows.push({
      label: `输入素材（${snap.inputs.length}）`,
      value: <ol>{snap.inputs.map(input => <li key={`${input.port}:${input.assetId}`}>{INPUT_PORT_LABELS[input.port] ?? input.port} · {input.name}</li>)}</ol>
    })
  }

  const published = formatTimestamp(result.publishedAt)
  if (published) rows.push({ label: '成果发布时间', value: published })

  const jobDurationMs = job?.finishedAt && job.createdAt && job.finishedAt >= job.createdAt
    ? job.finishedAt - job.createdAt
    : receipt.toolDurationMs
  const jobDuration = formatElapsedDuration(jobDurationMs)
  if (jobDuration) rows.push({ label: node.mediaKind === 'video' ? '视频生成耗时' : '音频生成耗时', value: jobDuration })

  const turn = imageTurnDetails(messages, result)
  const turnDuration = formatElapsedDuration(turn.durationMs)
  if (turnDuration) rows.push({ label: '本轮耗时', value: turnDuration })
  if (turn.tokens !== undefined) {
    rows.push({
      label: '本轮 Token',
      value: <span title="会话用量可能包含估算，不代表单个媒体资产的用量。">{turn.tokens.toLocaleString()}{turn.partialTokens ? '（部分用量）' : ''}</span>
    })
  }

  return { rows, prompt, generated }
}

function FrameContents({ node, visible, selected, onRemove }: { node: CanvasImageFrame; visible: boolean; selected: boolean; onRemove?: () => void }): JSX.Element {
  return <><div className="session-canvas__frame-body" title={node.error}>
    {node.state === 'running' || node.state === 'succeeded' ? <Spinner size={21}/> : <Icon name="image" size={22}/>}
    <span>{frameLabel[node.state]}</span>
  </div><div className="session-canvas__caption"><Icon name="image" size={14}/><span>第 {node.index} 帧</span>
    {visible && onRemove && <RemoveButton className={selected ? undefined : 'session-canvas__more'} onRemove={onRemove} />}</div></>
}

function RemoveButton({ onRemove, className }: { onRemove: () => void; className?: string }): JSX.Element {
  return <button type="button" className={className ? `session-canvas__node-action ${className}` : 'session-canvas__node-action'} aria-label="从画布移除" title="从画布移除，可撤销" onClick={onRemove}><Icon name="close" size={14} /></button>
}

function ImageContents({ node, visible, expanded, setExpanded, onDecode, onRemove, onMenu }: { node: CanvasImage; visible: boolean; expanded: boolean; setExpanded: (open: boolean) => void; onDecode: (node: CanvasImage, image: HTMLImageElement) => void; onRemove: () => void; onMenu: (el: HTMLElement) => void }): JSX.Element {
  const item = node.result.items[0]
  return <>
    {visible || expanded ? <NodeImage key={imageKey(node)} node={node} onDecode={onDecode} /> : <div className="session-canvas__image-area" />}
    {visible && <div className="session-canvas__floating-actions">
      <button type="button" className="session-canvas__glass-btn session-canvas__original" data-open-original aria-label={`查看原图：${item.name}`} title="查看原图" onClick={() => setExpanded(true)}><Icon name="magnify" size={14} /></button>
      <button type="button" className="session-canvas__glass-btn session-canvas__more" aria-haspopup="menu" aria-label={`图片操作：${item.name}`} title="图片操作" onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={15} /></button>
      <button type="button" className="session-canvas__glass-btn" aria-label="从画布移除" title="从画布移除，可撤销" onClick={onRemove}><Icon name="close" size={14} /></button>
    </div>}
    <div className="session-canvas__hover-caption" title={item.name}>
      <span className="session-canvas__hover-title">{imageCaption(node)}</span>
      <span className="session-canvas__hover-meta">{formatSize(item.size)}</span>
    </div>
  </>
}

interface CanvasMediaContentsProps {
  node: CanvasMedia; visible: boolean; mediaReady: boolean
  onMeta: (node: CanvasMedia, meta: MediaMeta) => void
  playback: CanvasPlayback
  onPreview?: () => void; onRemove: () => void; onMenu: (el: HTMLElement) => void
}

function MediaScrubber({ kind, name, visible, currentTime, duration, onSeek }: {
  kind: 'video' | 'audio'; name: string; visible: boolean; currentTime: number; duration: number; onSeek: (ratio: number) => void
}): JSX.Element {
  const enabled = visible && duration > 0
  const time = Math.max(0, Math.min(currentTime, duration))
  const seekAt = (element: HTMLElement, clientX: number): void => {
    const rect = element.getBoundingClientRect()
    if (rect.width > 0) onSeek((clientX - rect.left) / rect.width)
  }
  return <div
    className={`session-canvas__scrubber${kind === 'audio' ? ' session-canvas__scrubber--audio' : ''}`}
    data-canvas-interactive role="slider" tabIndex={enabled ? 0 : -1}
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
    <span className="session-canvas__scrubber-track">
      <span className="session-canvas__scrubber-fill" style={{ width: `${duration ? time / duration * 100 : 0}%` }} />
    </span>
  </div>
}

function retainCanvasCardFocus(button: HTMLButtonElement): void {
  if (document.activeElement === button) button.closest<HTMLElement>('[data-node-id]')?.focus({ preventScroll: true })
}

function VideoContents({ node, visible, mediaReady, onMeta, playback, onPreview, onRemove, onMenu }: CanvasMediaContentsProps): JSX.Element {
  const item = node.result.items[0]
  const { src, loading, error, current, retry } = useCanvasMediaSource(node, visible, mediaReady)
  const videoRef = useRef<HTMLVideoElement>(null)
  const setVideoRef = useCallback((element: HTMLVideoElement | null): void => {
    if (!element) videoRef.current?.pause()
    videoRef.current = element
  }, [])
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(item.durationMs ? item.durationMs / 1000 : 0)
  const [decodeFailed, setDecodeFailed] = useState('')

  const togglePlay = (): void => {
    const el = videoRef.current
    if (!el) return
    const shouldPlay = el.paused || el.ended
    const ticket = playback.request()
    if (shouldPlay) playback.play(el, ticket, '暂时无法直接播放此视频，可打开预览重试。')
    else el.pause()
  }

  const toggleMute = (): void => {
    const el = videoRef.current
    if (!el) return
    el.muted = !el.muted
    setMuted(el.muted)
  }

  const seekTo = (ratio: number): void => {
    const el = videoRef.current
    if (!el || !duration) return
    const next = Math.max(0, Math.min(duration, ratio * duration))
    el.currentTime = next
    setCurrentTime(next)
  }

  const failure = error || (src && decodeFailed === src ? '视频暂时无法播放' : '')

  useEffect(() => {
    if (!src) { setPlaying(false); setCurrentTime(0) }
  }, [src])

  return (
    <div className="session-canvas__video-surface">
      {failure ? (
        <div className="session-canvas__image-state" role="status">
          <span>{failure}</span>
          {current && <button type="button" tabIndex={visible ? 0 : -1} onClick={event => {
            retainCanvasCardFocus(event.currentTarget)
            setDecodeFailed('')
            retry()
          }}>重新加载</button>}
        </div>
      ) : src ? (
        <video
          ref={setVideoRef}
          src={src}
          preload="metadata"
          playsInline
          muted={muted}
          aria-label={`画布视频：${item.name}`}
          onLoadedMetadata={event => {
            const el = event.currentTarget
            const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined
            if (dur) setDuration(dur)
            onMeta(node, {
              width: el.videoWidth || undefined,
              height: el.videoHeight || undefined,
              durationSec: dur
            })
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}
          onError={() => { setPlaying(false); setDecodeFailed(src) }}
        />
      ) : (
        <div className="session-canvas__image-state" role="status">
          {loading ? <><Spinner size={16} /><span>正在加载视频…</span></> : <><Icon name="video" size={22} /><span>{node.format.toUpperCase()}</span></>}
        </div>
      )}

      {visible && (
        <div className="session-canvas__floating-actions">
          <button type="button" className="session-canvas__glass-btn" aria-haspopup="dialog" aria-label={`预览 ${item.name}`} title="打开预览与下载" disabled={!onPreview} onClick={onPreview}><Icon name="magnify" size={14} /></button>
          <button type="button" className="session-canvas__glass-btn session-canvas__more" aria-haspopup="menu" aria-label={`视频操作：${item.name}`} title="视频操作" onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={15} /></button>
          <button type="button" className="session-canvas__glass-btn" aria-label="从画布移除" title="从画布移除，可撤销" onClick={onRemove}><Icon name="close" size={14} /></button>
        </div>
      )}

      {src && !failure && (
        <div className="session-canvas__video-hud">
          <div className="session-canvas__video-hud-row">
            <button type="button" className="session-canvas__hud-play" tabIndex={visible ? 0 : -1} aria-label={playing ? `暂停视频：${item.name}` : `播放视频：${item.name}`} title={playing ? '暂停' : '播放'} onClick={togglePlay}>
              <Icon name={playing ? 'pause' : 'play'} size={13} />
            </button>
            <div className="session-canvas__video-hud-info">
              <span className="session-canvas__hover-title" title={item.name}>{item.name}</span>
              <span className="session-canvas__hover-meta">{node.format.toUpperCase()} · {formatSize(item.size)}</span>
            </div>
            <span className="session-canvas__hud-time">{formatMediaClock(currentTime)} / {formatMediaClock(duration)}</span>
            <button type="button" className="session-canvas__hud-icon" tabIndex={visible ? 0 : -1} aria-label={muted ? `取消静音：${item.name}` : `静音：${item.name}`} title={muted ? '取消静音' : '静音'} onClick={toggleMute}>
              <Icon name={muted ? 'volume-off' : 'volume-high'} size={13} />
            </button>
          </div>
          <MediaScrubber kind="video" name={item.name} visible={visible} duration={duration} currentTime={currentTime} onSeek={seekTo} />
        </div>
      )}
    </div>
  )
}

const audioPlayFailure = '暂时无法直接播放此音频，可打开预览重试。'

function AudioContents({ node, visible, mediaReady, onMeta, playback, onPreview, onRemove, onMenu }: CanvasMediaContentsProps): JSX.Element {
  const item = node.result.items[0]
  const { src, loading, error, current, retry } = useCanvasMediaSource(node, visible, mediaReady)
  const audioRef = useRef<HTMLAudioElement>(null)
  const setAudioRef = useCallback((element: HTMLAudioElement | null): void => {
    if (!element) audioRef.current?.pause()
    audioRef.current = element
  }, [])
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(item.durationMs ? item.durationMs / 1000 : 0)
  const [decodeFailed, setDecodeFailed] = useState('')
  const pendingPlay = useRef<number | null>(null)

  useEffect(() => {
    if (!src) { setPlaying(false); setCurrentTime(0) }
  }, [src])

  useEffect(() => {
    if (error || !mediaReady) pendingPlay.current = null
  }, [error, mediaReady])

  useEffect(() => {
    const ticket = pendingPlay.current, el = audioRef.current
    if (ticket !== null && src && el) {
      pendingPlay.current = null
      playback.play(el, ticket, audioPlayFailure)
    }
  }, [src, playback])

  const togglePlay = (): void => {
    const el = audioRef.current
    const shouldPlay = !el || el.paused || el.ended
    const ticket = playback.request()
    if (!el || !src) {
      if (loading) pendingPlay.current = ticket
    } else if (shouldPlay) {
      playback.play(el, ticket, audioPlayFailure)
    } else {
      el.pause()
    }
  }

  const seekTo = (ratio: number): void => {
    const el = audioRef.current
    if (!el || !duration) return
    const next = Math.max(0, Math.min(duration, ratio * duration))
    el.currentTime = next
    setCurrentTime(next)
  }

  const failure = error || (src && decodeFailed === src ? '音频暂时无法播放' : '')

  return (
    <div className={`session-canvas__audio-card${playing ? ' is-playing' : ''}`}>
      {src && !failure && (
        <audio
          ref={setAudioRef}
          src={src}
          preload="metadata"
          aria-label={`画布音频：${item.name}`}
          onLoadedMetadata={event => {
            const el = event.currentTarget
            const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined
            if (dur) setDuration(dur)
            onMeta(node, { durationSec: dur })
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}
          onError={() => { pendingPlay.current = null; setPlaying(false); setDecodeFailed(src) }}
        />
      )}
      <button
        type="button"
        className="session-canvas__audio-play"
        aria-label={playing ? `暂停音频：${item.name}` : `播放音频：${item.name}`}
        title={playing ? '暂停' : '在画布中直接播放'}
        tabIndex={visible ? 0 : -1}
        disabled={Boolean(failure) || (!src && !loading)}
        onClick={togglePlay}
      >
        {loading && !src ? <Spinner size={15} /> : <Icon name={playing ? 'pause' : 'play'} size={16} />}
      </button>
      <div className="session-canvas__audio-main">
        <div className="session-canvas__audio-top">
          <span className="session-canvas__audio-name" title={item.name}>{item.name}</span>
          <span className="session-canvas__audio-badge">{node.format.toUpperCase()} · {formatSize(item.size)}</span>
        </div>
        {failure ? (
          <div className="session-canvas__audio-error" role="status">
            <span>{failure}</span>
            {current && <button type="button" tabIndex={visible ? 0 : -1} onClick={event => {
              retainCanvasCardFocus(event.currentTarget)
              pendingPlay.current = null
              setDecodeFailed('')
              retry()
            }}>重试</button>}
          </div>
        ) : (
          <div className="session-canvas__audio-track-row">
            <MediaScrubber kind="audio" name={item.name} visible={visible && Boolean(src)} duration={duration} currentTime={currentTime} onSeek={seekTo} />
            <span className="session-canvas__audio-time">
              {playing || currentTime > 0 ? `${formatMediaClock(currentTime)} / ${formatMediaClock(duration)}` : formatMediaClock(duration)}
            </span>
          </div>
        )}
      </div>
      {visible && (
        <div className="session-canvas__audio-actions">
          <button type="button" className="session-canvas__node-action" aria-haspopup="dialog" aria-label={`预览 ${item.name}`} title="打开预览与下载" disabled={!onPreview} onClick={onPreview}><Icon name="magnify" size={14} /></button>
          <button type="button" className="session-canvas__node-action session-canvas__more" aria-haspopup="menu" aria-label={`音频操作：${item.name}`} title="音频操作" onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={14} /></button>
          <RemoveButton onRemove={onRemove} />
        </div>
      )}
    </div>
  )
}

function MediaContents(props: CanvasMediaContentsProps): JSX.Element {
  return props.node.mediaKind === 'video' ? <VideoContents {...props} /> : <AudioContents {...props} />
}

function NoteContents({ board, node, visible, selected, onRemove, onPrepare }: { board: CanvasBoard; node: CanvasNote; visible: boolean; selected: boolean; onRemove: () => void; onPrepare: (text: string) => void }): JSX.Element {
  return <>
    <div className="session-canvas__note-title" data-note-handle title="拖动便签"><Icon name="pencil" size={14} /><span>便签</span>{selected && <RemoveButton onRemove={onRemove} />}</div>
    <textarea aria-label="便签内容" tabIndex={visible ? 0 : -1} placeholder="写下画面、风格或待修改的地方…" value={node.text} maxLength={MAX_NOTE_LENGTH} onChange={event => board.typeNote(node.id, event.currentTarget.value)} onBlur={() => board.flush()} />
    {selected && <button type="button" aria-label="用便签准备出图" className="session-canvas__prepare" title="把便签文字放入对话输入框" disabled={!node.text.trim()} onClick={() => onPrepare(node.text.trim())}><Icon name="sparkles" size={13} /><span>准备出图</span><Icon name="chevron-right" size={12} /></button>}
  </>
}

/** Drag and wheel previews belong to the viewport. Commit only the finished motion so moving a pointer doesn't continually serialize every note. */
export function SessionCanvas({ board, sessionId, messages, onPrepare, onAttach, imageEditBaseStatus, mediaReady }: {
  board: CanvasBoard; sessionId: string; messages: readonly ChatMessage[]; onPrepare: (text: string) => void
  onAttach: (result: FinalResult, role?: 'base') => Promise<void>; imageEditBaseStatus: 'checking' | 'supported' | 'unavailable'; mediaReady: boolean
}): JSX.Element {
  const state = useSyncExternalStore(board.subscribe, board.snapshot)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [openedMedia, setOpenedMedia] = useState<{ board: CanvasBoard; source: number; id: string } | null>(null)
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [workflowMounted, setWorkflowMounted] = useState(false)
  const [pendingWorkflowImport, setPendingWorkflowImport] = useState<CanvasImage | null>(null)
  const canvasImages = useMemo(() => state.nodes.filter((n): n is CanvasImage => n.kind === 'image'), [state.nodes])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [decoded, setDecoded] = useState<{ board: CanvasBoard; key: string; size: Size }>()
  const [mediaMeta, setMediaMeta] = useState<Readonly<Record<string, MediaMeta>>>({})
  const [jobCache, setJobCache] = useState<Readonly<Record<string, { status: 'loading' | 'ready' | 'error'; job?: MediaJobRecord }>>>({})
  const requestedJobs = useRef(new Map<string, symbol>())
  useLayoutEffect(() => () => requestedJobs.current.clear(), [board, source, mediaReady])
  const playbackTicket = useRef(0)
  const activePlayback = useRef<HTMLMediaElement | null>(null)
  const pendingPlayback = useRef<HTMLMediaElement | null>(null)
  const playback = useMemo<CanvasPlayback>(() => ({
    request() {
      const ticket = ++playbackTicket.current
      pendingPlayback.current?.pause()
      pendingPlayback.current = null
      return ticket
    },
    play(element, ticket, failure) {
      if (ticket !== playbackTicket.current || !element.isConnected) return
      pendingPlayback.current = element
      void element.play().then(() => {
        if (ticket !== playbackTicket.current) return
        pendingPlayback.current = null
        if (!element.isConnected) { element.pause(); return }
        const previous = activePlayback.current
        if (previous !== element) previous?.pause()
        activePlayback.current = element
      }, () => {
        if (ticket !== playbackTicket.current) return
        pendingPlayback.current = null
        if (element.isConnected) toast.warning(failure)
      })
    }
  }), [])

  const pauseCanvasMedia = useCallback((): void => {
    playback.request()
    activePlayback.current?.pause()
    activePlayback.current = null
  }, [playback])
  useLayoutEffect(() => pauseCanvasMedia, [board, source, mediaReady, pauseCanvasMedia])

  const onDecode = useCallback((node: CanvasImage, image: HTMLImageElement): void => {
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height) return
    board.fitVisualAspect(node.id, width, height)
    const key = imageKey(node)
    setDecoded(previous => previous?.board === board && previous.key === key &&
      previous.size.width === width && previous.size.height === height ? previous : { board, key, size: { width, height } })
  }, [board])

  const onMediaMeta = useCallback((node: CanvasMedia, meta: MediaMeta): void => {
    if (node.mediaKind === 'video' && meta.width && meta.height) {
      board.fitVisualAspect(node.id, meta.width, meta.height)
    }
    const key = mediaItemKey(node)
    setMediaMeta(previous => {
      const curr = previous[key]
      if (curr?.width === meta.width && curr?.height === meta.height && curr?.durationSec === meta.durationSec) return previous
      return { ...previous, [key]: { ...curr, ...meta } }
    })
  }, [board])

  const workflowToggle = useRef<HTMLButtonElement>(null)
  const toggleWorkflow = useCallback((next?: boolean): void => {
    setWorkflowMounted(true)
    setWorkflowOpen(prev => next ?? !prev)
  }, [])
  const closeWorkflow = (): void => {
    setWorkflowOpen(false)
    workflowToggle.current?.focus({ preventScroll: true })
  }

  const marker = `canvas-arrow-${useId().replace(/[^a-z0-9_-]/gi, '')}`
  const links = useMemo(() => canvasImageLinks(state.nodes), [state.nodes])
  const [menu, setMenu] = useState<CanvasMenu | null>(null)
  const menuSeq = useRef(0)
  const [toolMode, setToolMode] = useState<'pan' | 'select'>('pan')
  const [spaceHeld, setSpaceHeld] = useState(false)
  const viewport = useRef<HTMLDivElement>(null), [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const pending = useRef<Preview | null>(null), [preview, setPreview] = useState<Preview | null>(null)
  const gesture = useRef<Gesture | null>(null), [dragging, setDragging] = useState(false)
  const frame = useRef<number | undefined>(undefined), wheelTimer = useRef<number | undefined>(undefined)
  const focusNewNote = useRef(false), suppressDoubleClick = useRef(0), suppressFocusSelect = useRef(false)
  const [undoBoard, setUndoBoard] = useState<CanvasBoard | null>(null)
  const [previousBoard, setPreviousBoard] = useState(board)
  if (previousBoard !== board) {
    setPreviousBoard(board); setPreview(null); setDragging(false); setUndoBoard(null); setMenu(null); setExpandedId(null); setPendingWorkflowImport(null); setToolMode('pan'); setSpaceHeld(false); setWorkflowOpen(false); setWorkflowMounted(false); setMediaMeta({})
  }
  const activeMedia = openedMedia?.board === board && openedMedia.source === source && mediaReady
    ? state.nodes.find((node): node is CanvasMedia => node.kind === 'media' && node.id === openedMedia.id) : undefined
  if (openedMedia && !activeMedia) setOpenedMedia(null)
  const openMedia = (node: CanvasMedia): void => {
    if (mediaReady && source === getEngineSource()) {
      pauseCanvasMedia()
      setOpenedMedia({ board, source, id: node.id })
    }
  }
  const local = preview?.board === board ? preview : null
  const camera = local?.kind === 'camera' ? local.camera : state.camera
  const center = (): CanvasPoint => ({ x: size.width / 2, y: size.height / 2 })
  const selectedIds = state.selectedIds
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const multiSelected = selectedIds.length >= 2
  const menuTarget = menu?.board === board && menu.kind === 'single'
    ? state.nodes.find((n): n is CanvasImage | CanvasImageFrame | CanvasMedia =>
      n.id === menu.node.id && (n.kind === 'image' || n.kind === 'media' || (n.kind === 'image-frame' && isRemovableImageFrame(n))))
    : undefined
  if (menu?.board === board && (menu.kind === 'multi' ? !multiSelected : !menuTarget)) setMenu(null)

  const focusWithoutSelect = (target: HTMLElement | null | undefined): void => {
    if (!target) return
    suppressFocusSelect.current = true
    try { target.focus({ preventScroll: true }) } finally { suppressFocusSelect.current = false }
  }
  const nodePoint = (node: CanvasNode): CanvasPoint => {
    if (local?.kind === 'nodes' && local.ids.has(node.id)) {
      const origin = local.origins.get(node.id)
      if (origin) return { x: origin.x + local.delta.x, y: origin.y + local.delta.y }
    }
    return { x: node.x, y: node.y }
  }

  const paint = useCallback((next: Preview): void => {
    pending.current = next
    if (frame.current === undefined) frame.current = requestAnimationFrame(() => { frame.current = undefined; setPreview(pending.current) })
  }, [])
  const settle = useCallback((commit: boolean, updateView = true): void => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    if (wheelTimer.current !== undefined) window.clearTimeout(wheelTimer.current)
    frame.current = undefined; wheelTimer.current = undefined
    const last = pending.current; pending.current = null
    if (commit && last) {
      if (last.kind === 'camera') last.board.setCamera(last.camera)
      else if (last.kind === 'nodes') {
        const updates = new Map<string, CanvasPoint>()
        for (const [id, origin] of last.origins) {
          updates.set(id, { x: origin.x + last.delta.x, y: origin.y + last.delta.y })
        }
        last.board.moveMany(updates)
      }
    }
    if (updateView) setPreview(null)
  }, [])
  useEffect(() => {
    if (!spaceHeld) return
    const release = (): void => setSpaceHeld(false)
    const onKeyUp = (event: globalThis.KeyboardEvent): void => { if (event.code === 'Space' || event.key === ' ') release() }
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', release)
    return () => { window.removeEventListener('keyup', onKeyUp); window.removeEventListener('blur', release) }
  }, [spaceHeld])
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = (): void => {
      const { clientWidth: width, clientHeight: height } = element
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height })
    }
    measure(); const observer = new ResizeObserver(measure); observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    // These events may precede pointerup, blur, the next animation frame or the note save timer.
    const finish = (updateView: boolean): void => {
      const active = gesture.current; gesture.current = null
      if (active?.capture.hasPointerCapture(active.id)) active.capture.releasePointerCapture(active.id)
      settle(true, updateView)
      board.flush()
      if (updateView) setDragging(false)
    }
    const pageHide = (): void => finish(true)
    const visibility = (): void => { if (document.visibilityState === 'hidden') finish(true) }
    window.addEventListener('beforeunload', pageHide)
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('beforeunload', pageHide)
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', visibility)
      focusNewNote.current = false; finish(false)
    }
  }, [board, settle])
  useLayoutEffect(() => {
    const element = viewport.current, node = state.nodes.find(item => item.id === state.selection)
    const autoFit = state.fitLineageOnReveal === state.reveal
    if (!element || (!node && !autoFit) || !size.width || !size.height || !element.getClientRects().length || !board.consumeReveal(state.reveal)) return
    // A result can arrive during a drag or zoom. The active pointer always owns the viewport.
    if (gesture.current || pending.current) return
    if (autoFit) { board.setCamera(fitCamera(state.nodes, size), true); return }
    if (!node) return
    const view = state.camera, x = view.x + node.x * view.zoom, y = view.y + node.y * view.zoom
    const tooSmall = Math.min(node.width, node.height) * view.zoom < 64 || (focusNewNote.current && view.zoom < 0.8)
    const tooLarge = node.width * view.zoom > size.width - 24 || node.height * view.zoom > size.height - 104
    if (tooSmall || x < 12 || y < 52 || x + node.width * view.zoom > size.width - 12 || y + node.height * view.zoom > size.height - 52) {
      board.setCamera(centerCamera({ ...view, zoom: tooSmall || tooLarge ? fitCamera([node], size).zoom : view.zoom }, node, size), true)
    }
    if (node.kind === 'note' && focusNewNote.current) {
      element.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(node.id)}"] textarea`)?.focus({ preventScroll: true })
    }
    focusNewNote.current = false
  }, [board, state.reveal, state.fitLineageOnReveal, state.selection, state.nodes, state.camera, size])
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const wheel = (event: WheelEvent): void => {
      if (gesture.current || (!(event.ctrlKey || event.metaKey) && event.target instanceof Element && event.target.closest('textarea'))) return
      dismissOutsideOverlays(event.target instanceof Node ? event.target : null)
      event.preventDefault()
      const live = pending.current, cam = live?.board === board && live.kind === 'camera' ? live.camera : board.snapshot().camera
      const rect = element.getBoundingClientRect(), unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1
      const dx = event.deltaX * unit, dy = event.deltaY * unit
      const next = !event.ctrlKey && !event.metaKey && (event.shiftKey || Math.abs(dx) > Math.abs(dy))
        ? { ...cam, x: cam.x - (event.shiftKey && !dx ? dy : dx), y: cam.y - (event.shiftKey ? 0 : dy) }
        : zoomCamera(cam, { x: event.clientX - rect.left, y: event.clientY - rect.top }, cam.zoom * Math.exp(-Math.max(-240, Math.min(240, dy)) * (event.ctrlKey ? 0.008 : 0.003)))
      paint({ board, kind: 'camera', camera: next })
      if (wheelTimer.current !== undefined) window.clearTimeout(wheelTimer.current)
      wheelTimer.current = window.setTimeout(() => settle(true), 140)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [board, paint, settle])

  const nodeElement = (id: string): HTMLElement | null => viewport.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`) ?? null
  const zoom = (factor: number): void => { settle(true); const cam = board.snapshot().camera; board.setCamera(zoomCamera(cam, center(), cam.zoom * factor)) }
  const fit = (): void => { settle(true); board.setCamera(fitCamera(board.snapshot().nodes, size)) }
  const addNote = (): void => {
    settle(true); focusNewNote.current = true
    try { board.addNote() } catch (error) { focusNewNote.current = false; toast.warning(error instanceof Error ? error.message : '无法添加便签。') }
  }
  const removeIds = (ids: readonly string[]): void => {
    if (!ids.length) return
    settle(true)
    const { removed, skipped } = board.removeMany(ids)
    if (removed > 0) {
      setUndoBoard(board)
      viewport.current?.focus({ preventScroll: true })
      if (skipped > 0) toast.info(`已移除 ${removed} 项，保留 ${skipped} 项生成中。`)
    } else if (skipped > 0) {
      toast.info('生成中的帧无法移除。')
    }
  }
  const remove = (id: string): void => removeIds([id])
  const undo = (): void => { try { board.undoRemove(); setUndoBoard(null) } catch (error) { toast.warning(error instanceof Error ? error.message : '无法恢复这项内容。') } }
  const arrangeSelected = (): void => {
    const ids = board.snapshot().selectedIds
    if (ids.length < 2) return
    settle(true)
    board.arrange(ids)
    const next = board.snapshot()
    const moved = next.nodes.filter(n => ids.includes(n.id))
    if (moved.length && size.width > 0 && size.height > 0) {
      const view = next.camera
      const minX = Math.min(...moved.map(n => n.x)), minY = Math.min(...moved.map(n => n.y))
      const maxX = Math.max(...moved.map(n => n.x + n.width)), maxY = Math.max(...moved.map(n => n.y + n.height))
      const sx1 = view.x + minX * view.zoom, sy1 = view.y + minY * view.zoom
      const sx2 = view.x + maxX * view.zoom, sy2 = view.y + maxY * view.zoom
      if (sx2 < 24 || sx1 > size.width - 24 || sy2 < 56 || sy1 > size.height - 24) {
        board.setCamera(centerCamera(view, { x: minX, y: minY, width: maxX - minX, height: maxY - minY }, size))
      }
    }
  }
  const start = (event: PointerEvent<HTMLDivElement>): void => {
    const element = event.currentTarget, target = event.target
    if (wasDismissedByOverlay(event.nativeEvent)) { event.preventDefault(); return }
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1) || !(target instanceof Element) || !element.contains(target) || gesture.current) return
    const snap = board.snapshot()
    const temporaryPan = event.button === 0 && spaceHeld
    const shell = target.closest<HTMLElement>('[data-node-id]')
    const node = event.button === 0 && !temporaryPan && shell ? snap.nodes.find(n => n.id === shell.dataset.nodeId) : undefined
    if (node) {
      const isInteractiveTarget = Boolean(target.closest(interactive) || (node.kind === 'note' && !target.closest('[data-note-handle]')))
      const toggleMod = event.ctrlKey || event.metaKey || event.shiftKey
      if (toggleMod && !isInteractiveTarget) {
        event.preventDefault(); settle(true)
        board.toggleSelection(node.id)
        focusWithoutSelect(shell)
        return
      }
      const inMulti = snap.selectedIds.length > 1 && snap.selectedIds.includes(node.id)
      if (!inMulti || isInteractiveTarget) board.select(node.id)
      if (isInteractiveTarget) return
      event.preventDefault(); settle(true)
      const dragIds = inMulti ? snap.selectedIds : [node.id]
      const origins = new Map<string, CanvasPoint>()
      for (const id of dragIds) {
        const item = snap.nodes.find(n => n.id === id)
        if (item) origins.set(id, { x: item.x, y: item.y })
      }
      const rect = element.getBoundingClientRect()
      const capture = shell || element
      gesture.current = {
        id: event.pointerId, capture, kind: 'nodes',
        start: { x: event.clientX, y: event.clientY },
        viewportRect: { left: rect.left, top: rect.top },
        camera: snap.camera, nodeIds: [...origins.keys()], origins,
        narrowOnClick: inMulti ? node.id : undefined, moved: false, primary: true
      }
      focusWithoutSelect(capture)
      // The image element itself may unmount when a drag takes it out of view.
      capture.setPointerCapture(event.pointerId)
      return
    }
    if (event.button === 0 && target.closest(interactive)) return
    event.preventDefault(); settle(true)
    const rect = element.getBoundingClientRect()
    const marquee = event.button === 0 && !spaceHeld && (event.shiftKey || toolMode === 'select')
    const additive = marquee && (event.ctrlKey || event.metaKey)
    gesture.current = {
      id: event.pointerId, capture: element, kind: marquee ? 'marquee' : 'pan',
      start: { x: event.clientX, y: event.clientY },
      viewportRect: { left: rect.left, top: rect.top },
      camera: snap.camera, nodeIds: [], origins: new Map(),
      additive, baseSelection: additive ? [...snap.selectedIds] : [],
      moved: false, primary: event.button === 0 && !temporaryPan
    }
    element.focus({ preventScroll: true })
    element.setPointerCapture(event.pointerId)
  }
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    const dx = event.clientX - g.start.x, dy = event.clientY - g.start.y
    if (!g.moved && Math.hypot(dx, dy) < 3) return
    if (!g.moved) { g.moved = true; setDragging(true) }
    if (g.kind === 'nodes') {
      paint({
        board, kind: 'nodes',
        ids: new Set(g.nodeIds),
        origins: g.origins,
        delta: { x: dx / g.camera.zoom, y: dy / g.camera.zoom }
      })
    } else if (g.kind === 'pan') {
      paint({ board, kind: 'camera', camera: { ...g.camera, x: g.camera.x + dx, y: g.camera.y + dy } })
    } else {
      const x1 = g.start.x - g.viewportRect.left, y1 = g.start.y - g.viewportRect.top
      const x2 = event.clientX - g.viewportRect.left, y2 = event.clientY - g.viewportRect.top
      const left = Math.min(x1, x2), top = Math.min(y1, y2)
      const width = Math.abs(x2 - x1), height = Math.abs(y2 - y1)
      paint({ board, kind: 'marquee', rect: { left, top, width, height } })
      const worldLeft = (left - g.camera.x) / g.camera.zoom
      const worldTop = (top - g.camera.y) / g.camera.zoom
      const worldRight = (left + width - g.camera.x) / g.camera.zoom
      const worldBottom = (top + height - g.camera.y) / g.camera.zoom
      const hits = board.snapshot().nodes
        .filter(n => n.x < worldRight && n.x + n.width > worldLeft && n.y < worldBottom && n.y + n.height > worldTop)
        .map(n => n.id)
      if (g.additive && g.baseSelection?.length) {
        board.setSelection([...g.baseSelection, ...hits], hits[hits.length - 1] ?? g.baseSelection[g.baseSelection.length - 1] ?? null)
      } else {
        board.setSelection(hits)
      }
    }
  }
  const end = (event: PointerEvent<HTMLDivElement>, cancel: boolean): void => {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    if (!cancel) move(event)
    gesture.current = null
    if (!cancel && !g.moved) {
      if (g.kind === 'nodes' && g.narrowOnClick) board.select(g.narrowOnClick)
      else if (g.kind !== 'nodes' && g.primary && !g.additive) board.select(null)
    }
    if (g.moved) suppressDoubleClick.current = performance.now() + 350
    settle(!cancel || document.visibilityState === 'hidden'); setDragging(false)
  }
  const keys = (event: KeyboardEvent<HTMLElement>): void => {
    const el = event.target
    if (!(el instanceof Element) || !event.currentTarget.contains(el) || event.nativeEvent.isComposing || event.altKey) return
    const { selection, selectedIds: currentIds, nodes } = board.snapshot(), node = nodes.find(n => n.id === selection)
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      if (currentIds.length >= 2 && node) {
        const bounds = nodeElement(node.id)?.getBoundingClientRect()
        if (bounds) { event.preventDefault(); event.stopPropagation(); setMenu({ board, kind: 'multi', x: bounds.left + 8, y: bounds.top + 8, seq: ++menuSeq.current }) }
        return
      }
      if (node && (node.kind === 'image' || node.kind === 'media' || (node.kind === 'image-frame' && isRemovableImageFrame(node)))) {
        const bounds = nodeElement(node.id)?.getBoundingClientRect()
        if (bounds) { event.preventDefault(); event.stopPropagation(); setMenu({ board, kind: 'single', node, x: bounds.left + 8, y: bounds.top + 8, seq: ++menuSeq.current }) }
        return
      }
    }
    if (el.closest(interactive)) {
      if (event.key === 'Escape' && node && el.closest('[data-node-id]') === nodeElement(node.id)) {
        event.preventDefault(); event.stopPropagation()
        if (node.kind === 'note') nodeElement(node.id)?.focus({ preventScroll: true })
        else { board.select(null); viewport.current?.focus({ preventScroll: true }) }
      } else if (el.matches('textarea') && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && node?.kind === 'note' && node.text.trim()) { event.preventDefault(); event.stopPropagation(); board.flush(); onPrepare(node.text.trim()) }
      return
    }
    if (event.ctrlKey || event.metaKey) {
      const lower = event.key.toLowerCase()
      if (!event.shiftKey && lower === 'z' && undoBoard === board) { event.preventDefault(); event.stopPropagation(); undo() }
      else if (!event.shiftKey && lower === 'a' && nodes.length) { event.preventDefault(); event.stopPropagation(); board.selectAll() }
      return
    }
    if (event.code === 'Space' || event.key === ' ') {
      if (!event.repeat) setSpaceHeld(true)
      event.preventDefault(); event.stopPropagation()
      return
    }
    const lower = event.key.toLowerCase()
    if (!event.shiftKey && lower === 'v') { setToolMode('select'); event.preventDefault(); event.stopPropagation(); return }
    if (!event.shiftKey && lower === 'h') { setToolMode('pan'); event.preventDefault(); event.stopPropagation(); return }
    const step = event.shiftKey ? 32 : 8
    const delta = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[event.key]
    if (delta) {
      settle(true)
      if (currentIds.length) {
        const updates = new Map<string, CanvasPoint>()
        for (const id of currentIds) {
          const item = nodes.find(n => n.id === id)
          if (item) updates.set(id, { x: item.x + delta[0] * step, y: item.y + delta[1] * step })
        }
        board.moveMany(updates)
      } else { const cam = board.snapshot().camera; board.setCamera({ ...cam, x: cam.x - delta[0] * step * 4, y: cam.y - delta[1] * step * 4 }) }
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && currentIds.length) removeIds(currentIds)
    else if (event.key === 'Escape' && currentIds.length) { board.select(null); viewport.current?.focus({ preventScroll: true }) }
    else if (event.key === '+' || event.key === '=') zoom(1.25)
    else if (event.key === '-') zoom(0.8)
    else if (event.key === '0') fit()
    else if (event.key === 'Enter' && currentIds.length === 1 && node) {
      const item = nodeElement(node.id)
      if (node.kind === 'note') item?.querySelector('textarea')?.focus({ preventScroll: true })
      else if (node.kind === 'image') setExpandedId(node.id)
      else if (node.kind === 'media') openMedia(node)
    } else return
    event.preventDefault(); event.stopPropagation()
  }
  const { models } = useModels()
  const selectedNode = selectedIds.length === 1 ? state.nodes.find(n => n.id === selectedIds[0]) : undefined
  const inspect = selectedNode?.kind === 'image-frame' || selectedNode?.kind === 'image' || selectedNode?.kind === 'media' ? selectedNode : undefined
  const inspectMediaJobId = inspect?.kind === 'media' ? inspect.result.items[0].mediaJobId : undefined
  const inspectJobKey = inspectMediaJobId ? JSON.stringify([source, sessionId, inspectMediaJobId]) : ''
  const inspectJobEntry = mediaReady && inspectJobKey ? jobCache[inspectJobKey] : undefined

  useEffect(() => {
    if (!mediaReady || !inspectMediaJobId || requestedJobs.current.has(inspectJobKey)) return
    const request = Symbol()
    requestedJobs.current.set(inspectJobKey, request)
    const current = (): boolean => source === getEngineSource() && requestedJobs.current.get(inspectJobKey) === request
    setJobCache(prev => ({ ...prev, [inspectJobKey]: { status: 'loading' } }))
    void getMediaJob(sessionId, inspectMediaJobId)
      .then(job => {
        if (current()) setJobCache(prev => ({ ...prev, [inspectJobKey]: { status: 'ready', job } }))
      })
      .catch(() => {
        if (!current()) return
        requestedJobs.current.delete(inspectJobKey)
        setJobCache(prev => ({ ...prev, [inspectJobKey]: { status: 'error' } }))
      })
  }, [inspectMediaJobId, inspectJobKey, sessionId, source, mediaReady])

  const anchor = inspect && nodePoint(inspect)
  const imageDetailsList = useMemo(() => inspect && inspect.kind !== 'media' ? imageDetails(inspect,
    inspect.kind === 'image' && decoded?.board === board && decoded.key === imageKey(inspect) ? decoded.size : undefined,
    messages, models) : [], [inspect, decoded, board, messages, models])
  const mediaInspectInfo = useMemo(() => inspect?.kind === 'media'
    ? mediaDetails(inspect, mediaMeta[mediaItemKey(inspect)], inspectJobEntry?.job, messages, models)
    : undefined, [inspect, mediaMeta, inspectJobEntry?.job, messages, models])
  const removableSelectedCount = useMemo(() => {
    if (!multiSelected) return 0
    return state.nodes.reduce((count, node) => count + (selectedSet.has(node.id) && isRemovableNode(node) ? 1 : 0), 0)
  }, [multiSelected, state.nodes, selectedSet])
  const skippedSelectedCount = multiSelected ? selectedIds.length - removableSelectedCount : 0
  const omitted = [state.omittedImages ? `${state.omittedImages} 张图` : '', state.omittedMedia ? `${state.omittedMedia} 份媒体` : ''].filter(Boolean).join('、')
  const dot = 24 * camera.zoom * 2 ** Math.round(Math.log2(1 / camera.zoom))
  const worldStyle: CSSProperties & { '--canvas-zoom': number } = {
    '--canvas-zoom': camera.zoom, transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`
  }
  const selectModeActive = toolMode === 'select' && !spaceHeld
  return <section className="session-canvas" aria-label="AI 画布" onKeyDown={keys} onKeyUp={event => { if (event.code === 'Space' || event.key === ' ') setSpaceHeld(false) }}>
    <div ref={viewport} className={`session-canvas__viewport${dragging ? ' is-dragging' : ''}${selectModeActive ? ' is-select-mode' : ''}`} data-testid="ai-canvas-viewport" tabIndex={0} aria-label="画布工作区"
      style={{ backgroundSize: `${dot}px ${dot}px`, backgroundPosition: `${camera.x}px ${camera.y}px` }}
      onPointerDown={start} onPointerMove={move} onPointerUp={e => end(e, false)} onPointerCancel={e => end(e, true)} onLostPointerCapture={e => end(e, true)}
      onDoubleClick={event => {
        const target = event.target
        if (spaceHeld || performance.now() < suppressDoubleClick.current || !(target instanceof Element) || !event.currentTarget.contains(target) || target.closest(interactive)) return
        const imgId = target.closest<HTMLElement>('[data-canvas-node="image"]')?.dataset.nodeId
        if (imgId) { setExpandedId(imgId); return }
        const mediaId = target.closest<HTMLElement>('[data-canvas-node="media"]')?.dataset.nodeId
        if (mediaId) {
          const mediaNode = board.snapshot().nodes.find((n): n is CanvasMedia => n.kind === 'media' && n.id === mediaId)
          if (mediaNode) openMedia(mediaNode)
        }
      }}>
      <div className="session-canvas__world" style={worldStyle}>
        {links.length > 0 && <svg className="session-canvas__links" width="1" height="1" aria-hidden="true">
          <defs><marker id={marker} viewBox="0 0 9 8" markerWidth="9" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 8 4 0 8 1.7 4Z" /></marker></defs>
          {links.map(({ from, to }) => {
            const a = local?.kind === 'nodes' && local.ids.has(from.id) ? { ...from, ...nodePoint(from) } : from
            const b = local?.kind === 'nodes' && local.ids.has(to.id) ? { ...to, ...nodePoint(to) } : to
            return <path key={`${from.id}:${to.id}`} data-canvas-edge="" data-from={from.id} data-to={to.id} markerEnd={`url(#${marker})`} d={canvasEdgePath(a, b)} />
          })}
        </svg>}
        {state.nodes.map(node => {
          const { x, y } = nodePoint(node)
          const sx = camera.x + x * camera.zoom, sy = camera.y + y * camera.zoom
          const visible = size.width > 0 && size.height > 0 && sx < size.width && sy < size.height && sx + node.width * camera.zoom > 0 && sy + node.height * camera.zoom > 0
          const selected = selectedSet.has(node.id)
          const singleSelected = selected && !multiSelected
          const style: CSSProperties = { left: x, top: y, width: node.width, height: node.height }
          const canSingleMenu = node.kind === 'image' || node.kind === 'media' || (node.kind === 'image-frame' && isRemovableImageFrame(node))
          return <article key={node.id} className={`session-canvas__node${selected ? ' is-selected' : ''}`} style={style} role="group" tabIndex={visible ? 0 : -1}
            aria-label={node.kind === 'image' ? `图片：${node.result.items[0].name}` : node.kind === 'image-frame' ? `第 ${node.index} 帧：${frameLabel[node.state]}`
              : node.kind === 'media' ? `${node.mediaKind === 'video' ? '视频' : '音频'}：${node.result.items[0].name}` : '便签'}
            aria-description={node.kind === 'image' ? imageSourceDescription(node) : undefined} data-canvas-node={node.kind} data-node-id={node.id}
            data-media-kind={node.kind === 'media' ? node.mediaKind : undefined}
            data-frame-index={node.kind === 'image-frame' ? node.index : node.kind === 'image' ? node.result.items[0].imageFrame?.index : undefined}
            data-frame-status={node.kind === 'image-frame' ? node.state : node.kind === 'image' && node.result.items[0].imageFrame ? 'succeeded' : undefined} data-image-role={node.kind === 'image' ? node.input ? 'input' : 'output' : undefined}
            onContextMenu={multiSelected && selected ? event => {
              event.preventDefault(); event.stopPropagation()
              setMenu({ board, kind: 'multi', x: event.clientX, y: event.clientY, seq: ++menuSeq.current })
            } : canSingleMenu ? event => {
              event.preventDefault(); event.stopPropagation(); board.select(node.id)
              setMenu({ board, kind: 'single', node, x: event.clientX, y: event.clientY, seq: ++menuSeq.current })
            } : undefined}
            onFocus={() => { if (!suppressFocusSelect.current && !gesture.current && !selectedSet.has(node.id)) board.select(node.id) }}>
            {node.kind === 'image' ? <ImageContents node={node} visible={visible} expanded={expandedId === node.id} setExpanded={open => setExpandedId(open ? node.id : null)} onDecode={onDecode} onRemove={() => remove(node.id)}
              onMenu={el => {
                const rect = el.getBoundingClientRect()
                setMenu(previous => previous?.board === board && previous.kind === 'single' && previous.node.id === node.id && previous.anchor === el
                  ? null : { board, kind: 'single', node, x: rect.left, y: rect.bottom + 3, anchor: el, seq: ++menuSeq.current })
              }} />
              : node.kind === 'image-frame' ? <FrameContents node={node} visible={visible} selected={singleSelected && visible} onRemove={isRemovableImageFrame(node) ? () => remove(node.id) : undefined} />
              : node.kind === 'media' ? <MediaContents node={node} visible={visible} mediaReady={mediaReady}
                onMeta={onMediaMeta} playback={playback}
                onPreview={mediaReady ? () => openMedia(node) : undefined} onRemove={() => remove(node.id)}
                onMenu={el => {
                  const rect = el.getBoundingClientRect()
                  setMenu(previous => previous?.board === board && previous.kind === 'single' && previous.node.id === node.id && previous.anchor === el
                    ? null : { board, kind: 'single', node, x: rect.left, y: rect.bottom + 3, anchor: el, seq: ++menuSeq.current })
                }} />
              : <NoteContents board={board} node={node} selected={singleSelected && visible} visible={visible} onRemove={() => remove(node.id)} onPrepare={onPrepare} />}
          </article>
        })}
      </div>
      {local?.kind === 'marquee' && <div className="session-canvas__marquee" data-testid="canvas-marquee" style={local.rect} aria-hidden="true" />}
      {!state.nodes.length && <div className="session-canvas__empty"><div className="session-canvas__empty-art" aria-hidden="true"><i><Icon name="image" size={25} /></i><i><Icon name="pencil" size={20} /></i></div>
        <strong>这张画布还是空的</strong><span>生成的图片、视频和音频会显示在这里。也可以添加便签记下想法。</span></div>}
    </div>
    {inspect && anchor && !menu && !expandedId && (() => {
      const drawerInset = workflowOpen ? (size.width <= 680 ? size.width : Math.min(560, Math.max(0, size.width - 28)) + 24) : 0
      return inspect.kind === 'media' ? (
        <CanvasPromptInspector
          key={inspect.id}
          title={inspect.mediaKind === 'video'
            ? (mediaInspectInfo?.generated ? '视频提示词与详情' : '视频详情')
            : (mediaInspectInfo?.generated ? '音频提示词与详情' : '音频详情')}
          detailsLabel={inspect.mediaKind === 'video' ? '视频详情' : '音频详情'}
          showPrompt={Boolean(mediaInspectInfo?.generated || mediaInspectInfo?.prompt)}
          emptyPromptText={inspectJobEntry?.status === 'error' ? '未能读取生成详情，重新选择此卡片可重试。'
            : inspect.mediaKind === 'video' ? '这段视频没有保存可核对的提示词。' : '这段音频没有保存可核对的提示词。'}
          loading={inspectJobEntry?.status === 'loading'}
          details={mediaInspectInfo?.rows ?? []}
          text={mediaInspectInfo?.prompt}
          anchor={{ x: camera.x + anchor.x * camera.zoom, y: camera.y + anchor.y * camera.zoom, width: inspect.width * camera.zoom, height: inspect.height * camera.zoom }}
          width={size.width} height={size.height} rightInset={drawerInset} videoControlScale={inspect.mediaKind === 'video' ? camera.zoom : undefined}
          onClose={() => { board.select(null); viewport.current?.focus({ preventScroll: true }) }} />
      ) : (
        <CanvasPromptInspector
          key={inspect.id}
          planned={inspect.kind === 'image-frame' && (inspect.state === 'queued' || inspect.state === 'skipped')}
          showPrompt={inspect.kind === 'image-frame' || (!inspect.input && isGeneratedImageOutput(inspect.result, inspect.result.items[0]))}
          details={imageDetailsList}
          text={inspect.kind === 'image-frame' ? inspect.prompt : inspect.result.items[0].imageFrame?.prompt ?? inspect.legacyPrompt}
          anchor={{ x: camera.x + anchor.x * camera.zoom, y: camera.y + anchor.y * camera.zoom, width: inspect.width * camera.zoom, height: inspect.height * camera.zoom }}
          width={size.width} height={size.height} rightInset={drawerInset} onClose={() => { board.select(null); viewport.current?.focus({ preventScroll: true }) }} />
      )
    })()}
    <div className="session-canvas__tools" role="group" aria-label="画布工具">
      <button type="button" className={toolMode === 'pan' ? 'is-active' : undefined} aria-label="平移模式" aria-pressed={toolMode === 'pan'} title="平移模式（H / 按住空格临时平移）" data-testid="canvas-mode-pan" onClick={() => { setToolMode('pan'); viewport.current?.focus({ preventScroll: true }) }}><Icon name="hand" size={15} /></button>
      <button type="button" className={toolMode === 'select' ? 'is-active' : undefined} aria-label="框选模式" aria-pressed={toolMode === 'select'} title="框选模式（V / 按住 Shift 拖拽框选）" data-testid="canvas-mode-select" onClick={() => { setToolMode('select'); viewport.current?.focus({ preventScroll: true }) }}><Icon name="cursor-select" size={15} /></button>
      <span className="session-canvas__tools-sep" aria-hidden="true" />
      <button type="button" className="session-canvas__add" onClick={addNote} aria-label="添加便签" title="添加便签"><Icon name="file-plus-outline" size={16} /><span>添加便签</span></button>
      <button ref={workflowToggle} type="button" className={`session-canvas__add${workflowOpen ? ' is-active' : ''}`} onClick={() => toggleWorkflow()} aria-pressed={workflowOpen} aria-label="短片工作流" title="打开短片执行图与时间线" data-testid="toggle-canvas-workflow"><Icon name="sparkles" size={15} /><span>短片工作流</span></button>
      {state.nodes.length > 1 && <button type="button" aria-label="整理排列" title="自动排列画布上的全部内容" onClick={() => { board.arrange(); fit(); viewport.current?.focus({ preventScroll: true }) }}><Icon name="sort" size={16} /></button>}
      {undoBoard === board && <button type="button" aria-label="撤销移除" title="撤销移除" onClick={() => { undo(); viewport.current?.focus({ preventScroll: true }) }}><Icon name="undo" size={16} /></button>}
    </div>
    {multiSelected && <div className="session-canvas__selection-bar" role="group" aria-label="多选批量操作" data-testid="canvas-selection-bar">
      <span className="session-canvas__selection-count" data-testid="canvas-selection-count">已选 {selectedIds.length} 项</span>
      <span className="session-canvas__tools-sep" aria-hidden="true" />
      <button type="button" className="session-canvas__selection-action" aria-label="整理所选" title="按连线上下文局部整理所选卡片" data-testid="canvas-arrange-selected" onClick={arrangeSelected}><Icon name="sort" size={15} /><span>整理所选</span></button>
      <button type="button" className="session-canvas__selection-action" aria-label="移除所选" title={removableSelectedCount ? `从画布移除所选的 ${removableSelectedCount} 项，可撤销` : '所选均为生成中的帧，无法移除'} data-testid="canvas-remove-selected" disabled={removableSelectedCount === 0} onClick={() => removeIds(selectedIds)}><Icon name="trash" size={14} /><span>移除所选</span></button>
      <button type="button" aria-label="取消选择" title="取消选择（Esc）" onClick={() => { board.select(null); viewport.current?.focus({ preventScroll: true }) }}><Icon name="close" size={14} /></button>
    </div>}
    {workflowMounted && <CanvasMediaWorkflow key={JSON.stringify([source, sessionId])} open={workflowOpen} sessionId={sessionId} canvasImages={canvasImages} pendingImport={pendingWorkflowImport} onConsumedImport={() => setPendingWorkflowImport(null)} onClose={closeWorkflow} />}
    {expandedId && <CanvasImageViewer key={expandedId} board={board} initialId={expandedId} onClose={() => setExpandedId(null)} />}
    {activeMedia && <Dialog title={activeMedia.result.items[0].name} width={activeMedia.mediaKind === 'video' ? 960 : 560}
      className={activeMedia.mediaKind === 'audio' ? 'modal--final-result-file modal--canvas-audio' : 'modal--final-result-file'}
      open onClose={() => setOpenedMedia(null)}>
      <FinalResultPreview result={activeMedia.result} itemId={activeMedia.result.items[0].id} />
    </Dialog>}
    {(() => {
      if (!menu || menu.board !== board) return null
      if (menu.kind === 'multi') {
        if (!multiSelected) return null
        return <ContextMenu key={menu.seq} x={menu.x} y={menu.y} ariaLabel="画布多选操作" onClose={() => setMenu(null)}
          items={[
            { id: 'arrange-selected', label: `整理所选（${selectedIds.length} 项）`, icon: <Icon name="sort" size={15} />, onSelect: arrangeSelected },
            { id: 'remove-selected', label: removableSelectedCount ? `从画布移除所选（${removableSelectedCount} 项）` : '从画布移除所选', icon: <Icon name="trash" size={15} />,
              disabled: removableSelectedCount === 0,
              hint: skippedSelectedCount > 0 ? `跳过 ${skippedSelectedCount} 项生成中` : undefined,
              onSelect: () => removeIds(selectedIds) },
            { id: 'clear-selection', label: '取消选择', icon: <Icon name="close" size={15} />, onSelect: () => { board.select(null); viewport.current?.focus({ preventScroll: true }) } }
          ]} />
      }
      const target = menuTarget
      if (!target) return null
      return <ContextMenu key={menu.seq} x={menu.x} y={menu.y} anchor={menu.anchor ?? null}
        ariaLabel={target.kind === 'image' ? '画布图片操作' : target.kind === 'media' ? (target.mediaKind === 'video' ? '画布视频操作' : '画布音频操作') : '画布帧操作'}
        onClose={() => setMenu(null)}
        items={target.kind === 'image' ? [
          { id: 'attach', label: '加入会话', icon: <Icon name="plus" size={15} />, onSelect: () => { void onAttach(target.result) } },
          { id: 'image-edit-base', label: '设为本轮底图',
            disabled: imageEditBaseStatus !== 'supported' || !isImageReferenceMime(target.result.items[0].mimeType),
            hint: imageEditBaseStatus === 'checking' ? '正在确认' : imageEditBaseStatus === 'unavailable' ? '当前引擎未确认支持' : undefined,
            onSelect: () => { void onAttach(target.result, 'base') } },
          { id: 'to-workflow', label: '导入短片工作流', icon: <Icon name="sparkles" size={15} />, onSelect: () => { setPendingWorkflowImport(target); toggleWorkflow(true) } },
          { id: 'view', label: '查看原图', icon: <Icon name="magnify" size={15} />, onSelect: () => setExpandedId(target.id) },
          { id: 'remove', label: '从画布移除', icon: <Icon name="close" size={15} />, onSelect: () => remove(target.id) }
        ] : target.kind === 'media' ? [
          { id: 'preview', label: '打开预览与下载', icon: <Icon name="magnify" size={15} />, disabled: !mediaReady, onSelect: () => openMedia(target) },
          { id: 'remove', label: '从画布移除', icon: <Icon name="close" size={15} />, onSelect: () => remove(target.id) }
        ] : [
          { id: 'remove', label: '从画布移除', icon: <Icon name="close" size={15} />, onSelect: () => remove(target.id) }
        ]} />
    })()}
    {omitted && !state.saveError && <div className="session-canvas__save-error"><span role="status">还有 {omitted} 暂未放入画布，可在会话中查看。</span>
      <button type="button" className="btn btn--sm" disabled={state.nodes.length >= MAX_CANVAS_NODES} onClick={() => board.retryProjection()}>重新放入</button></div>}
    {state.saveError && <div className="session-canvas__save-error"><Icon name="warning" size={14} /><span role="status">{state.saveError}</span>
      <button type="button" className="btn btn--sm" style={{ flexShrink: 0, whiteSpace: 'nowrap' }} onClick={() => board.flush()}>{board.unsaved ? '重试保存' : '重新读取'}</button></div>}
    <div className="session-canvas__zoom" role="group" aria-label="画布视图">
      <button type="button" aria-label="缩小" title="缩小（−）" disabled={camera.zoom <= MIN_ZOOM} onClick={() => zoom(0.8)}><Icon name="minus" size={15} /></button>
      <output aria-label="缩放比例">{Math.round(camera.zoom * 100)}%</output>
      <button type="button" aria-label="放大" title="放大（+）" disabled={camera.zoom >= MAX_ZOOM} onClick={() => zoom(1.25)}><Icon name="plus" size={15} /></button>
      <button type="button" aria-label="适应全部" title="适应全部（0）" disabled={!state.nodes.length} onClick={fit}><Icon name="fit-screen" size={16} /></button>
    </div>
  </section>
}
