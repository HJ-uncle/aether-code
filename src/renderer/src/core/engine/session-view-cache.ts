import { estimateMessageBytes } from './message-bytes'
import type { EngineTodo } from '@shared/ipc'
import type { RootRun, RootRunStatus } from '@shared/root-run'
import type { SessionUsageAnchor } from '@renderer/features/conversation/shared/session-usage'
import type { SessionTurnTodoLedgerSnapshot } from '@renderer/features/conversation/turn-todos'
import type { SessionTaskActivity, TaskStatus } from '@renderer/features/sessions/state'
import type { ArchivePageInfo, ArchiveWindow } from './archive-pages'
import type { ChatRecoverySnapshot } from './chat-recovery'
import type { DisplayHistoryCache } from './display-history'
import { getRevertReport, subscribeReverts, type RevertReport } from './change-revert'
import { isSourceChangeWaitPending } from './pending'
import { isEngineReady, subscribeEngineReadiness, subscribeEngineSource } from './source'
import type { StreamRecoveryNotice } from './stream-recovery-notice'
import type { ChatMessage, ChatSessionModelContext } from './useChat'

export const DEFAULT_SESSION_VIEW_CACHE_MAX_ENTRIES = 24
export const DEFAULT_SESSION_VIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024
const MIN_ENTRY_ESTIMATED_BYTES = 4096

export interface SessionViewVersionFingerprint {
  runId?: string
  attemptId?: string
  seq?: number
  version?: number
  status?: RootRunStatus
  lastEventId?: string | null
  pendingAsk: number
  pendingPermission: number
  /** Auto-resuming source-guard waits, kept out of the approval counter. */
  pendingSourceWait: number
}

export interface SessionViewSnapshot {
  engineSource: number
  storageKey: string
  sessionId: string
  messages: ChatMessage[]
  displayHistory: DisplayHistoryCache | null
  displayLiveTurnIds: string[]
  displayUnsupported: boolean
  historyCompacted: boolean
  forkOrigin: ChatRecoverySnapshot['forkOrigin'] | null
  archiveExpanded: boolean
  archiveWindow: ArchiveWindow | undefined
  archiveRemaining: number | null
  archivePage: ArchivePageInfo | null
  restoredEmpty: boolean
  sessionModel: ChatSessionModelContext | null
  sessionUsageAnchor: SessionUsageAnchor | null
  usageSyncNotice: string | null
  todos: EngineTodo[]
  todoLedger: SessionTurnTodoLedgerSnapshot
  todoToolOwners: Array<[string, string]>
  lastTodoTool: string | null
  rootRuns: RootRun[]
  activeRunId: string | null
  consumedEventId: string | null
  recoveryNotice: StreamRecoveryNotice | null
  streaming: boolean
  versionFingerprint: SessionViewVersionFingerprint
  stale: boolean
  archived: boolean
  capturedAt: number
}

export interface CachedSessionView extends SessionViewSnapshot {
  estimatedBytes: number
}

export interface SessionViewCacheOptions {
  maxEntries?: number
  maxEstimatedBytes?: number
  estimateBytes?: (snapshot: SessionViewSnapshot) => number
}

export function sessionViewCacheKey(engineSource: number, storageKey: string, sessionId: string): string {
  return `${engineSource}\0${storageKey}\0${sessionId}`
}

export function buildVersionFingerprint(
  run: RootRun | undefined,
  lastEventId: string | null
): SessionViewVersionFingerprint {
  if (!run) {
    return { lastEventId, pendingAsk: 0, pendingPermission: 0, pendingSourceWait: 0 }
  }
  let pendingAsk = 0
  let pendingPermission = 0
  let pendingSourceWait = 0
  if (run.status === 'waiting' && Array.isArray(run.pending)) {
    for (const item of run.pending) {
      if (item.status !== 'pending') continue
      if (item.kind === 'ask') pendingAsk++
      // Same classification as the live pending cards so cache staleness and
      // task badges agree on what actually needs a user approval.
      else if (isSourceChangeWaitPending(item, run.runId)) pendingSourceWait++
      else if (item.kind === 'permission') pendingPermission++
    }
  }
  return {
    runId: run.runId,
    attemptId: run.attemptId,
    seq: run.seq,
    version: run.version,
    status: run.status,
    lastEventId,
    pendingAsk,
    pendingPermission,
    pendingSourceWait
  }
}

export function fingerprintMatchesActivity(
  fingerprint: SessionViewVersionFingerprint,
  activity: SessionTaskActivity | undefined
): boolean {
  if (!activity) return !fingerprint.runId
  return (
    fingerprint.runId === activity.runId &&
    fingerprint.attemptId === activity.attemptId &&
    fingerprint.seq === activity.seq &&
    fingerprint.version === activity.version &&
    fingerprint.status === activity.status &&
    fingerprint.pendingAsk === activity.pendingAsk &&
    fingerprint.pendingPermission === activity.pendingPermission &&
    (fingerprint.pendingSourceWait ?? 0) === (activity.pendingSourceWait ?? 0)
  )
}

