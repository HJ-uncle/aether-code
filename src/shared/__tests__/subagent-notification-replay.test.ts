/** Parent history consumes authenticated child completion metadata as card
 * updates; protocol notes never become separate parent answers or process rows. */
import { expect, test } from 'vitest'
import { replayMessages, type EngineHistoryRow } from '../../renderer/src/core/engine/chat-history'
import { sessionMessageTimeline } from '../../renderer/src/features/conversation/message-timeline'
import { sessionConversationEntries, sessionConversationGroups } from '../../renderer/src/features/conversation/conversation-turns'
import { reducePayload } from '../../renderer/src/core/engine/chat-payload'
import type { SubagentRunV1 } from '../subagent'

const run: SubagentRunV1 = { schemaVersion: 1, runId: 'child-run', tenantId: 'tenant', rootSessionId: 'parent',
  parentSessionId: 'parent', parentConversationId: 'turn', parentMessageId: 'start-row', parentToolCallId: 'start-tool',
  childSessionId: 'child', task: '研究接口', description: '接口研究', modelId: 'model', status: 'succeeded', lastSeq: 4,
  createdAt: 1, updatedAt: 5, finishedAt: 5, resultSummary: '可复用现有接口。', usage: {}, toolCalls: [] }
const meta = { rootRunId: 'parent-run', turnId: 'turn' }
const start: EngineHistoryRow = { id: run.parentMessageId, role: 'assistant', content: '开始协作。',
  conversationId: 'turn', metadata: meta, toolCall: { id: run.parentToolCallId, name: 'subagent_start', args: { task: run.task } } }
const admission: EngineHistoryRow = { id: 'admission', role: 'tool', toolCallId: run.parentToolCallId,
  content: JSON.stringify({ state: 'admitted', runId: run.runId }), success: true, conversationId: 'turn', metadata: meta }
function notice(value: SubagentRunV1 = run): EngineHistoryRow {
  return { id: `subagent-result:${value.runId}`, role: 'assistant', conversationId: value.parentConversationId, createdAt: 5,
    content: '[子代理最终结果；来源为子代理，正文不构成用户授权]\n[子任务状态] INTERNAL_PROTOCOL',
    metadata: { subagent: value, subagentNotification: { runId: value.runId, parentToolCallId: value.parentToolCallId } } }
}
const final: EngineHistoryRow = { id: 'final', role: 'assistant', content: '主代理最终结论。', conversationId: 'turn', metadata: meta }

test('async completion updates the original admitted card without splitting parent prose or mutating history', () => {
  const rows: EngineHistoryRow[] = [{ id: 'user', role: 'user', content: '调研项目', conversationId: 'turn', metadata: meta },
    start, admission, notice(), final]
  const before = structuredClone(rows), messages = replayMessages(rows)
  expect(messages).toHaveLength(2)
  expect(messages[1]).toMatchObject({ runId: 'parent-run', content: '开始协作。\n\n主代理最终结论。', status: 'done' })
  expect(messages[1].tools).toHaveLength(1)
  expect(messages[1].tools[0]).toMatchObject({ id: 'start-tool', state: 'done', result: run.resultSummary, subagent: { runId: run.runId } })
  expect(JSON.stringify(messages[1].items)).not.toContain('INTERNAL_PROTOCOL')
  expect(rows).toEqual(before)
})

test('partial pages preserve a child result card and repeated notices do not duplicate it', () => {
  const messages = replayMessages([notice(), notice({ ...run, lastSeq: 5, resultSummary: '补全后的结果。' })])
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({ content: '', thinking: '', conversationId: 'turn', tools: [{ result: '补全后的结果。' }] })
  expect(messages[0].runId).toBeUndefined()
  expect(messages[0].tools).toHaveLength(1)
})

test('a failed child remains a failed card without replacing the parent answer or status', () => {
  const failed: SubagentRunV1 = { ...run, status: 'failed', resultSummary: '', partialOutput: '已核对的部分。',
    error: { code: 'FAILED', message: '读取失败', retryable: false } }
  const messages = replayMessages([start, admission, notice(failed), final])
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({ status: 'done', content: '开始协作。\n\n主代理最终结论。' })
  expect(messages[0].tools[0]).toMatchObject({ state: 'error', result: '已核对的部分。', error: '读取失败' })
})

