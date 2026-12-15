/**
 * 流式会话搜索 Hook（F1）。
 *
 * 通过渲染进程直连引擎的 `/api/v1/conversation/search/stream`（与主进程
 * `normalizeEnginePath` 一致的 `/api/v1` 前缀，`baseUrl` 来自引擎源快照），
 * 消费 SSE 流并维护扫描状态、命中结果与游标续扫。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getExpectedEngine } from './source'
import {
  CONVERSATION_SEARCH_DEBOUNCE_MS,
  DEFAULT_LIMIT,
  DEFAULT_MAX_SNIPPETS,
  DEFAULT_TIMEOUT_MS,
  MAX_LIMIT,
  MAX_SNIPPETS,
  parseConversationSearchSseChunk,
  type ConversationSearchDone,
  type ConversationSearchHit,
  type ConversationSearchProgress,
  type ConversationSearchRequest
} from './conversation-search-contract'

export type ConversationSearchStatus = 'idle' | 'scanning' | 'done' | 'error'

export interface UseConversationSearchOptions {
  sessionId?: string
  sessionIds?: readonly string[]
  limit?: number
  maxSnippets?: number
  timeoutMs?: number
  debounceMs?: number
  enabled?: boolean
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
  loadMore: () => void
  cancel: () => void
  reset: () => void
}

const SEARCH_PATH = '/api/v1/conversation/search/stream'

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

const INITIAL_STATE = {
  progress: null as ConversationSearchProgress | null,
  hits: [] as ConversationSearchHit[],
  hasMore: false,
  nextCursor: null as string | null,
  truncated: false,
  timedOut: false,
  incompleteSessions: 0,
  error: null as string | null
}

/**
 * 会话内流式搜索。query 变化后按防抖时间发起扫描；旧请求通过 AbortController
 * 与 searchSeq 双重隔离，避免慢响应把新查询的结果覆盖掉。
 */
