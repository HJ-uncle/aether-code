/** Pure tests for SessionViewCache (LRU, byte budget, archived priority,
 * invalidation fences, fingerprints, engine source/readiness hooks),
 * SessionTurnTodoLedger snapshot/restore, and command-job-store session parking. */
import { expect, test } from 'vitest'
import type { RootRun } from '../root-run'
import type { CommandJobOutput, CommandJobSnapshot } from '../command-job'
import type { EngineRequestInput } from '../ipc'
import {
  getEngineSource,
  getEngineStorageKey,
  publishEngineSource
} from '../../renderer/src/core/engine/source'
import {
  SessionViewCache,
  shouldSkipCachedView,
  buildVersionFingerprint,
  fingerprintMatchesActivity,
  fingerprintMatchesRootRun,
  fingerprintMatchesStatus,
  sessionViewCache,
  type SessionViewSnapshot
} from '../../renderer/src/core/engine/session-view-cache'
import { invalidateHistoryRuntimeCache } from '../../renderer/src/core/engine/history-runtime-cache'
import { revertChanges } from '../../renderer/src/core/engine/change-revert'
import { SessionTurnTodoLedger, sessionTodoOrigins } from '../../renderer/src/features/conversation/turn-todos'
import {
  activateCommandSession,
  deactivateCommandSession,
  forgetCommandSession,
  getCommandJobs,
  getCommandOutputCacheUsage,
  ingestCommandJob,
  refreshCommandOutput
} from '../../renderer/src/core/engine/command-job-store'
import type { ChatMessage } from '../../renderer/src/core/engine/useChat'

function makeRun(overrides: Partial<RootRun> = {}): RootRun {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    runId: 'run-1',
    attemptId: 'attempt-1',
    userMessageId: 'u-1',
    seq: 1,
    version: 3,
    status: 'succeeded',
    createdAt: 1000,
    updatedAt: 2000,
    pending: [],
    ...overrides
  }
}

function makeMessage(id: string, text = 'hello'): ChatMessage {
  return {
    id,
    role: 'assistant',
    content: text,
    thinking: '',
    tools: [],
    items: [{ kind: 'content', text }],
    status: 'done',
    createdAt: 1000
  }
}

function makeSnapshot(overrides: Partial<SessionViewSnapshot> = {}): SessionViewSnapshot {
  const run = makeRun({ sessionId: overrides.sessionId ?? 'session-1' })
  return {
    engineSource: overrides.engineSource ?? 1,
    storageKey: overrides.storageKey ?? '',
    sessionId: overrides.sessionId ?? 'session-1',
    messages: overrides.messages ?? [makeMessage('m-1')],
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
    todoLedger: { owners: new Map(), latest: [] },
    todoToolOwners: [],
    lastTodoTool: null,
    rootRuns: [run],
    activeRunId: run.runId,
    consumedEventId: 'stream-1:3',
    recoveryNotice: null,
    streaming: false,
    versionFingerprint: buildVersionFingerprint(run, 'stream-1:3'),
    stale: false,
    archived: false,
    capturedAt: 2000,
    ...overrides
  }
}

test('a retained replay cursor does not invalidate the same completed persistent page', () => {
  const run = makeRun()
  const page = buildVersionFingerprint(run, null)
  const status = { finished: true, lastEventId: 'retained:42' }
  expect(fingerprintMatchesStatus(page, run, status)).toBe(true)
  expect(fingerprintMatchesStatus(page, { ...run, version: 4 }, status)).toBe(false)
  expect(fingerprintMatchesStatus(page, { ...run, attemptId: 'next' }, status)).toBe(false)
  expect(fingerprintMatchesStatus(page, run, { ...status, finished: false })).toBe(false)
  expect(fingerprintMatchesStatus(buildVersionFingerprint(run, 'retained:41'), run, status)).toBe(false)
  for (const state of ['waiting', 'running', 'failed', 'cancelled'] as const) {
    const other = makeRun({ status: state })
    expect(fingerprintMatchesStatus(buildVersionFingerprint(other, null), other, status)).toBe(false)
  }
})

