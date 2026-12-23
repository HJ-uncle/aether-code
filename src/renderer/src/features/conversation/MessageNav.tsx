import { useCallback, useLayoutEffect, useMemo, useRef, useState, type JSX, type RefObject } from 'react'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import type { DisplayHistoryTurn } from '@renderer/core/engine/display-history'
import { toast } from '@renderer/core/toast'
import { MessageNavRail, type NavTurn } from './shared/MessageNavRail'
import { copyUserMessage } from './shared/user-message-clipboard'
import { sessionNavigationTurns, type SessionNavigationGroup } from './message-nav'
import type { ConversationTurnWindowHandle } from './ConversationTurnWindow'
import './message-nav.css'

const TURN_SELECTOR = '.conversation-turn-window .work-conversation-turn[data-turn-id]'

export function MessageNav({
  sessionKey, sessionId, workspaceRoot, messages, groups, historyIndex, loadedTurnIds, onLoadTurn, scrollRef, windowRef, onInspectHistory, onLatest, onPositioned
}: {
  /** Include engine source as well as task id so marks never cross engines. */
  sessionKey: string
  sessionId?: string
  workspaceRoot?: string | null
  messages: ChatMessage[]
  groups: readonly SessionNavigationGroup[]
  historyIndex?: readonly DisplayHistoryTurn[] | null
  loadedTurnIds?: readonly string[]
  onLoadTurn?: (userMessageId: string) => Promise<boolean>
  scrollRef: RefObject<HTMLDivElement | null>
  windowRef: RefObject<ConversationTurnWindowHandle | null>
  /** Pause following while the reader inspects an earlier turn. */
  onInspectHistory: () => void
  /** Return to the current live tail without remounting history. */
  onLatest: () => void
  /** Retain the newest explicit target if a cold history prefix arrives later. */
  onPositioned: (messageId: string, top: boolean) => void
}): JSX.Element {
  const turns = useMemo(() => sessionNavigationTurns(groups, historyIndex, loadedTurnIds), [groups, historyIndex, loadedTurnIds])
  const pending = useRef<{ userId: string; top: boolean; ready: boolean } | null>(null)
  const pendingCopy = useRef<string | null>(null)
  const current = useRef({ messages, groups, sessionKey, onLoadTurn, loadedTurnIds, historyIndex })
  useLayoutEffect(() => {
    current.current = { messages, groups, sessionKey, onLoadTurn, loadedTurnIds, historyIndex }
  }, [messages, groups, sessionKey, onLoadTurn, loadedTurnIds, historyIndex])
  const generation = useRef(0)
  useLayoutEffect(() => {
    generation.current++
    pending.current = null
    pendingCopy.current = null
    return () => { generation.current++; pendingCopy.current = null }
  }, [sessionKey])
  const [request, setRequest] = useState(0)
  const scrollToTurn = useCallback((turnId: string, top: boolean, userId: string): boolean => {
    const container = scrollRef.current
    if (!container) return false
    const positioned = (): void => {
      onPositioned(userId, top)
      setRequest(value => value + 1)
    }
    if (windowRef.current?.reveal(turnId, top, positioned)) return true
    const anchor = Array.from(container.querySelectorAll<HTMLElement>(TURN_SELECTOR))
      .find(node => node.dataset.turnId === turnId)
    if (!anchor) return false
    container.scrollTop = top ? 0 : Math.max(0,
      anchor.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 8)
    positioned()
    return true
  }, [scrollRef, windowRef, onPositioned])
  const navigate = useCallback((turn: NavTurn, top = false): void => {
    onInspectHistory()
    const { loadedTurnIds: loaded, historyIndex: index, onLoadTurn: load } = current.current
    const needsLoad = Boolean(index?.some(entry => entry.userMessageId === turn.message.id) && !loaded?.includes(turn.message.id))
    const target = { userId: turn.message.id, top, ready: !needsLoad }
    const scope = ++generation.current
    pending.current = target
    setRequest(value => value + 1)
    if (needsLoad && load) void load(turn.message.id).then(ok => {
      if (scope !== generation.current || pending.current !== target) return
      if (ok) target.ready = true
      else pending.current = null
      setRequest(value => value + 1)
    })
  }, [onInspectHistory])
  useLayoutEffect(() => {
    const target = pending.current
    if (!target?.ready) return
    const group = groups.find(group => group.messages.some(message => message.id === target.userId))
    if (!group) return
    if (scrollToTurn(group.id, target.top, target.userId)) {
      pending.current = null
    }
  }, [groups, messages, request, scrollToTurn])
  const top = useCallback(() => { if (turns[0]) navigate(turns[0], true) }, [navigate, turns])
  const latest = useCallback(() => {
    generation.current++
    pending.current = null
    onLatest()
  }, [onLatest])
  const copyText = useCallback((message: ChatMessage): void => {
    void copyUserMessage(message.content, { sessionId, workspaceRoot, attachments: message.attachments })
      .then(() => toast.success('已复制'), () => toast.error('复制失败，请重试'))
  }, [sessionId, workspaceRoot])
  const copy = useCallback((message: ChatMessage) => {
    // Never copy the abbreviated index preview as though it were the prompt.
    const existing = current.current.messages.find(item => item.id === message.id)
    if (existing) { copyText(existing); return }
    const key = current.current.sessionKey
    pendingCopy.current = message.id
    void current.current.onLoadTurn?.(message.id).then(ok => {
      if (current.current.sessionKey !== key || pendingCopy.current !== message.id) return
      if (!ok) pendingCopy.current = null
      setRequest(value => value + 1)
    })
  }, [copyText])
  useLayoutEffect(() => {
    const message = messages.find(item => item.id === pendingCopy.current)
    if (message) { pendingCopy.current = null; copyText(message) }
  }, [messages, request, copyText])

  // Work mutations keep their existing confirmation and controller guards in
  // the message actions. This navigator only reads, copies and marks turns.
  // Keep the rail's footprint during loading and short conversations so the
  // message column never shifts beneath the fixed running-service button.
  return <div className="work-message-nav-slot">
    <MessageNavRail sessionId={`work:${sessionKey}`} turns={turns} containerRef={scrollRef}
      turnSelector={TURN_SELECTOR} navigationKey={request}
      onNavigate={navigate} onTop={top} onBottom={latest} onCopy={copy} disabled
      className="work-message-nav" />
  </div>
}
