import { Fragment, type JSX, useLayoutEffect, useEffect, useState, useRef, useCallback, useMemo, type CSSProperties } from 'react'
import type { EngineFileChange } from '@shared/ipc'
import type { CronAutomationRun } from '@shared/automation'
import type { ChatRecoverySnapshot } from '@renderer/core/engine/chat-recovery'
import { toast } from '@renderer/core/toast'
import { parseConversationLink, buildConversationLink } from '@shared/conversation-link'
import { conversationLinkTask } from '../features/conversation/conversation-reference'
import { onOpenConversationRequest } from '../features/conversation/conversation-navigation'
import { useCodeGraphActivation } from '../core/engine/codegraph-activation'
import { getEngineSource, getEngineStorageKey, isEngineReady, sessionStorageKey } from '@renderer/core/engine/source'
import { setBrowserSessionOverride } from '@renderer/core/browser/connection'
import { useWorkbenchClient, waitForSessionPreview } from '@renderer/core/workbench/client'
import { requestSessionPreview } from '@renderer/core/workbench/preview-request'
import { registerCommand, registerCommands } from '@renderer/core/platform/commands'
import { requestOrThrow } from '@renderer/core/engine/client'
import { DEVELOPER_AGENT_ID } from '@renderer/core/engine/agent-catalogue'
import { SidebarAgentMenu } from './SidebarAgentMenu'
import { Icon } from '@renderer/ui/icons'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { IconButton, SectionHeading } from '@renderer/ui/ui-primitives'
import { openAppSettings } from '../features/settings/app-settings-navigation'
import { useSessionController } from '../features/sessions/runtime'
import { SessionReferenceProvider } from '../features/conversation/ReferenceNavigation'
import { ImageConversationProvider } from '../features/conversation/shared/image-conversation'
import { ToolImageGalleryProvider } from '../features/conversation/shared/ToolImageGalleryProvider'
import { TaskActions } from '../features/sessions/TaskActions'
import { SidebarHistory } from '../features/sessions/SidebarHistory'
import {
  requestSessionExportDialog,
  requestSessionImportDialog,
  subscribeSessionPortabilityRequests,
  type SessionPortabilityDialogRequest
} from '../features/sessions/session-portability'
import { requestPeerMeshDrawer, subscribePeerMeshDrawer } from '../features/mesh/peer-mesh-client'
import { type SessionFileRevealRequest } from '../features/workspace/WorkspacePanel'
import { sessionFinalResultCatalog } from '../features/artifacts/final-results'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import type { SessionArtifactSelection } from '../features/artifacts/session-artifacts'
import { UsageMeter } from '../features/conversation/shared/ConversationUsage'
import { useMotionPresence, MotionPresence } from '@renderer/ui/MotionPresence'
import { requestedThinkingMode } from '../features/conversation/shared/session-request-config'
import { subscribeAutomationEditor } from '../features/automations/automation-navigation'
import { flushSessionDrafts, getSessionState, updateSessionState } from '../features/sessions/state'
import { useBrowserState, hideBrowserSurfaces, selectBrowserTab, openBrowser, createBrowserTab, browserAction } from '../features/browser/browser-store'
import { registerBrowserMenuNavigation } from '../features/browser/browser-menu'
import './application.css'
import '../features/conversation/shared/apple-chat-panels.css'
import { useSessionResources, sessionResourceBrowserTabs, selectSessionResource, openPickedSessionFileResource, type WorkspaceFileSelection } from '../features/workspace/resource-store'
import { confirmUnsavedPreviewChanges } from '../features/workspace/unsaved-preview-guard'
import { UnsavedPreviewDialog } from '../features/workspace/UnsavedPreviewDialog'
import { Home } from '../features/sessions/Home'
import { TaskStatus as TaskStatus } from '../features/sessions/TaskStatus'
import { currentAppearance } from '@renderer/core/theme/palette'
import { unreadCompletedTaskCount } from '@shared/taskbar'
import { partitionCommandJobs } from '@renderer/core/engine/command-job-state'
import { type TerminalPanelProps } from '../features/terminal/TerminalPanel'
import { onSessionTerminalRequest } from '../features/terminal/terminal-navigation'
import { type SessionSubagentReveal, onSessionSubagentRequest } from '../features/collaboration/subagent-navigation'
import { sessionSubagentCounts, type SessionSubagentCounts } from '../features/collaboration/subagents'
import { ensureSubagentDirectory, getSubagentRuns, subscribeSubagents } from '@renderer/core/engine/subagent-store'
import { createLocalSession } from '../features/terminal/terminal-store'
import { initialView, type ViewState, VIEW_KEY, type Page, type WorkspaceTab, NAVIGATION } from './navigation'
import { type ActivitySelection, type ConversationRevealRequest, type FinalSelection, type SessionTask, type ArtifactNavigation, filename, useSessionTools } from '../features/sessions/session-presentation'
import { getForkChildren, resolveForkParent, revealTargetForBranch, revealTargetForParent, type MessageRevealTarget } from '../features/sessions/conversation-fork'
import { SessionRootStop } from '../features/conversation/SessionFeedback'
import { Conversation } from '../features/conversation/ConversationView'
import { SessionDivider } from '../ui/PaneDivider'
import { Workspace } from '../features/workspace/WorkspaceView'
import { ResourceTabs } from '../features/workspace/ResourceTabs'
import { CanvasSessionProvider } from '../features/canvas/CanvasSessionProvider'
import { workspaceSurfaceTabs } from '../features/workspace/workspace-tabs'
import { useWorkspaceTabs } from '../features/workspace/useWorkspaceTabs'
import { lazy, useSyncExternalStore, Suspense } from 'react'
import { AgentManager, PluginManager, AutomationsView, EngineMonitorView, Projects, SkillsPage, McpPage } from './pages'
import { ExtensionPage, useExtensionContributions, useExtensionMenuItems, getExtensionNavigationRequest, subscribeExtensionNavigation, getExtensionHostSnapshot, subscribeExtensionHost, publishExtensionEvent } from '@renderer/features/extensions'
import { ActionMenu } from '../ui/ActionMenu'
import { ExtensionsHub, extensionsHubTabToPage, pageToExtensionsHubTab } from '@renderer/features/extensions/ExtensionsHub'
import { getAutomationRun, getAutomationRuntimeStatus, markAutomationNotificationRead } from '@renderer/features/automations/automation-client'
import { isExtensionDestination, extensionIcon } from './navigation'
import { usePublishServiceTrayContext } from '@renderer/features/services/tray-context'
import { usePublishApplicationMenu, type ApplicationMenuState } from './application-menu-state'
import { useSessionTaskActions } from '../features/sessions/useSessionTaskActions'
import { PromptDialog } from '../ui/PromptDialog'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { WorkspacePathDialog } from '../features/workspace/WorkspacePathDialog'
import { readProjectPreferences, patchProjectPreferences, subscribeProjectPreferences, normalizeProjectPath, projectDisplayName, buildProjectGroups } from '../features/projects/project-preferences'
import { confirmDialog } from '../ui/ConfirmDialog'

const EMPTY_MENU_TASK: SessionTask = {
  id: '', title: '', status: 'draft', createdAt: 0, updatedAt: 0, draft: '',
  workspacePath: null, modelId: '', agentId: '', agentLocked: false, attachments: [], sources: []
}
const EMPTY_MENU_ITEMS: ContextMenuItem[] = []

const Browser = lazy(() => import('../features/browser/Browser').then(m => ({ default: m.Browser })))
const LazySessionPortabilityHost = lazy(() =>
  import('../features/sessions/SessionPortabilityHost').then(m => ({ default: m.SessionPortabilityHost }))
)
const LazyPeerMeshDrawer = lazy(() =>
  import('../features/mesh/PeerMeshDrawer').then(m => ({ default: m.PeerMeshDrawer }))
)

function ReplayOnMount({ action }: { action: () => void }): null {
  const ranRef = useRef(false)
  useEffect(() => {
    if (ranRef.current) return
    ranRef.current = true
    action()
  }, [action])
  return null
}

function PeerMeshDrawerHost({ onOpenSession }: { onOpenSession: (sessionId: string) => void }): JSX.Element | null {
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    if (mounted) return
    return subscribePeerMeshDrawer(() => {
      setMounted(true)
    })
  }, [mounted])
  const replay = useCallback(() => { requestPeerMeshDrawer() }, [])
  if (!mounted) return null
  return (
    <Suspense fallback={null}>
      <LazyPeerMeshDrawer onOpenSession={onOpenSession} />
      <ReplayOnMount action={replay} />
    </Suspense>
  )
}

function hasSessionBundleDrag(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  if (dataTransfer.files) {
    for (let i = 0; i < dataTransfer.files.length; i++) {
      if (dataTransfer.files.item(i)?.name.toLowerCase().endsWith('.aether-session')) return true
    }
  }
  if (dataTransfer.items) {
    for (let i = 0; i < dataTransfer.items.length; i++) {
      const item = dataTransfer.items[i]
      if (item.kind === 'file' && item.getAsFile()?.name?.toLowerCase().endsWith('.aether-session')) return true
    }
  }
  return false
}

function SessionPortabilityLazyHost({ onOpenSession }: { onOpenSession: (sessionId: string) => void }): JSX.Element | null {
  const [mounted, setMounted] = useState(false)
  const pendingRequestRef = useRef<SessionPortabilityDialogRequest | null>(null)
  useEffect(() => {
    if (mounted) return
    const disposeReq = subscribeSessionPortabilityRequests(req => {
      pendingRequestRef.current = req
      setMounted(true)
    })
    const onDragEnter = (event: DragEvent): void => {
      if (!hasSessionBundleDrag(event.dataTransfer)) return
      setMounted(true)
    }
    window.addEventListener('dragenter', onDragEnter)
    return () => {
      disposeReq()
      window.removeEventListener('dragenter', onDragEnter)
    }
  }, [mounted])
  const replay = useCallback(() => {
    const req = pendingRequestRef.current
    pendingRequestRef.current = null
    if (!req) return
    if (req.kind === 'export') requestSessionExportDialog(req.sessionId)
    else requestSessionImportDialog(req.file)
  }, [])
  if (!mounted) return null
  return (
    <Suspense fallback={null}>
      <LazySessionPortabilityHost onOpenSession={onOpenSession} />
      <ReplayOnMount action={replay} />
    </Suspense>
  )
}

