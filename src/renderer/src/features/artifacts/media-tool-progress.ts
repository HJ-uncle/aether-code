import type { ToolActivity } from '@renderer/core/engine/useChat'

export type MediaToolKind = 'video' | 'audio'
export type MediaToolSubtype = 'video' | 'tts' | 'music'
export type MediaToolProgressState = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'

export interface MediaToolProgressItem {
  id: string
  /** 1-based position within the same media kind (`video` or `audio`) in this turn. */
  index: number
  toolName: 'generate_video' | 'generate_audio' | 'generate_music'
  kind: MediaToolKind
  subtype: MediaToolSubtype
  state: MediaToolProgressState
  prompt: string
  duration?: string
  aspectRatio?: number
  aspectLabel?: string
  resolution?: string
  voiceId?: string
  languageCode?: string
  outputFormat?: string
  speed?: number
  startedAt?: number
  durationMs?: number
  error?: string
  /** True when the video tool derives its first frame from the previous/referenced image. */
  usesReferenceImage?: boolean
}

function isMediaGenerationTool(
  tool: ToolActivity
): tool is ToolActivity & { name: 'generate_video' | 'generate_audio' | 'generate_music' } {
  return tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music'
}

function mapToolState(state: ToolActivity['state']): MediaToolProgressState {
  switch (state) {
    case 'running':
    case 'waiting':
      return 'running'
    case 'done':
      return 'succeeded'
    case 'error':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'interrupted':
      return 'interrupted'
    default:
      return 'unknown'
  }
}

export function mediaToolStateLabel(state: MediaToolProgressState): string {
  switch (state) {
    case 'succeeded':
      return '已完成'
    case 'running':
      return '生成中'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    case 'interrupted':
      return '已中断'
    case 'unknown':
      return '待确认'
  }
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore incomplete streaming JSON; partial string extraction below handles common fields.
  }
  const fallback: Record<string, unknown> = {}
  for (const key of ['prompt', 'text', 'duration', 'aspectRatio', 'aspect_ratio', 'resolution', 'voiceId', 'voice_id', 'languageCode', 'language_code', 'outputFormat', 'output_format']) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(raw)
    if (match?.[1]) {
      try {
        fallback[key] = JSON.parse(`"${match[1]}"`)
      } catch {
        fallback[key] = match[1]
      }
    }
  }
  return fallback
}

function readString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

function readNumber(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

export function parseAspectRatioString(value?: string): { ratio: number; label: string } | undefined {
  if (!value) return undefined
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)\s*$/i.exec(value)
  if (!match) return undefined
  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined
  const ratio = Math.min(2.5, Math.max(0.5, w / h))
  return { ratio, label: `${w}:${h}` }
}

export function normalizeDurationLabel(value?: string): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed}s`
  return trimmed
}

/**
 * Extracts ordered video & audio generation calls from a turn's `ToolActivity[]`.
 * Intentionally skips `transcribe_audio` (STT produces text, not a media player).
 */
export function extractMediaToolProgress(tools: readonly ToolActivity[]): {
  videos: MediaToolProgressItem[]
  audios: MediaToolProgressItem[]
} {
  const seen = new Set<string>()
  const videos: MediaToolProgressItem[] = []
  const audios: MediaToolProgressItem[] = []

  for (const tool of tools) {
    if (!isMediaGenerationTool(tool) || tool.hidden || seen.has(tool.id)) continue
    seen.add(tool.id)
    const args = safeParseArgs(tool.args)
    const state = mapToolState(tool.state)
    const error = typeof tool.error === 'string' && tool.error.trim() ? tool.error.trim() : undefined

    if (tool.name === 'generate_video') {
      const parsedAspect = parseAspectRatioString(readString(args, 'aspectRatio', 'aspect_ratio'))
      const duration = normalizeDurationLabel(readString(args, 'duration'))
      const resolution = readString(args, 'resolution')
      const usesReferenceImage = Boolean(
        args.useLastImage === true ||
          readString(args, 'firstFramePath', 'first_frame_path') ||
          readString(args, 'lastFramePath', 'last_frame_path')
      )
      videos.push({
        id: tool.id,
        index: videos.length + 1,
        toolName: 'generate_video',
        kind: 'video',
        subtype: 'video',
        state,
        prompt: readString(args, 'prompt') ?? (usesReferenceImage ? '基于参考图生成视频' : '正在准备视频画面描述…'),
        duration,
        aspectRatio: parsedAspect?.ratio,
        aspectLabel: parsedAspect?.label,
        resolution,
        startedAt: tool.startedAt,
        durationMs: tool.durationMs,
        error,
        usesReferenceImage
      })
      continue
    }

    if (tool.name === 'generate_audio') {
      audios.push({
        id: tool.id,
        index: audios.length + 1,
        toolName: 'generate_audio',
        kind: 'audio',
        subtype: 'tts',
        state,
        prompt: readString(args, 'text') ?? '正在准备配音文本…',
        voiceId: readString(args, 'voiceId', 'voice_id'),
        languageCode: readString(args, 'languageCode', 'language_code'),
        speed: readNumber(args, 'speed'),
        startedAt: tool.startedAt,
        durationMs: tool.durationMs,
        error
      })
      continue
    }

    audios.push({
      id: tool.id,
      index: audios.length + 1,
      toolName: 'generate_music',
      kind: 'audio',
      subtype: 'music',
      state,
      prompt: readString(args, 'prompt') ?? '正在准备音乐描述…',
      duration: normalizeDurationLabel(readString(args, 'duration')),
      outputFormat: readString(args, 'outputFormat', 'output_format')?.toUpperCase(),
      startedAt: tool.startedAt,
      durationMs: tool.durationMs,
      error
    })
  }

  return { videos, audios }
}

/** Filters to unfinished / non-succeeded items, keeping visible state only when meaningful. */
export function selectPendingMediaItems(
  items: readonly MediaToolProgressItem[],
  turnRunning: boolean
): MediaToolProgressItem[] {
  return items.filter(item => {
    if (item.state === 'running') return true
    if (item.state === 'failed' || item.state === 'cancelled' || item.state === 'interrupted') return true
    // While the turn is actively streaming and a tool just finished before FinalResult arrives,
    // keep a brief neutral card only for videos/audios not yet reflected in deliverables.
    if (item.state === 'unknown') return turnRunning
    return false
  })
}

export function formatAudioMetaTag(item: MediaToolProgressItem): string {
  if (item.subtype === 'music') {
    return [item.duration, item.outputFormat ?? 'MP3'].filter(Boolean).join(' · ')
  }
  const speedText = item.speed && item.speed !== 1 ? `${item.speed}×` : undefined
  const lang = item.languageCode ? item.languageCode.toUpperCase() : undefined
  return [item.voiceId ? `音色 ${item.voiceId}` : '默认音色', lang, speedText].filter(Boolean).join(' · ')
}
