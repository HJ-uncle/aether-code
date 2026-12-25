import { normalizeRootRunCompaction, normalizeRootRunRequestConfig, type RootRun } from '@shared/root-run'
import { parseEngineStreamCursor } from '@shared/stream-event'
import { createSessionUsageAnchor } from '@renderer/features/conversation/shared/session-usage'
import { SessionTurnTodoLedger, sessionTodoToolOwners } from '@renderer/features/conversation/turn-todos'
import type { SessionTaskActivity, TaskStatus } from '@renderer/features/sessions/state'
import { restoreChatSnapshot, type ChatRecoverySnapshot } from './chat-recovery'
import * as engine from './client'
import { attachCommandJobs } from './command-job-state'
import { getCommandJobs, ingestCommandJob } from './command-job-store'
import { snapshotDisplayCache } from './display-history'
import { latestKnownRootRun } from './idle-root-discovery'
import { mergeRootRun } from './root-run-state'
import {
  buildVersionFingerprint,
  fingerprintMatchesActivity,
  sessionViewCache,
  shouldSkipCachedView,
  type SessionViewSnapshot
} from './session-view-cache'
import { getEngineSource, isEngineReady } from './source'
import { snapshotRecoveryNotice } from './stream-recovery-notice'
import { attachSubagentRuns } from './subagent-state'
import { getSubagentRuns, ingestSubagentRun } from './subagent-store'

export interface BuildSessionViewSnapshotParams {
  engineSource: number
  storageKey: string
  sessionId: string
  archived?: boolean
  now?: number
}

/**
 * Build a frozen SessionViewSnapshot from a persisted ChatRecoverySnapshot
 * using the same replay and display-window rules as foreground restoreSession.
 */
export function buildSessionViewSnapshotFromRecovery(
  snapshot: ChatRecoverySnapshot,
  params: BuildSessionViewSnapshotParams
): SessionViewSnapshot {
  const { engineSource, storageKey, sessionId, archived = false, now = Date.now() } = params
  const restored = restoreChatSnapshot(snapshot)

  for (const job of snapshot.commandJobs ?? []) ingestCommandJob(job)
  for (const run of snapshot.subagentRuns ?? []) ingestSubagentRun(run)

  const rootRunsMap = new Map<string, RootRun>()
  const recoveryRuns = snapshot.executionRecovery?.schemaVersion === 1
    ? snapshot.executionRecovery.runs
    : snapshot.runs
  for (const run of recoveryRuns) rootRunsMap.set(run.runId, run)
  for (const run of snapshot.runs) {
    const previous = rootRunsMap.get(run.runId)
    const merged = previous ? mergeRootRun(previous, run) : run
    if (merged !== previous) rootRunsMap.set(run.runId, merged)
  }
  if (snapshot.run) rootRunsMap.set(snapshot.run.runId, snapshot.run)
  if (snapshot.executionRun) rootRunsMap.set(snapshot.executionRun.runId, snapshot.executionRun)

  const configuredRun =
    snapshot.executionRun ??
    snapshot.run ??
    [...snapshot.runs]
      .filter(run => run.sessionId === sessionId)
      .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0]

  const sessionModel = {
    source: engineSource,
    sessionId,
    modelId: configuredRun?.modelId,
    runId: configuredRun?.runId,
    requestConfig: normalizeRootRunRequestConfig(configuredRun?.requestConfig),
    compaction: normalizeRootRunCompaction(configuredRun?.compaction)
  }

  for (const message of restored.messages) {
    for (const tool of message.tools) {
      if (tool.subagent) ingestSubagentRun(tool.subagent)
      if (tool.commandJob) ingestCommandJob(tool.commandJob)
    }
  }

  const restoredMessages = attachCommandJobs(
    attachSubagentRuns(restored.messages, getSubagentRuns(sessionId), true),
    getCommandJobs(sessionId),
    sessionId
  )

  const todoToolOwners = sessionTodoToolOwners(restored.messages)
  const lastTodoTool =
    restored.messages
      .flatMap(message => message.tools)
      .findLast(tool => todoToolOwners.has(tool.id))?.id ?? null

  const todoLedger = new SessionTurnTodoLedger()
  todoLedger.update({ todos: restored.todos })
  todoLedger.attribute(restored.todoOrigins)

  const sessionUsageAnchor = createSessionUsageAnchor(
    restoredMessages,
    snapshot.sessionUsage,
    snapshot.sessionSubagentUsage,
    snapshot.subagentRuns,
    snapshot.publishedUsage
  )

  const historyCompacted =
    Boolean(snapshot.historyCompacted) ||
    snapshot.history.some(row => row.role === 'system' && row.metadata?.isCompactSummary === true)

  const isEmptySession =
    !rootRunsMap.size && !snapshot.history.length && !snapshot.historyCompacted && !snapshot.forkOrigin

  const initialDisplay = isEmptySession ? null : snapshotDisplayCache(snapshot, null)
  if (initialDisplay) {
    for (const run of initialDisplay.page.rootRuns ?? []) {
      const prior = rootRunsMap.get(run.runId)
      const merged = prior ? mergeRootRun(prior, run) : run
      if (merged !== prior) rootRunsMap.set(run.runId, merged)
    }
  }

  const latestRun = latestKnownRootRun(sessionId, rootRunsMap.values(), null)

  return {
    engineSource,
    storageKey,
    sessionId,
    messages: restoredMessages,
    displayHistory: initialDisplay,
    displayLiveTurnIds: [],
    displayUnsupported: false,
    historyCompacted,
    forkOrigin: snapshot.forkOrigin ?? null,
    archiveExpanded: false,
    archiveWindow: undefined,
    archiveRemaining: null,
    archivePage: null,
    restoredEmpty: isEmptySession,
    sessionModel,
    sessionUsageAnchor,
    usageSyncNotice: null,
    todos: restored.todos,
    todoLedger: todoLedger.snapshot(),
    todoToolOwners: [...todoToolOwners.entries()],
    lastTodoTool,
    rootRuns: [...rootRunsMap.values()],
    activeRunId: null,
    consumedEventId: snapshot.eventId,
    recoveryNotice: snapshotRecoveryNotice(snapshot, null),
    streaming: false,
    versionFingerprint: buildVersionFingerprint(latestRun, snapshot.eventId),
    stale: false,
    archived,
    capturedAt: now
  }
}

