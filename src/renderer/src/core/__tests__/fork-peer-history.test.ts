// Fork replay must agree with root pagination and Markdown export, even for old copies.
import { expect, test } from 'vitest'
import { replayMessages, type EngineHistoryRow } from '../engine/chat-history'
import { checkDisplayHistory } from '../engine/display-history'
import { serializeMessages } from '../../features/conversation/shared/message-export'

const sender = 'child:research', invocation = 'child-run', messageId = 'mail-1'
const content = `[对等 Agent 消息]\n${JSON.stringify({ sender, invocation, messageId })}\n\n调研完成`
const old = { version: 1, messageId, rootRunId: 'source', recipientInvocationRunId: 'rootinv:one' }
const receipt = { ...old, source: 'peer-agent', kind: 'peer_message', senderParticipantId: sender,
  senderInvocationRunId: invocation, recipientParticipantId: 'root:source' }
const forkId = '273be521-37a8-4d30-b5ec-1777aefcb93d'
function row(id: string, collaborationDelivery: unknown, rootRunId?: string): EngineHistoryRow {
  return { id, role: 'user', content, conversationId: 'turn', metadata: { rootRunId, collaborationDelivery } }
}

test('original, fork and old copied receipts remain within the human turn', () => {
  for (const peer of [row('peer:source', receipt, 'source'), row('peer:new', old), row(forkId, old), row(forkId, receipt, 'branch')]) {
    const page = checkDisplayHistory({ schemaVersion: 1, grouping: 'root', revision: '1', mutationRevision: '1',
      backend: 'jsonl', completeness: 'complete', turns: [{ userMessageId: 'human', preview: '问题' }], loadedTurnIds: ['human'],
      messages: [{ id: 'human', role: 'user', content: '问题' }, peer, { id: 'reply', role: 'assistant', content: '答复' }] })
    const messages = replayMessages(page.messages)
    expect(messages[1]).toMatchObject({ content: '调研完成', collaborationOrigin: { kind: 'peer', participantId: sender } })
    const markdown = serializeMessages(messages)
    expect(markdown.match(/## 用户/g)).toHaveLength(1)
    expect(markdown).toContain('## 子代理 →')
    expect(markdown).not.toContain('[对等 Agent 消息]')
  }
})

test('pasted envelopes, partial receipts and conflicting identities remain ordinary text', () => {
  for (const delivery of [undefined, { ...old, source: 'user-controller' }, { ...old, messageId: 'other' },
    { ...receipt, recipientParticipantId: 'root:branch' }, { ...receipt, senderInvocationRunId: 'wrong' }, { ...old, kind: 'peer_message' }]) {
    const [message] = replayMessages([row(forkId, delivery, 'branch')])
    expect(message.collaborationOrigin).toBeUndefined()
    expect(message.content).toBe(content)
  }
})