test.each(['running', 'waiting'] as const)('checks %s snapshots before publishing the cached view', status => {
  const run = makeRun({ status })
  const snapshot = makeSnapshot({ rootRuns: [run], versionFingerprint: buildVersionFingerprint(run, null) })
  const activity = { ...run, pendingAsk: 0, pendingPermission: 0 }
  expect(shouldSkipCachedView(snapshot, { activity, status: 'done' })).toBe(false)
  expect(shouldSkipCachedView(snapshot, { status })).toBe(false)
  expect(shouldSkipCachedView({ ...snapshot, stale: true }, { activity })).toBe(true)
  expect(shouldSkipCachedView(snapshot, { activity: { ...activity, attemptId: 'next' } })).toBe(true)
  expect(shouldSkipCachedView(snapshot, { activity: { ...activity, version: 4 } })).toBe(true)
  expect(shouldSkipCachedView(snapshot, { activity: { ...activity, status: 'succeeded' } })).toBe(true)
  for (const terminal of ['done', 'stopped', 'error', 'interrupted'] as const) {
    expect(shouldSkipCachedView(snapshot, { status: terminal })).toBe(true)
  }
})

test('message-only activity cannot revive a finished task, but terminal history still hydrates', () => {
  const message = makeMessage('m')
  const options = { status: 'done' } as const
  for (const patch of [{ status: 'streaming' }, { status: 'waiting' }, { run: makeRun({ status: 'running' }) }] as const) {
    expect(shouldSkipCachedView(makeSnapshot({ messages: [{ ...message, ...patch }] }), options)).toBe(true)
  }
  expect(shouldSkipCachedView(makeSnapshot({ streaming: true }), options)).toBe(true)
  expect(shouldSkipCachedView(makeSnapshot({ stale: true }), options)).toBe(false)
})

test('evicts archived sessions before active LRU entries and respects maxEntries', () => {
  const cache = new SessionViewCache({ maxEntries: 3, maxEstimatedBytes: 10 * 1024 * 1024 })
  cache.put(makeSnapshot({ sessionId: 's1' }))
  cache.put(makeSnapshot({ sessionId: 's2', archived: true }))
  cache.put(makeSnapshot({ sessionId: 's3' }))
  // Accessing s1 makes s3 older than s1, while s2 is archived and must be evicted first.
  expect(cache.get(1, '', 's1')?.sessionId).toBe('s1')

  cache.put(makeSnapshot({ sessionId: 's4' }))
  expect(cache.has(1, '', 's2')).toBe(false)
  expect(cache.has(1, '', 's1')).toBe(true)
  expect(cache.has(1, '', 's3')).toBe(true)
  expect(cache.has(1, '', 's4')).toBe(true)

  // With no archived entries remaining, oldest active entry (s3) is evicted.
  cache.put(makeSnapshot({ sessionId: 's5' }))
  expect(cache.has(1, '', 's3')).toBe(false)
  expect(cache.stats().size).toBe(3)
})

test('enforces byte budget and rejects single snapshots larger than the budget', () => {
  const cache = new SessionViewCache({
    maxEntries: 6,
    maxEstimatedBytes: 20_000,
    estimateBytes: snapshot => snapshot.messages.reduce((sum, message) => sum + message.content.length, 0)
  })
  expect(cache.put(makeSnapshot({ sessionId: 's1', messages: [makeMessage('m1', 'a'.repeat(9_000))] }))).toBe(true)
  expect(cache.put(makeSnapshot({ sessionId: 's2', messages: [makeMessage('m2', 'b'.repeat(9_000))] }))).toBe(true)
  expect(cache.stats().size).toBe(2)

  // Adding s3 exceeds 20_000 bytes, evicting s1.
  expect(cache.put(makeSnapshot({ sessionId: 's3', messages: [makeMessage('m3', 'c'.repeat(9_000))] }))).toBe(true)
  expect(cache.has(1, '', 's1')).toBe(false)
  expect(cache.has(1, '', 's2')).toBe(true)
  expect(cache.has(1, '', 's3')).toBe(true)

  // Oversized single entry is rejected and removes any older entry for the same key.
  expect(cache.put(makeSnapshot({ sessionId: 's2', messages: [makeMessage('m2-big', 'x'.repeat(25_000))] }))).toBe(false)
  expect(cache.has(1, '', 's2')).toBe(false)
  expect(cache.has(1, '', 's3')).toBe(true)
})

