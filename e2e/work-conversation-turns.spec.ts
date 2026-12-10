/** Pure Work turn grouping: segmented assistant progress/tools share one process,
 * while the last assistant retains final identity and partial archives keep all source rows intact. */
import { expect, test } from '@playwright/test'
import type { ChatMessage, ToolActivity } from '../src/renderer/src/core/engine/useChat'
import { sessionConversationComplete, sessionConversationEntries, sessionConversationGroups, sessionMissingDisplayTurns } from '../src/renderer/src/features/conversation/conversation-turns'

const tool: ToolActivity = { id: 'read-input', name: 'read_file', args: '{"path":"input.txt"}', result: 'input contents', state: 'done' }
function message(id: string, role: ChatMessage['role'], text: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, content: text, thinking: '', tools: [], items: text ? [{ kind: 'content', text }] : [],
    status: 'done', createdAt: 10, runId: 'root', conversationId: 'turn', ...overrides }
}
const admission = () => message('user', 'user', '核对输入并给出结论')
const progress = () => message('progress', 'assistant', '先检查输入。')
const operation = () => message('operation', 'assistant', '', { tools: [tool], items: [{ kind: 'tool', id: tool.id }] })
const followup = () => message('supplement', 'user', '补充：请列出依据。', {
  rootFollowup: { messageId: 'delivery', rootRunId: 'root', turnId: 'turn' }
})

test('ordinary assistant iterations share the complete ordered timeline and exact last-assistant identity', () => {
  const last = message('final', 'assistant', '核对完成。', {
    finalResult: { schemaVersion: 1, runId: 'root', turnId: 'turn', sessionId: 'task', assistantMessageId: 'final',
      text: '核对完成。', items: [], publishedAt: 20 }
  })
  const messages = [admission(), progress(), operation(), last], original = structuredClone(messages)
  const group = sessionConversationGroups(messages)[0], entries = sessionConversationEntries(group)
  expect(entries).toHaveLength(2)
  expect(entries[0].message).toBe(messages[0])
  expect(entries[1].message).toBe(last)
  expect(entries[1].message.finalResult).toBe(last.finalResult)
  expect(entries[1].message.content).toBe('核对完成。')
  expect(entries[1].key).toBe(`${group.id}:assistant`)
  expect(entries[1].processKey).toBe(group.id)
  expect(entries[1].segments).toEqual([
    { kind: 'content', key: 'user:assistant:0:content:0', text: '先检查输入。' },
    { kind: 'tools', key: 'user:assistant:1:tool:read-input', tools: [tool] },
    { kind: 'content', key: 'user:assistant:2:content:0', text: '核对完成。' }
  ])
  expect(messages).toEqual(original)
})

test('a single assistant keeps the original entry shape and process key', () => {
  const messages = [admission(), message('one', 'assistant', '直接答复。')]
  const group = sessionConversationGroups(messages)[0], entries = sessionConversationEntries(group)
  expect(entries).toEqual([
    { key: 'user', message: messages[0], segments: undefined },
    { key: `${group.id}:assistant`, message: messages[1], processKey: group.id,
      segments: [{ kind: 'content', key: 'user:assistant:0:content:0', text: '直接答复。' }] }
  ])
})

test('supplement messages remain chronological inside the shared process without rewriting original rows', () => {
  const supplement = followup(), last = message('final', 'assistant', '依据已补充。')
  const messages = [admission(), progress(), supplement, operation(), last], original = structuredClone(messages)
  const entries = sessionConversationEntries(sessionConversationGroups(messages)[0])
  expect(entries.map(entry => entry.message.id)).toEqual(['user', 'final'])
  expect(entries[1].segments?.map(segment => segment.kind)).toEqual(['content', 'followup', 'tools', 'content'])
  expect(entries[1].segments?.[1]).toEqual({ kind: 'followup', key: supplement.id, message: supplement })
  expect(entries[1].segments?.map(segment => segment.key)).toEqual([
    'user:assistant:0:content:0', 'supplement', 'supplement:assistant:0:tool:read-input', 'supplement:assistant:1:content:0'
  ])
  expect(messages).toEqual(original)
})

test('partial archives share their known turn without inventing an admission or repeating an orphan supplement', () => {
  for (const messages of [[progress(), operation()], [followup(), progress(), operation()]]) {
    const original = structuredClone(messages), group = sessionConversationGroups(messages)[0]
    const entries = sessionConversationEntries(group)
    const orphanSupplement = messages.find(item => item.role === 'user')
    expect(entries.map(entry => entry.message.id)).toEqual(orphanSupplement ? [orphanSupplement.id, 'operation'] : ['operation'])
    expect(entries.at(-1)?.message).toBe(messages.at(-1))
    expect(entries.at(-1)?.segments?.map(segment => segment.kind)).toEqual(['content', 'tools'])
    expect(entries.at(-1)?.segments?.[0]).toMatchObject({ kind: 'content', text: '先检查输入。' })
    expect(entries.at(-1)?.segments?.[1]).toMatchObject({ kind: 'tools', tools: [tool] })
    expect(entries.at(-1)?.processKey).toBe(group.id)
    if (orphanSupplement) expect(entries[0].message).toBe(orphanSupplement)
    expect(messages).toEqual(original)
  }
})

