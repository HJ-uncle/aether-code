import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getSubagentProtocol, request } from '@renderer/core/engine/client'
import { acknowledgeSteer } from '@renderer/core/engine/steer-queue'
import { getSubagentRuns } from '@renderer/core/engine/subagent-store'
import { getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import type { SubagentRun } from '@shared/subagent'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { VirtualList } from '@renderer/ui/VirtualList'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { presentClientIssue, type ClientIssue } from '@renderer/core/errors/client-issue'
import type { ChatFileContext } from '../conversation/shared/chat-link'
import { getSessionMeta } from '../history/session-meta'
import { loadFullSessionSubagentTranscript, SessionTranscriptSupersededError, type SessionTranscriptWindow } from './subagent-transcript'
import { reuseSessionSubagentMessages, sessionSubagentErrorText } from './subagent-messages'
import { sessionMessageTimeline } from '../conversation/message-timeline'
import { MessageContent } from '../conversation/MessageContent'
import { SubagentInstruction } from './SubagentInstruction'
import { sessionSubagentInstructionTime } from './subagent-instruction'
import { sessionSubagentLiveMessage } from './subagent-live'
import { ErrorNotice } from '../conversation/ErrorNotice'
import './subagent-transcript.css'

export interface SubagentTranscriptMemory {
  window?: SessionTranscriptWindow
  scrollTop: number
  loaded?: boolean
  expanded: Map<string, number>
  opened: Set<string>
  rows?: SessionTranscriptWindow['rows']
  messages?: ChatMessage[]
}
export function newSessionSubagentTranscriptMemory(): SubagentTranscriptMemory {
  return { scrollTop: 0, expanded: new Map(), opened: new Set() }
}

const EMPTY_ROWS: NonNullable<SessionTranscriptWindow['rows']> = []
const EMPTY_MESSAGES: ChatMessage[] = []

const TranscriptMessage = memo(function TranscriptMessage({ message, name, isRunning, fileContext, active }: {
  message: ChatMessage; name: string; isRunning: boolean; fileContext: ChatFileContext; active: boolean
}): JSX.Element {
  const segments = useMemo(() => sessionMessageTimeline(message), [message])
  const display = useMemo(() => isRunning ? { ...message, status: 'streaming' as const } : message, [message, isRunning])
  const errorText = sessionSubagentErrorText(message)
  const time = sessionSubagentInstructionTime(message.createdAt)
  return <div className="work-subagent-transcript__reply">
    {time ? <div className="work-subagent-transcript__message-meta" aria-label={`${name}消息`}><span>{name}</span><time dateTime={time.dateTime} title={time.title}>{time.label}</time></div> : null}
    <MessageContent message={display} sessionId={fileContext.sessionId} fileContext={fileContext}
    active={active} readOnly defaultProcessOpen={false} showAllContent turnSegments={segments}>
    {errorText ? <ErrorNotice compact className="work-subagent-transcript__failure" error={errorText}
      context={{ status: message.status === 'interrupted' ? 'interrupted' : message.status === 'aborted' ? 'cancelled' : 'failed',
        runId: message.runId ?? '', error: message.error }} /> : null}
    </MessageContent>
  </div>
})

/** Opens and invocation transitions reconcile the complete archive. Reading
 * earlier prose retains its anchor while the live summary updates separately. */
export function SubagentTranscript({ source, parentSessionId, childSessionId, runId, name, memory, active = true, running = false, lastSeq = 0, status = '', refreshKey = 0, statusNote, liveRun, onHistoryLoaded }: {
  source: number; parentSessionId: string; childSessionId: string; runId: string; name: string; memory: SubagentTranscriptMemory
  active?: boolean; running?: boolean; lastSeq?: number; status?: string; refreshKey?: number; statusNote?: string; liveRun?: SubagentRun; onHistoryLoaded?: () => void
}): JSX.Element {
  const { ready } = useApp()
  const [, setRevision] = useState(0)
  const [loading, setLoading] = useState(false)
  const [issue, setIssue] = useState<ClientIssue | null>(null)
  const retryUsed = useRef(false)
  const [hasNew, setHasNew] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const epoch = useRef(0)
  const pending = useRef(false)
  const dirty = useRef(false)
  const force = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastStarted = useRef(0)
  const drainRef = useRef<() => void>(() => {})
  const scheduleRef = useRef<(explicit?: boolean) => void>(() => {})
  const manualRevision = useRef(refreshKey)
  const lastLiveSeq = useRef(0)
  const followingTail = useRef(true)
  const anchor = useRef<{ id: string; top: number } | { scrollTop: number } | 'tail' | null>(null)
  const redraw = useCallback((): void => setRevision(value => value + 1), [])
  const workspaceRoot = getSessionMeta(parentSessionId).workspacePath
  const fileContext = useMemo<ChatFileContext>(() => ({ sessionId: childSessionId, receiptParentSessionId: parentSessionId, workspaceRoot }), [childSessionId, parentSessionId, workspaceRoot])
  const captureAnchor = (followTail: boolean): void => {
    const container = scroller.current
    if (!container) return
    if (followTail) { anchor.current = 'tail'; return }
    const top = container.getBoundingClientRect().top
    const row = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(item => item.getBoundingClientRect().bottom > top)
    if (row?.dataset.messageId) anchor.current = { id: row.dataset.messageId, top: row.getBoundingClientRect().top - top }
  }
  const schedule = (explicit = false): void => {
    dirty.current = true
    force.current ||= explicit
    if (explicit) retryUsed.current = false
    if (!active || !ready || pending.current || timer.current !== undefined) return
    timer.current = setTimeout(() => { timer.current = undefined; drainRef.current() }, Math.max(0, 1200 - (Date.now() - lastStarted.current)))
  }
  scheduleRef.current = schedule
  const load = async (followTail: boolean): Promise<void> => {
    if (!active || !ready || pending.current) return
    if (!memory.window && memory.loaded && !followTail) anchor.current = { scrollTop: memory.scrollTop }
    else captureAnchor(followTail)
    pending.current = true
    lastStarted.current = Date.now()
    setLoading(true)
    const generation = epoch.current
    const expectedEngine = getExpectedEngine()
    const current = (): boolean => generation === epoch.current && source === getEngineSource()
    try {
      const subagentProtocol = await getSubagentProtocol()
      if (!current()) return
      const previous = memory.window
      const next = await loadFullSessionSubagentTranscript({ source, parentSessionId, childSessionId, runId, subagentProtocol }, input => request({ ...input, expectedEngine }), current)
      if (!current()) return
      const messages = reuseSessionSubagentMessages(next.rows, memory.rows, memory.messages, childSessionId)
      for (const row of next.rows) {
        if (row.role !== 'user') continue
        const clientMessageId = typeof row.clientMessageId === 'string' && row.clientMessageId
          ? row.clientMessageId
          : typeof row.metadata?.clientMessageId === 'string' && row.metadata.clientMessageId
            ? row.metadata.clientMessageId
            : undefined
        if (clientMessageId) acknowledgeSteer(childSessionId, clientMessageId)
      }
      memory.rows = next.rows
      memory.messages = messages
      memory.window = next
      memory.loaded = true
      retryUsed.current = false
      setIssue(null)
      onHistoryLoaded?.()
      // Disclosure keys follow replayed message IDs, which may be synthetic;
      // retain them for this bounded child conversation, not raw archive IDs.
      if (memory.expanded.size || memory.opened.size) {
        const keys = new Set(messages.map(message => message.id))
        for (const key of memory.expanded.keys()) if (!keys.has(key)) memory.expanded.delete(key)
        for (const key of memory.opened) if (!keys.has(key)) memory.opened.delete(key)
      }
      setHasNew(Boolean(previous && !followTail && next.rows.length > previous.rows.length))
      redraw()
    } catch (cause) {
      if (!current() || cause instanceof SessionTranscriptSupersededError) return
      const problem = presentClientIssue(cause, { operation: 'subagent-transcript', intent: 'user-read',
        hasContent: Boolean(memory.window?.rows.length), consecutiveFailures: retryUsed.current ? 2 : 1 })
      // Share the throttled trailing read with incoming revisions, never replay a turn.
      if (!retryUsed.current && problem.recovery === 'read') {
        retryUsed.current = true
        dirty.current = true
      } else setIssue(problem)
    } finally {
      if (current()) {
        pending.current = false
        if (!dirty.current) setLoading(false)
        // A revision received during the request must get a trailing read.
        if (dirty.current) schedule()
      }
    }
  }
  drainRef.current = (): void => {
    if (!dirty.current || !active || !ready || pending.current) return
    dirty.current = false
    const explicit = force.current
    force.current = false
    void load(explicit || (memory.window ? followingTail.current : !memory.loaded))
  }
  useEffect(() => {
    epoch.current++
    pending.current = false
    retryUsed.current = false
    lastLiveSeq.current = 0
    setLoading(false); setIssue(null); setHasNew(false)
    lastStarted.current = 0
    return () => { epoch.current++; if (timer.current !== undefined) clearTimeout(timer.current); timer.current = undefined }
  }, [source, parentSessionId, childSessionId, runId, active, ready, memory])
  useEffect(() => {
    // An explicit refresh belongs to the selected child, not to the next
    // detail opened while that request is in flight.
    dirty.current = false; force.current = false; anchor.current = null
  }, [source, parentSessionId, childSessionId, memory])
  useEffect(() => {
    const explicit = manualRevision.current !== refreshKey
    manualRevision.current = refreshKey
    schedule(explicit)
  }, [source, parentSessionId, childSessionId, runId, status, refreshKey, active, ready, memory])
  useEffect(() => {
    // Keep an already-open running subagent detail view fresh when child steps
    // advance without requiring the user to exit and re-enter. Throttled by schedule().
    if (!active || !ready || !running || !lastSeq || lastSeq <= lastLiveSeq.current) return
    lastLiveSeq.current = lastSeq
    scheduleRef.current(false)
  }, [active, ready, running, lastSeq])
  useEffect(() => {
    // Fallback live refresh while the detail view stays open on an active run,
    // covering periods where child archive steps commit between SSE sequence updates.
    if (!active || !ready || !running) return
    const interval = setInterval(() => { scheduleRef.current(false) }, 2500)
    return () => clearInterval(interval)
  }, [active, ready, running, source, parentSessionId, childSessionId, runId])
  useLayoutEffect(() => { if (scroller.current && memory.window) scroller.current.scrollTop = memory.scrollTop }, [memory, active])
  useLayoutEffect(() => {
    const container = scroller.current, position = anchor.current
    if (!container || !position) return
    if (position === 'tail') { container.scrollTop = container.scrollHeight; followingTail.current = true }
    else if ('scrollTop' in position) container.scrollTop = position.scrollTop
    else {
      const row = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(item => item.dataset.messageId === position.id)
      if (row) container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - position.top
    }
    memory.scrollTop = container.scrollTop
    anchor.current = null
  }, [memory.window])
  const rows = memory.window?.rows ?? EMPTY_ROWS
  // Opening an instruction or receiving a live token must not replay every
  // historical tool. Completed assistant rows also retain stable memo props.
  const messages = memory.rows === rows && memory.messages ? memory.messages : EMPTY_MESSAGES
  const senderNames = useMemo(() => new Map(getSubagentRuns(parentSessionId).map(run => [run.childSessionId, run.agentName?.trim() || ''])), [parentSessionId, refreshKey, messages])
  const lastAssistant = useMemo(() => messages.findLast(item => item.role === 'assistant'), [messages])
  const liveMessage = useMemo(() => memory.window ? sessionSubagentLiveMessage(liveRun, childSessionId, messages) : undefined, [memory.window, liveRun, childSessionId, messages])
  const window = memory.window
  return <section className="work-subagent-transcript" aria-label={`${name} 的对话`}>
    <IssueNotice compact issue={issue} busy={loading} onDismiss={() => setIssue(null)}
      action={issue?.recovery === 'read' ? { label: '重新读取子代理对话', disabled: !ready || loading, onClick: () => schedule(true) } : undefined} />
    <div className="work-subagent-transcript__scroll work-conversation__scroll" ref={scroller} onScroll={event => {
      const node = event.currentTarget
      if (memory.window) memory.scrollTop = node.scrollTop
      followingTail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64
    }} aria-busy={loading}>
      {window && (window.endpoint === '/conversation/history' || window.backend !== 'jsonl') ? <p className="work-subagent-transcript__notice">当前引擎仅提供保留的历史，早期记录可能不完整。</p> : null}
      <VirtualList
        items={messages}
        itemKey={message => message.id}
        itemHeight={120}
        threshold={40}
        scrollParentSelector=".work-subagent-transcript__scroll"
        renderItem={message => message.role === 'user'
          ? <SubagentInstruction message={message} memory={memory} redraw={redraw} fileContext={fileContext}
              senderLabel={message.collaborationOrigin?.participantId.startsWith('child:') ? senderNames.get(message.collaborationOrigin.participantId.slice('child:'.length)) : undefined} />
          : <TranscriptMessage message={message} name={name} fileContext={fileContext} active={active}
            isRunning={running && message === lastAssistant && message.runId === runId} />}
      />
      {liveMessage ? <div className="work-subagent-transcript__live" data-live-run-id={liveMessage.runId}>
        <p className="work-subagent-transcript__notice">实时进度</p>
        <MessageContent message={liveMessage} sessionId={childSessionId} fileContext={fileContext} active={active} readOnly defaultProcessOpen={false} showAllContent />
      </div> : null}
      {statusNote && !messages.some(message => message.runId === runId &&
        (message.error?.trim() === statusNote.trim() || message.content.includes(statusNote))) ?
        <ErrorNotice compact className="work-subagent-transcript__failure" error={statusNote}
          context={{ status: status === 'interrupted' ? 'interrupted' : status === 'cancelled' ? 'cancelled' : 'failed', runId, error: statusNote }} /> : null}
      {!messages.length && (!issue || loading) ? <div className="work-subagent-transcript__empty" role="status">{loading ? <><Spinner size={18} /><p>正在读取对话…</p></> : window ? <><Icon name="chat" size={24} /><p>{running ? '正在等待代理写入消息…' : '此代理没有可用的对话记录。'}</p></> : <p>连接就绪后可读取此代理的对话。</p>}</div> : null}
    </div>
    {hasNew ? <button type="button" className="work-subagent-transcript__new" onClick={() => {
      followingTail.current = true
      if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
      setHasNew(false)
    }}><Icon name="chevron-down" size={14} />查看最新消息</button> : null}
  </section>
}