test('fences late writes after invalidate, forgetSession, and clear via invalidationSeq', () => {
  const cache = new SessionViewCache({ maxEntries: 6 })
  const versionBefore = cache.captureVersion()
  cache.put(makeSnapshot({ sessionId: 's1' }), versionBefore)
  expect(cache.has(1, '', 's1')).toBe(true)

  cache.invalidate(1, '', 's1')
  expect(cache.has(1, '', 's1')).toBe(false)
  // Late write captured before invalidate must be dropped.
  expect(cache.put(makeSnapshot({ sessionId: 's1' }), versionBefore)).toBe(false)
  expect(cache.has(1, '', 's1')).toBe(false)

  // Fresh write captured after invalidate succeeds.
  const versionAfter = cache.captureVersion()
  expect(cache.put(makeSnapshot({ sessionId: 's1' }), versionAfter)).toBe(true)
  expect(cache.has(1, '', 's1')).toBe(true)

  // clear() fences all pre-clear versions across every session.
  const beforeClear = cache.captureVersion()
  cache.clear()
  expect(cache.put(makeSnapshot({ sessionId: 's2' }), beforeClear)).toBe(false)
  expect(cache.put(makeSnapshot({ sessionId: 's2' }), cache.captureVersion())).toBe(true)
})

test('compares version fingerprints against task activity and root runs', () => {
  const waitingRun = makeRun({
    status: 'waiting',
    version: 5,
    pending: [
      { kind: 'ask', requestId: 'req-1', toolCallId: 'call-1', toolName: 'ask', status: 'pending', question: 'q' },
      { kind: 'permission', requestId: 'req-2', toolCallId: 'call-2', toolName: 'bash', status: 'answered', title: 't' }
    ]
  })
  const fp = buildVersionFingerprint(waitingRun, 'stream-1:5')
  expect(fp).toEqual({
    runId: 'run-1',
    attemptId: 'attempt-1',
    seq: 1,
    version: 5,
    status: 'waiting',
    lastEventId: 'stream-1:5',
    pendingAsk: 1,
    pendingPermission: 0,
    pendingSourceWait: 0
  })
  expect(fingerprintMatchesRootRun(fp, waitingRun)).toBe(true)
  expect(fingerprintMatchesRootRun(fp, { ...waitingRun, version: 6 })).toBe(false)
  expect(fingerprintMatchesActivity(fp, {
    runId: 'run-1',
    attemptId: 'attempt-1',
    seq: 1,
    version: 5,
    status: 'waiting',
    updatedAt: 2000,
    pendingAsk: 1,
    pendingPermission: 0
  })).toBe(true)
  expect(fingerprintMatchesActivity(fp, {
    runId: 'run-1',
    attemptId: 'attempt-1',
    seq: 1,
    version: 5,
    status: 'running',
    updatedAt: 2001,
    pendingAsk: 0,
    pendingPermission: 0
  })).toBe(false)

  const emptyFp = buildVersionFingerprint(undefined, null)
  expect(fingerprintMatchesRootRun(emptyFp, undefined)).toBe(true)
  expect(fingerprintMatchesActivity(emptyFp, undefined)).toBe(true)
  expect(fingerprintMatchesRootRun(emptyFp, waitingRun)).toBe(false)
})