export interface CachedViewOptions {
  activity?: SessionTaskActivity
  status?: TaskStatus
  archived?: boolean
}

/** A stale transcript can be reconciled in place, but never publish obsolete live controls. */
export function shouldSkipCachedView(snapshot: SessionViewSnapshot, options?: CachedViewOptions): boolean {
  const activity = options?.activity
  const status = activity?.status ?? options?.status
  const fingerprint = snapshot.versionFingerprint
  const terminal = status !== undefined && status !== 'running' && status !== 'waiting' && status !== 'draft'
  if (!snapshot.stale && !terminal && (!activity || fingerprintMatchesActivity(fingerprint, activity))) return false

  const live = (value?: RootRunStatus): boolean => value === 'running' || value === 'waiting'
  return snapshot.streaming || live(fingerprint.status) || snapshot.rootRuns.some(run => live(run.status)) ||
    snapshot.messages.some(message => message.role === 'assistant' && (
      message.status === 'streaming' || message.status === 'waiting' || live(message.run?.status) ||
      (message.pending && message.pending.status !== 'answered' && message.answered === undefined) ||
      message.interactions?.some(item => item.status === 'pending')
    ))
}

function terminalRootRunStatus(options?: CachedViewOptions): RootRunStatus {
  const activityStatus = options?.activity?.status
  if (
    activityStatus === 'succeeded' ||
    activityStatus === 'failed' ||
    activityStatus === 'cancelled' ||
    activityStatus === 'interrupted'
  ) {
    return activityStatus
  }
  switch (options?.status) {
    case 'error':
      return 'failed'
    case 'stopped':
      return 'cancelled'
    case 'interrupted':
      return 'interrupted'
    default:
      return 'succeeded'
  }
}

function settleLiveRun(run: RootRun, settledStatus: RootRunStatus): RootRun {
  const live = run.status === 'running' || run.status === 'waiting'
  const hasPending = run.pending.some(item => item.status === 'pending')
  if (!live && !hasPending) return run
  return {
    ...run,
    status: live ? settledStatus : run.status,
    pending: hasPending ? run.pending.filter(item => item.status !== 'pending') : run.pending
  }
}

/**
 * Prepare a cached view for synchronous hydration.
 *
 * When a background session has already reached a terminal state (e.g. done)
 * while its cached view was captured mid-stream, strip all obsolete live
 * controls/spinners/pending prompts so we can enter the target session in the
 * same frame and let reconcileCachedView swap in the final transcript in place.
 */
export function sanitizeCachedViewForHydration(
  snapshot: SessionViewSnapshot,
  options?: CachedViewOptions
): { snapshot: SessionViewSnapshot; sanitized: boolean } | null {
  if (!shouldSkipCachedView(snapshot, options)) {
    return { snapshot, sanitized: false }
  }
  const activity = options?.activity
  const status = activity?.status ?? options?.status
  const terminal = status !== undefined && status !== 'running' && status !== 'waiting' && status !== 'draft'
  if (!terminal || snapshot.messages.length === 0) return null

  const settledRunStatus = terminalRootRunStatus(options)
  const rootRuns = snapshot.rootRuns.map(run => settleLiveRun(run, settledRunStatus))
  const messages = snapshot.messages.map(message => {
    if (message.role !== 'assistant') return message
    const settledRun = message.run ? settleLiveRun(message.run, settledRunStatus) : message.run
    const hasLiveTool = message.tools.some(tool => tool.state === 'running' || tool.state === 'waiting')
    const settledTools = hasLiveTool
      ? message.tools.map(tool => (tool.state === 'running' || tool.state === 'waiting' ? { ...tool, state: 'done' as const } : tool))
      : message.tools
    const hasStalePending = Boolean(message.pending && message.pending.status !== 'answered' && message.answered === undefined)
    const hasStaleInteraction = Boolean(message.interactions?.some(item => item.status === 'pending'))
    const settledInteractions = hasStaleInteraction
      ? message.interactions!.filter(item => item.status !== 'pending')
      : message.interactions
    const needsStatusSettle = message.status === 'streaming' || message.status === 'waiting'
    if (!needsStatusSettle && settledRun === message.run && !hasLiveTool && !hasStalePending && !hasStaleInteraction) {
      return message
    }
    return {
      ...message,
      status: needsStatusSettle ? ('done' as const) : message.status,
      ...(hasStalePending ? { pending: undefined } : {}),
      ...(hasStaleInteraction ? { interactions: settledInteractions?.length ? settledInteractions : undefined } : {}),
      ...(hasLiveTool ? { tools: settledTools } : {}),
      ...(settledRun !== message.run ? { run: settledRun } : {})
    }
  })

  return {
    sanitized: true,
    snapshot: {
      ...snapshot,
      messages,
      rootRuns,
      activeRunId: null,
      streaming: false,
      stale: true
    }
  }
}