export function useConversationSearch(
  query: string,
  options: UseConversationSearchOptions = {}
): ConversationSearchState {
  const [status, setStatus] = useState<ConversationSearchStatus>('idle')
  const [state, setState] = useState(INITIAL_STATE)

  const seqRef = useRef(0)
  const controllerRef = useRef<AbortController | null>(null)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cursorRef = useRef<string | null>(null)
  const queryRef = useRef(query)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const limit = clampInt(options.limit, DEFAULT_LIMIT, 1, MAX_LIMIT)
  const maxSnippets = clampInt(options.maxSnippets, DEFAULT_MAX_SNIPPETS, 1, MAX_SNIPPETS)
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, 120_000)
  const debounceMs = clampInt(options.debounceMs, CONVERSATION_SEARCH_DEBOUNCE_MS, 0, 10_000)
  const enabled = options.enabled !== false
  const sessionId = options.sessionId

  const abortActive = useCallback(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
  }, [])

  const runSearch = useCallback(async (text: string, cursor: string | null, append: boolean) => {
    const seq = ++seqRef.current
    abortActive()
    const baseUrl = normalizeBaseUrl(getExpectedEngine().baseUrl)
    if (!baseUrl) {
      if (seqRef.current !== seq) return
      setStatus('error')
      setState(prev => ({ ...prev, error: '引擎未就绪' }))
      return
    }
    const controller = new AbortController()
    controllerRef.current = controller
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    setStatus('scanning')
    setState(prev => ({
      ...(append ? prev : { ...INITIAL_STATE }),
      error: null
    }))

    const scopedSessionIds = optionsRef.current.sessionIds
      ? [...optionsRef.current.sessionIds]
      : optionsRef.current.sessionId
        ? [optionsRef.current.sessionId]
        : undefined
    const request: ConversationSearchRequest = {
      query: text,
      limit,
      maxSnippetsPerSession: maxSnippets,
      timeoutMs,
      ...(scopedSessionIds ? { sessionIds: scopedSessionIds } : {}),
      ...(cursor ? { cursor } : {})
    }

    let carry = ''
    try {
      const response = await fetch(`${baseUrl}${SEARCH_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'X-Aether-Tool-Profile': 'general'
        },
        body: JSON.stringify(request),
        signal: controller.signal
      })
      if (seqRef.current !== seq) return
      if (!response.ok || !response.body) {
        const message = await response.text().catch(() => '')
        throw new Error(message || `搜索失败（HTTP ${response.status}）`)
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let doneFrame: ConversationSearchDone | null = null

      while (true) {
        const { done, value } = await reader.read()
        if (seqRef.current !== seq) return
        if (done) break
        const parsed = parseConversationSearchSseChunk(decoder.decode(value, { stream: true }), carry)
        carry = parsed.buffer
        for (const event of parsed.events) {
          if (seqRef.current !== seq) return
          if (event.type === 'progress') {
            setState(prev => ({ ...prev, progress: event.progress }))
          } else if (event.type === 'hit') {
            setState(prev => ({ ...prev, hits: [...prev.hits, event.hit] }))
          } else if (event.type === 'done') {
            doneFrame = event.done
          } else if (event.type === 'error') {
            throw new Error(event.error.message || '搜索失败')
          }
        }
      }
      if (carry.trim()) {
        const tail = parseConversationSearchSseChunk('\n\n', carry)
        for (const event of tail.events) {
          if (event.type === 'hit') setState(prev => ({ ...prev, hits: [...prev.hits, event.hit] }))
          else if (event.type === 'done') doneFrame = event.done
          else if (event.type === 'error') throw new Error(event.error.message || '搜索失败')
          else if (event.type === 'progress') setState(prev => ({ ...prev, progress: event.progress }))
        }
      }
      if (seqRef.current !== seq) return
      cursorRef.current = doneFrame?.nextCursor ?? null
      setState(prev => ({
        ...prev,
        hasMore: Boolean(doneFrame?.hasMore),
        nextCursor: doneFrame?.nextCursor ?? null,
        truncated: Boolean(doneFrame?.truncated),
        timedOut: Boolean(doneFrame?.timedOut),
        incompleteSessions: doneFrame?.incompleteSessions ?? 0
      }))
      setStatus('done')
    } catch (error) {
      if (seqRef.current !== seq) return
      if (controller.signal.aborted && !timedOut) {
        // 取消/新查询接管：保留已有结果，不再写入错误态。
        return
      }
      setStatus('error')
      setState(prev => ({
        ...prev,
        error: timedOut ? '搜索超时，请重试' : error instanceof Error ? error.message : String(error),
        timedOut: timedOut || prev.timedOut
      }))
    } finally {
      clearTimeout(timer)
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [abortActive, limit, maxSnippets, timeoutMs])

  useEffect(() => {
    queryRef.current = query
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    const trimmed = query.trim()
    if (!enabled || !trimmed) {
      seqRef.current++
      abortActive()
      cursorRef.current = null
      setStatus('idle')
      setState({ ...INITIAL_STATE })
      return
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      if (queryRef.current.trim() !== trimmed) return
      cursorRef.current = null
      void runSearch(trimmed, null, false)
    }, debounceMs)
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
    }
  }, [query, enabled, sessionId, debounceMs, runSearch, abortActive])

  useEffect(() => () => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    seqRef.current++
    abortActive()
  }, [abortActive])

  const loadMore = useCallback(() => {
    const trimmed = queryRef.current.trim()
    if (!trimmed || !cursorRef.current) return
    void runSearch(trimmed, cursorRef.current, true)
  }, [runSearch])

  const cancel = useCallback(() => {
    seqRef.current++
    abortActive()
    setStatus(current => (current === 'scanning' ? 'done' : current))
  }, [abortActive])

  const reset = useCallback(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    seqRef.current++
    abortActive()
    cursorRef.current = null
    setStatus('idle')
    setState({ ...INITIAL_STATE })
  }, [abortActive])

  return { status, ...state, loadMore, cancel, reset }
}
