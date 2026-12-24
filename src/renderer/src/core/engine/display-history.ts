import type { RootRun } from '@shared/root-run'
import type { ChatRecoverySnapshot } from './chat-recovery'
import type { EngineHistoryRow } from './chat-history'
import { replayMessages, validProcessWindow } from './chat-history'
import { estimateMessageBytes } from './message-bytes'
import { isHistoryDisplayRow } from './history-page'
import { applyRootRuns, mergeRootRun, normalizeRootRun } from './root-run-state'
import { applyHistoryFinalResult } from './final-result'
import { isRootFollowupFor, normalizeRootFollowupMessage } from './root-followup-message'
import { peerDeliveryOrigin } from './peer-delivery-origin'
import type { ChatMessage, ToolActivity } from './useChat'

export type DisplayHistoryTurnOrigin = 'human' | 'peer' | 'system'

export interface DisplayHistoryTurn {
  userMessageId: string
  conversationId?: string
  preview: string
  createdAt?: number
  origin?: DisplayHistoryTurnOrigin
}
export type DisplayHistoryCompleteness = 'complete' | 'sqlite_compacted'
export interface DisplayHistoryPage {
  schemaVersion: 1
  grouping?: 'root'
  turns: DisplayHistoryTurn[]
  messages: EngineHistoryRow[]
  loadedTurnIds: string[]
  revision: string
  mutationRevision: string
  backend: 'jsonl' | 'sqlite'
  completeness: DisplayHistoryCompleteness
  /** Lightweight pages may stop before the requested turn count at a byte boundary. */
  pageTruncated?: boolean
  /** Root-run metadata for the materialized page; legacy engines may omit it. */
  rootRuns?: RootRun[]
}
export interface DisplayHistoryCache {
  sessionId: string
  page: DisplayHistoryPage
  bodies: ReadonlyMap<string, ChatMessage[]>
  /** A changed mutation epoch must not revive an unloaded, stale snapshot body. */
  invalidatedTurnIds: ReadonlySet<string>
}

export type DisplayHistoryErrorCode =
  | 'display.response_invalid'
  | 'display.loaded_ids_mismatch'
  | 'display.anchor_not_found'
  | 'display.user_turn_count_mismatch'
  | 'display.revision_changed'
  | 'display.turns_omitted_invalid'
  | 'display.duplicate_message_id'
  | 'display.leading_non_user_row'
  | 'display.root_run_invalid'
  | 'display.missing_body'
  | 'display.request_failed'

export interface DisplayHistoryErrorContext {
  anchorMessageId?: string
  limit?: number
  httpCode?: number
  expectedCount?: number
  actualCount?: number
  expectedRevision?: string
  actualRevision?: string
}

/** A safe, machine-readable failure from the display-history protocol. */
export class DisplayHistoryError extends Error {
  readonly code: DisplayHistoryErrorCode
  readonly context: DisplayHistoryErrorContext

  constructor(code: DisplayHistoryErrorCode, message: string, context: DisplayHistoryErrorContext = {}) {
    super(`${message}（${code}）`)
    this.name = 'DisplayHistoryError'
    this.code = code
    this.context = context
  }
}

/**
 * The navigation catalog is cheap and intentionally retained for the whole
 * session. Turn bodies are not: after a user has browsed thousands of turns,
 * retaining every reconstructed message tree makes the renderer grow without
 * bound even though only a small window is mounted.
 */
export const DISPLAY_BODY_CACHE_LIMIT = 96
const DISPLAY_BODY_BYTES = 16 * 1024 * 1024
const bodySizes = new WeakMap<ChatMessage[], number>()
function bodyBytes(body: ChatMessage[]): number {
  const cached = bodySizes.get(body)
  if (cached !== undefined) return cached
  const size = body.reduce((sum, message) => sum + estimateMessageBytes(message), 0)
  bodySizes.set(body, size)
  return size
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function identity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192
}