export interface PrewarmCompletedSessionParams {
  sessionId: string
  engineSource: number
  storageKey: string
  activity?: SessionTaskActivity
  status?: TaskStatus
  archived?: boolean
  isStillEligible: () => boolean
}

// Keep background prewarm strictly serialized (max 1 in-flight request) so
// multiple concurrent completions never compete with foreground interactions.
let prewarmTail: Promise<void> = Promise.resolve()

function enqueuePrewarm<T>(work: () => Promise<T>): Promise<T> {
  const next = prewarmTail.then(work, work)
  prewarmTail = next.then(() => undefined, () => undefined)
  return next
}

/**
 * Silently warm the LRU session view cache for a newly completed background
 * session so clicking its unread indicator hydrates synchronously in one frame.
 */
export function prewarmCompletedSessionView(params: PrewarmCompletedSessionParams): Promise<boolean> {
  const { sessionId, engineSource, storageKey, activity, status, archived = false, isStillEligible } = params
  if (!sessionId) return Promise.resolve(false)

  const existing = sessionViewCache.peek(engineSource, storageKey, sessionId)
  if (
    existing &&
    !existing.stale &&
    fingerprintMatchesActivity(existing.versionFingerprint, activity) &&
    !shouldSkipCachedView(existing, { activity, status, archived })
  ) {
    return Promise.resolve(true)
  }

  return enqueuePrewarm(async () => {
    if (!isStillEligible() || !isEngineReady() || getEngineSource() !== engineSource) return false

    const latestCached = sessionViewCache.peek(engineSource, storageKey, sessionId)
    if (
      latestCached &&
      !latestCached.stale &&
      fingerprintMatchesActivity(latestCached.versionFingerprint, activity) &&
      !shouldSkipCachedView(latestCached, { activity, status, archived })
    ) {
      return true
    }

    const cacheSeq = sessionViewCache.captureVersion()
    try {
      const capabilities = await engine.getSubagentCapabilities(undefined, 'background')
      // Child-recovery protocol acquires paged server leases; keep background
      // prewarm limited to self-contained persisted window snapshots.
      if (capabilities.childRecovery) return false
      if (!isStillEligible() || !isEngineReady() || getEngineSource() !== engineSource) return false

      const result = await engine.request<ChatRecoverySnapshot>({
        ...(capabilities.protocol === 2 ? { subagentProtocol: 2 as const } : {}),
        method: 'GET',
        path: '/chat/snapshot',
        query: { sessionId, initialDisplay: '1', displayMode: 'window' }
      })

      if (!isStillEligible() || !isEngineReady() || getEngineSource() !== engineSource) return false
      if (
        !result.ok ||
        !result.data ||
        result.data.schemaVersion !== 1 ||
        result.data.sessionId !== sessionId ||
        result.data.source !== 'persisted' ||
        !result.data.finished ||
        (result.data.eventId !== null && !parseEngineStreamCursor(result.data.eventId))
      ) {
        return false
      }

      const viewSnapshot = buildSessionViewSnapshotFromRecovery(result.data, {
        engineSource,
        storageKey,
        sessionId,
        archived
      })

      if (!isStillEligible() || !isEngineReady() || getEngineSource() !== engineSource) return false
      return sessionViewCache.put(viewSnapshot, cacheSeq)
    } catch {
      // Background prewarm is strictly advisory; foreground recovery remains authoritative.
      return false
    }
  })
}
