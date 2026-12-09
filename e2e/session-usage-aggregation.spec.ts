/** Session token accounting across legacy and aligned child snapshots; no Electron or engine. */
import { expect, test } from '@playwright/test'
import type { ChatMessage, ToolActivity } from '../src/renderer/src/core/engine/useChat'
import type { SubagentRunV1 } from '../src/shared/subagent'
import { createSessionUsageAnchor, sessionUsageTotal } from '../src/renderer/src/features/conversation/shared/session-usage'

function child(runId: string, totalTokens: number, lastSeq = 2): ToolActivity & { subagent: SubagentRunV1 } {
  return {
    id: runId, name: 'subagent', args: '{}', result: '', state: 'done',
    subagent: {
      schemaVersion: 1, runId, tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent',
      parentConversationId: 'turn', parentMessageId: 'answer', parentToolCallId: runId,
      childSessionId: `${runId}-session`, task: 'fixture', description: 'fixture', modelId: 'fixture',
      status: 'succeeded', lastSeq, createdAt: 1, updatedAt: lastSeq, usage: { totalTokens }, toolCalls: []
    }
  }
}

function message(id: string, tools: ToolActivity[] = [], totalTokens = 0): ChatMessage {
  return { id, role: 'assistant', content: '', thinking: '', tools, items: [], status: 'done', createdAt: 1, usage: { totalTokens } }
}

const scalar = { totalTokens: 100, count: 1, unknown: 0 }

test('late detail for a legacy scalar does not double its child total', () => {
  const anchor = createSessionUsageAnchor([], undefined, scalar)
  const messages = [message('recovered', [child('already-billed', 100), child('ambiguous', 25)])]
  expect(sessionUsageTotal([message('recovered', [child('already-billed', 100)])], anchor))
    .toMatchObject({ total: 100, subagentTotal: 100, unknownSubagents: 0 })
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 100, subagentTotal: 100 })
})

test('aligned coverage counts new run IDs once and adds only growth for covered IDs', () => {
  const anchor = createSessionUsageAnchor([], undefined, scalar, [child('covered', 100).subagent])
  const messages = [
    message('recovered', [child('covered', 100), child('new', 25)]),
    message('live', [child('covered', 110, 3), child('new', 25)])
  ]
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 135, subagentTotal: 135 })
})

test('a legacy snapshot with no children can count new child IDs once', () => {
  const anchor = createSessionUsageAnchor([], undefined, { totalTokens: 0, count: 0, unknown: 0 })
  const messages = [message('live', [child('new', 25)]), message('repeat', [child('new', 25)])]
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 25, subagentTotal: 25 })
})

test('ordinary parent messages still contribute with and without an anchor', () => {
  const loaded = [message('before', [], 30)]
  const anchor = createSessionUsageAnchor(loaded, { totalTokens: 50 })
  const messages = [...loaded, message('after', [], 20)]
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 70, parentTotal: 70, subagentTotal: 0 })
  expect(sessionUsageTotal(messages)).toMatchObject({ total: 50, parentTotal: 50, subagentTotal: 0 })
})