export function fingerprintMatchesRootRun(
  fingerprint: SessionViewVersionFingerprint,
  run: RootRun | undefined
): boolean {
  if (!run) return !fingerprint.runId
  const incoming = buildVersionFingerprint(run, fingerprint.lastEventId ?? null)
  return (
    fingerprint.runId === incoming.runId &&
    fingerprint.attemptId === incoming.attemptId &&
    fingerprint.seq === incoming.seq &&
    fingerprint.version === incoming.version &&
    fingerprint.status === incoming.status &&
    fingerprint.pendingAsk === incoming.pendingAsk &&
    fingerprint.pendingPermission === incoming.pendingPermission &&
    (fingerprint.pendingSourceWait ?? 0) === (incoming.pendingSourceWait ?? 0)
  )
}

/** A persisted page has no SSE cursor. During the replay grace period status
 * can still advertise one for exactly the success already shown by the page. */
export function fingerprintMatchesStatus(
  fingerprint: SessionViewVersionFingerprint,
  run: RootRun | undefined,
  status: { finished?: boolean; lastEventId: string | null }
): boolean {
  if (!fingerprintMatchesRootRun(fingerprint, run)) return false
  if (!status.lastEventId || status.lastEventId === fingerprint.lastEventId) return true
  return fingerprint.lastEventId === null && status.finished === true && run?.status === 'succeeded'
}

export function estimateSessionViewBytes(snapshot: SessionViewSnapshot): number {
  const seen = new Set<ChatMessage>()
  let bytes = 1024
  for (const message of snapshot.messages) {
    if (seen.has(message)) continue
    seen.add(message)
    bytes += estimateMessageBytes(message)
  }
  if (snapshot.displayHistory) {
    bytes += snapshot.displayHistory.page.turns.length * 160
    for (const body of snapshot.displayHistory.bodies.values()) {
      for (const message of body) {
        if (seen.has(message)) continue
        seen.add(message)
        bytes += estimateMessageBytes(message)
      }
    }
  }
  bytes += snapshot.rootRuns.length * 384 + snapshot.todos.length * 128
  return Math.max(MIN_ENTRY_ESTIMATED_BYTES, bytes)
}

/**
 * Bounded LRU pool of frozen session views scoped by (engineSource, storageKey, sessionId).
 * Evicts archived sessions before active ones and fences late writes with an invalidation clock.
 */
export class SessionViewCache {
  private readonly entries = new Map<string, CachedSessionView>()
  private readonly invalidatedAt = new Map<string, number>()
  private readonly maxEntries: number
  private readonly maxEstimatedBytes: number
  private readonly estimateBytes: (snapshot: SessionViewSnapshot) => number
  private totalEstimatedBytes = 0
  private invalidationSeq = 0
  private clearedAtSeq = 0