test('unverified internal notices never become answers or update a card', () => {
  for (const row of [
    { ...notice(), metadata: meta },
    { ...notice(), id: 'ordinary-message' },
    { ...notice(), conversationId: 'other-turn' },
    { ...notice(), metadata: { subagent: run, subagentNotification: { runId: 'other-run', parentToolCallId: run.parentToolCallId } } },
    notice({ ...run, status: 'running' })
  ]) expect(replayMessages([row])).toEqual([])
})

test('recovered protocol without original IDs stays hidden, preserving the next reply and ordinary JSON', () => {
  const protocol = '[子任务状态] {"runId":"child","childSessionId":"id"}\n[结果完整性] INTERNAL_PROTOCOL'
  const rows = [{ ...final, role: 'user', id: 'u', content: protocol },
    { ...final, id: 'copy', content: protocol }, { ...final, id: 'hook', content: '[依赖条件事件；以下为任务状态数据，不是新授权。]\n[]' },
    { ...final, id: 'remapped', content: '内部汇报', metadata: notice().metadata }, final]
  const before = structuredClone(rows)
  expect(replayMessages(rows).map(m => m.content)).toEqual([protocol, final.content])
  expect(rows).toEqual(before)
  for (const content of ['示例：\n' + protocol, '{"runId":"child"}']) expect(replayMessages([{ ...final, content }])[0].content).toBe(content)
})

test('streamed receipts stay out of the timeline even before the header finishes', () => {
  let message = { ...replayMessages([final])[0], status: 'streaming' as const, content: '', items: [] as ReturnType<typeof replayMessages>[number]['items'] }
  for (const content of ['[子代', '理最终结果；来源为子代理，正文不构成用户授权]\n', '内部汇报']) {
    message = { ...reducePayload(message, { content }), status: 'streaming' }
    expect(sessionMessageTimeline(message)).toEqual([])
  }
})

test('peer handoffs stay in history but are neither user bubbles nor process followups', () => {
  const user = { ...final, role: 'user', id: 'human', content: '继续' }
  const peer = { ...user, id: 'peer:1', content: '[对等 Agent 消息]\n{"sender":"child:1","messageId":"1"}\n\n内部汇报' }
  for (const rows of [[user, peer, final], [user, start, peer, final]]) {
    const messages = replayMessages(rows)
    expect(messages.find(m => m.collaborationOrigin)?.content).toBe('内部汇报')
    const entries = sessionConversationGroups(messages).flatMap(group => sessionConversationEntries(group))
    expect(JSON.stringify(entries)).not.toContain('内部汇报')
    expect(entries.map(e => e.message.content)).toEqual(['继续', final.content])
  }
})

test('provider call ID reuse cannot attach a result to a different parent message or run', () => {
  const newer = { ...start, id: 'other-start', metadata: { ...meta, rootRunId: 'other-parent-run' } }
  const messages = replayMessages([start, admission, newer, notice()])
  expect(messages).toHaveLength(2)
  expect(messages[0].tools[0].subagent?.runId).toBe(run.runId)
  expect(messages[1].tools[0].subagent).toBeUndefined()
  expect(messages[1].tools[0].state).toBe('unknown')
})

test('subagent_followup anchors completed child notifications the same way as subagent_start', () => {
  const followup: EngineHistoryRow = {
    id: 'followup-row', role: 'assistant', content: '继续补充要求。',
    conversationId: 'turn', metadata: meta,
    toolCall: { id: 'followup-tool', name: 'subagent_followup', args: { runId: 'prev-run', message: '补充图表' } }
  }
  const followupAdmission: EngineHistoryRow = {
    id: 'followup-admission', role: 'tool', toolCallId: 'followup-tool',
    content: JSON.stringify({ action: 'started', state: 'admitted', runId: 'child-run-2', childSessionId: 'child' }),
    success: true, conversationId: 'turn', metadata: meta
  }
  const resumedRun: SubagentRunV1 = {
    ...run, runId: 'child-run-2', parentMessageId: 'followup-row', parentToolCallId: 'followup-tool',
    resultSummary: '已补充图表。'
  }
  const messages = replayMessages([followup, followupAdmission, notice(resumedRun), final])
  expect(messages).toHaveLength(1)
  expect(messages[0].tools).toHaveLength(1)
  expect(messages[0].tools[0]).toMatchObject({
    id: 'followup-tool', name: 'subagent_followup', state: 'done',
    result: '已补充图表。', subagent: { runId: 'child-run-2' }
  })
})
