/**
 * 流式会话搜索 Hook（F1）。
 *
 * 通过主进程流式 IPC 桥（`startStream` / `abortStream` / `onStreamEvent`）访问引擎
 * `/conversation/search/stream`，由主进程统一附加实例令牌、账号凭据与远端路由鉴权，
 * 消费 SSE 事件并维护扫描状态、命中结果与游标续扫。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { abortStream, onStreamEvent, startStream } from './client'
import { getEngineSource, getExpectedEngine, isEngineReady, subscribeEngineSource } from './source'
import {
  CONVERSATION_SEARCH_DEBOUNCE_MS,
  DEFAULT_LIMIT,
  DEFAULT_MAX_SNIPPETS,
  DEFAULT_TIMEOUT_MS,
  MAX_LIMIT,
  MAX_SNIPPETS,
  MAX_TIMEOUT_MS,
  computeConversationSearchDebounceMs,
  parseConversationSearchEventPayload,
  validateConversationSearchQuery,
  type ConversationSearchCaseMode,
  type ConversationSearchDone,
  type ConversationSearchHit,
  type ConversationSearchMatchMode,
  type ConversationSearchProgress,
  type ConversationSearchRequest,
  type ConversationSearchRole,
  type ConversationSearchSort
} from './conversation-search-contract'

export type ConversationSearchStatus = 'idle' | 'scanning' | 'done' | 'error'

export interface ConversationSearchCacheEntry {
  key: string
  status: 'done' | 'error'
  progress: ConversationSearchProgress | null
  hits: ConversationSearchHit[]
  hasMore: boolean
  nextCursor: string | null
  truncated: boolean
  timedOut: boolean
  incompleteSessions: number
  error: string | null
  validationError: string | null
}

export interface ConversationSearchCache {
  read: () => ConversationSearchCacheEntry | null
  write: (entry: ConversationSearchCacheEntry | null) => void
}

export interface UseConversationSearchOptions {
  matchMode?: ConversationSearchMatchMode
  caseMode?: ConversationSearchCaseMode
  roles?: readonly ConversationSearchRole[]
  sinceMs?: number
  untilMs?: number
  sort?: ConversationSearchSort
  /** IME 组合输入进行中时暂缓触发搜索，避免拼音/日文中间态反复扫描。 */
  isComposing?: boolean
  sessionId?: string
  sessionIds?: readonly string[]
  limit?: number
  maxSnippets?: number
  timeoutMs?: number
  debounceMs?: number
  enabled?: boolean
  /** 可选缓存，用于在视图卸载重挂后直接恢复已完成的搜索结果而不重新扫描。 */
  cache?: ConversationSearchCache
}

export interface ConversationSearchState {
  status: ConversationSearchStatus
  progress: ConversationSearchProgress | null
  hits: ConversationSearchHit[]
  hasMore: boolean
  nextCursor: string | null
  truncated: boolean
  timedOut: boolean
  incompleteSessions: number
  error: string | null
  /** 正则本地预校验错误（零往返拦截，未发请求）。 */
  validationError: string | null
  loadMore: () => void
  cancel: () => void
  reset: () => void
}

const SEARCH_PATH = '/conversation/search/stream'
/** 给引擎侧 timeoutMs 留出收尾发送 done 帧的余量，仅在传输真正卡死时兜底中止。 */
const CLIENT_TIMEOUT_GRACE_MS = 5_000

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

const INITIAL_STATE = {
  progress: null as ConversationSearchProgress | null,
  hits: [] as ConversationSearchHit[],
  hasMore: false,
  nextCursor: null as string | null,
  truncated: false,
  timedOut: false,
  incompleteSessions: 0,
  error: null as string | null,
  validationError: null as string | null
}

function countHitSnippets(hits: readonly ConversationSearchHit[]): number {
  let totalSnippets = 0
  for (const item of hits) totalSnippets += Math.max(1, item.snippets.length)
  return totalSnippets
}