test('source-guard waits stay out of the approval counter in fingerprints', () => {
  const run = makeRun({
    status: 'waiting',
    version: 6,
    pending: [
      { kind: 'permission', requestId: 'req-source', toolCallId: 'call-source', toolName: 'write_file', args: {},
        options: ['pause', 'recheck', 'rebuild', 'skip'], status: 'pending',
        sourceChangeWait: { mode: 'external-writer', startedAt: 1, pollMs: 1000, stableWindowMs: 1000, blockers: [{ kind: 'run', id: 'other', status: 'running' }] } },
      { kind: 'permission', requestId: 'req-approval', toolCallId: 'call-approval', toolName: 'execute_cmd', args: {}, status: 'pending' }
    ]
  })
  const fp = buildVersionFingerprint(run, null)
  expect(fp.pendingSourceWait).toBe(1)
  expect(fp.pendingPermission).toBe(1)
  expect(fingerprintMatchesRootRun(fp, run)).toBe(true)
  const activity = { runId: 'run-1', attemptId: 'attempt-1', seq: 1, version: 6, status: 'waiting' as const,
    updatedAt: 2000, pendingAsk: 0, pendingPermission: 1, pendingSourceWait: 1 }
  expect(fingerprintMatchesActivity(fp, activity)).toBe(true)
  expect(fingerprintMatchesActivity(fp, { ...activity, pendingSourceWait: 0, pendingPermission: 2 })).toBe(false)
  // Legacy activity rows without the counter compare as zero, not as a mismatch.
  const legacyFp = buildVersionFingerprint(makeRun({ status: 'waiting' }), null)
  expect(fingerprintMatchesActivity(legacyFp, { runId: 'run-1', attemptId: 'attempt-1', seq: 1, version: 3,
    status: 'waiting', updatedAt: 2000, pendingAsk: 0, pendingPermission: 0 })).toBe(true)
})

test('global sessionViewCache clears on disconnect or engine switch, marks stale on readiness transition, and evicts on history invalidation', () => {
  try {
    publishEngineSource({ mode: 'remote', baseUrl: 'http://svc-a.fixture', instanceId: 'inst-a', phase: 'ready' })
    const genA = getEngineSource()
    const keyA = getEngineStorageKey()
    sessionViewCache.put(makeSnapshot({ engineSource: genA, storageKey: keyA, sessionId: 's-keep' }))
    sessionViewCache.put(makeSnapshot({ engineSource: genA, storageKey: keyA, sessionId: 's-drop' }))
    expect(sessionViewCache.has(genA, keyA, 's-keep')).toBe(true)

    // History mutation invalidation removes only the target session.
    invalidateHistoryRuntimeCache('s-drop')
    expect(sessionViewCache.has(genA, keyA, 's-drop')).toBe(false)
    expect(sessionViewCache.has(genA, keyA, 's-keep')).toBe(true)

    // Transitioning ready -> disconnected bumps generation and clears cached views immediately.
    publishEngineSource({ mode: 'remote', baseUrl: 'http://svc-a.fixture', instanceId: 'inst-a', phase: 'disconnected' })
    const genDisconnected = getEngineSource()
    expect(genDisconnected).toBe(genA + 1)
    expect(sessionViewCache.stats().size).toBe(0)

    // Same-instance readiness transition (disconnected -> ready) does not bump generation, and marks any entries stale.
    sessionViewCache.put(makeSnapshot({ engineSource: genDisconnected, storageKey: keyA, sessionId: 's-reconnect' }))
    publishEngineSource({ mode: 'remote', baseUrl: 'http://svc-a.fixture', instanceId: 'inst-a', phase: 'ready' })
    expect(getEngineSource()).toBe(genDisconnected)
    expect(sessionViewCache.peek(genDisconnected, keyA, 's-reconnect')?.stale).toBe(true)

    // Switching engine instance increments generation and clears all cached views.
    publishEngineSource({ mode: 'remote', baseUrl: 'http://svc-b.fixture', instanceId: 'inst-b', phase: 'ready' })
    expect(getEngineSource()).not.toBe(genDisconnected)
    expect(sessionViewCache.stats().size).toBe(0)
  } finally {
    publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle' })
  }
})

