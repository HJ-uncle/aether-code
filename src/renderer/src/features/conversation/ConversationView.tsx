import { type MouseEvent, type KeyboardEvent, type MutableRefObject, type JSX, type ReactNode, useRef, useState, useCallback, useMemo, useEffect, useLayoutEffect, memo } from 'react'
import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import type { EngineFileChange, EngineTodo } from '@shared/ipc'
import { pendingKindLabel, type PendingInteraction } from '@renderer/core/engine/pending'
import { resolvePendingCardActionState } from '@renderer/core/engine/pending-response-guard'
import { useApp } from '@renderer/core/app-context'
import { useEffectiveTaskMode } from './shared/task-mode-store'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import { getEngineSource, getExpectedEngine, isEngineReady, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { changeSecurityMode } from '@renderer/core/engine/security-store'
import { Icon } from '@renderer/ui/icons'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { Spinner } from '@renderer/ui/ui-primitives'
import { openFileFromChat } from './shared/open-file'
import { SelectionQuoteBar } from './shared/SelectionQuoteBar'
import { useExtensionMenuItems } from '../extensions'
import { createQuickNote } from '../notes/useNotebook'
import { isRemoteEngine } from '@renderer/core/engine/source'
import { conversationFileLink } from './file-link-target'
import { useFileLinkMenu } from './useFileLinkMenu'
import type { ChatFileContext } from './shared/chat-link'
import { ConversationComposer as ComposerV2, useSessionRootFollowup } from '../composer/Composer'
import { NextTurnQueuePanel } from './NextTurnQueue'
import { DraftStashPanel } from './DraftStashPanel'
import { activeQueueEntries } from './next-turn-queue'
import { SelectionCheckbox } from '../../ui/SelectionCheckbox'
import { getTopOverlayId } from '@renderer/ui/overlay'
import { markSessionTaskCompletionRead } from '../sessions/state'
import { PublishedRecoveryNotice } from './shared/PublishedRecoveryNotice'
import { SessionConnectionNotice } from './shared/SessionConnectionNotice'
import { MessageNav } from './MessageNav'
import { sessionConversationGroups, sessionConversationComplete, sessionConversationEntries, sessionMissingDisplayTurns, type SessionConversationEntry, type SessionConversationGroup } from './conversation-turns'
import { sessionGroupedDisplayTurns, sessionConversationCatalog, selectedConversationIds, conversationLayout, type ConversationLayoutEntry } from './message-nav'
import { useSessionConversationDate, formatSessionConversationTime, sessionConversationStartedAt } from './conversation-time'
import { FinalDeliverables } from '../artifacts/FinalDeliverables'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { streamMediaDeliverableKind } from '../artifacts/final-result-preview-format'
import { OpenTurnDeliverables } from './shared/DeliveryReceipt'
import { getMessageFinalResult, getPublishedImageFrames } from '@renderer/core/engine/final-result'
import { ImageBatchProgress } from '../artifacts/ImageBatchProgress'
import { AudioGenerationProgress, VideoBatchProgress } from '../artifacts/MediaBatchProgress'
import { extractMediaToolProgress, selectPendingMediaItems } from '../artifacts/media-tool-progress'
import { TurnUsage, type TurnUsageInfo } from './shared/ConversationUsage'
import { summarizeTurnUsage } from './shared/turn-usage'
import { TodoProgress } from './TodoProgress'
import { LegacyTodoProgress } from './LegacyTodoProgress'
import { useExtensionFileChangeEvents } from './useExtensionFileChangeEvents'
import { MotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { PermissionCard } from '../interactions/PermissionCard'
import { QuestionCard } from '../interactions/QuestionCard'
import { McpElicitationCard, McpEventStatusStrip } from './shared/McpElicitationCard'
import { sessionMessageRunning } from './tool-presentation'
import { buildTurnInlineFileContexts } from './inline-file-references'
import { MessageContent, type MessageReveal } from './MessageContent'
import { useExtensionMessageEvents } from './useExtensionMessageEvents'
import { serializeMessages, buildMessageExportDocument } from './shared/message-export'
import { sessionConversationAwayFromBottom } from './conversation-scroll'
import { useSessionConversationScrollIntent } from './useSessionConversationScrollIntent'
import { ErrorNotice } from './ErrorNotice'
import { presentClientIssue } from '@renderer/core/errors/client-issue'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { recoverSessionTurn } from './turn-recovery'
import { useConversationHistoryPrefetch } from './useConversationHistoryPrefetch'
import { sessionTaskRestart, continuationTarget, type SessionTaskRestartPresentation } from '../sessions/task-restart'
import { SessionRegenerateReplyButton, UserMessageActions } from '../sessions/UserMessageActions'
import {
  buildConversationForkAnchor,
  findForkOriginAnchorIndex,
  findMessageIndexForReveal,
  getForkChildren,
  matchForkChildrenForMessage,
  resolveForkParent,
  revealTargetForBranch,
  revealTargetForParent,
  type ConversationForkAnchor,
  type MessageRevealTarget
} from '../sessions/conversation-fork'
import { getSessionState, type SessionTask } from '../sessions/state'
import { findSessionArtifact } from '../artifacts/artifact-utils'
import { type SessionController, type ActivitySelection, type ArtifactNavigation, type ConversationRevealRequest, EmptyState } from '../sessions/session-presentation'
import { SessionRunStatus } from './SessionFeedback'
import { SessionRunFeedbackProvider } from './SessionRunFeedback'
import { RootFollowupReceipt, useRootFollowupReceipts } from './RootFollowupReceipts'
import type { RootFollowupDisplay } from '@renderer/core/engine/root-followup-display'
import { NextStepRecommendations } from './NextStepRecommendations'
import { NextStepSuggestionsPopover } from './NextStepSuggestionsPopover'
import { canRequestNextStepSuggestions, extractNextStepContextForMessage, type NextStepRecommendation } from './next-step-recommendations'
import {
  nextStepScopeKey,
  requestManualNextStepRecommendations,
  requestNextStepRecommendations,
  retryNextStepRecommendations,
  useManualNextStepRecommendations,
  useNextStepRecommendations,
  type NextStepRecommendationSnapshot,
  type RequestParams
} from './next-step-store'
import { CONVERSATION_WINDOW_PINNED_TAIL, ConversationTurnWindow, type ConversationTurnWindowHandle, type ConversationWindowRow } from './ConversationTurnWindow'
import { ConversationFindBar } from './ConversationFindBar'
import { useConversationFind } from './useConversationFind'

interface ConversationPosition {
  top: number
  follow: boolean
  turnId?: string
  offset?: number
}
const conversationPositions = new Map<string, ConversationPosition>()
const conversationTurnHeights = new Map<string, ReadonlyMap<string, number>>()

// A pager switch can remount a card while its security-mode write is still pending.
const pendingReplies = new Set<string>()
function pendingKey(source: number, sessionId: string, item: PendingInteraction): string {
  return JSON.stringify([source, sessionId, item.runId, item.requestId ?? item.toolCallId])
}
const pendingDrafts = new Map<string, { values: string[][]; freeText: string[] }>()

subscribeEngineSource(() => {
  conversationPositions.clear()
  conversationTurnHeights.clear()
  pendingDrafts.clear()
})

export function forgetConversationViewCache(sessionId: string): void {
  const positionSuffix = `:${sessionId}`
  for (const key of [...conversationPositions.keys()]) {
    if (key.endsWith(positionSuffix)) conversationPositions.delete(key)
  }
  for (const key of [...conversationTurnHeights.keys()]) {
    if (key.endsWith(positionSuffix)) conversationTurnHeights.delete(key)
  }
  for (const key of [...pendingDrafts.keys()]) {
    try {
      const parsed = JSON.parse(key)
      if (Array.isArray(parsed) && parsed[1] === sessionId) pendingDrafts.delete(key)
    } catch {
      /* ignore malformed keys */
    }
  }
}

const MAX_SESSION_VIEW_CACHE = 256

function rememberConversationPosition(id: string, value: ConversationPosition): void {
  conversationPositions.delete(id)
  conversationPositions.set(id, value)
  while (conversationPositions.size > MAX_SESSION_VIEW_CACHE) {
    const oldest = conversationPositions.keys().next().value
    if (typeof oldest !== 'string') break
    conversationPositions.delete(oldest)
  }
}

function rememberConversationTurnHeights(id: string, heights: ReadonlyMap<string, number>): void {
  conversationTurnHeights.delete(id)
  if (!heights.size) return
  conversationTurnHeights.set(id, heights)
  while (conversationTurnHeights.size > MAX_SESSION_VIEW_CACHE) {
    const oldest = conversationTurnHeights.keys().next().value
    if (typeof oldest !== 'string') break
    conversationTurnHeights.delete(oldest)
  }
}

function rememberPendingDraft(id: string, value: { values: string[][]; freeText: string[] }): void {
  pendingDrafts.delete(id)
  pendingDrafts.set(id, value)
  while (pendingDrafts.size > MAX_SESSION_VIEW_CACHE) {
    const oldest = pendingDrafts.keys().next().value
    if (typeof oldest !== 'string') break
    pendingDrafts.delete(oldest)
  }
}

/** File links belong to this task; do not let the shared Markdown viewer route them through the connection workspace. */
function openSessionFileLink(
  event: MouseEvent<HTMLElement>,
  controller: SessionController,
  engineUrl: string,
  openArtifact: (id: string) => void
): void {
  if (!controller.activeTask) return
  const link = conversationFileLink(event.target, controller.activeTask.id, engineUrl)
  if (!link) return
  const { target } = link
  if (target.kind === 'external') return
  event.preventDefault()
  event.stopPropagation()
  if (target.kind === 'invalid') {
    toast.error(target.message)
    return
  }
  const path = target.path
  const artifact = findSessionArtifact(controller.artifacts, path, controller.activeTask.workspacePath)
  // Capture intercepts Markdown's own click handler, including HTML previews.
  if (artifact?.status !== 'deleted' && !isRemoteEngine() && /\.html?$/i.test(path)) {
    void openFileFromChat(artifact?.path ?? path, {
      sessionId: controller.activeTask.id,
      workspaceRoot: controller.activeTask.workspacePath ?? undefined
    }, 'preview').catch(error => toast.error(`打开文件失败：${error instanceof Error ? error.message : String(error)}`))
    return
  }
  // Clicking a file link in conversation prose is meant for reading the rendered
  // workspace preview rather than the change-ledger diff view; only deleted
  // artifacts fall back to the artifact ledger where their record still exists.
  openArtifact(artifact?.status === 'deleted' ? artifact.id : `path:${artifact?.path ?? path}`)
}

function sessionConversationSummary(messages: ChatMessage[]): string {
  const user = messages.find((message) => message.role === 'user')
  const value = user?.content.replace(/\s+/g, ' ').trim()
  if (!value) return '未命名对话'
  return value.length > 72 ? `${value.slice(0, 72)}…` : value
}

const TURN_CARD_INTERACTIVE_SELECTOR = [
  '.work-conversation-turn__header',
  'a[href]',
  'button',
  'input',
  'textarea',
  'select',
  'label',
  'summary',
  'audio',
  'video',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[contenteditable="true"]',
  '.work-message__process-toggle',
  '.logline',
  '.attach-chip',
  '.work-final-deliverable',
  '.work-final-deliverables__media',
  '.work-generated-image',
  '.md-image',
  '.subagent-card__header'
].join(', ')

function shouldToggleTurnOnCardClick(event: MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented || event.button !== 0) return false
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.toString().length > 0) return false
  const target = event.target instanceof Element ? event.target : null
  if (!target) return false
  return !target.closest(TURN_CARD_INTERACTIVE_SELECTOR)
}

const conversationUsage = new WeakMap<SessionConversationGroup, TurnUsageInfo | undefined>()

