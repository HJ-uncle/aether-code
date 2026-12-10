import { isGeneratedImageOutput, type FinalResult, type FinalResultItem } from '../../../../shared/final-result'
import type { RootRun } from '../../../../shared/root-run'
import type { ChatMessage, ToolActivity } from '../../core/engine/useChat'
import { asUsageFrame, sumUsage } from '../conversation/shared/usage'

function objectFromJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

// Only the actual output path identifies the picture. A filename, prompt or content hash may be shared by unrelated pictures.
function samePath(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a || !b) return false
  if (a === b) return true
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(b)
  return windows && a.replaceAll('\\', '/') === b.replaceAll('\\', '/')
}

function deliveredBy(tool: ToolActivity, result: FinalResult, item: FinalResultItem): boolean {
  if (
    tool.name !== 'generate_image' ||
    tool.state !== 'done' ||
    tool.error ||
    tool.metadata?.success === false
  )
    return false
  const output = objectFromJson(tool.result)
  const changes = [...(tool.change ? [tool.change] : []), ...(tool.changes ?? [])]
  const matches = changes.filter((change) =>
    change.kind === 'write' && change.status !== 'reverted' &&
    (change.sessionId === undefined || change.sessionId === result.sessionId) &&
    (change.runId === undefined || change.runId === result.runId) &&
    (change.turnId === undefined || change.turnId === result.turnId) &&
    (change.toolCallId === undefined || change.toolCallId === tool.id) &&
    !change.producerChildSessionId && !change.producerRunId &&
    (change.newHash === undefined || change.newHash === 'sha256:' + item.sha256.replace(/^sha256:/i, '')) &&
    samePath(change.path, item.path)
  )
  if (item.imageFrame) {
    if (changes.some(change => samePath(change.path, item.path) && !matches.includes(change))) return false
  } else if (changes.length !== matches.length) return false
  if (item.imageFrame && matches.length) return true
  if (output?.path !== undefined) {
    // Some old receipts displayed a relative path; the durable change explicitly binds it to the absolute path.
    return (
      samePath(output.path, item.path) ||
      matches.some((change) => !!change.displayPath && samePath(output.path, change.displayPath))
    )
  }
  return matches.length > 0
}

function imageGenerationReceipt(message: ChatMessage, item: FinalResultItem): ToolActivity | undefined {
  const result = message.finalResult,
    run = message.run
  if (
    message.role !== 'assistant' ||
    result?.presentation !== 'generated-image' ||
    item.kind !== 'image' ||
    item.sourceImage ||
    message.id !== result.assistantMessageId ||
    (message.runId ?? run?.runId) !== result.runId ||
    (message.conversationId ?? run?.turnId) !== result.turnId ||
    (run &&
      (run.sessionId !== result.sessionId ||
        run.runId !== result.runId ||
        run.turnId !== result.turnId ||
        run.assistantMessageId !== message.id ||
        (run.attemptId !== undefined &&
          message.attemptId !== undefined &&
          run.attemptId !== message.attemptId)))
  )
    return undefined
  const published = result.items.find(entry => entry.kind === 'image' && !entry.sourceImage &&
    entry.assetId === item.assetId && entry.id === item.id && entry.sha256 === item.sha256 && entry.size === item.size &&
    entry.imageFrame?.index === item.imageFrame?.index && samePath(entry.path, item.path))
  if (!published || !isGeneratedImageOutput(result, published) ||
    (!published.imageFrame && result.items.length !== 1) || result.imageInputs?.some(input => input.assetId === item.assetId)) return undefined
  const tools = message.tools.filter(tool => deliveredBy(tool, result, published))
  return tools.length === 1 ? tools[0] : undefined
}

export function imageToolTiming(message: ChatMessage, item: FinalResultItem): { durationMs: number; frameDurationMs?: number; batch: boolean } | undefined {
  const receipt = imageGenerationReceipt(message, item)
  const duration = receipt?.durationMs
  if (!receipt || duration === undefined || !Number.isFinite(duration) || duration <= 0) return undefined
  const frames = objectFromJson(receipt.args)?.frames
  return { durationMs: duration, ...(item.imageFrame?.durationMs !== undefined ? { frameDurationMs: item.imageFrame.durationMs } : {}), batch: Array.isArray(frames) && frames.length > 1 }
}