test('standalone file revert invalidates only the affected cached session', async () => {
  try {
    publishEngineSource({ mode: 'remote', baseUrl: 'http://svc-revert.fixture', instanceId: 'inst-revert', phase: 'ready' })
    const gen = getEngineSource()
    const key = getEngineStorageKey()
    sessionViewCache.put(makeSnapshot({ engineSource: gen, storageKey: key, sessionId: 's-reverted' }))
    sessionViewCache.put(makeSnapshot({ engineSource: gen, storageKey: key, sessionId: 's-untouched' }))

    await revertChanges(
      async () => ({
        results: [{ id: 'chg-1', path: 'a.txt', status: 'reverted' }],
        total: 1,
        reverted: 1,
        conflicts: 0,
        unavailable: 0,
        failed: 0
      }) as never,
      { sessionId: 's-reverted', ids: ['chg-1'] }
    )

    expect(sessionViewCache.has(gen, key, 's-reverted')).toBe(false)
    expect(sessionViewCache.has(gen, key, 's-untouched')).toBe(true)
  } finally {
    publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle' })
  }
})

test('SessionTurnTodoLedger snapshot and restore preserve turn ownership across session switches', () => {
  const ledger = new SessionTurnTodoLedger()
  ledger.update({ todos: [{ id: 't1', content: 'task 1', status: 'in_progress' }], turnId: 'turn-a' })
  ledger.update({
    todos: [
      { id: 't1', content: 'task 1', status: 'completed' },
      { id: 't2', content: 'task 2', status: 'in_progress' }
    ],
    turnId: 'turn-b'
  })
  const frozen = ledger.snapshot()

  ledger.reset()
  expect(ledger.assign([{ id: 'g1', identity: 'conversation:turn-a' }]).size).toBe(0)

  ledger.restore(frozen)
  const assigned = ledger.assign([
    { id: 'g1', identity: 'conversation:turn-a' },
    { id: 'g2', identity: 'conversation:turn-b' }
  ])
  expect(assigned.get('g1')?.map(item => item.content)).toEqual(['task 1'])
  expect(assigned.get('g2')?.map(item => item.content)).toEqual(['task 2'])
})

test('recovery attribution keeps an old plan on its own turn while a later turn runs', () => {
  const ledger = new SessionTurnTodoLedger()
  const oldTodos = [
    { id: 'o1', title: '旧轮步骤一', status: 'done' as const, priority: 'medium' as const },
    { id: 'o2', title: '旧轮步骤二', status: 'done' as const, priority: 'medium' as const }
  ]
  const newTodos = [{ id: 'n1', title: '新轮步骤', status: 'in_progress' as const, priority: 'medium' as const }]
  // Recovery replays the whole session table without per-item identity.
  ledger.update({ todos: [...oldTodos, ...newTodos] })
  ledger.attribute(new Map([['o1', 'conversation:turn-a'], ['o2', 'conversation:turn-a'], ['n1', 'conversation:turn-b']]))
  const assigned = ledger.assign([
    { id: 'g1', identity: 'conversation:turn-a' },
    { id: 'g2', identity: 'conversation:turn-b' }
  ])
  expect(assigned.get('g1')?.map(item => item.id)).toEqual(['o1', 'o2'])
  expect(assigned.get('g2')?.map(item => item.id)).toEqual(['n1'])
  expect(assigned.has('')).toBe(false)
  // A later whole-table frame from the running turn must not steal old ids.
  ledger.update({ todos: [...oldTodos, ...newTodos], turnId: 'turn-b' }, 'run:run-b')
  expect(ledger.assign([{ id: 'g1', identity: 'conversation:turn-a' }, { id: 'g2', identity: 'conversation:turn-b' }]).get('g1')?.map(item => item.id)).toEqual(['o1', 'o2'])
})

test('owned todos whose turn is not loaded never leak into the tail card', () => {
  const ledger = new SessionTurnTodoLedger()
  ledger.update({ todos: [{ id: 'o1', title: '旧轮步骤', status: 'done', priority: 'medium' }], turnId: 'turn-a' })
  // Partial history: only the later turn is loaded and running.
  expect(ledger.assign([{ id: 'g2', identity: 'conversation:turn-b' }]).size).toBe(0)
  // Legacy rows without any origin remain visible at the tail.
  const legacy = new SessionTurnTodoLedger()
  legacy.update({ todos: [{ id: 'l1', title: '无归属步骤', status: 'in_progress', priority: 'medium' }] })
  expect(legacy.assign([{ id: 'g2', identity: 'conversation:turn-b' }]).get('')?.map(item => item.id)).toEqual(['l1'])
})

