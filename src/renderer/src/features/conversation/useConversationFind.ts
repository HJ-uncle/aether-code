import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  validateConversationSearchQuery,
  type ConversationSearchCaseMode,
  type ConversationSearchHighlightTarget,
  type ConversationSearchMatchMode
} from '@renderer/core/engine/conversation-search-contract'
import { useConversationSearch } from '@renderer/core/engine/useConversationSearch'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { getTopOverlayId } from '@renderer/ui/overlay'
import { getCachedDeferredMessageContent, subscribeDeferredBodyCache } from '@renderer/core/engine/deferred-body-cache'
import { getEngineSource } from '@renderer/core/engine/source'
import type { ConversationTurnWindowHandle } from './ConversationTurnWindow'
import type { SessionConversationGroup } from './conversation-turns'
import {
  CONVERSATION_JUMP_HIGHLIGHT_FADE_MS,
  CONVERSATION_JUMP_HIGHLIGHT_MS,
  MAX_VIEWPORT_HIGHLIGHT_RANGES,
  applyConversationHighlights,
  clearConversationHighlights,
  collectLoadedMessageFindMatches,
  collectMessageDomMatches,
  detectFindShortcutContext,
  mergeRemoteSessionFindMatches,
  pickBestOccurrenceIndexForSnippet,
  scrollFindTargetIntoView,
  shouldHandleConversationFindShortcut,
  type ConversationFindDisplayTurn,
  type ConversationFindMatchEntry
} from './conversation-find'

interface ActiveJumpHighlight extends ConversationSearchHighlightTarget {
  messageId: string
  revision: number
  fading: boolean
  startedAt: number
}

interface PendingFindFocus {
  key: string
  messageId: string
  turnId?: string
  occurrenceIndex: number
  snippetText?: string
  triedTurnIds: Set<string>
  triedInitial: boolean
  loading: boolean
}

export interface UseConversationFindOptions {
  taskId: string
  active: boolean
  ready: boolean
  taskRunning: boolean
  messages: readonly ChatMessage[]
  conversationGroups: readonly SessionConversationGroup[]
  historyCompacted?: boolean
  displayTurns?: readonly ConversationFindDisplayTurn[] | null
  displayLoadedTurnIds: readonly string[]
  displayHistoryLoading: boolean
  displayHistoryError: string | null
  loadDisplayTurn: (userMessageId?: string) => Promise<boolean>
  scrollRef: RefObject<HTMLDivElement | null>
  turnWindowRef: RefObject<ConversationTurnWindowHandle | null>
  onPauseReading: () => void
  onRememberAnchor: (messageId: string, top: boolean) => void
  onMeasureScroll: () => void
}

export interface ConversationFindController {
  open: boolean
  query: string
  matchMode: ConversationSearchMatchMode
  caseMode: ConversationSearchCaseMode
  composing: boolean
  currentMessageId?: string
  revealRevision: number
  totalMatches: number
  currentIndex: number
  truncated: boolean
  remoteScanning: boolean
  error: string | null
  focusRevision: number
  openFindBar: () => void
  openFindWithQuery: (initialQuery: string) => void
  closeFindBar: () => void
  setQuery: (value: string) => void
  setComposing: (value: boolean) => void
  toggleCaseSensitive: () => void
  toggleRegex: () => void
  nextMatch: () => void
  prevMatch: () => void
  activateJumpHighlight: (messageId: string, target: ConversationSearchHighlightTarget, revision: number, messageElement?: HTMLElement | null) => boolean
  dismissJumpHighlightOnPointer: () => void
  scheduleHighlightRefresh: () => void
}

function queryMessageElement(container: HTMLElement, messageId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    `.work-conversation__content .work-conversation-turn [data-message-id="${CSS.escape(messageId)}"]`
  )
}

