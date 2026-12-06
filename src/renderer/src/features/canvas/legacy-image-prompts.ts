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

export function imageToolTiming(message: ChatMessage, item: FinalResultItem): { durationMs: number; batch: boolean } | undefined {
  const receipt = imageGenerationReceipt(message, item)
  const duration = receipt?.durationMs
  if (!receipt || duration === undefined || !Number.isFinite(duration) || duration <= 0) return undefined
  const frames = objectFromJson(receipt.args)?.frames
  return { durationMs: duration, batch: Array.isArray(frames) && frames.length > 1 }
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