test('sessionTodoOrigins credits creation, not later plan touches', () => {
  const planReceipt = (ids: string[]): string => JSON.stringify({ plan: ids.map(id => ({ id, step: id, status: 'done' })) })
  const message = (turn: string, tools: ChatMessage['tools']): ChatMessage => ({
    id: `m-${turn}-${tools[0]?.id ?? 'x'}`, role: 'assistant', conversationId: turn, content: '', thinking: '',
    tools, items: [], status: 'done', createdAt: 1
  })
  const origins = sessionTodoOrigins([
    message('turn-a', [{ id: 'p1', name: 'plan_update', args: '{}', result: planReceipt(['o1', 'o2']), state: 'done' }]),
    message('turn-b', [
      { id: 'p2', name: 'plan_update', args: '{}', result: planReceipt(['o1', 'o2', 'n1']), state: 'done' },
      { id: 'c1', name: 'todo_create', args: '{}', result: '已创建待办 [n2]: 新轮待办', state: 'done' },
      { id: 'p3', name: 'plan_update', args: '{}', result: planReceipt(['failed']), state: 'error' }
    ])
  ])
  expect(origins.get('o1')).toBe('conversation:turn-a')
  expect(origins.get('o2')).toBe('conversation:turn-a')
  expect(origins.get('n1')).toBe('conversation:turn-b')
  expect(origins.get('n2')).toBe('conversation:turn-b')
  expect(origins.has('failed')).toBe(false)
})

test('command-job-store parks up to 6 recent sessions while releasing output buffers immediately on switch', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const makeJob = (sessionId: string, jobId: string): CommandJobSnapshot => ({
    schemaVersion: 1,
    jobId,
    sessionId,
    ownerSessionId: sessionId,
    version: 1,
    status: 'succeeded',
    command: 'echo',
    args: [sessionId],
    cwd: '/fixture',
    background: true,
    createdAt: 1,
    updatedAt: 2,
    exitCode: 0,
    signal: null,
    cursor: 10,
    earliestCursor: 0
  })
  try {
    publishEngineSource({ mode: 'remote', baseUrl: 'http://cmd-lru.fixture', instanceId: 'cmd-lru', phase: 'ready' })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        aether: {
          engine: {
            request: async (input: EngineRequestInput) => {
              const sid = String((input.query as { sessionId?: string } | undefined)?.sessionId ?? 's1')
              const page: CommandJobOutput = {
                job: makeJob(sid, `job-${sid}`),
                entries: [{ seq: 1, stream: 'stdout', text: 'line\n' }],
                nextCursor: 1,
                nextOffset: 0,
                earliestCursor: 0,
                truncated: false,
                hasMore: false
              }
              return { ok: true, code: 200, data: page }
            }
          }
        }
      }
    })

    for (let i = 1; i <= 7; i++) {
      const sid = `s${i}`
      activateCommandSession(sid, 'work')
      ingestCommandJob(makeJob(sid, `job-${sid}`))
      if (i === 1) {
        await refreshCommandOutput(sid, `job-${sid}`)
        expect(getCommandOutputCacheUsage().jobs).toBe(1)
      }
      if (i === 2) {
        // Switching away from s1 drops output buffer immediately while keeping job metadata.
        expect(getCommandOutputCacheUsage().jobs).toBe(0)
        expect(getCommandJobs('s1').map(job => job.jobId)).toEqual(['job-s1'])
      }
    }

    // Limit is 6 sessions total, so oldest parked session (s1) is evicted when s7 activates.
    expect(getCommandJobs('s1')).toEqual([])
    expect(getCommandJobs('s2').map(job => job.jobId)).toEqual(['job-s2'])
    expect(getCommandJobs('s7').map(job => job.jobId)).toEqual(['job-s7'])

    forgetCommandSession('s7')
    expect(getCommandJobs('s7')).toEqual([])
    deactivateCommandSession('work')
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle' })
  }
})
