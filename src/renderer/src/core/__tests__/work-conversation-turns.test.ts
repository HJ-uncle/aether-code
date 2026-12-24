/** Pure Work turn grouping: segmented assistant progress/tools share one process,
 * while the last assistant retains final identity and partial archives keep all source rows intact. */
import { expect, test } from 'vitest'
import type { EngineFileChange } from '@shared/ipc'
import type { ChatMessage, ToolActivity } from '../engine/useChat'
import { collectTurnFileChanges } from '../engine/tool-file-changes'
import { replaceLastAssistantSegments, sessionConversationComplete, sessionConversationEntries, sessionConversationGroups, sessionMissingDisplayTurns } from '../../features/conversation/conversation-turns'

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

test('peer handoffs retain ownership without entering the visible process', () => {
  const handoff = message('peer:mail', 'user', '{"type":"subagent_question","question":"请主代理补读目录"}', {
    collaborationOrigin: { kind: 'peer', participantId: 'child:research', recipientParticipantId: 'root:root', body: '{"type":"subagent_question","question":"请主代理补读目录"}' }
  })
  const messages = [admission(), progress(), handoff, operation()], original = structuredClone(messages)
  const groups = sessionConversationGroups(messages)
  expect(groups).toHaveLength(1)
  const entries = sessionConversationEntries(groups[0])
  expect(entries.map(entry => entry.message.id)).toEqual(['user', 'operation'])
  expect(entries[1].segments?.map(segment => segment.kind)).toEqual(['content', 'tools'])
  expect(JSON.stringify(entries)).not.toContain('subagent_question')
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

test('merged assistant entries aggregate fileChanges and tools across the entire turn', () => {
  const makeChange = (id: string, path: string, oldContent: string | null, newContent: string, toolCallId?: string): EngineFileChange => ({
    id, sessionId: 'task', kind: 'write', path, oldContent, newContent, toolCallId,
    truncated: false, status: 'pending', createdAt: 10
  })
  const firstChange = makeChange('fc-1', 'src/mermaid-renderer.ts', null, 'export const a = 1', 'write-1')
  const editedFirst = makeChange('fc-2', 'src/mermaid-renderer.ts', 'export const a = 1', 'export const a = 2', 'edit-1')
  const unlinkedChange = makeChange('fc-3', 'src/generated.css', 'a{}', 'b{}')
  const lastChange = makeChange('fc-4', 'e2e/spec.ts', null, 'test()', 'write-last')

  const firstTool: ToolActivity = { id: 'write-1', name: 'write_file', args: '{"path":"src/mermaid-renderer.ts"}', result: 'ok', state: 'done', change: firstChange, changes: [firstChange] }
  const editTool: ToolActivity = { id: 'edit-1', name: 'edit_file', args: '{"path":"src/mermaid-renderer.ts"}', result: 'ok', state: 'done', change: editedFirst, changes: [editedFirst] }
  const lastTool: ToolActivity = { id: 'write-last', name: 'write_file', args: '{"path":"e2e/spec.ts"}', result: 'ok', state: 'done', change: lastChange, changes: [lastChange] }

  const first = message('step-1', 'assistant', '', {
    tools: [firstTool, editTool],
    items: [{ kind: 'tool', id: firstTool.id }, { kind: 'tool', id: editTool.id }],
    fileChanges: [firstChange, unlinkedChange]
  })
  const last = message('final', 'assistant', '完成。', {
    tools: [lastTool],
    items: [{ kind: 'tool', id: lastTool.id }, { kind: 'content', text: '完成。' }],
    fileChanges: [lastChange]
  })
  const messages = [admission(), first, last], original = structuredClone(messages)
  const group = sessionConversationGroups(messages)[0]
  const entries = sessionConversationEntries(group)
  const finalEntry = entries[1]

  expect(finalEntry.fileChanges).toEqual([firstChange, unlinkedChange, lastChange])
  const processTools = (finalEntry.segments ?? []).flatMap(segment => segment.kind === 'tools' ? segment.tools : [])
  const summary = collectTurnFileChanges({ fileChanges: finalEntry.fileChanges, tools: processTools, sessionId: 'task' })
  expect(summary.totalFiles).toBe(3)
  expect(summary.createdCount).toBe(2)
  expect(summary.modifiedCount).toBe(1)
  expect(summary.files).toEqual([
    { path: 'src/mermaid-renderer.ts', kind: 'created', count: 2 },
    { path: 'src/generated.css', kind: 'modified', count: 1 },
    { path: 'e2e/spec.ts', kind: 'created', count: 1 }
  ])
  expect(messages).toEqual(original)
})

test('deferred hydration replaces only the final assistant slice while preserving prior segments, followups, key prefixes, and fileContext', () => {
  const fileContext = { sessionId: 'task', workspaceRoot: 'D:/repo' }
  const firstTool: ToolActivity = {
    id: 'write-earlier',
    name: 'write_file',
    args: '{"path":"D:/repo/src/earlier.ts"}',
    result: 'ok',
    state: 'done',
    change: {
      id: 'fc-earlier', sessionId: 'task', kind: 'write', path: 'D:/repo/src/earlier.ts',
      oldContent: null, newContent: 'export const x = 1', toolCallId: 'write-earlier',
      truncated: false, status: 'pending', createdAt: 10
    }
  }
  const lastDirTool: ToolActivity = {
    id: 'list-last',
    name: 'list_files',
    args: JSON.stringify({ path: 'D:/repo' }),
    result: 'src/',
    state: 'done'
  }
  const earlier = message('step-1', 'assistant', '先写文件。', {
    tools: [firstTool],
    items: [{ kind: 'content', text: '先写文件。' }, { kind: 'tool', id: firstTool.id }]
  })
  const midFollowup = followup()
  const lastDeferred = message('final', 'assistant', '', {
    tools: [lastDirTool],
    items: [{ kind: 'tool', id: lastDirTool.id }],
    deferredContent: { sessionId: 'task', messageIds: ['final'], bytes: 256 }
  })
  const trailingFollowup = message('supplement-after', 'user', '收尾补充。', {
    rootFollowup: { messageId: 'delivery-after', rootRunId: 'root', turnId: 'turn' }
  })
  const group = sessionConversationGroups([admission(), earlier, midFollowup, lastDeferred, trailingFollowup])[0]
  const entry = sessionConversationEntries(group, fileContext)[1]

  const hydrated = {
    ...lastDeferred,
    content: '完整总结。',
    thinking: '核对完毕。',
    deferredContent: undefined
  }
  const updated = replaceLastAssistantSegments(entry.segments!, hydrated, fileContext)

  expect(updated.map(segment => segment.key)).toEqual([
    'user:assistant:0:content:0',
    'user:assistant:0:tool:write-earlier',
    'supplement',
    'supplement:assistant:0:thinking',
    'supplement:assistant:0:tool:list-last',
    'supplement:assistant:0:content',
    'supplement-after'
  ])
  // Earlier assistant tool object is preserved intact (reference equality)
  expect(updated[1]).toBe(entry.segments![1])
  // Trailing followup stays after hydrated final assistant segments
  expect(updated[6]).toEqual({ kind: 'followup', key: 'supplement-after', message: trailingFollowup })
  // Earlier tool without message.fileChanges is still seen by collectTurnFileChanges
  const processTools = updated.flatMap(segment => segment.kind === 'tools' ? segment.tools : [])
  expect(collectTurnFileChanges({ tools: processTools, sessionId: 'task' }).files).toEqual([
    { path: 'D:/repo/src/earlier.ts', kind: 'created', count: 1 }
  ])
  // fileContext is applied to rebuilt final assistant tool segments
  const rebuiltTool = updated[4].kind === 'tools' ? updated[4].tools[0] : undefined
  expect(rebuiltTool?.args).toBe(entry.segments![3].kind === 'tools' ? entry.segments![3].tools[0].args : undefined)
})

test('deferred hydration also inserts segments when the final assistant initially had no segments', () => {
  const earlier = message('step-1', 'assistant', '前置步骤。')
  const midFollowup = followup()
  const emptyDeferred = message('final', 'assistant', '', {
    deferredContent: { sessionId: 'task', messageIds: ['final'], bytes: 128 }
  })
  const group = sessionConversationGroups([admission(), earlier, midFollowup, emptyDeferred])[0]
  const entry = sessionConversationEntries(group)[1]
  expect(entry.segments?.map(segment => segment.key)).toEqual(['user:assistant:0:content:0', 'supplement'])

  const hydrated = { ...emptyDeferred, content: '迟到的长正文。', deferredContent: undefined }
  const updated = replaceLastAssistantSegments(entry.segments!, hydrated)
  expect(updated.map(segment => segment.key)).toEqual([
    'user:assistant:0:content:0',
    'supplement',
    'supplement:assistant:0:content'
  ])
  expect(updated[2]).toMatchObject({ kind: 'content', text: '迟到的长正文。' })
})

test('replaceLastAssistantSegments falls back cleanly for standalone segments without group metadata', () => {
  const standalone = message('single', 'assistant', '', {
    deferredContent: { sessionId: 'task', messageIds: ['single'], bytes: 64 }
  })
  const updated = replaceLastAssistantSegments([], { ...standalone, content: '独立正文。', deferredContent: undefined })
  expect(updated).toEqual([{ kind: 'content', key: 'content', text: '独立正文。' }])
})
