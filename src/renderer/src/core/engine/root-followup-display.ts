import type { ChatMessage } from './useChat'
import type { PendingSteer } from './steer-queue'

export interface RootFollowupDisplay {
  requestKey: string
  rootRunId: string
  message: ChatMessage
  state: 'pending'
  label: string
}

/** In-memory pending steer items are shown as queued bubbles until the
 * authoritative userMessage arrives with the matching clientMessageId. */
export function projectRootFollowupDisplay(input: {
  sessionId: string
  messages: readonly ChatMessage[]
  pending: readonly PendingSteer[]
}): RootFollowupDisplay[] {
  if (!input.pending.length) return []

  const deliveredClientIds = new Set<string>()
  let latestRunId = ''
  let latestTurnId: string | undefined
  for (const message of input.messages) {
    if (message.role === 'user' && !message.childSenderId && !message.collaborationOrigin && message.clientMessageId) {
      deliveredClientIds.add(JSON.stringify([message.runId ?? message.run?.runId, message.clientMessageId]))
    }
    if (message.run?.sessionId === input.sessionId) {
      latestRunId = message.run.runId
      latestTurnId = message.run.turnId
    } else if (message.runId) {
      latestRunId = message.runId
      latestTurnId = message.conversationId
    }
  }

  const result: RootFollowupDisplay[] = []
  for (const item of input.pending) {
    if (item.sessionId !== input.sessionId) continue
    const rootRunId = item.runId || latestRunId
    if (deliveredClientIds.has(JSON.stringify([rootRunId, item.clientMessageId])) ||
      deliveredClientIds.has(JSON.stringify([undefined, item.clientMessageId]))) continue
    result.push({
      requestKey: item.clientMessageId,
      rootRunId,
      state: 'pending',
      label: '排队中，将在本步后加入',
      message: {
        id: `steer-pending:${item.clientMessageId}`,
        clientMessageId: item.clientMessageId,
        role: 'user',
        content: item.message,
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        ...(rootRunId ? { runId: rootRunId } : {}),
        ...(latestTurnId ? { conversationId: latestTurnId } : {}),
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt: item.createdAt
      }
    })
  }
  return result.sort((left, right) => left.message.createdAt - right.message.createdAt || left.requestKey.localeCompare(right.requestKey))
}
