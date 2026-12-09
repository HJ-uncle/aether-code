/** Offline coverage of dispatch receipts and subsequent child run reconciliation. */
import { expect, test } from '@playwright/test'
import type { SubagentRunV1 } from '../src/shared/subagent'
import { finishTool, replayMessages, type EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { attachSubagentRuns, toolStatusLabel } from '../src/renderer/src/core/engine/subagent-state'

const start: EngineHistoryRow = {
  id: 'start-row', role: 'assistant', content: '', conversationId: 'turn',
  toolCall: { id: 'start-tool', name: 'subagent_start', args: { task: '研究接口' } }
}
const receipt: EngineHistoryRow = {
  id: 'receipt', role: 'tool', toolCallId: 'start-tool', conversationId: 'turn', content: '收到请求'
}
const running: SubagentRunV1 = {
  schemaVersion: 1, runId: 'child-run', tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent',
  parentConversationId: 'turn', parentMessageId: 'start-row', parentToolCallId: 'start-tool', childSessionId: 'child',
  task: '研究接口', description: '接口研究', modelId: 'model', status: 'running', lastSeq: 1,
  createdAt: 1, updatedAt: 2, startedAt: 2, usage: {}, toolCalls: []
}

test('an explicitly successful admission finishes the start invocation without inventing a child run', () => {
  const [message] = replayMessages([start, {
    ...receipt, success: true, content: JSON.stringify({ state: 'admitted', runId: running.runId })
  }])
  expect(message.tools[0]).toMatchObject({ id: 'start-tool', state: 'done' })
  expect(message.tools[0].subagent).toBeUndefined()
})

test('an explicit refusal fails without producing a child completion', () => {
  const content = '指定 Agent 不存在或不属于当前账户'
  const [message] = replayMessages([start, { ...receipt, content, success: false }])
  expect(message.tools).toHaveLength(1)
  const [tool] = message.tools
  expect(tool).toMatchObject({ state: 'error', result: content })
  expect(tool.subagent).toBeUndefined()
  expect(toolStatusLabel(tool)).toBe('失败')
})

test('a text-only receipt remains unknown in history and live tool results', () => {
  const content = '指定 Agent 不存在或不属于当前账户'
  const [message] = replayMessages([start, { ...receipt, content }])
  const [invocation] = replayMessages([start])[0].tools
  for (const tool of [message.tools[0], finishTool(invocation, { output: content })]) {
    expect(tool).toMatchObject({ state: 'unknown', result: content })
    expect(tool.subagent).toBeUndefined()
    expect(toolStatusLabel(tool)).toBe('状态未知')
  }
})

test('a later child run advances an unknown receipt to running and then done', () => {
  const messages = replayMessages([start, receipt])
  expect(messages[0].tools[0].state).toBe('unknown')
  const active = attachSubagentRuns(messages, [running])
  expect(active[0].tools).toHaveLength(1)
  expect(active[0].tools[0]).toMatchObject({ id: 'start-tool', state: 'running', subagent: { runId: running.runId } })
  const finished = attachSubagentRuns(active, [{
    ...running, status: 'succeeded', lastSeq: 2, updatedAt: 3, finishedAt: 3, resultSummary: '已完成研究'
  }])
  expect(finished[0].tools).toHaveLength(1)
  expect(finished[0].tools[0]).toMatchObject({ id: 'start-tool', state: 'done', result: '已完成研究' })
})