function sameToolListRefs(a: readonly (readonly ToolActivity[])[], b: readonly (readonly ToolActivity[])[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function usageForTurn(group: SessionConversationGroup, assistant: ChatMessage | undefined): TurnUsageInfo | undefined {
  if (conversationUsage.has(group)) return conversationUsage.get(group)
  const usage = summarizeTurnUsage(group.messages, assistant)
  conversationUsage.set(group, usage)
  return usage
}

export function Conversation({
  controller,
  active,
  openArtifact,
  activitySelection,
  onActivityRevealed,
  messageReveal,
  onMessageRevealed,
  onOpenTask,
  onNewWorkspace,
  openChange,
  onOpenArtifacts,
  onOpenFinalItem,
  selectionToggleRef,
  findOpenRef,
  onSelectionModeChange,
  switching = false
}: {
  controller: SessionController
  active: boolean
  openArtifact: (id: string) => void
  activitySelection: ActivitySelection | null
  onActivityRevealed: (request: ActivitySelection) => void
  messageReveal: ConversationRevealRequest | null
  onMessageRevealed: (request: ConversationRevealRequest) => void
  onOpenTask: (id: string, reveal?: MessageRevealTarget) => void
  onNewWorkspace: () => void
  openChange: (change: EngineFileChange) => void
  onOpenArtifacts: (request: ArtifactNavigation) => void
  onOpenFinalItem: (result: FinalResult, item: FinalResultItem) => void
  selectionToggleRef: MutableRefObject<(() => void) | null>
  findOpenRef?: MutableRefObject<(() => void) | null>
  onSelectionModeChange: (active: boolean) => void
  /** Keep the last ready transcript visible while the requested session loads. */
  switching?: boolean
}): JSX.Element {
  const { engine, settings } = useApp()
  const task = controller.activeTask!
  const taskModeEnabled = useEffectiveTaskMode(settings, task.agentId)
  const sessionRootFollowup = useSessionRootFollowup(controller)
  const directMediaActive = Boolean(sessionRootFollowup.active && sessionRootFollowup.run?.requestConfig?.directMedia)
  const rootFollowup = directMediaActive
    ? { ...sessionRootFollowup, active: false, immediate: false, delivery: 'next' as const }
    : sessionRootFollowup
  useExtensionMessageEvents(task.id, task.workspacePath, controller.messages, controller.ready && controller.historyReady, active)
  const taskRunning = controller.streaming || controller.launching || ['running', 'waiting'].includes(task.status)
  const processingFeedback = controller.ready && !controller.historyError && !controller.stopping && !controller.pending.length &&
    taskRunning && !(controller.historyRecovery &&
      (controller.historyRecovery.phase === 'blocked' || controller.historyRecovery.failures > 0 &&
        ['connecting', 'retrying'].includes(controller.historyRecovery.phase)))
  const positionKey = `${getEngineSource()}:${task.id}`
  const previousGroups = useRef<ReturnType<typeof sessionConversationGroups>>([])
  const conversationGroups = useMemo(() => {
    const groups = sessionConversationGroups(controller.messages, previousGroups.current)
    previousGroups.current = groups
    return groups
  }, [controller.messages])
  const scrollRef = useRef<HTMLDivElement>(null)
  const insertQuoteRef = useRef<((quotedMarkdown: string) => void) | null>(null)
  const turnWindowRef = useRef<ConversationTurnWindowHandle>(null)
  const readingAnchor = useRef<{ messageId?: string; turnId?: string; turnOffset?: number; offset: number; scrollTop: number; navigation?: boolean; top?: boolean } | null>(null)
  const previousFirstMessageId = useRef<string | undefined>(controller.messages[0]?.id)
  const rememberReadingAnchor = useCallback((): void => {
    const element = scrollRef.current
    if (!element) return
    const previous = readingAnchor.current
    // A deliberate target may be clamped in a short recovery snapshot. Its
    // intended alignment still matters when earlier history arrives later.
    if (previous?.navigation && Math.abs(previous.scrollTop - element.scrollTop) <= 1) return
    const messages = element.querySelectorAll<HTMLElement>('.work-conversation__content .work-conversation-turn .work-message[data-message-id]')
    const viewportTop = element.getBoundingClientRect().top
    let low = 0, high = messages.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (messages[middle].getBoundingClientRect().bottom <= viewportTop) low = middle + 1
      else high = middle
    }
    const message = messages[Math.min(low, messages.length - 1)]
    if (message) {
      const turn = message.closest<HTMLElement>('.work-conversation-turn[data-turn-id]')
      readingAnchor.current = {
        messageId: message.dataset.messageId!,
        turnId: turn?.dataset.turnId,
        turnOffset: turn ? turn.getBoundingClientRect().top - viewportTop : undefined,
        offset: message.getBoundingClientRect().top - viewportTop,
        scrollTop: element.scrollTop
      }
      return
    }
    const turns = element.querySelectorAll<HTMLElement>('.work-conversation__content .work-conversation-turn[data-turn-id]')
    let tLow = 0, tHigh = turns.length
    while (tLow < tHigh) {
      const middle = Math.floor((tLow + tHigh) / 2)
      if (turns[middle].getBoundingClientRect().bottom <= viewportTop) tLow = middle + 1
      else tHigh = middle
    }
    const turn = turns[Math.min(tLow, turns.length - 1)]
    readingAnchor.current = turn ? {
      turnId: turn.dataset.turnId,
      offset: turn.getBoundingClientRect().top - viewportTop,
      scrollTop: element.scrollTop
    } : null
  }, [])
  const rememberNavigationAnchor = useCallback((messageId: string, top: boolean): void => {
    const element = scrollRef.current
    if (!element) return
    const message = element.querySelector<HTMLElement>(`.work-message[data-message-id="${CSS.escape(messageId)}"]`)
    const turn = message?.closest<HTMLElement>('.work-conversation-turn')
    // A search hit can be thousands of pixels into a reply. Save the actual
    // turn offset, not the alignment used when clicking the navigation rail.
    const offset = turn ? turn.getBoundingClientRect().top - element.getBoundingClientRect().top : 8
    readingAnchor.current = { messageId, turnId: turn?.dataset.turnId, offset, scrollTop: element.scrollTop, navigation: true, top }
  }, [])
  const followRef = useRef(conversationPositions.get(positionKey)?.follow ?? true)
  const lastLiveMediaSignature = useRef('')
  const [following, setFollowing] = useState(followRef.current)
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const latestRequest = useRef(false)
  const [latestPending, setLatestPending] = useState(false)
  const [bottomRequest, setBottomRequest] = useState(0)
  const measureScrollPosition = useCallback((): boolean | null => {
    const element = scrollRef.current
    const away = element ? sessionConversationAwayFromBottom(element) : null
    if (away !== null) setAwayFromBottom(away)
    return away
  }, [])
  const readingAnchorFrame = useRef<number | null>(null)
  const scheduleReadingAnchor = useCallback((): void => {
    if (followRef.current || readingAnchorFrame.current !== null) return
    readingAnchorFrame.current = window.requestAnimationFrame(() => {
      readingAnchorFrame.current = null
      if (!followRef.current) rememberReadingAnchor()
    })
  }, [rememberReadingAnchor])
  useEffect(() => () => {
    if (readingAnchorFrame.current !== null) {
      window.cancelAnimationFrame(readingAnchorFrame.current)
      readingAnchorFrame.current = null
    }
  }, [])
  const pauseFollowing = useCallback((): void => {
    const wasFollowing = followRef.current
    latestRequest.current = false
    setLatestPending(false)
    followRef.current = false
    setFollowing(false)
    if (wasFollowing) rememberReadingAnchor()
  }, [rememberReadingAnchor])
  const resumeFollowing = useCallback((): void => {
    followRef.current = true
    setFollowing(true)
  }, [])
  const scrollIntent = useSessionConversationScrollIntent(scrollRef, pauseFollowing, resumeFollowing, measureScrollPosition)
  const atScrollbarStart = scrollIntent.scrollbar === 'top'
  const pauseReading = useCallback((): void => {
    scrollIntent.reset()
    pauseFollowing()
  }, [scrollIntent.reset, pauseFollowing])
  // Single write point for scrollRef.current.scrollTop so position restore,
  // live-tail follow, prefix compensation and virtual layout compensation
  // never fight each other with inconsistent clamping or duplicated logic.
  const applyScrollTop = useCallback((nextTop: number): number | null => {
    const element = scrollRef.current
    if (!element) return null
    const clamped = Math.max(0, nextTop)
    element.scrollTop = clamped
    return element.scrollTop
  }, [])
  const followBottom = useCallback((): boolean => {
    const element = scrollRef.current
    if (!element || !active || !followRef.current || !element.clientHeight) return false
    applyScrollTop(element.scrollHeight)
    if (!latestRequest.current) {
      const liveMedia = element.querySelector<HTMLElement>('.work-conversation-turn:last-of-type [data-live-media]')
      const signature = liveMedia ? `${positionKey}:${liveMedia.dataset.liveMedia}` : `${positionKey}:`
      const isNewMedia = signature !== lastLiveMediaSignature.current
      lastLiveMediaSignature.current = signature
      if (liveMedia && isNewMedia) {
        const viewport = element.getBoundingClientRect()
        const mediaTop = liveMedia.getBoundingClientRect().top
        if (mediaTop < viewport.top) applyScrollTop(element.scrollTop + mediaTop - viewport.top - 8)
      }
    }
    const away = measureScrollPosition()
    if (latestRequest.current && away === false) {
      latestRequest.current = false
      setLatestPending(false)
    }
    return true
  }, [active, applyScrollTop, measureScrollPosition, positionKey])
  const controllerRef = useRef(controller)
  controllerRef.current = controller
  const conversationGroupsRef = useRef(conversationGroups)
  conversationGroupsRef.current = conversationGroups
  const baseFileContext = useMemo<ChatFileContext>(() => ({ sessionId: task.id, workspaceRoot: task.workspacePath }), [task.id, task.workspacePath])
  const previousTurnFileContexts = useRef<Map<string, ChatFileContext> | undefined>(undefined)
  const turnFileContexts = useMemo(() => {
    // Background canvas restoration may page in the whole transcript. The hidden
    // conversation cannot open a file link; refresh this index when it returns.
    if (!active && previousTurnFileContexts.current) return previousTurnFileContexts.current
    const next = buildTurnInlineFileContexts(conversationGroups, baseFileContext, previousTurnFileContexts.current)
    previousTurnFileContexts.current = next
    return next
  }, [active, conversationGroups, baseFileContext])
  const actionsRef = useRef({ openArtifact, openChange, onOpenTask, onOpenArtifacts, onOpenFinalItem })
  actionsRef.current = { openArtifact, openChange, onOpenTask, onOpenArtifacts, onOpenFinalItem }
  const onFileLink = useCallback((event: MouseEvent<HTMLElement>): void =>
    openSessionFileLink(event, controllerRef.current, engine.snapshot.baseUrl, actionsRef.current.openArtifact), [engine.snapshot.baseUrl])
  const openMessageChange = useCallback((change: EngineFileChange): void => actionsRef.current.openChange(change), [])
  const openMessageArtifacts = useCallback((request: ArtifactNavigation): void => actionsRef.current.onOpenArtifacts(request), [])
  const openBranch = useCallback((id: string, reveal?: MessageRevealTarget): void => actionsRef.current.onOpenTask(id, reveal), [])
  const openFinalItem = useCallback((result: FinalResult, item: FinalResultItem): void => actionsRef.current.onOpenFinalItem(result, item), [])
  const fileLinkMenu = useFileLinkMenu(baseFileContext, active && !task.archived, path => {
    const current = controllerRef.current
    const artifact = findSessionArtifact(current.artifacts, path, current.activeTask?.workspacePath)
    openArtifact(artifact?.id ?? `path:${path}`)
  })
  const respond = useCallback<SessionController['respond']>((...args) => controllerRef.current.respond(...args), [])
  const waitForSourceChange = useCallback<SessionController['waitForSourceChange']>((...args) => controllerRef.current.waitForSourceChange(...args), [])
  const assertPendingResponse = useCallback<SessionController['assertPendingResponse']>((...args) => controllerRef.current.assertPendingResponse(...args), [])
  const restartFailedTask = useCallback<SessionController['restartFailedTask']>((...args) => controllerRef.current.restartFailedTask(...args), [])
  const editSettledTurn = useCallback<SessionController['editSettledTurn']>((...args) => controllerRef.current.editSettledTurn(...args), [])
  const animateTurnCollapse = useCallback((messageId: string): Promise<void> => {
    const container = scrollRef.current
    if (!container) return Promise.resolve()
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return Promise.resolve()
    }
    const msgNode = container.querySelector<HTMLElement>(`.work-conversation-turn .work-message[data-message-id="${CSS.escape(messageId)}"]`)
    const turnNode = msgNode?.closest<HTMLElement>('.work-conversation-turn')
    if (!turnNode) return Promise.resolve()
    const height = turnNode.offsetHeight
    if (height <= 0) return Promise.resolve()
    turnNode.style.height = `${height}px`
    turnNode.style.boxSizing = 'border-box'
    turnNode.style.overflow = 'hidden'
    // Force layout so the browser registers the starting height before collapsing to 0.
    void turnNode.offsetHeight
    turnNode.classList.add('is-collapsing')
    return new Promise<void>(resolve => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        turnNode.removeEventListener('transitionend', onEnd)
        resolve()
      }
      const onEnd = (event: TransitionEvent) => {
        if (event.target === turnNode && event.propertyName === 'height') finish()
      }
      turnNode.addEventListener('transitionend', onEnd)
      window.setTimeout(finish, 280)
    })
  }, [])
  const userMessageAction = useCallback<SessionController['userMessageAction']>((taskId, messageId, action, options) => {
    if (action === 'delete' && !options?.onBeforeLocalRemove) {
      return controllerRef.current.userMessageAction(taskId, messageId, action, {
        ...options,
        onBeforeLocalRemove: () => animateTurnCollapse(messageId)
      })
    }
    return controllerRef.current.userMessageAction(taskId, messageId, action, options)
  }, [animateTurnCollapse])
  const canRespond = !task.archived && controller.ready && controller.historyReady && !controller.streaming
  const [dismissedPendingIds, setDismissedPendingIds] = useState<Set<string>>(() => new Set())
  const pendingEntries = useMemo(() => {
    const source = getEngineSource()
    // Live aliases and historical messages can share a toolCallId with a different request.
    // Only the current durable run can supply actionable cards.
    if (task.archived) return []
    const entries = new Map<string, PendingInteraction>()
    for (const item of controller.pending) {
      const id = pendingKey(source, task.id, item)
      if (!dismissedPendingIds.has(id)) entries.set(id, item)
    }
    return Array.from(entries, ([id, item]) => ({ id, item }))
  }, [controller.pending, task.id, task.archived, dismissedPendingIds])
  const canCancelPending = task.status === 'stopped'
  const [selectedPendingId, setSelectedPendingId] = useState<string | null>(null)
  const [pendingCollapsed, setPendingCollapsed] = useState(false)
  const seenPendingIds = useRef<Set<string>>(new Set())
  useLayoutEffect(() => {
    const currentIds = new Set(pendingEntries.map(entry => entry.id))
    if (!currentIds.size) {
      seenPendingIds.current = currentIds
      setPendingCollapsed(false)
      setSelectedPendingId(null)
      return
    }
    let hasNew = false
    for (const id of currentIds) {
      if (!seenPendingIds.current.has(id)) {
        hasNew = true
        break
      }
    }
    seenPendingIds.current = currentIds
    if (hasNew) setPendingCollapsed(false)
    if (selectedPendingId && !currentIds.has(selectedPendingId)) {
      setSelectedPendingId(null)
    }
  }, [pendingEntries, selectedPendingId])
  const activePendingIndex = useMemo(() => {
    if (!pendingEntries.length) return -1
    const index = selectedPendingId ? pendingEntries.findIndex(entry => entry.id === selectedPendingId) : -1
    return index >= 0 ? index : 0
  }, [pendingEntries, selectedPendingId])
  const activePendingEntry = activePendingIndex >= 0 ? pendingEntries[activePendingIndex] : null
  const nextStepScope = nextStepScopeKey(controller.draftSource, task.id)
  const hasActiveQueuedTurns = activeQueueEntries(controller.nextTurnQueue.state).length > 0
  const recoverableMessageId = useMemo(() => {
    if (controller.streaming || controller.launching || controller.messageActionBusy || controller.pending.length || ['running', 'waiting'].includes(task.status)) return null
    const last = controller.messages.at(-1)
    return last && recoverSessionTurn(controller.messages, last.id) ? last.id : null
  }, [controller.messages, controller.streaming, controller.launching, controller.messageActionBusy, controller.pending.length, task.status])
  const restartPresentations = useMemo(() => {
    const queue = controller.nextTurnQueue
    if (!queue.state?.entries.some(entry => entry.envelope.recovery)) return undefined
    const read = { state: queue.state, dispatchError: queue.error || controller.historyError || undefined }
    const presentations = new Map<string, SessionTaskRestartPresentation>()
    for (const message of controller.messages) {
      if (!message.run) continue
      const presentation = sessionTaskRestart(task.id, message.run, read, controller.messages)
      if (presentation.status !== 'unavailable') presentations.set(message.id, presentation)
    }
    return presentations
  }, [controller.messages, controller.nextTurnQueue.state, controller.nextTurnQueue.error, controller.historyError, task.id])
  const latestAssistantId = controller.messages.findLast(message => message.role === 'assistant')?.id
  const continuationRestart = latestAssistantId ? restartPresentations?.get(latestAssistantId) : undefined
  const restartableMessageId = !controller.streaming && !controller.launching && !controller.pendingInitialStart &&
    (!controller.restartPending || continuationRestart?.status === 'unconfirmed') &&
    !controller.pending.length && !['running', 'waiting'].includes(task.status)
    ? latestAssistantId : undefined
  const continuationMessage = restartableMessageId ? controller.messages.find(message => message.id === restartableMessageId) : undefined
  const continuation = {
    messageId: continuationMessage?.run && continuationTarget(continuationMessage.run) &&
      controller.activeTask?.status !== 'draft' ? restartableMessageId : undefined,
    restart: restartableMessageId ? restartPresentations?.get(restartableMessageId) : undefined
  }
  const continueTask = useCallback(async (): Promise<void> => {
    const target = continuation.messageId
    if (!target) return
    await controllerRef.current.restartFailedTask(task.id, target)
  }, [task.id, continuation.messageId])
  // Keep selection local to a task. Work selects complete conversation turns
  // (the user request together with the Agent response), so exporting one
  // item never produces a contextless half of a turn.
  const [selectMode, setSelectMode] = useState(false)
  const [selection, setSelection] = useState<{ all: boolean; ids: ReadonlySet<string> }>({ all: false, ids: new Set() })
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null)
  const selectionNoticeShown = useMotionValue(selectionNotice)
  const displayHistoryErrorNotice = useDismissedValue(controller.displayHistoryError || null, task.id)
  const historyCompactedNotice = useDismissedValue(
    !controller.displayTurns && !controller.displayHistoryLoading && !controller.displayHistoryError && controller.historyCompacted ? true : null,
    task.id
  )
  const showLatest = latestPending || awayFromBottom
  // Keep decisions reachable at the live tail, but don't repeat its progress row.
  const showRunTray = showLatest || pendingEntries.length > 0
  useEffect(() => {
    // Reading old turns or keeping this view mounted in the background is not
    // seeing the new result. Reuse the conversation's existing scroll state.
    if (!task.completionUnread || task.manualUnread || task.status !== 'done' || !active || !following ||
      awayFromBottom || !controller.historyReady || controller.historyError ||
      controller.displayHistoryLoading || controller.displayHistoryError ||
      task.activity && (controller.currentRun?.runId !== task.activity.runId || controller.currentRun.status !== 'succeeded')) return
    const acknowledge = (): void => {
      const element = scrollRef.current
      if (element && sessionConversationAwayFromBottom(element) === false && !document.hidden && document.hasFocus() && !getTopOverlayId())
        markSessionTaskCompletionRead(controller.draftSource, task.id)
    }
    acknowledge()
    window.addEventListener('focus', acknowledge)
    document.addEventListener('visibilitychange', acknowledge)
    return () => {
      window.removeEventListener('focus', acknowledge)
      document.removeEventListener('visibilitychange', acknowledge)
    }
  }, [task.id, task.completionUnread, task.manualUnread, task.status, task.activity, active, following, awayFromBottom,
    controller.historyReady, controller.historyError, controller.displayHistoryLoading, controller.displayHistoryError,
    controller.currentRun?.runId, controller.currentRun?.status, controller.draftSource])
  const conversationDate = useSessionConversationDate(active)
  // Scroll/follow state changes do not change a turn's timeline. Reusing its
  // segments lets memoized messages skip rendering the entire loaded history.
  const conversationEntries = useMemo(() => new Map(conversationGroups.map(group =>
    [group.id, sessionConversationEntries(group, baseFileContext)])), [conversationGroups, baseFileContext])
  const followupReceipts = useRootFollowupReceipts(task.id, controller.messages)
  const followupReceiptsByGroup = useMemo(() => {
    if (!followupReceipts.length) return null
    const grouped = new Map<string, RootFollowupDisplay[]>()
    for (const group of conversationGroups) {
      const matched = followupReceipts.filter(item => group.messages.some(message => message.runId === item.rootRunId))
      if (matched.length) grouped.set(group.id, matched)
    }
    return grouped.size ? grouped : null
  }, [followupReceipts, conversationGroups])
  const turnTodos = useMemo(() => controller.assignTodos(conversationGroups.map(group => ({
    id: group.id, identity: group.identity,
    owners: group.messages.flatMap(message => [message.conversationId ? `conversation:${message.conversationId}` : '', message.runId ? `run:${message.runId}` : '']).filter(Boolean)
  }))), [controller.assignTodos, conversationGroups, controller.todos])
  // Published deliveries list selected assets; every turn still needs its full
  // file-change ledger for the result summary and review after completion.
  const receiptGroups = useMemo(() => conversationGroups.filter(group =>
    group.messages.some(message => message.role === 'assistant')
  ), [conversationGroups])
  const receiptToolsCache = useRef<{ toolLists: readonly (readonly ToolActivity[])[]; flat: ToolActivity[] }>({ toolLists: [], flat: [] })
  const receiptTools = useMemo(() => {
    const toolLists: (readonly ToolActivity[])[] = []
    for (const group of receiptGroups) {
      for (const message of group.messages) toolLists.push(message.tools)
    }
    if (sameToolListRefs(receiptToolsCache.current.toolLists, toolLists)) {
      return receiptToolsCache.current.flat
    }
    const flat: ToolActivity[] = []
    for (const list of toolLists) {
      for (const tool of list) flat.push(tool)
    }
    receiptToolsCache.current = { toolLists, flat }
    return flat
  }, [receiptGroups])
  useExtensionFileChangeEvents(task.id, receiptTools, task.workspacePath, active && receiptGroups.length > 0)
  const displayTurns = useMemo(() => sessionGroupedDisplayTurns(conversationGroups, controller.displayTurns, controller.displayLoadedTurnIds), [conversationGroups, controller.displayTurns, controller.displayLoadedTurnIds])
  const conversationCatalog = useMemo(() => sessionConversationCatalog(conversationGroups, displayTurns), [conversationGroups, displayTurns])
  const conversationCatalogRef = useRef(conversationCatalog)
  useLayoutEffect(() => { conversationCatalogRef.current = conversationCatalog }, [conversationCatalog])
  // Match the actual rendered tail so recommendations never appear above a trailing row or gap.
  const latestRecommendationMessageId = useMemo(() => {
    if (!settings.showNextStepRecommendations || task.archived || controller.pending.length || controller.restartPending || hasActiveQueuedTurns) {
      return null
    }
    const lastGroup = conversationCatalog.at(-1)?.group
    if (!lastGroup || lastGroup.messages.at(-1)?.role !== 'assistant') return null
    const finalMessage = lastGroup.messages.findLast(message => message.role === 'assistant')
    if (!finalMessage || sessionMessageRunning(finalMessage) || finalMessage.status !== 'done' || finalMessage.error) return null
    if (finalMessage.run && finalMessage.run.status !== 'succeeded') return null
    if (finalMessage.run?.requestConfig?.modelKind === 'image' || finalMessage.run?.requestConfig?.directMedia) return null
    return finalMessage.id
  }, [settings.showNextStepRecommendations, task.archived, controller.pending.length, controller.restartPending, hasActiveQueuedTurns, conversationCatalog])
  const nextStepSnapshot = useNextStepRecommendations(nextStepScope, latestRecommendationMessageId)
  const [historySuggestTarget, setHistorySuggestTarget] = useState<{ messageId: string; anchor: HTMLElement | null } | null>(null)
  useEffect(() => { setHistorySuggestTarget(null) }, [task.id, task.archived])
  const historySuggestSnapshot = useManualNextStepRecommendations(nextStepScope, historySuggestTarget?.messageId ?? null)
  const buildNextStepParams = useCallback((messageId: string): RequestParams | null => {
    const context = extractNextStepContextForMessage(controllerRef.current.messages, task.id, messageId)
    if (!context) return null
    return {
      context,
      utilityModel: settings.utilityModelId,
      sessionModel: controllerRef.current.activeTask?.modelId || task.modelId,
      defaultModel: settings.lastModelId,
      expectedEngine: getExpectedEngine()
    }
  }, [task.id, task.modelId, settings.utilityModelId, settings.lastModelId])
  const sendRecommendation = useCallback((item: NextStepRecommendation): void => {
    void controllerRef.current.sendFollowUpRecommendation(item.userMessage)
  }, [])
  const editRecommendation = useCallback((item: NextStepRecommendation): void => {
    controllerRef.current.fillRecommendationDraft(item.userMessage)
  }, [])
  const retryRecommendation = useCallback((): void => {
    if (!latestRecommendationMessageId) return
    const fallback = buildNextStepParams(latestRecommendationMessageId) ?? undefined
    void retryNextStepRecommendations(nextStepScope, latestRecommendationMessageId, fallback)
  }, [nextStepScope, latestRecommendationMessageId, buildNextStepParams])
  const generateLatestManualRecommendation = useCallback((): void => {
    if (!latestRecommendationMessageId) return
    const params = buildNextStepParams(latestRecommendationMessageId)
    if (!params) {
      toast.error('当前轮次正文尚未完整加载，暂无法生成建议')
      return
    }
    void requestNextStepRecommendations(nextStepScope, params, { forceRetry: true, manual: true })
  }, [nextStepScope, latestRecommendationMessageId, buildNextStepParams])
  const requestAiSuggestForMessage = useCallback((messageId: string): void => {
    const params = buildNextStepParams(messageId)
    if (!params) {
      toast.error('当前轮次正文尚未完整加载，暂无法生成建议')
      return
    }
    if (messageId === latestRecommendationMessageId) {
      setHistorySuggestTarget(null)
      void requestNextStepRecommendations(nextStepScope, params, { forceRetry: true, manual: true })
      return
    }
    const anchor = scrollRef.current?.querySelector<HTMLElement>(
      `.work-message[data-message-id="${CSS.escape(messageId)}"] .message__action[aria-label="更多回复操作"]`
    ) ?? null
    setHistorySuggestTarget({ messageId, anchor })
    void requestManualNextStepRecommendations(nextStepScope, params)
  }, [buildNextStepParams, latestRecommendationMessageId, nextStepScope])
  const regenerateHistorySuggest = useCallback((): void => {
    if (!historySuggestTarget) return
    const params = buildNextStepParams(historySuggestTarget.messageId)
    if (!params) {
      toast.error('当前轮次正文尚未完整加载，暂无法生成建议')
      return
    }
    void requestManualNextStepRecommendations(nextStepScope, params, { force: true })
  }, [historySuggestTarget, buildNextStepParams, nextStepScope])
  const canRequestAiSuggest = !task.archived && controller.ready && controller.historyReady
  const selectableGroups = conversationGroups
  const selectableGroupIds = useMemo(() => new Set(selectableGroups.map(group => group.id)), [selectableGroups])
  // Keep the user's all/except choice as older turns finish loading, without
  // reselecting a turn they explicitly unchecked or eagerly mounting history.
  const selectedIds = useMemo(() => selectMode ? selectedConversationIds(conversationCatalog, selection.all, selection.ids) : new Set<string>(),
  [selectMode, conversationCatalog, selection])
  const forkParent = useMemo(() => resolveForkParent(task, controller.forkIndex), [task, controller.forkIndex])
  const forkChildren = useMemo(() => getForkChildren(task.id, controller.forkIndex), [task.id, controller.forkIndex])
  const forkDividerGroupId = useMemo(() => {
    if (!task.forkedFrom) return null
    const index = findForkOriginAnchorIndex(controller.messages, task.forkedFrom)
    if (index < 0) return null
    const anchorMessageId = controller.messages[index].id
    return conversationGroups.find(group => group.messages.some(message => message.id === anchorMessageId))?.id ?? null
  }, [task.forkedFrom, controller.messages, conversationGroups])
  const revealAttemptRef = useRef<{ revision: number; triedInitial: boolean; triedTurnIds: Set<string>; loading: boolean }>({
    revision: -1, triedInitial: false, triedTurnIds: new Set(), loading: false
  })
  const highlightCleanupRef = useRef<(() => void) | null>(null)
  const [revealWindowVersion, setRevealWindowVersion] = useState(0)
  const conversationFind = useConversationFind({
    taskId: task.id,
    active: active && !switching,
    ready: controller.ready,
    taskRunning,
    messages: controller.messages,
    conversationGroups,
    historyCompacted: controller.historyCompacted,
    displayTurns: controller.displayTurns,
    displayLoadedTurnIds: controller.displayLoadedTurnIds,
    displayHistoryLoading: controller.displayHistoryLoading,
    displayHistoryError: controller.displayHistoryError,
    loadDisplayTurn: controller.loadDisplayTurn,
    scrollRef,
    turnWindowRef,
    onPauseReading: pauseReading,
    onRememberAnchor: rememberNavigationAnchor,
    onMeasureScroll: measureScrollPosition
  })
  useEffect(() => {
    if (!findOpenRef) return
    findOpenRef.current = conversationFind.openFindBar
    return () => {
      if (findOpenRef.current === conversationFind.openFindBar) findOpenRef.current = null
    }
  }, [findOpenRef, conversationFind.openFindBar])
  const reveal = useMemo<MessageReveal | undefined>(() => {
    if (messageReveal?.messageId) return { messageId: messageReveal.messageId, key: `jump:${messageReveal.revision}`, temporary: false }
    if (conversationFind.currentMessageId) return { messageId: conversationFind.currentMessageId, key: `find:${conversationFind.revealRevision}`, temporary: true }
    return undefined
  }, [messageReveal?.messageId, messageReveal?.revision, conversationFind.currentMessageId, conversationFind.revealRevision])
  useEffect(() => () => { highlightCleanupRef.current?.() }, [])
  useLayoutEffect(() => {
    if (activitySelection || messageReveal) pauseReading()
  }, [activitySelection, messageReveal, pauseReading])
  useEffect(() => {
    const container = scrollRef.current
    if (!activitySelection || !container || !active) return
    // A mounted row can still move while its disclosure grows. Reveal after
    // the actual ancestor transitions settle, without guessing a timer or
    // following later stream updates once the user has reached the receipt.
    let disposed = false, settling = false
    const inspectedViewports = new WeakSet<HTMLElement>()
    const reveal = (): boolean => {
      const node = Array.from(container.querySelectorAll<HTMLElement>('[data-work-tool-id]'))
        .find(element => element.dataset.workToolId === activitySelection.toolId)
      if (!node || !node.getClientRects().length) return false
      const animations: Animation[] = []
      for (let parent: HTMLElement | null = node; parent && parent !== container; parent = parent.parentElement) {
        if (parent.dataset.motionState === 'entering' || parent.dataset.motionState === 'closing') return false
        animations.push(...parent.getAnimations().filter(animation => animation.playState === 'running' || animation.pending))
      }
      if (animations.length) {
        if (!settling) {
          settling = true
          void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
            settling = false
            if (!disposed && reveal()) observer.disconnect()
          })
        }
        return false
      }
      // A disclosed stage can scroll inside the overall process. Bring the
      // receipt into each clipping viewport, starting with the innermost one.
      for (let processViewport = node.closest<HTMLElement>('[data-process-scroll]');
        processViewport && container.contains(processViewport);
        processViewport = processViewport.parentElement?.closest<HTMLElement>('[data-process-scroll]') ?? null) {
        if (!inspectedViewports.has(processViewport)) {
          // An explicit jump is reading intent, even though no wheel or pointer
          // event reaches the inner process panel to stop its live following.
          processViewport.dispatchEvent(new Event('work-process-inspect'))
          inspectedViewports.add(processViewport)
        }
        const viewportBounds = processViewport.getBoundingClientRect()
        const viewportTop = viewportBounds.top + processViewport.clientTop
        processViewport.scrollTop += node.getBoundingClientRect().top - viewportTop - 12
        const targetBounds = node.getBoundingClientRect()
        const viewportBottom = viewportTop + processViewport.clientHeight
        // A long output can exceed the panel. Its receipt's leading row, rather
        // than the entire expanded result, must be visible before acknowledging.
        const leadingHeight = Math.min(targetBounds.height, 28)
        if (leadingHeight <= 0 || targetBounds.top < viewportTop - 1 ||
          targetBounds.top + leadingHeight > viewportBottom + 1) return false
      }
      container.scrollTop += node.getBoundingClientRect().top - container.getBoundingClientRect().top - 20
      node.tabIndex = -1
      node.focus({ preventScroll: true })
      onActivityRevealed(activitySelection)
      return true
    }
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect() })
    if (!reveal()) observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-motion-state'] })
    return () => { disposed = true; observer.disconnect() }
  }, [activitySelection, controller.messages, active, onActivityRevealed])
  useEffect(() => {
    const container = scrollRef.current
    if (!messageReveal || !container || !active) return
    if (controller.loading || !controller.historyReady || controller.displayHistoryLoading) return
    if (revealAttemptRef.current.revision !== messageReveal.revision) {
      revealAttemptRef.current = { revision: messageReveal.revision, triedInitial: false, triedTurnIds: new Set(), loading: false }
    }
    const attempt = revealAttemptRef.current
    if (attempt.loading) return
    const targetIndex = findMessageIndexForReveal(controller.messages, messageReveal)
    const loadedSet = new Set(controller.displayLoadedTurnIds)
    const preferred = messageReveal.turnId ? controller.displayTurns?.find(turn =>
      (turn.conversationId === messageReveal.turnId || turn.userMessageId === messageReveal.turnId) &&
      !loadedSet.has(turn.userMessageId) && !attempt.triedTurnIds.has(turn.userMessageId)) : undefined
    const targetMessage = targetIndex >= 0 ? controller.messages[targetIndex] : undefined
    const targetAdmission = targetMessage && conversationGroups.find(group => group.messages.some(message => message.id === targetMessage.id))?.messages.find(message => message.role === 'user')
    const required = preferred ?? (targetAdmission && !loadedSet.has(targetAdmission.id) && !attempt.triedTurnIds.has(targetAdmission.id)
      ? controller.displayTurns?.find(turn => turn.userMessageId === targetAdmission.id) : undefined)
    if (required && !controller.displayHistoryError) {
      attempt.triedTurnIds.add(required.userMessageId)
      attempt.loading = true
      void controller.loadDisplayTurn(required.userMessageId).finally(() => { attempt.loading = false })
      return
    }
    if (targetIndex >= 0 && targetMessage) {
      const node = container.querySelector<HTMLElement>(
        `.work-conversation__content .work-conversation-turn [data-message-id="${CSS.escape(targetMessage.id)}"]`
      )
      if (!node) {
        const group = conversationGroups.find(candidate => candidate.messages.some(message => message.id === targetMessage.id))
        if (group && turnWindowRef.current?.reveal(group.id, targetIndex === 0, () => {
          attempt.loading = false
          setRevealWindowVersion(value => value + 1)
        })) {
          pauseReading()
          attempt.loading = true
          return
        }
        return
      }
      const turnNode = node.closest<HTMLElement>('.work-conversation-turn')
      const highlightTarget = turnNode ?? node
      pauseReading()
      const rangeScrolled = messageReveal.highlight
        ? conversationFind.activateJumpHighlight(targetMessage.id, messageReveal.highlight, messageReveal.revision, node)
        : false
      if (!rangeScrolled) {
        const nodeRect = node.getBoundingClientRect()
        const turnRect = turnNode?.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        const offset = Math.max(24, Math.min(container.clientHeight * 0.25, 120))
        const scrollTargetTop = turnRect && nodeRect.top - turnRect.top <= container.clientHeight * 0.45
          ? turnRect.top
          : nodeRect.top
        container.scrollTop = Math.max(0, container.scrollTop + scrollTargetTop - containerRect.top - offset)
      }
      rememberNavigationAnchor(targetMessage.id, false)
      measureScrollPosition()
      highlightCleanupRef.current?.()
      void highlightTarget.offsetWidth
      highlightTarget.dataset.forkHighlighted = 'true'
      const timer = window.setTimeout(() => {
        delete highlightTarget.dataset.forkHighlighted
      }, 2400)
      highlightCleanupRef.current = () => {
        window.clearTimeout(timer)
        delete highlightTarget.dataset.forkHighlighted
      }
      onMessageRevealed(messageReveal)
      return
    }
    // Target is not yet in loaded messages. Load unloaded display history turns
    // before concluding that the reply was removed.
    if (!controller.displayTurns && controller.historyCompacted && !attempt.triedInitial && !controller.displayHistoryError) {
      attempt.triedInitial = true
      attempt.loading = true
      void controller.loadDisplayTurn().finally(() => { attempt.loading = false })
      return
    }
    if (controller.displayTurns && controller.displayLoadedTurnIds && !controller.displayHistoryError) {
      const loadedSet = new Set(controller.displayLoadedTurnIds)
      const preferred = messageReveal.turnId
        ? controller.displayTurns.find(turn =>
            (turn.conversationId === messageReveal.turnId || turn.userMessageId === messageReveal.turnId) &&
            !loadedSet.has(turn.userMessageId) &&
            !attempt.triedTurnIds.has(turn.userMessageId)
          )
        : undefined
      const nextUnloaded = preferred
      if (nextUnloaded) {
        attempt.triedTurnIds.add(nextUnloaded.userMessageId)
        attempt.loading = true
        void controller.loadDisplayTurn(nextUnloaded.userMessageId).finally(() => { attempt.loading = false })
        return
      }
    }
    toast.info('目标回复已不存在，已为你定位到会话。')
    onMessageRevealed(messageReveal)
  }, [
    messageReveal, active, controller.loading, controller.historyReady,
    controller.displayHistoryLoading, controller.displayHistoryError,
    controller.historyCompacted, controller.displayTurns, controller.displayLoadedTurnIds,
    controller.messages, controller.loadDisplayTurn, conversationGroups, revealWindowVersion,
    pauseReading, rememberNavigationAnchor, measureScrollPosition, onMessageRevealed,
    conversationFind.activateJumpHighlight
  ])
  const restoredPosition = useRef<string | null>(null)
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element || controller.loading || restoredPosition.current === positionKey) return
    const restoreFallback = (stored?: ConversationPosition): void => {
      restoredPosition.current = positionKey
      followRef.current = stored?.follow ?? true
      setFollowing(followRef.current)
      applyScrollTop(stored ? stored.top : element.scrollHeight)
      const liveMedia = element.querySelector<HTMLElement>('[data-live-media]')
      lastLiveMediaSignature.current = liveMedia ? `${positionKey}:${liveMedia.dataset.liveMedia}` : `${positionKey}:`
    }
    if (messageReveal) {
      restoredPosition.current = positionKey
      followRef.current = false
      setFollowing(false)
      return
    }
    const stored = conversationPositions.get(positionKey)
    const entry = stored?.turnId ? conversationCatalog.find(item => item.id === stored.turnId) : undefined
    if (entry && !entry.group && entry.userMessageId) {
      // Pixel positions are not stable while old bodies are still being read.
      // Restore the turn identity first, then let the window measure and align it.
      restoredPosition.current = positionKey
      void controller.loadDisplayTurn(entry.userMessageId).then(ok => {
        if (restoredPosition.current !== positionKey) return
        if (ok) {
          restoredPosition.current = null
          setRevealWindowVersion(value => value + 1)
        } else {
          restoreFallback(stored)
        }
      })
      return
    }
    restoredPosition.current = positionKey
    followRef.current = stored?.follow ?? true
    setFollowing(followRef.current)
    if (entry && !turnWindowRef.current?.reveal(entry.id, false, undefined, stored?.offset)) applyScrollTop(stored?.top ?? element.scrollHeight)
    else if (!entry) applyScrollTop(stored?.top ?? element.scrollHeight)
    const liveMedia = element.querySelector<HTMLElement>('[data-live-media]')
    lastLiveMediaSignature.current = liveMedia ? `${positionKey}:${liveMedia.dataset.liveMedia}` : `${positionKey}:`
  }, [positionKey, controller.loading, controller.loadDisplayTurn, conversationCatalog, revealWindowVersion, messageReveal, applyScrollTop])
  useLayoutEffect(() => {
    // Reusing <Conversation> across session switches avoids full-tree unmount/remount;
    // reset per-session transient UI state when positionKey changes.
    setSelectMode(false)
    setSelection({ all: false, ids: new Set() })
    setSelectionNotice(null)
    scrollIntent.reset()
    const nextFollow = conversationPositions.get(positionKey)?.follow ?? true
    followRef.current = nextFollow
    setFollowing(nextFollow)
  }, [positionKey, scrollIntent.reset])
  useLayoutEffect(() => () => {
    const element = scrollRef.current
    if (!element) return
    const anchor = readingAnchor.current
    const turnId = !followRef.current && anchor ? anchor.turnId ?? conversationCatalogRef.current.find(item =>
      item.group?.messages.some(message => message.id === anchor.messageId))?.id : undefined
    rememberConversationPosition(positionKey, { top: element.scrollTop, follow: followRef.current,
      turnId, offset: turnId ? anchor?.turnOffset ?? anchor?.offset : undefined })
    readingAnchor.current = null
  }, [positionKey])
  useLayoutEffect(() => {
    const previous = previousFirstMessageId.current
    previousFirstMessageId.current = controller.messages[0]?.id
    const element = scrollRef.current, anchor = readingAnchor.current
    const prefixChanged = Boolean(previous && previous !== controller.messages[0]?.id)
    // Only a newly prepended prefix needs compensation. Appended stream text,
    // disclosure changes and ordinary scrolling retain their existing intent.
    if (!atScrollbarStart && element && anchor && anchor.messageId && prefixChanged && !followRef.current &&
      controller.messages.findIndex(message => message.id === previous) > 0) {
      const message = element.querySelector<HTMLElement>(`.work-conversation__content .work-conversation-turn .work-message[data-message-id="${CSS.escape(anchor.messageId)}"]`)
      if (message) {
        const target = anchor.navigation ? message.closest<HTMLElement>('.work-conversation-turn') ?? message : message
        const aligned = applyScrollTop(anchor.top ? 0 : element.scrollTop + target.getBoundingClientRect().top -
          element.getBoundingClientRect().top - anchor.offset)
        if (aligned !== null) anchor.scrollTop = aligned
      }
    }
    // Live follow mode never compensates prepended history, and steady reading
    // while tail tokens stream does not move the viewport's top message.
    if (!followRef.current && element && (!anchor || prefixChanged || Math.abs(element.scrollTop - anchor.scrollTop) > 1)) {
      rememberReadingAnchor()
    }
  }, [controller.messages, rememberReadingAnchor, applyScrollTop, atScrollbarStart])
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!element || !active) return
    if (!followBottom()) measureScrollPosition()
  }, [controller.messages, controller.todos, controller.loading, controller.streaming, controller.launching, bottomRequest, active, followBottom, measureScrollPosition])
  useEffect(() => {
    const element = scrollRef.current
    if (!element || !active) return
    let frame: number | null = null
    const update = (): void => {
      frame = null
      if (!followBottom()) measureScrollPosition()
    }
    // Disclosure animations and window resizes can change overflow without a
    // scroll event. Coalesce their measurements without resuming paused reading.
    const observer = new ResizeObserver(() => {
      if (frame === null) frame = window.requestAnimationFrame(update)
    })
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    return () => {
      observer.disconnect()
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [active, measureScrollPosition, followBottom])
  const latest = (): void => {
    scrollIntent.reset()
    latestRequest.current = true
    setLatestPending(true)
    followRef.current = true
    setFollowing(true)
    // Resume following the live tail without traversing intermediate gaps.
    followBottom()
    setBottomRequest(value => value + 1)
  }
  const loadDisplayHistory = (): void => {
    if (controller.displayHistoryLoading) return
    void controller.loadDisplayTurn(undefined, { complete: true })
  }
  const loadDisplayTurn = useCallback((userMessageId: string, background = false): Promise<boolean> =>
    controllerRef.current.loadDisplayTurn(userMessageId, { background, processPage: 'summary' }), [])
  const windowItems = useMemo(() => {
    const items = conversationLayout(conversationCatalog)
    // A wheel reads the preceding page. Dropping the thumb at the absolute
    // start targets the first page directly, even across one very large gap.
    if (atScrollbarStart && items[0]?.gap) {
      const first = conversationCatalog[0].userMessageId
      items[0] = { ...items[0], userMessageId: first, forwardUserMessageId: first }
    }
    return items
  }, [conversationCatalog, atScrollbarStart])
  const historyPrefetch = useConversationHistoryPrefetch({
    taskId: task.id,
    // Leave page selection to the landing viewport. Loading a moving gap can
    // otherwise trigger another request every time the pinned thumb re-aligns.
    active: active && !switching && scrollIntent.scrollbar !== 'dragging',
    catalog: windowItems,
    loadedTurnIds: controller.displayLoadedTurnIds,
    loadDisplayTurn
  })
  const trackViewport = useCallback((range: Parameters<typeof historyPrefetch.handleViewportRange>[0]) => {
    if (!active || switching) return
    const ids = windowItems.slice(range.visibleStart, range.visibleEnd).filter(row => row.loaded).map(row => row.userMessageId)
    const focused = document.activeElement?.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId
    const selection = window.getSelection()
    const selected = selection && !selection.isCollapsed ? selection.anchorNode?.parentElement?.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId : undefined
    if (focused || selected || selectMode) {
      for (const row of windowItems) {
        if (row.loaded && (row.id === focused || row.id === selected || (selectedIds.has(row.id) && ids.length < 48))) ids.push(row.userMessageId)
      }
    }
    controllerRef.current.retainDisplayViewport(task.id, ids)
    historyPrefetch.handleViewportRange(range)
  }, [active, switching, task.id, windowItems, selectMode, selectedIds, historyPrefetch.handleViewportRange])
  const forkFromReply = useCallback(async (sourceTaskId: string, anchor: ConversationForkAnchor): Promise<void> => {
    try {
      await controllerRef.current.forkSessionFromReply(sourceTaskId, anchor)
      toast.success('已分支到新会话')
    } catch (cause) {
      toast.error(`创建分支失败：${presentClientIssue(cause, { operation: 'session-history', intent: 'mutation', hasContent: true }).message}`)
    }
  }, [])
  const toggleSelectMode = useCallback(() => {
    setSelectMode(!selectMode)
    setSelection({ all: !selectMode, ids: new Set() })
  }, [selectMode])
  useEffect(() => {
    selectionToggleRef.current = toggleSelectMode
    return () => {
      if (selectionToggleRef.current === toggleSelectMode) selectionToggleRef.current = null
    }
  }, [selectionToggleRef, toggleSelectMode])
  useEffect(() => {
    onSelectionModeChange(selectMode)
  }, [onSelectionModeChange, selectMode])
  const toggleConversation = useCallback((id: string) => {
    setSelection((previous) => {
      const next = new Set(previous.ids)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return { ...previous, ids: next }
    })
  }, [])
  const allSelected = conversationCatalog.length > 0 && conversationCatalog.every(entry => selectedIds.has(entry.id))
  const toggleAll = useCallback(() => {
    setSelection({ all: !allSelected, ids: new Set() })
  }, [allSelected])
  const [exportPreparing, setExportPreparing] = useState(false)
  const exportPreparingRef = useRef(false)
  const prepareExportText = useCallback(async (target: 'copy' | 'download'): Promise<{ text: string; count: number } | null> => {
    const selectedSnapshot = new Set(selectedIds)
    if (!selectedSnapshot.size || exportPreparingRef.current) return null
    exportPreparingRef.current = true
    setExportPreparing(true)
    setSelectionNotice('正在准备所选对话的完整正文…')
    try {
      const current = controllerRef.current
      let messages = current.messages
      let complete = sessionMissingDisplayTurns(current.displayTurns, current.displayLoadedTurnIds)
      const selectedTurns = conversationCatalogRef.current.filter(entry => selectedSnapshot.has(entry.id))
      const needsRead = selectedTurns.filter(entry => !entry.group || entry.group.messages.some(message =>
        message.processWindow || message.deferredContent || message.deferredReasoning || message.tools.some(tool => tool.deferredBody)))
      if (current.displayTurns && needsRead.length) {
        // A visible process slice isn't an export. Resolve just the selected
        // anchor for a single turn; a partial selection skips unrelated pages.
        const one = needsRead.length === 1 ? needsRead[0].userMessageId : undefined
        // An optimistic/live tail can precede its durable index entry. Only ask
        // storage to validate selected IDs that actually belonged to this index.
        const selectedUsers = new Set(selectedTurns.map(entry => entry.userMessageId))
        const selectedTurnIds = new Set(current.displayTurns.map(turn => turn.userMessageId).filter(id => selectedUsers.has(id)))
        const ok = await current.loadDisplayTurn(one, { complete: !one, fullBodies: true, selectedTurnIds,
          onTranscript: (rows, turns, loaded) => {
            messages = rows
            complete = sessionMissingDisplayTurns(turns, loaded)
          } })
        if (!ok) throw new Error('完整正文加载失败')
      }
      const latest = controllerRef.current
      if (latest.activeTask?.id !== task.id) throw new Error('已切换会话，请重新选择')
      const groups = sessionConversationGroups(messages)
      // An older catalog may still list a now-merged supplement as its own turn.
      const unresolved = new Set(selectedSnapshot)
      const selected = groups.filter(group => {
        let match = unresolved.delete(group.id)
        for (const row of group.messages) {
          if (row.rootFollowup && unresolved.delete(`message:${row.id}`)) match = true
        }
        return match
      })
      if (unresolved.size || selected.some(group => !sessionConversationComplete(group, complete) ||
        group.messages.some(message => message.processWindow || message.deferredContent || message.deferredReasoning || message.tools.some(tool => tool.deferredBody)))) {
        throw new Error('部分所选轮次尚未取得完整正文')
      }
      const body = serializeMessages(selected.flatMap(group => group.messages), { includeDeliveryReceipts: target === 'download' })
      const text = buildMessageExportDocument(body, { title: task.title, workspace: task.workspacePath, turnCount: selected.length })
      return { text, count: selected.length }
    } catch (cause) {
      const issue = presentClientIssue(cause, { operation: 'session-history', intent: 'user-read', hasContent: true })
      setSelectionNotice(`${issue.message} 未复制或导出残缺内容。`)
      return null
    } finally {
      exportPreparingRef.current = false
      setExportPreparing(false)
    }
  }, [selectedIds, task.id, task.title, task.workspacePath])
  const copySelected = useCallback(() => {
    void prepareExportText('copy').then(result => {
      if (!result) return
      return writeClipboardText(result.text).then(() => {
        setSelectionNotice(`已复制 ${result.count} 轮对话`)
        setSelectMode(false)
        setSelection({ all: false, ids: new Set() })
      }, () => setSelectionNotice('复制失败'))
    })
  }, [prepareExportText])
  const exportSelected = useCallback(() => {
    void prepareExportText('download').then(result => {
      if (!result) return
      const blob = new Blob([result.text], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `aether-Work导出-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.md`
      // Keep the anchor attached for Chromium/Electron, where a detached click
      // can be ignored before the download has been scheduled.
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      setSelectionNotice(`已导出 ${result.count} 轮对话`)
    })
  }, [prepareExportText])
  useEffect(() => {
    if (!selectionNotice) return
    const timer = window.setTimeout(() => setSelectionNotice(null), 1800)
    return () => window.clearTimeout(timer)
  }, [selectionNotice])
  const inspectActivity = (target: EventTarget | null): void => {
    // Opening details is reading intent. Copy, preview, permission and closing
    // controls must not silently disable following the next streamed result.
    if (!(target instanceof Element) || !scrollRef.current?.contains(target)) return
    const control = target.closest('button, summary, [role="button"]')
    if (!control || control.matches(':disabled')) return
    const opening = control.getAttribute('aria-expanded') === 'false' && control.matches('.work-inline-activity button, .work-tool-activity button, .work-tool-activity summary, .work-tool-activity [role="button"], .work-message__process-toggle, .work-process-section__toggle, .logline, .message__collapse-toggle')
    const paging = control.matches('.work-inline-activity__pages button, button.subagent-card__header:not([aria-expanded]), .subagent-history__more, .subagent-history__toolbar button, .subagent-history__error button')
    if (opening || paging) pauseReading()
  }
  const handleWindowReveal = useCallback((turnId: string): void => {
    const entry = conversationCatalogRef.current.find(item => item.id === turnId)
    if (entry && !entry.group && entry.userMessageId) historyPrefetch.ensureTurn(entry.userMessageId)
  }, [historyPrefetch.ensureTurn])
  const handleWindowHeightsChange = useCallback((heights: ReadonlyMap<string, number>): void => {
    rememberConversationTurnHeights(positionKey, heights)
  }, [positionKey])
  const handleWindowLayout = useCallback((previousRows: readonly ConversationWindowRow[], rows: readonly ConversationWindowRow[]): void => {
    conversationFind.scheduleHighlightRefresh()
    const element = scrollRef.current
    if (followRef.current) {
      if (element && rows.length) followBottom()
      return
    }
    const anchor = readingAnchor.current
    if (!anchor || !element || atScrollbarStart) return
    const group = anchor.messageId
      ? conversationGroupsRef.current.find(candidate => candidate.messages.some(message => message.id === anchor.messageId))
      : undefined
    const anchorRowId = group?.id ?? anchor.turnId
    if (!anchorRowId) return
    const before = previousRows.find(row => row.id === anchorRowId), after = rows.find(row => row.id === anchorRowId)
    if (!after) return
    if (!previousRows.length) {
      // Lazy history or a growing reply can switch a short catalog to absolute
      // rows mid-read. Align the estimated row first, then refine as it measures.
      const root = element.querySelector<HTMLElement>('.conversation-turn-window')
      if (root) {
        const aligned = applyScrollTop(anchor.top ? 0 : element.scrollTop + root.getBoundingClientRect().top -
          element.getBoundingClientRect().top + after.top - (anchor.turnOffset ?? anchor.offset))
        if (aligned !== null) anchor.scrollTop = aligned
      }
      return
    }
    if (!before || before.top === after.top) return
    const compensated = applyScrollTop(element.scrollTop + after.top - before.top)
    if (compensated !== null) anchor.scrollTop = compensated
  }, [applyScrollTop, conversationFind.scheduleHighlightRefresh, followBottom, atScrollbarStart])
  const canFork = controller.ready && controller.historyReady && !controller.forking
  const canMutateMessage = controller.ready && controller.historyReady && !controller.uploading && !controller.streaming && !controller.launching && !controller.pending.length && !['running', 'waiting'].includes(task.status)
  const canRetry = !task.archived && controller.ready && controller.historyReady && !controller.uploading && (!controller.messageActionBusy || controller.restartPending)
  const recommendationDisabled = !controller.ready || !controller.historyReady || controller.uploading || controller.messageActionBusy
  const visibleBranchCandidates = !selectMode && forkChildren.length ? forkChildren : undefined
  const renderWindowTurn = (item: ConversationLayoutEntry<SessionConversationGroup>): JSX.Element => {
    const { entry, catalogIndex: index } = item
    if (!entry.group) {
      const failed = [item.userMessageId, item.forwardUserMessageId].find(id => id && historyPrefetch.failedTurnIds.has(id))
      const retry = historyPrefetch.retryingTurnId
      const retrying = Boolean(retry && (retry === item.userMessageId || retry === item.forwardUserMessageId))
      return <ConversationGap failed={failed} retrying={retrying} onRetryTurn={historyPrefetch.retryTurn} />
    }
    const group = entry.group
    const entries = conversationEntries.get(group.id)!
    const finalMessage = group.messages.findLast(message => message.role === 'assistant')
    const turnRunning = Boolean(finalMessage && sessionMessageRunning(finalMessage))
    const hasRecommendation = Boolean(!selectMode && latestRecommendationMessageId && finalMessage?.id === latestRecommendationMessageId)
    const turnBatch = finalMessage?.run?.sessionId === task.id && finalMessage?.run?.assistantMessageId === finalMessage.id
      ? finalMessage.run.imageBatch
      : undefined
    const previousImageAspect = turnBatch && turnBatch.frames.some(frame => frame.useLastImage)
      ? findPreviousImageAspect(conversationGroups, group.id, task.id)
      : undefined
    const turnRestartableMessageId = restartableMessageId && group.messages.some(message => message.id === restartableMessageId)
      ? restartableMessageId
      : undefined
    const turnRecoverableMessageId = recoverableMessageId && group.messages.some(message => message.id === recoverableMessageId)
      ? recoverableMessageId
      : undefined
    const turnRestartPresentations = restartPresentations && group.messages.some(message => restartPresentations.has(message.id))
      ? restartPresentations
      : undefined
    const turnActivitySelection = activitySelection && entries.some(({ message, segments }) => segments
      ? segments.some(segment => segment.kind === 'tools' && segment.tools.some(tool => tool.id === activitySelection.toolId))
      : message.tools.some(tool => tool.id === activitySelection.toolId))
      ? activitySelection
      : null
    return (
      <ConversationTurnRow
        reveal={reveal && group.messages.some(message => message.id === reveal.messageId) ? reveal : undefined}
        group={group}
        entries={entries}
        index={index}
        selectMode={selectMode}
        selected={selectedIds.has(group.id)}
        complete={selectableGroupIds.has(group.id)}
        conversationDate={conversationDate}
        active={active}
        taskId={task.id}
        readOnly={Boolean(task.archived)}
        fileContext={turnFileContexts.get(group.id) ?? baseFileContext}
        onFileLink={onFileLink}
        onFileContextMenu={fileLinkMenu.onContextMenu}
        onFileKeyDown={fileLinkMenu.onKeyDown}
        openChange={openMessageChange}
        openArtifacts={openMessageArtifacts}
        openBranch={openBranch}
        onOpenFinalItem={openFinalItem}
        restartFailedTask={restartFailedTask}
        editSettledTurn={editSettledTurn}
        userMessageAction={userMessageAction}
        onForkReply={forkFromReply}
        canAiSuggest={canRequestAiSuggest}
        onRequestAiSuggest={requestAiSuggestForMessage}
        onToggleConversation={toggleConversation}
        restartPresentations={turnRestartPresentations}
        restartableMessageId={turnRestartableMessageId}
        recoverableMessageId={turnRecoverableMessageId}
        canFork={canFork}
        messageActionBusy={controller.messageActionBusy}
        canMutateMessage={canMutateMessage}
        canRetry={canRetry}
        showProcessing={processingFeedback && turnRunning}
        branchCandidates={visibleBranchCandidates}
        recommendationMessageId={hasRecommendation ? latestRecommendationMessageId : null}
        nextStepSnapshot={hasRecommendation ? nextStepSnapshot : undefined}
        recommendationDisabled={hasRecommendation ? recommendationDisabled : false}
        taskModeEnabled={taskModeEnabled}
        onSendRecommendation={sendRecommendation}
        onEditRecommendation={editRecommendation}
        onRetryRecommendation={hasRecommendation ? retryRecommendation : undefined}
        onGenerateManualRecommendation={hasRecommendation ? generateLatestManualRecommendation : undefined}
        activitySelection={turnActivitySelection}
        followupReceipts={followupReceiptsByGroup?.get(group.id)}
        todos={turnTodos.get(group.id)}
        previousImageAspect={previousImageAspect}
        forkParent={forkParent && forkDividerGroupId === group.id ? forkParent : null}
        loadDisplayTurn={controller.loadDisplayTurn}
      />
    )
  }
  const selectionExtensionContext = useMemo(() => ({
    sessionId: task.id,
    workspacePath: controller.workspacePath ?? task.workspacePath ?? null,
    engineReady: controller.ready,
  }), [task.id, controller.workspacePath, task.workspacePath, controller.ready])
  const selectionPluginItems = useExtensionMenuItems('selection.actions', selectionExtensionContext)
  return (
    <SessionRunFeedbackProvider controller={controller} scope={positionKey} pendingCount={pendingEntries.length}>
    <section className={`work-conversation${switching ? ' is-switching' : ''}`} aria-label="协作对话"
      inert={switching || undefined} aria-busy={switching || undefined} data-direct-media-active={directMediaActive || undefined} onKeyDown={event => {
      if (selectMode && event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented && !getTopOverlayId()) {
        event.preventDefault()
        event.stopPropagation()
        toggleSelectMode()
      }
    }}>
      {fileLinkMenu.menu}
      {directMediaActive ? <style>{'[data-direct-media-active="true"] .input-composer__delivery { display: none; }'}</style> : null}
      <PublishedRecoveryNotice state={controller.publishedRecovery} onCancel={controller.cancelPublishedRecovery} onLoadBody={controller.loadPublishedBody} onRetry={controller.retryPublishedRecovery} />
      <MotionPresence show={selectMode}>
        <div className="work-conversation__select-bar" role="toolbar" aria-label="对话选择工具栏">
          <div className="work-conversation__selection-controls">
            <div className="work-conversation__selection-leading">
              <label className="work-conversation__select-all" title="选择或取消全部对话，复制和导出时会准备缺失正文">
                <SelectionCheckbox checked={allSelected} mixed={!allSelected && selectedIds.size > 0}
                  disabled={!conversationCatalog.length} label="全选对话" onChange={toggleAll} />
                <span>全选</span>
              </label>
              <span className={`work-conversation__selection-count${selectedIds.size > 0 ? ' is-active' : ''}`} role="status" aria-live="polite">已选 {selectedIds.size} 轮</span>
            </div>
            <div className="work-conversation__selection-actions">
              <button type="button" className="work-conversation__selection-button" disabled={selectedIds.size === 0 || exportPreparing} onClick={copySelected}><Icon name="copy" size={14} />复制</button>
              <button type="button" className="work-conversation__selection-button" disabled={selectedIds.size === 0 || exportPreparing} onClick={exportSelected}><Icon name="download" size={14} />导出</button>
              <span className="work-conversation__selection-separator" aria-hidden="true" />
              <button type="button" className="work-conversation__selection-button work-conversation__selection-button--done" title="退出选择（Esc）" onClick={toggleSelectMode}>完成</button>
            </div>
          </div>
        </div>
      </MotionPresence>
      {controller.recoveryNotice ? (
        <div className="chat__notice chat__notice--info" role="status" aria-live="polite">
          <span>{controller.recoveryNotice}</span>
          <button type="button" className="chat__toolbar-btn" onClick={controller.dismissRecoveryNotice}>知道了</button>
        </div>
      ) : null}
      <div className="work-conversation__body">
        <div className="work-conversation__top-overlay">
          {switching ? <div className="work-conversation__switching" role="status" aria-live="polite">正在打开会话…</div>
            : controller.reconciling ? <div className="work-conversation__switching" role="status" aria-live="polite">正在同步最新内容…</div>
            : null}
          <SessionConnectionNotice key={`connection:${controller.draftSource}:${task.id}`} ready={controller.ready} sessionId={task.id}
            source={getEngineSource()} connection={controller.historyRecovery}
            active={controller.streaming || ['running', 'waiting'].includes(task.status)}
            error={controller.historyError} onRetry={controller.retryHistory} />
        </div>
        <MotionPresence show={conversationFind.open} asChild>
          <ConversationFindBar
            query={conversationFind.query}
            matchMode={conversationFind.matchMode}
            caseMode={conversationFind.caseMode}
            currentIndex={conversationFind.currentIndex}
            totalCount={conversationFind.totalMatches}
            truncated={conversationFind.truncated}
            scanningRemote={conversationFind.remoteScanning}
            error={conversationFind.error}
            focusRevision={conversationFind.focusRevision}
            onQueryChange={conversationFind.setQuery}
            onCompositionChange={conversationFind.setComposing}
            onToggleCaseSensitive={conversationFind.toggleCaseSensitive}
            onToggleRegex={conversationFind.toggleRegex}
            onPrev={conversationFind.prevMatch}
            onNext={conversationFind.nextMatch}
            onClose={conversationFind.closeFindBar}
          />
        </MotionPresence>
        <MessageNav sessionKey={positionKey} sessionId={task.id} workspaceRoot={task.workspacePath} messages={controller.messages} groups={conversationGroups}
          historyIndex={displayTurns} loadedTurnIds={controller.displayLoadedTurnIds} onLoadTurn={loadDisplayTurn}
          scrollRef={scrollRef} windowRef={turnWindowRef} onLatest={latest} onInspectHistory={pauseReading} onPositioned={rememberNavigationAnchor} />
      <div
        className="work-conversation__scroll"
        ref={scrollRef}
        {...scrollIntent.handlers}
        onScroll={event => {
          scrollIntent.handlers.onScroll?.(event)
          if (event.target === event.currentTarget) {
            scheduleReadingAnchor()
            conversationFind.scheduleHighlightRefresh()
          }
        }}
        onPointerDown={() => conversationFind.dismissJumpHighlightOnPointer()}
        onClickCapture={(event) => inspectActivity(event.target)}
        onKeyDownCapture={(event) => {
          if (event.key === 'Enter' || event.key === ' ') inspectActivity(event.target)
          scrollIntent.handlers.onKeyDownCapture?.(event)
        }}
      >
        <div className="work-conversation__content" data-history-start={0} data-history-end={controller.messages.length}>
          {displayHistoryErrorNotice.visible ? <IssueNotice compact
            issue={presentClientIssue(displayHistoryErrorNotice.value, {
              operation: 'session-history', intent: 'user-read',
              hasContent: controller.messages.length > 0 || Boolean(controller.displayTurns?.length)
            })}
            busy={controller.displayHistoryLoading}
            action={{ label: '重新加载完整记录', onClick: loadDisplayHistory }}
            onDismiss={displayHistoryErrorNotice.dismiss} /> : null}
          {controller.displayHistoryLoading && !controller.messages.length ? <p className="work-history-status" role="status">正在加载完整对话…</p> : null}
          {controller.displayHistoryCompleteness === 'sqlite_compacted' ? <p className="work-history-notice" role="status">此会话的部分早期记录已被旧版存储清理，以下仅显示仍保留的原始对话。</p> : null}
          {historyCompactedNotice.visible ? <div className="work-history-notice" role="status"><span>当前记录经过压缩，正在显示的内容可能不完整。</span><button type="button" className="btn btn--sm" onClick={() => loadDisplayHistory()}>加载完整对话</button><DismissButton disabled={controller.displayHistoryLoading} onDismiss={historyCompactedNotice.dismiss} /></div> : null}
          {(controller.loading || controller.historyRecovery?.phase === 'connecting' && controller.historyRecovery.failures === 0) && !controller.launching && (
            <div className="work-loading">
              <Spinner />
              正在读取任务…
            </div>
          )}
          {!controller.loading && !controller.streaming && !controller.launching && !controller.messages.length &&
            !controller.historyError && !displayHistoryErrorNotice.visible && !controller.displayHistoryLoading && (
            <EmptyState
              icon="chat"
              title={task.archived ? '此会话已归档' : '一起完成这项工作'}
              description={task.archived ? '暂无对话记录。恢复会话后可继续输入。' : '在下方描述目标。执行过程、需要补充的问题和最终结果都会出现在这里。'}
            />
          )}
          <ConversationTurnWindow
            scrollRef={scrollRef}
            handleRef={turnWindowRef}
            sessionKey={positionKey}
            initialHeights={conversationTurnHeights.get(positionKey)}
            onHeightsChange={handleWindowHeightsChange}
            followTail={following && !messageReveal}
            pinTail={taskRunning ? CONVERSATION_WINDOW_PINNED_TAIL : 0}
            onReveal={handleWindowReveal}
            onViewportRange={trackViewport}
            onLayout={handleWindowLayout}
            items={windowItems}
            catalogCount={conversationCatalog.length}
            renderItem={renderWindowTurn}
          />

          {!taskModeEnabled && taskRunning && turnTodos.has('') ? <LegacyTodoProgress todos={turnTodos.get('')!} running={taskRunning} /> : null}
        </div>
      </div>
      <SelectionQuoteBar
        containerRef={scrollRef}
        disabled={task.archived}
        readOnly={Boolean(task.archived)}
        pluginItems={selectionPluginItems}
        extensionContext={selectionExtensionContext}
        onQuote={(quoted) => insertQuoteRef.current?.(quoted)}
        onCopy={(text) => {
          void writeClipboardText(text).then(
            () => toast.success('已复制'),
            () => toast.error('复制失败，请重试')
          )
        }}
        onAsk={(quoted, prompt) => {
          insertQuoteRef.current?.(quoted)
          controllerRef.current.fillRecommendationDraft(prompt)
        }}
        onFind={(query) => conversationFind.openFindWithQuery(query)}
        onSaveNote={(text) => {
          if (createQuickNote(text)) toast.success('已保存为备忘录')
          else toast.error('保存备忘录失败，请重试')
        }}
      />
      <NextStepSuggestionsPopover
        open={Boolean(historySuggestTarget)}
        anchor={historySuggestTarget?.anchor ?? null}
        snapshot={historySuggestSnapshot}
        disabled={recommendationDisabled}
        onClose={() => setHistorySuggestTarget(null)}
        onRegenerate={regenerateHistorySuggest}
        onSend={sendRecommendation}
        onEdit={editRecommendation}
      />
      </div>
      <div className="work-conversation__footer">
        <div className="work-conversation__floating">
          <MotionPresence show={Boolean(selectionNotice)} asChild>
            <div className="chat__toast" role="status">{selectionNoticeShown}</div>
          </MotionPresence>
          <MotionPresence show={showLatest} asChild>
            <button className="work-follow-latest" type="button" disabled={controller.archiveLoading} onClick={latest}>
              <Icon name="chevron-down" size={14} />
              回到最新
            </button>
          </MotionPresence>
        </div>
        {!task.archived && <NextTurnQueuePanel key={`queue:${controller.draftSource}:${task.id}`} scopeKey={`${controller.draftSource}:${task.id}`} draftSource={controller.draftSource} queue={controller.nextTurnQueue} rootFollowup={rootFollowup} />}
        {!task.archived && <DraftStashPanel controller={controller} canEnqueue={Boolean(task.id && !task.archived && controller.ready && controller.historyReady)} />}
        {!task.archived ? (
          <>
            <McpEventStatusStrip state={controller.mcpEventState} onDismissNotice={controller.dismissMcpNotice} />
            {controller.pendingMcpElicitations.length > 0 ? (
              <div className="mcp-elicit-stack">
                {controller.pendingMcpElicitations.map((elicitation) => (
                  <McpElicitationCard
                    key={elicitation.requestId}
                    elicitation={elicitation}
                    disabled={!active || !controller.ready}
                    onRespond={controller.respondMcpElicitation}
                  />
                ))}
              </div>
            ) : null}
          </>
        ) : null}
        {task.archived ? (
          <>
            <SessionRunStatus controller={controller} />
            <div className="work-history-notice" role="status">
              <span>此会话已归档，恢复后可继续对话。</span>
              <button type="button" className="btn btn--sm" onClick={() => controller.archiveTask(task.id, false)}>恢复会话</button>
            </div>
          </>
        ) : (
          <>
            {pendingEntries
              .filter(entry => Boolean(entry.item.sourceChange?.wait))
              .map(entry => (
                <SessionSourceChangeWaitPoller
                  key={entry.id}
                  pending={entry.item}
                  sessionId={task.id}
                  disabled={!active || !canRespond || controller.stopping || controller.currentRun?.status !== 'waiting'}
                  respond={respond}
                  waitForSourceChange={waitForSourceChange}
                  assertPendingResponse={assertPendingResponse}
                />
              ))}
            <ComposerV2
              controller={controller}
              rootFollowup={rootFollowup}
              onNewWorkspace={onNewWorkspace}
              continuation={continuation}
              onContinue={continueTask}
              insertQuoteRef={insertQuoteRef}
              statusTray={showStop =>
                <SessionRunStatus
                  controller={controller}
                  docked
                  visible={showRunTray || showStop}
                  cancellation={showStop}
                  hasPending={pendingEntries.length > 0}
                  pendingCollapsed={pendingCollapsed}
                  pendingControls={
                    pendingEntries.length > 0 ? (
                      <>
                        {pendingEntries.length > 1 ? (
                          <div className="work-run-status__pager" role="group" aria-label="切换待处理请求">
                            {pendingEntries.map((entry, index) => {
                              const selected = index === activePendingIndex
                              const kindLabel = pendingKindLabel(entry.item)
                              return (
                                <button
                                  key={entry.id}
                                  type="button"
                                  className={`work-run-status__pager-item${selected ? ' is-active' : ''}`}
                                  aria-pressed={selected}
                                  aria-label={`${index + 1}/${pendingEntries.length} ${kindLabel}`}
                                  title={`${index + 1}/${pendingEntries.length} ${kindLabel}`}
                                  onClick={() => {
                                    setSelectedPendingId(entry.id)
                                    setPendingCollapsed(false)
                                  }}
                                >
                                  <span aria-hidden="true">{kindLabel}</span>
                                </button>
                              )
                            })}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          className="work-run-status__toggle"
                          aria-expanded={!pendingCollapsed}
                          aria-label={pendingCollapsed ? '展开确认面板' : '收起确认面板'}
                          title={pendingCollapsed ? '展开确认面板' : '收起确认面板以查看对话'}
                          onClick={() => setPendingCollapsed(value => !value)}
                        >
                          {/* 这一行已经压着标题、原因、分段与停止，文字标签会把右侧再撑宽一截，
                              所以只留图标；可访问名与提示仍由 aria-label / title 给出。 */}
                          <Icon name={pendingCollapsed ? 'chevron-up' : 'chevron-down'} size={13} />
                        </button>
                      </>
                    ) : null
                  }
                  pendingPanel={
                    activePendingEntry ? (
                      <SessionPending
                        key={activePendingEntry.id}
                        pending={activePendingEntry.item}
                        sessionId={task.id}
                        active={active}
                        archived={Boolean(task.archived)}
                        ready={controller.ready}
                        historyReady={controller.historyReady}
                        streaming={controller.streaming}
                        stopping={controller.stopping}
                        respond={respond}
                        assertPendingResponse={assertPendingResponse}
                        onCancel={canCancelPending ? () => {
                          pendingDrafts.delete(activePendingEntry.id)
                          setDismissedPendingIds(previous => {
                            if (previous.has(activePendingEntry.id)) return previous
                            const next = new Set(previous)
                            next.add(activePendingEntry.id)
                            return next
                          })
                        } : undefined}
                        docked
                      />
                    ) : null
                  }
                />
              }
              onPreserveReading={() => {
                // A card or composer resize can briefly create a gap before the
                // ResizeObserver catches up. Preserve intent, not that transient gap.
                if (!followRef.current) pauseReading()
              }}
            />
          </>
        )}
      </div>
    </section>
    </SessionRunFeedbackProvider>
  )
}

const ConversationGap = memo(function ConversationGap({ failed, retrying, onRetryTurn }: {
  failed?: string
  retrying: boolean
  onRetryTurn: (userMessageId: string) => Promise<boolean>
}): JSX.Element {
  // A gap is neither a selectable turn nor a stable reading/navigation anchor.
  return <div className={`conversation-turn-placeholder${failed ? ' conversation-turn-placeholder--failed' : ''}`}>
    {failed ? <div className="conversation-turn-placeholder__error" role="status">
      <span>部分历史消息加载失败</span>
      <button type="button" className="conversation-turn-placeholder__retry" disabled={retrying}
        aria-label="重试加载此轮历史消息" onClick={() => void onRetryTurn(failed)}>
        {retrying ? '正在重试…' : '重试'}
      </button>
    </div> : <span>正在读取历史消息…</span>}
  </div>
})

function latestImageAspectFromResult(result?: FinalResult): number | undefined {
  if (!result) return undefined
  for (let i = result.items.length - 1; i >= 0; i--) {
    const item = result.items[i]
    if (item.kind !== 'image' || !item.width || !item.height || item.width <= 0 || item.height <= 0) continue
    const ratio = item.width / item.height
    if (Number.isFinite(ratio)) return Math.min(2.5, Math.max(0.5, ratio))
  }
  return undefined
}

function findPreviousImageAspect(
  groups: readonly SessionConversationGroup[],
  currentGroupId: string,
  taskId: string
): number | undefined {
  const idx = groups.findIndex(item => item.id === currentGroupId)
  if (idx <= 0) return undefined
  for (let i = idx - 1; i >= 0; i--) {
    const assistant = groups[i].messages.findLast(message => message.role === 'assistant')
    if (!assistant) continue
    const result = getMessageFinalResult(assistant, taskId) ?? getPublishedImageFrames(assistant, taskId)
    const ratio = latestImageAspectFromResult(result)
    if (ratio) return ratio
  }
  return undefined
}

const ConversationTurnRow = memo(function ConversationTurnRow({
  reveal,
  group,
  entries,
  index,
  selectMode,
  selected,
  complete,
  conversationDate,
  active,
  taskId,
  readOnly,
  fileContext,
  onFileLink,
  onFileContextMenu,
  onFileKeyDown,
  openChange,
  openArtifacts,
  openBranch,
  onOpenFinalItem,
  restartFailedTask,
  editSettledTurn,
  userMessageAction,
  onForkReply,
  onToggleConversation,
  restartPresentations,
  restartableMessageId,
  recoverableMessageId,
  canFork,
  messageActionBusy,
  canMutateMessage,
  canRetry,
  showProcessing,
  branchCandidates,
  recommendationMessageId,
  nextStepSnapshot,
  recommendationDisabled,
  onSendRecommendation,
  onEditRecommendation,
  onRetryRecommendation,
  canAiSuggest,
  onRequestAiSuggest,
  onGenerateManualRecommendation,
  taskModeEnabled,
  activitySelection,
  followupReceipts,
  todos,
  previousImageAspect,
  forkParent,
  loadDisplayTurn
}: {
  group: SessionConversationGroup
  reveal?: MessageReveal
  entries: readonly SessionConversationEntry[]
  index: number
  selectMode: boolean
  selected: boolean
  complete: boolean
  conversationDate: Date
  active: boolean
  taskId: string
  readOnly: boolean
  fileContext: ChatFileContext
  onFileLink: (event: MouseEvent<HTMLElement>) => void
  onFileContextMenu: (event: MouseEvent<HTMLElement>) => void
  onFileKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  openChange: (change: EngineFileChange) => void
  openArtifacts: (request: ArtifactNavigation) => void
  openBranch: (id: string, reveal?: MessageRevealTarget) => void
  onOpenFinalItem: (result: FinalResult, item: FinalResultItem) => void
  restartFailedTask: SessionController['restartFailedTask']
  editSettledTurn: SessionController['editSettledTurn']
  userMessageAction: SessionController['userMessageAction']
  onForkReply: (taskId: string, anchor: ConversationForkAnchor) => Promise<void>
  onToggleConversation: (id: string) => void
  restartPresentations?: ReadonlyMap<string, SessionTaskRestartPresentation>
  restartableMessageId?: string
  recoverableMessageId?: string
  canFork: boolean
  messageActionBusy: boolean
  canMutateMessage: boolean
  canRetry: boolean
  showProcessing: boolean
  branchCandidates?: readonly SessionTask[]
  recommendationMessageId: string | null
  nextStepSnapshot?: NextStepRecommendationSnapshot
  recommendationDisabled: boolean
  taskModeEnabled: boolean
  onSendRecommendation: (item: NextStepRecommendation) => void
  onEditRecommendation: (item: NextStepRecommendation) => void
  onRetryRecommendation?: () => void
  canAiSuggest: boolean
  onRequestAiSuggest: (messageId: string) => void
  onGenerateManualRecommendation?: () => void
  activitySelection: ActivitySelection | null
  followupReceipts?: readonly RootFollowupDisplay[]
  todos?: EngineTodo[]
  previousImageAspect?: number
  forkParent: NonNullable<ReturnType<typeof resolveForkParent>> | null
  loadDisplayTurn: SessionController['loadDisplayTurn']
}): JSX.Element {
  const finalMessage = group.messages.findLast(message => message.role === 'assistant')
  // Results belong to the settled turn, including when a later turn is running.
  const turnRunning = Boolean(finalMessage && sessionMessageRunning(finalMessage))
  // Supplements share the reply, but regeneration belongs to the
  // original admission. Partial history must not retry a supplement.
  const originalMessage = group.messages.find(message => message.role === 'user' && !message.rootFollowup && !message.collaborationOrigin &&
    (!finalMessage?.run?.userMessageId || message.id === finalMessage.run.userMessageId))
  const finalResult = finalMessage ? getMessageFinalResult(finalMessage, taskId) : undefined
  const visibleResult = finalResult ?? (finalMessage && getPublishedImageFrames(finalMessage, taskId))
  const imageBatch = finalMessage?.run?.sessionId === taskId && finalMessage?.run?.assistantMessageId === finalMessage.id ? finalMessage.run.imageBatch : undefined
  const referenceImageAspect = latestImageAspectFromResult(visibleResult) ?? (imageBatch?.frames.some(frame => frame.useLastImage) ? previousImageAspect : undefined)
  const completedImageCount = visibleResult?.items.filter(item => item.kind === 'image').length ?? 0
  const completedVideoCount = visibleResult?.items.filter(item => streamMediaDeliverableKind(item) === 'video').length ?? 0
  const completedAudioCount = visibleResult?.items.filter(item => streamMediaDeliverableKind(item) === 'audio').length ?? 0
  const hasStreamMedia = completedVideoCount > 0 || completedAudioCount > 0
  const galleryHostsImageBatch = Boolean(imageBatch && completedImageCount > 0 && !hasStreamMedia)
  const turnTools = entries.flatMap(entry => entry.message.role === 'assistant' ? entry.message.tools : [])
  const { videos: videoToolItems, audios: audioToolItems } = extractMediaToolProgress(turnTools)
  const pendingVideoItems = selectPendingMediaItems(videoToolItems, turnRunning)
  const pendingAudioItems = selectPendingMediaItems(audioToolItems, turnRunning)
  const galleryHostsVideoBatch = Boolean(
    pendingVideoItems.length > 0 &&
    completedVideoCount > 0 &&
    completedAudioCount === 0 &&
    completedImageCount === 0
  )
  const showStandaloneVideoProgress = pendingVideoItems.length > 0 && !galleryHostsVideoBatch
  const videoReferenceAspect = videoToolItems.some(item => item.usesReferenceImage) ? (referenceImageAspect ?? previousImageAspect) : undefined
  const processUserMessageId = finalMessage?.run?.userMessageId ?? group.messages.find(message => message.role === 'user')?.id
  const loadProcess = useCallback((page?: number) => processUserMessageId
    ? loadDisplayTurn(processUserMessageId, { fullBodies: page === undefined, processPage: page })
    : Promise.resolve(false), [loadDisplayTurn, processUserMessageId])
  const openTurnDeliverables = useCallback(() => {
    if (finalResult?.items.length) onOpenFinalItem(finalResult, finalResult.items[0])
    else openArtifacts({ sessionId: taskId })
  }, [finalResult, onOpenFinalItem, openArtifacts, taskId])
  const time = formatSessionConversationTime(sessionConversationStartedAt(group), conversationDate)
  const canSelectTurn = selectMode && complete
  return (
    <>
      <section
        data-turn-id={group.id}
        className={`work-conversation-turn${selectMode ? ' is-selectable' : ''}${selectMode && !complete ? ' is-selection-disabled' : ''}${selected ? ' is-selected' : ''}`}
        onClick={canSelectTurn ? (event) => {
          if (shouldToggleTurnOnCardClick(event)) onToggleConversation(group.id)
        } : undefined}
      >
        {time ? <div className="work-conversation-turn__timestamp"><time dateTime={time.dateTime} title={time.title}>{time.label}</time></div> : null}
        <MotionPresence show={selectMode}>
          <header className="work-conversation-turn__header">
            <label className="work-conversation-turn__pick" title={complete ? `选择完整一轮对话（${group.messages.length} 条消息）` : '请先加载完整对话'}>
              <SelectionCheckbox
                checked={selected}
                disabled={!complete}
                onChange={() => onToggleConversation(group.id)}
                label={`选择第 ${index + 1} 轮对话`}
              />
              <span className="work-conversation-turn__label">第 {index + 1} 轮</span>
              <span className="work-conversation-turn__summary" title={sessionConversationSummary(group.messages)}>{sessionConversationSummary(group.messages)}</span>
            </label>
          </header>
        </MotionPresence>
        <OpenTurnDeliverables.Provider value={openTurnDeliverables}>
        {entries.map(({ key, message, segments, fileChanges, processKey }) => {
          const final = message === finalMessage
          const deliverables = final && (imageBatch || visibleResult?.items.length || showStandaloneVideoProgress || pendingAudioItems.length > 0) ? (
            <>
              {visibleResult?.items.length ? (
                <FinalDeliverables
                  result={visibleResult}
                  active={active}
                  live={turnRunning}
                  onOpenItem={onOpenFinalItem}
                  imageBatch={galleryHostsImageBatch ? imageBatch : undefined}
                  imageBatchStartedAt={galleryHostsImageBatch ? finalMessage?.run?.startedAt : undefined}
                  imageBatchReferenceAspect={galleryHostsImageBatch ? referenceImageAspect : undefined}
                  videoToolItems={galleryHostsVideoBatch ? videoToolItems : undefined}
                  pendingVideoItems={galleryHostsVideoBatch ? pendingVideoItems : undefined}
                  videoReferenceAspect={galleryHostsVideoBatch ? videoReferenceAspect : undefined}
                />
              ) : null}
              {imageBatch && !galleryHostsImageBatch ? (
                <ImageBatchProgress
                  batch={imageBatch}
                  referenceAspect={referenceImageAspect}
                  startedAt={finalMessage?.run?.startedAt}
                />
              ) : null}
              {showStandaloneVideoProgress ? (
                <VideoBatchProgress
                  items={completedVideoCount > 0 ? pendingVideoItems : videoToolItems}
                  referenceAspect={videoReferenceAspect}
                />
              ) : null}
              {pendingAudioItems.length > 0 ? (
                <AudioGenerationProgress
                  items={pendingAudioItems}
                  totalCount={audioToolItems.length}
                />
              ) : null}
            </>
          ) : undefined
          return (
            <SessionMessage
              key={key}
              message={message}
              turnSegments={segments}
              turnFileChanges={fileChanges}
              processKey={processKey}
              todos={final && taskModeEnabled ? todos : undefined}
              deliveryResult={message.id === finalResult?.assistantMessageId ? finalResult : undefined}
              usage={final ? usageForTurn(group, finalMessage) : undefined}
              active={active}
              fileContext={fileContext}
              onFileLink={onFileLink}
              onFileContextMenu={onFileContextMenu}
              onFileKeyDown={onFileKeyDown}
              restartFailedTask={restartFailedTask}
              restart={restartPresentations?.get(message.id)}
              canRestart={message.id === restartableMessageId && Boolean(message.run && continuationTarget(message.run))}
              editSettledTurn={editSettledTurn}
              userMessageAction={userMessageAction}
              regenerateMessageId={final && !turnRunning ? originalMessage?.id : undefined}
              offerFork={!selectMode && final && !turnRunning}
              canFork={canFork}
              onForkReply={onForkReply}
              offerAiSuggest={!selectMode && !readOnly && final && !turnRunning && canRequestNextStepSuggestions(message)}
              canAiSuggest={canAiSuggest}
              onRequestAiSuggest={onRequestAiSuggest}
              reveal={reveal}
              showUserActions={!selectMode && (message.role !== 'user' || (complete && !message.rootFollowup && !message.childSenderId && !message.collaborationOrigin))}
              readOnly={readOnly}
              showProcessing={showProcessing && final && turnRunning}
              messageActionBusy={messageActionBusy}
              canMutateMessage={canMutateMessage}
              taskId={taskId}
              canRecover={!readOnly && message.id === recoverableMessageId}
              canRetry={canRetry}
              openChange={openChange}
              openArtifacts={openArtifacts}
              branchCandidates={final ? branchCandidates : undefined}
              onOpenBranch={openBranch}
              onLoadProcess={message.deferredReasoning || message.processWindow ? loadProcess : undefined}
              revealTool={activitySelection && (segments
                ? segments.some(segment => segment.kind === 'tools' && segment.tools.some(tool => tool.id === activitySelection.toolId))
                : message.tools.some(tool => tool.id === activitySelection.toolId)) ? activitySelection : null}
            >
              {deliverables}
            </SessionMessage>
          )
        })}
        </OpenTurnDeliverables.Provider>
        {followupReceipts?.map(item =>
          <RootFollowupReceipt key={item.requestKey} item={item} fileContext={fileContext} onFileLink={onFileLink} />)}
        {!finalMessage && visibleResult?.items.length ? (
          <FinalDeliverables
            result={visibleResult}
            active={active}
            live={turnRunning}
            onOpenItem={onOpenFinalItem}
            imageBatch={galleryHostsImageBatch ? imageBatch : undefined}
            imageBatchReferenceAspect={galleryHostsImageBatch ? referenceImageAspect : undefined}
            videoToolItems={galleryHostsVideoBatch ? videoToolItems : undefined}
            pendingVideoItems={galleryHostsVideoBatch ? pendingVideoItems : undefined}
            videoReferenceAspect={galleryHostsVideoBatch ? videoReferenceAspect : undefined}
          />
        ) : null}
        {!finalMessage && imageBatch && !galleryHostsImageBatch ? (
          <ImageBatchProgress
            batch={imageBatch}
            referenceAspect={referenceImageAspect}
          />
        ) : null}
        {!finalMessage && showStandaloneVideoProgress ? (
          <VideoBatchProgress
            items={completedVideoCount > 0 ? pendingVideoItems : videoToolItems}
            referenceAspect={videoReferenceAspect}
          />
        ) : null}
        {!finalMessage && pendingAudioItems.length > 0 ? (
          <AudioGenerationProgress
            items={pendingAudioItems}
            totalCount={audioToolItems.length}
          />
        ) : null}
        {turnRunning && todos && !taskModeEnabled ? <LegacyTodoProgress todos={todos} running={turnRunning} /> : null}
        {turnRunning && todos && taskModeEnabled && !finalMessage ? <TodoProgress todos={todos} running={turnRunning} /> : null}
        {!selectMode && finalMessage && finalMessage.id === recommendationMessageId && nextStepSnapshot && onRetryRecommendation ? (
          <NextStepRecommendations
            snapshot={nextStepSnapshot}
            disabled={recommendationDisabled}
            onSend={onSendRecommendation}
            onEdit={onEditRecommendation}
            onRetry={onRetryRecommendation}
            onGenerateManual={onGenerateManualRecommendation}
          />
        ) : null}
      </section>
      {forkParent ? (
        <div className="work-fork-divider" role="separator" aria-label={`以上继承自「${forkParent.parentTitle}」，以下为本分支对话`}>
          <span className="work-fork-divider__line" aria-hidden="true" />
          <span className="work-fork-divider__content">
            <Icon name="source-branch" size={13} />
            <span>以上继承自「{forkParent.parentTitle}」{forkParent.parentTask ? '' : '（已删除）'}，以下为本分支对话</span>
            {forkParent.parentTask ? (
              <button
                type="button"
                className="work-fork-divider__link"
                onClick={() => openBranch(forkParent.parentTask!.id, revealTargetForParent(forkParent.origin))}
              >
                查看原会话
              </button>
            ) : null}
          </span>
          <span className="work-fork-divider__line" aria-hidden="true" />
        </div>
      ) : null}
    </>
  )
})

const SessionMessage = memo(function SessionMessage({
  message,
  turnSegments,
  turnFileChanges,
  processKey,
  todos,
  deliveryResult,
  usage,
  active,
  fileContext,
  onFileLink,
  onFileContextMenu,
  onFileKeyDown,
  restartFailedTask,
  restart,
  canRestart,
  editSettledTurn,
  userMessageAction,
  regenerateMessageId,
  offerFork,
  canFork,
  onForkReply,
  offerAiSuggest,
  canAiSuggest,
  onRequestAiSuggest,
  reveal,
  showUserActions,
  readOnly,
  messageActionBusy,
  canMutateMessage,
  taskId,
  canRecover,
  canRetry,
  openChange,
  openArtifacts,
  branchCandidates,
  onOpenBranch,
  showProcessing,
  revealTool,
  onLoadProcess,
  children
}: {
  message: ChatMessage
  turnSegments?: import('./message-timeline').SessionMessageSegment[]
  turnFileChanges?: EngineFileChange[]
  processKey?: string
  todos?: EngineTodo[]
  deliveryResult?: FinalResult
  usage?: TurnUsageInfo
  active: boolean
  fileContext: ChatFileContext
  onFileLink: (event: MouseEvent<HTMLElement>) => void
  onFileContextMenu: (event: MouseEvent<HTMLElement>) => void
  onFileKeyDown: (event: KeyboardEvent<HTMLElement>) => void
  restartFailedTask: SessionController['restartFailedTask']
  restart?: SessionTaskRestartPresentation
  canRestart: boolean
  editSettledTurn: SessionController['editSettledTurn']
  userMessageAction: SessionController['userMessageAction']
  regenerateMessageId?: string
  offerFork: boolean
  canFork: boolean
  onForkReply: (taskId: string, anchor: ConversationForkAnchor) => Promise<void>
  offerAiSuggest: boolean
  canAiSuggest: boolean
  onRequestAiSuggest: (messageId: string) => void
  reveal?: MessageReveal
  showUserActions: boolean
  readOnly: boolean
  messageActionBusy: boolean
  canMutateMessage: boolean
  taskId: string
  canRecover: boolean
  canRetry: boolean
  openChange: (change: EngineFileChange) => void
  openArtifacts: (request: ArtifactNavigation) => void
  branchCandidates?: readonly SessionTask[]
  onOpenBranch: (id: string, reveal?: MessageRevealTarget) => void
  showProcessing: boolean
  revealTool: ActivitySelection | null
  onLoadProcess?: (page?: number) => Promise<boolean>
  children?: ReactNode
}): JSX.Element {
  const branches = branchCandidates ? matchForkChildrenForMessage(branchCandidates, message) : []
  const footer = branches.length ? <ReplyBranchBadge branches={branches} onOpenTask={onOpenBranch} /> : undefined
  const forkAnchor = useMemo(() => offerFork ? buildConversationForkAnchor(message) : null, [offerFork, message])
  const imageTurn = message.run?.requestConfig?.modelKind === 'image'
  const notice = imageTurn && message.run?.status === 'cancelled' ? '已停止生成图片。' : message.error ||
    (imageTurn && message.run?.status === 'interrupted' ? '图片生成已中断。' : undefined)
  const replyMenuItems = useMemo<ContextMenuItem[] | undefined>(() => {
    const items: ContextMenuItem[] = []
    if (forkAnchor) {
      items.push({
        id: 'fork-session',
        label: '分支到新会话',
        title: '从此处创建独立的新会话，继承截至本条回复的对话历史',
        icon: <Icon name="source-branch" size={14} />,
        disabled: !canFork,
        onSelect: () => { void onForkReply(taskId, forkAnchor) }
      })
    }
    if (offerAiSuggest) {
      items.push({
        id: 'ai-suggest',
        label: 'AI 建议',
        title: '基于本轮回复生成后续提问建议',
        icon: <Icon name="sparkles" size={14} />,
        disabled: !canAiSuggest,
        onSelect: () => { onRequestAiSuggest(message.id) }
      })
    }
    return items.length ? items : undefined
  }, [forkAnchor, canFork, onForkReply, taskId, offerAiSuggest, canAiSuggest, onRequestAiSuggest, message.id])
  return (
    <MessageContent
      resizeBlocks={message.role === 'assistant'}
      message={message}
      sessionId={taskId}
      fileContext={fileContext}
      active={active}
      onFileLink={onFileLink}
      onFileContextMenu={onFileContextMenu}
      onFileKeyDown={onFileKeyDown}
      onOpenChange={openChange}
      onOpenArtifacts={openArtifacts}
      reveal={reveal}
      revealTool={revealTool}
      turnSegments={turnSegments}
      turnFileChanges={turnFileChanges}
      processKey={processKey}
      todos={todos}
      onLoadProcess={onLoadProcess}
      deliveryResult={deliveryResult}
      usage={usage ? <TurnUsage {...usage} /> : null}
      footer={footer}
      showProcessing={showProcessing}
      replyActions={showUserActions && !readOnly && regenerateMessageId ? <SessionRegenerateReplyButton taskId={taskId} messageId={regenerateMessageId}
        canMutate={canMutateMessage} busy={messageActionBusy} onAction={userMessageAction} /> : null}
      replyMenuItems={replyMenuItems}
      userActions={showUserActions ? <UserMessageActions taskId={taskId} messageId={message.id} content={message.content}
        workspaceRoot={fileContext.workspaceRoot} attachments={message.attachments}
        readOnly={readOnly} canMutate={canMutateMessage} busy={messageActionBusy} onAction={userMessageAction} /> : null}
    >
      {children}
      {notice || canRestart || restart?.busy ? <ErrorNotice error={notice || '任务已停止'} context={message.run} compact retryInMenu
        editLabel={imageTurn ? '编辑原描述' : undefined}
        resolved={restart?.resolved} busy={restart?.busy} busyLabel={restart?.label}
        recoveryError={restart?.error}
        onRetry={canRetry && (canRestart || restart?.status === 'unconfirmed') ? () => restartFailedTask(taskId, message.id) : undefined}
        retryLabel={restart?.status === 'unconfirmed' ? '核对并继续' : '继续'}
        onEdit={canRecover ? () => editSettledTurn(taskId, message.id) : undefined} /> : null}
      {message.answered && <p className="work-note">已回复：{message.answered}</p>}
    </MessageContent>
  )
})

function ReplyBranchBadge({
  branches,
  onOpenTask
}: {
  branches: readonly SessionTask[]
  onOpenTask: (id: string, reveal?: MessageRevealTarget) => void
}): JSX.Element {
  const [menu, setMenu] = useState<{ x: number; y: number; anchor: HTMLElement } | null>(null)
  const items = useMemo<ContextMenuItem[]>(() => branches.map(branch => ({
    id: `reply-branch:${branch.id}`,
    label: branch.title,
    hint: branch.archived ? '已归档' : undefined,
    icon: <Icon name="source-branch" size={14} />,
    onSelect: () => onOpenTask(branch.id, branch.forkedFrom ? revealTargetForBranch(branch.forkedFrom) : undefined)
  })), [branches, onOpenTask])
  if (branches.length === 1) {
    const branch = branches[0]
    return (
      <div className="work-message__branch-badges" role="group" aria-label="从此回复创建的分支">
        <button
          type="button"
          className="work-message__branch-chip"
          title={`前往分支会话「${branch.title}」`}
          onClick={() => onOpenTask(branch.id, branch.forkedFrom ? revealTargetForBranch(branch.forkedFrom) : undefined)}
        >
          <Icon name="source-branch" size={12} />
          <span>分支：{branch.title}</span>
        </button>
      </div>
    )
  }
  return (
    <div className="work-message__branch-badges" role="group" aria-label="从此回复创建的分支">
      <button
        type="button"
        className="work-message__branch-chip"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu)}
        title={`从此回复创建了 ${branches.length} 个分支，点击选择跳转`}
        onClick={event => {
          if (menu) { setMenu(null); return }
          const anchor = event.currentTarget, rect = anchor.getBoundingClientRect()
          setMenu({ x: rect.left, y: rect.bottom + 4, anchor })
        }}
      >
        <Icon name="source-branch" size={12} />
        <span>已分支出 {branches.length} 个会话</span>
        <Icon name="chevron-down" size={11} />
      </button>
      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          anchor={menu.anchor}
          items={items}
          ariaLabel="此回复的分支会话"
          onClose={() => setMenu(null)}
        />
      ) : null}
    </div>
  )
}

