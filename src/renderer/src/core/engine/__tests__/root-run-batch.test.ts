import { describe, expect, it } from 'vitest'
import type { RootRun } from '@shared/root-run'
import { replayMessages, type EngineHistoryRow } from '../chat-history'
import { applyRootRun, applyRootRuns } from '../root-run-state'

function run(index: number, overrides: Partial<RootRun> = {}): RootRun {
  const runId = `run-${index}`
  return {
    schemaVersion: 1,
    runId,
    sessionId: 'session',
    turnId: `turn-${index}`,
    userMessageId: `user-${index}`,
    assistantMessageId: `assistant-${index}`,
    version: 2,
    seq: index,
    status: 'succeeded',
    createdAt: index,
    updatedAt: index + 1,
    finishedAt: index + 1,
    pending: [],
    ...overrides,
  }
}

function historyForRuns(runs: RootRun[]): EngineHistoryRow[] {
  return runs.flatMap(current => [
    { id: current.userMessageId, role: 'user', content: `prompt ${current.seq}`, conversationId: current.turnId, metadata: { rootRunId: current.runId } },
    { id: current.assistantMessageId, role: 'assistant', content: `answer ${current.seq}`, conversationId: current.turnId, metadata: { rootRunId: current.runId },
      toolCall: { id: `tool-${current.seq}`, name: 'read_file', args: { path: `file-${current.seq}.txt` } } },
    { id: `result-${current.seq}`, role: 'tool', toolCallId: `tool-${current.seq}`, content: 'ok', success: true, conversationId: current.turnId,
      metadata: { rootRunId: current.runId } },
  ])
}

function legacyApply(messages: ReturnType<typeof replayMessages>, runs: RootRun[]) {
  return [...runs].sort((a, b) => a.seq - b.seq).reduce((result, current) => applyRootRun(result, current), messages)
}

describe('applyRootRuns batch projection', () => {
  it('matches the legacy projection for ordinary long history', () => {
    const runs = Array.from({ length: 120 }, (_, index) => run(index))
    const messages = replayMessages(historyForRuns(runs), 'session')
    const before = structuredClone(messages)

    const expected = legacyApply(messages, runs)
    const actual = applyRootRuns(messages, runs)

    expect(actual).toEqual(expected)
    expect(messages).toEqual(before)
  })

  it('falls back without changing approval and deferred semantics', () => {
    const current = run(1, {
      status: 'waiting',
      pending: [{ requestId: 'permission', toolCallId: 'tool-1', toolName: 'read_file', kind: 'permission', args: {}, status: 'pending' }],
      finishedAt: undefined,
      version: 3,
    })
    const messages = replayMessages(historyForRuns([current]), 'session')
    const expected = legacyApply(messages, [current])

    expect(applyRootRuns(messages, [current])).toEqual(expected)
  })

  it('keeps stale frames and continuation-like retries on the legacy path', () => {
    const first = run(1, { runId: 'root', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'old', attemptId: 'attempt-1', version: 2 })
    const newer = run(1, { runId: 'root', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'new', attemptId: 'attempt-2', version: 4, seq: 2, status: 'running', finishedAt: undefined })
    const messages = replayMessages([
      { id: 'user', role: 'user', content: 'task', conversationId: 'turn', metadata: { rootRunId: 'root' } },
      { id: 'old', role: 'assistant', content: 'old', conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-1' } },
      { id: 'new', role: 'assistant', content: 'new', conversationId: 'turn', metadata: { rootRunId: 'root', attemptId: 'attempt-2' } },
    ], 'session')
    const expected = legacyApply(messages, [first, newer])

    expect(applyRootRuns(messages, [first, newer])).toEqual(expected)
  })
})