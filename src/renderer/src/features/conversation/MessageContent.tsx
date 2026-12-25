import { getSubagentRuns, subscribeSubagents } from '@renderer/core/engine/subagent-store'
import { requestSessionSubagent } from '../collaboration/subagent-navigation'
import { memo, useSyncExternalStore, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type MouseEvent, type KeyboardEvent, type ReactNode } from 'react'
import { TodoProgress, todoSummary } from './TodoProgress'
import type { EngineFileChange, EngineTodo } from '@shared/ipc'
import type { FinalResult } from '@shared/final-result'
import { deliveryFallbackCandidates } from '@shared/delivery-fallback-contract'
import type { ChatAttachment, ChatMessage } from '@renderer/core/engine/useChat'
import { getMessageBody } from '@renderer/core/engine/client'
import { extractText } from '@renderer/core/engine/chat-history'
import { isImageAttachment } from '@renderer/core/engine/chat-attachments'
import { finalAnswerForMessage, getMessageFinalResult } from '@renderer/core/engine/final-result'
import { collectTurnFileChanges, mergeFileChanges, ownsFileChange, type TurnFileChangeKind } from '@renderer/core/engine/tool-file-changes'
import { filterTurnSessionChanges, loadSessionChanges } from '@renderer/core/engine/session-changes-cache'
import { getEngineSource, getExpectedEngine, isEngineReady } from '@renderer/core/engine/source'
import { loadDeferredMessageContent } from '@renderer/core/engine/deferred-body-cache'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { ExtensionSlot, useExtensionMenuItems } from '../extensions'
import { extensionIcon } from '@renderer/app/navigation'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { AttachmentChip, type AttachmentPreview } from './shared/AttachmentChip'
import { attachmentIdentity, referencesAttachment } from './shared/attachment-references'
import { SentAttachmentPreview } from './shared/SentAttachmentPreview'
import type { ChatFileContext } from './shared/chat-link'
import { Markdown } from './shared/Markdown'
import { ThinkingRow } from './shared/ThinkingRow'
import { UserMessageContent } from './shared/UserMessageContent'
import { useCollapseMemory } from './shared/useCollapseMemory'
import { useSessionThinkingVisible } from './shared/session-display-store'
import { useEffectiveTaskMode } from './shared/task-mode-store'
import { useApp } from '@renderer/core/app-context'
import { CollaborationSummary } from '../collaboration/CollaborationSummary'
import { InlineActivity } from './InlineActivity'
import { DeliveryOriginalFiles } from './DeliveryOriginalFiles'
import { ProcessPanel } from './ProcessPanel'
import { ProcessSection } from './ProcessSection'
import { stageText, useMessageStage } from './SessionRunFeedback'
import { sessionProcessSections, type ProcessItem } from './process-sections'
import { ToolActivity } from './ToolActivity'
import { SESSION_THINKING_LABEL, captureSessionCollaborationMembership, sessionMessageThinking, sessionMessageTimeline, sessionMessagePresentation, sessionTranscriptPresentation, type SessionCollaborationMembership, type SessionMessageSegment, type SessionPresentationSegment } from './message-timeline'
import { replaceLastAssistantSegments } from './conversation-turns'
import { imageProcessOutcome, sessionMessageRunning, sessionToolKind } from './tool-presentation'
import './followup-disclosure.css'
import { sessionDeliveryProse } from './delivery-prose'
import { parseMentionContent, type Mention } from './shared/mention-context'
import { useSessionReferenceNavigation } from './ReferenceNavigation'
import { sessionChangePathKey } from '../artifacts/file-changes'
import { sessionNetFileChangeStats } from '../artifacts/file-change-presentation'
import { ChangeReviewActions } from '../artifacts/ChangeReviewActions'
import { Popover } from '@renderer/ui/Popover'
import type { ArtifactNavigation } from '../sessions/session-presentation'
import { sessionProgressTurnScope } from './turn-progress'

// Only mount the receipt merge and line diffs while the popover is present.
function TurnFileDetails({ files, fileChanges, processTools, sessionId, fileContext, turnRunning, readOnly, onViewArtifacts }:
  Pick<MessageContentProps, 'sessionId' | 'fileContext' | 'readOnly'> & {
    files: ReturnType<typeof collectTurnFileChanges>['files']
    fileChanges?: EngineFileChange[]
    onViewArtifacts?: () => void
    processTools: NonNullable<ChatMessage['tools']>
    turnRunning: boolean
  }): JSX.Element {
  const root = fileContext.workspaceRoot
  const parentSessionId = fileContext.receiptParentSessionId
  const changes = useMemo(() => mergeFileChanges(
    fileChanges,
    processTools.flatMap(tool => [
      tool.change,
      tool.changes,
      tool.commandJob?.sessionId === sessionId || (parentSessionId && tool.commandJob?.sessionId === parentSessionId)
        ? tool.commandJob.changes
        : undefined
    ])
  ).filter(change => ownsFileChange(change, sessionId, parentSessionId))
    .map(change => change.sessionId ? change : { ...change, sessionId }), [fileChanges, processTools, sessionId, parentSessionId])
  const statsByPath = useMemo(() => {
    const grouped = new Map<string, EngineFileChange[]>()
    for (const change of changes) {
      const key = sessionChangePathKey(change.path, root)
      const list = grouped.get(key)
      if (list) list.push(change)
      else grouped.set(key, [change])
    }
    const stats = new Map<string, ReturnType<typeof sessionNetFileChangeStats>>()
    for (const [key, group] of grouped) stats.set(key, sessionNetFileChangeStats(group, root))
    return stats
  }, [root, changes])
  const prefix = root?.replace(/\\/g, '/').replace(/\/+$/, '')
  const labels: Record<TurnFileChangeKind, string> = { created: '新增', deleted: '删除', modified: '修改' }
  return <>
    <div className="work-message__file-summary-card-head">
      <span>文件修改</span>
      {changes.length ? <ChangeReviewActions mode="turn" sessionId={sessionId} workspacePath={root}
        changes={changes} streaming={turnRunning} disabled={readOnly} onChanged={() => undefined}
        revertActionLabel="撤回修改" showBlockedHint={false} /> : null}
      {onViewArtifacts ? <button type="button" className="work-message__view-artifacts" onClick={onViewArtifacts}>查看成果</button> : null}
    </div>
    <ul className="work-message__file-summary-list" aria-label="修改文件列表">
      {files.map(item => {
        const stats = statsByPath.get(sessionChangePathKey(item.path, root))
        const path = item.path.replace(/\\/g, '/')
        const displayPath = prefix && path.toLowerCase().startsWith(`${prefix.toLowerCase()}/`) ? path.slice(prefix.length + 1) : path
        const slash = displayPath.lastIndexOf('/')
        const dirPart = slash > 0 ? displayPath.slice(0, slash) : ''
        const filePart = slash > 0 ? displayPath.slice(slash + 1) : slash === 0 ? displayPath.slice(1) : displayPath
        const hasLeadingSlash = slash >= 0
        return <li key={item.path} className="work-message__file-summary-item">
          <span className={`work-message__file-summary-kind work-message__file-summary-kind--${item.kind}`}>{labels[item.kind]}</span>
          <span className="work-message__file-summary-path" title={item.path}>
            {dirPart ? <span className="work-message__file-summary-dir"><span className="work-message__file-summary-dir-inner">{dirPart}</span></span> : null}
            <span className="work-message__file-summary-name">{hasLeadingSlash ? <span className="work-message__file-summary-sep">/</span> : null}{filePart}</span>
          </span>
          {stats && (stats.added > 0 || stats.removed > 0) ? <span className="work-message__file-summary-stats"
            title={stats.approximate ? '行数为估算值' : undefined}
            aria-label={`${stats.approximate ? '估算：' : ''}新增 ${stats.added} 行，删除 ${stats.removed} 行`}>
            {stats.added > 0 ? <span className="work-message__file-summary-add">{stats.approximate ? '≈' : ''}+{stats.added}</span> : null}
            {stats.removed > 0 ? <span className="work-message__file-summary-del">{stats.approximate ? '≈' : ''}-{stats.removed}</span> : null}
          </span> : null}
        </li>
      })}
    </ul>
  </>
}