export function imageTurnDetails(messages: readonly ChatMessage[], result: FinalResult): {
  durationMs?: number; tokens?: number; partialTokens: boolean
} {
  const group = messages.filter(message => message.role === 'assistant' &&
    (message.conversationId ?? message.run?.turnId) === result.turnId &&
    (message.runId ?? message.run?.runId) === result.runId &&
    (!message.run || (message.run.sessionId === result.sessionId && message.run.turnId === result.turnId && message.run.runId === result.runId)))
  const latest = group.reduce<RootRun | undefined>((run, { run: candidate }) =>
    candidate && (!run || candidate.version > run.version) ? candidate : run, undefined)
  const hasCount = (message: ChatMessage): boolean => {
    const usage = asUsageFrame(message.usage)
    return Boolean(usage && (typeof usage.totalTokens === 'number' && usage.totalTokens >= 0 ||
      typeof usage.promptTokens === 'number' && usage.promptTokens >= 0 &&
      typeof usage.completionTokens === 'number' && usage.completionTokens >= 0))
  }
  const total = sumUsage(group)
  const active = latest ? latest.status === 'running' || latest.status === 'waiting' :
    group.some(message => message.status === 'streaming' || message.status === 'waiting')
  const validTime = (value: number | undefined): value is number =>
    value !== undefined && Number.isFinite(value) && value > 0
  const spans = group.flatMap(({ startedAt, endedAt }) =>
    validTime(startedAt) && validTime(endedAt) && endedAt >= startedAt ? [{ startedAt, endedAt }] : [])
  const completeSpans = spans.length > 0 && spans.length === group.length
  const startedAt = latest ? latest.startedAt : completeSpans ? Math.min(...spans.map(span => span.startedAt)) : undefined
  const endedAt = latest ? latest.finishedAt : completeSpans ? Math.max(...spans.map(span => span.endedAt)) : undefined
  return {
    durationMs: !active && validTime(startedAt) && validTime(endedAt) && endedAt >= startedAt ? endedAt - startedAt : undefined,
    tokens: total.total > 0 || group.some(hasCount) ? total.total : undefined,
    partialTokens: active || total.unknownSubagents > 0 || group.some(message => !hasCount(message))
  }
}

export interface CanvasModelCatalogEntry {
  id: string
  modelId: string
  displayName?: string | null
  imageHostModel?: string | null
}

function formatImageModelDisplay(
  modelId: string,
  displayName?: string | null,
  imageHostModel?: string | null
): { label: string; title?: string } {
  const cleanId = modelId.trim()
  const cleanName = displayName?.trim()
  const cleanHost = imageHostModel?.trim()
  const label = cleanName || cleanId
  const parts: string[] = []
  if (cleanName && cleanName !== cleanId) parts.push(`模型 ID：${cleanId}`)
  else if (cleanHost) parts.push(`模型 ID：${cleanId}`)
  if (cleanHost) parts.push(`宿主模型：${cleanHost}`)
  return { label, ...(parts.length ? { title: parts.join(' · ') } : {}) }
}

/** Resolve the actual image model for a generated image, preferring persisted FinalResult metadata and falling back safely for legacy runs. */
export function imageUsedModel(
  result: FinalResult,
  messages: readonly ChatMessage[],
  models: readonly CanvasModelCatalogEntry[] = []
): { label: string; title?: string } | undefined {
  if (result.imageModel?.modelId?.trim()) {
    return formatImageModelDisplay(
      result.imageModel.modelId,
      result.imageModel.displayName,
      result.imageModel.imageHostModel
    )
  }
  const group = messages.filter(message => message.role === 'assistant' &&
    (message.conversationId ?? message.run?.turnId) === result.turnId &&
    (message.runId ?? message.run?.runId) === result.runId &&
    (!message.run || (message.run.sessionId === result.sessionId && message.run.turnId === result.turnId && message.run.runId === result.runId)))
  const answer = group.find(message => message.id === result.assistantMessageId) ?? group.at(-1)
  const latest = group.reduce<RootRun | undefined>((run, { run: candidate }) =>
    candidate && (!run || candidate.version > run.version) ? candidate : run, undefined)
  const req = latest?.requestConfig
  if (req?.imageGenerationModelRef) {
    // Delegated run: strictly match by connection ID so a same-slug chat model is never reported as the image model.
    const matched = models.find(item => item.id === req.imageGenerationModelRef)
    return matched ? formatImageModelDisplay(matched.modelId, matched.displayName, matched.imageHostModel) : undefined
  }
  if (req?.modelKind === 'image') {
    const matched = latest?.modelId ? models.find(item => item.id === latest.modelId) : undefined
    if (matched) return formatImageModelDisplay(matched.modelId, matched.displayName, matched.imageHostModel)
    const fallbackId = latest?.actualModelId?.trim() || answer?.modelId?.trim() || latest?.modelId?.trim()
    return fallbackId ? formatImageModelDisplay(fallbackId) : undefined
  }
  return undefined
}

