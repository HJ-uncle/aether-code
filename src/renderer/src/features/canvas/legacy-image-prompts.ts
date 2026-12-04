import type { FinalResult, FinalResultItem } from '../../../../shared/final-result'
import type { ChatMessage, ToolActivity } from '../../core/engine/useChat'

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
  if (
    changes.some(
      (change) =>
        change.kind !== 'write' ||
        change.status === 'reverted' ||
        (change.sessionId !== undefined && change.sessionId !== result.sessionId) ||
        (change.runId !== undefined && change.runId !== result.runId) ||
        (change.turnId !== undefined && change.turnId !== result.turnId) ||
        (change.toolCallId !== undefined && change.toolCallId !== tool.id) ||
        change.producerChildSessionId ||
        change.producerRunId ||
        (change.newHash !== undefined && change.newHash !== 'sha256:' + item.sha256) ||
        !samePath(change.path, item.path)
    )
  )
    return false
  if (output?.path !== undefined) {
    // Some old receipts displayed a relative path; the durable change explicitly binds it to the absolute path.
    return (
      samePath(output.path, item.path) ||
      changes.some((change) => !!change.displayPath && samePath(output.path, change.displayPath))
    )
  }
  return changes.length > 0
}

/** Legacy single-image publications had no prompt field. Recover only the generating call from this very answer. */
export function legacyImagePrompt(message: ChatMessage, item: FinalResultItem): string | undefined {
  const result = message.finalResult,
    run = message.run
  if (
    message.role !== 'assistant' ||
    result?.presentation !== 'generated-image' ||
    result.items.length !== 1 ||
    item.kind !== 'image' ||
    item.imageFrame ||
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
  const published = result.items[0]
  if (
    published.kind !== 'image' ||
    published.imageFrame ||
    published.sourceImage ||
    published.assetId !== item.assetId ||
    published.id !== item.id ||
    published.sha256 !== item.sha256 ||
    published.size !== item.size ||
    !samePath(published.path, item.path) ||
    result.imageInputs?.some((input) => input.assetId === item.assetId)
  )
    return undefined
  const tools = message.tools.filter((tool) => deliveredBy(tool, result, published))
  if (tools.length !== 1) return undefined
  const args = objectFromJson(tools[0].args)
  if (args?.frames !== undefined || typeof args?.prompt !== 'string' || args.prompt.length > 32_000)
    return undefined
  return args.prompt.trim() || undefined
}
