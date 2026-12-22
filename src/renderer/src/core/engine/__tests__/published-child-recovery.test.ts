import { describe, expect, it } from 'vitest'
import type { PublishedChildFence, PublishedChildIdentity, PublishedChildReference } from '@shared/published-child'
import type { SubagentRun } from '@shared/subagent'
import { advancePublishedChild } from '../published-child-recovery'
import type { ChatMessage } from '../useChat'

const fence: PublishedChildFence = {
  tenantId: 'default',
  parentSessionId: 'work-home-1',
  rootSessionId: 'work-home-1',
  parentTurnId: 'turn-1',
  rootRunId: 'root-run-1',
  attemptId: 'attempt-1',
  streamId: 'stream-1',
  generation: 'gen-1',
  eventSequence: 10,
  revision: 2,
  usageRevision: 2
}

const initialIdentity: PublishedChildIdentity = {
  tenantId: 'default',
  runId: 'run-e04ecae4',
  rootSessionId: 'work-home-1',
  parentSessionId: 'work-home-1',
  parentConversationId: 'turn-1',
  parentMessageId: 'msg-1',
  parentToolCallId: 'tool-1',
  childSessionId: 'subagent-1',
  modelId: 'fb54ee5a-7add-419a-a66c-5ff466e3ebb8',
  createdAt: 1700000000000,
  planStepId: 'step-1'
}

const initialRef: PublishedChildReference = {
  protocolVersion: 1,
  source: 1,
  sessionId: 'work-home-1',
  snapshotId: 'snap-1',
  fence,
  identity: initialIdentity,
  atSeq: 2,
  projectionIndex: 0
}

function makeRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
  return {
    tenantId: 'default',
    runId: 'run-e04ecae4',
    rootSessionId: 'work-home-1',
    parentSessionId: 'work-home-1',
    parentConversationId: 'turn-1',
    parentMessageId: 'msg-1',
    parentToolCallId: 'tool-1',
    childSessionId: 'subagent-1',
    planStepId: 'step-1',
    modelId: 'gemini-4-neon',
    task: 'Sync client control plane',
    description: 'Sync client control plane',
    status: 'succeeded',
    lastSeq: 236,
    createdAt: 1700000000000,
    updatedAt: 1700000682189,
    startedAt: 1700000000500,
    finishedAt: 1700000682189,
    durationMs: 682189,
    usage: {},
    toolCalls: [],
    ...overrides
  }
}

function makeMessage(toolOverrides: Partial<ChatMessage['tools'][number]> = {}): ChatMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    content: '',
    tools: [
      {
        id: 'tool-1',
        name: 'subagent_start',
        state: 'running',
        subagentRef: initialRef,
        ...toolOverrides
      }
    ],
    publishedChildFence: fence
  }
}

describe('advancePublishedChild runtime modelId resolution regression', () => {
  it('advances a fenced subagent card to done when modelId resolves from config UUID to runtime model name', () => {
    const messages = [makeMessage()]
    const finishedRun = makeRun()

    const next = advancePublishedChild(messages, finishedRun, {
      source: 1,
      sessionId: 'work-home-1',
      eventId: 'stream-1:11'
    })

    expect(next).not.toBe(messages)
    const updatedTool = next[0].tools[0]
    expect(updatedTool.state).toBe('done')
    expect(updatedTool.subagentRef).toBeUndefined()
    expect(updatedTool.subagent?.status).toBe('succeeded')
    expect(updatedTool.subagent?.modelId).toBe('gemini-4-neon')
    expect(updatedTool.subagent?.lastSeq).toBe(236)
  })

  it('also advances an already-attached fenced subagent card when modelId changes at runtime', () => {
    const initialRun = makeRun({
      modelId: 'fb54ee5a-7add-419a-a66c-5ff466e3ebb8',
      status: 'running',
      lastSeq: 2,
      finishedAt: undefined,
      durationMs: undefined
    })
    const messages = [makeMessage({ subagentRef: undefined, subagent: initialRun })]

    const next = advancePublishedChild(messages, makeRun(), {
      source: 1,
      sessionId: 'work-home-1',
      eventId: 'stream-1:12'
    })

    expect(next[0].tools[0].state).toBe('done')
    expect(next[0].tools[0].subagent?.status).toBe('succeeded')
    expect(next[0].tools[0].subagent?.modelId).toBe('gemini-4-neon')
  })

  it('still rejects immutable identity mismatches such as childSessionId, planStepId, or createdAt', () => {
    const messages = [makeMessage()]
    const scope = { source: 1, sessionId: 'work-home-1', eventId: 'stream-1:11' }

    expect(advancePublishedChild(messages, makeRun({ childSessionId: 'subagent-foreign' }), scope)).toBe(messages)
    expect(advancePublishedChild(messages, makeRun({ planStepId: 'step-other' }), scope)).toBe(messages)
    expect(advancePublishedChild(messages, makeRun({ createdAt: 1700000000001 }), scope)).toBe(messages)
    expect(advancePublishedChild(messages, makeRun({ lastSeq: 2 }), scope)).toBe(messages)
    expect(advancePublishedChild(messages, makeRun(), { ...scope, eventId: 'stream-1:10' })).toBe(messages)
  })
})