/** Legacy single-image publications had no prompt field. Recover it only from the generating call. */
export function legacyImagePrompt(message: ChatMessage, item: FinalResultItem): string | undefined {
  if (item.imageFrame) return undefined
  const tool = imageGenerationReceipt(message, item)
  const args = tool && objectFromJson(tool.args)
  if (args?.frames !== undefined || typeof args?.prompt !== 'string' || args.prompt.length > 32_000)
    return undefined
  return args.prompt.trim() || undefined
}

export interface MediaReceiptMetadata {
  prompt?: string
  model?: { label: string; title?: string }
  operation?: string
  toolDurationMs?: number
  params?: Record<string, unknown>
}

export type CanvasMediaToolState = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface CanvasMediaTool {
  runId: string
  turnId: string
  toolCallId: string
  mediaKind: 'video' | 'audio'
  state: CanvasMediaToolState
  prompt?: string
  error?: string
  receipt: ToolActivity
}

const mediaToolNames = {
  video: new Set(['generate_video', 'create_video', 'video_generation']),
  audio: new Set(['generate_audio', 'generate_music', 'text_to_speech', 'generate_speech', 'audio_generation'])
}
const mediaToolSucceeded = (tool: ToolActivity): boolean => tool.state === 'done' && !tool.error && tool.metadata?.success !== false

export interface CanvasMediaSyncMeta {
  /** Non-empty only when at least one chat video tool has produced a durable jobId. */
  videoReferenceKey: string
  /** Changes only when any chat media tool (video/audio) is added, removed, or changes state/output. */
  mediaToolsKey: string
  hasMediaTools: boolean
}

/** Lightweight single-pass fingerprint so streaming text deltas do not re-fetch media jobs or re-parse tool payloads. */
export function canvasMediaSyncMeta(messages: readonly ChatMessage[], sessionId: string): CanvasMediaSyncMeta {
  let videoParts: string[] | null = null
  let toolParts: string[] | null = null
  for (const message of messages) {
    if (message.role !== 'assistant' || (message.run?.sessionId && message.run.sessionId !== sessionId)) continue
    if (!message.tools.length) continue
    const runId = message.runId ?? message.run?.runId
    const turnId = message.conversationId ?? message.run?.turnId
    if (!runId || !turnId || (message.run && (message.run.runId !== runId || message.run.turnId !== turnId))) continue
    const runStatus = message.run?.status ?? ''
    const runError = typeof message.run?.error === 'string' ? message.run.error : message.run?.error?.message ?? ''
    for (const tool of message.tools) {
      if (tool.subagent || tool.subagentRef || tool.hidden) continue
      const isVideo = mediaToolNames.video.has(tool.name)
      if (!isVideo && !mediaToolNames.audio.has(tool.name)) continue
      if (!toolParts) toolParts = []
      toolParts.push([
        runId,
        turnId,
        tool.id,
        tool.name,
        tool.state,
        tool.error ?? '',
        String(tool.metadata?.success ?? ''),
        runStatus,
        runError,
        tool.args,
        tool.result,
        tool.change?.path ?? '',
        String(tool.changes?.length ?? 0)
      ].join('\u001f'))
      if (isVideo && tool.result && tool.result.includes('jobId')) {
        const output = objectFromJson(tool.result)
        if (typeof output?.jobId === 'string' && output.jobId) {
          if (!videoParts) videoParts = []
          videoParts.push(`${runId}\u001f${tool.id}\u001f${output.jobId}`)
        }
      }
    }
  }
  return {
    videoReferenceKey: videoParts ? videoParts.join('\u001e') : '',
    mediaToolsKey: toolParts ? toolParts.join('\u001e') : '',
    hasMediaTools: toolParts !== null
  }
}

