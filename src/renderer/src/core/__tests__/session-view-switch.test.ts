import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RootRun } from '@shared/root-run'
import type { SessionTaskActivity } from '@renderer/features/sessions/state'
import {
  buildVersionFingerprint,
  sanitizeCachedViewForHydration,
  sessionViewCache,
  shouldSkipCachedView,
  type SessionViewSnapshot
} from '../engine/session-view-cache'
import { prewarmCompletedSessionView } from '../engine/session-view-prewarm'
import * as engine from '../engine/client'
import * as sourceModule from '../engine/source'
import type { ChatRecoverySnapshot } from '../engine/chat-recovery'

function makeRun(overrides: Partial<RootRun> = {}): RootRun {
  return {
    runId: 'run-1',
    sessionId: 'session-a',
    turnId: 'turn-1',
    seq: 1,
    attemptId: 'attempt-1',
    version: 1,
    status: 'running',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    pending: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  }
}

function makeRunningSnapshot(): SessionViewSnapshot {
  const runningRun = makeRun({
    status: 'running',
    pending: [
      {
        requestId: 'req-1',
        runId: 'run-1',
        toolCallId: 'call-1',
        toolName: 'execute_cmd',
        kind: 'permission',
        status: 'pending',
        createdAt: 1000,
        updatedAt: 1000
      } as unknown as RootRun['pending'][number]
    ]
  })
  return {
    engineSource: 1,
    storageKey: 'embedded',
    sessionId: 'session-a',
    messages: [
      {
        id: 'user-1',
        role: 'user',
        content: '帮我查问题',
        tools: [],
        status: 'done',
        timestamp: 1000
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '正在排查中…',
        tools: [
          {
            id: 'call-1',
            name: 'read_file',
            args: '{}',
            result: '',
            state: 'running'
          }
        ],
        status: 'streaming',
        timestamp: 1001,
        runId: 'run-1',
        run: runningRun,
        pending: {
          requestId: 'req-1',
          kind: 'permission',
          toolCallId: 'call-1',
          toolName: 'execute_cmd',
          status: 'pending'
        } as unknown as SessionViewSnapshot['messages'][number]['pending'],
        interactions: [
          {
            requestId: 'req-1',
            kind: 'permission',
            toolCallId: 'call-1',
            toolName: 'execute_cmd',
            status: 'pending'
          } as unknown as NonNullable<SessionViewSnapshot['messages'][number]['interactions']>[number]
        ]
      }
    ],
    displayHistory: null,
    displayLiveTurnIds: [],
    displayUnsupported: false,
    historyCompacted: false,
    forkOrigin: null,
    archiveExpanded: false,
    archiveWindow: undefined,
    archiveRemaining: null,
    archivePage: null,
    restoredEmpty: false,
    sessionModel: null,
    sessionUsageAnchor: null,
    usageSyncNotice: null,
    todos: [],
    todoLedger: { entries: [] } as unknown as SessionViewSnapshot['todoLedger'],
    todoToolOwners: [],
    lastTodoTool: null,
    rootRuns: [runningRun],
    activeRunId: 'run-1',
    consumedEventId: 'stream-1:3',
    recoveryNotice: null,
    streaming: true,
    versionFingerprint: buildVersionFingerprint(runningRun, 'stream-1:3'),
    stale: true,
    archived: false,
    capturedAt: 1001
  }
}

describe('sanitizeCachedViewForHydration', () => {
  it('sanitizes a stale running snapshot into a static view when the task is now terminal', () => {
    const runningSnapshot = makeRunningSnapshot()
    const doneActivity: SessionTaskActivity = {
      runId: 'run-1',
      attemptId: 'attempt-1',
      seq: 1,
      version: 4,
      status: 'succeeded',
      pendingAsk: 0,
      pendingPermission: 0,
      pendingSourceWait: 0,
      startedAt: 1000,
      updatedAt: 2000
    }

    expect(shouldSkipCachedView(runningSnapshot, { activity: doneActivity, status: 'done' })).toBe(true)

    const prepared = sanitizeCachedViewForHydration(runningSnapshot, {
      activity: doneActivity,
      status: 'done'
    })
    expect(prepared).not.toBeNull()
    expect(prepared!.sanitized).toBe(true)
    expect(prepared!.snapshot.streaming).toBe(false)
    expect(prepared!.snapshot.stale).toBe(true)
    expect(prepared!.snapshot.activeRunId).toBeNull()
    expect(prepared!.snapshot.rootRuns[0].status).toBe('succeeded')
    expect(prepared!.snapshot.rootRuns[0].pending).toEqual([])

    const assistant = prepared!.snapshot.messages[1]
    expect(assistant.status).toBe('done')
    expect(assistant.pending).toBeUndefined()
    expect(assistant.interactions).toBeUndefined()
    expect(assistant.tools[0].state).toBe('done')
    expect(assistant.run?.status).toBe('succeeded')
    expect(assistant.run?.pending).toEqual([])
  })

  it('still skips stale live snapshots when the session is still running', () => {
    const runningSnapshot = makeRunningSnapshot()
    const liveActivity: SessionTaskActivity = {
      runId: 'run-1',
      attemptId: 'attempt-1',
      seq: 1,
      version: 2,
      status: 'running',
      pendingAsk: 0,
      pendingPermission: 0,
      pendingSourceWait: 0,
      startedAt: 1000,
      updatedAt: 1500
    }

    expect(
      sanitizeCachedViewForHydration(runningSnapshot, { activity: liveActivity, status: 'running' })
    ).toBeNull()
  })
})