function normalizeSinceUntil(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

function normalizeRolesKey(roles: readonly ConversationSearchRole[] | undefined): string {
  return roles && roles.length > 0 ? [...new Set(roles)].sort().join(',') : ''
}

export function buildConversationSearchCacheKey(
  query: string,
  options: Pick<
    UseConversationSearchOptions,
    'matchMode' | 'caseMode' | 'roles' | 'sinceMs' | 'untilMs' | 'sort' | 'sessionId' | 'sessionIds' | 'limit' | 'maxSnippets'
  > = {}
): string {
  const trimmed = query.trim()
  const matchMode: ConversationSearchMatchMode = options.matchMode ?? 'literal'
  const caseMode: ConversationSearchCaseMode = options.caseMode ?? 'smart'
  const sort: ConversationSearchSort = options.sort ?? 'recent'
  const sinceMs = normalizeSinceUntil(options.sinceMs)
  const untilMs = normalizeSinceUntil(options.untilMs)
  const rolesKey = normalizeRolesKey(options.roles)
  const limit = clampInt(options.limit, DEFAULT_LIMIT, 1, MAX_LIMIT)
  const maxSnippets = clampInt(options.maxSnippets, DEFAULT_MAX_SNIPPETS, 1, MAX_SNIPPETS)
  // 对会话 ID 集合去重排序，避免任务因 updatedAt 变化重新排序而误失效缓存。
  const cacheScopeKey = options.sessionIds
    ? `list:${[...new Set(options.sessionIds)].sort().join('\0')}`
    : options.sessionId
      ? `one:${options.sessionId}`
      : 'all'
  return `${trimmed}\0${matchMode}\0${caseMode}\0${rolesKey}\0${sinceMs ?? ''}\0${untilMs ?? ''}\0${sort}\0${limit}\0${maxSnippets}\0${cacheScopeKey}`
}

interface ActiveSearch {
  seq: number
  streamId: string
  source: number
  requestKey: string
  timer: ReturnType<typeof setTimeout>
  settled: boolean
}

interface PendingStreamBatch {
  hits: ConversationSearchHit[]
  progress: ConversationSearchProgress | null
  rafId: number | null
}

/**
 * 会话内流式搜索。query、匹配模式或检索范围变化后按自适应防抖发起扫描；
 * 旧请求通过主进程 `abortStream` 与 `seqRef` 双重隔离，流式命中按帧批量合并。
 */
export function useConversationSearch(
  query: string,
  options: UseConversationSearchOptions = {}
): ConversationSearchState {
  const matchMode: ConversationSearchMatchMode = options.matchMode ?? 'literal'
  const caseMode: ConversationSearchCaseMode = options.caseMode ?? 'smart'
  const sort: ConversationSearchSort = options.sort ?? 'recent'
  const sinceMs = normalizeSinceUntil(options.sinceMs)
  const untilMs = normalizeSinceUntil(options.untilMs)
  const rolesKey = normalizeRolesKey(options.roles)
  const isComposing = options.isComposing === true
  const limit = clampInt(options.limit, DEFAULT_LIMIT, 1, MAX_LIMIT)
  const maxSnippets = clampInt(options.maxSnippets, DEFAULT_MAX_SNIPPETS, 1, MAX_SNIPPETS)
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS)
  const debounceMs = clampInt(options.debounceMs, CONVERSATION_SEARCH_DEBOUNCE_MS, 0, 10_000)
  const enabled = options.enabled !== false
  const trimmedQuery = query.trim()
  const requestKey = buildConversationSearchCacheKey(trimmedQuery, {
    matchMode,
    caseMode,
    roles: options.roles,
    sinceMs,
    untilMs,
    sort,
    sessionId: options.sessionId,
    sessionIds: options.sessionIds,
    limit,
    maxSnippets
  })

  const initialCacheRef = useRef<ConversationSearchCacheEntry | null | undefined>(undefined)
  if (initialCacheRef.current === undefined) {
    const candidate = enabled && trimmedQuery ? options.cache?.read() ?? null : null
    initialCacheRef.current = candidate && candidate.key === requestKey ? candidate : null
  }
  const initialCache = initialCacheRef.current

  const [status, setStatus] = useState<ConversationSearchStatus>(initialCache?.status ?? 'idle')
  const [state, setState] = useState(() => initialCache
    ? {
        progress: initialCache.progress,
        hits: initialCache.hits,
        hasMore: initialCache.hasMore,
        nextCursor: initialCache.nextCursor,
        truncated: initialCache.truncated,
        timedOut: initialCache.timedOut,
        incompleteSessions: initialCache.incompleteSessions,
        error: initialCache.error,
        validationError: initialCache.validationError
      }
    : INITIAL_STATE)

  const seqRef = useRef(0)
  const activeRef = useRef<ActiveSearch | null>(null)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cursorRef = useRef<string | null>(initialCache?.nextCursor ?? null)
  const queryRef = useRef(query)
  const lastDispatchedQueryRef = useRef(initialCache ? trimmedQuery : '')
  const lastOutcomeRef = useRef({
    hitCount: initialCache ? countHitSnippets(initialCache.hits) : 0,
    truncated: Boolean(initialCache?.truncated)
  })
  const restoredKeyRef = useRef<string | null>(initialCache?.key ?? null)
  const settledKeyRef = useRef<string | null>(initialCache?.key ?? null)
  const activeRequestKeyRef = useRef<string | null>(initialCache?.key ?? null)
  const requestKeyRef = useRef(requestKey)
  requestKeyRef.current = requestKey
  const cacheRef = useRef(options.cache)
  cacheRef.current = options.cache
  const batchRef = useRef<PendingStreamBatch>({ hits: [], progress: null, rafId: null })
  const optionsRef = useRef(options)
  optionsRef.current = options

  const clearPendingBatch = useCallback(() => {
    const batch = batchRef.current
    if (batch.rafId !== null) {
      cancelAnimationFrame(batch.rafId)
      batch.rafId = null
    }
    batch.hits = []
    batch.progress = null
  }, [])

  const flushPendingBatch = useCallback(() => {
    const batch = batchRef.current
    if (batch.rafId !== null) {
      cancelAnimationFrame(batch.rafId)
      batch.rafId = null
    }
    if (batch.hits.length === 0 && batch.progress === null) return
    const queuedHits = batch.hits
    const queuedProgress = batch.progress
    batch.hits = []
    batch.progress = null
    setState(prev => {
      const nextHits = queuedHits.length > 0 ? [...prev.hits, ...queuedHits] : prev.hits
      if (queuedHits.length > 0) {
        let totalSnippets = 0
        for (const item of nextHits) totalSnippets += Math.max(1, item.snippets.length)
        lastOutcomeRef.current.hitCount = totalSnippets
      }
      return {
        ...prev,
        ...(queuedProgress !== null ? { progress: queuedProgress } : {}),
        ...(queuedHits.length > 0 ? { hits: nextHits } : {})
      }
    })
  }, [])

  const scheduleBatchFlush = useCallback(() => {
    const batch = batchRef.current
    if (batch.rafId !== null) return
    batch.rafId = requestAnimationFrame(() => {
      batch.rafId = null
      flushPendingBatch()
    })
  }, [flushPendingBatch])

  const stopActive = useCallback((abortRemote: boolean) => {
    clearPendingBatch()
    const active = activeRef.current
    if (!active) return
    active.settled = true
    clearTimeout(active.timer)
    activeRef.current = null
    if (abortRemote) void abortStream(active.streamId).catch(() => {})
  }, [clearPendingBatch])

  const applyDone = useCallback((doneFrame: ConversationSearchDone | null) => {
    flushPendingBatch()
    cursorRef.current = doneFrame?.nextCursor ?? null
    lastOutcomeRef.current.truncated = Boolean(doneFrame?.truncated)
    settledKeyRef.current = activeRequestKeyRef.current
    setState(prev => ({
      ...prev,
      hasMore: Boolean(doneFrame?.hasMore),
      nextCursor: doneFrame?.nextCursor ?? null,
      truncated: Boolean(doneFrame?.truncated),
      timedOut: Boolean(doneFrame?.timedOut),
      incompleteSessions: doneFrame?.incompleteSessions ?? 0
    }))
    setStatus('done')
  }, [flushPendingBatch])

  const failActive = useCallback((message: string, timedOut = false, validationError: string | null = null) => {
    flushPendingBatch()
    settledKeyRef.current = activeRequestKeyRef.current
    setStatus('error')
    setState(prev => ({
      ...prev,
      error: message || '搜索失败',
      validationError,
      timedOut: timedOut || prev.timedOut
    }))
  }, [flushPendingBatch])

  const runSearch = useCallback((text: string, cursor: string | null, append: boolean) => {
    const seq = ++seqRef.current
    const searchKey = requestKeyRef.current
    stopActive(true)
    settledKeyRef.current = null
    restoredKeyRef.current = null
    activeRequestKeyRef.current = searchKey
    const validation = validateConversationSearchQuery(text, matchMode)
    if (!validation.ok) {
      cursorRef.current = null
      settledKeyRef.current = searchKey
      setStatus('error')
      setState({ ...INITIAL_STATE, error: validation.message, validationError: validation.message })
      return
    }
    const expectedEngine = getExpectedEngine()
    if (!isEngineReady() || !expectedEngine.baseUrl) {
      if (seqRef.current !== seq) return
      failActive('引擎未就绪')
      return
    }

    const streamId = `conversation-search-${crypto.randomUUID()}`
    const source = getEngineSource()
    const timer = setTimeout(() => {
      const current = activeRef.current
      if (!current || current.seq !== seq || current.settled) return
      stopActive(true)
      failActive('搜索超时，请重试', true)
    }, timeoutMs + CLIENT_TIMEOUT_GRACE_MS)

    const active: ActiveSearch = { seq, streamId, source, requestKey: searchKey, timer, settled: false }
    activeRef.current = active
    lastDispatchedQueryRef.current = text
    if (!append) {
      lastOutcomeRef.current = { hitCount: 0, truncated: false }
    }

    setStatus('scanning')
    setState(prev => ({
      ...(append ? prev : { ...INITIAL_STATE }),
      error: null,
      validationError: null
    }))

    const scopedSessionIds = optionsRef.current.sessionIds
      ? [...optionsRef.current.sessionIds]
      : optionsRef.current.sessionId
        ? [optionsRef.current.sessionId]
        : undefined
    const scopedRoles = rolesKey
      ? (rolesKey.split(',') as ConversationSearchRole[])
      : undefined
    const request: ConversationSearchRequest = {
      query: text,
      matchMode,
      caseMode,
      sort,
      limit,
      maxSnippetsPerSession: maxSnippets,
      timeoutMs,
      ...(scopedRoles ? { roles: scopedRoles } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      ...(scopedSessionIds ? { sessionIds: scopedSessionIds } : {}),
      ...(cursor ? { cursor } : {})
    }

    try {
      void startStream({
        streamId,
        method: 'POST',
        path: SEARCH_PATH,
        body: request,
        expectedEngine
      }).then(result => {
        if (active.settled || seqRef.current !== seq) return
        if (!result.ok) {
          stopActive(false)
          failActive(result.rejection?.message || '搜索请求未被接受')
        }
      }).catch(error => {
        if (active.settled || seqRef.current !== seq) return
        stopActive(false)
        failActive(error instanceof Error ? error.message : String(error))
      })
    } catch (error) {
      if (active.settled || seqRef.current !== seq) return
      stopActive(false)
      failActive(error instanceof Error ? error.message : String(error))
    }
  }, [caseMode, failActive, limit, matchMode, maxSnippets, rolesKey, sinceMs, sort, stopActive, timeoutMs, untilMs])

  useEffect(() => {
    const eventsOff = onStreamEvent(event => {
      const active = activeRef.current
      if (!active || active.settled || event.streamId !== active.streamId) return
      if (seqRef.current !== active.seq || getEngineSource() !== active.source) return

      if (event.type === 'payload') {
        const parsed = parseConversationSearchEventPayload(event.payload, event.eventName ?? '')
        if (!parsed) return
        if (parsed.type === 'progress') {
          batchRef.current.progress = parsed.progress
          scheduleBatchFlush()
        } else if (parsed.type === 'hit') {
          batchRef.current.hits.push(parsed.hit)
          scheduleBatchFlush()
        } else if (parsed.type === 'done') {
          flushPendingBatch()
          stopActive(false)
          applyDone(parsed.done)
        } else if (parsed.type === 'error') {
          flushPendingBatch()
          stopActive(true)
          failActive(parsed.error.message || '搜索失败')
        }
        return
      }

      if (event.type === 'done') {
        const parsed = event.payload ? parseConversationSearchEventPayload(event.payload, 'done') : null
        flushPendingBatch()
        stopActive(false)
        applyDone(parsed?.type === 'done' ? parsed.done : null)
        return
      }

      if (event.type === 'error') {
        flushPendingBatch()
        stopActive(false)
        failActive(event.message || '搜索失败')
        return
      }

      if (event.type === 'snapshot-required') {
        flushPendingBatch()
        stopActive(true)
        failActive('搜索结果解析失败，请重试')
      }
    })

    const sourceOff = subscribeEngineSource(() => {
      const active = activeRef.current
      if (!active || active.settled) return
      stopActive(true)
      failActive('引擎连接已变化，请重新搜索')
    })

    const onUnload = (): void => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
      seqRef.current++
      stopActive(true)
    }
    window.addEventListener('pagehide', onUnload)

    return () => {
      eventsOff()
      sourceOff()
      window.removeEventListener('pagehide', onUnload)
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
      seqRef.current++
      stopActive(true)
    }
  }, [applyDone, failActive, flushPendingBatch, scheduleBatchFlush, stopActive])

  useEffect(() => {
    queryRef.current = query
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    const trimmed = query.trim()
    if (!enabled || !trimmed) {
      seqRef.current++
      stopActive(true)
      cursorRef.current = null
      lastDispatchedQueryRef.current = ''
      lastOutcomeRef.current = { hitCount: 0, truncated: false }
      restoredKeyRef.current = null
      settledKeyRef.current = null
      activeRequestKeyRef.current = null
      if (!trimmed) cacheRef.current?.write(null)
      setStatus('idle')
      setState({ ...INITIAL_STATE })
      return
    }
    // 命中挂载时恢复的同参数缓存结果，直接保留状态而不重发扫描请求。
    if (restoredKeyRef.current === requestKey) return
    restoredKeyRef.current = null
    // IME 组合输入期间暂缓发起新扫描，保留当前画面避免中文/日文拼音输入抖动。
    if (isComposing) return

    // 正则语法本地预校验：输入非法正则立即反馈且不向引擎发请求。
    const validation = validateConversationSearchQuery(trimmed, matchMode)
    if (!validation.ok) {
      seqRef.current++
      stopActive(true)
      cursorRef.current = null
      settledKeyRef.current = requestKey
      activeRequestKeyRef.current = requestKey
      setStatus('error')
      setState({ ...INITIAL_STATE, error: validation.message, validationError: validation.message })
      return
    }

    // 仅切换匹配模式（Aa / .*）、筛选条件（会话/时间/角色）或排序且查询串不变时立即重搜，确保交互跟手。
    const queryChanged = trimmed !== lastDispatchedQueryRef.current
    const effectiveDebounce = queryChanged
      ? computeConversationSearchDebounceMs(debounceMs, {
          query: trimmed,
          matchMode,
          previousHitCount: lastOutcomeRef.current.hitCount,
          previousTruncated: lastOutcomeRef.current.truncated
        })
      : 0

    if (effectiveDebounce <= 0) {
      cursorRef.current = null
      runSearch(trimmed, null, false)
      return
    }

    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      if (queryRef.current.trim() !== trimmed) return
      cursorRef.current = null
      runSearch(trimmed, null, false)
    }, effectiveDebounce)
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
    }
  }, [query, enabled, isComposing, matchMode, requestKey, debounceMs, runSearch, stopActive])

  useEffect(() => {
    const cache = cacheRef.current
    if (!cache || !enabled || !trimmedQuery) return
    if (status !== 'done' && status !== 'error') return
    if (settledKeyRef.current !== requestKey) return
    cache.write({
      key: requestKey,
      status,
      progress: state.progress,
      hits: state.hits,
      hasMore: state.hasMore,
      nextCursor: state.nextCursor,
      truncated: state.truncated,
      timedOut: state.timedOut,
      incompleteSessions: state.incompleteSessions,
      error: state.error,
      validationError: state.validationError
    })
  }, [status, state, enabled, trimmedQuery, requestKey])

  const loadMore = useCallback(() => {
    const trimmed = queryRef.current.trim()
    if (!trimmed || !cursorRef.current) return
    runSearch(trimmed, cursorRef.current, true)
  }, [runSearch])

  const cancel = useCallback(() => {
    seqRef.current++
    flushPendingBatch()
    const wasActive = activeRef.current
    stopActive(true)
    if (wasActive) settledKeyRef.current = wasActive.requestKey
    setStatus(current => (current === 'scanning' ? 'done' : current))
  }, [flushPendingBatch, stopActive])

  const reset = useCallback(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    seqRef.current++
    stopActive(true)
    cursorRef.current = null
    lastDispatchedQueryRef.current = ''
    lastOutcomeRef.current = { hitCount: 0, truncated: false }
    restoredKeyRef.current = null
    settledKeyRef.current = null
    activeRequestKeyRef.current = null
    cacheRef.current?.write(null)
    setStatus('idle')
    setState({ ...INITIAL_STATE })
  }, [stopActive])

  return { status, ...state, loadMore, cancel, reset }
}