type DisplayAdmission = Pick<ChatMessage, 'id' | 'role' | 'runId' | 'conversationId' | 'rootFollowup' | 'collaborationOrigin'>
function rowIdentity(row: EngineHistoryRow): DisplayAdmission {
  return { id: row.id!, role: row.role === 'user' ? 'user' : 'assistant',
    runId: row.metadata?.runId ?? row.metadata?.rootRunId,
    conversationId: row.conversationId ?? row.metadata?.turnId,
    rootFollowup: normalizeRootFollowupMessage(row),
    collaborationOrigin: peerDeliveryOrigin(row) }
}

/** Index and whole-turn bodies must describe the same response, never raw row pages. */
export function checkDisplayHistory(raw: unknown, anchorMessageId?: string, limit = 2, inherited?: DisplayHistoryPage): DisplayHistoryPage {
  const invalid = (
    code: DisplayHistoryErrorCode = 'display.response_invalid',
    message = '完整对话记录格式不正确，请重新加载',
    context: DisplayHistoryErrorContext = {}
  ): never => {
    throw new DisplayHistoryError(code, message, {
      ...(anchorMessageId ? { anchorMessageId } : {}),
      limit,
      ...context
    })
  }
  if (!record(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.messages) ||
    !Array.isArray(raw.loadedTurnIds) || !identity(raw.revision) || !identity(raw.mutationRevision) ||
    !['jsonl', 'sqlite'].includes(String(raw.backend)) || !['complete', 'sqlite_compacted'].includes(String(raw.completeness)) ||
    raw.grouping !== undefined && raw.grouping !== 'root' ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 10) return invalid()
  const hasTurns = Array.isArray(raw.turns)
  if (!hasTurns) {
    if (raw.turns !== undefined || raw.turnsOmitted !== true || !inherited ||
      raw.revision !== inherited.revision || raw.mutationRevision !== inherited.mutationRevision || raw.grouping !== inherited.grouping ||
      raw.backend !== inherited.backend || raw.completeness !== inherited.completeness) {
      return invalid('display.turns_omitted_invalid', '历史目录版本不一致，请重新加载', {
        expectedRevision: inherited?.revision,
        actualRevision: typeof raw.revision === 'string' ? raw.revision : undefined
      })
    }
  }
  let rootRuns: RootRun[] | undefined
  if (raw.rootRuns !== undefined) {
    if (!Array.isArray(raw.rootRuns)) return invalid('display.root_run_invalid', '历史运行记录格式不正确，请重新加载')
    let normalized: Array<RootRun | undefined>
    try {
      normalized = raw.rootRuns.map(normalizeRootRun)
    } catch {
      return invalid('display.root_run_invalid', '历史运行记录格式不正确，请重新加载')
    }
    if (normalized.some(run => !run)) return invalid('display.root_run_invalid', '历史运行记录格式不正确，请重新加载')
    rootRuns = normalized as RootRun[]
  }
  const turns: DisplayHistoryTurn[] = hasTurns ? [] : inherited!.turns
  const ids = hasTurns ? new Set<string>() : undefined
  if (hasTurns) for (const value of raw.turns as unknown[]) {
    if (!record(value) || !identity(value.userMessageId) || ids?.has(value.userMessageId) || typeof value.preview !== 'string' ||
      value.conversationId !== undefined && !identity(value.conversationId) ||
      value.createdAt !== undefined && (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || !Number.isFinite(new Date(value.createdAt).getTime()))) return invalid()
    const origin: DisplayHistoryTurnOrigin | undefined =
      value.origin === 'human' || value.origin === 'peer' || value.origin === 'system'
        ? value.origin
        : undefined
    ids?.add(value.userMessageId)
    turns.push({ userMessageId: value.userMessageId, preview: value.preview,
      ...(typeof value.conversationId === 'string' ? { conversationId: value.conversationId } : {}),
      ...(typeof value.createdAt === 'number' ? { createdAt: value.createdAt } : {}),
      ...(origin ? { origin } : {}) })
  }
  const start = anchorMessageId ? turns.findIndex(turn => turn.userMessageId === anchorMessageId) : Math.max(0, turns.length - limit)
  if (start < 0) return invalid('display.anchor_not_found', '请求的历史锚点不存在，请刷新会话')
  const expected = turns.slice(start, start + limit).map(turn => turn.userMessageId)
  const pageTruncated = raw.pageTruncated === true
  const loadedTurnIds = raw.loadedTurnIds as unknown[]
  const idsMatchPrefix = loadedTurnIds.every((id, index) => id === expected[index])
  // An initial byte-bounded page may retain the newest suffix of the normal
  // tail window. Anchored pages must keep their anchor at the front, so only
  // the no-anchor request accepts a suffix.
  const idsMatchSuffix = !anchorMessageId && pageTruncated && loadedTurnIds.length > 0 &&
    loadedTurnIds.every((id, index) => id === expected[expected.length - loadedTurnIds.length + index])
  const validLength = pageTruncated
    ? loadedTurnIds.length > 0 && loadedTurnIds.length <= expected.length
    : loadedTurnIds.length === expected.length
  if (!(idsMatchPrefix || idsMatchSuffix) || !validLength) {
    return invalid('display.loaded_ids_mismatch', '完整对话记录格式不正确：历史分页返回的回合不完整，请重试', {
      expectedCount: expected.length,
      actualCount: raw.loadedTurnIds.length
    })
  }
  const rowIds = new Set<string>(), userIds: string[] = []
  let admission: DisplayAdmission | undefined
  for (const row of raw.messages) {
    if (!isHistoryDisplayRow(row)) return invalid()
    if (row.processWindow !== undefined && (row.role !== 'assistant' || !validProcessWindow(row.processWindow))) return invalid()
    if (rowIds.has(row.id!)) return invalid('display.duplicate_message_id', '历史消息存在重复标识，请重新加载')
    rowIds.add(row.id!)
    if (row.role === 'user') {
      const current = rowIdentity(row)
      // Only an opted-in response may include extra user rows in one body.
      // Peer handoffs and root supplements belong to the original admission.
      const isIndexedUser = ids ? ids.has(row.id!) : turns.some(turn => turn.userMessageId === row.id)
      if (raw.grouping !== 'root' || isIndexedUser || !isRootFollowupFor(current, admission) && !current.collaborationOrigin) {
        userIds.push(row.id!)
        admission = current
      }
    }
    // A leading assistant/tool is precisely the split-turn failure this protocol removes.
    if (!userIds.length) return invalid('display.leading_non_user_row', '历史回合缺少用户消息，请重试')
    if (row.role === 'system' && row.metadata?.isCompactSummary) return invalid()
  }
  const admittedTurnIds = pageTruncated ? raw.loadedTurnIds as string[] : expected
  if (userIds.length !== admittedTurnIds.length || userIds.some((id, index) => id !== admittedTurnIds[index])) {
    return invalid('display.user_turn_count_mismatch', '完整对话记录格式不正确：历史分页返回的回合数量不一致，请重试', {
      expectedCount: admittedTurnIds.length,
      actualCount: userIds.length
    })
  }
  return { schemaVersion: 1, ...(raw.grouping === 'root' ? { grouping: 'root' as const } : {}), turns, messages: raw.messages as EngineHistoryRow[], loadedTurnIds: admittedTurnIds,
    revision: raw.revision, mutationRevision: raw.mutationRevision,
    backend: raw.backend as DisplayHistoryPage['backend'], completeness: raw.completeness as DisplayHistoryCompleteness,
    ...(pageTruncated ? { pageTruncated: true } : {}),
    ...(rootRuns ? { rootRuns } : {}) }
}