describe('prewarmCompletedSessionView', () => {
  beforeEach(() => {
    sessionViewCache.clear()
    vi.spyOn(sourceModule, 'isEngineReady').mockReturnValue(true)
    vi.spyOn(sourceModule, 'getEngineSource').mockReturnValue(1)
  })

  afterEach(() => {
    sessionViewCache.clear()
    vi.restoreAllMocks()
  })

  it('warms the session view cache with a fresh terminal snapshot for unread completed sessions', async () => {
    const completedRun = makeRun({
      sessionId: 'session-done',
      status: 'succeeded',
      version: 5,
      updatedAt: 3000
    })
    const snapshot: ChatRecoverySnapshot = {
      schemaVersion: 1,
      source: 'persisted',
      sessionId: 'session-done',
      eventId: null,
      finished: true,
      projection: [],
      history: [
        { id: 'user-1', role: 'user', content: '执行任务', conversationId: 'turn-1' },
        { id: 'assistant-1', role: 'assistant', content: '任务已经完成', conversationId: 'turn-1' }
      ],
      run: completedRun,
      runs: [completedRun],
      changes: [],
      todos: []
    }

    vi.spyOn(engine, 'getSubagentCapabilities').mockResolvedValue({
      protocol: 2,
      discovery: true,
      childRecovery: false
    })
    const requestSpy = vi.spyOn(engine, 'request').mockResolvedValue({
      ok: true,
      code: 0,
      message: 'ok',
      data: snapshot
    })

    const doneActivity: SessionTaskActivity = {
      runId: 'run-1',
      attemptId: 'attempt-1',
      seq: 1,
      version: 5,
      status: 'succeeded',
      pendingAsk: 0,
      pendingPermission: 0,
      pendingSourceWait: 0,
      startedAt: 1000,
      updatedAt: 3000
    }

    const warmed = await prewarmCompletedSessionView({
      sessionId: 'session-done',
      engineSource: 1,
      storageKey: 'embedded',
      activity: doneActivity,
      status: 'done',
      isStillEligible: () => true
    })

    expect(warmed).toBe(true)
    expect(requestSpy).toHaveBeenCalledTimes(1)
    expect(requestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        path: '/chat/snapshot',
        query: { sessionId: 'session-done', initialDisplay: '1', displayMode: 'window' }
      })
    )

    const cached = sessionViewCache.peek(1, 'embedded', 'session-done')
    expect(cached).toBeDefined()
    expect(cached!.stale).toBe(false)
    expect(cached!.streaming).toBe(false)
    expect(cached!.messages.at(-1)?.content).toBe('任务已经完成')
    expect(shouldSkipCachedView(cached!, { activity: doneActivity, status: 'done' })).toBe(false)
  })

  it('skips cache write when the session becomes ineligible while the snapshot request is in flight', async () => {
    let eligible = true
    vi.spyOn(engine, 'getSubagentCapabilities').mockResolvedValue({
      protocol: 2,
      discovery: true,
      childRecovery: false
    })
    vi.spyOn(engine, 'request').mockImplementation(async () => {
      eligible = false
      return {
        ok: true,
        code: 0,
        message: 'ok',
        data: {
          schemaVersion: 1,
          source: 'persisted',
          sessionId: 'session-race',
          eventId: null,
          finished: true,
          projection: [],
          history: [],
          runs: [],
          changes: [],
          todos: []
        }
      }
    })

    const warmed = await prewarmCompletedSessionView({
      sessionId: 'session-race',
      engineSource: 1,
      storageKey: 'embedded',
      status: 'done',
      isStillEligible: () => eligible
    })

    expect(warmed).toBe(false)
    expect(sessionViewCache.peek(1, 'embedded', 'session-race')).toBeUndefined()
  })
})
