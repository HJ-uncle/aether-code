import { describe, expect, it } from 'vitest'
import type { RootRun } from '@shared/root-run'
import type { ChatMessage, ToolActivity } from '../useChat'
import { replayMessages } from '../chat-history'
import { applyProjectedAssistantSegment, isSupersededRunningTool, mergeContinuationAssistantSegments } from '../chat-timeline'
import { restoreProjectedTimeline } from '../chat-snapshot-timeline'

function makeTool(overrides: Partial<ToolActivity> = {}): ToolActivity {
  return {
    id: 'tool-1',
    name: 'grep',
    args: '{}',
    result: '',
    state: 'running',
    ...overrides
  }
}

function makeRun(overrides: Partial<RootRun> = {}): RootRun {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-2',
    attemptId: 'attempt-2',
    seq: 1,
    version: 2,
    status: 'running',
    modelId: 'model-a',
    actualModelId: 'model-a',
    workspacePaths: [],
    createdAt: 1000,
    updatedAt: 2000,
    pending: [],
    ...overrides
  } as RootRun
}

describe('orphan running tool recovery', () => {
  it('identifies superseded foreground running tools while keeping same-batch parallel and detached tools active', () => {
    const parallelA = makeTool({ id: 'a', state: 'running' })
    const parallelB = makeTool({ id: 'b', state: 'done' })
    const parallelMessage: Pick<ChatMessage, 'tools' | 'items'> = {
      tools: [parallelA, parallelB],
      items: [
        { kind: 'thinking', text: 'batch 1' },
        { kind: 'tool', id: 'a' },
        { kind: 'tool', id: 'b' }
      ]
    }
    expect(isSupersededRunningTool(parallelMessage, parallelA)).toBe(false)

    const interleavedA = makeTool({ id: 'ia', state: 'running' })
    const interleavedB = makeTool({ id: 'ib', state: 'running' })
    const interleavedMessage: Pick<ChatMessage, 'tools' | 'items'> = {
      tools: [interleavedA, interleavedB],
      items: [
        { kind: 'tool', id: 'ia' },
        { kind: 'content', text: 'short note' },
        { kind: 'tool', id: 'ib' }
      ]
    }
    expect(isSupersededRunningTool(interleavedMessage, interleavedA)).toBe(false)

    const orphanGrep = makeTool({ id: 'c10BoD26', name: 'grep', args: '{}', state: 'running' })
    const laterRead = makeTool({ id: 'later-1', name: 'read_file', state: 'done' })
    const backgroundCmd = makeTool({
      id: 'bg-cmd',
      name: 'execute_cmd',
      state: 'running',
      commandJob: { jobId: 'job-1', command: 'npm run dev', status: 'running', startedAt: 1000 } as ToolActivity['commandJob']
    })
    const supersededMessage: Pick<ChatMessage, 'tools' | 'items'> = {
      tools: [orphanGrep, backgroundCmd, laterRead],
      items: [
        { kind: 'tool', id: 'c10BoD26' },
        { kind: 'tool', id: 'bg-cmd' },
        { kind: 'thinking', text: 'continuing next step' },
        { kind: 'tool', id: 'later-1' }
      ]
    }
    expect(isSupersededRunningTool(supersededMessage, orphanGrep)).toBe(true)
    expect(isSupersededRunningTool(supersededMessage, backgroundCmd)).toBe(false)
  })

  it('settles predecessor running tools on continuation merge while preserving live continuation tools', () => {
    const run = makeRun({
      attemptId: 'attempt-2',
      assistantMessageId: 'assistant-2',
      continuationReceipt: {
        protocolVersion: 1,
        rootRunId: 'run-1',
        turnId: 'turn-1',
        sessionId: 'session-1',
        attemptId: 'attempt-2',
        previousAttemptId: 'attempt-1',
        assistantAnchorId: 'assistant-1',
        assistantIdentityKind: 'continuation-segment'
      } as RootRun['continuationReceipt']
    })
    const existing: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        runId: 'run-1',
        attemptId: 'attempt-1',
        conversationId: 'turn-1',
        content: '',
        thinking: '',
        tools: [makeTool({ id: 'c10BoD26', name: 'grep', args: '{}', state: 'running' })],
        items: [{ kind: 'tool', id: 'c10BoD26' }],
        status: 'streaming',
        createdAt: 1000
      },
      {
        id: 'assistant-2',
        role: 'assistant',
        runId: 'run-1',
        attemptId: 'attempt-2',
        conversationId: 'turn-1',
        content: '',
        thinking: '',
        tools: [makeTool({ id: 'live-new', name: 'read_file', args: '{"path":"a.ts"}', state: 'running' })],
        items: [{ kind: 'tool', id: 'live-new' }],
        status: 'streaming',
        createdAt: 2000
      }
    ]
    const merged = mergeContinuationAssistantSegments(existing, {
      runId: 'run-1',
      turnId: 'turn-1',
      previousAttemptId: 'attempt-1',
      previousMessageId: 'assistant-1',
      attemptId: 'attempt-2',
      messageId: 'assistant-2'
    })
    expect(merged).toHaveLength(1)
    expect(merged[0].tools.find((t) => t.id === 'c10BoD26')?.state).toBe('interrupted')
    expect(merged[0].tools.find((t) => t.id === 'live-new')?.state).toBe('running')

    const split = applyProjectedAssistantSegment([existing[0]], {
      runId: 'run-1',
      turnId: 'turn-1',
      attemptId: 'attempt-2',
      messageId: 'assistant-2',
      createdAt: 2000
    }, run)
    expect(split).toHaveLength(2)
    expect(split[0].tools[0].state).toBe('interrupted')
  })

  it('recovers orphaned running tools in restoreProjectedTimeline while keeping current batch running tools', () => {
    const run = makeRun({ status: 'running' })
    const restored = restoreProjectedTimeline({
      run,
      history: [],
      projection: [
        { toolStart: { toolCallId: 'c10BoD26', name: 'grep', args: {} } },
        { thinking: 'resumed after shutdown' },
        { toolStart: { toolCallId: 'later-1', name: 'grep', args: { path: 'src' } } },
        { toolResult: { toolCallId: 'later-1', name: 'grep', output: 'ok', status: 'succeeded', success: true } },
        { thinking: 'next batch' },
        { toolStart: { toolCallId: 'live-1', name: 'read_file', args: { path: 'a.ts' } } },
        { toolStart: { toolCallId: 'live-2', name: 'read_file', args: { path: 'b.ts' } } },
        { toolResult: { toolCallId: 'live-2', name: 'read_file', output: 'ok', status: 'succeeded', success: true } }
      ]
    }, [], run)
    const assistant = restored.find((message) => message.role === 'assistant')
    expect(assistant).toBeDefined()
    expect(assistant!.tools.find((t) => t.id === 'c10BoD26')?.state).toBe('interrupted')
    expect(assistant!.tools.find((t) => t.id === 'later-1')?.state).toBe('done')
    expect(assistant!.tools.find((t) => t.id === 'live-1')?.state).toBe('running')
    expect(assistant!.tools.find((t) => t.id === 'live-2')?.state).toBe('done')
  })

  it('marks interrupted tool announcements and unclosed predecessor continuation tools as interrupted in replayMessages', () => {
    const messages = replayMessages([
      {
        id: 'u1',
        role: 'user',
        content: 'fix it',
        conversationId: 'turn-1',
        createdAt: 1000
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        conversationId: 'turn-1',
        createdAt: 1100,
        toolCall: { id: 'c10BoD26', name: 'grep', args: {} },
        metadata: {
          runId: 'run-1',
          attemptId: 'attempt-1',
          interruptedToolArguments: { raw: '{"path":"src"' }
        }
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        conversationId: 'turn-1',
        createdAt: 1150,
        toolCall: { id: 'unclosed-prev', name: 'read_file', args: { path: 'a.ts' } },
        metadata: {
          runId: 'run-1',
          attemptId: 'attempt-1'
        }
      },
      {
        id: 'a3',
        role: 'assistant',
        content: '',
        conversationId: 'turn-1',
        createdAt: 2000,
        toolCall: { id: 'xKxmn7GK', name: 'grep', args: { path: 'src' } },
        metadata: {
          runId: 'run-1',
          attemptId: 'attempt-2',
          executionContinuation: {
            kind: 'root',
            previousAttemptId: 'attempt-1',
            attemptId: 'attempt-2'
          }
        }
      },
      {
        id: 't3',
        role: 'tool',
        toolCallId: 'xKxmn7GK',
        toolName: 'grep',
        content: 'Found 1 match',
        conversationId: 'turn-1',
        createdAt: 2100,
        metadata: { status: 'succeeded', success: true }
      }
    ])
    const assistant = messages.find((message) => message.role === 'assistant')
    expect(assistant).toBeDefined()
    expect(assistant!.tools.find((t) => t.id === 'c10BoD26')?.state).toBe('interrupted')
    expect(assistant!.tools.find((t) => t.id === 'unclosed-prev')?.state).toBe('interrupted')
    expect(assistant!.tools.find((t) => t.id === 'xKxmn7GK')?.state).toBe('done')
  })
})
