import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { normalizeRunPending } from '../engine/pending'
import {
  hasBlockingPendingStream,
  resolvePendingCardActionState,
  transitionWaitingStream
} from '../engine/pending-response-guard'
import { PermissionCard } from '../../features/interactions/PermissionCard'

vi.mock('../engine/model-store', () => ({
  useModels: () => ({ models: [], loading: false, error: null, refresh: vi.fn() })
}))

function commandPending(overrides: Partial<{ requestId: string; runId: string }> = {}) {
  const item = normalizeRunPending({
    requestId: 'req-1',
    kind: 'permission',
    toolCallId: 'call-1',
    toolName: 'execute_cmd',
    args: { command: 'node', args: ['-e', 'console.log(1)'] },
    question: '允许执行命令？',
    status: 'pending'
  }, 'run-1')
  if (!item) throw new Error('Expected command permission fixture')
  return { ...item, ...overrides }
}

describe('pending response stream & card guard', () => {
  it('clears streaming and marks the parked waiting stream when a waiting run frame arrives before SSE done', () => {
    const waiting = transitionWaitingStream({
      streamId: 'stream-1',
      activeStreamId: 'stream-1',
      currentWaitingStreamId: null,
      runStatus: 'waiting'
    })
    expect(waiting).toEqual({ waitingStreamId: 'stream-1', streaming: false })
    expect(hasBlockingPendingStream('stream-1', waiting.waitingStreamId)).toBe(false)

    // A newly started response stream must still block duplicate submissions.
    expect(hasBlockingPendingStream('stream-2', waiting.waitingStreamId)).toBe(true)
    expect(hasBlockingPendingStream('stream-2', null)).toBe(true)
    expect(hasBlockingPendingStream(null, null)).toBe(false)
  })

  it('clears parked waiting state when the run resumes or reaches a terminal status', () => {
    expect(transitionWaitingStream({
      streamId: 'stream-1',
      activeStreamId: 'stream-1',
      currentWaitingStreamId: 'stream-1',
      runStatus: 'running'
    })).toEqual({ waitingStreamId: null, streaming: true })

    for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted'] as const) {
      expect(transitionWaitingStream({
        streamId: 'stream-1',
        activeStreamId: 'stream-1',
        currentWaitingStreamId: 'stream-1',
        runStatus: status
      })).toEqual({ waitingStreamId: null, streaming: false })

      expect(transitionWaitingStream({
        streamId: 'stream-old',
        activeStreamId: 'stream-2',
        currentWaitingStreamId: 'stream-old',
        runStatus: status
      })).toEqual({ waitingStreamId: null, streaming: null })
    }

    // Stale stream frames never register as the active parked stream.
    expect(transitionWaitingStream({
      streamId: 'stream-old',
      activeStreamId: 'stream-2',
      currentWaitingStreamId: null,
      runStatus: 'waiting'
    })).toEqual({ waitingStreamId: null, streaming: false })
  })

  it('enables docked execute_cmd approval buttons once waiting clears streaming and surfaces clear sync notices while blocked', () => {
    const durablePending = commandPending()
    const readyState = resolvePendingCardActionState({
      active: true,
      archived: false,
      ready: true,
      historyReady: true,
      streaming: false,
      submitting: false,
      pending: durablePending
    })
    expect(readyState).toEqual({ canRespond: true, blocked: false, blockedNotice: null })

    const enabledHtml = renderToStaticMarkup(createElement(PermissionCard, {
      pending: durablePending,
      blocked: readyState.blocked,
      submitting: null,
      docked: true,
      onReply: () => {}
    }))
    expect(enabledHtml).toContain('允许执行')
    expect(enabledHtml).toContain('拒绝')
    expect(enabledHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>允许执行<\/button>/)
    expect(enabledHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>拒绝<\/button>/)

    // Missing durable requestId/runId (live permissionRequest before __run__) or streaming still active explains why buttons wait.
    const missingIdentity = resolvePendingCardActionState({
      active: true,
      archived: false,
      ready: true,
      historyReady: true,
      streaming: false,
      submitting: false,
      pending: commandPending({ requestId: undefined, runId: undefined })
    })
    expect(missingIdentity).toEqual({
      canRespond: true,
      blocked: true,
      blockedNotice: '正在同步确认状态，请稍候…'
    })

    const stillStreaming = resolvePendingCardActionState({
      active: true,
      archived: false,
      ready: true,
      historyReady: true,
      streaming: true,
      submitting: false,
      pending: durablePending
    })
    expect(stillStreaming).toEqual({
      canRespond: false,
      blocked: true,
      blockedNotice: '正在同步确认状态，请稍候…'
    })

    const disabledHtml = renderToStaticMarkup(createElement(PermissionCard, {
      pending: durablePending,
      blocked: stillStreaming.blocked,
      submitting: null,
      docked: true,
      onReply: () => {}
    }))
    expect(disabledHtml).toMatch(/<button[^>]*disabled=""[^>]*>允许执行<\/button>/)
    expect(disabledHtml).toMatch(/<button[^>]*disabled=""[^>]*>拒绝<\/button>/)

    expect(resolvePendingCardActionState({
      active: true,
      archived: false,
      ready: false,
      historyReady: true,
      streaming: false,
      submitting: false,
      pending: durablePending
    })).toEqual({
      canRespond: false,
      blocked: true,
      blockedNotice: '引擎连接中，就绪后可操作…'
    })

    // Submitting, inactive, or archived states do not show duplicate sync notices.
    for (const overrides of [
      { submitting: true },
      { active: false },
      { archived: true }
    ]) {
      const state = resolvePendingCardActionState({
        active: true,
        archived: false,
        ready: true,
        historyReady: true,
        streaming: false,
        submitting: false,
        pending: durablePending,
        ...overrides
      })
      expect(state.blocked).toBe(true)
      expect(state.blockedNotice).toBeNull()
    }
  })
})