/** The catalog may arrive with a live stream, but must never contribute a
 * different current turn. Rejecting it leaves the normal display read enabled. */
export function snapshotDisplayCache(snapshot: ChatRecoverySnapshot, previous: DisplayHistoryCache | null): DisplayHistoryCache | null {
  const { sessionId, run, executionRun, displayHistory, history } = snapshot
  if (run && (run.status === 'running' || run.status === 'waiting')) {
    if (!record(displayHistory) || displayHistory.messagesFromHistory !== true || displayHistory.messages !== undefined ||
      snapshot.source === 'persisted-published' || snapshot.error || snapshot.publicationRecovery || run.sessionId !== sessionId ||
      (run.status === 'running' && (snapshot.source !== 'live' || snapshot.finished || !snapshot.eventId)) ||
      (executionRun && (executionRun.runId !== run.runId || executionRun.attemptId !== run.attemptId ||
        executionRun.version !== run.version || executionRun.status !== run.status))) return null
    const cache = initialDisplayCache(sessionId, displayHistory, history, previous)
    const tail = cache?.page.turns.at(-1)
    return tail?.userMessageId === run.userMessageId && tail.conversationId === run.turnId &&
      cache?.page.loadedTurnIds.at(-1) === run.userMessageId ? cache : null
  }
  return snapshot.finished ? initialDisplayCache(sessionId, displayHistory, history, previous) : null
}

