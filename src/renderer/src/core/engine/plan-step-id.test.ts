import { expect, test } from 'vitest'
import type { RootRun } from '@shared/root-run'
import type { SubagentRunV1 } from '@shared/subagent'
import { replayMessages, type EngineHistoryRow } from './chat-history'
import { reducePayload } from './chat-payload'
import { applyProjectedUserMessage } from './chat-timeline'
import { normalizeSubagentRun, reduceSubagentDelta, toSubagentView } from './subagent-state'

const call = { id: 'call', name: 'read_file' }
const assistant = replayMessages([{ id: 'a', role: 'assistant', content: '开始' }])[0]

test('streamed calls retain step ownership across repeated starts and late results', () => {
  const args = reducePayload(assistant, { toolArgs: { ...call, args: '{' } })
  const start = reducePayload(args, { toolStart: { ...call, planStepId: 's1' } })
  const resumed = reducePayload(start, { toolCall: call })
  const end = reducePayload(resumed, { toolEnd: { ...call, output: 'ok' } })
  expect(end.tools[0]).toMatchObject({ planStepId: 's1', state: 'done' })
  expect(reducePayload(assistant, { toolResult: { ...call, metadata: { planStepId: 's2' } } }).tools[0].planStepId).toBe('s2')
})

test('tool history accepts structured IDs, not arbitrary args or output', () => {
  const start = { id: 'a', role: 'assistant', toolCall: { ...call, args: { planStepId: 'fake' } } }
  const end = { id: 'r', role: 'tool', toolCallId: call.id, content: '{"planStepId":"fake"}' }
  expect(replayMessages([start, end])[0].tools[0].planStepId).toBeUndefined()
  expect(replayMessages([{ ...start, toolCall: { ...call, planStepId: 's1' } }, end])[0].tools[0].planStepId).toBe('s1')
  expect(replayMessages([start, { ...end, metadata: { planStepId: 's2' } }])[0].tools[0].planStepId).toBe('s2')
})

test('projected and replayed peer messages agree on plan ownership', () => {
  const run = { runId: 'root', turnId: 'turn' } as RootRun
  const delivery = { version: 1, messageId: 'mail', rootRunId: 'root', recipientInvocationRunId: 'root',
    source: 'peer-agent', kind: 'peer_message', senderParticipantId: 'child:c', senderInvocationRunId: 'sub',
    recipientParticipantId: 'root:root', planStepId: 's1' }
  const row: EngineHistoryRow = { id: 'peer:mail', role: 'user', conversationId: 'turn',
    content: '[对等 Agent 消息]\n{"sender":"child:c","invocation":"sub","messageId":"mail"}\n\n完成',
    metadata: { rootRunId: 'root', collaborationDelivery: delivery } }
  for (const message of [replayMessages([row])[0], applyProjectedUserMessage([], row, run)[0]]) {
    expect(message).toMatchObject({ planStepId: 's1', collaborationOrigin: { planStepId: 's1', body: '完成' } })
  }
})

test('child snapshots, delta and dispatch results carry structured step IDs', () => {
  const identity = { planStepId: 's1', tenantId: 'tenant', rootSessionId: 'root', parentSessionId: 'root', parentConversationId: 'turn',
    parentMessageId: 'a', parentToolCallId: 'dispatch', childSessionId: 'child' }
  const run: SubagentRunV1 = { ...identity, schemaVersion: 1, runId: 'sub', task: '检查', description: '检查',
    modelId: 'model', status: 'running', lastSeq: 1, createdAt: 1, updatedAt: 1, usage: {},
    toolCalls: [{ ...call, args: {}, planStepId: 's2', status: 'running' }] }
  const view = toSubagentView(normalizeSubagentRun(run)!)
  expect(normalizeSubagentRun(view)).toMatchObject({ planStepId: 's1', toolCalls: [{ planStepId: 's2' }] })
  const delta = reduceSubagentDelta(view, { schemaVersion: 2, runId: 'sub', seq: 2, baseSeq: 1, identity,
    kind: 'started', headerPatch: { updatedAt: 2, planStepId: 's1' } })
  expect(delta).toMatchObject({ status: 'applied', run: { planStepId: 's1' } })
  expect(reduceSubagentDelta(view, { schemaVersion: 2, runId: 'sub', seq: 2, baseSeq: 1, identity,
    kind: 'started', headerPatch: { planStepId: 'other' } }).status).toBe('invalid')
  const end = reducePayload(assistant, { toolEnd: { id: 'dispatch', name: 'subagent_start', subagent: run } })
  expect(end.tools[0]).toMatchObject({ planStepId: 's1', subagent: { planStepId: 's1' } })
})