/** Ordinary chat tools only: child work and the separate media workflow have their own ownership. */
export function canvasMediaTools(messages: readonly ChatMessage[], sessionId: string): CanvasMediaTool[] {
  const result: CanvasMediaTool[] = []
  for (const message of messages) {
    if (message.role !== 'assistant' || message.run?.sessionId && message.run.sessionId !== sessionId) continue
    const runId = message.runId ?? message.run?.runId, turnId = message.conversationId ?? message.run?.turnId
    if (!runId || !turnId || message.run && (message.run.runId !== runId || message.run.turnId !== turnId)) continue
    for (const tool of message.tools) {
      if (tool.subagent || tool.subagentRef || tool.hidden) continue
      const mediaKind = mediaToolNames.video.has(tool.name) ? 'video' : mediaToolNames.audio.has(tool.name) ? 'audio' : undefined
      if (!mediaKind) continue
      let state: CanvasMediaToolState = mediaToolSucceeded(tool) ? 'succeeded' : tool.state === 'cancelled' ? 'cancelled'
        : tool.state === 'interrupted' ? 'interrupted' : tool.state === 'error' || tool.state === 'unknown' ? 'failed' : 'running'
      if (state === 'running' || state === 'succeeded') {
        if (message.run?.status === 'cancelled') state = 'cancelled'
        else if (message.run?.status === 'interrupted') state = 'interrupted'
        else if (message.run?.status === 'failed' || message.run?.status === 'succeeded') state = 'failed'
      }
      const args = objectFromJson(tool.args)
      const rawPrompt = mediaKind === 'audio'
        ? (typeof args?.text === 'string' ? args.text : typeof args?.prompt === 'string' ? args.prompt : typeof args?.script === 'string' ? args.script : undefined)
        : (typeof args?.prompt === 'string' ? args.prompt : undefined)
      const prompt = rawPrompt && rawPrompt.length <= 32_000 ? rawPrompt.trim() || undefined : undefined
      const runError = typeof message.run?.error === 'string' ? message.run.error : message.run?.error?.message
      const error = state === 'failed' || state === 'interrupted'
        ? tool.error || (mediaToolSucceeded(tool) ? '工具已结束，未收到已发布媒体。' : tool.result) || runError || '媒体生成未完成。'
        : state === 'cancelled' ? '媒体生成已停止。' : undefined
      result.push({ runId, turnId, toolCallId: tool.id, mediaKind, state, receipt: tool, ...(prompt ? { prompt } : {}), ...(error ? { error } : {}) })
    }
  }
  return result
}

/** A missing receipt can only fall back to an unambiguous, successful call in this run. */
export function mediaPublicationToolCallId(tools: readonly CanvasMediaTool[], result: FinalResult, item: FinalResultItem): string | undefined {
  if (item.toolCallId) return tools.some(tool => tool.runId === result.runId && tool.turnId === result.turnId && tool.toolCallId === item.toolCallId)
    ? item.toolCallId : undefined
  const candidates = tools.filter(tool => tool.runId === result.runId && tool.turnId === result.turnId &&
    (tool.receipt.state === 'running' || mediaToolSucceeded(tool.receipt)) && (publishedMediaKindOf(item) === tool.mediaKind))
  const exact = candidates.filter(tool => {
    const source = tool.receipt
    const output = source && objectFromJson(source.result)
    if (item.mediaJobId && output?.jobId === item.mediaJobId) return true
    if (item.mediaAssetId && (output?.assetId === item.mediaAssetId || output?.mediaAssetId === item.mediaAssetId)) return true
    if (output?.path && samePath(output.path, item.path)) return true
    return !!source && [...(source.change ? [source.change] : []), ...(source.changes ?? [])]
      .some(change => change.kind === 'write' && change.status !== 'reverted' && samePath(change.path, item.path))
  })
  if (exact.length === 1) return exact[0].toolCallId
  return exact.length || candidates.length !== 1 ? undefined : candidates[0].toolCallId
}

function publishedMediaKindOf(item: FinalResultItem): 'video' | 'audio' | undefined {
  return item.mimeType.startsWith('video/') ? 'video' : item.mimeType.startsWith('audio/') ? 'audio' : undefined
}

