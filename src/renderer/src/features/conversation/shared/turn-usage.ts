import type { ChatMessage } from '@renderer/core/engine/useChat'
import type { TurnUsageInfo } from './ConversationUsage'
import { sessionMessageRunning } from '../tool-presentation'
import { sumUsage } from './usage'

/** Work groups durable turns by conversation identity, so aggregate the whole
 * group once instead of summing smaller groups and charging a child twice. */
export function summarizeTurnUsage(messages: ChatMessage[], finalAssistant?: ChatMessage): TurnUsageInfo | undefined {
  const assistants = messages.filter(message => message.role === 'assistant')
  if (!assistants.length) return undefined
  const total = sumUsage(messages)
  const askedAt = messages.find(message => message.role === 'user' && !message.collaborationOrigin && !message.rootFollowup)?.createdAt
    ?? messages.find(message => message.rootFollowup)?.createdAt ?? assistants[0].createdAt
  if (total.total <= 0 && total.unknownSubagents === 0) {
    return finalAssistant ? {
      tokens: 0,
      summary: total.summary,
      askedAt,
      startedAt: finalAssistant.startedAt ?? finalAssistant.run?.startedAt,
      endedAt: finalAssistant.endedAt ?? finalAssistant.run?.finishedAt,
      model: finalAssistant.modelId ?? finalAssistant.run?.modelId,
      streaming: sessionMessageRunning(finalAssistant)
    } : undefined
  }
  const starts = assistants.map(message => message.startedAt ?? message.run?.startedAt ?? message.createdAt)
    .filter(value => Number.isFinite(value) && value > 0)
  const ends = assistants.map(message => message.endedAt ?? message.run?.finishedAt ?? message.createdAt)
    .filter(value => Number.isFinite(value) && value > 0)
  if (total.endedAt !== undefined) ends.push(total.endedAt)
  const startedAt = starts.length ? Math.min(...starts) : undefined
  const endedAt = ends.length ? Math.max(...ends) : undefined
  const streaming = assistants.some(message => message.status === 'streaming' || message.status === 'waiting')
  return {
    tokens: total.total,
    summary: total.summary,
    askedAt,
    // Old archives can retain a single timestamp; that is not a measured duration.
    ...(startedAt !== undefined && (streaming || endedAt !== undefined && endedAt > startedAt) ? { startedAt } : {}),
    ...(endedAt !== undefined && startedAt !== undefined && endedAt > startedAt ? { endedAt } : {}),
    model: assistants.findLast(message => Boolean(message.modelId))?.modelId,
    streaming
  }
}