// References are local to this snapshot, never to an earlier cached revision.
export function initialDisplayCache(sessionId: string, raw: unknown, history: EngineHistoryRow[], previous: DisplayHistoryCache | null): DisplayHistoryCache | null {
  if (!record(raw)) return null
  const rows = raw.messagesFromHistory === true && raw.messages === undefined ? history : raw.messages
  if (!Array.isArray(rows)) return null
  try {
    let originals: Map<string | undefined, EngineHistoryRow> | undefined
    const messages = rows.map(row => {
      if (!record(row) || row.historyContentRef === undefined) return row
      originals ??= new Map(history.map(item => [item.id, item]))
      const { historyContentRef: ref, ...rest } = row
      const original = identity(ref) && ref === row.id ? originals.get(ref) : undefined
      if (!original || original.role !== row.role || original.role === 'tool' || original.content == null || row.content !== '') throw new Error('无效的历史正文引用')
      return { ...rest, content: original.content }
    })
    return cacheDisplayHistory(sessionId, checkDisplayHistory({ ...raw, messages }, undefined, 10), previous)
  } catch {
    // A malformed optional page must not prevent recovery via the standalone endpoint.
    return null
  }
}

export function removeDisplayHistoryTurns(cache: DisplayHistoryCache, removedKeys: ReadonlySet<string>): DisplayHistoryCache {
  const turns = cache.page.turns.filter(turn => !removedKeys.has(turn.userMessageId) &&
    (!turn.conversationId || !removedKeys.has(turn.conversationId)))
  const messages = cache.page.messages.filter(row => {
    const turnId = row.conversationId ?? row.metadata?.turnId
    return (!row.id || !removedKeys.has(row.id)) && (!turnId || !removedKeys.has(turnId))
  })
  const loadedTurnIds = cache.page.loadedTurnIds.filter(id => !removedKeys.has(id))
  const bodies = new Map(cache.bodies)
  const invalidatedTurnIds = new Set(cache.invalidatedTurnIds)
  for (const key of removedKeys) {
    bodies.delete(key)
    invalidatedTurnIds.delete(key)
  }
  const rootRuns = cache.page.rootRuns?.filter(run => !removedKeys.has(run.runId) &&
    !removedKeys.has(run.turnId) && !removedKeys.has(run.userMessageId))
  return {
    ...cache,
    page: { ...cache.page, turns, messages, loadedTurnIds, ...(rootRuns ? { rootRuns } : {}) },
    bodies,
    invalidatedTurnIds
  }
}
export function cacheDisplayHistory(sessionId: string, page: DisplayHistoryPage, previous?: DisplayHistoryCache | null): DisplayHistoryCache {
  const prior = previous?.sessionId === sessionId ? previous : undefined
  // A split body cached from an older engine is not a complete root body.
  const changed = Boolean(prior && (prior.page.mutationRevision !== page.mutationRevision || prior.page.grouping !== page.grouping))
  const sameCatalog = Boolean(prior && prior.page.turns === page.turns && !changed)
  const known = sameCatalog ? undefined : new Set(page.turns.map(turn => turn.userMessageId))
  const rootRunsById = new Map<string, RootRun>()
  if (!changed) for (const run of prior?.page.rootRuns ?? []) rootRunsById.set(run.runId, run)
  for (const run of page.rootRuns ?? []) {
    const previousRun = rootRunsById.get(run.runId)
    rootRunsById.set(run.runId, previousRun ? mergeRootRun(previousRun, run) : run)
  }
  const mergedPage = rootRunsById.size ? { ...page, rootRuns: [...rootRunsById.values()] } : page
  const bodies = new Map(changed ? [] : prior?.bodies)
  const invalidated = new Set(prior?.invalidatedTurnIds)
  if (changed) for (const turn of prior!.page.turns) invalidated.add(turn.userMessageId)
  if (known) for (const id of bodies.keys()) if (!known.has(id)) { bodies.delete(id); invalidated.add(id) }
  let rows: EngineHistoryRow[] = [], userId: string | undefined
  const loaded = new Set(page.loadedTurnIds)
  const save = (): void => {
    if (!userId) return
    const window = rows.at(-1)?.processWindow
    // Do not collapse an expanded page (or replace complete export data) when
    // a nearby viewport prefetch overlaps it at exactly the same revision.
    if (window && window.start === window.end && prior?.page.revision === page.revision) {
      const existing = bodies.get(userId)?.at(-1)
      if (existing?.id === window.assistantId && (!existing.processWindow || existing.processWindow.start < existing.processWindow.end)) return
    }
    // The endpoint already scopes the session. Child-session messages can carry
    // isSidechain without being foreign history within that selected session.
    bodies.set(userId, replayMessages(rows.map(row => row.isSidechain ? { ...row, isSidechain: false } : row), sessionId))
    invalidated.delete(userId)
  }
  for (const row of page.messages) {
    if (row.role === 'user' && (page.grouping !== 'root' || loaded.has(row.id!))) { save(); userId = row.id; rows = [] }
    rows.push(row)
  }
  save()
  // A page that was just read is the most likely page to remain visible. Move
  // its bodies to the newest end of the insertion-ordered map so a later
  // bounded cache can evict genuinely old pages first.
  for (const id of page.loadedTurnIds) {
    const body = bodies.get(id)
    if (!body) continue
    bodies.delete(id)
    bodies.set(id, body)
  }
  return { sessionId, page: mergedPage, bodies, invalidatedTurnIds: invalidated }
}