  constructor(options: SessionViewCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SESSION_VIEW_CACHE_MAX_ENTRIES)
    this.maxEstimatedBytes = Math.max(MIN_ENTRY_ESTIMATED_BYTES, options.maxEstimatedBytes ?? DEFAULT_SESSION_VIEW_CACHE_MAX_BYTES)
    this.estimateBytes = options.estimateBytes ?? estimateSessionViewBytes
  }

  captureVersion(): number {
    return this.invalidationSeq
  }

  has(engineSource: number, storageKey: string, sessionId: string): boolean {
    return this.entries.has(sessionViewCacheKey(engineSource, storageKey, sessionId))
  }

  /** Read without disturbing LRU recency (used by background status pollers). */
  peek(engineSource: number, storageKey: string, sessionId: string): CachedSessionView | undefined {
    return this.entries.get(sessionViewCacheKey(engineSource, storageKey, sessionId))
  }

  /** Read and promote to most-recently-used. */
  get(engineSource: number, storageKey: string, sessionId: string): CachedSessionView | undefined {
    const key = sessionViewCacheKey(engineSource, storageKey, sessionId)
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  put(snapshot: SessionViewSnapshot, expectedSeq?: number): boolean {
    const key = sessionViewCacheKey(snapshot.engineSource, snapshot.storageKey, snapshot.sessionId)
    if (expectedSeq !== undefined) {
      if (expectedSeq < this.clearedAtSeq) return false
      const fenced = this.invalidatedAt.get(key)
      if (fenced !== undefined && expectedSeq < fenced) return false
    }
    const estimatedBytes = Math.max(MIN_ENTRY_ESTIMATED_BYTES, this.estimateBytes(snapshot))
    const previous = this.entries.get(key)
    if (previous) {
      this.totalEstimatedBytes -= previous.estimatedBytes
      this.entries.delete(key)
    }
    if (estimatedBytes > this.maxEstimatedBytes) {
      return false
    }
    const entry: CachedSessionView = { ...snapshot, estimatedBytes }
    this.entries.set(key, entry)
    this.totalEstimatedBytes += estimatedBytes
    this.evictIfNeeded(key)
    return true
  }

  markStale(engineSource: number, storageKey: string, sessionId: string): void {
    const entry = this.entries.get(sessionViewCacheKey(engineSource, storageKey, sessionId))
    if (entry) entry.stale = true
  }

  markAllStale(): void {
    for (const entry of this.entries.values()) entry.stale = true
  }

  setArchived(engineSource: number, storageKey: string, sessionId: string, archived: boolean): void {
    const entry = this.entries.get(sessionViewCacheKey(engineSource, storageKey, sessionId))
    if (entry) entry.archived = archived
  }

  invalidate(engineSource: number, storageKey: string, sessionId: string): void {
    const key = sessionViewCacheKey(engineSource, storageKey, sessionId)
    this.invalidationSeq++
    this.invalidatedAt.set(key, this.invalidationSeq)
    this.removeKey(key)
    this.pruneInvalidationLog()
  }

  forget(engineSource: number, storageKey: string, sessionId: string): void {
    this.invalidate(engineSource, storageKey, sessionId)
  }

  forgetSession(sessionId: string): void {
    const suffix = `\0${sessionId}`
    this.invalidationSeq++
    for (const key of [...this.entries.keys()]) {
      if (key.endsWith(suffix)) {
        this.invalidatedAt.set(key, this.invalidationSeq)
        this.removeKey(key)
      }
    }
    this.pruneInvalidationLog()
  }

  clear(): void {
    this.invalidationSeq++
    this.clearedAtSeq = this.invalidationSeq
    this.entries.clear()
    this.invalidatedAt.clear()
    this.totalEstimatedBytes = 0
  }

  invalidateByPredicate(predicate: (entry: CachedSessionView) => boolean): void {
    const matched: string[] = []
    for (const [key, entry] of this.entries) {
      if (predicate(entry)) matched.push(key)
    }
    if (!matched.length) return
    this.invalidationSeq++
    for (const key of matched) {
      this.invalidatedAt.set(key, this.invalidationSeq)
      this.removeKey(key)
    }
    this.pruneInvalidationLog()
  }

  stats(): { size: number; estimatedBytes: number; keys: string[] } {
    return {
      size: this.entries.size,
      estimatedBytes: this.totalEstimatedBytes,
      keys: [...this.entries.keys()]
    }
  }

  private removeKey(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.totalEstimatedBytes -= entry.estimatedBytes
    this.entries.delete(key)
  }

  private evictIfNeeded(protectedKey: string): void {
    while (this.entries.size > this.maxEntries || (this.totalEstimatedBytes > this.maxEstimatedBytes && this.entries.size > 1)) {
      let victim: string | undefined
      for (const [key, entry] of this.entries) {
        if (key === protectedKey) continue
        if (entry.archived) {
          victim = key
          break
        }
      }
      if (!victim) {
        for (const key of this.entries.keys()) {
          if (key === protectedKey) continue
          victim = key
          break
        }
      }
      if (!victim) break
      this.removeKey(victim)
    }
  }

  private pruneInvalidationLog(): void {
    if (this.invalidatedAt.size <= 128) return
    const excess = this.invalidatedAt.size - 64
    let removed = 0
    for (const key of this.invalidatedAt.keys()) {
      this.invalidatedAt.delete(key)
      if (++removed >= excess) break
    }
  }
}

export const sessionViewCache = new SessionViewCache()

const observedRevertReports = new Map<string, RevertReport>()

// Any engine generation change (switch, disconnect, account change) drops all cached views.
subscribeEngineSource(() => {
  observedRevertReports.clear()
  sessionViewCache.clear()
})

// Same-instance reconnect re-enters ready without bumping generation; force background reconciliation.
subscribeEngineReadiness(() => {
  if (isEngineReady()) sessionViewCache.markAllStale()
})

// Standalone or conversation file reverts invalidate only the affected cached session.
subscribeReverts(() => {
  sessionViewCache.invalidateByPredicate(entry => {
    const report = getRevertReport(entry.sessionId)
    if (!report) {
      observedRevertReports.delete(entry.sessionId)
      return false
    }
    if (observedRevertReports.get(entry.sessionId) === report) return false
    observedRevertReports.set(entry.sessionId, report)
    return true
  })
})