export interface MessageReveal {
  messageId: string
  key: string
  temporary: boolean
}

// Ctrl+F only borrows the disclosure for the current result. Global jumps
// remain readable after acknowledgement; a manual choice overrides either.
function useRevealOpen(target?: MessageReveal) {
  const [last, setLast] = useState<MessageReveal>()
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  if (last?.key !== target?.key || last?.messageId !== target?.messageId) {
    setLast(target)
    setDismissed(false)
    if (target && !target.temporary) setOpen(true)
  }
  const visible = open || Boolean(target && !dismissed)
  return [visible, (next: boolean) => {
    setDismissed(!next)
    setOpen(next)
  }] as const
}

export interface MessageContentProps {
  resizeBlocks?: boolean
  message: ChatMessage
  sessionId: string
  fileContext: ChatFileContext
  active: boolean
  onFileLink?: (event: MouseEvent<HTMLElement>) => void
  onFileContextMenu?: (event: MouseEvent<HTMLElement>) => void
  onFileKeyDown?: (event: KeyboardEvent<HTMLElement>) => void
  onOpenFile?: (path: string) => void
  onOpenChange?: (change: EngineFileChange) => void
  onOpenArtifacts?: (request: ArtifactNavigation) => void
  revealTool?: { toolId: string; revision: number } | null
  reveal?: MessageReveal
  turnSegments?: SessionMessageSegment[]
  turnFileChanges?: EngineFileChange[]
  processKey?: string
  todos?: EngineTodo[]
  /** Render the plan as a top-level card at the turn bottom instead of inside this process section. */
  planAtTurnBottom?: boolean
  defaultProcessOpen?: boolean
  /** Hydrate deferred reasoning when a user opens the execution process. */
  onLoadProcess?: (page?: number) => Promise<boolean>
  showAllContent?: boolean
  finalAnswer?: { text: string } | false
  deliveryResult?: FinalResult
  readOnly?: boolean
  showProcessing?: boolean
  userActions?: ReactNode
  replyActions?: ReactNode
  replyMenuItems?: ContextMenuItem[]
  usage?: ReactNode
  footer?: ReactNode
  children?: ReactNode
}

/** Keep one coherent page mounted. A failed request leaves the previous page readable. */
function ProcessPager({ window: slice, active, load }: {
  window: NonNullable<ChatMessage['processWindow']>
  active: boolean
  load: (page: number) => Promise<boolean>
}): JSX.Element {
  const pending = useRef(false)
  const [reading, setReading] = useState(false)
  const [failed, setFailed] = useState<number | null>(null)
  const summary = slice.start === slice.end
  const page = (slice.total - slice.end) / slice.pageSize
  const last = Math.ceil(slice.total / slice.pageSize) - 1
  const read = useCallback(async (target: number) => {
    if (pending.current) return
    pending.current = true
    setReading(true)
    setFailed(null)
    try {
      if (!await load(target)) setFailed(target)
    } catch {
      setFailed(target)
    } finally {
      pending.current = false
      setReading(false)
    }
  }, [load])
  useEffect(() => {
    if (active && summary && failed === null) void read(0)
  }, [active, summary, failed, read])
  return <div className="work-message__process-navigation" role="group" aria-label="过程分页" aria-busy={reading}>
    {failed !== null ? <button type="button" className="btn btn--sm" onClick={() => void read(failed)}>读取失败，重试</button> : null}
    {summary ? (failed === null ? <small role="status">正在读取步骤…</small> : null) : <>
      <button type="button" className="work-message__process-jump" aria-label="查看最早步骤" title="查看最早步骤"
        disabled={reading || page === last} onClick={() => void read(last)}><Icon name="chevron-double-up" size={15} /></button>
      <button type="button" className="btn btn--sm" disabled={reading || page === last} onClick={() => void read(page + 1)}>更早</button>
      <small aria-live="polite">{slice.start + 1}–{slice.end} / {slice.total}</small>
      <button type="button" className="btn btn--sm" disabled={reading || page === 0} onClick={() => void read(page - 1)}>较新</button>
      <button type="button" className="work-message__process-jump" aria-label="查看最新步骤" title="查看最新步骤"
        disabled={reading || page === 0} onClick={() => void read(0)}><Icon name="chevron-double-down" size={15} /></button>
    </>}
  </div>
}