/**
 * Bound the materialized body and run maps; the complete turn catalog and its
 * stable revisions remain intact. `keepIds` is used for the current page, live
 * tail, and any explicit operation target so eviction never blanks the active
 * interaction.
 *
 * Root-run metadata is part of the display page, so bounding only `bodies`
 * would still retain one progressively larger run object for every page the
 * user visited. That is especially costly on long sessions because the body
 * cache can already be under its limit while `cache.page.rootRuns` keeps
 * growing. Keep runs that describe a retained body or an explicitly protected
 * turn, and drop the rest together with the evicted body window.
 */
export function boundDisplayHistoryBodies(cache: DisplayHistoryCache, keepIds: Iterable<string> = [],
  limit = DISPLAY_BODY_CACHE_LIMIT, maxBytes = DISPLAY_BODY_BYTES, anchor?: string): DisplayHistoryCache {
  const keep = new Set([...keepIds].filter(Boolean).slice(-Math.max(0, limit)))
  const bodies = new Map(cache.bodies)
  let bytes = 0
  for (const body of bodies.values()) bytes += bodyBytes(body)
  if (bodies.size > limit || bytes > maxBytes) {
    const candidates = [...bodies.keys()].filter(id => !keep.has(id))
    // Prefer the neighborhood of the current reader over less useful distant
    // segments. Without a viewport, insertion order gives the previous LRU.
    if (anchor) {
      const positions = new Map<string, number>()
      cache.page.turns.forEach((turn, i) => { if (bodies.has(turn.userMessageId)) positions.set(turn.userMessageId, i) })
      const center = positions.get(anchor)
      if (center !== undefined) candidates.sort((a, b) => Math.abs((positions.get(b) ?? center) - center) - Math.abs((positions.get(a) ?? center) - center))
    }
    for (const id of candidates) {
      if (bodies.size <= limit && bytes <= maxBytes) break
      bytes -= bodyBytes(bodies.get(id)!)
      bodies.delete(id)
    }
  }
  const rootRuns = cache.page.rootRuns?.filter(run =>
    keep.has(run.runId) || keep.has(run.turnId) || keep.has(run.userMessageId) ||
    bodies.has(run.userMessageId))
  const rootRunsChanged = rootRuns && rootRuns.length !== cache.page.rootRuns?.length
  if (bodies.size === cache.bodies.size && !rootRunsChanged) return cache
  return { ...cache, page: rootRunsChanged ? { ...cache.page, rootRuns } : cache.page, bodies }
}