test('each root keeps its own admission and final owner across adjacent conversation turns', () => {
  const nextUser = message('next-user', 'user', '另一项任务', { runId: 'next-root', conversationId: 'next-turn' })
  const nextAnswer = message('next-answer', 'assistant', '另一项结论', { runId: 'next-root', conversationId: 'next-turn' })
  const groups = sessionConversationGroups([admission(), progress(), operation(), nextUser, nextAnswer])
  expect(groups).toHaveLength(2)
  expect(sessionConversationEntries(groups[0]).map(entry => entry.message.id)).toEqual(['user', 'operation'])
  expect(sessionConversationEntries(groups[1]).map(entry => entry.message.id)).toEqual(['next-user', 'next-answer'])
  const partial = sessionConversationGroups([progress(), operation(), nextAnswer])
  expect(partial).toHaveLength(2)
  expect(sessionConversationEntries(partial[0]).map(entry => entry.message.id)).toEqual(['operation'])
  expect(sessionConversationEntries(partial[1]).map(entry => entry.message.id)).toEqual(['next-answer'])
})

test('peer handoffs stay inside their owner process without creating a user admission', () => {
  const handoff = message('peer:mail', 'user', '{"type":"subagent_question","question":"请主代理补读目录"}', {
    collaborationOrigin: { kind: 'peer', participantId: 'child:research', recipientParticipantId: 'root:root', body: '{"type":"subagent_question","question":"请主代理补读目录"}' }
  })
  const messages = [admission(), progress(), handoff, operation()], original = structuredClone(messages)
  const groups = sessionConversationGroups(messages)
  expect(groups).toHaveLength(1)
  const entries = sessionConversationEntries(groups[0])
  expect(entries.map(entry => entry.message.id)).toEqual(['user', 'operation'])
  expect(entries[1].segments?.map(segment => segment.kind)).toEqual(['content', 'followup', 'tools'])
  expect(entries[1].segments?.[1]).toEqual({ kind: 'followup', key: handoff.id, message: handoff })
  expect(messages).toEqual(original)
  const foreign = message('peer:foreign', 'user', '另一个任务的转交', { runId: 'foreign-root', conversationId: 'foreign-turn', collaborationOrigin: handoff.collaborationOrigin })
  const separate = sessionConversationGroups([...messages, foreign])
  expect(separate).toHaveLength(2)
  expect(separate[1].messages).toEqual([foreign])
})

test('unfinished turns retain last-assistant status and waiting user-only rows stay visible', () => {
  for (const status of ['streaming', 'waiting', 'error', 'aborted', 'interrupted'] as const) {
    const last = message('active-tail', 'assistant', '当前说明', { status })
    const entries = sessionConversationEntries(sessionConversationGroups([admission(), progress(), operation(), last])[0])
    expect(entries[1].message).toBe(last)
    expect(entries[1].message.status).toBe(status)
    expect(entries[1].segments?.map(segment => segment.kind)).toEqual(['content', 'tools', 'content'])
  }
  const messages = [admission(), followup()]
  expect(sessionConversationEntries(sessionConversationGroups(messages)[0]).map(entry => entry.message)).toEqual(messages)
})

test('streaming reuses completed groups and timelines, but a real update invalidates only its own group', () => {
  const nextUser = message('next-user', 'user', '另一项任务', { runId: 'next-root', conversationId: 'next-turn' })
  const tail = message('tail', 'assistant', '正在生成', { runId: 'next-root', conversationId: 'next-turn', status: 'streaming' })
  const messages = [admission(), operation(), nextUser, tail]
  const before = sessionConversationGroups(messages)
  const oldEntries = sessionConversationEntries(before[0])
  const tailEntries = sessionConversationEntries(before[1])
  const updatedTail = { ...tail, content: '正在生成新文本', items: [{ kind: 'content' as const, text: '正在生成新文本' }] }
  const after = sessionConversationGroups([...messages.slice(0, -1), updatedTail], before)
  expect(after[0]).toBe(before[0])
  expect(sessionConversationEntries(after[0])).toBe(oldEntries)
  expect(after[1]).not.toBe(before[1])
  expect(sessionConversationEntries(after[1])).not.toBe(tailEntries)
  expect(sessionConversationEntries(after[1])[1].segments?.[0]).toMatchObject({ text: '正在生成新文本' })
  expect(sessionConversationGroups(after.flatMap(group => group.messages), after)).toBe(after)

  const updatedTool = { ...messages[1], tools: [{ ...tool, result: 'updated receipt' }] }
  const withReceipt = sessionConversationGroups([messages[0], updatedTool, nextUser, updatedTail], after)
  expect(sessionConversationEntries(withReceipt[0])).not.toBe(oldEntries)
  expect(withReceipt[1]).toBe(after[1])
  expect(sessionConversationEntries(withReceipt[0])[1].segments?.[0]).toMatchObject({ tools: [{ result: 'updated receipt' }] })
})

test('indexed completeness includes legacy supplements, but not unrelated or unindexed turns', () => {
  const [group, optimistic] = sessionConversationGroups([admission(), progress(), message('new-user', 'user', 'New', { conversationId: 'new-turn' })])
  const index = [{ userMessageId: 'user', conversationId: 'turn', preview: '' },
    { userMessageId: 'supplement', conversationId: 'turn', preview: '' },
    { userMessageId: 'unrelated', conversationId: 'other', preview: '' }]
  expect(sessionConversationComplete(group, sessionMissingDisplayTurns(index, ['user']))).toBe(false)
  expect(sessionConversationComplete(group, sessionMissingDisplayTurns(index, ['user', 'supplement']))).toBe(true)
  expect(sessionConversationComplete(optimistic, sessionMissingDisplayTurns(index, []))).toBe(true)
  const withoutConversationId = [{ userMessageId: 'user', preview: '' }]
  expect(sessionConversationComplete(group, sessionMissingDisplayTurns(withoutConversationId, []))).toBe(false)
})
