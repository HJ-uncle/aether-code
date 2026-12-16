import { useCallback, useEffect, useRef, useState } from 'react'
import {
  pickNextPrefetchTurnId,
  type PrefetchCatalogEntry,
  type PrefetchViewportRange
} from './conversation-history-prefetch'

export interface UseConversationHistoryPrefetchOptions {
  taskId: string
  active: boolean
  catalog: readonly PrefetchCatalogEntry[]
  loadedTurnIds: readonly string[]
  loadDisplayTurn: (userMessageId: string, background?: boolean) => Promise<boolean>
}

export interface ConversationHistoryPrefetchState {
  failedTurnIds: ReadonlySet<string>
  retryingTurnId: string | null
  handleViewportRange: (range: PrefetchViewportRange) => void
  ensureTurn: (userMessageId: string) => void
  retryTurn: (userMessageId: string) => Promise<boolean>
}

/**
 * Coordinates automatic viewport-driven history body prefetching with
 * per-turn failure isolation so normal scrolling never requires manual clicks
 * and failed reads never spin in an infinite retry loop.
 */
export function useConversationHistoryPrefetch({
  taskId,
  active,
  catalog,
  loadedTurnIds,
  loadDisplayTurn
}: UseConversationHistoryPrefetchOptions): ConversationHistoryPrefetchState {
  const [failedTurnIds, setFailedTurnIds] = useState<ReadonlySet<string>>(() => new Set())
  const [retryingTurnId, setRetryingTurnId] = useState<string | null>(null)
  const inFlightRef = useRef(new Set<string>())
  const failedRef = useRef<ReadonlySet<string>>(failedTurnIds)
  failedRef.current = failedTurnIds
  const catalogRef = useRef(catalog)
  catalogRef.current = catalog
  const loadedSetRef = useRef(new Set(loadedTurnIds))
  loadedSetRef.current = new Set(loadedTurnIds)
  const loadRef = useRef(loadDisplayTurn)
  loadRef.current = loadDisplayTurn
  const lastRangeRef = useRef<PrefetchViewportRange | null>(null)
  const taskIdRef = useRef(taskId)
  taskIdRef.current = taskId

  useEffect(() => {
    inFlightRef.current.clear()
    lastRangeRef.current = null
    setFailedTurnIds(previous => (previous.size ? new Set() : previous))
    setRetryingTurnId(null)
  }, [taskId])

  useEffect(() => {
    if (!loadedTurnIds.length) return
    setFailedTurnIds(previous => {
      if (!previous.size) return previous
      let changed = false
      const next = new Set(previous)
      for (const id of loadedTurnIds) {
        if (next.delete(id)) changed = true
      }
      return changed ? next : previous
    })
  }, [loadedTurnIds])

  const requestBackground = useCallback((userMessageId: string): void => {
    if (!userMessageId || loadedSetRef.current.has(userMessageId) || inFlightRef.current.has(userMessageId)) return
    const ownerTaskId = taskIdRef.current
    inFlightRef.current.add(userMessageId)
    void loadRef.current(userMessageId, true).then(ok => {
      if (taskIdRef.current !== ownerTaskId) return
      inFlightRef.current.delete(userMessageId)
      if (!ok && !loadedSetRef.current.has(userMessageId)) {
        setFailedTurnIds(previous => {
          if (previous.has(userMessageId)) return previous
          const next = new Set(previous)
          next.add(userMessageId)
          return next
        })
      }
    })
  }, [])

  const scheduleFromRange = useCallback((range: PrefetchViewportRange): void => {
    if (!active) return
    const nextId = pickNextPrefetchTurnId(
      catalogRef.current,
      range,
      loadedSetRef.current,
      inFlightRef.current,
      failedRef.current
    )
    if (nextId) requestBackground(nextId)
  }, [active, requestBackground])

  const handleViewportRange = useCallback((range: PrefetchViewportRange): void => {
    lastRangeRef.current = range
    scheduleFromRange(range)
  }, [scheduleFromRange])

  // Re-evaluate the active viewport after each page lands so multi-page gaps
  // continue filling seamlessly without polling timers.
  useEffect(() => {
    if (!active || !lastRangeRef.current) return
    scheduleFromRange(lastRangeRef.current)
  }, [active, catalog, loadedTurnIds, scheduleFromRange])

  const ensureTurn = useCallback((userMessageId: string): void => {
    requestBackground(userMessageId)
  }, [requestBackground])

  const retryTurn = useCallback(async (userMessageId: string): Promise<boolean> => {
    if (!userMessageId) return false
    const ownerTaskId = taskIdRef.current
    setFailedTurnIds(previous => {
      if (!previous.has(userMessageId)) return previous
      const next = new Set(previous)
      next.delete(userMessageId)
      return next
    })
    setRetryingTurnId(userMessageId)
    try {
      const ok = await loadRef.current(userMessageId, false)
      if (taskIdRef.current !== ownerTaskId) return false
      if (!ok && !loadedSetRef.current.has(userMessageId)) {
        setFailedTurnIds(previous => {
          if (previous.has(userMessageId)) return previous
          const next = new Set(previous)
          next.add(userMessageId)
          return next
        })
      }
      return ok
    } finally {
      if (taskIdRef.current === ownerTaskId) {
        setRetryingTurnId(current => (current === userMessageId ? null : current))
      }
    }
  }, [])

  return {
    failedTurnIds,
    retryingTurnId,
    handleViewportRange,
    ensureTurn,
    retryTurn
  }
}