function preserveToolEvidence(preferred: ToolActivity, fallback?: ToolActivity, live = false): ToolActivity {
  if (!fallback) return preferred
  const settled = ['done', 'error', 'cancelled', 'interrupted'].includes(preferred.state)
  if (live) return preferred.result === '[tool result cleared]' && settled && preferred.result !== fallback.result
    ? { ...preferred, result: fallback.result } : preferred
  return { ...fallback, ...preferred,
    result: preferred.result === '[tool result cleared]' ? fallback.result : preferred.result,
    ...(preferred.subagentRef && !preferred.subagent ? { subagent: undefined } : {}) }
}

function restoreLivePrefix(complete: ChatMessage[], present: ChatMessage[]): ChatMessage[] {
  const evidence = new Map(complete.flatMap(message => message.tools).map(tool => [tool.id, tool]))
  const seenTools = new Set(present.flatMap(message => message.tools).map(tool => tool.id))
  let prefixed = false
  return present.map(message => {
    const tools = message.tools.map(tool => preserveToolEvidence(tool, evidence.get(tool.id), true))
    const observed = tools.every((tool, index) => tool === message.tools[index]) ? message : { ...message, tools }
    if (prefixed || message.role !== 'assistant') return observed
    const anchor = message.items.find(item => item.kind === 'tool' && evidence.has(item.id))
    if (!anchor || anchor.kind !== 'tool') return observed
    const archived = complete.find(item => item.tools.some(tool => tool.id === anchor.id))
    if (!archived) return observed
    let boundary = archived.items.findIndex(item => item.kind === 'tool' && item.id === anchor.id)
    if (boundary < 0) return observed
    // Text immediately before the anchor belongs to its own assistant/tool
    // segment and may already be in the live tail. End at the preceding call;
    // never pull disk text/results after an observed stream boundary forward.
    while (boundary > 0 && archived.items[boundary - 1].kind !== 'tool') boundary--
    const prefixItems = archived.items.slice(0, boundary)
    const prefixIds = new Set(prefixItems.flatMap(item => item.kind === 'tool' && !seenTools.has(item.id) ? [item.id] : []))
    if (!prefixIds.size) return observed
    prefixed = true
    const prefixTools = archived.tools.filter(tool => prefixIds.has(tool.id))
    const items = prefixItems.filter(item => item.kind !== 'tool' || prefixIds.has(item.id))
    const content = items.flatMap(item => item.kind === 'content' ? [item.text] : []).join('\n\n')
    const thinking = items.flatMap(item => item.kind === 'thinking' ? [item.text] : []).join('')
    return { ...observed, content: content ? `${content}${observed.content ? '\n\n' + observed.content : ''}` : observed.content,
      thinking: thinking + observed.thinking, tools: [...prefixTools, ...observed.tools], items: [...items, ...observed.items] }
  })
}