function readShortSelectionText(): string {
  if (typeof window === 'undefined') return ''
  const selected = window.getSelection?.()?.toString() ?? ''
  const trimmed = selected.trim()
  if (!trimmed || trimmed.length > 120 || /[\r\n]/.test(trimmed)) return ''
  return trimmed
}

export function useConversationFind(options: UseConversationFindOptions): ConversationFindController {
  const {
    taskId,
    active,
    ready,
    taskRunning,
    messages,
    conversationGroups,
    historyCompacted,
    displayTurns,
    displayLoadedTurnIds,
    displayHistoryLoading,
    displayHistoryError,
    loadDisplayTurn,
    scrollRef,
    turnWindowRef,
    onPauseReading,
    onRememberAnchor,
    onMeasureScroll
  } = options

  const [open, setOpen] = useState(false)
  const [query, setQueryState] = useState('')
  const [matchMode, setMatchMode] = useState<ConversationSearchMatchMode>('literal')
  const [caseMode, setCaseMode] = useState<ConversationSearchCaseMode>('smart')
  const [composing, setComposing] = useState(false)
  const [currentIndex, setCurrentIndex] = useState(0)
  const [focusRevision, setFocusRevision] = useState(0)
  const [jumpHighlight, setJumpHighlight] = useState<ActiveJumpHighlight | null>(null)
  const [windowRevealTick, setWindowRevealTick] = useState(0)
  const [streamThrottleTick, setStreamThrottleTick] = useState(0)
  const [deferredBodyRevision, setDeferredBodyRevision] = useState(0)

  useEffect(() => subscribeDeferredBodyCache(() => {
    setDeferredBodyRevision(value => value + 1)
  }), [])

  // MessageContent owns the rendered deferred body locally. Mirror completed
  // cache entries into the search snapshot so visible deferred text is also
  // searchable, not just the empty placeholder in controller.messages.
  const searchableMessages = useMemo(() => {
    const source = getEngineSource()
    return messages.map(message => {
      if (!message.deferredContent) return message
      const cached = getCachedDeferredMessageContent(message.deferredContent, source)
      if (!cached?.complete) return message
      return {
        ...message,
        content: cached.content,
        thinking: cached.thinking,
        deferredContent: undefined
      }
    })
  }, [messages, deferredBodyRevision])

  const lastJumpTargetRef = useRef<ConversationSearchHighlightTarget | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const activeMatchKeyRef = useRef<string | null>(null)
  const pendingFocusRef = useRef<PendingFindFocus | null>(null)
  const refreshFrameRef = useRef<number | null>(null)
  const messagesRef = useRef(searchableMessages)
  messagesRef.current = searchableMessages
  const messageCountRef = useRef(messages.length)

  // 会话切换时重置查找条与跳转高亮，避免跨会话串味。
  useEffect(() => {
    setOpen(false)
    setQueryState('')
    setMatchMode('literal')
    setCaseMode('smart')
    setComposing(false)
    setCurrentIndex(0)
    setJumpHighlight(null)
    lastJumpTargetRef.current = null
    activeMatchKeyRef.current = null
    pendingFocusRef.current = null
    clearConversationHighlights()
  }, [taskId])

  // 页面切走（如切去项目页或设置页）立即释放文档级 CSS.highlights。
  useEffect(() => {
    if (!active) {
      clearConversationHighlights()
      setJumpHighlight(null)
    }
  }, [active])

  // AI 正在流式输出时节流本地匹配与高亮，不随每个 token 同步扫描。
  useEffect(() => {
    if (!active || (!open && !jumpHighlight) || !taskRunning) return
    const timer = window.setInterval(() => {
      setStreamThrottleTick(value => value + 1)
    }, 200)
    return () => window.clearInterval(timer)
  }, [active, open, jumpHighlight, taskRunning])

  // 用户发出新消息时自动收起跳转高亮（不打扰正在进行的单会话查找条）。
  useEffect(() => {
    const prev = messageCountRef.current
    messageCountRef.current = messages.length
    if (messages.length > prev && jumpHighlight && Date.now() - jumpHighlight.startedAt > 500) {
      setJumpHighlight(null)
    }
  }, [messages.length, jumpHighlight])

  // 跳入高亮 6 秒自动淡出并清理。
  useEffect(() => {
    if (!jumpHighlight) return
    const fadeDelay = Math.max(0, CONVERSATION_JUMP_HIGHLIGHT_FADE_MS - (Date.now() - jumpHighlight.startedAt))
    const clearDelay = Math.max(0, CONVERSATION_JUMP_HIGHLIGHT_MS - (Date.now() - jumpHighlight.startedAt))
    const fadeTimer = window.setTimeout(() => {
      setJumpHighlight(current => (current && current.revision === jumpHighlight.revision ? { ...current, fading: true } : current))
    }, fadeDelay)
    const clearTimer = window.setTimeout(() => {
      setJumpHighlight(current => (current && current.revision === jumpHighlight.revision ? null : current))
    }, clearDelay)
    return () => {
      window.clearTimeout(fadeTimer)
      window.clearTimeout(clearTimer)
    }
  }, [jumpHighlight?.revision, jumpHighlight?.startedAt])

  const trimmedQuery = query.trim()
  const validationError = useMemo(() => {
    if (!open || !trimmedQuery) return null
    const result = validateConversationSearchQuery(trimmedQuery, matchMode)
    return result.ok ? null : result.message
  }, [open, trimmedQuery, matchMode])

  // 0ms 快路径：已加载消息本地同步匹配。流式运行中按 streamThrottleTick 节流读取最新 messages。
  const localMessagesSnapshot = taskRunning ? (void streamThrottleTick, messagesRef.current) : searchableMessages
  const hasDeferredBodies = searchableMessages.some(message => Boolean(message.deferredContent))
  const localMatchResult = useMemo(() => {
    if (!open || !trimmedQuery || composing) {
      return { ok: true as const, matches: [] as ConversationFindMatchEntry[], truncated: false }
    }
    return collectLoadedMessageFindMatches(localMessagesSnapshot, trimmedQuery, matchMode, caseMode)
  }, [open, trimmedQuery, composing, localMessagesSnapshot, matchMode, caseMode])

  const hasUnloadedHistory = Boolean(
    historyCompacted ||
    hasDeferredBodies ||
    (displayTurns && displayTurns.length > displayLoadedTurnIds.length)
  )

  // 后台补全：仅当会话存在未加载历史轮次时才调用引擎单会话流式检索。
  const remoteSearch = useConversationSearch(query, {
    enabled: active && open && ready && hasUnloadedHistory && Boolean(trimmedQuery) && !validationError,
    sessionIds: [taskId],
    matchMode,
    caseMode,
    isComposing: composing,
    maxSnippets: 20,
    limit: 200
  })

  const allMatches = useMemo(() => {
    if (!localMatchResult.ok) return []
    if (!hasUnloadedHistory || !remoteSearch.hits.length) return localMatchResult.matches
    return mergeRemoteSessionFindMatches(
      localMatchResult.matches,
      localMessagesSnapshot,
      remoteSearch.hits,
      displayTurns ?? undefined
    )
  }, [localMatchResult, hasUnloadedHistory, remoteSearch.hits, localMessagesSnapshot, displayTurns])

  const totalMatches = allMatches.length
  const truncated = localMatchResult.ok && (localMatchResult.truncated || remoteSearch.truncated)
  const effectiveError = validationError ?? (localMatchResult.ok ? null : localMatchResult.message)

  // 列表更新时尽量保住当前聚焦项，避免后台历史补全插到前面导致用户阅读位置跳动。
  useEffect(() => {
    if (!open) return
    if (!allMatches.length) {
      activeMatchKeyRef.current = null
      setCurrentIndex(0)
      return
    }
    const previousKey = activeMatchKeyRef.current
    if (previousKey) {
      const preserved = allMatches.findIndex(item => item.key === previousKey)
      if (preserved >= 0) {
        setCurrentIndex(preserved)
        return
      }
    }
    setCurrentIndex(prev => {
      const clamped = Math.min(Math.max(0, prev), allMatches.length - 1)
      activeMatchKeyRef.current = allMatches[clamped]?.key ?? null
      return clamped
    })
  }, [open, allMatches])

  const currentMatch = open && allMatches.length > 0
    ? allMatches[Math.min(currentIndex, allMatches.length - 1)] ?? null
    : null

  // 核心高亮绘制：仅扫描当前挂载在 ConversationTurnWindow 内的可见消息，零 DOM 改写。
  const syncDomHighlights = useCallback((): Range | null => {
    const container = scrollRef.current
    if (!active || !container) {
      clearConversationHighlights()
      return null
    }

    if (open) {
      if (!trimmedQuery || effectiveError) {
        clearConversationHighlights()
        return null
      }
      const messageNodes = container.querySelectorAll<HTMLElement>('.work-conversation__content .work-conversation-turn [data-message-id]')
      const allRanges: Range[] = []
      let currentRange: Range | null = null

      for (const node of messageNodes) {
        if (allRanges.length >= MAX_VIEWPORT_HIGHLIGHT_RANGES && currentRange) break
        const id = node.dataset.messageId
        const isCurrentMessage = Boolean(currentMatch && id === currentMatch.messageId)
        const remaining = isCurrentMessage
          ? MAX_VIEWPORT_HIGHLIGHT_RANGES
          : Math.max(0, MAX_VIEWPORT_HIGHLIGHT_RANGES - allRanges.length)
        if (remaining <= 0 && !isCurrentMessage) continue
        const domMatches = collectMessageDomMatches(node, trimmedQuery, matchMode, caseMode, remaining || 64)
        for (let idx = 0; idx < domMatches.length; idx++) {
          const item = domMatches[idx]
          if (allRanges.length < MAX_VIEWPORT_HIGHLIGHT_RANGES) {
            allRanges.push(item.range)
          }
          if (isCurrentMessage && currentMatch) {
            if (idx === currentMatch.occurrenceIndex) currentRange = item.range
          }
        }
        if (isCurrentMessage && !currentRange && domMatches.length > 0) {
          const picked = pickBestOccurrenceIndexForSnippet(domMatches, currentMatch?.snippetText)
          currentRange = domMatches[picked]?.range ?? domMatches[0].range
        }
      }

      applyConversationHighlights(allRanges, currentRange)
      return currentRange
    }

    if (jumpHighlight) {
      const targetNode = queryMessageElement(container, jumpHighlight.messageId)
      if (!targetNode) {
        clearConversationHighlights()
        return null
      }
      const domMatches = collectMessageDomMatches(
        targetNode,
        jumpHighlight.query,
        jumpHighlight.matchMode,
        jumpHighlight.caseMode
      )
      if (!domMatches.length) {
        clearConversationHighlights()
        return null
      }
      const bestIndex = pickBestOccurrenceIndexForSnippet(domMatches, jumpHighlight.snippetText)
      const currentRange = domMatches[bestIndex]?.range ?? domMatches[0].range
      applyConversationHighlights(
        domMatches.map(item => item.range),
        currentRange,
        { fading: jumpHighlight.fading }
      )
      return currentRange
    }

    clearConversationHighlights()
    return null
  }, [active, open, trimmedQuery, effectiveError, matchMode, caseMode, currentMatch, jumpHighlight, deferredBodyRevision, scrollRef])

  const syncDomHighlightsRef = useRef(syncDomHighlights)
  syncDomHighlightsRef.current = syncDomHighlights

  const scheduleHighlightRefresh = useCallback((): void => {
    if (refreshFrameRef.current !== null) return
    refreshFrameRef.current = window.requestAnimationFrame(() => {
      refreshFrameRef.current = null
      syncDomHighlightsRef.current()
    })
  }, [])

  useEffect(() => {
    scheduleHighlightRefresh()
  }, [scheduleHighlightRefresh, syncDomHighlights, messages.length, windowRevealTick, streamThrottleTick, deferredBodyRevision])

  useEffect(() => () => {
    if (refreshFrameRef.current !== null) {
      window.cancelAnimationFrame(refreshFrameRef.current)
      refreshFrameRef.current = null
    }
    clearConversationHighlights()
  }, [])

  const focusFindEntry = useCallback((entry: ConversationFindMatchEntry): void => {
    activeMatchKeyRef.current = entry.key
    pendingFocusRef.current = {
      key: entry.key,
      messageId: entry.messageId,
      turnId: entry.turnId,
      occurrenceIndex: entry.occurrenceIndex,
      snippetText: entry.snippetText,
      triedTurnIds: new Set(),
      triedInitial: false,
      loading: false
    }
    setWindowRevealTick(value => value + 1)
  }, [])

  // 当查找条目或输入变化导致命中变化时，自动滚到当前命中；必要时揭示虚拟窗口或按需加载冷历史轮次。
  useEffect(() => {
    const container = scrollRef.current
    const pending = pendingFocusRef.current
    if (!active || !open || !container || !pending || pending.loading) return
    if (!trimmedQuery || effectiveError) {
      pendingFocusRef.current = null
      return
    }

    const resolved = allMatches.find(match => match.key === pending.key && match.source === 'loaded')
    if (resolved) {
      pending.messageId = resolved.messageId
      pending.occurrenceIndex = resolved.occurrenceIndex
    }
    const node = queryMessageElement(container, pending.messageId)
    if (node) {
      onPauseReading()
      const domMatches = collectMessageDomMatches(node, trimmedQuery, matchMode, caseMode)
      const pickedIndex = pending.occurrenceIndex < domMatches.length
        ? pending.occurrenceIndex
        : pickBestOccurrenceIndexForSnippet(domMatches, pending.snippetText)
      scrollFindTargetIntoView(container, node, domMatches[pickedIndex]?.range)
      onRememberAnchor(pending.messageId, false)
      onMeasureScroll()
      pendingFocusRef.current = null
      scheduleHighlightRefresh()
      return
    }

    // 目标消息已在内存中，只是当前不在虚拟窗口内 -> 揭示该轮。
    const loadedGroup = conversationGroups.find(group =>
      group.messages.some(message => message.id === pending.messageId)
    )
    if (loadedGroup) {
      const isTop = displayTurns ? displayTurns[0]?.userMessageId === pending.messageId : messages[0]?.id === pending.messageId
      if (turnWindowRef.current?.reveal(loadedGroup.id, isTop, () => {
        if (pendingFocusRef.current === pending) {
          pending.loading = false
          setWindowRevealTick(value => value + 1)
        }
      })) {
        onPauseReading()
        pending.loading = true
      }
      return
    }

    // 目标消息属于未加载的冷历史轮次 -> 按需拉取该轮正文。
    if (displayHistoryLoading || displayHistoryError) return
    if (!displayTurns && historyCompacted && !pending.triedInitial) {
      pending.triedInitial = true
      pending.loading = true
      void loadDisplayTurn().finally(() => {
        if (pendingFocusRef.current === pending) {
          pending.loading = false
          setWindowRevealTick(value => value + 1)
        }
      })
      return
    }
    if (displayTurns) {
      const loadedSet = new Set(displayLoadedTurnIds)
      const turn = displayTurns.find(item =>
        (item.userMessageId === pending.messageId ||
          (pending.turnId && (item.conversationId === pending.turnId || item.userMessageId === pending.turnId))) &&
        !loadedSet.has(item.userMessageId) &&
        !pending.triedTurnIds.has(item.userMessageId)
      )
      if (turn) {
        pending.triedTurnIds.add(turn.userMessageId)
        pending.loading = true
        void loadDisplayTurn(turn.userMessageId).finally(() => {
          if (pendingFocusRef.current === pending) {
            pending.loading = false
            setWindowRevealTick(value => value + 1)
          }
        })
        return
      }
    }
    pendingFocusRef.current = null
  }, [
    active, open, trimmedQuery, effectiveError, matchMode, caseMode,
    allMatches, localMessagesSnapshot, deferredBodyRevision, conversationGroups, displayTurns, displayLoadedTurnIds,
    displayHistoryLoading, displayHistoryError, historyCompacted,
    loadDisplayTurn, scrollRef, turnWindowRef, windowRevealTick,
    onPauseReading, onRememberAnchor, onMeasureScroll, scheduleHighlightRefresh
  ])

  const openFindBar = useCallback((): void => {
    if (!active) return
    if (!open && document.activeElement instanceof HTMLElement) {
      previousFocusRef.current = document.activeElement
    }
    // 接管跳转高亮，避免两套状态叠加。
    setJumpHighlight(null)
    if (!query.trim()) {
      const selection = readShortSelectionText()
      if (selection) {
        setQueryState(selection)
      } else if (lastJumpTargetRef.current?.query) {
        const last = lastJumpTargetRef.current
        setQueryState(last.query)
        setMatchMode(last.matchMode)
        setCaseMode(last.caseMode === 'sensitive' ? 'sensitive' : 'smart')
      }
    }
    setOpen(true)
    setFocusRevision(value => value + 1)
  }, [active, open, query])

  const openFindWithQuery = useCallback((initialQuery: string): void => {
    if (!active) return
    const nextQuery = initialQuery.replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!open && document.activeElement instanceof HTMLElement) {
      previousFocusRef.current = document.activeElement
    }
    setJumpHighlight(null)
    if (nextQuery) {
      setQueryState(nextQuery)
      activeMatchKeyRef.current = null
      setCurrentIndex(0)
    }
    setOpen(true)
    setFocusRevision(value => value + 1)
  }, [active, open])

  const closeFindBar = useCallback((): void => {
    setOpen(false)
    pendingFocusRef.current = null
    clearConversationHighlights()
    const restore = previousFocusRef.current
    previousFocusRef.current = null
    if (restore && restore.isConnected && !restore.closest('.work-conversation-find')) {
      restore.focus({ preventScroll: true })
    }
  }, [])

  const setQuery = useCallback((value: string): void => {
    setQueryState(value)
    activeMatchKeyRef.current = null
    setCurrentIndex(0)
  }, [])

  // 查询变动并首次获得结果时自动滚动到第一处命中，保证输入即定位的跟手体验。
  const lastAutoScrolledSignatureRef = useRef('')
  useEffect(() => {
    if (!open || composing || !trimmedQuery || effectiveError || !allMatches.length) return
    const signature = `${trimmedQuery}\0${matchMode}\0${caseMode}`
    if (signature === lastAutoScrolledSignatureRef.current) return
    lastAutoScrolledSignatureRef.current = signature
    const first = allMatches[0]
    if (first) {
      setCurrentIndex(0)
      focusFindEntry(first)
    }
  }, [open, composing, trimmedQuery, effectiveError, matchMode, caseMode, allMatches, focusFindEntry])

  useEffect(() => {
    if (!open || !trimmedQuery) lastAutoScrolledSignatureRef.current = ''
  }, [open, trimmedQuery])

  const stepMatch = useCallback((delta: 1 | -1): void => {
    if (!allMatches.length) return
    const nextIdx = (currentIndex + delta + allMatches.length) % allMatches.length
    setCurrentIndex(nextIdx)
    const entry = allMatches[nextIdx]
    if (entry) focusFindEntry(entry)
  }, [allMatches, currentIndex, focusFindEntry])

  const nextMatch = useCallback(() => stepMatch(1), [stepMatch])
  const prevMatch = useCallback(() => stepMatch(-1), [stepMatch])

  const toggleCaseSensitive = useCallback(() => {
    setCaseMode(prev => (prev === 'sensitive' ? 'smart' : 'sensitive'))
  }, [])

  const toggleRegex = useCallback(() => {
    setMatchMode(prev => (prev === 'regex' ? 'literal' : 'regex'))
  }, [])

  // 全局 Ctrl/Cmd+F（作用域严格限制在对话区域，不抢占编辑器、终端、弹窗）以及 Esc 清理跳转高亮。
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent): void => {
      const key = event.key.toLowerCase()
      const mod = event.ctrlKey || event.metaKey
      if (mod && !event.altKey && !event.shiftKey && key === 'f') {
        const ctx = detectFindShortcutContext(event.target, active, Boolean(getTopOverlayId()))
        if (!shouldHandleConversationFindShortcut(ctx)) return
        event.preventDefault()
        openFindBar()
        return
      }
      if (event.key === 'Escape' && !getTopOverlayId()) {
        if (open) {
          event.preventDefault()
          closeFindBar()
        } else if (jumpHighlight) {
          setJumpHighlight(null)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, open, jumpHighlight, openFindBar, closeFindBar])

  const activateJumpHighlight = useCallback((
    messageId: string,
    target: ConversationSearchHighlightTarget,
    revision: number,
    messageElement?: HTMLElement | null
  ): boolean => {
    const trimmed = target.query.trim()
    if (!trimmed) return false
    const normalized: ConversationSearchHighlightTarget = {
      query: trimmed,
      matchMode: target.matchMode,
      caseMode: target.caseMode,
      ...(target.snippetText ? { snippetText: target.snippetText } : {})
    }
    lastJumpTargetRef.current = normalized
    // 遵循推荐设计：跳入后不自动弹出查找条；若用户之前曾开着查找条，则收起改为纯粹的跳入高亮。
    setOpen(false)
    pendingFocusRef.current = null
    setJumpHighlight({
      ...normalized,
      messageId,
      revision,
      fading: false,
      startedAt: Date.now()
    })

    const container = scrollRef.current
    const targetNode = messageElement ?? (container ? queryMessageElement(container, messageId) : null)
    if (!container || !targetNode) return false

    const domMatches = collectMessageDomMatches(targetNode, normalized.query, normalized.matchMode, normalized.caseMode)
    if (!domMatches.length) {
      clearConversationHighlights()
      return scrollFindTargetIntoView(container, targetNode)
    }
    const bestIndex = pickBestOccurrenceIndexForSnippet(domMatches, normalized.snippetText)
    const targetRange = domMatches[bestIndex]?.range ?? domMatches[0].range
    const scrolled = scrollFindTargetIntoView(container, targetNode, targetRange)
    applyConversationHighlights(domMatches.map(item => item.range), targetRange, { fading: false })
    return scrolled
  }, [scrollRef])

  const dismissJumpHighlightOnPointer = useCallback((): void => {
    if (!jumpHighlight) return
    if (Date.now() - jumpHighlight.startedAt < 350) return
    setJumpHighlight(null)
  }, [jumpHighlight])

  return {
    open,
    query,
    matchMode,
    caseMode,
    composing,
    totalMatches,
    currentMessageId: currentMatch?.messageId,
    revealRevision: windowRevealTick,
    currentIndex,
    truncated,
    remoteScanning: hasUnloadedHistory && remoteSearch.status === 'scanning',
    error: effectiveError,
    focusRevision,
    openFindBar,
    openFindWithQuery,
    closeFindBar,
    setQuery,
    setComposing,
    toggleCaseSensitive,
    toggleRegex,
    nextMatch,
    prevMatch,
    activateJumpHighlight,
    dismissJumpHighlightOnPointer,
    scheduleHighlightRefresh
  }
}