/** Message presentation is shared; the owning conversation supplies its actions and approvals. */
export const MessageContent = memo(function MessageContent({
  message: sourceMessage, sessionId, fileContext, active, onFileLink, onFileContextMenu, onFileKeyDown, onOpenFile, onOpenChange, onOpenArtifacts,
  revealTool = null, reveal, turnSegments, turnFileChanges: turnFileChangesProp, processKey, todos, planAtTurnBottom, defaultProcessOpen, onLoadProcess, showAllContent = false, finalAnswer, deliveryResult, readOnly = false, showProcessing = false,
  userActions, replyActions, replyMenuItems, usage, footer, children, resizeBlocks
}: MessageContentProps): JSX.Element {
  const deferred = sourceMessage.deferredContent
  const deferredKey = deferred ? JSON.stringify([deferred.sessionId, deferred.messageIds, deferred.bytes]) : ''
  const [deferredAttempt, setDeferredAttempt] = useState(0)
  const [deferredState, setDeferredState] = useState<{ key: string; status: 'loading' | 'loaded' | 'failed'; content: string; thinking: string }>({
    key: '', status: 'loaded', content: '', thinking: ''
  })
  useEffect(() => {
    if (!deferred) {
      setDeferredState({ key: '', status: 'loaded', content: '', thinking: '' })
      return
    }
    let current = true
    const source = getEngineSource()
    setDeferredState({ key: deferredKey, status: 'loading', content: '', thinking: '' })
    void loadDeferredMessageContent(deferred, source, getMessageBody, extractText).then(({ content, thinking }) => {
      if (!current || source !== getEngineSource()) return
      setDeferredState({ key: deferredKey, status: 'loaded', content, thinking })
    }).catch(() => {
      if (current && source === getEngineSource()) setDeferredState(previous => ({ ...previous, key: deferredKey, status: 'failed' }))
    })
    return () => { current = false }
  }, [deferredAttempt, deferredKey])
  const message = useMemo(() => deferred && deferredState.key === deferredKey && deferredState.status === 'loaded'
    ? { ...sourceMessage, content: deferredState.content, thinking: deferredState.thinking, deferredContent: undefined }
    : sourceMessage, [deferred, deferredKey, deferredState, sourceMessage])
  const deferredPending = Boolean(deferred && !(deferredState.key === deferredKey && deferredState.status === 'loaded'))
  const { settings } = useApp()
  const taskModeEnabled = useEffectiveTaskMode(sessionId, settings, settings.lastAgentId || undefined)
  const peer = message.collaborationOrigin || message.childSenderId
  const resizeScope = (key: string) => resizeBlocks ? JSON.stringify([getEngineSource(), sessionId, message.id, key]) : undefined
  const extensionContext = { sessionId, workspacePath: fileContext.workspaceRoot, engineReady: active && isEngineReady(), messageId: message.id, messageRole: message.role }
  const pluginActions = useExtensionMenuItems('message.actions', extensionContext)
  const [pluginMenu, setPluginMenu] = useState<{ x: number; y: number; anchor: HTMLElement } | null>(null)
  useEffect(() => { setPluginMenu(null) }, [active, sessionId, message.id])
  const pluginMenuItems = useMemo<ContextMenuItem[]>(() => (
    !readOnly
      ? pluginActions.map(item => ({ ...item, icon: item.icon ? <Icon name={extensionIcon(item.icon)} size={14} /> : undefined }))
      : []
  ), [pluginActions, readOnly])
  const assistantMenuItems = useMemo<ContextMenuItem[]>(() => {
    const builtIn = replyMenuItems ?? []
    if (!pluginMenuItems.length) return builtIn
    if (!builtIn.length) return pluginMenuItems
    return [
      ...builtIn,
      ...pluginMenuItems.map((item, index) => (index === 0 ? { ...item, separatorBefore: true } : item))
    ]
  }, [replyMenuItems, pluginMenuItems])
  const hasBuiltInReplyMenu = Boolean(replyMenuItems?.length)
  const pluginButton = active && !readOnly && pluginMenuItems.length ? <button type="button" className="message__action" aria-label="消息插件操作" title="插件操作" aria-haspopup="menu" aria-expanded={Boolean(pluginMenu)} onClick={event => { const anchor = event.currentTarget, rect = anchor.getBoundingClientRect(); setPluginMenu({ x: rect.right, y: rect.bottom, anchor }) }}><Icon name="dots-horizontal" size={14} /></button> : null
  const assistantMenuButton = active && assistantMenuItems.length ? <button type="button" className="message__action" aria-label={hasBuiltInReplyMenu ? '更多回复操作' : '消息插件操作'} title={hasBuiltInReplyMenu ? '更多操作' : '插件操作'} aria-haspopup="menu" aria-expanded={Boolean(pluginMenu)} onClick={event => { const anchor = event.currentTarget, rect = anchor.getBoundingClientRect(); setPluginMenu({ x: rect.right, y: rect.bottom, anchor }) }}><Icon name="dots-horizontal" size={14} /></button> : null
  const activeMenuItems = message.role === 'assistant' ? assistantMenuItems : pluginMenuItems
  const segments = useMemo(() => {
    if (deferred && deferredState.key === deferredKey && deferredState.status === 'loaded') {
      return turnSegments
        ? replaceLastAssistantSegments(turnSegments, message, fileContext)
        : sessionMessageTimeline(message, fileContext)
    }
    return turnSegments ?? sessionMessageTimeline(message, fileContext)
  }, [deferred, deferredKey, deferredState.status, fileContext, message, turnSegments])
  const processTools = useMemo(() => segments.flatMap(segment => segment.kind === 'tools' ? segment.tools : []), [segments])
  const collaborationMessages = useMemo(
    () => segments.flatMap(item => item.kind === 'followup' && (item.message.childSenderId || item.message.collaborationOrigin) ? [item.message] : []),
    [segments]
  )
  const goalScope = useMemo(
    () => ({
      sessionId,
      runId: message.run?.runId,
      turnId: message.run?.turnId,
      tools: processTools,
      messages: collaborationMessages,
      renderPeer: (peer: ChatMessage) => <PeerDeliveryMessage compact message={peer} fileContext={fileContext} />,
      fileContext,
      onOpenFile,
      onOpenChange,
      active,
      readOnly
    }),
    [sessionId, message.run?.runId, message.run?.turnId, processTools, collaborationMessages, fileContext, onOpenFile, onOpenChange, active, readOnly]
  )
  const collaborationMembership = useRef<SessionCollaborationMembership | undefined>(undefined)
  const finalResult = getMessageFinalResult(message, sessionId)
  const originalRoot = message.run?.workspacePaths?.[0] ?? fileContext.workspaceRoot
  const publishedResult = deliveryResult?.sessionId === sessionId ? deliveryResult : finalResult
  const deliveryCandidates = useMemo(() => {
    if (message.role !== 'assistant' || fileContext.receiptParentSessionId || message.run && message.run.sessionId !== sessionId) return []
    const publishedPaths = new Set(publishedResult?.items.map(item => sessionChangePathKey(item.path, originalRoot)))
    return deliveryFallbackCandidates(processTools).filter(item => !publishedPaths.has(sessionChangePathKey(item.path, originalRoot)))
  }, [fileContext.receiptParentSessionId, message.role, message.run, originalRoot, processTools, publishedResult, sessionId])
  const turnRunning = sessionMessageRunning(message)
  const stage = useMessageStage(turnRunning && !showAllContent && message.role === 'assistant', sessionId, message.id)
  const thinking = !stage && turnRunning && sessionMessageThinking(message)
  const presentation = useMemo(() => showAllContent ? sessionTranscriptPresentation(segments) : sessionMessagePresentation(segments, collaborationMembership.current,
    finalAnswer === undefined ? finalAnswerForMessage(message, sessionId) : finalAnswer, turnRunning), [segments, message, sessionId, finalAnswer, turnRunning, showAllContent])
  const answerText = presentation.flatMap(segment => segment.kind === 'answer' ? [segment.text] : []).join('\n\n')
  const canCopy = Boolean(answerText) && !['streaming', 'waiting'].includes(message.status)
  const preserveCollaborationLayout = (): void => {
    // A neighbouring completion must not unmount a card or control the user
    // is reading. This choice lasts only for this mounted message.
    collaborationMembership.current ??= captureSessionCollaborationMembership(presentation)
  }
  const [thinkingOpen] = useSessionThinkingVisible(fileContext.receiptParentSessionId ?? sessionId)
  const executionSegments: ProcessItem[] = []
  let followupTarget: MessageReveal | undefined
  for (const segment of presentation) {
    if (segment.kind !== 'process') continue
    for (const item of segment.segments) {
      if (item.kind === 'followup' && item.message.id === reveal?.messageId) followupTarget = reveal
      const prev = executionSegments[executionSegments.length - 1]
      if (item.kind === 'content' && prev?.kind === 'content') {
        executionSegments[executionSegments.length - 1] = { ...prev, text: `${prev.text}${item.text}` }
      } else {
        executionSegments.push(item)
      }
    }
  }
  const hasRecords = executionSegments.some(item => item.kind !== 'thinking' || thinkingOpen)
  const plan = !showAllContent && todos?.length && !planAtTurnBottom ? todos : undefined
  const planToolStats = useMemo(() => {
    if (!plan || !processTools.length) return { assigned: 0, unassigned: processTools.length }
    const ids = new Set(plan.map(item => item.id))
    let assigned = 0
    for (const tool of processTools) {
      if (tool.planStepId && ids.has(tool.planStepId)) assigned += 1
    }
    return { assigned, unassigned: processTools.length - assigned }
  }, [plan, processTools])
  const inProcessPlan = plan && taskModeEnabled ? plan : undefined
  const showDirectProcessPanel = hasRecords && (!inProcessPlan || planToolStats.assigned === 0)
  const showFallbackProcessPanel = hasRecords && Boolean(inProcessPlan) && planToolStats.assigned > 0 && (planToolStats.unassigned > 0 || Boolean(revealTool))
  const processWindow = onLoadProcess ? message.processWindow : undefined
  const stepCount = processWindow?.total ?? processTools.length
  const hasProcess = hasRecords || Boolean(plan) || Boolean(processWindow)
  // Live turns show activity inline. The separate transcript keeps its own disclosure.
  const inlineProcess = turnRunning && !showAllContent
  const showProcessToggle = hasProcess && !inlineProcess
  const [fileSummaryOpen, setFileSummaryOpen] = useState(false)
  const subagentTools = useMemo(
    () => !fileContext.receiptParentSessionId && message.role === 'assistant'
      ? processTools.filter(tool => sessionToolKind(tool) === 'subagent')
      : [],
    [fileContext.receiptParentSessionId, message.role, processTools]
  )
  const hasSubagentTool = subagentTools.length > 0
  const turnRunId = message.run?.runId ?? message.runId
  const turnId = message.run?.turnId ?? message.conversationId
  const engineSource = getEngineSource()
  const engineReady = active && isEngineReady()
  const subagentMatchKey = useSyncExternalStore(subscribeSubagents, () => {
    if (!hasSubagentTool || !sessionId) return ''
    const runs = getSubagentRuns(sessionId)
    const toolIds = new Set(subagentTools.map(tool => tool.id))
    const childIds = new Set(subagentTools.map(tool => tool.subagent?.childSessionId ?? tool.subagentRef?.identity.childSessionId).filter((id): id is string => Boolean(id)))
    return runs
      .filter(run => toolIds.has(run.parentToolCallId) || childIds.has(run.childSessionId))
      .map(run => `${run.parentToolCallId}=${run.childSessionId}:${run.runId}:${run.status}:${run.finishedAt ?? ''}`)
      .sort()
      .join('|')
  })
  const ledgerScope = `${engineSource}:${sessionId}:${turnRunId ?? ''}:${turnId ?? ''}`
  const [ledgerState, setLedgerState] = useState<{ scope: string; changes: EngineFileChange[] }>({ scope: '', changes: [] })
  const lastLedgerRefreshRef = useRef<{ scope: string; signature: string; running: boolean } | null>(null)
  useEffect(() => {
    if (!hasSubagentTool || !sessionId || !engineReady || (!turnRunId && !turnId)) return
    const previous = lastLedgerRefreshRef.current
    const sameScope = previous?.scope === ledgerScope
    const signatureChanged = sameScope && previous.signature !== subagentMatchKey
    const turnSettled = sameScope && previous.running && !turnRunning
    const force = signatureChanged || turnSettled
    lastLedgerRefreshRef.current = { scope: ledgerScope, signature: subagentMatchKey, running: turnRunning }
    let cancelled = false
    void loadSessionChanges(sessionId, force)
      .then(rows => {
        if (cancelled) return
        const turnRows = filterTurnSessionChanges(rows, turnRunId, turnId)
        setLedgerState({ scope: ledgerScope, changes: turnRows })
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [hasSubagentTool, sessionId, engineReady, ledgerScope, turnRunId, turnId, subagentMatchKey, turnRunning])
  const turnLedgerChanges = ledgerState.scope === ledgerScope ? ledgerState.changes : []
  const effectiveFileChanges = useMemo(() => {
    const base = turnFileChangesProp ?? message.fileChanges
    if (!turnLedgerChanges.length) return base
    return mergeFileChanges(base, turnLedgerChanges)
  }, [turnFileChangesProp, message.fileChanges, turnLedgerChanges])
  const extraChangesByToolId = useMemo(() => {
    if (!hasSubagentTool || !turnLedgerChanges.length) return undefined
    const byChild = new Map<string, EngineFileChange[]>()
    for (const change of turnLedgerChanges) {
      const childId = change.producerChildSessionId
      if (!childId) continue
      const list = byChild.get(childId)
      if (list) list.push(change)
      else byChild.set(childId, [change])
    }
    if (!byChild.size) return undefined
    const parentToChild = new Map<string, string>()
    for (const entry of subagentMatchKey ? subagentMatchKey.split('|') : []) {
      const eq = entry.indexOf('=')
      const colon = entry.indexOf(':', eq + 1)
      if (eq > 0 && colon > eq) parentToChild.set(entry.slice(0, eq), entry.slice(eq + 1, colon))
    }
    const map = new Map<string, EngineFileChange[]>()
    for (const tool of subagentTools) {
      const childId = tool.subagent?.childSessionId ?? tool.subagentRef?.identity.childSessionId ?? parentToChild.get(tool.id)
      const childChanges = childId ? byChild.get(childId) : undefined
      if (childChanges?.length) map.set(tool.id, childChanges)
    }
    return map.size ? map : undefined
  }, [hasSubagentTool, turnLedgerChanges, subagentMatchKey, subagentTools])
  const turnFileChanges = useMemo(
    () => collectTurnFileChanges({
      fileChanges: effectiveFileChanges,
      tools: processTools,
      sessionId,
      receiptParentSessionId: fileContext.receiptParentSessionId
    }),
    [effectiveFileChanges, processTools, sessionId, fileContext.receiptParentSessionId]
  )
  const hasReplyContent = presentation.some(segment => segment.kind === 'answer' || segment.kind === 'content')
  const hasStandaloneActivity = presentation.some(segment => segment.kind === 'tool' || segment.kind === 'collaboration')
  // Image and plan inspections keep the same manual choice across run phases.
  const hasImageStep = processTools.some(tool =>
    tool.name === 'generate_image' || tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music' || tool.name === 'transcribe_audio'
  )
  const imageOutcome = hasImageStep ? imageProcessOutcome(processTools, message.run?.assistantMessageId === message.id ? message.run.imageBatch : undefined) : undefined
  const processScope = `${getEngineSource()}:${sessionId}:${processKey ?? message.id}`
  const processPhase = turnRunning ? 'running' : 'settled'
  const processSections = !showAllContent && hasRecords
    ? sessionProcessSections(executionSegments, fileContext.sessionId, fileContext.receiptParentSessionId, extraChangesByToolId)
    : []
  const visibleProcessSections = processSections.filter(item =>
    item.kind !== 'section' || item.toolCount > 0 || (thinkingOpen && item.thinkingCount > 0)
  )
  // A single settled tool stage already has its own disclosure row; skip the
  // redundant outer “过程” bar and host file summary / jump buttons on it.
  const rawSingleSection = !processWindow && !showAllContent && !inlineProcess && showDirectProcessPanel && !inProcessPlan
    && visibleProcessSections.length === 1
    && visibleProcessSections[0].kind === 'section'
    && visibleProcessSections[0].toolCount > 0
    ? visibleProcessSections[0]
    : undefined
  const singleSection = rawSingleSection && turnFileChanges.totalFiles > rawSingleSection.fileChangeCount
    ? { ...rawSingleSection, fileChangeCount: turnFileChanges.totalFiles }
    : rawSingleSection
  const panelKey = processWindow ? `${processScope}:${processPhase}:${processWindow.start}` : `${processScope}:${processPhase}`
  const [processMemory, setProcessOpen] = useCollapseMemory(`work-message:${processScope}:${hasImageStep ? 'image-process' : plan ? 'plan-process' : processPhase}`)
  // Hydrating deferred reasoning can prepend a thinking row. Its key must
  // not reset the disclosure just opened by the user or its scroll position.
  const standaloneKey = singleSection?.segments.find(item => item.kind === 'tool' || item.kind === 'tools' || item.kind === 'collaboration')?.key ?? singleSection?.key
  const [singleSectionManual, setSingleSectionOpen] = useCollapseMemory(standaloneKey ? `work-process-section:${processScope}:${standaloneKey}` : undefined)
  const singleSectionOpen = singleSectionManual ?? false
  const [revealedProcess, setRevealedProcess] = useRevealOpen(followupTarget)
  const processOpen = inlineProcess || revealedProcess || (processMemory ?? defaultProcessOpen ?? false)
  const effectiveProcessOpen = singleSection ? singleSectionOpen : processOpen
  const handleSingleSectionOpenChange = (next: boolean): void => {
    if (next && !singleSectionOpen && message.deferredReasoning?.messageIds.length) {
      void Promise.resolve(onLoadProcess?.()).catch((err) => {
        console.warn('[conversation] Failed to load deferred process:', err)
      })
    }
    setSingleSectionOpen(next)
  }
  // A folded process is not visible output. Keep acknowledging active work
  // instead of leaving only its disclosure bar and an empty reply, except when
  // an active image batch skeleton card already owns the visible wait state.
  const hasActiveImageBatch = Boolean(
    message.run?.sessionId === sessionId
    && message.run?.assistantMessageId === message.id
    && message.run.imageBatch?.frames.some(frame => frame.state === 'running' || frame.state === 'queued')
  )
  const awaitingVisibleOutput = showProcessing && turnRunning && !message.error && !hasReplyContent && !hasStandaloneActivity && !hasActiveImageBatch && (!hasProcess || !processOpen)
  const processId = `work-process-${useId().replace(/:/g, '')}`
  const article = useRef<HTMLElement>(null)
  const processBar = useRef<HTMLDivElement>(null)
  const collapseAnchor = useRef<number | null>(null)
  const toggleProcess = (): void => {
    const bar = processBar.current
    const scroll = bar?.closest('.work-conversation__scroll')
    if (processOpen && bar && scroll && bar.parentElement!.getBoundingClientRect().top < scroll.getBoundingClientRect().top) {
      collapseAnchor.current = bar.getBoundingClientRect().top
    }
    setRevealedProcess(false)
    if (!processOpen && !processWindow && message.deferredReasoning?.messageIds.length) void onLoadProcess?.()
    setProcessOpen(!processOpen)
  }
  useLayoutEffect(() => {
    if (processOpen || collapseAnchor.current === null) return
    const bar = processBar.current, scroll = bar?.closest('.work-conversation__scroll')
    // Restore the collapsed header without moving the reader to an unrelated turn.
    if (bar && scroll) scroll.scrollTop += bar.getBoundingClientRect().top - collapseAnchor.current
    collapseAnchor.current = null
  }, [processOpen])
  const consumedReveal = useRef<{ scope: string; toolId: string; revision: number } | null>(null)
  useLayoutEffect(() => {
    if (!revealTool) return
    const previous = consumedReveal.current
    // A phase change updates the memory setter; it is not a fresh reveal request.
    if (previous?.scope === processScope && previous.toolId === revealTool.toolId && previous.revision === revealTool.revision) return
    consumedReveal.current = { scope: processScope, toolId: revealTool.toolId, revision: revealTool.revision }
    if (!inlineProcess && !singleSection) setProcessOpen(true)
  }, [inlineProcess, singleSection, processScope, revealTool, setProcessOpen])
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])
  const renderProcessItem = (item: ProcessItem, latestSection = false, latestItemKey?: string, itemActive = processOpen): ReactNode => item.kind === 'tools' ? (
    <InlineActivity key={item.key} tools={item.tools} fileContext={fileContext} onOpenFile={onOpenFile} onOpenChange={onOpenChange}
      revealTool={revealTool} expanded contained={!showAllContent} groupRepeated={false}
      turnRunning={turnRunning} active={active && itemActive} readOnly={readOnly} />
  ) : item.kind === 'tool' ? (
    <ToolActivity key={item.key} tool={item.tool} fileContext={fileContext} onOpenFile={onOpenFile} onOpenChange={onOpenChange}
      revealRevision={revealTool?.toolId === item.tool.id ? revealTool.revision : undefined} turnRunning={turnRunning} active={active && itemActive} readOnly={readOnly} />
  ) : item.kind === 'collaboration' ? (
    <CollaborationSummary key={item.key} tools={item.tools} fileContext={fileContext} revealTool={revealTool}
      turnRunning={turnRunning} active={active && itemActive} readOnly={readOnly} />
  ) : item.kind === 'thinking' ? (
    <MotionPresence key={item.key} className="work-message__thinking" show={thinkingOpen}>
      <ThinkingRow text={item.text} autoOpen={latestSection && latestItemKey === item.key} memoryKey={`work-thinking:${getEngineSource()}:${sessionId}:${processKey ?? message.id}:${item.key}`} />
    </MotionPresence>
  ) : item.kind === 'followup' ? (
    item.message.childSenderId || item.message.collaborationOrigin ? <div className="work-message work-message--peer" key={item.message.id} data-message-id={item.message.id}>
      <PeerDeliveryMessage message={item.message} fileContext={fileContext} reveal={followupTarget?.messageId === item.message.id ? followupTarget : undefined} />
    </div> : <FollowupMessage key={item.message.id} message={item.message} sessionId={sessionId}
      fileContext={fileContext} active={active && itemActive} readOnly={readOnly} />
  ) : (
    <div key={item.key} className={showAllContent ? undefined : 'work-message__process-note'}>
      <SessionAssistantContent text={item.text} streaming={message.status === 'streaming'} fileContext={fileContext} renderImages={showAllContent} />
    </div>
  )
  const latestItemKeyForSection = (section?: { segments: ProcessItem[] }): string | undefined => section?.segments.findLast(item => {
    if (item.kind === 'thinking') return thinkingOpen && Boolean(item.text.trim())
    return item.kind === 'tool' || item.kind === 'tools' || item.kind === 'collaboration'
  })?.key
  const renderProcess = (segment: Extract<SessionPresentationSegment, { kind: 'process' }>, precomputed?: ReturnType<typeof sessionProcessSections>): ReactNode => {
    // The page is already an explicitly opened tool group; don't require a second disclosure.
    if (processWindow) return segment.segments.map(item => renderProcessItem(item))
    const sections = precomputed ?? sessionProcessSections(segment.segments, fileContext.sessionId, fileContext.receiptParentSessionId, extraChangesByToolId)
    // New prose ends the previous stage, even before the next tool arrives.
    // Hidden reasoning must not take over the visible stage's disclosure.
    const latest = sections.findLast(item => item.kind !== 'section' || item.toolCount > 0 || thinkingOpen && item.thinkingCount > 0)
    const latestSection = latest?.kind === 'section' ? latest : undefined
    const latestSectionKey = latestSection?.key
    const latestItemKey = latestItemKeyForSection(latestSection)
    return sections.map(item => item.kind === 'section' ? (
      <ProcessSection key={item.key} section={item} memoryKey={`${processScope}:${item.key}`} running={turnRunning}
        isLatest={item === latestSection} stage={stage} thinking={thinking}
        workspacePath={fileContext.workspaceRoot}
        showThinking={thinkingOpen} revealTool={revealTool} quietRunning={hasActiveImageBatch}>
        {item.segments.map(child => renderProcessItem(child, item.key === latestSectionKey, latestItemKey))}
      </ProcessSection>
    ) : renderProcessItem(item, false, latestItemKey))
  }
  const fileSummaryPopover = turnFileChanges.totalFiles > 0 ? (
    <Popover label="本轮已修改文件" align="start" width={440} fitHeight flush
      open={fileSummaryOpen} onOpenChange={setFileSummaryOpen}
      className="work-message__file-summary" panelClassName="work-message__file-summary-card"
      trigger={({ open }) => (
        <button type="button" className="work-message__file-summary-trigger" aria-haspopup="dialog" aria-expanded={open}>
          <span className="work-message__process-stat">已修改 {turnFileChanges.totalFiles} 个文件</span>
        </button>
      )}>
      <TurnFileDetails files={turnFileChanges.files} fileChanges={effectiveFileChanges} processTools={processTools}
        sessionId={sessionId} fileContext={fileContext} turnRunning={turnRunning} readOnly={readOnly}
        onViewArtifacts={onOpenArtifacts ? () => {
          setFileSummaryOpen(false)
          const scope = sessionProgressTurnScope(sessionId, { id: message.id, messages: [message] })
          const file = turnFileChanges.files.find(item => item.kind !== 'deleted')
          onOpenArtifacts({ sessionId, path: (file ?? turnFileChanges.files[0]).path,
            view: file ? 'current' : 'operation', turnScope: scope.kind === 'turn' ? scope : { kind: 'session' } })
        } : undefined} />
    </Popover>
  ) : null
  const showOuterProcessBar = !singleSection && (showProcessToggle || turnFileChanges.totalFiles > 0)
  const singleSectionLatestItemKey = latestItemKeyForSection(singleSection)
  return (
    <article
      ref={article}
      className={`work-message work-message--${message.role}${peer ? ' work-message--peer' : ''}`}
      tabIndex={message.role === 'assistant' ? -1 : undefined}
      aria-label={peer ? '子代理转交主代理' : message.role === 'user' ? '用户消息' : 'AI 回复'}
      data-message-id={message.id}
      data-process-expanded={hasProcess && effectiveProcessOpen ? 'true' : undefined}
      data-process-view={message.role === 'assistant' && !showAllContent ? 'focused' : undefined}
      onClickCapture={onFileLink}
      onContextMenuCapture={onFileContextMenu}
      onKeyDownCapture={onFileKeyDown}
    >
      {deferredPending ? <div className="work-history-body-status" role="status">
        {deferredState.status === 'failed' ? <>历史正文加载失败。<button type="button" className="btn btn--sm" onClick={() => setDeferredAttempt(value => value + 1)}>重试</button></> : '正在加载历史正文…'}
      </div> : null}
      {message.role === 'user' ? (
        peer ? <PeerDeliveryMessage reveal={reveal?.messageId === message.id ? reveal : undefined} message={message} fileContext={fileContext} /> :
        <SessionUserMessageBody message={message} root={fileContext.workspaceRoot ?? null} fileContext={fileContext}>
          {readOnly || !userActions && !pluginButton ? null : <div className="work-message__user-controls">{userActions}{pluginButton ? <div className="work-message__actions">{pluginButton}</div> : null}</div>}
        </SessionUserMessageBody>
      ) : (
        <>
          {showOuterProcessBar ? <div ref={processBar} className="work-message__process-bar" data-expanded={showProcessToggle && processOpen ? 'true' : undefined}>
            {fileSummaryPopover}
            {showProcessToggle ? <button
              type="button"
              className="work-message__process-toggle"
              aria-expanded={processOpen}
              aria-controls={processId}
              aria-label={processOpen ? '收起过程' : '展开过程'}
              onClick={toggleProcess}
            >
              {turnFileChanges.totalFiles > 0 && !plan && stepCount > 0 ? (
                <span className="work-message__process-stat">共 {stepCount} 步</span>
              ) : <>
                <span>过程</span>
                {plan ? <small aria-live="polite">{todoSummary(plan)}</small> : stepCount ? <small>{stepCount} 步</small> : null}
              </>}
              {!processOpen && imageOutcome ? <small>{imageOutcome}</small> : null}
              <Icon className="work-message__process-chevron" name="chevron-right" size={12} />
            </button> : null}
            {processWindow && onLoadProcess && processOpen && !showAllContent ? (
              <ProcessPager key={processScope} window={processWindow} active={active} load={onLoadProcess} />
            ) : null}
            {!processWindow && showProcessToggle && processOpen && showDirectProcessPanel && !showAllContent ? <div className="work-message__process-navigation" role="group" aria-label="过程导航">
              {(['first', 'latest'] as const).map(direction => <button key={direction} type="button" className="work-message__process-jump"
                aria-label={direction === 'first' ? '查看最早步骤' : '查看最新步骤'} title={direction === 'first' ? '查看最早步骤' : '查看最新步骤'}
                onClick={() => {
                  const viewport = article.current?.querySelector<HTMLElement>('.work-message__process-viewport')
                  if (viewport) { viewport.dispatchEvent(new Event(`work-process-${direction}`)); viewport.focus({ preventScroll: true }) }
                }}><Icon name={direction === 'first' ? 'chevron-double-up' : 'chevron-double-down'} size={15} /></button>)}
            </div> : null}
          </div> : null}
          <div id={processId} className="work-message__timeline" onPointerDownCapture={preserveCollaborationLayout}
            onFocusCapture={preserveCollaborationLayout} onKeyDownCapture={preserveCollaborationLayout}>
            {/* Search measures the range in this commit. A zero-height entrance
                would clamp outer scrolling before a long message is visible. */}
            {!showAllContent && hasProcess ? (
              singleSection ? (
                <div className="work-message__process work-message__process--standalone">
                  <ProcessSection
                    key={standaloneKey}
                    section={singleSection}
                    memoryKey={`${processScope}:${standaloneKey}`}
                    running={turnRunning}
                    isLatest={true}
                    stage={stage}
                    thinking={thinking}
                    workspacePath={fileContext.workspaceRoot}
                    showThinking={thinkingOpen}
                    revealTool={revealTool}
                    standalone
                    open={singleSectionOpen}
                    onOpenChange={handleSingleSectionOpenChange}
                    fileSummary={fileSummaryPopover}
                    outcome={imageOutcome}
                    quietRunning={hasActiveImageBatch}
                  >
                    {singleSection.segments.map(child => renderProcessItem(child, true, singleSectionLatestItemKey, singleSectionOpen))}
                  </ProcessSection>
                </div>
              ) : (
                <MotionPresence className="work-message__process" show={processOpen}
                  style={revealedProcess ? { gridTemplateRows: '1fr', transition: 'none' } : undefined}>
                  <div className="work-process-stack">
                    {showDirectProcessPanel ? (
                      <ProcessPanel running={turnRunning} memoryKey={panelKey}>
                        {renderProcess({ kind: 'process', key: processScope, segments: executionSegments }, processSections)}
                      </ProcessPanel>
                    ) : showFallbackProcessPanel ? (
                      <details className="work-plan__raw-records" open={Boolean(revealTool) || undefined}>
                        <summary className="work-plan__raw-summary">
                          <Icon name="chevron-right" size={12} className="work-plan__arrow" />
                          <span>其他执行记录</span>
                          {planToolStats.unassigned ? <small>{planToolStats.unassigned} 步</small> : null}
                        </summary>
                        <ProcessPanel running={turnRunning} memoryKey={panelKey}>
                          {renderProcess({ kind: 'process', key: processScope, segments: executionSegments }, processSections)}
                        </ProcessPanel>
                      </details>
                    ) : null}
                    {inProcessPlan ? <TodoProgress todos={inProcessPlan} running={turnRunning} scope={goalScope} /> : null}
                  </div>
                </MotionPresence>
              )
            ) : null}
            {!showAllContent && hasProcess && hasReplyContent ? <hr className="work-message__process-divider" /> : null}
            {active && onFileLink && deliveryCandidates.length > 0 ? <DeliveryOriginalFiles sessionId={sessionId} workspaceRoot={originalRoot} candidates={deliveryCandidates} /> : null}
            {presentation.filter(segment => showAllContent || segment.kind !== 'process').map(segment => segment.kind === 'tool' ? (
              <ToolActivity key={segment.key} tool={segment.tool} fileContext={fileContext} onOpenFile={onOpenFile} onOpenChange={onOpenChange}
                revealRevision={revealTool?.toolId === segment.tool.id ? revealTool.revision : undefined} turnRunning={turnRunning} active={active} readOnly={readOnly} />
            ) : segment.kind === 'collaboration' ? (
              <CollaborationSummary key={segment.key} tools={segment.tools} fileContext={fileContext} revealTool={revealTool} active={active} readOnly={readOnly} />
            ) : segment.kind === 'answer' ? (
              <div key={segment.key} className="work-message__answer"><SessionAssistantContent resizeScope={resizeScope(segment.key)} text={segment.text} streaming={message.status === 'streaming'} fileContext={fileContext} renderImages={true} deliveryResult={deliveryResult} /></div>
            ) : segment.kind === 'content' ? (
              <div key={segment.key} className="work-message__body"><SessionAssistantContent resizeScope={resizeScope(segment.key)} text={segment.text} streaming={message.status === 'streaming'} fileContext={fileContext} /></div>
            ) : (
              <MotionPresence key={segment.key} className="work-message__process" show={processOpen}>
                {renderProcess(segment)}
              </MotionPresence>
            ))}
          </div>
          {awaitingVisibleOutput ? (
            <div className="work-message__processing" role="status">
              <Spinner size={13} variant="bars" />
              <span className="work-message__processing-text">{stage ? stageText(stage) : thinking ? SESSION_THINKING_LABEL : '处理中…'}</span>
            </div>
          ) : null}
        </>
      )}
      {children}
      {active ? <ExtensionSlot location="message.inline" context={extensionContext} /> : null}
      {message.role === 'assistant' && (usage || canCopy || (!readOnly && replyActions) || assistantMenuButton) ? <div className="work-message__reply-actions">
        {usage}
        {canCopy || (!readOnly && replyActions) || assistantMenuButton ? <div className="work-message__reply-controls" data-menu-open={pluginMenu ? 'true' : undefined} role="group" aria-label="回复操作">
          {canCopy ? <button type="button" className="message__action" aria-label={copied ? '已复制回复' : '复制回复'} title={copied ? '已复制' : '复制回复'}
            onClick={() => { void writeClipboardText(answerText).then(() => setCopied(true), error => toast.error(error instanceof Error ? error.message : String(error))) }}>
            <Icon name={copied ? 'check' : 'copy'} size={14} />
          </button> : null}
          {readOnly ? null : replyActions}
          {assistantMenuButton}
        </div> : null}
      </div> : null}
      {message.role === 'assistant' ? footer : null}
      {active && pluginMenu && activeMenuItems.length ? <ContextMenu x={pluginMenu.x} y={pluginMenu.y} anchor={pluginMenu.anchor} items={activeMenuItems} onClose={() => setPluginMenu(null)} /> : null}
    </article>
  )
})

function PeerDeliveryMessage({ message, fileContext, reveal, compact }: Pick<MessageContentProps, 'message' | 'fileContext'> & { reveal?: MessageReveal; compact?: boolean }): JSX.Element {
  const id = useId()
  const [open, setOpen] = useRevealOpen(reveal)
  const collapsible = compact || message.content.length > 120 || /(?:[^\n]*\n){6}/.test(message.content.slice(0, 120))
  const preview = collapsible ? message.content.slice(0, 120).replace(/\s+/g, ' ').trim() + (compact && message.content.length <= 120 ? '' : '…') : ''
  const origin = message.collaborationOrigin
  const childSessionId = message.childSenderId
  const sessionId = fileContext.sessionId
  const run = useSyncExternalStore(subscribeSubagents, () => childSessionId && !fileContext.receiptParentSessionId
    ? getSubagentRuns(sessionId).find(item => item.childSessionId === childSessionId &&
      (!message.conversationId || item.parentConversationId === message.conversationId)) : undefined)
  const name = run?.agentName?.trim() || run?.description?.trim()
  const sender = name ? `子代理 · ${name}` : childSessionId || origin?.participantId.startsWith('child:') ? '子代理' : '其他 Agent'
  const recipient = childSessionId || origin?.recipientParticipantId?.startsWith('root:') ? '主代理' : 'Agent'
  const meta = <div className="work-message__peer-meta"><Icon name="users" size={13} />
      {run ? <button type="button" className="work-message__peer-sender" title={`查看${sender}的对话`} onClick={() => requestSessionSubagent({
        source: getEngineSource(), sessionId, childSessionId, toolCallId: run.parentToolCallId
      })}><span>{name || sender}</span><Icon name="chevron-right" size={12} /></button> : <span>{sender}</span>}
    </div>
  const toggle = collapsible && <button type="button" className={compact || open ? 'work-message__peer-preview' : 'work-message__peer-preview message__bubble'}
      aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={(open ? '收起' : '展开') + '协作消息：' + preview} onClick={() => setOpen(!open)}>
      {!open && <span>{preview || '协作消息'}</span>}
      <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
    </button>
  return <section className={compact ? 'work-plan__peer' : 'work-message__peer work-message__user'} aria-label={`${sender} → ${recipient}`}>
    {compact ? <div className="work-plan__peer-head">{meta}{toggle}</div> : <>{meta}{toggle}</>}
    {(!collapsible || open) && <div id={id} className={compact ? 'work-plan__peer-body' : 'message__bubble work-message__peer-body'}><Markdown text={message.content} fileContext={fileContext} renderImages={false} /></div>}
  </section>
}

function FollowupMessage({ message, sessionId, fileContext, active, readOnly }: Pick<MessageContentProps, 'message' | 'sessionId' | 'fileContext' | 'active' | 'readOnly'>): JSX.Element {
  const context = { sessionId, workspacePath: fileContext.workspaceRoot, engineReady: active && isEngineReady(), messageId: message.id, messageRole: message.role }
  const actions = useExtensionMenuItems('message.actions', context)
  const [menu, setMenu] = useState<{ x: number; y: number; anchor: HTMLElement } | null>(null)
  useEffect(() => { setMenu(null) }, [active, sessionId, message.id])
  return <div className="work-message--user work-message__followup" role="group" aria-label="用户消息" data-message-id={message.id}>
    <SessionUserMessageBody message={message} root={fileContext.workspaceRoot ?? null} fileContext={fileContext}>
      {active && !readOnly && actions.length ? <div className="work-message__actions"><button type="button" className="message__action" aria-label="消息插件操作" title="插件操作" aria-haspopup="menu" aria-expanded={Boolean(menu)}
        onClick={event => { const anchor = event.currentTarget, rect = anchor.getBoundingClientRect(); setMenu({ x: rect.right, y: rect.bottom, anchor }) }}><Icon name="dots-horizontal" size={14} /></button></div> : null}
    </SessionUserMessageBody>
    {active ? <ExtensionSlot location="message.inline" context={context} /> : null}
    {active && menu ? <ContextMenu {...menu} items={actions.map(item => ({ ...item, icon: item.icon ? <Icon name={extensionIcon(item.icon)} size={14} /> : undefined }))} onClose={() => setMenu(null)} /> : null}
  </div>
}

export function SessionUserMessageBody({
  message,
  root,
  fileContext,
  children,
  collapsible = true
}: {
  message: ChatMessage
  root: string | null
  fileContext?: ChatFileContext
  children?: ReactNode
  collapsible?: boolean
}): JSX.Element {
  const references = useSessionReferenceNavigation()
  const scope = JSON.stringify([fileContext?.sessionId, message.id])
  const [opened, setOpened] = useState<{ scope: string; preview: AttachmentPreview } | null>(null)
  const show = (file: ChatAttachment, src: string | null): void =>
    setOpened({ scope, preview: { file, src } })
  const preview = opened?.scope === scope ? opened.preview : undefined
  const images = useMemo(
    () => message.attachments?.filter(isImageAttachment) ?? [],
    [message.attachments]
  )
  const attachments = useMemo(() => {
    const { refs } = parseMentionContent(message.content)
    return (
      message.attachments?.filter(
        (file) =>
          !refs.some(
            (ref) =>
              ref.t === 'file' &&
              sessionChangePathKey(ref.p, root) === sessionChangePathKey(file.path, root)
          )
      ) ?? []
    )
  }, [message.content, message.attachments, root])
  const imageAttachment = (mention: Mention): ChatAttachment | undefined => {
    if (!mention.path) return undefined
    const identity = attachmentIdentity({ attachmentId: mention.attachmentId, path: mention.path })
    return message.attachments?.find(file => isImageAttachment(file) && referencesAttachment(mention, {
      id: identity, label: '', file
    }))
  }
  const documentAttachment = (mention: Mention): ChatAttachment | undefined =>
    message.attachments?.find(file => file.name && file.type && !isImageAttachment(file) && referencesAttachment(mention, {
      id: attachmentIdentity(file), label: '', file
    }))
  const unavailable = message.attachmentUnavailable === true
  return (
    <div className="work-message__user">
      {attachments.length ? (
        <div className="work-message__attachments" aria-label="附件">
          {attachments.map((file) => (
            <AttachmentChip
              key={file.path}
              root={root}
              file={file}
              sessionId={fileContext?.sessionId}
              referenceLabel={isImageAttachment(file) ? undefined : file.referenceLabel}
              onPreview={(target, src) =>
                references && !isImageAttachment(target)
                  ? references.openMention(
                      {
                        source: 'file',
                        origin: 'attachment',
                        path: target.path,
                        displayText: target.name
                      },
                      fileContext,
                      target
                    )
                  : show(target, src)
              }
            />
          ))}
        </div>
      ) : unavailable ? (
        <span className="work-message__attachments-unavailable" role="status">
          附件不可用
        </span>
      ) : null}
      {message.content.trim() ? (
        <div className="message__bubble">
          <UserMessageContent
            content={message.content}
            imageAttachment={imageAttachment}
            documentAttachment={documentAttachment}
            attachmentRoot={root}
            attachmentSessionId={fileContext?.sessionId}
            collapsible={collapsible}
            onOpenMention={
              references || images.length
                ? (mention) => {
                    const file = imageAttachment(mention)
                    if (
                      mention.source === 'file' &&
                      mention.content === undefined &&
                      file &&
                      isImageAttachment(file)
                    ) {
                      show(file, null)
                      return
                    }
                    references?.openMention(mention, fileContext, file)
                  }
                : undefined
            }
          />
        </div>
      ) : null}
      {children}
      {preview && (
        <SentAttachmentPreview
          root={root}
          sessionId={fileContext?.sessionId}
          messageId={message.id}
          runId={message.runId}
          preview={preview}
          images={images}
          onNavigate={(next) => show(next, null)}
          onClose={() => setOpened(null)}
        />
      )}
    </div>
  )
}

export function SessionAssistantContent({ text, streaming, fileContext, renderImages = true, deliveryResult, resizeScope }: {
  resizeScope?: string
  text: string
  streaming: boolean
  fileContext: ChatFileContext
  renderImages?: boolean
  deliveryResult?: FinalResult
}): JSX.Element {
  const engineBaseUrl = getExpectedEngine().baseUrl
  const displayText = useMemo(() => sessionDeliveryProse(text, deliveryResult, fileContext, engineBaseUrl), [text, deliveryResult, fileContext, engineBaseUrl])
  return <div className="work-assistant-content-wrap">
    <div className="work-assistant-content">
      <Markdown resizeScope={resizeScope} text={displayText} streaming={streaming} fileContext={fileContext} renderImages={renderImages} />
    </div>
  </div>
}