type DisplayTurnProjection = {
  id: string
  live: boolean
  present: ChatMessage[]
  runs: RootRun[]
  messages: ChatMessage[]
}

// Page updates retain unchanged bodies. Tie reuse to the body so a rollback,
// replacement page, or session switch cannot retain an obsolete projection.
const turnProjections = new WeakMap<ChatMessage[], DisplayTurnProjection>()

function projectDisplayTurn(id: string, stored: ChatMessage[], present: ChatMessage[], live: boolean, runs: RootRun[]): ChatMessage[] {
  const previous = turnProjections.get(stored)
  if (previous && previous.id === id && previous.live === live &&
    previous.present.length === present.length && present.every((message, index) => message === previous.present[index]) &&
    previous.runs.length === runs.length && runs.every((run, index) => run === previous.runs[index])) return previous.messages

  const complete = runs.length ? applyRootRuns(stored, runs) : stored
  let messages = complete
  if (live && present.length) {
    // A live projection is tied to its stream cursor; disk may already be ahead.
    // Restore a missing old prefix only before its earliest observed tool.
    messages = restoreLivePrefix(complete, present)
    for (const message of complete) if (message.finalResult) messages = applyHistoryFinalResult(messages, message.finalResult)
    if (!present.some(message => message.role === 'user' && message.id === id)) messages = [complete[0], ...messages]
  } else if (present.length) {
    const presentById = new Map(present.map(message => [message.id, message]))
    const presentTools = new Map(present.flatMap(message => message.tools).map(tool => [tool.id, tool]))
    messages = complete.map(message => {
      const observed = presentById.get(message.id)
      const observedResult = observed?.finalResult
      const finalResult = observedResult && observedResult.runId === message.runId && observedResult.turnId === message.conversationId &&
        (!message.finalResult || observedResult.publishedAt > message.finalResult.publishedAt) ? observedResult : message.finalResult
      return { ...message, ...(observed ? { run: observed.run ?? message.run, pending: observed.pending, interactions: observed.interactions,
        status: observed.status, error: observed.error, answered: observed.answered } : {}),
        finalResult,
        tools: message.tools.map(tool => {
          const observedTool = presentTools.get(tool.id)
          // Preserve current file-review and child/job state while taking the
          // full historical body from the complete-turn display response.
          return observedTool ? preserveToolEvidence({ ...observedTool, deferredBody: tool.deferredBody,
            result: tool.result === '[tool result cleared]' ? observedTool.result : tool.result }, tool) : tool
        }) }
    })
  }
  turnProjections.set(stored, { id, live, present, runs, messages })
  return messages
}

