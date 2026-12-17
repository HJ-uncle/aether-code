import { expect, test } from 'vitest'
import { replayMessages, type EngineHistoryRow } from '../engine/chat-history'
import { applyProjectedUserMessage } from '../engine/chat-timeline'
import { sessionConversationGroups } from '../../features/conversation/conversation-turns'

const run = { runId: 'r', turnId: 't', userMessageId: 'u', assistantMessageId: 'a', sessionId: 's', createdAt: 1 } as Parameters<typeof applyProjectedUserMessage>[2]
const identity = { turnId: 't', rootRunId: 'r' }
const owner: EngineHistoryRow = { id: 'u', role: 'user', conversationId: 't', content: 'request', metadata: identity }
function steer(id: string, extra: Record<string, unknown> = {}): EngineHistoryRow {
  return { ...owner, id, content: 'same', metadata: { ...identity, rootUserMessageId: 'u', steer: true, steerSource: 'user', clientMessageId: id, ...extra } }
}

test('live duplicate events and history yield the same user and child deliveries in one turn', () => {
  const rows = [steer('1'), steer('2', { steerSource: 'subagent_send', senderParticipantId: 'child:b', recipientParticipantId: 'root:r' }), steer('3')]
  const live = [...rows, rows[1]].reduce((messages, row) => applyProjectedUserMessage(messages, row, run), replayMessages([owner]))
  for (const list of [live, replayMessages([owner, ...rows])]) {
    expect(sessionConversationGroups(list)).toHaveLength(1)
    expect(list.filter(row => row.rootFollowup).map(row => [row.clientMessageId, row.childSenderId])).toEqual([['1', undefined], ['2', 'b'], ['3', undefined]])
  }
})

test('ambiguous, foreign and inconsistent deliveries cannot become supplements', () => {
  for (const extra of [{ rootUserMessageId: 'other' }, { rootRunId: 'another' }, { clientMessageId: ' ' }, { senderParticipantId: 'child:b' },
    { steerSource: 'subagent_send', senderParticipantId: 'child:b', recipientParticipantId: 'root:x' }, { steerSource: 'unknown' }]) {
    expect(sessionConversationGroups(replayMessages([owner, steer('2', extra)]))).toHaveLength(2)
  }
})