/** Keep automatic source-change wait polling alive even when paged or folded in the dock. */
function SessionSourceChangeWaitPoller({
  pending,
  sessionId,
  disabled,
  respond,
  waitForSourceChange,
  assertPendingResponse
}: {
  pending: PendingInteraction
  sessionId: string
  disabled: boolean
  respond: SessionController['respond']
  waitForSourceChange: SessionController['waitForSourceChange']
  assertPendingResponse: SessionController['assertPendingResponse']
}): null {
  const source = getEngineSource()
  const key = pendingKey(source, sessionId, pending)
  const wait = pending.sourceChange?.wait
  const requestId = pending.requestId
  const runId = pending.runId
  useEffect(() => {
    if (!wait || !requestId || !runId || disabled) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const isCurrent = (): boolean => Boolean(!stopped && !disabled &&
      source === getEngineSource() && isEngineReady() && getSessionState(getEngineStorageKey()).activeTaskId === sessionId)
    const poll = async (): Promise<void> => {
      try {
        const status = await waitForSourceChange({ sessionId, runId, requestId })
        if (status.ready && isCurrent()) {
          assertPendingResponse(requestId, runId)
          await respond(requestId, ['recheck'])
          return
        }
      } catch {
        // The durable engine continuation may already have won the race, or
        // the engine may be restarting. Keep waiting and let the next poll
        // re-read the authoritative pending identity.
      }
      if (!stopped) {
        timer = setTimeout(() => { void poll() }, Math.max(750, wait.pollMs))
      }
    }
    void poll()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }, [key, source, disabled, wait, requestId, runId, sessionId, waitForSourceChange, assertPendingResponse, respond])
  return null
}