/** A display read cannot replace a live turn or write back into its reducer state. */
export function mergeDisplayHistory(cache: DisplayHistoryCache | null, current: ChatMessage[], liveTurnIds: ReadonlySet<string>, runs: RootRun[] = []): ChatMessage[] {
  if (!cache) return current
  const displayRuns = new Map<string, RootRun>()
  for (const run of cache.page.rootRuns ?? []) displayRuns.set(run.runId, run)
  for (const run of runs) {
    const previous = displayRuns.get(run.runId)
    displayRuns.set(run.runId, previous ? mergeRootRun(previous, run) : run)
  }
  const allRuns = [...displayRuns.values()]
  const order = cache.page.turns.map(turn => turn.userMessageId)
  const byConversation = new Map(cache.page.turns.filter(turn => turn.conversationId).map(turn => [turn.conversationId!, turn.userMessageId]))
  const known = new Set(order), grouped = new Map<string, ChatMessage[]>(), unowned: ChatMessage[] = []
  const groupedRoots = cache.page.grouping === 'root'
  const admissions = new Map<string, DisplayAdmission>()
  const rootKey = (runId?: string, turnId?: string): string => JSON.stringify([runId, turnId])
  const runsByUser = new Map<string, RootRun[]>()
  const liveRoots = new Set<string>()
  // A complete transcript may contain thousands of turns. Index the run
  // ledger once instead of scanning it again for every cached body.
  for (const run of allRuns) {
    const owned = runsByUser.get(run.userMessageId) ?? []
    owned.push(run)
    runsByUser.set(run.userMessageId, owned)
    if (liveTurnIds.has(run.userMessageId)) liveRoots.add(rootKey(run.runId, run.turnId))
  }
  const remember = (message: DisplayAdmission): void => {
    if (message.role === 'user' && !message.rootFollowup && !message.collaborationOrigin && message.runId && message.conversationId)
      admissions.set(rootKey(message.runId, message.conversationId), message)
  }
  if (groupedRoots) {
    for (const body of cache.bodies.values()) if (body[0]) remember(body[0])
    for (const message of current) remember(message)
    for (const run of allRuns) remember({ id: run.userMessageId, role: 'user', runId: run.runId, conversationId: run.turnId })
  }
  let userId: string | undefined, admission: DisplayAdmission | undefined
  for (const message of current) {
    if (message.collaborationOrigin) {
      const peerOwner = known.has(message.id) ? message.id
        : message.runId && message.conversationId
          ? admissions.get(rootKey(message.runId, message.conversationId))?.id
          : undefined
      if (!peerOwner || userId && peerOwner !== userId && peerOwner !== message.id) { unowned.push(message); continue }
      const group = grouped.get(peerOwner) ?? []
      group.push(message); grouped.set(peerOwner, group)
      continue
    }
    if (message.role === 'user') {
      // An indexed orphan is authoritative, and a later ordinary admission
      // prevents old-root mail from jumping backwards across a turn boundary.
      const candidate = groupedRoots && message.rootFollowup && !known.has(message.id)
        ? isRootFollowupFor(message, admission) ? admission : !admission ? admissions.get(rootKey(message.runId, message.conversationId)) : undefined
        : undefined
      admission = candidate && isRootFollowupFor(message, candidate) ? candidate : message
      userId = admission.id
    }
    const owner = userId ?? message.run?.userMessageId ??
      (message.conversationId ? byConversation.get(message.conversationId) : undefined)
    if (!owner) { unowned.push(message); continue }
    const group = grouped.get(owner) ?? []
    group.push(message); grouped.set(owner, group)
  }
  const result: ChatMessage[] = []
  for (const id of order) {
    const present = grouped.get(id) ?? []
    const stored = cache.bodies.get(id)
    // Old engines still index supplements separately. Protect their live tail
    // through the admitted root without treating a supplement as a new run.
    const live = liveTurnIds.has(id) || !groupedRoots && present.some(message => message.rootFollowup &&
      liveRoots.has(rootKey(message.rootFollowup.rootRunId, message.rootFollowup.turnId)))
    if (!stored) {
      if (!cache.invalidatedTurnIds.has(id) || live) result.push(...present)
      continue
    }
    result.push(...projectDisplayTurn(id, stored, present, live, runsByUser.get(id) ?? []))
  }
  // Newly admitted optimistic/live turns can legitimately precede index refresh.
  result.push(...unowned)
  for (const [id, group] of grouped) if (!known.has(id) && (!cache.invalidatedTurnIds.has(id) || liveTurnIds.has(id))) result.push(...group)
  return result
}
