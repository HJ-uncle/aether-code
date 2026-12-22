import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultGraphicsMode, shouldUseHardware } from '@shared/graphics'
import {
  applySubagentPatch,
  forgetSubagentSession,
  getSubagentRunSnapshot,
  ingestSubagentEventResult,
  ingestSubagentRun,
  subscribeSubagentRun,
  subscribeSubagents
} from '../subagent-store'
import { advancePublishedChild } from '../published-child-recovery'
import type { ChatMessage } from '../useChat'

const SESSION_ID = 'parent-perf-session'

function makeRun(runId: string, seq = 1, status: 'running' | 'succeeded' = 'running') {
  return {
    schemaVersion: 2 as const,
    view: 'summary' as const,
    runId,
    tenantId: 'tenant-1',
    parentSessionId: SESSION_ID,
    rootSessionId: SESSION_ID,
    parentConversationId: 'turn-1',
    parentMessageId: 'msg-1',
    parentToolCallId: `tool-${runId}`,
    childSessionId: `child-${runId}`,
    agentId: 'research',
    agentName: '调研代理',
    task: '性能排查测试',
    description: '性能排查',
    modelId: 'test-model',
    usage: {},
    status,
    createdAt: 1000,
    startedAt: 1000,
    updatedAt: 1000 + seq * 10,
    lastSeq: seq,
    toolCalls: [],
    toolCount: 0,
    activeToolCount: 0,
    coverage: {
      asOfSeq: seq,
      toolCount: 0,
      includedToolCount: 0,
      activeToolCount: 0,
      includedActiveToolCount: 0,
      ids: [],
      hasMore: false,
      truncated: false,
      completeness: 'complete' as const
    }
  }
}

describe('P0 graphics & multi-subagent performance guards', () => {
  afterEach(() => {
    vi.useRealTimers()
    forgetSubagentSession(SESSION_ID)
  })

  it('defaults Windows graphics mode to auto while preserving crash fallback', () => {
    expect(defaultGraphicsMode('win32')).toBe('auto')
    expect(defaultGraphicsMode('darwin')).toBe('auto')
    expect(shouldUseHardware('auto', null)).toBe(true)
    expect(
      shouldUseHardware('auto', {
        reason: 'gpu-process-failed',
        at: '2026-12-23T00:00:00.000Z',
        exitCode: 1
      })
    ).toBe(false)
  })

  it('isolates runId listeners and batches same-status streaming deltas', () => {
    vi.useFakeTimers()
    ingestSubagentRun(makeRun('run-a', 1, 'running'))
    ingestSubagentRun(makeRun('run-b', 1, 'running'))

    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const globalListener = vi.fn()
    const offA = subscribeSubagentRun('run-a', listenerA)
    const offB = subscribeSubagentRun('run-b', listenerB)
    const offGlobal = subscribeSubagents(globalListener)

    try {
      // 3 rapid same-status streaming events on run-a should update snapshot immediately
      // while coalescing notifications into a single batched delivery.
      for (const seq of [2, 3, 4]) {
        const res = ingestSubagentEventResult({
          schemaVersion: 2,
          kind: 'snapshot',
          runId: 'run-a',
          seq,
          view: makeRun('run-a', seq, 'running')
        })
        expect(res.status).toBe('applied')
      }

      expect(getSubagentRunSnapshot('run-a')?.lastSeq).toBe(4)
      expect(listenerA).toHaveBeenCalledTimes(0)
      expect(listenerB).toHaveBeenCalledTimes(0)
      expect(globalListener).toHaveBeenCalledTimes(0)

      vi.advanceTimersByTime(100)
      expect(listenerA).toHaveBeenCalledTimes(1)
      expect(listenerB).toHaveBeenCalledTimes(0)
      expect(globalListener).toHaveBeenCalledTimes(1)

      // Status transition notifies immediately without waiting for batch window.
      const doneRes = ingestSubagentEventResult({
        schemaVersion: 2,
        kind: 'snapshot',
        runId: 'run-a',
        seq: 5,
        view: makeRun('run-a', 5, 'succeeded')
      })
      expect(doneRes.status).toBe('applied')
      expect(listenerA).toHaveBeenCalledTimes(2)
      expect(listenerB).toHaveBeenCalledTimes(0)
      expect(globalListener).toHaveBeenCalledTimes(2)
    } finally {
      offA()
      offB()
      offGlobal()
    }
  })

  it('keeps original messages reference when advancePublishedChild finds no fence', () => {
    const run = ingestSubagentRun(makeRun('run-c', 2, 'running'))!
    const messages = [
      { id: 'm1', role: 'user', content: 'hi', tools: [] },
      { id: 'm2', role: 'assistant', content: 'ok', tools: [] }
    ] as unknown as ChatMessage[]

    const next = advancePublishedChild(messages, run, {
      source: 1,
      sessionId: SESSION_ID,
      eventId: 'stream-1:10'
    })
    expect(next).toBe(messages)
  })

  it('applies incremental utility subagent patches to targeted runId listeners and ignores stale seqs', () => {
    ingestSubagentRun(makeRun('run-patch-a', 2, 'running'))
    ingestSubagentRun(makeRun('run-patch-b', 2, 'running'))

    const listenerA = vi.fn()
    const listenerB = vi.fn()
    const offA = subscribeSubagentRun('run-patch-a', listenerA)
    const offB = subscribeSubagentRun('run-patch-b', listenerB)

    try {
      // Stale seq=1 patch must be ignored without notifying.
      applySubagentPatch({
        source: 'poll',
        sessionId: SESSION_ID,
        updatedRuns: [makeRun('run-patch-a', 1, 'running')]
      })
      expect(getSubagentRunSnapshot('run-patch-a')?.lastSeq).toBe(2)
      expect(listenerA).toHaveBeenCalledTimes(0)
      expect(listenerB).toHaveBeenCalledTimes(0)

      // Newer patch updates only run-patch-a and wakes only listenerA.
      applySubagentPatch({
        source: 'poll',
        sessionId: SESSION_ID,
        updatedRuns: [makeRun('run-patch-a', 3, 'succeeded')]
      })
      expect(getSubagentRunSnapshot('run-patch-a')?.lastSeq).toBe(3)
      expect(getSubagentRunSnapshot('run-patch-a')?.status).toBe('succeeded')
      expect(listenerA).toHaveBeenCalledTimes(1)
      expect(listenerB).toHaveBeenCalledTimes(0)
    } finally {
      offA()
      offB()
    }
  })
})