function SessionPending({
  pending,
  sessionId,
  active,
  archived,
  ready,
  historyReady,
  streaming,
  stopping,
  respond,
  assertPendingResponse,
  onCancel,
  docked = false
}: {
  pending: PendingInteraction
  sessionId: string
  active: boolean
  archived: boolean
  ready: boolean
  historyReady: boolean
  streaming: boolean
  stopping: boolean
  respond: SessionController['respond']
  assertPendingResponse: SessionController['assertPendingResponse']
  onCancel?: () => void
  docked?: boolean
}): JSX.Element {
  const source = getEngineSource()
  const key = pendingKey(source, sessionId, pending)
  const isPermission = pending.kind === 'permission'
  const [values, setValues] = useState<string[][]>(
    () => pendingDrafts.get(key)?.values ?? pending.groups.map(() => [])
  )
  const [freeText, setFreeText] = useState<string[]>(
    () => pendingDrafts.get(key)?.freeText ?? pending.groups.map(() => '')
  )
  const [submitting, setSubmitting] = useState<'reply' | 'full-access' | null>(null)
  const actionState = resolvePendingCardActionState({
    active,
    archived,
    ready,
    historyReady,
    streaming,
    submitting: submitting !== null,
    pending
  })
  const disabled = !active || !actionState.canRespond
  const scope = useRef<{ current: boolean } | null>(null)
  useLayoutEffect(() => {
    const operation = { current: true }
    scope.current = operation
    return () => { operation.current = false }
  }, [key, disabled, stopping])
  const [error, setError] = useState<ReturnType<typeof presentClientIssue> | null>(null)
  useEffect(() => {
    rememberPendingDraft(key, { values, freeText })
  }, [key, values, freeText])
  const answers = pending.groups.map((_, index) =>
    [...(values[index] ?? []), freeText[index]?.trim()].filter(Boolean).join('、')
  )
  const { blocked, blockedNotice } = actionState
  const reply = async (replyValues: string[], fullAccess = false): Promise<void> => {
    const operation = scope.current
    const isCurrent = (): boolean => Boolean(operation?.current && !disabled &&
      source === getEngineSource() && isEngineReady() && getSessionState(getEngineStorageKey()).activeTaskId === sessionId)
    const requestId = pending.requestId, runId = pending.runId
    // Source-version conflicts are never authorizable through the session
    // full-access switch; only the engine-provided conflict choices may resume.
    if (pendingReplies.has(key) || !isCurrent() || !requestId || !runId || (fullAccess && (!isPermission || pending.sourceChange))) return
    const assertCurrent = (): void => {
      if (!isCurrent()) throw new Error('当前确认请求已结束或变化')
      assertPendingResponse(requestId, runId)
    }
    pendingReplies.add(key)
    setSubmitting(fullAccess ? 'full-access' : 'reply')
    setError(null)
    let modeChanged = false
    try {
      assertCurrent()
      if (fullAccess) {
        await changeSecurityMode(sessionId, 'full-access', assertCurrent)
        modeChanged = true
      }
      // The controller wrapper follows the selected task. Never let a late
      // mode update submit the old approval through a different task's controller.
      if (!isCurrent()) return
      assertCurrent()
      await respond(requestId, replyValues)
    } catch (reason) {
      if (isCurrent() && !pending.sourceChange?.wait) {
        const issue = presentClientIssue(reason, { operation: 'session-run', intent: 'mutation', hasContent: true })
        const status = fullAccess
          ? modeChanged ? '完全访问已开启，但本次操作未能放行' : '切换完全访问失败，尚未提交放行'
          : '回复未提交'
        setError({ ...issue, message: `${status}：${issue.message}` })
      }
    } finally {
      pendingReplies.delete(key)
      if (scope.current?.current) setSubmitting(null)
    }
  }
  const submit = (): void => {
    if (isPermission || answers.some(answer => !answer)) return
    void reply(answers)
  }
  const decline = (): void => {
    if (isPermission) return
    void reply(pending.groups.map(() => '用户拒绝回答'))
  }
  return (
    <form
      className={`work-pending${isPermission ? ' work-pending--permission' : ' work-pending--question'}${docked ? ' work-pending--docked' : ''}`}
      aria-label={isPermission ? '操作确认' : '补充信息'}
      aria-busy={submitting !== null}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      {isPermission ? <PermissionCard pending={pending} blocked={blocked} submitting={submitting} docked={docked} sessionId={sessionId}
        onReply={(values, fullAccess) => { void reply(values, fullAccess) }} /> : (
        <QuestionCard pending={pending} values={values} freeText={freeText} blocked={blocked}
          submitting={submitting !== null} docked={docked}
          onDecline={decline}
          onCancel={onCancel}
          onSelect={(index, value, checked) => setValues(previous => previous.map((list, groupIndex) =>
            groupIndex !== index ? list : pending.groups[index].multiSelect
              ? checked ? [...list, value] : list.filter(item => item !== value)
              : [value]))}
          onText={(index, text) => setFreeText(previous => previous.map((value, groupIndex) =>
            groupIndex === index ? text : value))} />
      )}
      <IssueNotice issue={error} className="work-pending__error" compact busy={submitting !== null} onDismiss={() => setError(null)} />
      {submitting
        ? <span className="work-pending__status" role="status">{submitting === 'full-access' ? '正在切换权限并放行当前操作…' : '正在提交回复…'}</span>
        : blockedNotice
          ? <span className="work-pending__status" role="status">{blockedNotice}</span>
          : null}
    </form>
  )
}
