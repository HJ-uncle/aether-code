import { ErrorText } from '@renderer/ui/ErrorText'
import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, Suspense, type JSX, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Icon } from '@renderer/ui/icons'
import { IconButton, Spinner } from '@renderer/ui/ui-primitives'
import { utilityChat } from '@renderer/core/engine/utility-chat'
import { type Mention, type MentionInputHandle } from '@renderer/features/conversation/shared/MentionInput'
import {
  InputComposer,
  ComposerInput,
  ComposerPolish,
  ComposerToolbar,
  ComposerSend,
  ComposerStop,
  ComposerContinue
} from '@renderer/features/conversation/shared/InputComposer'
import { ContextUsageIndicator } from '@renderer/features/conversation/shared/ContextUsageIndicator'
import {
  contextPresentation,
  contextPresentationLimit
} from '@renderer/features/conversation/shared/context-presentation'
import { DEFAULT_CONTEXT_WINDOW_BUDGET } from '@renderer/core/engine/models'
import { IMAGE_REFERENCE_ACCEPT, INVALID_IMAGE_EDIT_BASE, directMediaSlotOf, imageDraftProblem, isImageModel, isImageReferenceMime } from '@shared/model-kind'
import { UnavailableMediaDelegateError } from '@renderer/core/engine/image-delegate'
import { mediaTurnDraftIssue, restoreMediaTurnDelegates, selectedMediaTurnModels } from '@renderer/core/engine/media-turn-draft'
import { canOfferMediaTurnOverrides, ImageHostCapabilityError } from '@renderer/core/engine/model-settings-request'
import { MEDIA_TURN_UNAVAILABLE } from '@shared/media-turn-overrides-contract'
import { resolveCatalogModel, UnavailableSessionModelError } from '@renderer/core/engine/model-selection'
import { ModelPicker } from '@renderer/features/models/ModelPicker'
import { MediaTurnParameters } from './MediaTurnParameters'
import { preserveMentions } from '@renderer/features/conversation/shared/mention-context'
import { RootFollowupDelivery, RootFollowupFeedback, useRootFollowup } from '@renderer/features/conversation/shared/RootFollowup'
import { rootFollowupAttachmentRequiresNextTurn, rootFollowupLimitation, rootFollowupMessage, rootFollowupRun } from '@renderer/features/conversation/shared/root-followup'
import { MentionRefPicker } from '@renderer/features/conversation/shared/MentionRefPicker'
import { ResourcePicker, type ResourceItem } from '@renderer/features/conversation/shared/ResourcePicker'
import { ComposerThinkingSlider } from '@renderer/features/conversation/shared/ComposerOptions'
import { ComposerPreferences } from './ComposerPreferences'
import { ComposerWorkspace } from './ComposerWorkspace'
import { registerNoteTarget } from '../notes/insert'
import { openAppSettings } from '../settings/app-settings-navigation'
import { toast } from '@renderer/core/toast'
import { getEngineSource, isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { CompletionPopover } from '@renderer/ui/CompletionPopover'
import type { useSessionController } from '../sessions/runtime'
import { flushSessionDrafts, getSessionDraft, useSessionDraft } from '../sessions/state'
import {
  AttachmentPreviewDialog,
  type AttachmentPreview
} from '../conversation/shared/AttachmentChip'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { shouldAttachPastedText } from '../conversation/shared/useAttachments'
import { useSessionReferenceNavigation } from '../conversation/ReferenceNavigation'
import { parseConversationLink } from '@shared/conversation-link'
import { resolveConversationReference } from '../conversation/conversation-reference'
import { useImageConversation } from '../conversation/shared/image-conversation'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { AttachmentStrip, AttachmentStripDock, type AttachmentStripDropTarget } from '../conversation/shared/AttachmentStrip'
import { useUploadSend } from './upload-send'
import { PendingUploadStrip, type PendingUploadItem } from '../conversation/shared/PendingUploadStrip'
import { AttachmentRefPicker } from '../conversation/shared/AttachmentRefPicker'
import { attachmentIdentity, attachmentMention, attachmentReferences, referencesAttachment } from '../conversation/shared/attachment-references'
import { remapCrossSessionClipboard } from '../conversation/shared/attachment-editor-transfer'
import { draftAttachments, historyImageReferences, imageDraftHasPrompt, isDraftImageReference, mergeSessionAttachments } from './attachments'
import { sameToolkits, toolkitName } from '@shared/toolkits'
import { appendSessionMentions } from '../conversation/reference-draft'
import { draftToolkitIds } from './toolkit-mentions'
import { draftResourceBindings, hasNonResourceContent, resourceMention, sameResourceBindings } from '../conversation/shared/resource-mentions'
import { useResourceMentions } from '../conversation/shared/useResourceMentions'
import { sessionResourceFollowupChanges, sessionResourceSelection } from '../workspace/resource-selection'
import { ExtensionSlot, publishExtensionEvent, registerExtensionTarget, useExtensionMenuItems } from '../extensions'
import { extensionIcon } from '@renderer/app/navigation'
import type { MaterialCard, MaterialMedia } from '@shared/project-material-contract'
import { assertMaterialTarget, currentMaterialTarget, materialError, NO_PROJECT, receiveCanvasMaterial, receiveOpenMaterialLibrary, sameMaterialTarget, useMaterialCatalogue, verifyMaterialTarget, type MaterialChoice, type MaterialTarget } from '../materials/material-ui-scope'
import { captureMaterialQuery, completeMaterialQuery, spacedMaterialQuery, type MaterialQuery } from '../materials/material-query'
import type { LibraryPage } from '../materials/MaterialLibrary'
import type { MaterialScope } from '../materials/material-store'
import type { SessionTaskRestartPresentation } from '../sessions/task-restart'

const MaterialLibrary = lazy(() => import('../materials/MaterialLibrary').then(module => ({ default: module.MaterialLibrary })))
type MaterialPage = { target: MaterialTarget; page: LibraryPage; query?: MaterialQuery }

type SessionController = ReturnType<typeof useSessionController>
type UploadQueueController = SessionController & {
  pendingUploads?: readonly PendingUploadItem[]
  retryUpload?: (id: string) => unknown
  removeUpload?: (id: string) => unknown
}
const EMPTY_PENDING_UPLOADS: readonly PendingUploadItem[] = []

export function Composer(props: {
  controller: SessionController
  home?: boolean
  onNewWorkspace?: () => void
  onPreserveReading?: () => void
  statusTray?: ReactNode
  continuation?: { messageId?: string; restart?: SessionTaskRestartPresentation }
  onContinue?: () => Promise<void>
}): JSX.Element {
  // The home composer has no running root; conversation uses the shared instance below.
  const rootFollowup = useSessionRootFollowup(props.controller, true)
  return <ComposerView {...props} rootFollowup={rootFollowup} />
}

export function useSessionRootFollowup(controller: SessionController, home = false) {
  const awaitingAnswer = controller.pending.length > 0
  const terminal = controller.currentRun && !['running', 'waiting'].includes(controller.currentRun.status)
  const activeRun = Boolean(controller.currentRun && ['running', 'waiting'].includes(controller.currentRun.status))
  const staleTaskStatus = controller.historyReady && !controller.streaming && !awaitingAnswer && !activeRun
  const taskActive = !home && (controller.launching || controller.pendingInitialStart || !terminal &&
    (controller.streaming || awaitingAnswer || (!staleTaskStatus && ['running', 'waiting'].includes(controller.activeTask?.status ?? ''))))
  const followupRun = useMemo(() => rootFollowupRun(controller.messages, controller.activeTask?.id ?? null, controller.workspaceRunId), [controller.messages, controller.activeTask?.id, controller.workspaceRunId])
  const catalog = { models: controller.models, loaded: controller.modelReady }
  const showsImages = (ref: string | undefined): boolean => {
    const model = resolveCatalogModel(catalog, ref || '').model
    return Boolean(model && isImageModel(model))
  }
  const currentSelection = controller.pickerModelId || controller.defaultModelId
  const runningImage = taskActive && (controller.currentRun?.requestConfig?.modelKind === 'image' ||
    showsImages(controller.currentRun?.modelId || currentSelection))
  const runningDirectMedia = taskActive && Boolean(controller.currentRun?.requestConfig?.directMedia)
  const rootWaiting = awaitingAnswer || followupRun?.status === 'waiting'
  const rootAccepting = taskActive && !controller.stopping && !rootWaiting && !runningImage && !runningDirectMedia && followupRun?.status === 'running'
  return { ...useRootFollowup({ sessionId: controller.activeTask?.id ?? null, rootRunId: followupRun?.runId,
    source: getEngineSource(), active: rootAccepting, ready: controller.ready && controller.historyReady, toolProfile: 'general' }), active: rootAccepting, waiting: rootWaiting, run: followupRun, thinkingMode: controller.thinkingMode, catalog }
}

export function ConversationComposer({ rootFollowup, ...props }: {
  controller: SessionController
  rootFollowup: ReturnType<typeof useSessionRootFollowup>
  onNewWorkspace?: () => void
  onPreserveReading?: () => void
  statusTray?: (showStop: boolean) => ReactNode
  continuation?: { messageId?: string; restart?: SessionTaskRestartPresentation }
  onContinue?: () => Promise<void>
}): JSX.Element {
  return <ComposerView {...props} rootFollowup={rootFollowup} />
}

function ComposerView({
  controller,
  rootFollowup,
  home = false,
  onNewWorkspace,
  onPreserveReading,
  statusTray,
  continuation,
  onContinue
}: {
  controller: SessionController
  rootFollowup: ReturnType<typeof useSessionRootFollowup>
  home?: boolean
  onNewWorkspace?: () => void
  onPreserveReading?: () => void
  statusTray?: ReactNode | ((showStop: boolean) => ReactNode)
  continuation?: { messageId?: string; restart?: SessionTaskRestartPresentation }
  onContinue?: () => Promise<void>
}): JSX.Element {
  const filesRef = useRef<HTMLInputElement>(null)
  const addingFilesRef = useRef(false)
  const addingFilesTokenRef = useRef(0)
  const addingFilesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [resolvingReference, setResolvingReference] = useState(false)
  const releaseAddingFiles = useCallback((token?: number): void => {
    if (token !== undefined && token !== addingFilesTokenRef.current) return
    if (addingFilesTimerRef.current !== null) {
      clearTimeout(addingFilesTimerRef.current)
      addingFilesTimerRef.current = null
    }
    addingFilesRef.current = false
  }, [])
  const beginAddingFiles = useCallback((): number => {
    const token = ++addingFilesTokenRef.current
    if (addingFilesTimerRef.current !== null) clearTimeout(addingFilesTimerRef.current)
    addingFilesRef.current = true
    // Fallback timeout slightly above the 120s per-file upload timeout so a hung
    // promise or unhandled exception can never permanently lock the composer.
    addingFilesTimerRef.current = setTimeout(() => {
      releaseAddingFiles(token)
    }, 125_000)
    return token
  }, [releaseAddingFiles])
  const inputRef = useRef<MentionInputHandle>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const references = useSessionReferenceNavigation()
  const imageConversation = useImageConversation()
  const draftState = useSessionDraft(controller.draftSource, controller.activeTask?.id ?? null)
  const restoredToolkitDraftScopes = useRef(new Set<string>())
  const mentionsRef = useRef<Mention[]>(draftState.mentions)
  const [mentionRevision, refreshMentionLabels] = useState(0)
  mentionsRef.current = draftState.mentions
  const [mentionQuery, setMentionQuery] = useState<string | null>(null)
  const materialSource = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const materialSession = !home && !controller.activeTask?.archived && controller.ready && controller.historyReady && !controller.workspaceSelectionBusy ? controller.activeTask?.id : null
  const materialTarget = useMemo(() => currentMaterialTarget(materialSource, materialSession), [materialSource, materialSession, controller.workspacePath])
  const materialTargetRef = useRef(materialTarget)
  materialTargetRef.current = materialTarget
  useEffect(() => { materialTargetRef.current = materialTarget; return () => { materialTargetRef.current = null } }, [materialTarget])
  const [materialPage, setMaterialPage] = useState<MaterialPage | null>(null)
  const activeMaterialPage = materialTarget && materialPage?.target === materialTarget ? materialPage : null
  const materialCatalogue = useMaterialCatalogue(materialTarget, mentionQuery !== null || Boolean(activeMaterialPage))
  const [addingMaterial, setAddingMaterial] = useState(false)
  useEffect(() => { if (materialPage && !activeMaterialPage) setMaterialPage(null) }, [materialPage, activeMaterialPage])
  const materialUnavailable = !controller.ready ? '连接恢复后可打开共享素材库。' : controller.workspaceSelectionBusy || (!home && controller.activeTask && !controller.historyReady) ? '正在确认会话与工作区，请稍后重试。' : NO_PROJECT
  useEffect(() => {
    if (!materialTarget) return
    const stopCanvas = receiveCanvasMaterial(seed => {
      if (!sameMaterialTarget(seed.target, materialTargetRef.current) || seed.result.sessionId !== materialTarget.sessionId) return false
      setMaterialPage({ target: materialTarget, page: { mode: 'canvas', seed } })
      return true
    })
    const stopOpen = receiveOpenMaterialLibrary(target => {
      if (!sameMaterialTarget(target, materialTargetRef.current) || target.sessionId !== materialTarget.sessionId) return false
      setMaterialPage({ target: materialTarget, page: { mode: 'manage' } })
      return true
    })
    return () => { stopCanvas(); stopOpen() }
  }, [materialTarget])
  const [resourceQuery, setResourceQuery] = useState<string | null>(null)
  const [polishing, setPolishing] = useState(false)
  const [sendingDraft, setSendingDraft] = useState(false)
  const [queuingDraft, setQueuingDraft] = useState(false)
  const attachmentPreviewSessionId = controller.securitySessionId ?? undefined
  const previewScope = JSON.stringify([getEngineSource(), attachmentPreviewSessionId, controller.workspacePath])
  const [previewState, setPreview] = useState<(AttachmentPreview & { scope: string }) | null>(null)
  const preview = previewState?.scope === previewScope ? previewState : null
  const polishEpoch = useRef(0)
  const draft = draftState.text
  const extensionContext = useMemo(() => ({ sessionId: controller.activeTask?.id ?? null, workspacePath: controller.workspacePath,
    engineReady: controller.ready, targetId: `composer:${controller.draftSource}:${controller.activeTask?.id ?? 'home'}` }),
  [controller.activeTask?.id, controller.workspacePath, controller.ready, controller.draftSource])
  const pluginActions = useExtensionMenuItems('composer.toolbar', extensionContext)
  const extensionHandler = useRef<(action: string, args: Record<string, unknown>) => unknown>(() => undefined)
  useEffect(() => registerExtensionTarget('composer', extensionContext, (action, args) => extensionHandler.current(action, args)), [extensionContext])
  const observedDraft = useRef({ target: extensionContext.targetId, text: draft })
  useEffect(() => {
    const previous = observedDraft.current
    observedDraft.current = { target: extensionContext.targetId, text: draft }
    if (!extensionContext.sessionId || previous.target !== extensionContext.targetId || previous.text === draft) return
    const timer = setTimeout(() => publishExtensionEvent('composer.changed', extensionContext, { text: draft.slice(0, 4000), truncated: draft.length > 4000 }), 250)
    return () => clearTimeout(timer)
  }, [draft, extensionContext])
  const hasPrompt = hasNonResourceContent(draftState)
  const uploadController: UploadQueueController = controller
  const pendingUploads = uploadController.pendingUploads ?? EMPTY_PENDING_UPLOADS
  const hasPendingUploads = pendingUploads.length > 0
  const hasFailedUploads = pendingUploads.some(item => item.status === 'failed')
  const hasActiveUploads = controller.uploading || pendingUploads.some(item => item.status !== 'failed')
  const uploadBlocksSend = controller.uploading || hasPendingUploads
  const uploadSendBlockHint = hasFailedUploads
    ? '存在上传失败的附件，请重试或移除后再发送。'
    : hasActiveUploads
      ? '附件正在上传，完成后可发送。'
      : ''
  const referencedAttachments = controller.attachmentsForMentions(draftState.mentions)
  const currentAttachmentReferences = attachmentReferences(mergeSessionAttachments(
    controller.attachments.filter(file => !file.inlineReference || !file.type.startsWith('image/') ||
      referencedAttachments.some(selected => selected.path === file.path)), referencedAttachments))
  // Keep still-owned session receipts available for same-session cut→paste of
  // inline or history image chips that temporarily leave currentAttachmentReferences.
  const clipboardAttachmentReferences = useMemo(
    () => attachmentReferences(mergeSessionAttachments(controller.attachments, controller.sources)),
    [controller.attachments, controller.sources]
  )
  // Restored inline images keep their order without becoming pending upload cards.
  const imageEditBase = draftState.imageEditBase
  const baseReferences = imageEditBase ? currentAttachmentReferences.filter(reference => reference.file.attachmentId === imageEditBase.attachmentId) : []
  const baseReference = baseReferences.length === 1 && isImageReferenceMime(baseReferences[0].file.type) ? baseReferences[0] : undefined
  const [draggingInlineAttachmentId, setDraggingInlineAttachmentId] = useState<string | null>(null)
  const [draggingStripAttachmentId, setDraggingStripAttachmentId] = useState<string | null>(null)
  const stripAttachmentReferences = currentAttachmentReferences.filter(reference =>
    (reference.id === draggingStripAttachmentId || !draftState.mentions.some(mention => referencesAttachment(mention, reference))) &&
    controller.attachments.some(file =>
      (reference.id === draggingStripAttachmentId || (!file.inlineReference && (file.type.startsWith('image/') || file.inlineReference === false)) || reference === baseReference) &&
      attachmentIdentity(file) === reference.id &&
      file.path.replace(/\\/g, '/') === reference.file.path.replace(/\\/g, '/')
    )
  )
  useEffect(() => {
    if (!draggingInlineAttachmentId && !draggingStripAttachmentId) return
    const clear = (): void => { setDraggingInlineAttachmentId(null); setDraggingStripAttachmentId(null) }
    window.addEventListener('dragend', clear)
    return () => { window.removeEventListener('dragend', clear) }
  }, [draggingInlineAttachmentId, draggingStripAttachmentId])
  const handleDropInlineAttachment = (id: string, target?: AttachmentStripDropTarget): void => {
    const reference = currentAttachmentReferences.find(item => item.id === id)
    const stripIds = stripAttachmentReferences.map(item => item.id)
    setDraggingInlineAttachmentId(null)
    if (!reference) return
    // Defer detaching the dragged inline chip until after Chromium dispatches native dragend.
    window.setTimeout(() => {
      controller.moveAttachmentToStrip(reference.file, stripIds, target)
      inputRef.current?.removeAttachmentReferences(reference.id, { resetHistory: false })
    }, 0)
  }
  const historicalImages = mentionQuery === null ? [] : historyImageReferences(currentAttachmentReferences, controller.sources, mentionQuery)
  const draftLiveRef = useRef(draft)
  const taskLiveRef = useRef(controller.activeTask?.id ?? 'home')
  const draftRevisionRef = useRef(0)
  draftLiveRef.current = draft
  taskLiveRef.current = controller.activeTask?.id ?? 'home'
  const awaitingAnswer = controller.pending.length > 0
  const terminal = controller.currentRun && !['running', 'waiting'].includes(controller.currentRun.status)
  const activeRun = Boolean(controller.currentRun && ['running', 'waiting'].includes(controller.currentRun.status))
  const staleTaskStatus = controller.historyReady && !controller.streaming && !awaitingAnswer && !activeRun
  const taskActive = !home && (controller.launching || controller.pendingInitialStart || !terminal &&
    (controller.streaming || awaitingAnswer || (!staleTaskStatus && ['running', 'waiting'].includes(controller.activeTask?.status ?? ''))))
  const selectedToolkits = controller.resources.toolkits ?? []
  const toolkitChangePending = Boolean(taskActive && controller.resources.toolkits !== undefined &&
    !sameToolkits(selectedToolkits, controller.currentRun?.requestConfig?.toolkits))
  const toolkitLimitation = toolkitChangePending ? '工具包变更将在下一轮生效，请选择排到下一轮。' : ''
  const resourceChangePending = taskActive && sessionResourceFollowupChanges({
    skills: sessionResourceSelection(controller.resources, 'skills'),
    mcpServers: sessionResourceSelection(controller.resources, 'mcpServers'),
    knowledgeBases: sessionResourceSelection(controller.resources, 'knowledgeBases')
  }, controller.currentRun?.requestConfig)
  useEffect(() => {
    if (mentionQuery !== null && controller.resources.toolkits === undefined) controller.retryToolkitSelection()
  }, [mentionQuery !== null, controller.activeTask?.id, controller.draftSource, controller.retryToolkitSelection])
  // Approval pauses close the current controller attempt. Keep the draft until
  // the resumed run can supply a fresh target instead of posting to a dead one.
  const catalog = { models: controller.models, loaded: controller.modelReady }
  const showsImages = (ref: string | undefined): boolean => {
    const model = resolveCatalogModel(catalog, ref || '').model
    return Boolean(model && isImageModel(model))
  }
  const currentSelection = controller.pickerModelId || controller.defaultModelId
  const runningImage = taskActive && (controller.currentRun?.requestConfig?.modelKind === 'image' ||
    showsImages(controller.currentRun?.modelId || currentSelection))
  const rootAccepting = rootFollowup.active
  const currentPrimaryModel = resolveCatalogModel(catalog, currentSelection).model
  const currentDirectMedia = taskActive && Boolean(controller.currentRun?.requestConfig?.directMedia ||
    currentPrimaryModel?.isEnabled !== false && currentPrimaryModel?.id === controller.pickerModelId && directMediaSlotOf(currentPrimaryModel))
  const immediateIntent = taskActive && !currentDirectMedia && imageEditBase === undefined && !runningImage && rootFollowup.delivery === 'current'
  const busy = controller.streaming || controller.uploading || controller.loading || !controller.historyReady || awaitingAnswer || controller.messageActionBusy || controller.workspaceSelectionBusy
  const inflightQueueKey = controller.nextTurnQueue.state?.entries
    .filter(entry => ['dispatching', 'admission-unknown', 'accepted'].includes(entry.phase))
    .map(entry => `${entry.id}:${entry.phase}`)
    .join(',') ?? ''
  const autoReconciledQueueRef = useRef<string>('')
  useEffect(() => {
    if (taskActive || !controller.ready || !controller.nextTurnQueue.ready || controller.nextTurnQueue.saving || !inflightQueueKey) return
    if (autoReconciledQueueRef.current === inflightQueueKey) return
    autoReconciledQueueRef.current = inflightQueueKey
    void controller.nextTurnQueue.reconcile(false).catch(() => undefined)
  }, [taskActive, controller.ready, controller.nextTurnQueue.ready, controller.nextTurnQueue.saving, inflightQueueKey, controller.nextTurnQueue.reconcile])
  const queueIntent = !home && !immediateIntent && (taskActive || controller.nextTurnQueue.pendingCount > 0) && !controller.pendingInitialStart
  const queueBusy = uploadBlocksSend || controller.loading || !controller.historyReady || controller.restartPending || controller.nextTurnQueue.saving || !controller.nextTurnQueue.ready || queuingDraft
  const selectedPrimary = queueIntent ? controller.nextQueueModelId || controller.defaultModelId : currentSelection
  const imageMode = showsImages(selectedPrimary)
  const selectedPrimaryModel = resolveCatalogModel(catalog, selectedPrimary).model
  const explicitPrimary = queueIntent ? controller.nextQueueModelId : controller.pickerModelId
  const directSlot = selectedPrimaryModel && selectedPrimaryModel.isEnabled !== false && selectedPrimaryModel.id === explicitPrimary
    ? directMediaSlotOf(selectedPrimaryModel) : null
  const directMediaMode = directSlot !== null
  const mediaDraft = draftState.mediaTurnDraft
  const mediaSelections = restoreMediaTurnDelegates(controller.mediaDelegates, mediaDraft)
  const mediaModels = selectedMediaTurnModels(catalog, selectedPrimary,
    queueIntent ? controller.nextQueueImageModelChoice : controller.explicitImageModelId, mediaSelections)
  const hasMediaModels = Object.keys(mediaModels).length > 0
  const [mediaCapability, setMediaCapability] = useState<{ epoch: number; supported: boolean }>()
  useEffect(() => {
    if (directMediaMode || !controller.ready || (!hasMediaModels && !mediaDraft)) return
    let current = true
    void canOfferMediaTurnOverrides(materialSource, mediaModels.image ? 'image' : mediaModels.video ? 'video' : mediaModels.audioTts ? 'audioTts' : mediaModels.audioMusic ? 'audioMusic' : undefined).then(supported => {
      if (current) setMediaCapability({ epoch: materialSource, supported })
    }, () => {
      if (current) setMediaCapability({ epoch: materialSource, supported: false })
    })
    return () => { current = false }
  }, [controller.ready, hasMediaModels, Boolean(mediaDraft), materialSource, Boolean(mediaModels.image)])
  const mediaSupported = controller.ready && mediaCapability?.epoch === materialSource && mediaCapability.supported
  const mediaLimitation = mediaDraft && immediateIntent ? '本轮媒体参数只能用于新一轮，请选择排到下一轮或清空参数。' : ''
  const mediaIssue = mediaLimitation || (directMediaMode ? mediaTurnDraftIssue(mediaDraft, mediaModels, true) : mediaDraft ?
    (!mediaSupported ? MEDIA_TURN_UNAVAILABLE : mediaTurnDraftIssue(mediaDraft, mediaModels)) : '')
  const directDraftIssue = directMediaMode ? [
    draftState.mentions.length ? '直接媒体生成不支持 @ 引用、Agent 或工具包。请先移除这些引用，或切换到对话模型；草稿已保留。' : '',
    hasPendingUploads || draftAttachments(controller.attachments, controller.sources, draftState.mentions, imageEditBase).length
      ? '直接媒体生成不支持附件。请先移除附件，或切换到对话模型；草稿已保留。' : '',
    imageEditBase !== undefined || controller.imageEditBasePending ? '直接媒体生成不支持图像编辑底图。请先解除底图，或切换到对话模型；草稿已保留。' : '',
    selectedToolkits.length || controller.resources.skills.length || controller.resources.mcpServers.length || controller.resources.knowledgeBases.length
      ? '直接媒体生成不支持工具包、技能、MCP 或知识库。请清除资源选择，或切换到对话模型；草稿已保留。' : ''
  ].find(Boolean) ?? '' : ''
  const draftIssue = directDraftIssue
  const invalidBase = imageEditBase !== undefined && !baseReference
  const materialNeedsPrompt = referencedAttachments.some(file => file.material) && !imageDraftHasPrompt(draft, draftState.mentions)
  const imageDraftIssue = invalidBase ? INVALID_IMAGE_EDIT_BASE :
    (imageMode ? imageDraftProblem(referencedAttachments, draftState.mentions.some(mention =>
      !isDraftImageReference(mention, referencedAttachments))) : '') ||
    ((imageMode && referencedAttachments.length || imageEditBase) && !imageDraftHasPrompt(draft, draftState.mentions) ? '描述希望怎样修改或组合参考图。' : '') ||
    (materialNeedsPrompt ? '请补充说明本轮希望如何使用所选素材。' : '')
  const hasDraft = hasPrompt || referencedAttachments.length > 0
  const canContinue = Boolean(!home && !taskActive && !hasPrompt && !referencedAttachments.length && !hasPendingUploads &&
    continuation?.messageId && onContinue)
  const sendDisabled = Boolean(imageDraftIssue || mediaIssue || draftIssue) || uploadBlocksSend || resolvingReference || controller.stopping || (immediateIntent && rootFollowup.busy) ||
    (queueIntent ? queuingDraft : sendingDraft && !taskActive) || (immediateIntent
      ? controller.loading || !controller.historyReady || !rootAccepting || Boolean(toolkitLimitation || rootFollowupLimitation(mentionsRef.current, referencedAttachments, resourceChangePending, rootFollowup.attachmentsSupported))
      : queueIntent ? queueBusy : taskActive || busy) || !controller.ready || (!hasPrompt && !referencedAttachments.length)
  const sendDisabledReasons = sendDisabled && (hasPrompt || referencedAttachments.length) ? [
    imageDraftIssue && 'imageDraftIssue',
    mediaIssue && 'mediaIssue',
    draftIssue && 'draftIssue',
    resolvingReference && 'resolvingReference',
    controller.stopping && 'stopping',
    immediateIntent && rootFollowup.busy && 'rootFollowup.busy',
    queueIntent && queuingDraft && 'queuingDraft',
    !queueIntent && sendingDraft && !taskActive && 'sendingDraft',
    !immediateIntent && !queueIntent && taskActive && 'taskActive',
    controller.streaming && 'streaming',
    hasActiveUploads && 'uploading',
    hasFailedUploads && 'uploadFailed',
    controller.loading && 'loading',
    !controller.historyReady && '!historyReady',
    awaitingAnswer && 'awaitingAnswer',
    controller.messageActionBusy && 'messageActionBusy',
    controller.workspaceSelectionBusy && 'workspaceSelectionBusy',
    queueIntent && controller.restartPending && 'restartPending',
    queueIntent && controller.nextTurnQueue.saving && 'queue.saving',
    queueIntent && !controller.nextTurnQueue.ready && '!queue.ready',
    !controller.ready && '!ready',
  ].filter(Boolean) as string[] : []
  const sendDisabledHint = sendDisabledReasons.length ? `发送已禁用（${sendDisabledReasons.join(', ')}）` : ''
  const imageChoices = imageMode && mentionQuery !== null ? [
    ...currentAttachmentReferences.filter(reference => reference.file.type.startsWith('image/')),
    ...historicalImages
  ] : []
  useEffect(() => {
    inputRef.current?.closeCompletion()
    setMentionQuery(null); setResourceQuery(null)
  }, [imageMode, directMediaMode])
  const fileQueueBlockReason = !controller.ready ? '连接恢复后可添加附件，草稿会保留。' : ''
  const canQueueFiles = !fileQueueBlockReason && !directMediaMode
  const attachmentBlockReason = fileQueueBlockReason
    || (!controller.historyReady ? '正在读取会话附件，读取完成后可添加。'
      : controller.loading || controller.workspaceSelectionBusy ? '正在确认会话与工作区，请稍后添加附件。'
      : '')
  const canAddFiles = !attachmentBlockReason && !directMediaMode
  const attachmentForcesNextTurn = rootFollowupAttachmentRequiresNextTurn([], rootFollowup.attachmentsSupported, isRemoteEngine())
  const selectAttachmentDelivery = (attachments?: readonly Pick<ChatAttachment, 'remoteUploadId'>[]): void => {
    if (!taskActive || queueIntent) return
    if (rootFollowupAttachmentRequiresNextTurn(attachments, rootFollowup.attachmentsSupported, isRemoteEngine())) {
      rootFollowup.setDelivery('next')
    }
  }
  const hasRemoteAttachment = referencedAttachments.some(file => Boolean(file.remoteUploadId))
  const prevRemoteAttachmentRef = useRef(hasRemoteAttachment)
  useEffect(() => {
    const hadRemote = prevRemoteAttachmentRef.current
    prevRemoteAttachmentRef.current = hasRemoteAttachment
    if (!hadRemote && hasRemoteAttachment && taskActive && !queueIntent) {
      rootFollowup.setDelivery('next')
    }
  }, [hasRemoteAttachment, queueIntent, rootFollowup.setDelivery, taskActive])
  const materialProblem = (images: readonly MaterialMedia[]): string => !materialTarget ? materialUnavailable :
    !canAddFiles ? attachmentBlockReason || '直接媒体生成不支持附件，请切换到对话或图像模型。' :
    imageMode ? imageDraftProblem([...referencedAttachments, ...images.map(image => ({ type: image.mime, size: image.size }))], false) : ''
  const addMaterial = async (scope: MaterialScope, card: MaterialCard, ids: readonly string[], query?: MaterialQuery): Promise<void> => {
    const target = materialTarget
    if (!target || target !== materialTargetRef.current || scope !== materialCatalogue.libraries?.[scope.library].scope) throw new Error('素材库或当前会话已变化，请重新选择。')
    const problem = materialProblem(ids.flatMap(id => card.images.find(image => image.id === id) ?? []))
    if (problem) throw new Error(problem)
    const lockToken = beginAddingFiles(); setAddingMaterial(true)
    try {
      await verifyMaterialTarget(target, scope)
      if (target !== materialTargetRef.current) throw new Error('会话已变化，请重新选择素材。')
      const files = await controller.addProjectMaterial(scope, card.id, card.version, ids)
      assertMaterialTarget(target)
      if (target !== materialTargetRef.current || !files.length) return
      selectAttachmentDelivery(files)
      if (query) {
        // Release modal focus isolation before restoring the captured caret, while submit is still locked.
        flushSync(() => setMaterialPage(null))
        if (target !== materialTargetRef.current || !sameMaterialTarget(target, currentMaterialTarget(target.source, target.sessionId))) return
        if (query.text !== draftLiveRef.current || query.revision !== draftRevisionRef.current || !completeMaterialQuery(inputRef.current, composerRef.current, query, files[0]))
          toast.info('参考图已加入；输入位置已变化，保留了当前草稿。')
      } else setMaterialPage(null)
      toast.success(`已加入「${card.name}」v${card.version} 的 ${files.length} 张参考图`)
    } finally { releaseAddingFiles(lockToken); setAddingMaterial(false) }
  }
  const selectMaterial = ({ scope, card }: MaterialChoice): void => {
    if (mentionQuery === null || !materialTarget || card.archived || addingFilesRef.current) return
    const query = captureMaterialQuery(composerRef.current, mentionQuery, draftLiveRef.current, draftRevisionRef.current)
    if (!query) { toast.info('输入位置已变化，请重新输入 @ 并选择素材。'); return }
    inputRef.current?.closeCompletion()
    void addMaterial(scope, card, [card.defaultImageId], query).catch(error => {
      if (materialTargetRef.current === materialTarget) toast.error(materialError(error))
    })
  }
  const materialOptions = home ? undefined : { choices: materialCatalogue.choices, notice: !materialTarget ? materialUnavailable : materialCatalogue.error ?? (materialCatalogue.loading ? '正在读取素材库…' : undefined), onSelect: selectMaterial }
  const addFiles = (files: File[]): void => {
    if (!files.length) return
    uploadSend.cancel()
    if (directMediaMode) { toast.info('直接媒体生成不支持附件，请切换到对话或图像模型。'); return }
    if (imageMode) {
      const activePendingFiles = pendingUploads.filter(item => item.status !== 'failed').map(item => item.file)
      const problem = imageDraftProblem([...referencedAttachments, ...activePendingFiles, ...files], false)
      if (problem) { toast.info(problem); return }
    }
    if (!canQueueFiles) {
      toast.info(fileQueueBlockReason || '当前暂不可添加附件，请稍候。')
      return
    }
    selectAttachmentDelivery()
    void Promise.resolve().then(() => controller.addFiles(files)).catch(reportError)
  }
  const contextDisplay = useMemo(
    () => contextPresentation(controller.messages),
    [controller.messages]
  )
  const contextUsage = contextDisplay.primary
  const contextLimit = contextPresentationLimit(
    contextUsage,
    controller.models,
    controller.modelId || controller.defaultModelId,
    DEFAULT_CONTEXT_WINDOW_BUDGET
  )
  const attachmentSignature = (files: readonly ChatAttachment[]): string => files.map(file => `${file.path}\u0000${file.attachmentId ?? ''}`).join('\n')
  const taskActiveRef = useRef(taskActive)
  taskActiveRef.current = taskActive
  const resolveRootFollowup = (operation: () => ReturnType<typeof rootFollowup.submit>, sentMessage: string, sentAttachments: readonly ChatAttachment[] = [], fallbackToQueue = false): void => {
    const sessionId = controller.activeTask?.id
    if (!sessionId) return
    const source = getEngineSource(), original = getSessionDraft(controller.draftSource, sessionId), revision = draftRevisionRef.current
    const sentResources = controller.resources
    let sameDraft = false
    try {
      const originalAttachments = controller.attachmentsForMentions(original.mentions)
      sameDraft = !original.mediaTurnDraft && attachmentSignature(originalAttachments) === attachmentSignature(sentAttachments) &&
        rootFollowupMessage(original.text, original.mentions, originalAttachments, resourceChangePending, rootFollowup.attachmentsSupported) === sentMessage
    } catch { /* Keep later attachment edits. */ }
    flushSessionDrafts(controller.draftSource)
    void operation().then(result => {
      if (!sameDraft || source !== getEngineSource() || taskLiveRef.current !== sessionId || draftRevisionRef.current !== revision
        || getSessionDraft(controller.draftSource, sessionId) !== original) return
      if (result.outcome !== 'queued') {
        if (!fallbackToQueue || result.outcome !== 'not_active') return
        rootFollowup.clearError()
        const shouldQueue = taskActiveRef.current || controller.nextTurnQueue.pendingCount > 0
        if (shouldQueue) setQueuingDraft(true)
        else setSendingDraft(true)
        void (shouldQueue
          ? controller.enqueueNextTurn(original.text, original.mentions, revision)
          : controller.send(original.text, original.mentions)
        ).catch((cause: unknown) => {
          reportError(cause)
          toast.error('未能确认提交。请检查会话状态及工作区后再试。')
        }).finally(() => {
          if (shouldQueue) setQueuingDraft(false)
          else setSendingDraft(false)
        })
        return
      }
      controller.consumeDraftResources(original, sentResources)
      // The immediate channel consumes the same attachment cards a deferred send would.
      for (const file of sentAttachments) controller.removeAttachment(file.path)
      controller.setDraft('', []); inputRef.current?.setDraft('', [])
      mentionsRef.current = []; draftLiveRef.current = ''
      flushSessionDrafts(controller.draftSource)
    })
  }
  const currentFollowupHint = !hasPrompt && !referencedAttachments.length ? (uploadSendBlockHint || '输入文字后，按 Enter 或发送按钮补充当前任务。')
    : controller.pendingInitialStart ? '首条消息正在发送，可继续编辑；发送后再补充。'
    : controller.stopping ? '正在停止当前任务，请稍候。'
    : rootFollowup.busy ? '正在发送补充，请稍候。'
    : uploadSendBlockHint ? uploadSendBlockHint
    : controller.loading || !controller.historyReady ? '正在读取会话，完成后可发送。'
    : !controller.ready ? '连接恢复后可发送，草稿会保留。' : ''
  const submit = (): void => {
    onPreserveReading?.()
    if (imageDraftIssue || mediaIssue || draftIssue) { toast.info(imageDraftIssue || mediaIssue || draftIssue); return }
    if (uploadBlocksSend) {
      toast.info(uploadSendBlockHint || '附件正在上传，完成后可发送。')
      return
    }
    if (sendDisabled) {
      const limitation = immediateIntent ? mediaLimitation || toolkitLimitation ||
        rootFollowupLimitation(mentionsRef.current, referencedAttachments, resourceChangePending, rootFollowup.attachmentsSupported) : ''
      if (limitation) toast.info(limitation)
      return
    }
    if (addingFilesRef.current || mentionQuery !== null || resourceQuery !== null) return
    if (immediateIntent) {
      let message: string
      const sendingAttachments = controller.attachmentsForMentions(mentionsRef.current)
      try { message = rootFollowupMessage(draft, mentionsRef.current, sendingAttachments, resourceChangePending, rootFollowup.attachmentsSupported) }
      catch (cause) { reportError(cause); return }
      resolveRootFollowup(() => rootFollowup.submit(message, sendingAttachments), message, sendingAttachments, true)
      return
    }
    if (mentionQuery !== null || resourceQuery !== null || (!hasPrompt && !referencedAttachments.length) || !controller.ready) return
    flushSessionDrafts(controller.draftSource)
    if (queueIntent) setQueuingDraft(true)
    else setSendingDraft(true)
    void (
      queueIntent ? controller.enqueueNextTurn(draft, mentionsRef.current, draftRevisionRef.current) : home
        ? controller.createTask(draft, mentionsRef.current)
        : controller.send(draft, mentionsRef.current)
    ).catch((cause: unknown) => {
      if (cause instanceof UnavailableSessionModelError || cause instanceof UnavailableMediaDelegateError || cause instanceof ImageHostCapabilityError) toast.info(cause.message)
      else if (ipcErrorMessage(cause).includes('The private workspace root or its parent cannot be selected')) {
        toast.info('这个目录用于存放会话，不能用作项目工作区。请选择项目文件夹，或清除工作区选择后再发送。草稿已保留。')
      } else {
        reportError(cause)
        toast.error('未能确认提交。请检查会话状态及工作区后再试。')
      }
    }).finally(() => {
      if (queueIntent) setQueuingDraft(false)
      else setSendingDraft(false)
    })
  }
  extensionHandler.current = (action, args) => {
    if (action === 'get' || action === 'composer.get') return { text: draftLiveRef.current, mentions: mentionsRef.current, sessionId: extensionContext.sessionId }
    if (action === 'submit' || action === 'composer.submit') {
      const button = composerRef.current?.querySelector<HTMLButtonElement>('[data-composer-submit]')
      const cannotSubmit = taskActive ? sendDisabled : !button || button.disabled
      if (cannotSubmit || mentionQuery !== null || resourceQuery !== null || !taskActive && sendingDraft || queuingDraft) throw new Error('当前草稿尚不可发送，请先处理待确认事项或等待任务就绪。')
      submit(); return { dispatched: true }
    }
    if (!['set', 'insert', 'composer.set', 'composer.insert'].includes(action)) throw new Error('输入框不支持此操作。')
    if (typeof args.text !== 'string') throw new Error('请提供 text 字符串。')
    if (controller.workspaceSelectionBusy || (!taskActive && sendingDraft) || queuingDraft) throw new Error('正在提交草稿，请稍后重试。')
    const next = preserveMentions(action.endsWith('insert') ? draftLiveRef.current + args.text : args.text, mentionsRef.current)
    if (!controller.editDraft(next.text, next.mentions)) throw new Error('草稿无法更新，原内容已保留。')
    inputRef.current?.setDraft(next.text, next.mentions)
    draftRevisionRef.current++; draftLiveRef.current = next.text; mentionsRef.current = next.mentions
    return { text: next.text, mentions: next.mentions }
  }
  useEffect(() => {
    mentionsRef.current = controller.mentions
    polishEpoch.current += 1
    setPolishing(false)
    setMentionQuery(null)
    setResourceQuery(null)
    addingFilesTokenRef.current += 1
    releaseAddingFiles()
    setResolvingReference(false)
    setAddingMaterial(false)
    inputRef.current?.closeCompletion()
    return () => {
      polishEpoch.current += 1
      addingFilesTokenRef.current += 1
      releaseAddingFiles()
      flushSessionDrafts(controller.draftSource)
    }
  }, [controller.activeTask?.id, controller.draftSource, home, releaseAddingFiles])
  useLayoutEffect(() => {
    const isVisible = (): boolean => {
      const box = composerRef.current?.querySelector<HTMLElement>('.work-chat__input[contenteditable="true"]')
      return Boolean(box?.checkVisibility({ visibilityProperty: true }) && !box.closest('[inert], [aria-hidden="true"]'))
    }
    return registerNoteTarget(text => {
      const input = inputRef.current
      if (!input || !isVisible()) {
        return { ok: false }
      }
    // sendingDraft stays true while controller.send awaits an active turn, even
    // though the composer remains editable for follow-up/queued messages.
    if (controller.workspaceSelectionBusy || (!taskActive && sendingDraft) || queuingDraft) {
      return { ok: false, reason: '正在提交草稿或切换工作区，请稍候再插入。' }
    }

    if (shouldAttachPastedText(text) && !imageMode) {
      if (directMediaMode) return { ok: false, reason: '直接媒体生成仅接受文字，不会添加引用或附件。' }
      if (!canAddFiles || addingFilesRef.current) {
        return { ok: false, reason: attachmentBlockReason || '附件正在添加，请稍候再插入。' }
      }
      uploadSend.cancel()
      selectAttachmentDelivery()
      const source = getEngineSource(), taskId = taskLiveRef.current
      const lockToken = beginAddingFiles()
      input.closeCompletion()
      input.focus({ collapseToEnd: true })
      void Promise.resolve().then(() => controller.addPastedText(text, 'note')).then(file => {
        if (source !== getEngineSource() || taskLiveRef.current !== taskId) return
        selectAttachmentDelivery([file])
        const mention = attachmentMention(attachmentReferences([file])[0])
        if (!inputRef.current?.insertMention(mention)) {
          toast.info('备忘录已保存到任务附件，可从附件中重新引用。')
        }
      }).catch(error => {
        if (source === getEngineSource() && taskLiveRef.current === taskId) {
          toast.error(`备忘录未能保存：${ipcErrorMessage(error)}。已有草稿已保留，可重新插入或改用复制。`)
        }
      }).finally(() => { releaseAddingFiles(lockToken) })
      return { ok: true }
    }

    // Appending never shifts inline reference offsets. Keep the existing chips and attachment cards.
    const previous = draftLiveRef.current
    const next = previous && !previous.endsWith('\n') ? `${previous}\n${text}` : previous + text
    const mentions = mentionsRef.current
    if (!controller.editDraft(next, mentions)) return { ok: false, reason: '当前草稿暂不可编辑，请稍候重试。' }
    uploadSend.cancel()
    draftRevisionRef.current++
    draftLiveRef.current = next
    input.closeCompletion()
    input.setDraft(next, mentions)
    input.focus({ collapseToEnd: true })
    return { ok: true }
  }, {
    getModelContext: () => isVisible() ? { modelId: controller.modelId, defaultModelId: controller.defaultModelId } : null
  })
  })
  const canWaitForUploads = controller.canWaitForUploads && !home && Boolean(controller.activeTask && !controller.activeTask.archived) &&
    !taskActive && !queueIntent && !imageMode && !directMediaMode && !imageEditBase && !mediaDraft &&
    !imageDraftIssue && !draftIssue && !mediaIssue && !resolvingReference && !controller.stopping &&
    !controller.loading && controller.historyReady && !controller.workspaceSelectionBusy && !controller.messageActionBusy &&
    !sendingDraft && !queuingDraft && !addingFilesRef.current && mentionQuery === null && resourceQuery === null
  const uploadSend = useUploadSend(canWaitForUploads, pendingUploads, referencedAttachments, () => JSON.stringify([
    extensionContext.targetId, getEngineSource(), controller.workspacePath, currentSelection, draftRevisionRef.current,
    draftLiveRef.current, mentionsRef.current, controller.resources
  ]), submit)
  useEffect(() => {
    // Inserting file labels would edit the captured draft. Keep receipts as attachments until dispatch.
    if (uploadSend.waiting || (!taskActive && sendingDraft) || !inputRef.current || controller.workspaceSelectionBusy || directMediaMode) return
    controller.inlinePendingFiles(file => {
      const reference = attachmentReferences([file])[0]
      return mentionsRef.current.some(mention => referencesAttachment(mention, reference)) ||
        inputRef.current?.insertMention(attachmentMention(reference)) === true
    })
  }, [uploadSend.waiting, taskActive, sendingDraft, controller.attachments, controller.inlinePendingFiles, controller.workspaceSelectionBusy, draftState, mentionRevision, directMediaMode])
  useResourceMentions({ scope: JSON.stringify([controller.draftSource, controller.activeTask?.id ?? null]),
    active: !directMediaMode && !controller.workspaceSelectionBusy && !controller.loading && !(!taskActive && sendingDraft) && !controller.launching &&
      !controller.pendingInitialStart && !controller.nextTurnQueue.saving && !rootFollowup.busy && (home || controller.historyReady),
    projectPath: controller.workspacePath ?? undefined, sessionId: controller.securitySessionId ?? undefined, bindings: controller.resources,
    consumedKnowledgeBases: controller.resources.knowledgeBaseMentionsConsumed,
    mentions: draftState.mentions, insert: mention => inputRef.current?.insertMention(mention) === true })
  useEffect(() => {
    const request = controller.draftFocusRequest
    if (request?.source === controller.draftSource && request.taskId === (controller.activeTask?.id ?? null))
      inputRef.current?.focus(request.collapseToEnd ? { collapseToEnd: true } : undefined)
  }, [controller.draftFocusRequest])
  useEffect(() => {
    const scope = JSON.stringify([controller.draftSource, controller.activeTask?.id ?? null])
    if (restoredToolkitDraftScopes.current.has(scope) || directMediaMode || controller.resources.toolkits === undefined ||
      controller.loading || controller.streaming || controller.launching || !home && !controller.historyReady) return
    restoredToolkitDraftScopes.current.add(scope)
    const draft = getSessionDraft(controller.draftSource, controller.activeTask?.id ?? null)
    const existing = draftToolkitIds(draft)
    const missing = selectedToolkits.filter(id => !existing.includes(id) && !controller.currentRun?.requestConfig?.toolkits?.includes(id))
    if (!missing.length) return
    // Restore selections authored with the earlier resource-strip UI as editable inline labels.
    const restored = appendSessionMentions(draft, missing.map(id => ({ source: 'toolkit', path: id, displayText: toolkitName(id) })))
    controller.setDraft(restored.text, restored.mentions)
  }, [controller.draftSource, controller.activeTask?.id, controller.resources.toolkits, controller.currentRun,
    controller.loading, controller.streaming, controller.launching, controller.historyReady, home])
  useEffect(
    () =>
      subscribeEngineSource(() => {
        polishEpoch.current += 1
        setPolishing(false)
        setMentionQuery(null)
        setResourceQuery(null)
        addingFilesTokenRef.current += 1
        releaseAddingFiles()
        setResolvingReference(false)
        setAddingMaterial(false)
      }),
    [releaseAddingFiles]
  )
  const polish = async (): Promise<void> => {
    if (!hasPrompt || polishing || !controller.ready) return
    const requestEpoch = ++polishEpoch.current
    const requestSource = getEngineSource()
    const requestTaskId = taskLiveRef.current
    const requestDraft = draft
    const requestRevision = draftRevisionRef.current
    setPolishing(true)
    try {
      const result = await utilityChat({
        model:
          controller.utilityModel || controller.modelId || controller.defaultModelId || undefined,
        systemPrompt:
          '你是发给 AI 编程助手的指令润色器。把草稿改写得清晰、具体、可执行，保留原语言和 @引用；只输出润色后的文本。',
        userPrompt: requestDraft,
        temperature: 0.3,
        maxTokens: 1500
      })
      if (
        requestSource !== getEngineSource() ||
        requestEpoch !== polishEpoch.current ||
        taskLiveRef.current !== requestTaskId ||
        draftLiveRef.current !== requestDraft ||
        draftRevisionRef.current !== requestRevision
      )
        return
      const polished = result.text.trim()
      if (polished && polished !== requestDraft) {
        const next = preserveMentions(polished, mentionsRef.current)
        mentionsRef.current = next.mentions
        controller.setDraft(next.text, next.mentions)
        inputRef.current?.setDraft(next.text, next.mentions)
        inputRef.current?.focus()
        toast.success('已润色输入内容')
      } else toast.info('润色结果与原文一致')
    } catch (error) {
      if (requestSource === getEngineSource() && requestEpoch === polishEpoch.current)
        toast.error(`AI 润色失败：${error instanceof Error ? error.message : '请稍后重试'}`)
    } finally {
      if (requestEpoch === polishEpoch.current) setPolishing(false)
    }
  }
  const selectResource = (item: ResourceItem): void => {
    if (item.kind === 'kb' && controller.resources.knowledgeBases.includes(item.id)) {
      if (inputRef.current?.removeSlashResource(resourceMention(item.kind, item.id, item.label))) {
        controller.removeResource('kb', item.id)
        setResourceQuery(null)
      }
      return
    }
    if (inputRef.current?.completeSlash(resourceMention(item.kind, item.id, item.label))) setResourceQuery(null)
  }
  return (
    <div
      className={`work-composer-wrap${home ? ' work-composer-wrap--home' : ''}`}
      onCompositionStartCapture={uploadSend.cancel}
      onBlurCapture={() => flushSessionDrafts(controller.draftSource)}
    >
      {controller.actionError ? (
        <div className="work-error" role="alert">
          <Icon name="alert-circle" size={15} />
          <span><ErrorText message={controller.actionError} /></span>
          <IconButton icon="close" label="关闭错误提示" onClick={controller.clearError} />
        </div>
      ) : null}
      <ExtensionSlot location="composer.panel" context={extensionContext} />
      {uploadSend.waiting ? (
        <div className="pending-upload-card__status" data-testid="pending-upload-send">
          <span role="status">附件准备好后将自动发送，编辑草稿会取消发送。</span>
          <button type="button" className="pending-upload-card__btn" onClick={uploadSend.cancel}>取消发送</button>
        </div>
      ) : null}
      <InputComposer
        ref={composerRef}
        className="work-composer"
        onInput={event => {
          // Ordinary file completion ends at whitespace. Continue only an already-open query matching a real multi-word card name/alias.
          if (mentionQuery === null || !(event.nativeEvent instanceof InputEvent) || event.nativeEvent.isComposing) return
          const query = spacedMaterialQuery(composerRef.current, materialCatalogue.choices)
          if (query !== null) setMentionQuery(query)
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
            event.dataTransfer.dropEffect = canQueueFiles ? 'copy' : 'none'
          }
        }}
        onDrop={(event) => {
          if (event.dataTransfer.files.length) {
            event.preventDefault()
            addFiles(Array.from(event.dataTransfer.files))
          }
        }}
      >
        {!home ? typeof statusTray === 'function' ? statusTray(taskActive && hasDraft) : statusTray : null}
        {(imageEditBase !== undefined || controller.imageEditBasePending) && <div className="work-attachments">
          <span role="status">{controller.imageEditBasePending ? '正在读取所选底图…' :
            baseReference ? `本轮底图：${baseReference.label} · ${baseReference.file.name}` : INVALID_IMAGE_EDIT_BASE}</span>
          <button type="button" className="btn btn--sm" disabled={controller.workspaceSelectionBusy || controller.messageActionBusy} onClick={controller.clearImageEditBase}>解除底图</button>
        </div>}
        {!stripAttachmentReferences.length && draggingInlineAttachmentId ? (
          <AttachmentStripDock
            acceptingInlineAttachmentId={draggingInlineAttachmentId}
            onDropInlineAttachment={handleDropInlineAttachment}
            disabled={controller.workspaceSelectionBusy || controller.messageActionBusy}
          />
        ) : null}
        {stripAttachmentReferences.length || pendingUploads.length ? (
          <div className="work-attachments">
            {stripAttachmentReferences.length ? (
              <AttachmentStrip
                sessionId={attachmentPreviewSessionId}
                root={controller.workspacePath ?? null}
                references={stripAttachmentReferences}
                acceptingInlineAttachmentId={draggingInlineAttachmentId}
                onDragStateChange={setDraggingStripAttachmentId}
                onDropInlineAttachment={handleDropInlineAttachment}
                onPreview={(target: ChatAttachment, src: string | null) =>
                  references && !target.type.startsWith('image/') ? references.openMention({ source: 'file', origin: 'attachment', path: target.path, displayText: target.name }, undefined, target)
                    : setPreview({ file: target, src, scope: previewScope })
                }
                onRemove={file => { inputRef.current?.removeAttachmentReferences(attachmentIdentity(file)); controller.removeAttachment(file.path) }}
                onReorder={controller.reorderAttachments}
              />
            ) : null}
            {pendingUploads.length ? (
              <PendingUploadStrip
                items={pendingUploads}
                onRetry={id => { void Promise.resolve(uploadController.retryUpload?.(id)).catch(reportError) }}
                onRemove={id => { uploadSend.cancel(); uploadController.removeUpload?.(id) }}
              />
            ) : null}
          </div>
        ) : null}
        {materialTarget && currentAttachmentReferences.some(({ file }) => file.material) && <div className="material-receipts" aria-label="本轮素材">
          {currentAttachmentReferences.map(({ id, label, file }) => file.material && <span key={id}>{file.material.name} · v{file.material.version} · 预计{label}{file.material.view ? ` · ${file.material.view}` : ''}</span>)}
        </div>}
        <ComposerInput
          ref={inputRef}
          value={draft}
          mentions={draftState.mentions}
          attachmentReferences={currentAttachmentReferences}
          clipboardAttachmentReferences={clipboardAttachmentReferences}
          attachmentRoot={controller.workspacePath ?? null}
          attachmentSessionId={controller.securitySessionId ?? undefined}
          ariaLabel={home ? '任务目标' : '继续对话'}
          baseClassName="work-chat__input"
          includeMentionClass={false}
          disabled={controller.workspaceSelectionBusy}
          placeholder={
            directSlot === 'video' ? '描述想生成的视频…' : directSlot === 'audioTts' ? '输入要配音的文字…' : directSlot === 'audioMusic' ? '描述想生成的音乐…' :
              imageMode ? referencedAttachments.length ? '想怎样修改这些图片？例如：把鱼换成乌龟，其他保持不变…' : '描述想生成的图片，或添加参考图进行修改…' : home
                ? '想完成什么？@ 引用文件或 Agent，/ 添加资源'
                : '补充要求；@ 添加引用、Agent 或工具包…'
          }
          onChange={(text, mentions) => {
            uploadSend.cancel()
            if (!controller.editDraft(text, mentions)) {
              inputRef.current?.setDraft(controller.draft, controller.mentions)
              return
            }
            const previousToolkits = mentionsRef.current.filter(mention => mention.source === 'toolkit').map(mention => mention.path)
            const nextToolkits = mentions.filter(mention => mention.source === 'toolkit').map(mention => mention.path)
            const resourceChanged = !sameResourceBindings(draftResourceBindings({ text: draftLiveRef.current, mentions: mentionsRef.current }), draftResourceBindings({ text, mentions }))
            if (taskActive && (resourceChanged || previousToolkits.length !== nextToolkits.length || previousToolkits.some(id => !nextToolkits.includes(id)))) rootFollowup.setDelivery('next')
            draftRevisionRef.current += 1
            draftLiveRef.current = text
            mentionsRef.current = mentions
            // Finishing or cancelling IME can leave the text unchanged while uploads await insertion.
            refreshMentionLabels(revision => revision + 1)
          }}
          onSubmit={uploadSend.enter}
          onPasteFiles={addFiles}
          onPasteClipboard={(snapshot, insertion) => {
            uploadSend.cancel()
            if (directMediaMode) {
              toast.info('直接媒体生成仅接受文字，不会添加引用或附件。')
              insertion.cancel()
              return true
            }
            if (imageMode) {
              const activePendingFiles = pendingUploads.filter(item => item.status !== 'failed').map(item => item.file)
              const problem = imageDraftProblem(
                [...referencedAttachments, ...activePendingFiles, ...snapshot.attachments.map(item => ({ type: item.file.type, size: item.file.size }))],
                false
              )
              if (problem) {
                toast.info(problem)
                insertion.cancel()
                return true
              }
            }
            if (!canAddFiles || addingFilesRef.current) {
              toast.info(attachmentBlockReason || '附件正在添加，请稍候再粘贴。')
              insertion.cancel()
              return true
            }
            selectAttachmentDelivery()
            const source = getEngineSource(), taskId = taskLiveRef.current
            const existingTargetFiles = controller.attachments
            const lockToken = beginAddingFiles()
            void Promise.resolve()
              .then(() => controller.importAttachmentsFromSession(snapshot.sourceSessionId, snapshot.sourceRoot, snapshot.attachments))
              .then(imported => {
                if (source !== getEngineSource() || taskLiveRef.current !== taskId) { insertion.cancel(); return }
                const importedFiles = [...imported.values()]
                selectAttachmentDelivery(importedFiles)
                const remapped = remapCrossSessionClipboard(snapshot.draft, imported, existingTargetFiles)
                if (!remapped || !insertion.insertDraft(remapped)) {
                  toast.info('附件已复制到当前会话，草稿位置已变化，可从附件中重新引用。')
                }
              })
              .catch(error => {
                insertion.cancel()
                if (source === getEngineSource() && taskLiveRef.current === taskId) {
                  toast.error(`复制的附件未能粘贴到当前会话：${ipcErrorMessage(error)}。已有草稿已保留。`)
                }
              })
              .finally(() => { releaseAddingFiles(lockToken) })
            return true
          }}
          onOpenMention={references?.openMention}
          onMoveAttachmentToInline={id => controller.setAttachmentInline(id, true)}
          onAttachmentChipDragChange={setDraggingInlineAttachmentId}
          onPasteText={(text, insertion) => {
            uploadSend.cancel()
            if (directMediaMode) {
              if (parseConversationLink(text.trim()) || shouldAttachPastedText(text)) {
                toast.info('直接媒体生成仅接受文字，不会添加引用或附件。')
                insertion.cancel()
                return true
              }
              return false
            }
            if (imageMode) return false
            if (parseConversationLink(text.trim())) {
              if (!controller.ready || addingFilesRef.current) {
                toast.info('请等待连接或附件读取完成后再粘贴会话链接。')
                insertion.cancel()
                return true
              }
              const source = getEngineSource(), taskId = taskLiveRef.current
              const lockToken = beginAddingFiles()
              setResolvingReference(true)
              void Promise.resolve().then(() => resolveConversationReference(text.trim())).then(({ mention, notice }) => {
                if (source !== getEngineSource() || taskLiveRef.current !== taskId) { insertion.cancel(); return }
                if (insertion.insertMention(mention)) toast.info(notice)
                else toast.info('草稿位置已变化，请重新粘贴会话链接。')
              }).catch(error => {
                insertion.cancel()
                if (source === getEngineSource() && taskLiveRef.current === taskId) toast.error(ipcErrorMessage(error))
              }).finally(() => { releaseAddingFiles(lockToken); setResolvingReference(false) })
              return true
            }
            if (!shouldAttachPastedText(text)) return false
            if (!canAddFiles || addingFilesRef.current) {
              toast.info(attachmentBlockReason || '附件正在添加，请稍候再粘贴。')
              insertion.cancel()
              return true
            }
            selectAttachmentDelivery()
            const source = getEngineSource(), taskId = taskLiveRef.current
            const lockToken = beginAddingFiles()
            void Promise.resolve().then(() => controller.addPastedText(text)).then(file => {
              if (source !== getEngineSource() || taskLiveRef.current !== taskId) { insertion.cancel(); return }
              selectAttachmentDelivery([file])
              if (!insertion.insertMention({ source: 'file', origin: 'attachment', attachmentId: attachmentIdentity(file), path: file.path, displayText: file.name })) {
                toast.info('原文已保存到任务附件，草稿已变化，可从附件中重新引用。')
              }
            }).catch(error => {
              insertion.cancel()
              if (source === getEngineSource() && taskLiveRef.current === taskId)
                toast.error(`粘贴的文本未能保存：${ipcErrorMessage(error)}。已有草稿已保留，可重新粘贴。`)
            }).finally(() => { releaseAddingFiles(lockToken) })
            return true
          }}
          onMentionQuery={directMediaMode ? undefined : (query) => {
            setMentionQuery(query)
            if (query !== null) setResourceQuery(null)
          }}
          onSlashQuery={imageMode || directMediaMode ? undefined : (query) => {
            setResourceQuery(query)
            if (query !== null) setMentionQuery(null)
          }}
        />
        {draftIssue && <div className="media-turn-parameters__notice" role="status">{draftIssue}</div>}
        {!(imageMode || directMediaMode) && <MediaTurnParameters
          models={mediaSupported && !immediateIntent ? mediaModels : {}}
          draft={mediaDraft}
          issue={mediaIssue}
          imageEdit={referencedAttachments.length > 0}
          directMode={false}
          disabled={controller.workspaceSelectionBusy || controller.pendingInitialStart || controller.messageActionBusy}
          onEdit={(slot, connectionId, field, value) => {
            if (controller.editMediaTurnParameter(slot, connectionId, field, value, queueIntent)) draftRevisionRef.current++
          }}
          onClear={() => {
            if (controller.clearMediaTurnParameters()) draftRevisionRef.current++
          }}
        />}
        <ComposerToolbar
          leading={
            <>
                  <input
                    type="file"
                    accept={imageMode ? IMAGE_REFERENCE_ACCEPT : undefined}
                    multiple
                    ref={filesRef}
                    className="work-file-input"
                    tabIndex={-1}
                    onChange={(event) => {
                      const files = Array.from(event.target.files ?? [])
                      event.target.value = ''
                      addFiles(files)
                    }}
                  />
                  <button
                    type="button"
                    className="chat__icon-btn work-attach-button"
                    aria-label={imageMode ? '添加参考图' : '添加附件'}
                    title={imageMode ? '添加参考图（最多 4 张）' : taskActive && attachmentForcesNextTurn ? '添加附件（将排到下一轮）' : '添加附件'}
                    onClick={() => filesRef.current?.click()}
                    disabled={!canQueueFiles}
                    aria-busy={controller.uploading}
                  >
                    {controller.uploading && !hasPendingUploads ? <Spinner /> : <Icon name="plus" size={18} />}
                  </button>
              {(imageMode || directMediaMode) && <MediaTurnParameters
                inline
                models={directMediaMode || mediaSupported && !immediateIntent ? mediaModels : {}}
                draft={mediaDraft}
                issue={mediaIssue}
                imageEdit={referencedAttachments.length > 0}
                directMode={directMediaMode}
                disabled={controller.workspaceSelectionBusy || controller.pendingInitialStart || controller.messageActionBusy}
                onEdit={(slot, connectionId, field, value) => {
                  if (controller.editMediaTurnParameter(slot, connectionId, field, value, queueIntent)) draftRevisionRef.current++
                }}
                onClear={() => {
                  if (controller.clearMediaTurnParameters()) draftRevisionRef.current++
                }}
              />}
              {!imageMode && !directMediaMode ? <ComposerPreferences
                sessionId={controller.securitySessionId}
                workspacePath={controller.workspacePath ?? undefined}
                modelId={controller.modelId || controller.defaultModelId}
                thinkingMode={controller.thinkingMode}
                onThinkingChange={controller.setThinkingMode}
              /> : null}
            </>
          }
          trailing={
            <>
              {pluginActions.map(item => <button key={item.id} type="button" className="chat__toolbar-btn" aria-label={item.label} title={item.label} disabled={item.disabled} onClick={item.onSelect}><Icon name={extensionIcon(item.icon ?? 'puzzle')} size={16} /></button>)}
              {!imageMode && !directMediaMode ? <ComposerPolish busy={polishing} disabled={!hasPrompt || busy || !controller.ready}
                title="AI 润色" onClick={() => void polish()} /> : null}
              {!imageMode && (contextUsage !== null || controller.contextCompaction) ? (
                <ContextUsageIndicator
                 
                  key={`${controller.draftSource}:${controller.activeTask?.id ?? 'home'}`}
                  used={contextUsage?.used ?? 0}
                  limit={contextLimit}
                  estimated={contextUsage?.estimated}
                  provisional={contextUsage?.provisional}
                  usageKnown={contextUsage !== null}
                  requestEstimate={contextDisplay.requestEstimate}
                  compaction={controller.contextCompaction}
                  streaming={controller.streaming}
                />
              ) : null}
              <ModelPicker
                active={true}
                scopeKey={controller.mediaScopeKey}
                ariaLabel="使用的模型"
                thinkingPanel={!imageMode && !directMediaMode && !immediateIntent ? (() => {
                  const targetModelId = (queueIntent ? controller.nextQueueModelId : controller.modelId) || controller.defaultModelId
                  return (
                    <ComposerThinkingSlider
                      modelId={targetModelId}
                      thinkingMode={controller.thinkingModeForModel(targetModelId)}
                      onThinkingChange={mode => controller.setThinkingMode(mode, targetModelId)}
                      ready={controller.ready && controller.modelReady}
                    />
                  )
                })() : null}
                continuing={canContinue}
                value={queueIntent ? controller.nextQueueModelId : controller.pickerModelId}
                defaultModelId={controller.defaultModelId}
                onChange={queueIntent ? controller.setNextQueueModel : controller.setModel}
                disabled={
                  !controller.ready ||
                  immediateIntent ||
                  !controller.modelReady ||
                  (!queueIntent && controller.streaming) ||
                  controller.loading ||
                  (!queueIntent && ['running', 'waiting'].includes(controller.activeTask?.status ?? ''))
                }
                onManage={() => openAppSettings('models')}
              />
              {taskActive && !runningImage && imageEditBase === undefined ?
                <RootFollowupDelivery controller={rootFollowup} disabled={controller.stopping || !controller.ready} queueOnly={currentDirectMedia} /> : null}
              {taskActive ? hasDraft ? <ComposerSend
                className="work-send"
                label={immediateIntent ? '立即补充' : '排到下一轮'}
                loading={rootFollowup.busy}
                loadingLabel="正在补充当前任务…"
                onClick={submit}
                disabled={sendDisabled}
              /> : <ComposerStop loading={controller.stopping} disabled={!controller.ready}
                onClick={() => { void controller.stop().catch(reportError) }} />
              : canContinue ? <ComposerContinue
                disabled={!controller.ready || !controller.historyReady || controller.messageActionBusy || controller.workspaceSelectionBusy}
                loading={continuation?.restart?.busy}
                unconfirmed={continuation?.restart?.status === 'unconfirmed'}
                onClick={() => { if (onContinue) void onContinue().catch(error => toast.error(error instanceof Error ? error.message : '任务未能继续，请重试。')) }} /> : <ComposerSend
                className="work-send"
                label={immediateIntent ? '立即补充' : queueIntent ? '排到下一轮' : directSlot === 'video' ? '生成视频' : directSlot === 'audioTts' ? '生成配音' : directSlot === 'audioMusic' ? '生成音乐' : imageMode ? referencedAttachments.length ? '按参考图生成' : '生成图片' : home ? '开始任务' : '发送'}
                loading={addingMaterial || resolvingReference || rootFollowup.busy || (!taskActive && controller.loading)}
                loadingLabel={addingMaterial ? '正在加入素材参考图…' : resolvingReference ? '正在读取引用会话…' : '正在发送…'}
                onClick={submit}
                disabled={sendDisabled}
              />}
            </>
          }
        />
          <CompletionPopover
            open={mentionQuery !== null}
            anchorRef={composerRef}
            className="work-completion-popover"
            onClose={() => inputRef.current?.closeCompletion()}
          >
              {imageMode ? <AttachmentRefPicker
                root={controller.workspacePath ?? null}
                sessionId={attachmentPreviewSessionId}
                references={imageChoices}
                materials={materialOptions}
                query={mentionQuery ?? ''}
                onSelect={mention => {
                  inputRef.current?.completeMention(mention)
                  setMentionQuery(null)
                }}
                onClose={() => {
                  inputRef.current?.closeCompletion()
                  inputRef.current?.focus()
                }}
              /> : <MentionRefPicker
                open={mentionQuery !== null}
                root={controller.workspacePath ?? null}
                sessionId={!controller.remote && controller.workspacePath ? undefined : attachmentPreviewSessionId}
                attachmentSessionId={attachmentPreviewSessionId}
                toolkitSessionId={controller.securitySessionId ?? undefined}
                toolkitAgentId={controller.agentId || undefined}
                toolkitSelectionReady={controller.resources.toolkits !== undefined}
                attachments={currentAttachmentReferences}
                materials={materialOptions}
                historyImages={historicalImages}
                query={mentionQuery ?? ''}
                selectedToolkits={selectedToolkits}
                onSelectToolkit={(id, name) => {
                  if (!inputRef.current) return
                  // Explicit selection also enables an existing, restored chip without duplicating it.
                  if (!controller.setResource('toolkit', id)) return
                  inputRef.current.completeMention({ source: 'toolkit', path: id, displayText: name })
                  if (taskActive) rootFollowup.setDelivery('next')
                  setMentionQuery(null)
                }}
                onSelect={(mention) => {
                  inputRef.current?.completeMention({ ...mention, origin: mention.origin ?? (mention.source === 'agent' ? undefined : 'workspace') })
                  setMentionQuery(null)
                }}
                onClose={() => {
                  inputRef.current?.closeCompletion()
                  inputRef.current?.focus()
                }}
              />}
          </CompletionPopover>
          <CompletionPopover
            open={!imageMode && resourceQuery !== null}
            anchorRef={composerRef}
            className="work-completion-popover"
            onClose={() => inputRef.current?.closeCompletion()}
          >
            <ResourcePicker
              query={resourceQuery ?? ''}
              projectPath={controller.workspacePath ?? undefined}
              sessionId={controller.securitySessionId ?? undefined}
              selectedKnowledgeBases={controller.resources.knowledgeBases}
              onSelect={selectResource}
              onClose={() => {
                inputRef.current?.closeCompletion()
                inputRef.current?.focus()
              }}
            />
          </CompletionPopover>
      </InputComposer>
      <RootFollowupFeedback key={JSON.stringify([getEngineSource(), controller.activeTask?.id])} controller={rootFollowup} active={taskActive && !runningImage && !currentDirectMedia} limitation={mediaLimitation || (rootFollowup.waiting ? '请先处理上方确认，任务恢复后可立即补充；草稿已保留。' : !rootAccepting && taskActive ? '当前任务暂时不能接收补充，请选择排到下一轮；草稿已保留。' : toolkitLimitation || rootFollowupLimitation(mentionsRef.current, referencedAttachments, resourceChangePending, rootFollowup.attachmentsSupported))}
        currentHint={currentFollowupHint}
        fallbackHint={uploadSend.waiting ? '' : canWaitForUploads && hasPendingUploads && !hasFailedUploads ? '正在准备附件，按 Enter 可在准备好后自动发送。' : uploadSendBlockHint || sendDisabledHint || imageDraftIssue || (!controller.ready ? '引擎尚未就绪，草稿会保留。' : toolkitChangePending ? '工具包变更将在下一轮生效' :
          !imageMode && referencedAttachments.some(file => file.sourceImage) ? '要编辑刚选的画布原图，可在模型菜单选择图像模型，并在指令中使用图号。' :
          queueIntent ? 'Enter 排到下一轮 · Shift + Enter 换行' : taskActive ? '首条消息正在发送，可继续编辑；发送后再补充。' : imageMode ? 'Enter 生成图片 · Shift + Enter 换行' : 'Enter 发送 · Shift + Enter 换行')}
        footerLeading={<ComposerWorkspace key={JSON.stringify([getEngineSource(), controller.securitySessionId, home])}
            sessionId={controller.activeTask?.id ?? null} selectedPath={controller.workspacePath}
            runId={controller.workspaceRunId} draft={home || controller.activeTask?.status === 'draft'}
            ready={controller.ready} active={true} remote={controller.remote}
            onNewWorkspace={onNewWorkspace}
            selection={home || controller.activeTask?.status === 'draft' ? {
              history: controller.workspaceHistory,
              busy: controller.workspaceSelectionBusy,
              reason: controller.workspaceSelectionReason,
              onSelect: controller.selectWorkspace,
              onBrowse: controller.chooseWorkspace
            } : undefined} />}
        footerAction={<>
          {home && controller.sources.length ? <button type="button" className="input-composer__history-button" onClick={references?.openSources}>附件 · {controller.sources.length}</button> : null}
          {!controller.ready ? <button type="button" className="input-composer__history-button" onClick={() => openAppSettings('general')}>引擎设置</button> : null}
        </>} />
      {activeMaterialPage && materialTarget && <Suspense fallback={null}><MaterialLibrary
        key={JSON.stringify([materialTarget.source, materialTarget.sessionId, materialTarget.root])} target={materialTarget} page={activeMaterialPage.page} catalogue={materialCatalogue} adding={addingMaterial}
        firstImageNumber={referencedAttachments.filter(file => file.type.startsWith('image/')).length + 1} addProblem={materialProblem}
        onAdd={(scope, card, ids) => addMaterial(scope, card, ids, activeMaterialPage.query)} onClose={() => setMaterialPage(null)} /></Suspense>}
      {preview ? (
        <AttachmentPreviewDialog
          sessionId={attachmentPreviewSessionId}
          root={controller.workspacePath ?? null}
          preview={preview}
          images={controller.attachments.filter((a) => a.type.startsWith('image/'))}
          onNavigate={(file) => setPreview({ file, src: null, scope: previewScope })}
          onApply={imageConversation ? file => imageConversation.addImage(file, preview.file.path) : undefined}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  )
}
function reportError(error: unknown): void {
  console.error(error)
}
