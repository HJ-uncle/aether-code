import { expect, test } from 'vitest'
import type { ChatMessage } from '../engine/useChat'
import { sessionConversationGroups } from '../../features/conversation/conversation-turns'
import { sessionConversationCatalog, sessionNavigationTurns } from '../../features/conversation/message-nav'
import { serializeMessages } from '../../features/conversation/shared/message-export'
import { groupIntoTurns, sumUsage } from '../../features/conversation/shared/usage'
import { createSessionUsageAnchor, sessionUsageTotal } from '../../features/conversation/shared/session-usage'
import { summarizeTurnUsage } from '../../features/conversation/shared/turn-usage'

function row(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, content: id, role: 'user', thinking: '', tools: [], items: [], status: 'done', createdAt: 10,
    runId: 'root', conversationId: 'turn', ...extra }
}
const rootFollowup = { messageId: 'delivery', rootRunId: 'root', turnId: 'turn' }
const supplement = row('supplement', { rootFollowup, createdAt: 20 })
const handoff = row('handoff', { rootFollowup: { ...rootFollowup, messageId: 'delivery2' }, childSenderId: 'child:research' })
const peer = row('peer', { collaborationOrigin: { kind: 'peer', participantId: 'child:legacy', recipientParticipantId: 'root:root', body: 'peer' } })
const reply = row('reply', { role: 'assistant', usage: { totalTokens: 12 } })

test('one admission owns human and child deliveries and all distinct assistant frames', () => {
  const messages = [row('user'), reply, supplement, handoff, peer, row('final', { role: 'assistant', usage: { totalTokens: 5 } })]
  const groups = sessionConversationGroups(messages)
  const index = messages.filter(m => m.role === 'user').map(m => ({ userMessageId: m.id, preview: m.content }))
  expect(sessionNavigationTurns(groups, index, ['user']).map(turn => turn.message.id)).toEqual(['user'])
  expect(sessionConversationCatalog(groups, index).map(turn => turn.userMessageId)).toEqual(['user'])
  expect(groupIntoTurns(messages)).toMatchObject([{ tokens: 17, messages }])
  expect(sumUsage(messages)).toMatchObject({ rounds: 1, total: 17 })
  expect(sessionUsageTotal(messages)).toMatchObject({ rounds: 1, total: 17 })
  const anchor = createSessionUsageAnchor(messages, { totalTokens: 50 })
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ rounds: 1, total: 50 })
  expect(summarizeTurnUsage(messages)).toMatchObject({ tokens: 17, askedAt: 10 })
  expect(serializeMessages(messages).match(/^## .+$/gm)).toEqual([
    '## 用户', '## Agent', '## 用户补充', '## 子代理 → 主代理', '## 子代理 → 主代理', '## Agent'
  ])
})

test('orphan deliveries never disappear or attach by conversation ID alone', () => {
  for (const orphan of [supplement, handoff]) {
    const messages = [row('foreign', { runId: 'another' }), orphan, reply]
    const groups = sessionConversationGroups(messages)
    expect(sessionNavigationTurns(groups).map(turn => turn.message.id)).toEqual(['foreign', orphan.id])
    expect(sessionConversationCatalog(groups).map(turn => turn.userMessageId)).toEqual(['foreign', orphan.id])
    expect(groupIntoTurns(messages).map(turn => turn.id)).toEqual(['foreign', orphan.id])
    expect(sessionUsageTotal(messages)).toMatchObject({ rounds: 2, total: 12 })
  }
})