function findMediaToolReceipt(
  messages: readonly ChatMessage[],
  result: FinalResult,
  item: FinalResultItem,
  mediaKind: 'video' | 'audio'
): { tool?: ToolActivity; latestRun?: RootRun } {
  const group = messages.filter(message => message.role === 'assistant' &&
    (message.conversationId ?? message.run?.turnId) === result.turnId &&
    (message.runId ?? message.run?.runId) === result.runId &&
    (!message.run || (message.run.sessionId === result.sessionId && message.run.turnId === result.turnId && message.run.runId === result.runId)))
  const latestRun = group.reduce<RootRun | undefined>((run, { run: candidate }) =>
    candidate && (!run || candidate.version > run.version) ? candidate : run, undefined)
  const expectedNames = mediaKind === 'video'
    ? new Set(['generate_video', 'create_video', 'video_generation'])
    : new Set(['generate_audio', 'generate_music', 'text_to_speech', 'generate_speech', 'audio_generation'])
  const allTools = group.flatMap(m => m.tools)
  const exact = allTools.find(tool => {
    if (tool.state !== 'done' || tool.error || tool.metadata?.success === false) return false
    const out = objectFromJson(tool.result)
    if (item.mediaJobId && out?.jobId === item.mediaJobId) return true
    if (item.mediaAssetId && (out?.assetId === item.mediaAssetId || out?.mediaAssetId === item.mediaAssetId)) return true
    if (out?.path && samePath(out.path, item.path)) return true
    const changes = [...(tool.change ? [tool.change] : []), ...(tool.changes ?? [])]
    if (changes.some(c => c.kind === 'write' && c.status !== 'reverted' && samePath(c.path, item.path))) return true
    return false
  })
  if (exact) return { tool: exact, latestRun }
  const byName = allTools.filter(tool =>
    expectedNames.has(tool.name) && tool.state === 'done' && !tool.error && tool.metadata?.success !== false
  )
  return { tool: byName.length === 1 ? byName[0] : undefined, latestRun }
}

/** Extract prompt, model, operation and timing metadata for a published video/audio item from turn history. */
export function mediaReceiptDetails(
  messages: readonly ChatMessage[],
  result: FinalResult,
  item: FinalResultItem,
  mediaKind: 'video' | 'audio',
  models: readonly CanvasModelCatalogEntry[] = []
): MediaReceiptMetadata {
  const { tool, latestRun } = findMediaToolReceipt(messages, result, item, mediaKind)
  const args = tool ? objectFromJson(tool.args) : undefined
  const out = tool ? objectFromJson(tool.result) : undefined
  const rawPrompt = mediaKind === 'audio'
    ? (typeof args?.text === 'string' ? args.text : typeof args?.prompt === 'string' ? args.prompt : typeof args?.script === 'string' ? args.script : undefined)
    : (typeof args?.prompt === 'string' ? args.prompt : undefined)
  const prompt = rawPrompt && rawPrompt.length <= 32_000 ? rawPrompt.trim() || undefined : undefined

  const req = latestRun?.requestConfig
  const refId = mediaKind === 'video'
    ? req?.videoGenerationModelRef
    : tool?.name === 'generate_music'
      ? (req?.audioMusicModelRef ?? req?.audioTtsModelRef)
      : (req?.audioTtsModelRef ?? req?.audioMusicModelRef)
  let model: { label: string; title?: string } | undefined
  if (refId) {
    const matched = models.find(m => m.id === refId)
    if (matched) model = formatImageModelDisplay(matched.modelId, matched.displayName, matched.imageHostModel)
  }
  if (!model && typeof out?.modelId === 'string' && out.modelId.trim()) {
    const matched = models.find(m => m.id === out.modelRecordId || m.modelId === out.modelId)
    model = matched
      ? formatImageModelDisplay(matched.modelId, matched.displayName, matched.imageHostModel)
      : formatImageModelDisplay(out.modelId)
  }

  const operation = typeof args?.operation === 'string'
    ? args.operation
    : typeof out?.operation === 'string'
      ? out.operation
      : undefined
  const toolDurationMs = tool?.durationMs && Number.isFinite(tool.durationMs) && tool.durationMs > 0
    ? tool.durationMs
    : undefined

  const params: Record<string, unknown> = {}
  if (args) {
    for (const key of ['duration', 'durationSec', 'aspect_ratio', 'aspectRatio', 'resolution', 'voice_id', 'voiceId', 'output_format', 'language_code', 'speed', 'generate_audio', 'seed']) {
      if (args[key] !== undefined && args[key] !== '') params[key] = args[key]
    }
  }

  return {
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
    ...(operation ? { operation } : {}),
    ...(toolDurationMs ? { toolDurationMs } : {}),
    ...(Object.keys(params).length ? { params } : {})
  }
}