/** Application assembly owns navigation; domain views retain their own session state. */
export function ApplicationView({ renderSettings }: {
  renderSettings: (controller: ReturnType<typeof useSessionController>) => JSX.Element
}): JSX.Element {
  const onTaskCreatedRef = useRef<(() => void) | null>(null)
  const onTaskCreated = useCallback((): void => { onTaskCreatedRef.current?.() }, [])
  const controller = useSessionController({ onTaskCreated })
  const browser = useBrowserState('work')
  const browserSource = getEngineSource()
  useCodeGraphActivation(browserSource, controller.ready ? controller.workspacePath : null, controller.activeTask?.id)
  useLayoutEffect(() => {
    // The browser bridge must already know Work's task (or persisted home
    // session) when browser_open is the first tool, without a mounted panel.
    setBrowserSessionOverride(controller.securitySessionId, browserSource)
  }, [controller.securitySessionId, browserSource])
  useEffect(() => () => setBrowserSessionOverride(null), [])
  const [storedView, setView] = useState(initialView)
  const task = controller.activeTask
  // Session history is restored asynchronously. Retain the last ready
  // conversation tree during a task switch so a cache miss never paints a
  // blank/loading frame over the user's current transcript.
  const lastReadyConversation = useRef<{
    taskId: string
    source: number
    controller: ReturnType<typeof useSessionController>
  } | null>(null)
  useLayoutEffect(() => {
    if (controller.activeTask && controller.historyReady) {
      lastReadyConversation.current = { taskId: controller.activeTask.id, source: browserSource, controller }
    }
  }, [browserSource, controller])
  const rawConversationSwitching = Boolean(
    task && controller.preserveConversationOnSwitch && controller.ready && !controller.historyReady && !controller.historyError && !controller.error &&
    lastReadyConversation.current && lastReadyConversation.current.source === browserSource &&
    lastReadyConversation.current.taskId !== task.id
  )
  // Keep the previous conversation only across a brief anti-flicker grace window
  // (120ms). If a cold session takes longer, switch immediately into the target
  // session's loading state instead of freezing on the previous transcript.
  const [switchGraceExpiredTaskId, setSwitchGraceExpiredTaskId] = useState<string | null>(null)
  useEffect(() => {
    if (!rawConversationSwitching || !task) {
      setSwitchGraceExpiredTaskId(null)
      return
    }
    const targetTaskId = task.id
    const timer = window.setTimeout(() => {
      setSwitchGraceExpiredTaskId(targetTaskId)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [rawConversationSwitching, task?.id])
  const conversationSwitching = rawConversationSwitching && switchGraceExpiredTaskId !== task?.id
  const conversationController = conversationSwitching
    ? lastReadyConversation.current!.controller
    : controller
  const activityTools = useSessionTools(controller.messages)
  // Tabs are remembered per session, not per workspace directory: two tasks in
  // the same project keep independent open files and destinations.
  const workspaceTabs = useWorkspaceTabs(browserSource, task?.id, 'home')
  const view = useMemo(() => ({ ...storedView, tab: workspaceTabs.tab }), [storedView, workspaceTabs.tab])
  const subagentSessionId = task?.id
  const publishedFixedChildren = controller.publishedFixedChildren
  const readSubagentCountKey = useCallback(() => {
    if (!subagentSessionId) return '0:0'
    const runs = publishedFixedChildren ? [] : getSubagentRuns(subagentSessionId)
    const counts = sessionSubagentCounts(subagentSessionId, activityTools, runs)
    return `${counts.running}:${counts.completed}`
  }, [subagentSessionId, publishedFixedChildren, activityTools])
  const subagentCountKey = useSyncExternalStore(subscribeSubagents, readSubagentCountKey)
  const subagentCounts = useMemo<SessionSubagentCounts>(() => {
    const [runningText, completedText] = subagentCountKey.split(':')
    const running = Number(runningText) || 0
    const completed = Number(completedText) || 0
    return { running, completed, total: running + completed }
  }, [subagentCountKey])
  const hasViewableSubagents = subagentCounts.total > 0
  useEffect(() => {
    if (view.page !== 'home' || !subagentSessionId || task?.status === 'draft' || !controller.ready ||
      !controller.historyReady || publishedFixedChildren || hasViewableSubagents) return
    const discovery = new AbortController()
    void ensureSubagentDirectory(subagentSessionId, discovery.signal).catch(() => {})
    return () => discovery.abort()
  }, [view.page, subagentSessionId, task?.status, controller.ready, controller.historyReady, publishedFixedChildren, hasViewableSubagents, browserSource])
  const selectWorkspaceTab = workspaceTabs.setTab
  const workspaceMotion = useMotionPresence(view.workspace)
  const [workspaceFocusRequest, setWorkspaceFocusRequest] = useState(0)
  const [projectSearchFocusRequest, setProjectSearchFocusRequest] = useState(0)
  const [projectOpenRequest, setProjectOpenRequest] = useState(0)
  const acknowledgeProjectSearchFocus = useCallback(() => setProjectSearchFocusRequest(0), [])
  const acknowledgeProjectOpen = useCallback(() => setProjectOpenRequest(0), [])
  const [artifactSelection, setArtifactSelection] = useState<{ scope: string; id: string | null; file?: WorkspaceFileSelection } | null>(null)
  const [fileRevealRequest, setFileRevealRequest] = useState<SessionFileRevealRequest | null>(null)
  const [terminalReveal, setTerminalReveal] = useState<{ scope: string; request: TerminalPanelProps['reveal'] } | null>(null)
  const terminalRevision = useRef(0)
  const [subagentReveal, setSubagentReveal] = useState<SessionSubagentReveal | null>(null)
  const fileRevealRevision = useRef(0)
  const acknowledgeFileReveal = useCallback((request: SessionFileRevealRequest): void => {
    // A consumed opening must not replay over manual scroll/filter changes
    // when the workspace tab is closed and mounted again later.
    setFileRevealRequest(previous => previous === request ? null : previous)
  }, [])
  const conversationSelectionToggle = useRef<(() => void) | null>(null)
  const conversationFindOpen = useRef<(() => void) | null>(null)
  const [conversationSelectMode, setConversationSelectMode] = useState(false)
  const [activitySelection, setActivitySelection] = useState<ActivitySelection | null>(null)
  const acknowledgeActivityReveal = useCallback((request: ActivitySelection): void => {
    // Completed navigation must not replay when history rows mount again.
    setActivitySelection(previous => previous === request ? null : previous)
  }, [])
  const [messageReveal, setMessageReveal] = useState<ConversationRevealRequest | null>(null)
  const messageRevealRevision = useRef(0)
  const acknowledgeMessageReveal = useCallback((request: ConversationRevealRequest): void => {
    setMessageReveal(previous => previous === request ? null : previous)
  }, [])
  const [branchMenu, setBranchMenu] = useState<{ x: number; y: number; anchor: HTMLElement } | null>(null)
  const [changeSelection, setChangeSelection] = useState<SessionArtifactSelection | null>(null)
  const [finalSelection, setFinalSelection] = useState<FinalSelection | null>(null)
  const [automationRequest, setAutomationRequest] = useState<{ jobId: string; revision: number } | null>(null)
  const automationRequestRevision = useRef(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const [compactNavigation, setCompactNavigation] = useState(window.innerWidth <= 1160)
  const [singlePane, setSinglePane] = useState(window.innerWidth <= 990)
  const [navigationOpen, setNavigationOpen] = useState(false)
  const conversationActive = !singlePane || !view.workspace || view.pane === 'conversation'
  const workspaceOpenScope = useMemo(() => ({ page: view.page, taskId: task?.id, epoch: browserSource,
    source: controller.draftSource, conversationActive }), [view.page, task?.id, browserSource, controller.draftSource, conversationActive])
  type WorkspaceOpenRequest = { id: number; scope: typeof workspaceOpenScope }
  const [workspaceDialog, setWorkspaceDialog] = useState<WorkspaceOpenRequest | null>(null)
  const workspaceOpenScopeRef = useRef<typeof workspaceOpenScope | null>(null)
  const openingWorkspace = useRef<WorkspaceOpenRequest | null>(null)
  const workspaceOpenSequence = useRef(0)
  useLayoutEffect(() => {
    workspaceOpenScopeRef.current = workspaceOpenScope
    return () => { workspaceOpenScopeRef.current = null; openingWorkspace.current = null }
  }, [workspaceOpenScope])
  const set = useCallback((patch: Partial<ViewState>): void => {
    if (patch.tab) selectWorkspaceTab(patch.tab)
    setView(previous => ({ ...previous, ...patch }))
  }, [selectWorkspaceTab])
  onTaskCreatedRef.current = (): void => {
    // New sessions start focused on the conversation instead of inheriting a
    // previously opened workspace drawer from another task.
    setView(previous => (previous.page === 'home' && previous.pane === 'conversation' && !previous.workspace
      ? previous
      : { ...previous, page: 'home', pane: 'conversation', workspace: false }))
  }
  const extensionContext = useMemo(() => ({ sessionId: task?.id, workspacePath: task?.workspacePath, engineReady: controller.ready }), [task?.id, task?.workspacePath, controller.ready])
  const extensions = useExtensionContributions(extensionContext)
  const sessionHeaderPluginItems = useExtensionMenuItems('session.header', extensionContext)
  const previousExtensionContext = useRef<typeof extensionContext | null>(null)
  useEffect(() => {
    if (!extensionContext.engineReady) return
    const previous = previousExtensionContext.current
    if (previous?.sessionId !== extensionContext.sessionId) {
      if (previous?.sessionId) publishExtensionEvent('session.closed', previous)
      if (extensionContext.sessionId) publishExtensionEvent('session.opened', extensionContext)
      if (extensionContext.sessionId) publishExtensionEvent('session.changed', extensionContext, { previousSessionId: previous?.sessionId ?? null })
    }
    previousExtensionContext.current = extensionContext
  }, [extensionContext])
  const extensionHost = useSyncExternalStore(subscribeExtensionHost, getExtensionHostSnapshot)
  const extensionRequest = useSyncExternalStore(subscribeExtensionNavigation, getExtensionNavigationRequest)
  const [extensionTarget, setExtensionTarget] = useState<ReturnType<typeof getExtensionNavigationRequest>>(null)
  const consumedExtensionRequest = useRef('')
  const switchingExtensionRequest = useRef('')
  useEffect(() => {
    if (!extensionRequest) return
    const requestKey = `${extensionRequest.source}:${extensionRequest.revision}`
    if (consumedExtensionRequest.current === requestKey) return
    if (extensionRequest.source !== getEngineSource()) { consumedExtensionRequest.current = requestKey; switchingExtensionRequest.current = ''; return }
    if (extensionRequest.sessionId && !controller.tasks.some(item => item.id === extensionRequest.sessionId)) {
      consumedExtensionRequest.current = requestKey; switchingExtensionRequest.current = ''; setExtensionTarget(null)
      toast.error('此会话已不存在，无法打开插件页面。'); return
    }
    if (extensionRequest.sessionId && extensionRequest.sessionId !== task?.id) {
      if (switchingExtensionRequest.current !== requestKey) {
        switchingExtensionRequest.current = requestKey; setExtensionTarget(null)
        controller.selectTask(extensionRequest.sessionId); set({ page: 'home', pane: 'conversation' })
      }
      return
    }
    // Only consume after the requested session is active. Re-enabling a plugin
    // cannot replay an old request and pull the user out of the manager.
    consumedExtensionRequest.current = requestKey; switchingExtensionRequest.current = ''
    if (extensionRequest.pageId === 'plugins') { setExtensionTarget(null); set({ page: 'plugins' }); return }
    if (!extensions.pages.some(page => page.id === extensionRequest.pageId) || !isExtensionDestination(extensionRequest.pageId)) return
    setExtensionTarget(extensionRequest)
    set({ page: extensionRequest.pageId })
    setNavigationOpen(false)
  }, [extensionRequest, task?.id, controller.tasks, controller.selectTask, extensions.pages, set])
  useEffect(() => {
    if (extensionTarget && (extensionTarget.pageId !== view.page || extensionTarget.source !== browserSource || extensionTarget.sessionId !== task?.id)) setExtensionTarget(null)
  }, [extensionTarget, view.page, browserSource, task?.id])
  useEffect(() => {
    if (isExtensionDestination(view.page) && !extensionHost.loading && !extensions.pages.some(page => page.id === view.page)) set({ page: 'home' })
  }, [view.page, extensionHost.loading, extensions.pages, set])
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const agentTriggerRef = useRef<HTMLButtonElement>(null)
  const agentMenuRef = useRef<HTMLDivElement | null>(null)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreMenuRef = useRef<HTMLDivElement | null>(null)
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!agentMenuOpen) return
    if (!controller.ready || controller.agentLocked) { setAgentMenuOpen(false); return }
    const onPointerDown = (event: MouseEvent): void => {
      if (agentMenuRef.current && !agentMenuRef.current.contains(event.target as Node)) setAgentMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setAgentMenuOpen(false)
        agentTriggerRef.current?.focus()
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [agentMenuOpen, controller.ready, controller.agentLocked])
  useEffect(() => {
    if (!moreMenuOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) setMoreMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setMoreMenuOpen(false)
        moreTriggerRef.current?.focus()
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [moreMenuOpen])
  const moreCapabilities = useMemo(() => NAVIGATION.filter(item => item.group === 'capabilities'), [])
  const moreSystemItems = useMemo(() => NAVIGATION.filter(item => item.group === 'system'), [])
  const activeMoreItem = useMemo(
    () => NAVIGATION.find(item => item.group !== 'work' && item.id === view.page) ?? null,
    [view.page]
  )
  const latestUserMessageId = controller.messages.findLast(message => message.role === 'user')?.id
  const latestDeliveryKey = useMemo(() => sessionFinalResultCatalog(controller.messages, task?.id ?? '').deliveryKey,
    [controller.messages, task?.id])
  useEffect(() => {
    // Follow a new delivery, while text-only follow-ups leave the open file alone.
    setFinalSelection(null)
  }, [browserSource, task?.id, latestDeliveryKey])
  useEffect(() => {
    setChangeSelection(null)
  }, [browserSource, task?.id, latestUserMessageId])
  const fileTreeScope = JSON.stringify([browserSource, task?.id, task?.workspacePath ?? ''])
  // Filter before rendering children: an effect-only reset lets the old path
  // start a read using the newly selected task's session during that commit.
  const scopedArtifact = artifactSelection?.scope === fileTreeScope ? artifactSelection : null
  const selectedArtifact = scopedArtifact?.id ?? null
  const setSelectedArtifact = useCallback((id: string | null, file?: WorkspaceFileSelection): void => {
    setArtifactSelection({ scope: fileTreeScope, id, file })
  }, [fileTreeScope])
  const revealWorkspaceFile = useCallback((path: string): void => {
    setFileRevealRequest({ scope: fileTreeScope, path, revision: ++fileRevealRevision.current })
  }, [fileTreeScope])
  const fileResources = useSessionResources(task?.id ?? '')
  const fileResourceScope = fileTreeScope
  const handledFileReveal = useRef({ scope: fileResourceScope, revision: fileResources.reveal, selected: fileResources.selected })
  const activeTasks = useMemo(() => controller.tasks.filter((item) => !item.archived), [controller.tasks])
  const completedUnreadCount = useMemo(() => unreadCompletedTaskCount(activeTasks), [activeTasks])
  useLayoutEffect(() => {
    // Include the resolved theme so system-mode changes also redraw an existing badge.
    const paint = (): void => { void window.aether.window.setCompletionBadge(completedUnreadCount, currentAppearance()).catch(() => undefined) }
    paint()
    const observer = new MutationObserver(paint)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-appearance'] })
    return () => observer.disconnect()
  }, [completedUnreadCount, browserSource])
  const runningCount = useMemo(() => activeTasks.filter(item => item.status === 'running').length, [activeTasks])
  const waiting = useMemo(() => activeTasks.filter((item) => item.status === 'waiting').length, [activeTasks])

  // #1 防休眠 + #6a 运行中任务误关窗口确认：仅在运行数量变化时同步给主进程，零轮询。
  useEffect(() => {
    void window.aether?.window?.setRunningTaskCount?.(runningCount).catch(() => undefined)
  }, [runningCount])

  // #2 后台审批 / 完成原生桌面通知：仅在已观测会话从 running 跃迁至 done/waiting 时通知，避免初始加载误弹。
  const prevTaskStatusRef = useRef<Map<string, string>>(new Map())
  useEffect(() => {
    const previous = prevTaskStatusRef.current
    const next = new Map<string, string>()
    for (const item of activeTasks) {
      next.set(item.id, item.status)
      const before = previous.get(item.id)
      if (before === 'running' && item.status === 'done') {
        const label = item.title?.trim() || '当前会话'
        void window.aether?.window?.notifyTask?.({
          kind: 'completed',
          sessionId: item.id,
          title: '任务已完成',
          body: label,
          mode: 'unfocused'
        }).catch(() => undefined)
      } else if (before === 'running' && item.status === 'waiting') {
        const label = item.title?.trim() || '当前会话'
        void window.aether?.window?.notifyTask?.({
          kind: 'approval',
          sessionId: item.id,
          title: '任务等待确认',
          body: `${label} 需要你的审批或回复`,
          mode: 'unfocused'
        }).catch(() => undefined)
      }
    }
    prevTaskStatusRef.current = next
  }, [activeTasks])

  const [automationBadgeCount, setAutomationBadgeCount] = useState(0)
  const [automationInboxRequest, setAutomationInboxRequest] = useState(0)
  const openAutomationRunRef = useRef<((run: CronAutomationRun) => Promise<void>) | null>(null)

  useEffect(() => {
    if (!controller.ready) { setAutomationBadgeCount(0); return }
    let alive = true
    const syncStatus = (): void => {
      void getAutomationRuntimeStatus().then(status => {
        if (alive && status) setAutomationBadgeCount(status.unreadNotificationCount + status.waitingRunCount)
      }).catch(() => undefined)
    }
    syncStatus()
    const unsubscribe = window.aether?.engine?.onNotification?.(notification => {
      if (notification.method === 'cron.notification.created' || notification.method === 'cron.run.updated') {
        syncStatus()
      }
      if (notification.method === 'cron.run.updated') {
        const params = notification.params as { sessionId?: unknown; archivedAt?: unknown } | undefined
        const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
        if (sessionId && (typeof params?.archivedAt === 'number' || params?.archivedAt === null)) {
          const storageSource = getEngineStorageKey()
          const targetArchived = typeof params.archivedAt === 'number'
          const nextArchivedAt = targetArchived ? params.archivedAt as number : undefined
          const existing = getSessionState(storageSource).tasks.find(item => item.id === sessionId && item.origin?.kind === 'automation')
          if (existing && Boolean(existing.archived) !== targetArchived) {
            updateSessionState(storageSource, previous => ({
              ...previous,
              tasks: previous.tasks.map(item => item.id === sessionId && item.origin?.kind === 'automation'
                ? { ...item, archived: targetArchived, archivedAt: nextArchivedAt }
                : item)
            }))
          }
        }
      }
    })
    return () => { alive = false; unsubscribe?.() }
  }, [controller.ready, browserSource])

  // 点击原生通知直接回到对应会话（支持挂载自动化新建会话或打开通知箱）。
  useEffect(() => {
    const unsubscribe = window.aether?.window?.onNotificationClicked?.((payload) => {
      if (payload.openAutomationsInbox) {
        setNavigationOpen(false)
        set({ page: 'automations' })
        setAutomationInboxRequest(previous => previous + 1)
        return
      }
      if (payload.automation?.runId) {
        const { runId, notificationId } = payload.automation
        if (notificationId) void markAutomationNotificationRead(notificationId).catch(() => undefined)
        void getAutomationRun(runId)
          .then(run => openAutomationRunRef.current?.(run))
          .catch(() => {
            if (payload.sessionId) {
              controller.selectTask(payload.sessionId)
              set({ page: 'home', pane: 'conversation' })
            }
          })
        return
      }
      if (!payload.sessionId) return
      controller.selectTask(payload.sessionId)
      set({ page: 'home', pane: 'conversation' })
    })
    return () => unsubscribe?.()
  }, [controller.selectTask, set])
  const revealRequestId = browser.revealRequest?.requestId ?? null
  const handledRevealRef = useRef<string | null>(null)
  useEffect(() => {
    // Selection in the unified Files pane is session scoped. Do not carry a
    // synthetic path from the previous task into a newly selected task.
    setSelectedArtifact(null)
    setChangeSelection(null)
    setActivitySelection(null)
    setBranchMenu(null)
    setConversationSelectMode(false)
    setMessageReveal(previous => previous && previous.taskId === task?.id ? previous : null)
  }, [task?.id, browserSource, task?.workspacePath, setSelectedArtifact])
  useEffect(() => {
    // Leaving before the reveal animation finishes cancels that navigation;
    // returning to a completed turn must not revive the old live request.
    if (view.page !== 'home') {
      setActivitySelection(null)
      setMessageReveal(null)
      setBranchMenu(null)
    }
  }, [view.page])
  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(view))
    } catch {
      /* Layout persistence must not block task execution. */
    }
  }, [view])
  useEffect(() => {
    // Opening through shared Markdown links registers a resource without a
    // surface callback. Consume new requests once; returning to a task must
    // not replay its last file opening over the user's selected surface.
    if (handledFileReveal.current.scope !== fileResourceScope) {
      handledFileReveal.current = { scope: fileResourceScope, revision: fileResources.reveal, selected: fileResources.selected }
      return
    }
    if (handledFileReveal.current.revision === fileResources.reveal && handledFileReveal.current.selected === fileResources.selected) return
    const foregroundRequest = handledFileReveal.current.revision !== fileResources.reveal
    handledFileReveal.current = { scope: fileResourceScope, revision: fileResources.reveal, selected: fileResources.selected }
    const file = fileResources.files.find(file => file.id === fileResources.selected)
    if (!task || !file) return
    // Resource tabs and Git previews share one active workspace file. Only
    // authenticated files from this task may move its tree selection.
    if (file.target?.sessionId === task.id && file.target.source === browserSource) {
      setSelectedArtifact(`path:${file.path}`, file.exactPath ? { target: file.target, reveal: file.reveal } : undefined)
      if (foregroundRequest) revealWorkspaceFile(file.path)
    }
    // Renames update resource identities without requesting navigation. Keep
    // the user's tree/history surface while its selected preview follows them.
    if (!foregroundRequest) return
    set({ page: 'home', workspace: true, tab: 'browser', pane: 'workspace' })
  }, [task?.id, browserSource, fileResourceScope, fileResources.reveal, fileResources.selected, fileResources.files, revealWorkspaceFile, setSelectedArtifact, set])
  useEffect(() => {
    // Browser tool requests can arrive while Work's workspace is closed. Open
    // the owning surface before BrowserService waits for fresh native bounds.
    if (!revealRequestId || handledRevealRef.current === revealRequestId) return
    if (task && browser.revealRequest) {
      if (!sessionResourceBrowserTabs(browser.tabs, task.id).some(item => item.tabId === browser.revealRequest?.tabId)) return
      selectSessionResource(task.id, `web:${browser.revealRequest.tabId}`)
    }
    // A request for another task is still pending if the user opens it later.
    handledRevealRef.current = revealRequestId
    // Standalone browsing shares the task's tab identity, not its navigation.
    // Opening a local file must keep the surface the user is already using.
    if (view.page !== 'browser') set(task
      ? { page: 'home', workspace: true, tab: 'browser', pane: 'workspace' }
      : { page: 'browser' })
  }, [revealRequestId, task?.id, view.page, set])
  useEffect(() => {
    const ownsBrowserSurface =
      (view.page === 'browser' || (Boolean(task) &&
        view.page === 'home' && view.workspace && view.tab === 'browser'))
    if (ownsBrowserSurface) return
    let current = true
    void hideBrowserSurfaces(() => current)
    return () => { current = false }
  }, [task?.id, view.page, view.workspace, view.tab, browser.tabs.length])
  useEffect(() => {
    const element = rootRef.current
    if (!element) return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width
      if (width) {
        setCompactNavigation(width <= 1160)
        setSinglePane(width <= 990)
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  // Keep selection reconciliation out of render.  Artifact lists change while the
  // engine is streaming, and calling setState during render produces a warning and
  // can make the workspace flicker when the first artifact arrives.
  useEffect(() => {
    // A markdown link can target a workspace file without a write receipt. Keep
    // that synthetic `path:` selection alive while the session-scoped reader
    // loads it; the normal reconciliation below only applies to receipt IDs.
    if (selectedArtifact?.startsWith('path:')) return
    const hasSelection = controller.artifacts.some((item) => item.id === selectedArtifact)
    const next = controller.artifacts[0]?.id ?? null
    if (hasSelection || selectedArtifact?.startsWith('path:') || next === selectedArtifact) return
    setSelectedArtifact(next)
  }, [controller.artifacts, selectedArtifact, setSelectedArtifact])
  const [sidebarWidth, setSidebarWidthState] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('aether:work-sidebar-width'))
      if (Number.isFinite(saved) && saved >= 180 && saved <= 420) return Math.round(saved)
    } catch { /* ignore storage errors */ }
    return 216
  })
  const sidebarDragRef = useRef<{ startX: number; startWidth: number; next: number; frame: number | null } | null>(null)
  const commitSidebarWidth = useCallback((width: number) => {
    const clamped = Math.min(420, Math.max(180, Math.round(width)))
    setSidebarWidthState(clamped)
    try { window.localStorage.setItem('aether:work-sidebar-width', String(clamped)) } catch { /* ignore storage errors */ }
  }, [])
  useEffect(() => () => {
    const active = sidebarDragRef.current
    if (active?.frame !== null && active?.frame !== undefined) cancelAnimationFrame(active.frame)
    delete document.body.dataset.resizing
  }, [])
  const navigate = useCallback((page: Page): void => {
    const requested = getExtensionNavigationRequest()
    if (requested) consumedExtensionRequest.current = `${requested.source}:${requested.revision}`
    switchingExtensionRequest.current = ''
    setExtensionTarget(null)
    // Returning to home starts a new task but keeps the workspace pane preference:
    // reopening an existing task must not look like the user collapsed it.
    set(page === 'home' ? { page, pane: 'conversation' } : { page })
    setNavigationOpen(false)
    if (page === 'home') controller.showHome()
  }, [set, controller.showHome])
  const openTask = useCallback((id: string, reveal?: MessageRevealTarget): void => {
    const requested = getExtensionNavigationRequest()
    if (requested) consumedExtensionRequest.current = `${requested.source}:${requested.revision}`
    const applySwitch = (): void => {
      switchingExtensionRequest.current = ''
      setExtensionTarget(null)
      setBranchMenu(null)
      const hasReveal = Boolean(reveal && (reveal.messageId || reveal.assistantMessageId || reveal.runId || reveal.turnId))
      setMessageReveal(hasReveal ? { taskId: id, ...reveal, revision: ++messageRevealRevision.current } : null)
      controller.selectTask(id)
      setNavigationOpen(false)
      set({ page: 'home', pane: 'conversation' })
    }
    if (id !== controller.activeTask?.id) {
      void confirmUnsavedPreviewChanges('switch-session').then(proceed => { if (proceed) applySwitch() })
      return
    }
    applySwitch()
  }, [set, controller.selectTask, controller.activeTask?.id])
  useLayoutEffect(() => {
    const request = controller.draftFocusRequest
    if (request && request.source === getEngineStorageKey() && request.taskId === (controller.activeTask?.id ?? null))
      set({ page: 'home', pane: 'conversation' })
  }, [controller.draftFocusRequest, controller.activeTask?.id, set])
  const openConversation = useCallback((url: string): void => {
    try {
      const link = parseConversationLink(url)
      if (!link) throw new Error('会话链接格式不正确。')
      const target = conversationLinkTask(link)
      openTask(target.id)
    } catch (error) { toast.error(error instanceof Error ? error.message : '无法打开引用会话。') }
  }, [openTask])
  useEffect(() => onOpenConversationRequest(openConversation), [openConversation])
  useEffect(() => {
    if (!controller.ready) return
    let draining = false
    let requested = false
    const drain = async (): Promise<void> => {
      if (draining) { requested = true; return }
      draining = true
      const epoch = getEngineSource()
      try {
        do {
          requested = false
          const links = await window.aether.conversationLinks.takePending()
          if (epoch !== getEngineSource()) {
            if (links.length) toast.info('连接已变化，请重新打开会话链接。')
            return
          }
          for (const link of links) openConversation(buildConversationLink(link))
        } while (requested)
      } catch (error) { toast.error(error instanceof Error ? error.message : '无法打开会话链接。') }
      finally { draining = false }
    }
    // Subscribe before draining so cold-start and already-running app links share one inbox.
    const off = window.aether.conversationLinks.onAvailable(() => { void drain() })
    void drain()
    return off
  }, [controller.ready, openConversation])
  const newTask = useCallback((): void => {
    controller.showHome()
    setNavigationOpen(false)
    // Home hides the workspace on its own; keep its open/closed preference so
    // switching back to an existing task restores the previously open file pane.
    set({ page: 'home', pane: 'conversation' })
  }, [set, controller.showHome])
  const revealWorkspaceTask = useCallback((id: string, origin: typeof workspaceOpenScope): void => {
    if (origin.epoch !== getEngineSource() || origin.source !== getEngineStorageKey() ||
      workspaceOpenScopeRef.current?.page !== origin.page || getSessionState(origin.source).activeTaskId !== id) return
    setNavigationOpen(false)
    set({ page: 'home', pane: 'conversation', workspace: false })
  }, [set])
  const newProjectTask = useCallback(async (path: string): Promise<void> => {
    const scope = workspaceOpenScopeRef.current
    if (!scope) return
    const id = await controller.createProjectTask(path, () => workspaceOpenScopeRef.current === scope)
    if (!id) throw new Error('暂时无法新建会话，请稍后重试。')
    revealWorkspaceTask(id, scope)
  }, [controller.createProjectTask, revealWorkspaceTask])
  const confirmWorkspaceOpen = useCallback(async (request: WorkspaceOpenRequest, path: string): Promise<void> => {
    const current = (): boolean => openingWorkspace.current === request && workspaceOpenScopeRef.current === request.scope
    if (!current()) return
    const id = await controller.createWorkspaceTask(path, current)
    if (!id) throw new Error('暂时无法新建会话，请稍后重试。')
    revealWorkspaceTask(id, request.scope)
  }, [controller.createWorkspaceTask, revealWorkspaceTask])
  const openNewWorkspace = useCallback((): void => {
    const scope = workspaceOpenScopeRef.current
    if (!scope || scope.page !== 'home' || !scope.taskId || !scope.conversationActive ||
      (!controller.remote && openingWorkspace.current) || !isEngineReady() ||
      scope.epoch !== getEngineSource() || scope.source !== getEngineStorageKey()) return
    const request = { id: ++workspaceOpenSequence.current, scope }
    openingWorkspace.current = request
    if (controller.remote) { setWorkspaceDialog(request); return }
    void (async () => {
      const path = await pickFolder()
      if (path) await confirmWorkspaceOpen(request, path)
    })().catch((cause: unknown) => {
      if (openingWorkspace.current === request && scope.epoch === getEngineSource())
        toast.error(cause instanceof Error ? cause.message : '未能打开工作区，请重试。')
    }).finally(() => {
      if (openingWorkspace.current === request) openingWorkspace.current = null
    })
  }, [confirmWorkspaceOpen, controller.remote])
  useEffect(() => subscribeAutomationEditor(jobId => {
    setAutomationRequest({ jobId, revision: ++automationRequestRevision.current })
    setNavigationOpen(false)
    set({ page: 'automations' })
  }), [set])
  useEffect(() => {
    // A card opens a single draft; revisiting the management page must not replay it.
    if (view.page !== 'automations') setAutomationRequest(null)
  }, [view.page])
  const openAutomationRun = useCallback(async (run: CronAutomationRun): Promise<void> => {
    const source = getEngineSource()
    const storageSource = getEngineStorageKey()
    const snapshot = await requestOrThrow<ChatRecoverySnapshot>({ method: 'GET', path: '/chat/snapshot', query: { sessionId: run.sessionId } })
    if (source !== getEngineSource()) throw new Error('引擎连接已变化，请重新打开运行记录。')
    if (snapshot.schemaVersion !== 1 || snapshot.sessionId !== run.sessionId) throw new Error('运行会话返回了不匹配的历史。')
    const root = snapshot.run ?? snapshot.runs.at(-1)
    if (!root || root.sessionId !== run.sessionId) throw new Error('当前运行尚未建立可查看的会话。')
    flushSessionDrafts(storageSource)
    if (!getSessionState(storageSource).tasks.some(item => item.id === run.sessionId)) {
      const status: SessionTask['status'] = root.status === 'running' ? 'running' : root.status === 'waiting' ? 'waiting'
        : root.status === 'succeeded' ? 'done' : root.status === 'failed' ? 'error' : root.status === 'cancelled' ? 'stopped' : 'interrupted'
      updateSessionState(storageSource, previous => ({ ...previous, tasks: [{ id: run.sessionId, title: run.snapshot.name, draft: '', status,
        createdAt: root.createdAt, updatedAt: root.updatedAt, workspacePath: root.workspacePaths?.[0] ?? null,
        modelId: root.modelId || run.snapshot.effectiveModelId || '', agentId: run.snapshot.effectiveAgentId || run.snapshot.agentId,
        agentLocked: true, attachments: [], sources: [], origin: { kind: 'automation', jobId: run.jobId, runId: run.id } }, ...previous.tasks] }))
    }
    controller.selectTask(run.sessionId)
    setNavigationOpen(false)
    set({ page: 'home', pane: 'conversation' })
  }, [set, controller.selectTask])
  openAutomationRunRef.current = openAutomationRun
  const openWorkspace = useCallback((tab: WorkspaceTab): void =>
    set({ workspace: true, tab, pane: 'workspace' }), [set])
  // The workspace card is a destination switcher. Opening its 成果 entry
  // should return to the stable overview instead of replaying a stale file
  // review selection from a previous turn.
  const openWorkspaceOverview = useCallback((tab: WorkspaceTab): void => {
    if (tab === 'files') {
      setFinalSelection(null)
      setChangeSelection(null)
    }
    openWorkspace(tab)
  }, [openWorkspace])
  const openCanvas = useCallback(() => set({ page: 'home', workspace: true, tab: 'canvas', pane: 'workspace' }), [set])
  const showCanvasDraft = useCallback(() => set({ pane: 'conversation' }), [set])
  const openSubagents = useCallback((): void => {
    if (!task) return
    openWorkspace('subagents')
    set({ page: 'home', workspace: true, pane: 'workspace' })
  }, [task?.id, openWorkspace, set])
  const openGit = useCallback((): void => {
    if (!task) return
    openWorkspace('git')
    set({ page: 'home', workspace: true, pane: 'workspace' })
  }, [task?.id, openWorkspace, set])
  useEffect(() => onSessionSubagentRequest(request => {
    if (request.source !== getEngineSource() || request.sessionId !== task?.id) return
    setSubagentReveal(request)
    openWorkspace('subagents')
  }), [task?.id, openWorkspace])
  const commandJobsRef = useRef(controller.commandJobs)
  commandJobsRef.current = controller.commandJobs
  const openRunningTerminal = useCallback((jobId?: string): void => {
    if (!task) return
    const services = partitionCommandJobs(commandJobsRef.current, task.id)
    setTerminalReveal({ scope: JSON.stringify([browserSource, task.id]), request: {
      jobId: jobId ?? services.running[0]?.jobId ?? services.history[0]?.jobId ?? null,
      revision: ++terminalRevision.current
    } })
    set({ page: 'home', workspace: true, tab: 'terminal', pane: 'workspace' })
    setNavigationOpen(false)
  }, [task?.id, browserSource, set])
  // The home composer owns a real session too. Publishing that identity keeps
  // its running work visible in the global activity tray even before it is
  // promoted into a project task.
  usePublishServiceTrayContext({ source: browserSource, sessionId: task?.id ?? controller.securitySessionId,
    workspacePath: task?.workspacePath ?? controller.workspacePath ?? null,
    jobs: controller.commandJobs, tools: activityTools,
    onOpenTerminal: task ? openRunningTerminal : undefined,
    onOpenSubagents: task ? openSubagents : undefined,
    onOpenGit: task ? openGit : undefined })
  const [menuDialogs, setMenuDialogs] = useState<'conversation-link' | 'rename-task' | null>(null)
  const [agentNewRequest, setAgentNewRequest] = useState(0)
  const [automationNewRequest, setAutomationNewRequest] = useState(0)
  const [pluginMenuRequest, setPluginMenuRequest] = useState<{ kind: 'new-plugin' | 'import-plugin' | 'plugin-development'; revision: number } | null>(null)
  const toggleWorkspace = useCallback((): void => {
    if (!task) return
    set(view.page === 'home' && view.workspace
      ? { workspace: false, pane: 'conversation' }
      : { page: 'home', workspace: true, tab: 'home', pane: 'workspace' })
  }, [task, view.page, view.workspace, set])
  useEffect(() => registerBrowserMenuNavigation(async action => {
    if (task) set({ page: 'home', workspace: true, tab: 'browser', pane: 'workspace' })
    else navigate('browser')
    setNavigationOpen(false)
    if (action === 'open') await openBrowser()
    else browserAction(() => createBrowserTab())
  }), [task?.id, navigate, set])
  const menuCommandsRef = useRef<Record<string, () => void | Promise<void>>>({})
  menuCommandsRef.current = {
    'aether.workspace.openLocal': async () => {
      if (!task) return
      const source = getEngineSource()
      const picked = await window.aether.fs.pickFile()
      if (!picked) return
      let opened = false
      try {
        const current = getSessionState(getEngineStorageKey())
        if (source !== getEngineSource() || current.activeTaskId !== task.id || !current.tasks.some(item => item.id === task.id)) return
        openPickedSessionFileResource(picked, task.id)
        opened = true
        set({ page: 'home', workspace: true, tab: 'browser', pane: 'workspace' })
      } finally {
        if (!opened) await window.aether.fs.releasePickedFile(picked.token).catch(error => console.warn('无法释放本机文件引用', error))
      }
    },
    'aether.workspace.reveal': () => openWorkspaceHome(),
    'aether.workspace.home': () => openWorkspaceHome(),
    'aether.workspace.toggle': toggleWorkspace,
    'aether.workspace.conversation': () => set({ page: 'home', pane: 'conversation' }),
    'aether.workspace.files': () => openWorkspace('workspace'),
    'aether.workspace.canvas': openCanvas,
    'aether.workspace.deliverables': () => openWorkspaceOverview('files'),
    'aether.workspace.changes': () => { if (task) openSessionArtifacts({ sessionId: task.id }) },
    'aether.workspace.sources': () => openWorkspace('sources'),
    'aether.workspace.subagents': openSubagents,
    'aether.git.open': openGit,
    'aether.agents.new': () => { navigate('agents'); setAgentNewRequest(value => value + 1) },
    'aether.automations.new': () => { navigate('automations'); setAutomationNewRequest(value => value + 1) },
    'aether.plugins.new': () => { navigate('plugins'); setPluginMenuRequest(previous => ({ kind: 'new-plugin', revision: (previous?.revision ?? 0) + 1 })) },
    'aether.plugins.import': () => { navigate('plugins'); setPluginMenuRequest(previous => ({ kind: 'import-plugin', revision: (previous?.revision ?? 0) + 1 })) },
    'aether.plugins.development': () => { navigate('plugins'); setPluginMenuRequest(previous => ({ kind: 'plugin-development', revision: (previous?.revision ?? 0) + 1 })) }
  }
  useEffect(() => {
    const titles: Record<string, string> = {
      'aether.workspace.openLocal': '打开本机文件（只读预览）…',
      'aether.workspace.reveal': '显示工作区',
      'aether.workspace.home': '首页',
      'aether.workspace.toggle': '显示 / 收起当前任务工作区',
      'aether.workspace.conversation': '协作对话',
      'aether.workspace.files': '文件',
      'aether.workspace.canvas': 'AI 画布',
      'aether.workspace.deliverables': '成果',
      'aether.workspace.changes': '文件改动',
      'aether.workspace.sources': '附件',
      'aether.workspace.subagents': '子代理',
      'aether.git.open': '打开源代码管理',
      'aether.agents.new': '新建 Agent…',
      'aether.automations.new': '新建自动化…',
      'aether.plugins.new': '新建插件…',
      'aether.plugins.import': '导入插件…',
      'aether.plugins.development': '插件开发',
      'aether.task.openLink': '从会话链接打开…',
      'aether.task.export': '导出当前任务（JSON）…'
    }
    return registerCommands(Object.keys(titles).map(id => ({
    id, title: titles[id]!, category: '工作区',
    enabled: () => id.startsWith('aether.workspace.') ? Boolean(task) && (id !== 'aether.workspace.conversation' || view.page === 'home') &&
      (id !== 'aether.workspace.sources' || Boolean(task?.sources.length)) &&
      (!['aether.workspace.deliverables', 'aether.workspace.changes'].includes(id) || controller.artifacts.length > 0) &&
      (id !== 'aether.workspace.subagents' || hasViewableSubagents) :
      id === 'aether.task.openLink' ? true : id.startsWith('aether.git.') ? Boolean(task) : controller.ready,
    run: () => menuCommandsRef.current[id]?.()
    })))
  }, [Boolean(task), view.page, controller.ready, task?.sources.length, controller.artifacts.length, hasViewableSubagents])
  const openRenameTaskDialog = useCallback(() => setMenuDialogs('rename-task'), [])
  const taskMenuActions = useSessionTaskActions(task ?? EMPTY_MENU_TASK, controller, {
    showStop: true,
    onRename: openRenameTaskDialog,
    forkIndex: controller.forkIndex,
    onOpenTask: openTask
  })
  const activeForkParent = useMemo(() => task ? resolveForkParent(task, controller.forkIndex) : null, [task, controller.forkIndex])
  const activeForkChildren = useMemo(() => task ? getForkChildren(task.id, controller.forkIndex) : [], [task, controller.forkIndex])
  const activeBranchMenuItems = useMemo<ContextMenuItem[]>(() => activeForkChildren.map(child => ({
    id: `header-branch:${child.id}`,
    label: child.title,
    hint: child.archived ? '已归档' : undefined,
    icon: <Icon name="source-branch" size={14} />,
    onSelect: () => openTask(child.id, child.forkedFrom ? revealTargetForBranch(child.forkedFrom) : undefined)
  })), [activeForkChildren, openTask])
  menuCommandsRef.current['aether.task.openLink'] = () => setMenuDialogs('conversation-link')
  menuCommandsRef.current['aether.task.export'] = () => { taskMenuActions.items.find(item => item.id === 'export')?.onSelect() }
  const projectPreferencesKey = sessionStorageKey('aether.work.projects.v1', getEngineStorageKey())
  const subscribePreferences = useCallback(
    (listener: () => void) => subscribeProjectPreferences(projectPreferencesKey, listener),
    [projectPreferencesKey]
  )
  const getProjectPreferences = useCallback(
    () => readProjectPreferences(projectPreferencesKey),
    [projectPreferencesKey]
  )
  const projectPreferences = useSyncExternalStore(subscribePreferences, getProjectPreferences)
  const project = useMemo(() => {
    const projectPath = task?.workspacePath ? normalizeProjectPath(task.workspacePath) : projectPreferences.selectedPath
    if (!projectPath) return null
    return buildProjectGroups(controller.tasks, projectPreferences, 'all', { includeRegistered: true }).find(item => item.path === projectPath) ?? (task?.workspacePath ? {
      path: projectPath, name: projectDisplayName(projectPath, projectPreferences), tasks: [], updatedAt: task.updatedAt,
      pinned: projectPreferences.pinnedPaths.includes(projectPath), archived: projectPreferences.archivedPaths.includes(projectPath)
    } : null)
  }, [task?.workspacePath, task?.updatedAt, controller.tasks, projectPreferences])
  const projects = useMemo(
    () => buildProjectGroups(controller.tasks, projectPreferences, 'current', { includeRegistered: true }),
    [controller.tasks, projectPreferences]
  )
  // 标题栏只选择要查看的项目；进入任务仍由项目页的显式操作决定。
  const openProject = useCallback((path: string): void => {
    patchProjectPreferences(projectPreferencesKey, { selectedPath: normalizeProjectPath(path), selectedCollection: 'projects' })
    setProjectOpenRequest(request => request + 1)
    navigate('projects')
  }, [projectPreferencesKey, navigate])
  const updateProjectPreference = useCallback(async (change: { pinned?: boolean; archived?: boolean }): Promise<void> => {
    if (!project || change.archived === true && !await confirmDialog({
      title: '归档项目',
      body: `归档“${project.name}”后，可在“已归档”中查看和恢复。已有任务与磁盘文件会保留，正在进行的任务不受影响。`,
      confirmText: '归档'
    })) return
    const current = readProjectPreferences(projectPreferencesKey)
    patchProjectPreferences(projectPreferencesKey, {
      pinnedPaths: change.pinned === undefined ? undefined : change.pinned
        ? [...new Set([...current.pinnedPaths, project.path])]
        : current.pinnedPaths.filter(path => path !== project.path),
      archivedPaths: change.archived === undefined ? undefined : change.archived
        ? [...new Set([...current.archivedPaths, project.path])]
        : current.archivedPaths.filter(path => path !== project.path)
    })
    if (change.archived !== undefined) toast.success(change.archived ? '已归档项目' : '已恢复项目')
  }, [project, projectPreferencesKey])
  const menuHandlersLiveRef = useRef({
    navigate,
    newTask,
    openTask,
    openConversation,
    newProjectTask,
    openWorkspace,
    openWorkspaceOverview,
    set,
    compactNavigation,
    navigationOpen,
    collapsed: view.collapsed,
    updateProjectPreference
  })
  menuHandlersLiveRef.current = {
    navigate,
    newTask,
    openTask,
    openConversation,
    newProjectTask,
    openWorkspace,
    openWorkspaceOverview,
    set,
    compactNavigation,
    navigationOpen,
    collapsed: view.collapsed,
    updateProjectPreference
  }
  const menuHandlers = useMemo(() => ({
    onPage: (page: Page) => menuHandlersLiveRef.current.navigate(page),
    onNewTask: () => menuHandlersLiveRef.current.newTask(),
    onOpenTask: (id: string) => menuHandlersLiveRef.current.openTask(id),
    onOpenConversation: (url: string) => menuHandlersLiveRef.current.openConversation(url),
    onNewProjectTask: (path: string) => {
      void menuHandlersLiveRef.current.newProjectTask(path).catch((cause: unknown) => {
        toast.error(cause instanceof Error ? cause.message : '暂时无法新建会话，请稍后重试。')
      })
    },
    onWorkspace: (tab: WorkspaceTab) => menuHandlersLiveRef.current.openWorkspace(tab),
    onWorkspaceOverview: (tab: WorkspaceTab) => menuHandlersLiveRef.current.openWorkspaceOverview(tab),
    onConversation: () => menuHandlersLiveRef.current.set({ page: 'home', pane: 'conversation' }),
    onToggleNavigation: () => {
      const latest = menuHandlersLiveRef.current
      if (latest.compactNavigation) setNavigationOpen(!latest.navigationOpen)
      else latest.set({ collapsed: !latest.collapsed })
    },
    onSelectConversation: () => conversationSelectionToggle.current?.(),
    onProjectSearch: () => {
      setProjectSearchFocusRequest(request => request + 1)
      menuHandlersLiveRef.current.navigate('projects')
    },
    onShowArchivedTasks: () => {
      const latest = menuHandlersLiveRef.current
      latest.navigate('home')
      latest.newTask()
      if (latest.compactNavigation) setNavigationOpen(true)
      requestAnimationFrame(() => document.querySelectorAll<HTMLButtonElement>('[aria-label="任务列表"] [role="tab"]')[2]?.click())
    },
    onShowArchivedProjects: () => {
      menuHandlersLiveRef.current.navigate('projects')
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[aria-label="已归档"]')?.click())
    },
    onProjectPreference: (change: { pinned?: boolean; archived?: boolean }) => menuHandlersLiveRef.current.updateProjectPreference(change),
    onOpenLocalFile: () => menuCommandsRef.current['aether.workspace.openLocal']()
  }), [])
  const hasSources = Boolean(task?.sources.length)
  const hasArtifacts = controller.artifacts.length > 0
  const hasSubagents = hasViewableSubagents
  const hasTerminals = view.workspace && view.tab === 'terminal'
  const menuTaskActions = task ? taskMenuActions.items : EMPTY_MENU_ITEMS
  const menuValue = useMemo<ApplicationMenuState>(() => ({
    page: view.page,
    workspace: view.workspace,
    pane: view.pane,
    task: task ?? null,
    hasSources,
    hasArtifacts,
    hasSubagents,
    hasTerminals,
    conversationSelected: conversationSelectMode,
    tasks: controller.tasks,
    taskActions: menuTaskActions,
    project,
    projects,
    onOpenProject: openProject,
    ...menuHandlers
  }), [
    view.page,
    view.workspace,
    view.pane,
    task,
    hasSources,
    hasArtifacts,
    hasSubagents,
    hasTerminals,
    conversationSelectMode,
    controller.tasks,
    menuTaskActions,
    project,
    projects,
    openProject,
    menuHandlers
  ])
  usePublishApplicationMenu(menuValue)
  const menuDialogsHost = <>
    {menuDialogs === 'conversation-link' ? <PromptDialog title="从会话链接打开" label="会话链接" confirmLabel="打开"
      onConfirm={value => { openConversation(value); setMenuDialogs(null) }} onClose={() => setMenuDialogs(null)} /> : null}
    {menuDialogs === 'rename-task' && task ? <PromptDialog title="重命名任务" label="任务名称" initialValue={task.title}
      onConfirm={value => { controller.renameTask(task.id, value); setMenuDialogs(null) }} onClose={() => setMenuDialogs(null)} /> : null}
    {task ? taskMenuActions.dialogs : null}
  </>
  useEffect(() => onSessionTerminalRequest(action => {
    if (!task) { toast.info('请先打开一个任务，再使用终端'); return }
    if (action === 'toggle' && view.page === 'home' && view.workspace && view.tab === 'terminal' && view.pane === 'workspace') {
      set({ workspace: false, pane: 'conversation' })
      return
    }
    // Start explicitly before mounting the view so its empty-state auto-create
    // cannot race the command palette's request for a new terminal.
    if (action === 'new') void createLocalSession(task.workspacePath ?? undefined, task.id)
    setTerminalReveal({ scope: JSON.stringify([browserSource, task.id]), request: {
      jobId: null, view: 'terminal', revision: ++terminalRevision.current
    } })
    set({ page: 'home', workspace: true, tab: 'terminal', pane: 'workspace' })
  }), [task?.id, task?.workspacePath, browserSource, view.page, view.workspace, view.tab, view.pane, set])
  const openSessionArtifacts = useCallback((request: ArtifactNavigation): void => {
    if (!task || request.sessionId !== task.id) return
    setFinalSelection(null)
    setChangeSelection(previous => ({ ...request, revision: (previous?.revision ?? 0) + 1 }))
    openWorkspace('files')
  }, [task?.id, openWorkspace])
  const openFinalItem = useCallback((result: FinalResult, item: FinalResultItem): void => {
    if (!task || result.sessionId !== task.id || !result.items.some(candidate => candidate.id === item.id)) return
    setChangeSelection(null)
    setFinalSelection(previous => ({ sessionId: result.sessionId, runId: result.runId, itemId: item.id, revision: (previous?.revision ?? 0) + 1 }))
    openWorkspace('files')
  }, [task?.id, openWorkspace])
  const restoreArtifact = useCallback((id: string, file: WorkspaceFileSelection): void => {
    if (!task || file.target.sessionId !== task.id || file.target.source !== browserSource) return
    if (!id.startsWith('path:')) return
    setArtifactSelection(previous => {
      if (previous?.scope === fileTreeScope && previous.id?.startsWith('path:')) return previous
      return { scope: fileTreeScope, id, file }
    })
  }, [task?.id, browserSource, fileTreeScope])
  const openArtifact = useCallback((id: string, file?: WorkspaceFileSelection): void => {
    setFinalSelection(null)
    setSelectedArtifact(id, file)
    const artifact = !id.startsWith('path:') ? controller.artifacts.find(item => item.id === id) : null
    const path = id.startsWith('path:') ? id.slice(5) : artifact?.path
    if (path) revealWorkspaceFile(path)
    // Use the artifact tree's default view: a historical change may have no file in the current workspace.
    if (artifact && task) setChangeSelection(previous => ({ sessionId: task.id, path: artifact.path, revision: (previous?.revision ?? 0) + 1 }))
    // A file selection is a view change inside Work, not an instruction to
    // open the separate browser/resource surface. The preview resolves the
    // session-scoped path itself and keeps the conversation context stable.
    openWorkspace(id.startsWith('path:') ? 'workspace' : 'files')
  }, [openWorkspace, controller.artifacts, task?.id, revealWorkspaceFile, setSelectedArtifact])
  useWorkbenchClient(controller.securitySessionId, isEngineReady(), 'work', {
    context: () => ({ mode: 'work', selectedArtifact, files: controller.artifacts.slice(0, 100).map(item => ({ path: item.path, name: item.name, status: item.status })), hasMoreFiles: controller.artifacts.length > 100 }),
    open: async (path, _line, current) => {
      if (!current() || !controller.activeTask || controller.activeTask.id !== controller.securitySessionId) throw new Error('请先打开此任务的工作区。')
      const revision = requestSessionPreview(getEngineSource(), controller.securitySessionId, path)
      openArtifact(`path:${path}`)
      return waitForSessionPreview(controller.securitySessionId, path, current, revision)
    }
  })
  const setWorkspaceTab = useCallback((tab: WorkspaceTab): void => set({ tab }), [set])
  const closeWorkspace = useCallback((): void => {
    // The leading control is the workspace pane's collapse action. The home
    // surface is opened explicitly when the last workspace destination closes.
    set({ workspace: false, pane: 'conversation' })
    setWorkspaceFocusRequest(previous => previous + 1)
  }, [set])
  const openWorkspaceHome = useCallback((): void => {
    set({ workspace: true, tab: 'home', pane: 'workspace' })
  }, [set])
  const expandWorkspace = useCallback((): void => {
    // Reopen the collapsed pane on its remembered tab instead of replacing
    // the last destination with the landing page.
    set({ workspace: true, pane: 'workspace' })
  }, [set])
  const setRatio = useCallback((ratio: number): void => set({ ratio }), [set])
  const openChange = useCallback((change: EngineFileChange): void => {
    if (!task || (change.sessionId && change.sessionId !== task.id)) return
    openSessionArtifacts({ sessionId: task.id, changeId: change.id, path: change.path, view: 'operation' })
  }, [task?.id, openSessionArtifacts])
  const newTaskRef = useRef(newTask)
  useLayoutEffect(() => {
    newTaskRef.current = newTask
  })
  useEffect(
    () =>
      registerCommand({
        id: 'aether.work.new',
        title: '新建任务',
        category: '会话',
        run: () => {
          newTaskRef.current()
        }
      }),
    []
  )

  return (
    <>
    <ImageConversationProvider active={Boolean(controller.securitySessionId)}
      value={{ scope: JSON.stringify([getEngineSource(), task?.id ?? 'home', controller.securitySessionId, controller.workspacePath]), addImage: controller.addImage }}>
    <ToolImageGalleryProvider messages={controller.messages} source={getEngineSource()} sessionId={controller.securitySessionId ?? ''} active={true}>
    <CanvasSessionProvider controller={controller} onOpen={openCanvas} onDraftReady={showCanvasDraft}>
    <SessionReferenceProvider controller={controller} onSources={() => openWorkspace('sources')}
      onWorkspaceFile={path => openArtifact(`path:${path}`)} onArtifact={openArtifact}
      onBrowser={tabId => { selectBrowserTab(tabId); openWorkspace('browser') }}
      onAgent={() => navigate('agents')} onConversation={openConversation}>
    <div
      className="work-view"
      ref={rootRef}
      data-collapsed={view.collapsed}
      data-nav-open={compactNavigation && navigationOpen}
      style={{ '--work-sidebar-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <MotionPresence show={compactNavigation && navigationOpen} asChild>
        <button
          className="work-navigation-scrim"
          type="button"
          aria-label="关闭导航抽屉"
          onClick={() => setNavigationOpen(false)}
        />
      </MotionPresence>
      <aside className="work-sidebar" aria-label="应用导航">
        <div className="work-sidebar__top">
          <div className="work-sidebar__agent-picker" ref={agentMenuRef} onBlur={event => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setAgentMenuOpen(false)
          }}>
            <button
              ref={agentTriggerRef}
              type="button"
              className={`work-sidebar__brand-trigger${agentMenuOpen ? ' is-open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={agentMenuOpen}
              aria-label="切换 Agent"
              disabled={!controller.ready || controller.agentLocked}
              title={controller.agentLocked ? '运行中暂不可切换，本轮结束后可切换' : '切换 Agent（下一轮生效）'}
              onKeyDown={event => {
                if (event.key !== 'ArrowDown') return
                event.preventDefault()
                setMoreMenuOpen(false)
                setAgentMenuOpen(true)
              }}
              onClick={() => {
                setMoreMenuOpen(false)
                setAgentMenuOpen((open) => !open)
              }}
            >
              <span className="work-sidebar__brand">
                {controller.agentIdentity.name || (controller.agentIdentity.loading ? '读取 Agent…' : controller.agentId)}
              </span>
              <Icon name="chevron-down" size={12} className="work-sidebar__brand-chevron" />
            </button>
            {agentMenuOpen && controller.ready && !controller.agentLocked ? (
              <SidebarAgentMenu agentId={controller.agentId} onSelect={id => {
                if (id !== controller.agentId) controller.setAgent(id)
                setAgentMenuOpen(false)
                agentTriggerRef.current?.focus()
              }} />
            ) : null}
          </div>
          <IconButton
            icon="layout-sidebar"
            label={
              (compactNavigation ? !navigationOpen : view.collapsed)
                ? '展开 应用导航'
                : '收起 应用导航'
            }
            onClick={() =>
              compactNavigation
                ? setNavigationOpen(!navigationOpen)
                : set({ collapsed: !view.collapsed })
            }
          />
        </div>
        <button type="button" className="btn work-new-task" aria-label="新任务" onClick={newTask}>
          <Icon name="plus" size={16} />
          <span>新任务</span>
        </button>
        <nav className="work-navigation">
          {[...NAVIGATION.filter(item => item.group === 'work').map(item => ({ ...item, key: item.id })), ...extensions.navigation.flatMap(item => isExtensionDestination(item.page) ? [{ id: item.page, label: item.title, icon: extensionIcon(item.icon), key: item.id, group: 'capabilities' as const }] : [])].map((item, index, list) => (
            <Fragment key={item.key}>
              {index > 0 && item.group !== list[index - 1]?.group ? <div className="work-navigation__divider" role="separator" /> : null}
              <button
                type="button"
                className="work-navigation__item"
                aria-current={view.page === item.id ? 'page' : undefined}
                title={item.label}
                onClick={() => {
                  setMoreMenuOpen(false)
                  if (item.id === 'projects') setProjectSearchFocusRequest(request => request + 1)
                  navigate(item.id)
                }}
              >
                <Icon name={item.icon} size={18} />
                <span>{item.label}</span>
                {item.id === 'home' && (waiting > 0 || runningCount > 0) && <b className="work-count"
                  title={waiting ? `${waiting} 个任务等待处理` : `${runningCount} 个任务运行中`}
                  aria-label={waiting ? `${waiting} 个任务等待处理` : `${runningCount} 个任务运行中`}
                  data-waiting={waiting > 0 || undefined}>{waiting || runningCount}</b>}
              </button>
            </Fragment>
          ))}
        </nav>
        <SidebarHistory key={browserSource} tasks={controller.tasks} controller={controller}
          selectedTaskId={view.page === 'home' ? task?.id ?? null : null}
          visible={compactNavigation ? navigationOpen : !view.collapsed} onOpen={openTask}
          onCreateTask={path => path ? newProjectTask(path) : newTask()}
          onMoveTask={controller.moveTaskWorkspace}
          projectPreferencesKey={sessionStorageKey('aether.work.projects.v1', getEngineStorageKey())} />
        <div className="work-sidebar__bottom">
          {/* 能力管理与系统入口统一收纳在底部「更多」上滑卡片中，释放侧栏任务列表视野。 */}
          <div className="work-sidebar__more" ref={moreMenuRef}>
            {moreMenuOpen ? (
              <div
                id="work-sidebar-more-card"
                className="work-sidebar__more-card"
                role="region"
                aria-label="更多功能"
              >
                <div className="work-sidebar__more-list">
                  {moreCapabilities.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className="work-sidebar__more-item"
                      aria-current={view.page === item.id ? 'page' : undefined}
                      onClick={() => {
                        setMoreMenuOpen(false)
                        navigate(item.id)
                      }}
                    >
                      <Icon name={item.icon} size={16} />
                      <span>{item.label}</span>
                      {view.page === item.id ? <i className="work-sidebar__more-dot" aria-hidden="true" /> : null}
                    </button>
                  ))}
                </div>
                <div className="work-sidebar__more-divider" role="separator" />
                <div className="work-sidebar__more-list">
                  {moreSystemItems.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className="work-sidebar__more-item"
                      aria-current={view.page === item.id ? 'page' : undefined}
                      onClick={() => {
                        setMoreMenuOpen(false)
                        navigate(item.id)
                      }}
                    >
                      <Icon name={item.icon} size={16} />
                      <span>{item.label}</span>
                      {view.page === item.id ? <i className="work-sidebar__more-dot" aria-hidden="true" /> : null}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="work-sidebar__more-item"
                    onClick={() => {
                      setMoreMenuOpen(false)
                      openAppSettings()
                    }}
                  >
                    <Icon name="settings" size={16} />
                    <span>设置</span>
                    <kbd className="work-sidebar__more-kbd" aria-hidden="true">
                      {navigator.platform.toLowerCase().includes('mac') ? '⌘,' : 'Ctrl+,'}
                    </kbd>
                  </button>
                </div>
              </div>
            ) : null}
            <button
              ref={moreTriggerRef}
              type="button"
              className={`work-navigation__item work-sidebar__more-trigger${moreMenuOpen ? ' is-open' : ''}`}
              aria-haspopup="true"
              aria-expanded={moreMenuOpen}
              aria-controls={moreMenuOpen ? 'work-sidebar-more-card' : undefined}
              data-active-page={activeMoreItem ? 'true' : undefined}
              title={activeMoreItem ? `更多（当前：${activeMoreItem.label}）` : '更多'}
              onClick={() => {
                setAgentMenuOpen(false)
                setMoreMenuOpen(open => !open)
              }}
            >
              <Icon name="panels" size={18} />
              <span>更多</span>
              {activeMoreItem ? (
                <em className="work-sidebar__more-active" aria-hidden="true">{activeMoreItem.label}</em>
              ) : null}
              <Icon name="chevron-up" size={12} className="work-sidebar__more-chevron" />
            </button>
          </div>
        </div>
        {!view.collapsed && !compactNavigation ? (
          <div
            className="work-sidebar__resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整导航侧边栏宽度"
            aria-valuemin={180}
            aria-valuemax={420}
            aria-valuenow={sidebarWidth}
            title="拖拽调整侧边栏宽度（双击恢复默认）"
            onDoubleClick={() => {
              rootRef.current?.style.setProperty('--work-sidebar-width', '216px')
              commitSidebarWidth(216)
            }}
            onPointerDown={(event) => {
              event.preventDefault()
              const root = rootRef.current
              if (!root) return
              document.body.dataset.resizing = 'col'
              sidebarDragRef.current = { startX: event.clientX, startWidth: sidebarWidth, next: sidebarWidth, frame: null }
              event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={(event) => {
              const current = sidebarDragRef.current
              if (!current) return
              current.next = Math.min(420, Math.max(180, Math.round(current.startWidth + (event.clientX - current.startX))))
              if (current.frame === null) {
                current.frame = requestAnimationFrame(() => {
                  const latest = sidebarDragRef.current
                  if (!latest) return
                  latest.frame = null
                  rootRef.current?.style.setProperty('--work-sidebar-width', `${latest.next}px`)
                })
              }
            }}
            onPointerUp={(event) => {
              const current = sidebarDragRef.current
              if (!current) return
              if (current.frame !== null) cancelAnimationFrame(current.frame)
              rootRef.current?.style.setProperty('--work-sidebar-width', `${current.next}px`)
              if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
              delete document.body.dataset.resizing
              sidebarDragRef.current = null
              commitSidebarWidth(current.next)
            }}
            onPointerCancel={() => {
              const current = sidebarDragRef.current
              if (!current) return
              if (current.frame !== null) cancelAnimationFrame(current.frame)
              rootRef.current?.style.setProperty('--work-sidebar-width', `${current.startWidth}px`)
              delete document.body.dataset.resizing
              sidebarDragRef.current = null
            }}
          />
        ) : null}
      </aside>
      <main className="work-main">
        <Suspense fallback={<div className="application-loading" role="status">正在打开…</div>}>
        {view.page === 'home' && task ? (
          <>
            <div
              className="work-task-body"
              data-workspace={workspaceMotion.present}
              data-workspace-open={view.workspace}
              data-pane={view.pane}
              style={{ '--work-conversation-ratio': `${view.ratio}%` } as CSSProperties}
            >
              <div className="work-task-primary">
                <header className="work-task-heading">
                  <div className="work-task-heading__title">
                    <button type="button" className="work-breadcrumb" onClick={newTask}>
                      工作台
                    </button>
                    <span aria-hidden="true">/</span>
                    <TaskActions
                      task={task}
                      controller={controller}
                      compact
                      showStop={false}
                      titleTrigger={{
                        title: task.title,
                        tooltip: `会话：${task.title}\n项目目录：${task.workspacePath ? filename(task.workspacePath) : '独立任务'}`
                      }}
                      onFindInConversation={() => conversationFindOpen.current?.()}
                      onSelectConversation={() => conversationSelectionToggle.current?.()}
                      conversationSelected={conversationSelectMode}
                      conversationDisabled={controller.messages.length === 0}
                      forkIndex={controller.forkIndex}
                      onOpenTask={openTask}
                    />
                    {activeForkParent ? (
                      <button
                        type="button"
                        className="work-task-heading__lineage"
                        data-missing={!activeForkParent.parentTask || undefined}
                        disabled={!activeForkParent.parentTask}
                        aria-label={activeForkParent.parentTask
                          ? `前往原会话：${activeForkParent.parentTitle}`
                          : `原会话已删除：${activeForkParent.parentTitle}`}
                        title={activeForkParent.parentTask
                          ? `分支自「${activeForkParent.parentTitle}」，点击跳转至原回复`
                          : `分支自「${activeForkParent.parentTitle}」（原会话已删除）`}
                        onClick={() => {
                          if (activeForkParent.parentTask) {
                            openTask(activeForkParent.parentTask.id, revealTargetForParent(activeForkParent.origin))
                          }
                        }}
                      >
                        <Icon name="source-branch" size={13} />
                        <span>来自：{activeForkParent.parentTitle}{activeForkParent.parentTask ? '' : '（已删除）'}</span>
                      </button>
                    ) : null}
                    {activeForkChildren.length > 0 ? (
                      <button
                        type="button"
                        className="work-task-heading__branches"
                        aria-label={activeForkChildren.length === 1
                          ? `查看分支会话：${activeForkChildren[0].title}`
                          : `查看 ${activeForkChildren.length} 个分支会话`}
                        aria-haspopup={activeForkChildren.length > 1 ? 'menu' : undefined}
                        aria-expanded={activeForkChildren.length > 1 ? Boolean(branchMenu) : undefined}
                        title={activeForkChildren.length === 1
                          ? `查看分支会话「${activeForkChildren[0].title}」`
                          : `此会话包含 ${activeForkChildren.length} 个分支，点击选择跳转`}
                        onClick={event => {
                          if (activeForkChildren.length === 1) {
                            const child = activeForkChildren[0]
                            openTask(child.id, child.forkedFrom ? revealTargetForBranch(child.forkedFrom) : undefined)
                            return
                          }
                          if (branchMenu) { setBranchMenu(null); return }
                          const anchor = event.currentTarget, rect = anchor.getBoundingClientRect()
                          setBranchMenu({ x: rect.left, y: rect.bottom + 4, anchor })
                        }}
                      >
                        <Icon name="source-branch" size={13} />
                        <span>{activeForkChildren.length} 个分支</span>
                        {activeForkChildren.length > 1 ? <Icon name="chevron-down" size={12} /> : null}
                      </button>
                    ) : null}
                    {controller.agentId && controller.agentId !== DEVELOPER_AGENT_ID ? (
                      <button
                        type="button"
                        className="work-task-heading__agent"
                        aria-label="查看 Agent 配置"
                        title={controller.agentIdentity.error
                          ? `${controller.agentIdentity.error} · Agent ID：${controller.agentId}`
                          : `${controller.agentIdentity.name || controller.agentId}${controller.agentLocked ? ' · 当前轮运行中' : ''}`}
                        onClick={() => navigate('agents')}
                      >
                        <Icon name="account-outline" size={14} />
                        <span>{controller.agentIdentity.name || controller.agentId}</span>
                      </button>
                    ) : null}
                  </div>
                  <div className="work-task-heading__actions">
                    {sessionHeaderPluginItems.length > 0 && sessionHeaderPluginItems.length <= 2
                      ? sessionHeaderPluginItems.map(item => (
                        <button
                          key={item.id}
                          type="button"
                          className="work-quiet-button"
                          disabled={item.disabled}
                          title={item.label}
                          onClick={item.onSelect}
                        >
                          <Icon name="puzzle" size={13} />
                          <span>{item.label}</span>
                        </button>
                      ))
                      : sessionHeaderPluginItems.length >= 3
                        ? <ActionMenu
                            label="会话插件操作"
                            items={sessionHeaderPluginItems.map(item => ({
                              id: item.id,
                              label: item.label,
                              icon: 'puzzle' as const,
                              disabled: item.disabled,
                              onSelect: item.onSelect,
                            }))}
                          />
                        : null}
                    {controller.sessionUsage && (controller.sessionUsage.total > 0 || controller.sessionUsage.unknownSubagents > 0) ? <UsageMeter
                      total={controller.sessionUsage.total} rounds={controller.sessionUsage.rounds} summary={controller.sessionUsage.summary}
                      messages={controller.messages} /> : null}
                    {controller.usageSyncNotice ? <span className="work-usage-notice" role="status" title={controller.usageSyncNotice}>统计待同步</span> : null}
                    {task.status === 'done' || (task.status === 'running' && controller.ready) ? null : <TaskStatus task={task} ready={controller.ready} />}
                    {!conversationActive ? <SessionRootStop key={task.id} controller={controller} /> : null}
                    <ResourceTabs
                      key={`${browserSource}:${task.id}`}
                      sessionId={task.id}
                      focusRequest={workspaceFocusRequest}
                      activeTab={view.workspace && (!singlePane || view.pane === 'workspace') ? view.tab : undefined}
                      subagentCounts={subagentCounts}
                      visibleWorkspaceIds={[
                        'home',
                        'workspace', 'canvas',
                        ...(task.sources.length ? ['sources'] : []),
                        ...(controller.artifacts.length ? ['files'] : []),
                        ...(partitionCommandJobs(controller.commandJobs, task.id).running.length ? ['terminal'] : []),
                        ...(hasViewableSubagents ? ['subagents'] : [])
                      ]}
                      onSelect={() => openWorkspace('browser')}
                      onNewTab={openWorkspaceHome}
                      onExpand={expandWorkspace}
                      items={workspaceSurfaceTabs(extensions.workspaceTabs).map(([id, label, icon]) => ({
                        id, label, icon, onSelect: () => openWorkspaceOverview(id)
                      }))}
                    />
                  </div>
                </header>
                <div className="work-mobile-tabs" aria-label="任务视图">
                  <button
                    type="button"
                    aria-pressed={view.pane === 'conversation'}
                    onClick={() => set({ pane: 'conversation' })}
                  >
                    协作对话
                  </button>
                  <button
                    type="button"
                    aria-pressed={view.pane === 'workspace'}
                    onClick={() => set({ workspace: true, pane: 'workspace' })}
                  >
                    工作区
                  </button>
                </div>
                <Conversation
                  key={getEngineSource()}
                  controller={conversationController}
                  active={conversationActive && !conversationSwitching}
                  activitySelection={!conversationSwitching && activitySelection?.taskId === task.id ? activitySelection : null}
                  onActivityRevealed={acknowledgeActivityReveal}
                  messageReveal={!conversationSwitching && messageReveal?.taskId === task.id ? messageReveal : null}
                  onMessageRevealed={acknowledgeMessageReveal}
                  onOpenTask={openTask}
                  onNewWorkspace={openNewWorkspace}
                  openChange={openChange}
                  openArtifact={openArtifact}
                  onOpenArtifacts={openSessionArtifacts}
                  onOpenFinalItem={openFinalItem}
                  selectionToggleRef={conversationSelectionToggle}
                  findOpenRef={conversationFindOpen}
                  onSelectionModeChange={setConversationSelectMode}
                  switching={conversationSwitching}
                />
                {branchMenu && activeBranchMenuItems.length > 1 ? (
                  <ContextMenu
                    x={branchMenu.x}
                    y={branchMenu.y}
                    anchor={branchMenu.anchor}
                    items={activeBranchMenuItems}
                    ariaLabel="分支会话列表"
                    onClose={() => setBranchMenu(null)}
                  />
                ) : null}
              </div>
              {workspaceMotion.present && (
                <>
                  <SessionDivider ratio={view.ratio} setRatio={setRatio} />
                  <Workspace
                    key={getEngineSource()}
                    motionProps={workspaceMotion.motionProps}
                    controller={controller}
                    subagentCounts={subagentCounts}
                    active={view.workspace && (!singlePane || view.pane === 'workspace')}
                    tab={view.tab}
                    setTab={setWorkspaceTab}
                    openEntries={workspaceTabs.entries}
                    setOpenEntries={workspaceTabs.setEntries}
                    onClose={closeWorkspace}
                    selectedArtifact={selectedArtifact}
                    selectedWorkspaceFile={scopedArtifact?.file}
                    fileRevealRequest={fileRevealRequest?.scope === fileTreeScope ? fileRevealRequest : null}
                    onDidReveal={acknowledgeFileReveal}
                    selectArtifact={openArtifact}
                    restoreArtifact={restoreArtifact}
                    changeSelection={changeSelection?.sessionId === task.id ? changeSelection : null}
                    finalSelection={finalSelection?.sessionId === task.id ? finalSelection : null}
                    onOpenArtifacts={openSessionArtifacts}
                    terminalReveal={terminalReveal?.scope === JSON.stringify([browserSource, task.id]) ? terminalReveal.request : null}
                    subagentReveal={subagentReveal?.source === getEngineSource() && subagentReveal.sessionId === task.id ? subagentReveal : null}
                  />
                </>
              )}
            </div>
          </>
        ) : view.page === 'home' ? (
          <Home controller={controller} />
        ) : isExtensionDestination(view.page) ? (
          <ExtensionPage contributionId={view.page} context={extensionTarget?.pageId === view.page && extensionTarget.source === getEngineSource() && extensionTarget.sessionId === task?.id ? { ...extensionContext, ...extensionTarget.context } : extensionContext} />
        ) : view.page === 'browser' ? (
          <section className="work-standalone-browser" aria-label="浏览器">
            <header className="work-task-heading">
              <h1>浏览器</h1>
              <span className="work-note">浏览网页、查阅资料，随时开始工作。</span>
            </header>
            <Browser />
          </section>
        ) : view.page === 'projects' ? (
          <Projects key={getEngineStorageKey()} source={getEngineStorageKey()}
            tasks={controller.tasks} ready={controller.ready} controller={controller} onOpenTask={openTask} onNewTask={newProjectTask}
            remote={controller.remote} uploading={controller.uploading} workspaceHistory={controller.workspaceHistory}
            searchFocusRequest={projectSearchFocusRequest} onSearchFocused={acknowledgeProjectSearchFocus}
            projectOpenRequest={projectOpenRequest} onProjectOpened={acknowledgeProjectOpen} />
        ) : view.page === 'monitor' ? (
          <EngineMonitorView tasks={controller.tasks} />
        ) : view.page === 'plugins' || view.page === 'agents' || view.page === 'skills' || view.page === 'mcp' || view.page === 'automations' ? (
          <ExtensionsHub
            activeTab={pageToExtensionsHubTab(view.page)}
            onSelectTab={tab => set({ page: extensionsHubTabToPage(tab) })}
            badges={{ automations: automationBadgeCount }}
          >
            {view.page === 'plugins' ? (
              <div className="work-page work-page--capability"><PluginManager menuRequest={pluginMenuRequest?.kind} requestRevision={pluginMenuRequest?.revision} key={getEngineSource()} ready={controller.ready} onCreateWithAI={() => {
                controller.preparePluginTask()
                set({ page: 'home', pane: 'conversation', workspace: false })
              }} /></div>
            ) : view.page === 'agents' ? (
              <div className="work-page work-page--agents"><div className="work-page__inner work-page__inner--agents"><AgentManager
                key={getEngineSource()}
                standalone
                returnToTask={Boolean(task)}
                onClose={() => set({ page: 'home' })}
                workspacePath={controller.workspacePath}
                workspaceSessionId={controller.securitySessionId}
                newRequest={agentNewRequest}
                selectedId={controller.agentId}
                locked={controller.agentLocked}
                onSelect={agent => {
                  if (controller.setAgent(agent?.id ?? '')) navigate('home')
                }}
              /></div></div>
            ) : view.page === 'skills' ? (
              <div className="work-page work-page--capability"><SkillsPage returnToTask={Boolean(task)} onClose={() => set({ page: 'home' })} /></div>
            ) : view.page === 'mcp' ? (
              <div className="work-page work-page--capability"><McpPage returnToTask={Boolean(task)} onClose={() => set({ page: 'home' })} /></div>
            ) : (
              <div className="work-page work-page--capability">
                <div className="work-page__inner">
                  <SectionHeading title="自动化" description="让重复工作按计划执行。" />
                  <AutomationsView newRequest={automationNewRequest} ready={controller.ready} sessions={controller.tasks} currentSessionId={controller.activeTask?.id}
                    currentWorkspacePath={controller.workspacePath}
                    currentAgentId={controller.agentId} thinkingMode={requestedThinkingMode(controller.thinkingMode)}
                    openRequest={automationRequest} openInboxRequest={automationInboxRequest}
                    onUnreadCountChange={setAutomationBadgeCount}
                    onOpenRun={openAutomationRun} onManageAgent={() => navigate('agents')} />
                </div>
              </div>
            )}
          </ExtensionsHub>
        ) : null}
        </Suspense>
      </main>
    </div>
    </SessionReferenceProvider>
    </CanvasSessionProvider>
    </ToolImageGalleryProvider></ImageConversationProvider>
    {renderSettings(controller)}
    {menuDialogsHost}
    <SessionPortabilityLazyHost onOpenSession={openTask} />
    <PeerMeshDrawerHost onOpenSession={openTask} />
    <UnsavedPreviewDialog />
    {workspaceDialog?.scope === workspaceOpenScope && controller.ready && <WorkspacePathDialog
      key={workspaceDialog.id} action="打开新工作区" history={controller.workspaceHistory}
      onConfirm={path => confirmWorkspaceOpen(workspaceDialog, path)} onClose={() => {
        if (openingWorkspace.current === workspaceDialog) openingWorkspace.current = null
        setWorkspaceDialog(previous => previous === workspaceDialog ? null : previous)
      }} />}
    </>
  )
}
