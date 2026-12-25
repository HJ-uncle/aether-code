import { normalizeRelativeDotSegments } from '@shared/path-safety'
import type { CommandJobSnapshot } from '@shared/command-job'
import type { EngineTodo, McpElicitationWireEvent } from '@shared/ipc'
import { EMPTY_MCP_EVENT_STATE } from '@renderer/core/engine/mcp-elicitation-state'
import { AttachmentUploadQueue, type PendingUpload } from './attachment-upload-queue'
import { SESSION_IMPORTED_EVENT } from './session-portability'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useApp } from '@renderer/core/app-context'
import { toast } from '@renderer/core/toast'
import { parseGeneratedSessionTitle, sessionTaskTitle, SESSION_TITLE_SYSTEM_PROMPT, sessionTitlePrompt } from './task-title'
import { utilityChat } from '@renderer/core/engine/utility-chat'
import { consumedSessionResourcePatch, sessionResourceSelection } from '../workspace/resource-selection'
import { useChat, type DisplayReadOptions, type ChatAttachment, type ChatMessage, type ChatSendAdmission, type SendOptions } from '@renderer/core/engine/useChat'
import { attachmentSha256, ChatRequestRejectedError } from '@renderer/core/engine/chat-send-request'
import { MEDIA_TURN_CONNECTION_CHANGED, readMediaTurnOverrides, type MediaTurnField, type MediaTurnOverrides, type MediaTurnSlot } from '@shared/media-turn-overrides-contract'
import { MEDIA_TURN_DELEGATES, directMediaFromDraft, editMediaTurnDraft, mediaTurnDraftForHistory, mediaTurnDraftIssue, mediaTurnOverridesFromDraft, restoreMediaTurnDelegates, retainMediaTurnDelegates, retainMediaTurnPrimary, retainMediaTurnSlot, selectedMediaTurnModels, type MediaTurnDraft } from '@renderer/core/engine/media-turn-draft'
import { readDirectMedia, type DirectMediaRequest } from '@shared/direct-media-contract'
import { displayHistoryAttachments } from '@renderer/core/engine/chat-attachments'
import { extractText, type EngineHistoryRow } from '@renderer/core/engine/chat-history'
import type { ArchivePageAction } from '@renderer/core/engine/archive-pages'
import { getModelState, refreshModels, useModels } from '@renderer/core/engine/model-store'
import { INVALID_IMAGE_EDIT_BASE, directMediaSlotOf, imageFeatureUnavailable, isImageReferenceMime, requireImageEditBaseRoute, sameImageEditBase, type ImageEditBase, type ImageEngineFeature, type ImageRequestRequirement } from '@shared/model-kind'
import {
  MEDIA_DELEGATE_ENGINE_FEATURE,
  UnavailableMediaDelegateError,
  composerMediaScopeKey,
  composerMediaSelectionOf,
  resolveAudioTranscriptionDelegate,
  resolveComposerMediaCandidate,
  type ComposerMediaDelegateSlot,
  type ComposerMediaSelections,
  type ComposerMediaSlotSelection
} from '@renderer/core/engine/image-delegate'
import {
  ImageHostCapabilityError,
  canOfferAudioMusicDelegation,
  canOfferAudioTranscriptionDelegation,
  canOfferAudioTtsDelegation,
  canOfferImageDelegation,
  canOfferVideoDelegation,
  requireImageFeature,
  requireMediaTurnOverrides
} from '@renderer/core/engine/model-settings-request'
import type { EngineModel } from '@renderer/core/engine/models'
import { imageRequestRequirement, queueModelSelection, requestModelFields, resolveCatalogModel, resolveSubmissionModel, resolveUtilityChatModel } from '@renderer/core/engine/model-selection'
import { restoreChatSnapshot, type ChatRecoverySnapshot } from '@renderer/core/engine/chat-recovery'
import {
  assertEngineSource,
  getEngineStorageKey,
  getEngineSource,
  getExpectedEngine,
  isEngineReady,
  isRemoteEngine,
  sessionStorageKey
} from '@renderer/core/engine/source'
import {
  cancelAttachmentUpload,
  readResultImage,
  request,
  requestOrThrow,
  upload,
  uploadAttachment
} from '@renderer/core/engine/client'
import { invalidateHistoryRuntimeCache } from '@renderer/core/engine/history-runtime-cache'
import { forgetCommandSession } from '@renderer/core/engine/command-job-store'
import { fingerprintMatchesActivity, sessionViewCache, shouldSkipCachedView } from '@renderer/core/engine/session-view-cache'
import { prewarmCompletedSessionView } from '@renderer/core/engine/session-view-prewarm'
import { clearKnowledgeBinding, loadKnowledgeBinding, saveKnowledgeBinding } from '@renderer/core/engine/knowledge'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { forgetCanvasBoard } from '../canvas/canvas-board'
import { forgetSubagentPanelMemory } from '../collaboration/SubagentsPanel'
import { forgetConversationViewCache } from '../conversation/ConversationView'
import { patchSessionMeta, removeSessionMeta } from '../history/session-meta'
import { removePendingSession } from '../history/pending-sessions'
import { allowRoot, bindSessionWorkspace, invalidateSessionFileTarget, pickFolder, sessionWorkspaceContext, stat, unbindSessionWorkspace, waitForSessionBinding } from '@renderer/core/workspace/fs-client'
import { createPastedTextFile, type FoldedTextSource } from '@renderer/features/conversation/shared/useAttachments'
import { editableHistoryDraft, mentionToken, type Mention } from '@renderer/features/conversation/shared/mention-context'
import { buildConversationLink } from '@shared/conversation-link'
import { resolveConversationReference } from '../conversation/conversation-reference'
import { appendSessionMentions, workspaceReferenceMentions } from '../conversation/reference-draft'
import { buildSessionAgentMessage } from '../agents/agent-collaboration'
import { attachPublishedSources, draftAttachments, draftAttachmentsAfterSubmission, freezeDraftAttachmentReferences, mergeSessionAttachments, publishedAttachmentSources, restoreImageEditBase, restoreSessionAttachments, sessionMessageAttachments } from '../composer/attachments'
import { attachmentIdentity, moveAttachmentIntoStripOrder, reorderAttachments as orderAttachments, setAttachmentInlineState } from '../conversation/shared/attachment-references'
import type { MentionClipboardAttachment } from '../conversation/shared/attachment-editor-transfer'
import { activeQueueEntries, assertSessionNextTurnQueueIdle, queuedDraft, useSessionNextTurnQueue } from '../conversation/next-turn-queue'
import type { SessionQueueDraft } from '@shared/session-next-turn-api'
import { ATTACHMENTS_DIRECTORY } from '@shared/attachments'
import { loadModelThinkingMode, normalizeSessionThinkingMode, saveModelThinkingMode, type SessionThinkingMode } from '../conversation/shared/session-thinking-store'
import { resolveDefaultReasoningEffort } from '@shared/reasoning-effort'
import { loadSessionModelSelection, resolveSessionComposerModel, saveSessionModelSelection, type SessionModelSelection } from '../conversation/shared/session-model-store'
import { requestedThinkingMode } from '../conversation/shared/session-request-config'
import { rootFollowupRun } from '../conversation/shared/root-followup'
import { normalizeRunPending, type PendingInteraction } from '@renderer/core/engine/pending'
import type { AgentCollaborator, SubagentRun } from '@shared/subagent'
import { createSessionStatusDiscovery, pollSessionTaskStatuses, sessionTaskActivityFromRun, sessionTaskRunAdmitted, sessionTaskRunPatch } from './status-poller'
import { buildForkedSessionTask, buildSessionForkIndex, forkOriginFromEngine, type ConversationForkAnchor, type ConversationForkResponse } from './conversation-fork'
import { cancelSessionTask } from './task-cancel'
import { recoverSessionTurn } from '../conversation/turn-recovery'
import { continuationTarget, continuationObserved } from './task-restart'
import { restoreMessageDraft } from '../conversation/shared/message-draft-merge'
import {
  backgroundNextStepContext,
  backgroundNextStepQuery,
  isRetryableBackgroundNextStepError,
  nextBackgroundNextStepDelayMs,
  recommendationVersion
} from './background-next-step'
import { extractCompletedNextStepContext } from '../conversation/next-step-recommendations'
import {
  deleteNextStepRecommendations,
  hydrateNextStepRecommendations,
  invalidateNextStepRecommendations,
  nextStepScopeKey,
  requestNextStepRecommendations
} from '../conversation/next-step-store'
import { replaceImageAttachmentReferences } from '../conversation/shared/image-attachment-reference'
import { useSessionAgentIdentity } from '../agents/agent-identity'
import { editDraftToolkits } from '../composer/toolkit-mentions'
import { editResourceBindings, hasNonResourceContent, resourceBindingEdits, restoredResourcePatch, sameResourceBindings, type ResourceBindings, type ResourceDraft } from '../conversation/shared/resource-mentions'
import { sameToolkits, parseSessionToolkits, withToolkitSelection } from '@shared/toolkits'
import { isSessionScratchPath, rememberSessionWorkspace, validSessionWorkspacePath, sessionWorkspaceChoices } from '../workspace/workspace-history'
import { sessionWorkspacePathKey } from '../workspace/workspace-history'
import { normalizeProjectPath, PROJECT_PREFERENCES_KEY, readProjectPreferences } from '../projects/project-preferences'
import { planSessionWorkspaceTransfer, remapSessionWorkspaceDraft, workspaceTransferRelativePath } from '../workspace/workspace-transfer'
import {
  cloneMaterialReceipt,
  countMaterialBindings,
  isDefaultMaterialWorkspace,
  isMaterialReceipt,
  makeMaterialReceipt,
  MATERIAL_MAX_FILE_BYTES,
  MATERIAL_MAX_IMAGES,
  materialScopeKey,
  withMaterialBindings,
  type MaterialReceipt
} from '@shared/project-material-contract'
import { assertMaterialScope, getMaterialCard, readMaterialBlob, type MaterialScope } from '../materials/material-store'
import {
  flushSessionDrafts,
  getSessionDraft,
  getSessionState,
  isWorkspaceMention,
  useSessionDraftHasWorkspaceMention,
  removeSessionTask,
  setSessionTaskUnread,
  updateSessionDraft,
  updateSessionMediaTurnDraft,
  updateSessionState,
  useSessionState,
  sessionArtifacts,
  sessionStatus,
  SESSION_TASK_LABEL_COLORS,
  sameMentions,
  sameSessionDraftMessageVersion,
  type SessionArtifact,
  type SessionResources,
  type SessionTask,
  type SessionTaskLabelColor
} from './state'
import { selectAutoArchiveCandidateIds } from './auto-archive'

const EMPTY_COMMAND_JOBS: CommandJobSnapshot[] = []
const EMPTY_TODOS: EngineTodo[] = []
const EMPTY_MCP_ELICITATIONS: McpElicitationWireEvent[] = []
const EMPTY_STRING_ARRAY: string[] = []
const EMPTY_STRING_SET = new Set<string>()
const EMPTY_ASSIGN_TODOS = (): Map<string, EngineTodo[]> => new Map()

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function expectedMaterialScopeKey(storageKey: string, root: string | null | undefined, bindingEpoch?: string): string | null {
  if (root === null || root === undefined) return materialScopeKey(storageKey, null)
  if (!validSessionWorkspacePath(root)) return null
  return materialScopeKey(storageKey, isDefaultMaterialWorkspace(root, bindingEpoch) ? null : sessionWorkspacePathKey(root))
}

function sameMaterialReceipt(left: MaterialReceipt, right: MaterialReceipt): boolean {
  return left.projectKey === right.projectKey &&
    left.materialId === right.materialId &&
    left.version === right.version &&
    left.kind === right.kind &&
    left.name === right.name &&
    left.description === right.description &&
    left.view === right.view &&
    left.imageId === right.imageId &&
    left.sha256 === right.sha256
}

function mergeTaskMaterialReceipts(
  existing: Record<string, MaterialReceipt> | undefined,
  files: readonly ChatAttachment[]
): Record<string, MaterialReceipt> | undefined {
  let next = existing
  for (const file of files) {
    if (!file.attachmentId || !file.material || !isMaterialReceipt(file.material)) continue
    const prior = next?.[file.attachmentId]
    if (prior && sameMaterialReceipt(prior, file.material)) continue
    if (!next || next === existing) next = { ...(existing ?? {}) }
    next[file.attachmentId] = cloneMaterialReceipt(file.material)
  }
  return next
}

function recoverHistoryMaterialAttachments(
  task: SessionTask,
  content: string,
  files: readonly ChatAttachment[],
  expectedProjectKey: string | null
): { attachments: ChatAttachment[]; problem: string | null } {
  const byId = new Map<string, MaterialReceipt | null>()
  const record = (id: string | undefined, receipt: MaterialReceipt | undefined): void => {
    if (!id || !receipt || !isMaterialReceipt(receipt)) return
    const existing = byId.get(id)
    if (existing === undefined) byId.set(id, cloneMaterialReceipt(receipt))
    else if (existing && !sameMaterialReceipt(existing, receipt)) byId.set(id, null)
  }
  for (const [id, receipt] of Object.entries(task.materialReceipts ?? {})) record(id, receipt)
  for (const file of task.sources) record(file.attachmentId, file.material)

  let conflict = false
  let scopeMismatch = false
  let restoredCount = 0
  const attachments = files.map(file => {
    let receipt = file.material && isMaterialReceipt(file.material) ? cloneMaterialReceipt(file.material) : undefined
    if (!receipt && file.attachmentId) {
      const candidate = byId.get(file.attachmentId)
      if (candidate === null) conflict = true
      else if (candidate) receipt = cloneMaterialReceipt(candidate)
    }
    if (receipt) {
      restoredCount += 1
      if (!expectedProjectKey || receipt.projectKey !== expectedProjectKey) scopeMismatch = true
      return { ...file, material: receipt }
    }
    return file
  })
  const expectedBindings = countMaterialBindings(content)
  if (conflict) return { attachments, problem: '历史消息的素材收据存在冲突，请重新选择素材；原记录不会被清除。' }
  if (scopeMismatch) return { attachments, problem: '历史消息关联的素材不属于当前项目，无法复用；原记录不会被清除。' }
  if (expectedBindings > 0 && restoredCount < expectedBindings) {
    return { attachments, problem: '历史消息关联的项目素材收据已缺失，请重新选择素材；原记录不会被清除。' }
  }
  return { attachments, problem: null }
}

async function verifyMaterialAttachmentsBeforeSend(
  sessionId: string,
  expectedProjectKey: string,
  verifiedRoot: string,
  bindingEpoch: string | undefined,
  isDefaultWorkspace: boolean,
  files: readonly ChatAttachment[],
  epoch: number
): Promise<void> {
  const materialFiles = files.filter(file => file.material !== undefined)
  if (!materialFiles.length) return
  if (!validSessionWorkspacePath(verifiedRoot)) {
    throw new ChatRequestRejectedError('未能确认当前会话的有效工作区，消息尚未发送。')
  }
  const remote = isRemoteEngine()
  if (!remote && !isDefaultWorkspace) await allowRoot(verifiedRoot)
  const seenPaths = new Set<string>()
  for (const file of files) {
    const relativePath = workspaceTransferRelativePath(verifiedRoot, file.path)
    const normalizedPath = sessionWorkspacePathKey(relativePath)
    if (seenPaths.has(normalizedPath)) {
      throw new ChatRequestRejectedError('本轮附件路径冲突，每张所选素材必须对应独立文件。')
    }
    seenPaths.add(normalizedPath)
  }
  for (const file of materialFiles) {
    assertEngineSource(epoch)
    const receipt = file.material
    if (!receipt || !isMaterialReceipt(receipt)) {
      throw new ChatRequestRejectedError('所选项目素材收据无效，请重新选择素材。')
    }
    if (receipt.projectKey !== expectedProjectKey) {
      throw new ChatRequestRejectedError('所选项目素材不属于当前工作区、账号或引擎，消息尚未发送。')
    }
    if (!file.attachmentId || !isImageReferenceMime(file.type) || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MATERIAL_MAX_FILE_BYTES) {
      throw new ChatRequestRejectedError('所选项目素材附件无效，请重新选择素材。')
    }
    const relativePath = workspaceTransferRelativePath(verifiedRoot, file.path)
    const bytes = await window.aether.engine.readWorkspaceAttachment({
      sessionId,
      path: relativePath,
      workspaceRoot: verifiedRoot,
      ...(!remote && !isDefaultWorkspace ? { localWorkspaceHint: verifiedRoot } : {}),
      ...(bindingEpoch ? { bindingEpoch } : {}),
      expectedEngine: getExpectedEngine()
    })
    assertEngineSource(epoch)
    if (bytes.byteLength !== file.size) {
      throw new ChatRequestRejectedError('所选项目素材附件大小已改变，请重新选择素材。')
    }
    const copy = Uint8Array.from(bytes)
    const sha256 = await attachmentSha256(copy.buffer)
    assertEngineSource(epoch)
    if (sha256 !== receipt.sha256) {
      throw new ChatRequestRejectedError('所选项目素材附件内容已改变或丢失，请重新选择素材。')
    }
  }
}

function assertTaskNotArchived(source: string, taskId: string): void {
  // Event handlers and workspace preflight can outlive the composer that
  // started them. Consult current state instead of a captured task object.
  if (getSessionState(source).tasks.find(task => task.id === taskId)?.archived)
    throw new Error('此会话已归档，请先恢复会话后再操作')
}

function withDraftResourcePatch(resources: SessionResources | undefined, patch: Partial<SessionResources>): SessionResources | undefined {
  const keys = (['skills', 'mcpServers', 'knowledgeBases'] as const).filter(key => patch[key] !== undefined)
  if (!Object.keys(patch).length) return resources
  return { skills: [], mcpServers: [], knowledgeBases: [], ...resources, ...patch,
    resourceOverrides: [...new Set([...(resources?.resourceOverrides ?? []), ...keys])] }
}

export type SessionUserMessageAction = 'add' | 'retry' | 'edit' | 'revert' | 'delete'

interface SessionDefaultModelSelection { anchorRunId?: string; clientDefault: boolean }
const SESSION_DEFAULT_MODELS_KEY = 'aether:workDefaultModelSelections'
function sessionDefaultModelSelections(source: string): Record<string, SessionDefaultModelSelection> {
  const table = Object.create(null) as Record<string, SessionDefaultModelSelection>
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(sessionStorageKey(SESSION_DEFAULT_MODELS_KEY, source)) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return table
    for (const [id, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const anchor = 'anchorRunId' in value ? value.anchorRunId : undefined
      if (anchor !== undefined && (typeof anchor !== 'string' || !anchor.trim())) continue
      const clientDefault = 'clientDefault' in value ? value.clientDefault : true
      if (typeof clientDefault !== 'boolean') continue
      table[id] = { ...(typeof anchor === 'string' ? { anchorRunId: anchor } : {}), clientDefault }
    }
  } catch { /* Unavailable persistence must not block choosing a model. */ }
  return table
}
function saveSessionDefaultModelSelection(id: string, selection: SessionDefaultModelSelection | null, source: string): void {
  const table = sessionDefaultModelSelections(source)
  delete table[id]
  if (selection) table[id] = selection
  const keys = Object.keys(table)
  while (keys.length > 100) delete table[keys.shift()!]
  try { localStorage.setItem(sessionStorageKey(SESSION_DEFAULT_MODELS_KEY, source), JSON.stringify(table)) }
  catch { /* The current unsent choice remains usable without storage. */ }
}

function forgetSessionTaskPreferences(id: string, source: string): void {
  saveSessionDefaultModelSelection(id, null, source)
  saveSessionModelSelection(id, null, source)
  clearKnowledgeBinding(id, source)
  try {
    const key = sessionStorageKey('aether:sessionThinkingModes', source)
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (stored && typeof stored === 'object' && !Array.isArray(stored) && Object.hasOwn(stored, id)) {
      const table = { ...stored } as Record<string, unknown>
      delete table[id]
      localStorage.setItem(key, JSON.stringify(table))
    }
  } catch { /* Deleting history must still succeed when preference storage is unavailable. */ }
}

/** Keep attachment bytes inside the engine-owned scratch workspace when the
 * user has not selected a project. The browser File API does not expose a
 * local path, so the engine workspace API is the only safe place to persist
 * these bytes without silently adopting the connection’s default project. */
function encodeBase64(data: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    binary += String.fromCharCode(...data.subarray(offset, Math.min(offset + chunkSize, data.length)))
  }
  return btoa(binary)
}

// Binding transitions only delay legacy uploads. A cancelled waiter never cancels the transition.
function workspaceTransition() {
  const done = new AbortController()
  return {
    finish: () => done.abort(),
    wait(signal: AbortSignal): Promise<void> {
      signal.throwIfAborted()
      if (done.signal.aborted) return Promise.resolve()
      return new Promise(resolve => {
        const wake = (): void => {
          signal.removeEventListener('abort', wake)
          done.signal.removeEventListener('abort', wake)
          resolve()
        }
        signal.addEventListener('abort', wake, { once: true })
        done.signal.addEventListener('abort', wake, { once: true })
      })
    }
  }
}

function scratchAttachmentPath(name: string): string {
  const base = name.split(/[\\/]/).filter(Boolean).at(-1) || 'file'
  const safe = base.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_') || 'file'
  const dot = safe.lastIndexOf('.')
  const stem = dot > 0 ? safe.slice(0, dot) : safe
  const extension = dot > 0 ? safe.slice(dot) : ''
  return `${ATTACHMENTS_DIRECTORY}/${stem}-${crypto.randomUUID()}${extension}`
}

/** Prefer binary multipart upload for scratch attachments to avoid renderer-side
 * Base64 expansion + JSON IPC copies on 5MB+ images, with compatibility fallback
 * for empty files or legacy engines without /workspace/upload. */
async function persistScratchAttachment(
  sessionId: string,
  fileName: string,
  type: string,
  data: Uint8Array,
  binding?: { expectedRoot: string; bindingEpoch?: string },
  relativePath = scratchAttachmentPath(fileName),
  independent = false,
  requestId?: string
): Promise<{ path: string; relativePath: string; size: number }> {

  const bindingFields = binding
    ? { expectedRoot: binding.expectedRoot, ...(binding.bindingEpoch ? { bindingEpoch: binding.bindingEpoch } : {}) }
    : {}
  if (independent || data.byteLength > 0) {
    const uploadName = relativePath.split('/').pop() || 'file'
    const response = await upload<{ path?: string; size?: number }>({
      path: independent ? '/attachments' : '/workspace/upload',
      requestId,
      fileName: uploadName,
      type: type || 'application/octet-stream',
      data,
      fields: { sessionId, path: relativePath, ...bindingFields }
    })
    if (independent && response.ok && (response.data?.path !== relativePath || response.data.size !== data.byteLength))
      throw new Error('附件保存回执不匹配')
    if (response.ok) return { path: relativePath, relativePath, size: data.byteLength }
    if (independent) throw new Error(response.message || '附件保存失败')
    if (response.code === 40901) throw new Error('WORKSPACE_LEASE_BUSY')
    if (response.code !== 404) throw new Error(response.message || `上传失败（code ${response.code}）`)
  }
  await requestOrThrow({
    method: 'POST',
    path: '/workspace/file',
    body: {
      sessionId,
      path: relativePath,
      content: encodeBase64(data),
      encoding: 'base64',
      ...bindingFields
    }
  })
  return { path: relativePath, relativePath, size: data.byteLength }
}

/** Retired measurements have no remaining reader; discard only their dedicated database. */
function discardRetiredTurnOutputCache(): void {
  try {
    const deletion = indexedDB.deleteDatabase('aether-turn-output')
    deletion.onerror = () => console.warn('旧问答测量缓存清理失败，将不会再读取。', deletion.error)
    deletion.onblocked = () => console.warn('旧问答测量缓存仍被旧页面占用，关闭旧页面后可再次清理。')
  } catch (error) {
    console.warn('当前环境不支持旧问答测量缓存清理，将不会再读取。', error)
  }
}

/** Session IDs and drafts belong to the task, independent of Agent selection. */
export interface SessionControllerOptions {
  onTaskCreated?: (id: string) => void
}

export function useSessionController(options?: SessionControllerOptions) {
  const onTaskCreatedRef = useRef(options?.onTaskCreated)
  onTaskCreatedRef.current = options?.onTaskCreated
  const { settings, ready: engineReady } = useApp()
  useEffect(discardRetiredTurnOutputCache, [])
  const source = getEngineStorageKey()
  const epoch = getEngineSource()
  const state = useSessionState(source)
  const { models, loaded: modelsLoaded } = useModels()
  // Standalone images and gateways keep their exact connection across drafts and restarts.
  const canonicalModelId = useCallback((value: string): string => {
    const choice = resolveCatalogModel({ models, loaded: modelsLoaded }, value)
    // Preserve an ambiguous saved default until the user chooses; an empty reference would follow the engine default.
    return choice.needsSelection ? value : choice.value
  }, [models, modelsLoaded])
  const activeTask = state.tasks.find((task) => task.id === state.activeTaskId) ?? null
  const activeId = activeTask?.id ?? null
  const nextTurnQueue = useSessionNextTurnQueue(activeId, epoch, engineReady)
  const chat = useChat()
  const selectedView = useMemo(() => ({ epoch, activeId }), [epoch, activeId])
  const selectedViewRef = useRef(selectedView)
  selectedViewRef.current = selectedView
  const restartBlockingRef = useRef(false)
  const [nextModel, setNextModel] = useState<({ source: string; epoch: number; taskId: string; modelId: string } & ImageRequestRequirement) | null>(null)
  const [selectedModel, setSelectedModel] = useState<{ source: string; id: string; selection: SessionModelSelection | null; defaultSelection: SessionDefaultModelSelection | null } | null>(null)
  const storedModelSelection = useMemo(() => activeId ? loadSessionModelSelection(activeId, source) : null, [activeId, source])
  const storedDefaultModelSelection = useMemo(() => activeId ? sessionDefaultModelSelections(source)[activeId] ?? null : null, [activeId, source])
  const localModelSelection = selectedModel?.source === source && selectedModel.id === activeId ? selectedModel : null
  const modelSelection = localModelSelection ? localModelSelection.selection : storedModelSelection
  const defaultModelSelection = localModelSelection ? localModelSelection.defaultSelection : storedDefaultModelSelection
  const sessionModelReady = Boolean(activeId && chat.sessionModel?.source === epoch && chat.sessionModel.sessionId === activeId)
  const useDefaultModelSelection = Boolean(sessionModelReady && defaultModelSelection && defaultModelSelection.anchorRunId === chat.sessionModel?.runId)
  const resolvedModelId = useDefaultModelSelection ? '' : activeTask && sessionModelReady ? resolveSessionComposerModel({
    configuredModelId: chat.sessionModel?.modelId,
    runId: chat.sessionModel?.runId,
    selection: modelSelection,
    draftModelId: activeTask.modelId,
    defaultModelId: canonicalModelId(settings.lastModelId)
  }) : activeTask?.modelId ?? state.homeModelId
  const modelId = canonicalModelId(resolvedModelId)
  const explicitImageModelId = activeId
    ? modelSelection?.explicitImage && modelSelection.modelId === resolvedModelId ? modelSelection.modelId : undefined
    : state.homeImageModelChoice
  const nextModelForView = nextModel?.source === source && nextModel.epoch === epoch && nextModel.taskId === activeId ? nextModel : undefined
  // Work's default follows its configured client model, then the Agent/engine.
  // Keep this explicit empty choice separate from unknown restored run models.
  const requestModelId = useDefaultModelSelection ? defaultModelSelection?.clientDefault ? canonicalModelId(settings.lastModelId) : '' : modelId
  // A catalog refresh can invalidate a saved choice. Keep that reference in the
  // picker and task metadata; only a configured model belongs in the request.
  const rememberedModelId = requestModelId || resolvedModelId
  const followsEngineDefault = Boolean(useDefaultModelSelection ? !defaultModelSelection?.clientDefault :
    sessionModelReady && chat.sessionModel?.runId && !modelId)
  const agentId = activeTask ? activeTask.agentId ?? '' : state.homeAgentId
  const agentIdentity = useSessionAgentIdentity(agentId, engineReady)
  const defaultModelId = followsEngineDefault ? '' : canonicalModelId(settings.lastModelId || agentIdentity.model)
  const nextQueueImageModelChoice = nextModelForView ?
    nextModelForView.requiredModelKind === 'image' ? nextModelForView.modelId : undefined : explicitImageModelId
  const securitySessionId = activeId ?? state.homeSessionId ?? null
  const activeWorkspacePath = activeTask ? activeTask.workspacePath : state.homeWorkspacePath
  const activeWorkspaceKey = activeWorkspacePath ? sessionWorkspacePathKey(activeWorkspacePath) : ''
  const mediaSessionToken = activeId ? `task:${activeId}` : 'home'
  const currentMediaScopeKey = composerMediaScopeKey(epoch, source, mediaSessionToken, activeWorkspaceKey)
  const [mediaSelectionsByScope, setMediaSelectionsByScope] = useState<Map<string, ComposerMediaSelections>>(() => new Map())
  const mediaSelectionsRef = useRef(mediaSelectionsByScope)
  const updateMediaSelections = useCallback((updater: (previous: Map<string, ComposerMediaSelections>) => Map<string, ComposerMediaSelections>): void => {
    const next = updater(mediaSelectionsRef.current)
    if (next !== mediaSelectionsRef.current) {
      mediaSelectionsRef.current = next
      setMediaSelectionsByScope(next)
    }
  }, [])
  const mediaDelegates = mediaSelectionsByScope.get(currentMediaScopeKey)
  const mediaModelRevision = useRef(0)
  const workspaceSelectionRef = useRef<ReturnType<typeof workspaceTransition> & { source: string; epoch: number; activeId: string | null } | null>(null)
  const workspaceSelectionRevision = useRef(0)
  const workspaceRebindRef = useRef<ReturnType<typeof workspaceTransition> & { source: string; epoch: number; id: string; revision: number } | null>(null)
  const pendingStart = useRef<{
    source: string; epoch: number; id: string; text: string; mentions: Mention[]
    mediaTurnOverrides?: MediaTurnOverrides; mediaTurnDraft?: MediaTurnDraft; directMedia?: DirectMediaRequest
  } | null>(null)
  if (pendingStart.current && pendingStart.current.epoch !== epoch) pendingStart.current = null
  const [launchingDraft, setLaunchingDraft] = useState<{ source: string; epoch: number; id: string } | null>(null)
  const launchingDraftRef = useRef<{ source: string; epoch: number; id: string } | null>(null)
  if (launchingDraftRef.current && launchingDraftRef.current.epoch !== epoch) launchingDraftRef.current = null
  const setLaunchingDraftTask = useCallback((next: { source: string; epoch: number; id: string } | null): void => {
    launchingDraftRef.current = next
    setLaunchingDraft(next)
  }, [])
  const clearLaunchingDraft = useCallback((id: string): void => {
    if (launchingDraftRef.current?.source === source && launchingDraftRef.current.epoch === epoch && launchingDraftRef.current.id === id) {
      setLaunchingDraftTask(null)
    }
  }, [source, epoch, setLaunchingDraftTask])
  const isCurrentMediaScope = useCallback((): boolean => {
    if (epoch !== getEngineSource() || source !== getEngineStorageKey() || selectedViewRef.current !== selectedView ||
      workspaceSelectionRef.current?.epoch === epoch ||
      workspaceRebindRef.current?.epoch === epoch && workspaceRebindRef.current.id === activeId) return false
    const latest = getSessionState(source)
    if (latest.activeTaskId !== activeId) return false
    const task = activeId ? latest.tasks.find(item => item.id === activeId) : undefined
    if (activeId && (!task || task.archived)) return false
    const path = task ? task.workspacePath : latest.homeWorkspacePath
    return (path ? sessionWorkspacePathKey(path) : '') === activeWorkspaceKey
  }, [activeId, activeWorkspaceKey, epoch, selectedView, source])
  const rememberDraftMediaDelegates = useCallback((scope: string, draft: MediaTurnDraft | undefined): void => {
    if (!draft) return
    updateMediaSelections(previous => {
      const selected = previous.get(scope)
      const restored = restoreMediaTurnDelegates(selected, draft)
      return restored && restored !== selected ? new Map(previous).set(scope, restored) : previous
    })
  }, [updateMediaSelections])
  const mediaDraftForWorkspace = useCallback((id: string | null, from: string | null, to: string | null): MediaTurnDraft | undefined => {
    const draft = getSessionDraft(source, id).mediaTurnDraft
    const before = from ? sessionWorkspacePathKey(from) : ''
    const after = to ? sessionWorkspacePathKey(to) : ''
    if (before === after) return draft
    const scope = composerMediaScopeKey(epoch, source, id ? `task:${id}` : 'home', after)
    return retainMediaTurnDelegates(draft, mediaSelectionsRef.current.get(scope))
  }, [epoch, source])
  const setMediaDelegate = useCallback((slot: ComposerMediaDelegateSlot, selection: ComposerMediaSlotSelection): void => {
    if (!isCurrentMediaScope() || activeId && pendingStart.current?.id === activeId) return
    mediaModelRevision.current++
    const draft = getSessionDraft(source, activeId).mediaTurnDraft
    updateSessionMediaTurnDraft(source, activeId, retainMediaTurnSlot(draft, MEDIA_TURN_DELEGATES[slot],
      selection.kind === 'explicit' ? selection.connectionId : undefined))
    updateMediaSelections(previous => {
      const nextEntry: ComposerMediaSelections = { ...previous.get(currentMediaScopeKey) }
      if (selection.kind === 'default') delete nextEntry[slot]
      else nextEntry[slot] = selection
      const next = new Map(previous)
      if (Object.keys(nextEntry).length === 0) next.delete(currentMediaScopeKey)
      else next.set(currentMediaScopeKey, nextEntry)
      return next
    })
  }, [activeId, currentMediaScopeKey, isCurrentMediaScope, source, updateMediaSelections])
  useEffect(() => {
    // Discard in-memory media delegate overrides from previous engine epochs so switching engines/accounts starts clean.
    updateMediaSelections(previous => {
      const prefix = `[${epoch},`
      let changed = false
      const next = new Map<string, ComposerMediaSelections>()
      for (const [key, value] of previous.entries()) {
        if (key.startsWith(prefix)) next.set(key, value)
        else changed = true
      }
      return changed ? next : previous
    })
  }, [epoch, updateMediaSelections])
  const [modelThinkingOverrides, setModelThinkingOverrides] = useState<{
    source: string
    modes: Record<string, SessionThinkingMode>
  }>(() => ({ source, modes: {} }))
  const resolveThinkingBinding = (
    catalog: { models: readonly EngineModel[]; loaded: boolean },
    candidate: string | null | undefined,
    preferredModel?: EngineModel
  ): { key: string; model?: EngineModel; fallbackKeys: string[] } => {
    const raw = (candidate ?? '').trim()
    const model = preferredModel ?? (raw ? resolveCatalogModel(catalog, raw).model : undefined)
    const key = model?.id || raw || '__default__'
    const fallbackKeys = [
      ...(model && model.modelId !== key ? [model.modelId] : []),
      ...(raw && raw !== key && raw !== model?.modelId ? [raw] : [])
    ]
    return { key, model, fallbackKeys }
  }
  const thinkingForModel = (
    catalog: { models: readonly EngineModel[]; loaded: boolean },
    candidate: string | null | undefined,
    preferredModel?: EngineModel
  ): SessionThinkingMode => {
    const { key, model, fallbackKeys } = resolveThinkingBinding(catalog, candidate, preferredModel)
    const overrides = modelThinkingOverrides.source === source ? modelThinkingOverrides.modes : undefined
    if (overrides?.[key]) return overrides[key]
    const saved = loadModelThinkingMode(key, source)
    if (saved) return saved
    for (const fallbackKey of fallbackKeys) {
      if (overrides?.[fallbackKey]) return overrides[fallbackKey]
      const fallbackSaved = loadModelThinkingMode(fallbackKey, source)
      if (fallbackSaved) return fallbackSaved
    }
    const supportedEfforts = model?.capabilities?.supportedReasoningEfforts ?? model?.resolvedCapabilities?.supportedReasoningEfforts
    return resolveDefaultReasoningEffort(supportedEfforts)
  }
  const activeThinkingModelId = modelId || defaultModelId
  const thinkingModeForModel = (targetModelId?: string): SessionThinkingMode =>
    thinkingForModel({ models, loaded: modelsLoaded }, targetModelId ?? activeThinkingModelId)
  const thinkingMode = thinkingModeForModel(activeThinkingModelId)
  const setThinkingMode = (mode: SessionThinkingMode, targetModelId?: string): void => {
    const normalized = normalizeSessionThinkingMode(mode)
    if (!normalized) return
    const { key } = resolveThinkingBinding({ models, loaded: modelsLoaded }, targetModelId ?? activeThinkingModelId)
    saveModelThinkingMode(key, normalized, source)
    setModelThinkingOverrides(previous => ({
      source,
      modes: {
        ...(previous.source === source ? previous.modes : {}),
        [key]: normalized
      }
    }))
  }
  const [loaded, setLoaded] = useState<{ source: string; epoch: number; id: string } | null>(null)
  // Only explicit session navigation may retain the previous transcript. New
  // draft tasks should open blank rather than briefly showing another session.
  const [preserveConversationOnSwitch, setPreserveConversationOnSwitch] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const uploads = useMemo(() => new AttachmentUploadQueue(!isRemoteEngine()), [source, epoch])
  const independentStorage = useMemo(() => {
    let probe: Promise<boolean> | undefined
    return () => probe ??= request<{ independent?: boolean }>({ method: 'GET', path: '/attachments/capabilities' })
      .then(result => {
        if (result.code === 404) return false
        if (!result.ok) throw new Error(result.message || '无法确认附件存储能力')
        return result.data?.independent === true
      }).catch(error => { probe = undefined; throw error })
  }, [source, epoch])
  const allUploads = useSyncExternalStore(uploads.subscribe, uploads.read)
  const pendingUploads = useMemo(() => allUploads.filter(item => item.sessionId === securitySessionId), [allUploads, securitySessionId])
  useEffect(() => () => uploads.retain(() => false), [uploads])
  useEffect(() => {
    uploads.retain(id => id === state.homeSessionId || state.tasks.some(task => task.id === id && !task.archived))
  }, [uploads, state.tasks, state.homeSessionId])
  const hasPendingUpload = useCallback((id: string | null) => {
    const session = id ?? getSessionState(source).homeSessionId
    return uploads.read().some(item => item.sessionId === session)
  }, [source, uploads])
  const [otherUploads, setUploadCount] = useState(0)
  const uploadCount = otherUploads + pendingUploads.filter(item => item.status !== 'failed').length
  const uploadCountRef = useRef(0)
  const imageBaseRevision = useRef(0)
  const imageBaseSelectionRef = useRef<{ view: typeof selectedView; revision: number } | null>(null)
  const [imageBaseSelection, setImageBaseSelection] = useState<typeof selectedView | null>(null)
  const finishImageBaseSelection = useCallback((revision: number): void => {
    if (imageBaseSelectionRef.current?.revision !== revision) return
    imageBaseSelectionRef.current = null
    uploadCountRef.current--
    setUploadCount(count => count - 1)
    setImageBaseSelection(null)
  }, [])
  const invalidateImageBaseSelection = useCallback((): void => {
    imageBaseRevision.current++
    const selection = imageBaseSelectionRef.current
    if (selection) finishImageBaseSelection(selection.revision)
  }, [finishImageBaseSelection])
  useEffect(() => () => {
    const selection = imageBaseSelectionRef.current
    if (selection?.view === selectedView) finishImageBaseSelection(selection.revision)
  }, [selectedView, finishImageBaseSelection])
  const [workspaceSelection, setWorkspaceSelection] = useState<{ source: string; epoch: number; activeId: string | null } | null>(null)
  const workspaceSendRef = useRef(new Set<string>())
  const [historyAttempt, setHistoryAttempt] = useState(0)
  const forceHistoryAttemptRef = useRef(0)
  const triggerForceHistory = useCallback((): void => {
    setHistoryAttempt(attempt => {
      const next = attempt + 1
      forceHistoryAttemptRef.current = next
      return next
    })
  }, [])
  const [toolkitSelectionAttempt, setToolkitSelectionAttempt] = useState(0)
  const retryToolkitSelection = useCallback(() => setToolkitSelectionAttempt(value => value + 1), [])
  const [draftFocusRequest, setDraftFocusRequest] = useState<{ source: string; taskId: string | null; token: number; collapseToEnd?: boolean } | null>(null)
  const observedRunningRecommendationsRef = useRef(new Set<string>())
  const backgroundRecommendationStateRef = useRef(new Map<string, { versionKey: string; attempts: number; inFlight: boolean; done: boolean }>())
  const backgroundRecommendationTimersRef = useRef(new Map<string, { versionKey: string; timer: ReturnType<typeof setTimeout> }>())
  const cancelBackgroundRecommendationTimer = useCallback((scopeKey: string): void => {
    const scheduled = backgroundRecommendationTimersRef.current.get(scopeKey)
    if (scheduled) {
      clearTimeout(scheduled.timer)
      backgroundRecommendationTimersRef.current.delete(scopeKey)
    }
  }, [])
  useEffect(() => {
    const states = backgroundRecommendationStateRef.current
    const timers = backgroundRecommendationTimersRef.current
    return () => {
      for (const entry of timers.values()) clearTimeout(entry.timer)
      timers.clear()
      states.clear()
    }
  }, [source, epoch, engineReady, settings.showNextStepRecommendations])
  const messageActionRef = useRef<{ source: string; taskId: string; action: SessionUserMessageAction } | null>(null)
  const [messageAction, setMessageAction] = useState<{ source: string; taskId: string; action: SessionUserMessageAction } | null>(null)
  const sendIntentsRef = useRef(new Map<string, number>())
  const cancelledStartsRef = useRef(new Map<string, number>())
  const submitted = useRef(
    new Map<
      string,
      { source: string; attachments: ChatAttachment[]; createdAt: number
        previousRunId?: string; previousRunSeq?: number; admitted: boolean; epoch: number }
    >()
  )
  const stoppingTaskIdsRef = useRef(new Set<string>())
  const [stoppingTaskIds, setStoppingTaskIds] = useState<ReadonlySet<string>>(() => new Set())
  const taskDeletionsRef = useRef(new Map<string, Promise<void>>())
  const deletingTaskKeysRef = useRef(new Set<string>())
  const [deletingTaskKeys, setDeletingTaskKeys] = useState<ReadonlySet<string>>(() => new Set())
  const forkingRef = useRef(false)
  const [forking, setForking] = useState(false)
  const taskRevisionsRef = useRef(new Map<string, number>())
  const invalidateStatusProbe = (id: string): void => {
    taskRevisionsRef.current.set(id, (taskRevisionsRef.current.get(id) ?? 0) + 1)
  }
  const { resumeStream, hydrateCachedView, reconcileCachedView, detachView, send: chatSend, abort, respond: chatRespond, isHistoryReady, hasSessionWork } = chat
  useEffect(() => () => flushSessionDrafts(source), [source])

  /**
   * Work keeps the selected project on the task so it can be restored after a
   * restart.  The main-process fs allow-list is intentionally process-scoped,
   * though, so a restored task must grant that previously selected root again
   * before the editor starts its document watcher.  Without this preflight the
   * first file read/watch after restarting Work is rejected as an out-of-workspace
   * path even though the task still points at the same project.
   *
   * The remote engine owns its workspace over HTTP and must never be passed to
   * the local fs bridge.  A stale/deleted local folder is advisory: keep the task
   * usable and surface the failure through the existing Work error area.
   */
  useEffect(() => {
    // Home has the same persisted directory selection before a task exists.
    // Once a task is active, never fall back to the stale home value: creating a
    // task intentionally copies the home selection into its own scope.
    const root = activeTask ? activeTask.workspacePath : state.homeWorkspacePath
    // Wait for the source snapshot before checking the mode.  It starts with an
    // embedded default during boot, while a configured remote engine has not yet
    // published its snapshot; authorizing that remote root locally would defeat
    // the local/remote workspace boundary.
    if (!engineReady || !root || isRemoteEngine()) return
    let alive = true
    void allowRoot(root).catch((cause: unknown) => {
      if (alive && epoch === getEngineSource()) setError(messageOf(cause))
    })
    return () => {
      alive = false
    }
  }, [activeTask?.workspacePath, engineReady, epoch, state.homeWorkspacePath])

  // Home needs a real session before the first message so the composer can expose
  // security mode immediately. It is replaced after a home task is created.
  useEffect(() => {
    if (state.homeSessionId) return
    updateSessionState(source, (previous) =>
      previous.homeSessionId
        ? previous
        : { ...previous, homeSessionId: 'work-home-' + crypto.randomUUID() }
    )
  }, [source, state.homeSessionId])

  const updateTask = useCallback(
    (id: string, patch: Partial<SessionTask>) => {
      if (patch.status !== undefined || patch.activity !== undefined) invalidateStatusProbe(id)
      updateSessionState(source, previous => {
        const task = previous.tasks.find(item => item.id === id)
        if (!task || (Object.keys(patch) as Array<keyof SessionTask>).every(key => Object.is(task[key], patch[key]))) return previous
        return { ...previous, tasks: previous.tasks.map(item => item.id === id ? { ...item, ...patch } : item) }
      })
    },
    [source]
  )

  useEffect(() => {
    if (!engineReady || !activeId || activeTask?.resources?.toolkits !== undefined) return
    let cancelled = false
    void requestOrThrow<{ toolkits: string[] }>({ method: 'GET', path: `/sessions/${encodeURIComponent(activeId)}/toolkits` })
      .then(result => {
        if (cancelled || epoch !== getEngineSource()) return
        const toolkits = parseSessionToolkits(result)
        // A delayed restore must not replace a selection made in the meantime.
        const task = getSessionState(source).tasks.find(item => item.id === activeId)
        if (task && task.resources?.toolkits === undefined) updateTask(activeId, {
          resources: { skills: [], mcpServers: [], knowledgeBases: [], ...task.resources, toolkits }
        })
      })
      .catch(() => { /* Keep absence: the next send inherits the engine's durable selection. */ })
    return () => { cancelled = true }
  }, [engineReady, activeId, activeTask?.resources?.toolkits, epoch, source, updateTask, toolkitSelectionAttempt])

  useEffect(() => {
    if (!activeId || !sessionModelReady || epoch !== getEngineSource()) return
    // An external/cron run can change its requested model without touching Work
    // metadata. Persist the resolved selection so the next request and restart
    // follow that run, retaining a local unsent choice anchored to the same run.
    updateTask(activeId, { modelId: rememberedModelId })
  }, [activeId, sessionModelReady, epoch, rememberedModelId, updateTask])

  const forkIndex = useMemo(() => buildSessionForkIndex(state.tasks), [state.tasks])

  const probeAuthorityRef = useRef({ selectedId: activeId, selectedLive: false })
  probeAuthorityRef.current = {
    selectedId: activeId,
    selectedLive: Boolean(activeId && loaded?.id === activeId && loaded.source === source && loaded.epoch === epoch &&
      chat.sessionModel?.sessionId === activeId && chat.sessionModel.source === epoch && !chat.historyError &&
      (chat.streaming || chat.messages.findLast(message => message.role === 'assistant')?.status === 'waiting'))
  }
  /** SSE owns the selected run. Other rows use bounded, lightweight status probes. */
  useEffect(() => {
    if (!engineReady) return
    const discovery = createSessionStatusDiscovery()
    let cancelled = false
    let syncing = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const sync = async (): Promise<void> => {
      if (syncing) return
      syncing = true
      try {
        await pollSessionTaskStatuses({
          tasks: () => getSessionState(source).tasks,
          revision: id => taskRevisionsRef.current.get(id) ?? 0,
          shouldPoll: task => !stoppingTaskIdsRef.current.has(task.id) && !deletingTaskKeysRef.current.has(`${source}\0${task.id}`) &&
            !(messageActionRef.current?.source === source && messageActionRef.current.taskId === task.id) &&
            !(pendingStart.current?.source === source && pendingStart.current.id === task.id) &&
            !(probeAuthorityRef.current.selectedId === task.id && probeAuthorityRef.current.selectedLive),
          isCurrent: () => !cancelled && epoch === getEngineSource(),
          request: id => requestOrThrow({ method: 'GET', path: '/chat/status', query: { sessionId: id } }),
          discovery,
          apply: (id, _status, activity, response) => {
            const task = getSessionState(source).tasks.find(item => item.id === id)
            const storedSubmission = submitted.current.get(id)
            const sent = storedSubmission?.source === source && storedSubmission.epoch === epoch ? storedSubmission : undefined
            if (sent && !sent.admitted) {
              if (!sessionTaskRunAdmitted(activity, sent)) return
              sent.admitted = true
            }
            const patch = task && sessionTaskRunPatch(task, response, Date.now(), sent)
            if (patch) updateTask(id, patch)
            const cached = sessionViewCache.peek(epoch, source, id)
            if (cached && !fingerprintMatchesActivity(cached.versionFingerprint, activity)) {
              sessionViewCache.markStale(epoch, source, id)
            }
          }
        })
      } finally {
        syncing = false
        if (!cancelled) timer = setTimeout(() => void sync(), document.hidden ? 5000 : 1500)
      }
    }
    void sync()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [engineReady, epoch, source, updateTask])

  const optionsFor = useCallback(
    async (task: SessionTask, { queueModel, requiredModelKind, requiredImageHostModel, activeRun = false, mediaTurnOverrides, directMedia, mediaTurnDraft }: {
      queueModel?: string; activeRun?: boolean; mediaTurnOverrides?: MediaTurnOverrides
      directMedia?: DirectMediaRequest; mediaTurnDraft?: MediaTurnDraft
    } & ImageRequestRequirement = {}): Promise<SendOptions> => {
      assertEngineSource(epoch)
      const taskMediaScope = composerMediaScopeKey(epoch, source, `task:${task.id}`,
        task.workspacePath ? sessionWorkspacePathKey(task.workspacePath) : '')
      const taskMediaSelections = restoreMediaTurnDelegates(mediaSelectionsRef.current.get(taskMediaScope), mediaTurnOverrides)
      const before = getModelState()
      if (!activeRun && (!before.loaded || before.error)) await refreshModels()
      assertEngineSource(epoch)
      const catalog = getModelState()
      const active = task.id === activeId && sessionModelReady
      const explicit = queueModel ?? (active ? resolvedModelId : task.modelId)
      const inherited = queueModel !== undefined ? '' : active ? requestModelId : settings.lastModelId
      const savedDirectSelection = active ? modelSelection : loadSessionModelSelection(task.id, source)
      const allowDirectMedia = Boolean(directMedia || (queueModel !== undefined
        ? queueModel && (nextModelForView?.modelId === queueModel ||
          !nextModelForView && savedDirectSelection?.explicitDirectMedia && savedDirectSelection.modelId === queueModel)
        : savedDirectSelection?.explicitDirectMedia && savedDirectSelection.modelId === explicit))
      // A frozen retry carries its own authorization; all other direct turns
      // require the current explicit picker choice, never just a media model kind.
      const reference = activeRun ? resolveCatalogModel(catalog, explicit || inherited)
        : resolveSubmissionModel(catalog, explicit, inherited, requiredModelKind, requiredImageHostModel,
          { directMedia: allowDirectMedia })
      const route = requestModelFields(reference)
      const referenceDirect = 'directMedia' in reference ? readDirectMedia(reference.directMedia) : undefined
      const mediaConfig = reference.model?.mediaConfig
      if (directMedia) {
        if (!referenceDirect || !allowDirectMedia || referenceDirect.connectionId !== directMedia.connectionId ||
          referenceDirect.slot !== directMedia.slot || referenceDirect.operation !== directMedia.operation)
          throw new Error('直接媒体模型连接与主模型不一致，请重新选择。')
      }
      const frozenDirect = directMedia ? readDirectMedia(directMedia, {
        ...route, expectedModel: route.model, expectedModelRef: route.modelRef,
        mediaConfig: mediaConfig && 'operation' in mediaConfig ? mediaConfig : undefined
      }) : referenceDirect ? readDirectMedia(directMediaFromDraft(mediaTurnDraft, referenceDirect), {
        ...route, mediaConfig: mediaConfig && 'operation' in mediaConfig ? mediaConfig : undefined
      }) : undefined
      const canCallTools = reference.model?.resolvedCapabilities?.toolCalling ?? reference.model?.capabilities?.toolCalling
      const isImageMainModel = reference.model?.modelKind === 'image'
      const isDirectMediaMainModel = Boolean(frozenDirect)
      if (mediaTurnOverrides && !frozenDirect) {
        const imageChoice = queueModel !== undefined ? requiredModelKind === 'image' && queueModel : explicitImageModelId
        const imageDelegateSel = composerMediaSelectionOf(taskMediaSelections, 'image')
        const imageDelegateChoice = imageDelegateSel.kind === 'explicit' ? imageDelegateSel.connectionId : undefined
        if (mediaTurnOverrides.image && imageChoice !== mediaTurnOverrides.image.connectionId && imageDelegateChoice !== mediaTurnOverrides.image.connectionId) {
          throw new Error(MEDIA_TURN_CONNECTION_CHANGED)
        }
        await requireMediaTurnOverrides(epoch)
      }
      const canDelegateMedia = !activeRun && !isImageMainModel && !isDirectMediaMainModel && canCallTools !== false
      const sttCandidate = canDelegateMedia
        ? resolveAudioTranscriptionDelegate({ audioTranscriptionDelegates: settings.audioTranscriptionDelegates }, source, catalog.models) : undefined
      const mediaSettings = {
        imageDelegates: settings.imageDelegates,
        videoDelegates: settings.videoDelegates,
        audioTtsDelegates: settings.audioTtsDelegates,
        audioMusicDelegates: settings.audioMusicDelegates
      }
      const resolveSlotCandidate = (slot: ComposerMediaDelegateSlot) =>
        activeRun
          ? ({ mode: 'omitted' } as const)
          : resolveComposerMediaCandidate({
              slot,
              selection: composerMediaSelectionOf(taskMediaSelections, slot),
              settings: mediaSettings,
              source,
              catalog,
              isImageMainModel,
              isDirectMediaMainModel,
              canCallTools
            })
      const imageCandidate = resolveSlotCandidate('image')
      const videoCandidate = resolveSlotCandidate('video')
      const ttsCandidate = resolveSlotCandidate('audio-tts')
      const musicCandidate = resolveSlotCandidate('audio-music')
      const checkMediaCandidate = async (
        slot: ComposerMediaDelegateSlot,
        candidate: ReturnType<typeof resolveSlotCandidate>,
        canOffer: (sourceEpoch: number) => Promise<boolean>
      ): Promise<EngineModel | undefined> => {
        if (candidate.mode === 'explicit') {
          const feature: ImageEngineFeature = MEDIA_DELEGATE_ENGINE_FEATURE[slot]
          try {
            await requireImageFeature(feature, epoch)
          } catch (cause) {
            if (cause instanceof ImageHostCapabilityError) {
              const isUnsupported = cause.message === imageFeatureUnavailable[feature]
              throw new UnavailableMediaDelegateError(slot, 'engine-unsupported', isUnsupported ? undefined : cause.message)
            }
            throw cause
          }
          return candidate.model
        }
        if (candidate.mode === 'default' && candidate.model) {
          return (await canOffer(epoch)) ? candidate.model : undefined
        }
        return undefined
      }
      const [delegate, videoDelegate, ttsDelegate, sttDelegate, musicDelegate] = await Promise.all([
        checkMediaCandidate('image', imageCandidate, canOfferImageDelegation),
        checkMediaCandidate('video', videoCandidate, canOfferVideoDelegation),
        checkMediaCandidate('audio-tts', ttsCandidate, canOfferAudioTtsDelegation),
        sttCandidate ? canOfferAudioTranscriptionDelegation(epoch).then(ok => ok ? sttCandidate : undefined) : Promise.resolve(undefined),
        checkMediaCandidate('audio-music', musicCandidate, canOfferAudioMusicDelegation)
      ])
      const routing = {
        ...(delegate ? { imageGenerationModelRef: delegate.id } : {}),
        ...(videoDelegate ? { videoGenerationModelRef: videoDelegate.id } : {}),
        ...(ttsDelegate ? { audioTtsModelRef: ttsDelegate.id } : {}),
        ...(sttDelegate ? { audioTranscriptionModelRef: sttDelegate.id } : {}),
        ...(musicDelegate ? { audioMusicModelRef: musicDelegate.id } : {}),
        ...(activeRun && !reference.model ? {} : route)
      }
      const overrides = frozenDirect ? undefined : readMediaTurnOverrides(mediaTurnOverrides, routing)
      return {
        sessionId: task.id,
        ...routing,
        ...(frozenDirect ? { directMedia: frozenDirect } : {}),
        ...(overrides ? { mediaTurnOverrides: overrides } : {}),
        workspacePaths: task.workspacePath ? [task.workspacePath] : undefined,
        attachments: frozenDirect ? [] : task.attachments,
        ...(frozenDirect ? {} : {
          thinkingMode: requestedThinkingMode(thinkingForModel(catalog, explicit || inherited, reference.model)),
          subagentModel: settings.subagentModelId || undefined,
          utilityModel: settings.utilityModelId || undefined,
          agentId: task.agentId ?? '',
          skills: sessionResourceSelection(task.resources, 'skills'),
          mcpServers: sessionResourceSelection(task.resources, 'mcpServers'),
          knowledgeBases: sessionResourceSelection(task.resources, 'knowledgeBases'),
          toolkits: task.resources?.toolkits
        })
        // The engine resolves global preferences and this session's override at
        // admission. A cached legacy scope must not overwrite those settings.
      }
    },
    [source, epoch, modelThinkingOverrides, settings.lastModelId, settings.subagentModelId, settings.utilityModelId, settings.imageDelegates, settings.videoDelegates, settings.audioTtsDelegates, settings.audioTranscriptionDelegates, settings.audioMusicDelegates, activeId, sessionModelReady, resolvedModelId, requestModelId, explicitImageModelId]
  )

  /**
   * Capture the Engine-owned binding immediately before every chat mutation.
   * The path stored in the renderer is only a selection hint; the epoch is
   * what prevents a late retry or permission response from crossing a folder
   * switch that happened after the task metadata was rendered.
   */
  const optionsWithWorkspaceBinding = useCallback(async (task: SessionTask, options: SendOptions): Promise<SendOptions> => {
    assertEngineSource(epoch)
    const context = await sessionWorkspaceContext(task.id, task.workspacePath)
    assertEngineSource(epoch)
    return {
      ...options,
      workspaceRoot: context.root,
      ...(context.epoch ? { workspaceBindingEpoch: context.epoch } : {})
    }
  }, [epoch])

  const enqueueNextTurn = async (text: string, mentions: Mention[], draftRevision: number): Promise<void> => {
    assertEngineSource(epoch)
    const task = getSessionState(source).tasks.find(item => item.id === activeId)
    if (task) assertTaskNotArchived(source, task.id)
    if (!task || !isCurrentMediaScope() || preparing || restartBlockingRef.current || uploadCountRef.current > 0 || !isHistoryReady(task.id)) throw new Error('任务或附件尚未就绪，草稿已保留')
    const queuedModel = nextModelForView
    const modelRevision = mediaModelRevision.current
    const originalDraft = getSessionDraft(source, task.id), pendingAttachments = task.attachments
    const base = originalDraft.imageEditBase, baseRevision = imageBaseRevision.current
    const mediaTurnOverrides = mediaTurnOverridesFromDraft(originalDraft.mediaTurnDraft)
    const matchesOriginalMessage = text === originalDraft.text && sameMentions(mentions, originalDraft.mentions)
    if (mediaTurnOverrides && !matchesOriginalMessage)
      throw new Error('草稿已变化，请核对本轮参数后重新排队。')
    const workspaceRevision = workspaceSelectionRevision.current
    const { attachments: sentAttachments, mentions: sentMentions } = freezeDraftAttachmentReferences(pendingAttachments, task.sources, mentions, base)
    const options = await optionsFor(task, { queueModel: queuedModel?.modelId ?? resolvedModelId, requiredModelKind: queuedModel?.requiredModelKind,
      requiredImageHostModel: queuedModel?.requiredImageHostModel, mediaTurnOverrides, mediaTurnDraft: originalDraft.mediaTurnDraft })
    if (base) {
      requireImageEditBaseRoute(options.requiredModelKind, options.imageGenerationModelRef)
      await requireImageFeature('imageEditBase', epoch)
    }
    assertEngineSource(epoch)
    const assertDraftCurrent = (): void => {
      assertEngineSource(epoch)
      const latest = getSessionState(source)
      if (selectedViewRef.current !== selectedView || latest.activeTaskId !== task.id) throw new Error('会话已切换，消息尚未排队。')
      const latestTask = latest.tasks.find(item => item.id === task.id)
      if (!isCurrentMediaScope() || uploadCountRef.current || workspaceSelectionRevision.current !== workspaceRevision ||
        mediaModelRevision.current !== modelRevision || imageBaseRevision.current !== baseRevision ||
        getSessionDraft(source, task.id) !== originalDraft || latestTask?.attachments !== pendingAttachments)
        throw new Error('草稿、模型、工作区或附件已变化，消息尚未排队。')
    }
    assertDraftCurrent()
    if (options.directMedia && (mentions.length || sentAttachments.length)) throw new Error('直接媒体不能混用引用或附件。')
    const resources = (ids: string[] | undefined): SessionQueueDraft['resources']['skills'] => ids === undefined ? { kind: 'inherit' }
      : ids.length ? { kind: 'override', ids: [...ids] } : { kind: 'none' }
    if (sentAttachments.some(file => file.material !== undefined)) {
      const boundOptions = await optionsWithWorkspaceBinding({ ...task, attachments: sentAttachments }, options)
      const verifiedRoot = boundOptions.workspaceRoot
      if (!verifiedRoot || !validSessionWorkspacePath(verifiedRoot)) {
        throw new ChatRequestRejectedError('未能确认当前会话的有效工作区，消息尚未排队。')
      }
      const taskIsDefault = task.workspacePath === null || isSessionScratchPath(task.workspacePath)
      const isDefaultWorkspace = isDefaultMaterialWorkspace(verifiedRoot, boundOptions.workspaceBindingEpoch)
      if (isDefaultWorkspace !== taskIsDefault || (!isDefaultWorkspace && sessionWorkspacePathKey(verifiedRoot) !== sessionWorkspacePathKey(task.workspacePath!))) {
        throw new ChatRequestRejectedError('会话工作区已变化，请重新核对素材后排队。')
      }
      const expectedKey = materialScopeKey(source, isDefaultWorkspace ? null : sessionWorkspacePathKey(verifiedRoot))
      await verifyMaterialAttachmentsBeforeSend(
        task.id,
        expectedKey,
        verifiedRoot,
        boundOptions.workspaceBindingEpoch,
        isDefaultWorkspace,
        sentAttachments,
        epoch
      )
      assertDraftCurrent()
    }
    const submission: SessionQueueDraft = {
      draft: queuedDraft(text, sentMentions, draftRevision),
      model: queueModelSelection(options),
      resources: { skills: resources(options.skills), mcpServers: resources(options.mcpServers), knowledgeBases: resources(options.knowledgeBases),
        toolkits: options.toolkits === undefined ? { kind: 'inherit' } : options.toolkits.length ? { kind: 'override', ids: [...options.toolkits] } : { kind: 'none' } },
      thinking: options.thinkingMode === false ? { kind: 'off' } : options.thinkingMode === true ? { kind: 'on' } : typeof options.thinkingMode === 'string' ? { kind: 'effort', effort: options.thinkingMode } : { kind: 'inherit' },
      ...(options.imageGenerationModelRef ? { imageGenerationModelRef: options.imageGenerationModelRef } : {}),
      ...(options.videoGenerationModelRef ? { videoGenerationModelRef: options.videoGenerationModelRef } : {}),
      ...(options.audioTtsModelRef ? { audioTtsModelRef: options.audioTtsModelRef } : {}),
      ...(options.audioTranscriptionModelRef ? { audioTranscriptionModelRef: options.audioTranscriptionModelRef } : {}),
      ...(options.audioMusicModelRef ? { audioMusicModelRef: options.audioMusicModelRef } : {}),
      ...(options.mediaTurnOverrides ? { mediaTurnOverrides: structuredClone(options.mediaTurnOverrides) } : {}),
      ...(options.directMedia ? { directMedia: structuredClone(options.directMedia) } : {}),
      ...(base ? { imageEditBase: base } : {}),
      ...(options.subagentModel ? { subagentModel: options.subagentModel } : {}), ...(options.utilityModel ? { utilityModel: options.utilityModel } : {}),
      attachments: sentAttachments.map(file => ({ path: file.path, name: file.name, type: file.type, size: file.size,
        attachmentId: file.attachmentId, referenceLabel: file.referenceLabel,
        ...(file.material ? { material: cloneMaterialReceipt(file.material) } : {}),
        ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
        ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {}) }))
    }
    await nextTurnQueue.enqueue(submission)
    invalidateNextStepRecommendations(nextStepScopeKey(source, task.id, epoch))
    observedRunningRecommendationsRef.current.add(nextStepScopeKey(source, task.id, epoch))
    if (epoch !== getEngineSource()) return
    // An ACK belongs to the captured draft. Later typing, navigation and new uploads win over cleanup.
    const after = getSessionState(source), currentDraft = getSessionDraft(source, task.id)
    const clearDraft = matchesOriginalMessage && selectedViewRef.current === selectedView && after.activeTaskId === task.id && !uploadCountRef.current &&
      imageBaseRevision.current === baseRevision && sameSessionDraftMessageVersion(currentDraft, originalDraft) &&
      after.tasks.find(item => item.id === task.id)?.attachments === pendingAttachments
    const clearMedia = (options.mediaTurnOverrides || options.directMedia) && currentDraft.mediaTurnDraft === originalDraft.mediaTurnDraft
    if (clearMedia) rememberDraftMediaDelegates(currentMediaScopeKey, originalDraft.mediaTurnDraft)
    updateSessionState(source, previous => ({ ...previous, tasks: previous.tasks.map(item => item.id === task.id
      ? { ...item,
        materialReceipts: mergeTaskMaterialReceipts(item.materialReceipts, sentAttachments),
        ...(clearMedia ? { mediaTurnDraft: undefined } : {}),
        ...(clearDraft ? { draft: '', mentions: [], imageEditBase: undefined,
        resources: withDraftResourcePatch(item.resources, consumedSessionResourcePatch(item.resources, originalDraft, options)) } : {}),
        attachments: draftAttachmentsAfterSubmission(item.attachments, pendingAttachments, clearDraft), updatedAt: Date.now() } : item) }))
  }

  /** Enqueue a stashed draft directly without modifying the active composer draft or attachments. */
  const enqueueStashedDraft = async (entry: {
    text: string
    mentions: readonly Mention[]
    attachments: readonly ChatAttachment[]
    imageEditBase?: ImageEditBase | null
    mediaTurnDraft?: MediaTurnDraft
  }): Promise<void> => {
    assertEngineSource(epoch)
    const task = getSessionState(source).tasks.find(item => item.id === activeId)
    if (task) assertTaskNotArchived(source, task.id)
    if (!task || !isCurrentMediaScope() || preparing || restartBlockingRef.current || !isHistoryReady(task.id))
      throw new Error('任务尚未就绪，暂存草稿已保留')
    const queuedModel = nextModelForView
    const base = entry.imageEditBase
    const mediaTurnOverrides = mediaTurnOverridesFromDraft(entry.mediaTurnDraft)
    const allSources = mergeSessionAttachments(task.sources, entry.attachments)
    const { attachments: sentAttachments, mentions: sentMentions } = freezeDraftAttachmentReferences(
      entry.attachments, allSources, entry.mentions, base
    )
    const options = await optionsFor(task, {
      queueModel: queuedModel?.modelId ?? resolvedModelId,
      requiredModelKind: queuedModel?.requiredModelKind,
      requiredImageHostModel: queuedModel?.requiredImageHostModel,
      mediaTurnOverrides,
      mediaTurnDraft: entry.mediaTurnDraft
    })
    if (base) {
      requireImageEditBaseRoute(options.requiredModelKind, options.imageGenerationModelRef)
      await requireImageFeature('imageEditBase', epoch)
    }
    assertEngineSource(epoch)
    if (options.directMedia && (entry.mentions.length || sentAttachments.length))
      throw new Error('直接媒体不能混用引用或附件。')
    const resources = (ids: string[] | undefined): SessionQueueDraft['resources']['skills'] => ids === undefined ? { kind: 'inherit' }
      : ids.length ? { kind: 'override', ids: [...ids] } : { kind: 'none' }
    if (sentAttachments.some(file => file.material !== undefined)) {
      const boundOptions = await optionsWithWorkspaceBinding({ ...task, attachments: sentAttachments }, options)
      const verifiedRoot = boundOptions.workspaceRoot
      if (!verifiedRoot || !validSessionWorkspacePath(verifiedRoot)) {
        throw new ChatRequestRejectedError('未能确认当前会话的有效工作区，草稿未入队。')
      }
      const taskIsDefault = task.workspacePath === null || isSessionScratchPath(task.workspacePath)
      const isDefaultWorkspace = isDefaultMaterialWorkspace(verifiedRoot, boundOptions.workspaceBindingEpoch)
      if (isDefaultWorkspace !== taskIsDefault || (!isDefaultWorkspace && sessionWorkspacePathKey(verifiedRoot) !== sessionWorkspacePathKey(task.workspacePath!))) {
        throw new ChatRequestRejectedError('会话工作区已变化，请重新核对素材后再入队。')
      }
      const expectedKey = materialScopeKey(source, isDefaultWorkspace ? null : sessionWorkspacePathKey(verifiedRoot))
      await verifyMaterialAttachmentsBeforeSend(
        task.id, expectedKey, verifiedRoot, boundOptions.workspaceBindingEpoch, isDefaultWorkspace, sentAttachments, epoch
      )
      assertEngineSource(epoch)
    }
    const submission: SessionQueueDraft = {
      draft: queuedDraft(entry.text, sentMentions, Date.now()),
      model: queueModelSelection(options),
      resources: {
        skills: resources(options.skills),
        mcpServers: resources(options.mcpServers),
        knowledgeBases: resources(options.knowledgeBases),
        toolkits: options.toolkits === undefined ? { kind: 'inherit' } : options.toolkits.length ? { kind: 'override', ids: [...options.toolkits] } : { kind: 'none' }
      },
      thinking: options.thinkingMode === false ? { kind: 'off' } : options.thinkingMode === true ? { kind: 'on' } : typeof options.thinkingMode === 'string' ? { kind: 'effort', effort: options.thinkingMode } : { kind: 'inherit' },
      ...(options.imageGenerationModelRef ? { imageGenerationModelRef: options.imageGenerationModelRef } : {}),
      ...(options.videoGenerationModelRef ? { videoGenerationModelRef: options.videoGenerationModelRef } : {}),
      ...(options.audioTtsModelRef ? { audioTtsModelRef: options.audioTtsModelRef } : {}),
      ...(options.audioTranscriptionModelRef ? { audioTranscriptionModelRef: options.audioTranscriptionModelRef } : {}),
      ...(options.audioMusicModelRef ? { audioMusicModelRef: options.audioMusicModelRef } : {}),
      ...(options.mediaTurnOverrides ? { mediaTurnOverrides: structuredClone(options.mediaTurnOverrides) } : {}),
      ...(options.directMedia ? { directMedia: structuredClone(options.directMedia) } : {}),
      ...(base ? { imageEditBase: base } : {}),
      ...(options.subagentModel ? { subagentModel: options.subagentModel } : {}),
      ...(options.utilityModel ? { utilityModel: options.utilityModel } : {}),
      attachments: sentAttachments.map(file => ({
        path: file.path, name: file.name, type: file.type, size: file.size,
        attachmentId: file.attachmentId, referenceLabel: file.referenceLabel,
        ...(file.material ? { material: cloneMaterialReceipt(file.material) } : {}),
        ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
        ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {})
      }))
    }
    await nextTurnQueue.enqueue(submission)
    invalidateNextStepRecommendations(nextStepScopeKey(source, task.id, epoch))
    observedRunningRecommendationsRef.current.add(nextStepScopeKey(source, task.id, epoch))
    if (epoch !== getEngineSource()) return
    updateSessionState(source, previous => ({
      ...previous,
      tasks: previous.tasks.map(item => item.id === task.id
        ? { ...item, materialReceipts: mergeTaskMaterialReceipts(item.materialReceipts, sentAttachments), updatedAt: Date.now() }
        : item)
    }))
  }

  const nameAdmittedTask = useCallback((id: string, text: string, mentions: readonly Mention[], admission: ChatSendAdmission, options: SendOptions): void => {
    const current = (): boolean => epoch === getEngineSource() && source === getEngineStorageKey() && !deletingTaskKeysRef.current.has(`${source}\0${id}`)
    if (!current()) return
    const task = getSessionState(source).tasks.find(item => item.id === id)
    if (!task || task.origin || task.forkedFrom) return
    if (task.autoTitle !== 'eligible') {
      if (task.autoTitle === undefined && admission.firstTurn && task.title === '新任务') {
        updateTask(id, { title: sessionTaskTitle(text, mentions), autoTitle: 'settled' })
      }
      return
    }

    const userPrompt = admission.firstTurn ? sessionTitlePrompt(text, mentions) : ''
    const catalog = getModelState()
    const model = userPrompt ? resolveUtilityChatModel(catalog, [
      options.utilityModel, options.modelRef || options.model || admission.run.modelId, settings.lastModelId, agentIdentity.model
    ], { requireEnabled: true }) : undefined
    const claim = { runId: admission.run.runId }
    updateTask(id, {
      autoTitle: model ? claim : 'settled',
      ...(admission.firstTurn ? { title: sessionTaskTitle(text, mentions) } : {})
    })
    if (!model || !current()) return
    const expectedEngine = getExpectedEngine()
    const generate = async (): Promise<void> => {
      let title: string | undefined
      try {
        const result = await utilityChat({ model, systemPrompt: SESSION_TITLE_SYSTEM_PROMPT, userPrompt, temperature: 0, maxTokens: 128, expectedEngine })
        title = parseGeneratedSessionTitle(result.text)
      } catch {
        // An auxiliary request must not surface as a failure of the admitted chat.
      }
      if (!current() || getSessionState(source).tasks.find(item => item.id === id)?.autoTitle !== claim) return
      updateTask(id, { autoTitle: 'settled', ...(title ? { title } : {}) })
    }
    void generate()
  }, [epoch, source, updateTask, settings.lastModelId, agentIdentity.model])

  const sendTask = useCallback(
    async (task: SessionTask, text: string, mentions: Mention[] = task.mentions ?? [], mode: 'composer' | 'follow-up' | 'replay' = 'composer', collaborators?: AgentCollaborator[], initialMedia?: { overrides?: MediaTurnOverrides; draft?: MediaTurnDraft; direct?: DirectMediaRequest }): Promise<void> => {
      assertEngineSource(epoch)
      assertTaskNotArchived(source, task.id)
      if (workspaceSelectionRef.current?.epoch === epoch) throw new Error('正在切换工作区，请稍后发送。')
      // The stream IPC resolves after its reader closes, possibly after an
      // authoritative terminal snapshot or a later task has been selected.
      // The hook's exact current-session gate owns admission; old IPC promises
      // must not turn into a cross-task or cross-turn composer lock.
      const startKey = `${source}\0${task.id}`
      if (getSessionState(source).activeTaskId !== task.id || hasSessionWork(task.id) || restartBlockingRef.current ||
        deletingTaskKeysRef.current.has(startKey)) return
      // A queued start can be cancelled while history is loading. A later Send
      // is a fresh user intent and must not inherit that cancellation.
      if (pendingStart.current?.source === source && pendingStart.current.id === task.id &&
        cancelledStartsRef.current.get(startKey) === (sendIntentsRef.current.get(startKey) ?? 0)) return
      const sendIntent = (sendIntentsRef.current.get(startKey) ?? 0) + 1
      sendIntentsRef.current.set(startKey, sendIntent)
      cancelledStartsRef.current.delete(startKey)
      let selectedOptions: SendOptions
      const originalDraft = getSessionDraft(source, task.id)
      const mediaTurnOverrides = mode !== 'composer' ? undefined : initialMedia
        ? initialMedia.overrides : mediaTurnOverridesFromDraft(originalDraft.mediaTurnDraft)
      const initialDirect = mode === 'composer' ? initialMedia?.direct : undefined
      const mediaTurnDraft = mode === 'composer' && !initialDirect ? originalDraft.mediaTurnDraft : undefined
      const matchesOriginalMessage = text === originalDraft.text && sameMentions(mentions, originalDraft.mentions)
      if (initialMedia && initialMedia.draft !== originalDraft.mediaTurnDraft || (mediaTurnOverrides || initialDirect) && !matchesOriginalMessage)
        throw new Error('草稿已变化，请核对本轮参数后重新发送。')
      const base = mode === 'composer' ? originalDraft.imageEditBase : undefined
      const baseRevision = imageBaseRevision.current, workspaceRevision = workspaceSelectionRevision.current
      const modelRevision = mediaModelRevision.current
      const taskMediaScope = composerMediaScopeKey(epoch, source, `task:${task.id}`,
        task.workspacePath ? sessionWorkspacePathKey(task.workspacePath) : '')
      const assertBaseCurrent = (): void => {
        if (mode !== 'composer') return
        const state = getSessionState(source)
        const latest = state.tasks.find(item => item.id === task.id)
        const draft = getSessionDraft(source, task.id)
        if (imageBaseRevision.current !== baseRevision || !sameImageEditBase(draft.imageEditBase, base) ||
          draft.mediaTurnDraft !== originalDraft.mediaTurnDraft ||
          (base || mediaTurnOverrides || initialDirect) && (!isCurrentMediaScope() || uploadCountRef.current > 0 ||
            latest?.attachments !== task.attachments || draft !== originalDraft ||
            workspaceSelectionRevision.current !== workspaceRevision || mediaModelRevision.current !== modelRevision))
          throw new Error('草稿、模型、工作区或附件已变化，消息尚未发送。')
      }
      const { attachments: sentAttachments, mentions: sentMentions } = mode === 'follow-up'
        ? { attachments: [], mentions }
        : freezeDraftAttachmentReferences(task.attachments, task.sources, mentions, base)
      const hasMaterial = sentAttachments.some(file => file.material !== undefined)
      const preserveDraft = mode !== 'composer'
      setError(null)
      // Authenticated Work sessions start on a private scratch root until an
      // explicitly selected project is bound. Do that before the first turn so
      // files, Git and tool output all use the task's selected workspace.
      const workspaceSendKey = JSON.stringify([source, epoch, task.id])
      if (workspaceSendRef.current.has(workspaceSendKey)) return
      workspaceSendRef.current.add(workspaceSendKey)
      let sendOptions: SendOptions
      try {
        if (workspaceRebindRef.current?.epoch === epoch && workspaceRebindRef.current.id === task.id) throw new Error('工作区正在切换，请稍后发送。')
        selectedOptions = await optionsFor(task, { mediaTurnOverrides, mediaTurnDraft, directMedia: initialDirect })
        if (selectedOptions.directMedia && (mentions.length || sentAttachments.length || base || collaborators?.length))
          throw new ChatRequestRejectedError('直接媒体不能混用引用、附件、底图或 Agent。')
        if (base) {
          requireImageEditBaseRoute(selectedOptions.requiredModelKind, selectedOptions.imageGenerationModelRef)
          await requireImageFeature('imageEditBase', epoch)
        }
        assertEngineSource(epoch)
        if (getSessionState(source).activeTaskId !== task.id) return
        assertBaseCurrent()
        const latestWorkspace = getSessionState(source).tasks.find(item => item.id === task.id)?.workspacePath
        if (latestWorkspace !== task.workspacePath) throw new Error('任务工作区已变化，请核对后重新发送。')
        // Material receipts are bound to the engine's actual workspace root; never let
        // a stale renderer workspace hint silently rebind the session to another folder.
        if (latestWorkspace && !hasMaterial) await bindSessionWorkspace(task.id, latestWorkspace)
        if (getSessionState(source).tasks.find(item => item.id === task.id)?.workspacePath !== task.workspacePath)
          throw new Error('任务工作区已变化，请核对后重新发送。')
        const sendTaskSnapshot = { ...task, attachments: sentAttachments }
        sendOptions = await optionsWithWorkspaceBinding(sendTaskSnapshot, { ...selectedOptions, attachments: sentAttachments,
          ...(base ? { imageEditBase: base } : {}) })
        if (hasMaterial) {
          const verifiedRoot = sendOptions.workspaceRoot
          if (!verifiedRoot || !validSessionWorkspacePath(verifiedRoot)) {
            throw new ChatRequestRejectedError('未能确认当前会话的有效工作区，消息尚未发送。')
          }
          const taskIsDefault = task.workspacePath === null || isSessionScratchPath(task.workspacePath)
          const isDefaultWorkspace = isDefaultMaterialWorkspace(verifiedRoot, sendOptions.workspaceBindingEpoch)
          if (isDefaultWorkspace !== taskIsDefault || (!isDefaultWorkspace && sessionWorkspacePathKey(verifiedRoot) !== sessionWorkspacePathKey(task.workspacePath!))) {
            throw new ChatRequestRejectedError('会话工作区已变化，请重新核对素材后发送。')
          }
          const expectedKey = materialScopeKey(source, isDefaultWorkspace ? null : sessionWorkspacePathKey(verifiedRoot))
          await verifyMaterialAttachmentsBeforeSend(
            task.id,
            expectedKey,
            verifiedRoot,
            sendOptions.workspaceBindingEpoch,
            isDefaultWorkspace,
            sentAttachments,
            epoch
          )
        }
      } catch (cause) {
        if (epoch === getEngineSource() && getSessionState(source).activeTaskId === task.id) setError(messageOf(cause))
        if (cause instanceof ChatRequestRejectedError && !preserveDraft) {
          clearLaunchingDraft(task.id)
          return
        }
        throw cause
      } finally { workspaceSendRef.current.delete(workspaceSendKey) }
      // Deleting while the binding request is in flight must not let its late
      // continuation send a new first message into the just-deleted session.
      if (epoch !== getEngineSource() || deletingTaskKeysRef.current.has(`${source}\0${task.id}`) ||
        cancelledStartsRef.current.get(startKey) === sendIntent ||
        !getSessionState(source).tasks.some(item => item.id === task.id)) {
        clearLaunchingDraft(task.id)
        return
      }
      assertTaskNotArchived(source, task.id)
      assertBaseCurrent()
      updateTask(task.id, { status: 'running', agentLocked: true, runStartedAt: Date.now(), updatedAt: Date.now() })
      const nextStepScope = nextStepScopeKey(source, task.id, epoch)
      invalidateNextStepRecommendations(nextStepScope)
      observedRunningRecommendationsRef.current.add(nextStepScope)
      const submission = {
        source,
        attachments: [...task.attachments],
        createdAt: Date.now(),
        previousRunId: chat.sessionModel?.runId ?? task.activity?.runId,
        previousRunSeq: task.activity?.seq,
        admitted: false,
        epoch
      }
      submitted.current.set(task.id, submission)
      try {
        const prepared = buildSessionAgentMessage(text, sentMentions)
        const messageToSend = withMaterialBindings(prepared.message, sentAttachments)
        const delegation = collaborators ?? prepared.collaborators
        assertBaseCurrent()
        const onAdmitted = (admission: ChatSendAdmission): void => {
          submission.admitted = true
          if (mode === 'composer') nameAdmittedTask(task.id, text, mentions, admission, sendOptions)
          if (epoch !== getEngineSource()) return
          // A rejected request keeps its complete draft. Admission consumes only
          // the captured message; later edits and selections belong to the user.
          const current = getSessionState(source), currentDraft = getSessionDraft(source, task.id)
          const clearDraft = !preserveDraft && matchesOriginalMessage && selectedViewRef.current === selectedView &&
            current.activeTaskId === task.id && imageBaseRevision.current === baseRevision && !uploadCountRef.current &&
            sameSessionDraftMessageVersion(currentDraft, originalDraft) && current.tasks.find(item => item.id === task.id)?.attachments === task.attachments
          const clearMedia = (sendOptions.mediaTurnOverrides || sendOptions.directMedia) && currentDraft.mediaTurnDraft === originalDraft.mediaTurnDraft
          if (!clearDraft && !clearMedia && !hasMaterial) {
            clearLaunchingDraft(task.id)
            return
          }
          if (clearMedia) rememberDraftMediaDelegates(taskMediaScope, originalDraft.mediaTurnDraft)
          updateSessionState(source, (previous) => ({
            ...previous,
            tasks: previous.tasks.map((item) =>
              item.id === task.id
                ? {
                    ...item,
                    materialReceipts: mergeTaskMaterialReceipts(item.materialReceipts, sentAttachments),
                    ...(clearMedia ? { mediaTurnDraft: undefined } : {}),
                    ...(clearDraft ? {
                      draft: '',
                      mentions: [],
                      imageEditBase: undefined,
                      resources: withDraftResourcePatch(item.resources, consumedSessionResourcePatch(item.resources, { text, mentions }, sendOptions)),
                      attachments: draftAttachmentsAfterSubmission(item.attachments, submission.attachments, true),
                      updatedAt: Date.now()
                    } : {})
                  }
                : item
            )
          }))
          clearLaunchingDraft(task.id)
        }
        // Keep the launch state until chatSend synchronously installs the
        // optimistic streaming message. Clearing it earlier leaves a render
        // where neither startup nor streaming owns the running feedback.
        if (pendingStart.current?.source === source && pendingStart.current.id === task.id) pendingStart.current = null
        await chatSend(messageToSend, {
          ...sendOptions,
          ...(delegation.length ? { collaborators: delegation } : {})
        }, onAdmitted)
        if (epoch !== getEngineSource()) return
        // A follow-up from the Agent panel is independent of an unsent composer
        // draft. Its attachments and mention offsets must stay untouched.
        if (mode === 'follow-up') return
        updateSessionState(source, (previous) => ({
          ...previous,
          tasks: previous.tasks.map((item) => {
            if (item.id !== task.id) return item
            return {
              ...item,
              materialReceipts: mergeTaskMaterialReceipts(item.materialReceipts, sentAttachments),
              sources: mergeSessionAttachments(item.sources, sentAttachments),
              updatedAt: Date.now()
            }
          })
        }))
      } catch (cause) {
        if (pendingStart.current?.source === source && pendingStart.current.id === task.id) pendingStart.current = null
        clearLaunchingDraft(task.id)
        if (epoch === getEngineSource() && submitted.current.get(task.id) === submission) {
          setError(messageOf(cause))
          updateTask(task.id, { status: 'error', runStartedAt: undefined })
        }
        if (preserveDraft) throw cause
      }
    },
    [epoch, bindSessionWorkspace, chatSend, chat.sessionModel, clearLaunchingDraft, hasSessionWork, isCurrentMediaScope, nameAdmittedTask, optionsFor,
      optionsWithWorkspaceBinding, rememberDraftMediaDelegates, updateTask, source, selectedView]
  )
  const sendTaskRef = useRef(sendTask)
  useLayoutEffect(() => {
    sendTaskRef.current = sendTask
  }, [sendTask])

  useLayoutEffect(() => {
    if (!activeId || !engineReady) return
    let alive = true
    const force = forceHistoryAttemptRef.current === historyAttempt && historyAttempt > 0
    if (force) forceHistoryAttemptRef.current = 0
    const currentTask = getSessionState(source).tasks.find((item) => item.id === activeId)
    setError(null)

    const runPendingStart = async (): Promise<void> => {
      if (!alive || epoch !== getEngineSource()) return
      if (!isHistoryReady(activeId)) return
      const start = pendingStart.current
      if (start?.source === source && start.epoch === epoch && start.id === activeId) {
        const task = getSessionState(source).tasks.find((item) => item.id === activeId)
        try {
          if (task) await sendTaskRef.current(task, start.text, start.mentions, 'composer', undefined,
            { overrides: start.mediaTurnOverrides, draft: start.mediaTurnDraft, direct: start.directMedia })
        } finally {
          if (pendingStart.current === start) {
            pendingStart.current = null
            clearLaunchingDraft(start.id)
            if (alive && epoch === getEngineSource()) setError(previous => previous ?? '首条消息未能发送，草稿已保留。')
          }
        }
      }
    }

    if (!force && hydrateCachedView(activeId, { activity: currentTask?.activity, status: currentTask?.status, archived: currentTask?.archived })) {
      setLoaded({ source, epoch, id: activeId })
      void reconcileCachedView(activeId, currentTask?.activity)
        .then(runPendingStart)
        .catch((cause) => {
          if (alive) setError(messageOf(cause))
        })
      return () => {
        alive = false
      }
    }

    setLoaded(null)
    void resumeStream(activeId, force ? { force: true } : undefined)
      .then(async () => {
        if (!alive || epoch !== getEngineSource()) return
        setLoaded({ source, epoch, id: activeId })
        await runPendingStart()
      })
      .catch((cause) => {
        if (alive) {
          if (pendingStart.current?.source === source && pendingStart.current.id === activeId) {
            pendingStart.current = null
            clearLaunchingDraft(activeId)
          }
          setLoaded({ source, epoch, id: activeId })
          setError(messageOf(cause))
        }
      })
    return () => {
      alive = false
    }
  }, [activeId, source, epoch, engineReady, resumeStream, hydrateCachedView, reconcileCachedView, isHistoryReady, historyAttempt, clearLaunchingDraft])

  // A cache hydrate can happen synchronously from selectTask, before the
  // history effect has had a chance to update its local loaded marker. Treat
  // the chat owner as authoritative in that narrow window so the cached view
  // is rendered in the same batch as the new task selection.
  const restored = (loaded?.source === source && loaded.epoch === epoch && loaded.id === activeId) ||
    Boolean(activeId && isHistoryReady(activeId))
  useEffect(() => {
    if (!activeId || !restored || !chat.forkOrigin || epoch !== getEngineSource()) return
    const current = getSessionState(source).tasks.find(item => item.id === activeId)
    if (!current || current.forkedFrom) return
    const parentTask = getSessionState(source).tasks.find(item => item.id === chat.forkOrigin?.sourceSessionId)
    const origin = forkOriginFromEngine(chat.forkOrigin, parentTask?.title)
    if (origin) updateTask(activeId, { forkedFrom: origin })
  }, [activeId, restored, chat.forkOrigin, epoch, source, updateTask])
  const previewReady = Boolean(chat.publishedRecovery?.source === epoch && chat.publishedRecovery.sessionId === activeId && chat.publishedRecovery.previewAvailable)
  const messages = restored || previewReady ? chat.messages : []
  const preparing = Boolean(activeId && pendingStart.current?.source === source && pendingStart.current.id === activeId)
  const workspaceLocked = Boolean(activeTask && (activeTask.agentLocked || activeTask.status !== 'draft' || messages.length > 0 || preparing || activeTask.activity))
  const agentLocked = Boolean(activeTask && (activeTask.status === 'running' || chat.streaming || preparing))
  const workspaceSelectionBusy = Boolean(workspaceSelection && workspaceSelection.source === source && workspaceSelection.epoch === epoch)
  const draftHasWorkspaceMention = useSessionDraftHasWorkspaceMention(source, activeId)
  const draftHasWorkspaceReferences = Boolean(
    // Draft attachments/sources now live in the engine's global per-session scratch workspace.
    // Only explicit project file/dir/code mentions lock workspace switching.
    draftHasWorkspaceMention
  )
  const workspaceSelectionReason = uploadCount > 0 ? '附件正在上传，完成后可切换工作区。'
    : activeTask && (workspaceLocked || hasSessionWork(activeTask.id)) ? '任务已开始，工作目录保持固定。'
      : draftHasWorkspaceReferences ? '移除草稿中的附件或文件引用后可切换工作区。'
      : activeTask && !restored ? '正在读取会话，完成后可切换工作区。' : null
  const streaming = Boolean((restored || previewReady) && chat.streaming)
  const recoveryEntries = nextTurnQueue.state?.scope.taskId === activeId
    ? nextTurnQueue.state.entries.filter(entry => entry.envelope.recovery) : []
  // Only actively dispatching/streaming recovery entries should block new messages;
  // stale paused/unknown/unobserved recovery entries after a restart must not permanently lock the session.
  const restartPending = nextTurnQueue.saving || recoveryEntries.some(entry =>
    entry.phase === 'dispatching' || (entry.phase === 'accepted' && streaming && !continuationObserved(entry, messages)))
  restartBlockingRef.current = restartPending
  const recoveryReceipt = recoveryEntries.findLast(entry => entry.phase === 'accepted')
  const recoveryRunId = recoveryReceipt && recoveryReceipt.phase === 'accepted'
    ? recoveryReceipt.receipt.runId : undefined
  const recoveryAttemptId = recoveryReceipt && 'receipt' in recoveryReceipt ? recoveryReceipt.receipt.attemptId : undefined
  const hasRecoveryRun = Boolean(recoveryReceipt && continuationObserved(recoveryReceipt, messages))
  useEffect(() => {
    if (!activeId || !engineReady || !restored || !recoveryRunId || hasRecoveryRun || streaming) return
    let alive = true, timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const attach = async (): Promise<void> => {
      try {
        await resumeStream(activeId, { force: true })
      } catch (cause) {
        if (alive && epoch === getEngineSource()) setError(messageOf(cause))
      }
      // The queue owns admission; this read only follows its exact new run.
      // Allow a short projection lag without issuing another execution request.
      if (alive && ++attempts < 3) timer = setTimeout(() => void attach(), 1500)
    }
    void attach()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [activeId, epoch, engineReady, restored, recoveryRunId, recoveryAttemptId, hasRecoveryRun, streaming, resumeStream])
  useEffect(() => {
    // A retry's history mutation is over once the new stream starts. Its IPC
    // promise lasts until completion; that must not lock normal running actions.
    const operation = messageActionRef.current
    if (streaming && operation?.action === 'retry' && operation.source === source && operation.taskId === activeId) {
      messageActionRef.current = null
      setMessageAction(null)
    }
  }, [streaming, source, activeId])
  // Streaming text replaces the active message object on every token. File
  // receipts do not change during those frames, so keep the derived artifact
  // array stable until a receipt, task scope, or source actually changes.
  const artifactCache = useRef<{
    scope: string
    commandJobs: CommandJobSnapshot[]
    sources: readonly { tools: ChatMessage['tools']; status: ChatMessage['status']; hasRunningTool: boolean; runId?: string; conversationId?: string }[]
    value: SessionArtifact[]
  }>({ scope: '', commandJobs: EMPTY_COMMAND_JOBS, sources: [], value: [] })
  const artifacts = useMemo(() => {
    const scope = `${source}\0${activeId ?? ''}`
    const previous = artifactCache.current
    if (
      previous.scope === scope &&
      previous.commandJobs === chat.commandJobs &&
      previous.sources.length === messages.length &&
      messages.every((message, index) => {
        const prev = previous.sources[index]
        return (
          message.tools === prev.tools &&
          (!prev.hasRunningTool || message.status === prev.status) &&
          (chat.commandJobs.length === 0 || (message.runId === prev.runId && message.conversationId === prev.conversationId))
        )
      })
    ) {
      return previous.value
    }
    const sources = messages.map(message => ({
      tools: message.tools,
      status: message.status,
      hasRunningTool: message.tools.some(tool => tool.state === 'running'),
      runId: message.runId,
      conversationId: message.conversationId
    }))
    const next = sessionArtifacts(messages, chat.commandJobs, activeId ?? undefined)
    if (previous.scope === scope && previous.value.length === next.length && previous.value.every((item, index) => {
      const candidate = next[index]
      return item.id === candidate.id && item.path === candidate.path && item.name === candidate.name &&
        item.content === candidate.content && item.status === candidate.status && item.createdAt === candidate.createdAt &&
        item.producerChildSessionId === candidate.producerChildSessionId && item.producerRunId === candidate.producerRunId
    })) {
      artifactCache.current = { scope, commandJobs: chat.commandJobs, sources, value: previous.value }
      return previous.value
    }
    artifactCache.current = { scope, commandJobs: chat.commandJobs, sources, value: next }
    return next
  }, [activeId, messages, source, chat.commandJobs])
  const workspaceRunId = restored && chat.sessionModel?.source === epoch && chat.sessionModel.sessionId === activeId ? chat.sessionModel.runId : undefined
  const currentRun = useMemo(() => rootFollowupRun(messages, activeId, workspaceRunId), [messages, activeId, workspaceRunId])
  // Only this latest bound root may answer its original pending request. A
  // stopped root needs an explicit decision; ordinary continuation stays blocked.
  const pending = useMemo(() => currentRun && ['waiting', 'cancelled'].includes(currentRun.status)
    ? currentRun.pending.filter(item => item.status === 'pending').map(item => normalizeRunPending(item, currentRun.runId))
      .filter((item): item is PendingInteraction => item !== null)
    : [], [currentRun])

  const recoveredSources = useRef(new Map<string, Set<string>>())
  useEffect(() => {
    const observedId = chat.sessionModel?.sessionId
    if (!observedId || chat.sessionModel?.source !== epoch) return
    const task = getSessionState(source).tasks.find(item => item.id === observedId)
    if (!task) return
    const key = `${source}\0${epoch}\0${observedId}`
    const seen = recoveredSources.current.get(key) ?? new Set<string>()
    const published = publishedAttachmentSources(chat.messages)
    const discovered = sessionMessageAttachments(chat.messages)
    const incoming = discovered.filter(file => !seen.has(file.path))
    for (const file of incoming) seen.add(file.path)
    if (incoming.length) recoveredSources.current.set(key, seen)
    // A queue/reconnect may publish attachments without passing sendTask. Import
    // each receipt once so removing a resource is not undone by streaming frames,
    // while upgrading still-present resources with newly published sourceAttachment bindings.
    const existing = attachPublishedSources(task.sources, published)
    const sources = incoming.length ? mergeSessionAttachments(existing, incoming) : existing
    if (sources.length !== task.sources.length || sources.some((file, index) => file !== task.sources[index]))
      updateTask(observedId, { sources })
  }, [epoch, source, chat.sessionModel, chat.messages, updateTask])

  useEffect(() => {
    const observedId = chat.sessionModel?.sessionId
    if (!observedId || chat.sessionModel?.source !== epoch) return
    const task = getSessionState(source).tasks.find((item) => item.id === observedId)
    const sent = submitted.current.get(observedId)
    const root = chat.messages.reduce<NonNullable<ChatMessage['run']> | undefined>((latest, message) => {
      const run = message.run
      if (!run || run.sessionId !== observedId || run.runId !== chat.sessionModel?.runId) return latest
      return !latest || run.version > latest.version ? run : latest
    }, undefined)
    const activity = sessionTaskActivityFromRun({ run: root }, observedId)
    const currentSubmission = sent?.source === source && sent.epoch === epoch ? sent : undefined
    if (currentSubmission && activity && sessionTaskRunAdmitted(activity, currentSubmission)) currentSubmission.admitted = true
    // During admission the last confirmed root still belongs to the preceding
    // turn. Neither its terminal status nor an empty recovery can undo Send.
    const awaitingAdmission = pendingStart.current?.source === source && pendingStart.current.id === observedId ||
      currentSubmission && !currentSubmission.admitted
    if (task && !awaitingAdmission) {
      const patch = root && sessionTaskRunPatch(task, { run: root }, Date.now())
      if (patch) updateTask(observedId, patch)
      else if (!root && !task.activity) {
        const next = sessionStatus(chat.messages, chat.streaming) ?? (
          isHistoryReady(observedId) && !chat.messages.length && !chat.streaming ? 'draft' : null)
        if (next && next !== task.status) updateTask(observedId, { status: next, updatedAt: Date.now(),
          runStartedAt: next === 'running' || next === 'waiting' ? task.runStartedAt ?? Date.now() : undefined })
      }
    }
    const last = chat.messages.filter((message) => message.role === 'assistant').at(-1)
    if (
      sent?.source === source &&
      last &&
      last.createdAt >= sent.createdAt &&
      !chat.streaming
    ) {
      // Only admission consumes a draft. Rejection or uncertain delivery already
      // leaves it intact; an execution failure must not restore a sent message
      // or mix its attachments into a new draft. Explicit editing owns recovery.
      if (['done', 'error', 'aborted', 'interrupted'].includes(last.status))
        submitted.current.delete(observedId)
    }
  }, [epoch, chat.messages, chat.streaming, chat.sessionModel, source, updateTask, isHistoryReady])

  const hasQueuedNextTurns = activeQueueEntries(nextTurnQueue.state).length > 0
  const launchingActive = Boolean(activeTask && pendingStart.current?.source === source && pendingStart.current.id === activeTask.id)
  useEffect(() => {
    if (!activeTask || activeTask.archived || !engineReady || !restored || !isHistoryReady(activeTask.id)) return
    const scopeKey = nextStepScopeKey(source, activeTask.id, epoch)
    const busy = streaming || launchingActive || restartPending || chat.stopping ||
      pending.length > 0 || hasQueuedNextTurns || ['running', 'waiting'].includes(activeTask.status)
    if (busy) {
      observedRunningRecommendationsRef.current.add(scopeKey)
      cancelBackgroundRecommendationTimer(scopeKey)
      backgroundRecommendationStateRef.current.delete(scopeKey)
      invalidateNextStepRecommendations(scopeKey, undefined, { resumePending: true })
      return
    }
    if (!settings.showNextStepRecommendations) return
    if (!observedRunningRecommendationsRef.current.has(scopeKey)) {
      const cachedContext = extractCompletedNextStepContext(messages, activeTask.id)
      if (cachedContext) void hydrateNextStepRecommendations(scopeKey, cachedContext)
      return
    }
    const context = extractCompletedNextStepContext(messages, activeTask.id)
    if (!context) return
    // Navigating away after a foreground completion must not fetch the same answer again.
    const version = recommendationVersion(activeTask)
    cancelBackgroundRecommendationTimer(scopeKey)
    if (version) {
      backgroundRecommendationStateRef.current.set(scopeKey, { versionKey: version, attempts: 0, inFlight: false, done: true })
    }
    void requestNextStepRecommendations(scopeKey, {
      context,
      utilityModel: settings.utilityModelId,
      sessionModel: resolvedModelId || modelId,
      defaultModel: canonicalModelId(settings.lastModelId || agentIdentity.model),
      expectedEngine: getExpectedEngine()
    })
  }, [
    activeTask,
    engineReady,
    restored,
    isHistoryReady,
    source,
    epoch,
    streaming,
    launchingActive,
    restartPending,
    chat.stopping,
    pending.length,
    hasQueuedNextTurns,
    settings.showNextStepRecommendations,
    settings.utilityModelId,
    settings.lastModelId,
    messages,
    resolvedModelId,
    modelId,
    agentIdentity.model,
    canonicalModelId,
    cancelBackgroundRecommendationTimer
  ])

  // Give a click on the completion indicator priority. The foreground already
  // has the answer; only tasks left in the background need a separate tail read.
  // Keep timers per-task across unrelated state.tasks updates so streaming in
  // one session cannot starve pre-generation for another completed session.
  useEffect(() => {
    if (!engineReady || !restored) return
    const activeId = activeTask?.id
    const states = backgroundRecommendationStateRef.current
    const timers = backgroundRecommendationTimersRef.current
    const eligibleScopes = new Set<string>()
    const scheduleBackgroundAttempt = (taskId: string, scopeKey: string, versionKey: string, modelId: string | undefined): void => {
      const existingState = states.get(scopeKey)
      if (existingState && existingState.versionKey === versionKey) {
        if (existingState.done || existingState.inFlight) return
      }
      const existingTimer = timers.get(scopeKey)
      if (existingTimer && existingTimer.versionKey === versionKey) return
      cancelBackgroundRecommendationTimer(scopeKey)
      const currentState = existingState && existingState.versionKey === versionKey
        ? existingState
        : { versionKey, attempts: 0, inFlight: false, done: false }
      const delay = nextBackgroundNextStepDelayMs(currentState.attempts)
      if (delay === null) {
        currentState.done = true
        states.set(scopeKey, currentState)
        return
      }
      states.set(scopeKey, currentState)
      const stillBackground = (): boolean => {
        if (epoch !== getEngineSource() || !isEngineReady() || stoppingTaskIdsRef.current.has(taskId) ||
          deletingTaskKeysRef.current.has(`${source}\0${taskId}`) || pendingStart.current?.id === taskId) return false
        const latest = getSessionState(source)
        return latest.activeTaskId !== taskId && recommendationVersion(latest.tasks.find(item => item.id === taskId)) === versionKey
      }
      const timer = setTimeout(async () => {
        timers.delete(scopeKey)
        const state = states.get(scopeKey)
        if (!state || state.versionKey !== versionKey || state.done || state.inFlight) return
        if (!stillBackground()) return
        state.attempts += 1
        state.inFlight = true
        let shouldRetry = false
        let terminal = false
        try {
          const page = await requestOrThrow<unknown>({
            method: 'GET', path: '/conversation/display', query: backgroundNextStepQuery(taskId)
          })
          if (states.get(scopeKey) !== state || state.versionKey !== versionKey || !stillBackground()) return
          const latestTask = getSessionState(source).tasks.find(item => item.id === taskId)
          const context = latestTask ? backgroundNextStepContext(page, latestTask) : null
          if (!context) {
            shouldRetry = true
            return
          }
          terminal = true
          await requestNextStepRecommendations(scopeKey, {
            context,
            utilityModel: settings.utilityModelId,
            sessionModel: canonicalModelId(latestTask?.modelId ?? modelId ?? ''),
            defaultModel: canonicalModelId(settings.lastModelId || agentIdentity.model),
            expectedEngine: getExpectedEngine()
          })
        } catch (error) {
          shouldRetry = isRetryableBackgroundNextStepError(error)
          terminal = !shouldRetry
        } finally {
          state.inFlight = false
          if (states.get(scopeKey) === state && state.versionKey === versionKey) {
            if (terminal) {
              state.done = true
            } else if (shouldRetry && stillBackground()) {
              if (nextBackgroundNextStepDelayMs(state.attempts) !== null) {
                scheduleBackgroundAttempt(taskId, scopeKey, versionKey, modelId)
              } else {
                state.done = true
              }
            }
          }
        }
      }, delay)
      timers.set(scopeKey, { versionKey, timer })
    }
    for (const task of state.tasks) {
      const scopeKey = nextStepScopeKey(source, task.id, epoch)
      if (task.id === activeId || task.archived) {
        cancelBackgroundRecommendationTimer(scopeKey)
        continue
      }
      if (['running', 'waiting'].includes(task.status)) {
        observedRunningRecommendationsRef.current.add(scopeKey)
        cancelBackgroundRecommendationTimer(scopeKey)
        states.delete(scopeKey)
        invalidateNextStepRecommendations(scopeKey, undefined, { resumePending: true })
        continue
      }
      if (!settings.showNextStepRecommendations || task.status !== 'done') {
        cancelBackgroundRecommendationTimer(scopeKey)
        continue
      }
      if (!observedRunningRecommendationsRef.current.has(scopeKey)) {
        cancelBackgroundRecommendationTimer(scopeKey)
        continue
      }
      if (
        stoppingTaskIdsRef.current.has(task.id) ||
        deletingTaskKeysRef.current.has(`${source}\0${task.id}`) ||
        (pendingStart.current?.source === source && pendingStart.current.id === task.id)
      ) {
        cancelBackgroundRecommendationTimer(scopeKey)
        continue
      }
      const versionKey = recommendationVersion(task)
      if (!versionKey) {
        cancelBackgroundRecommendationTimer(scopeKey)
        continue
      }
      eligibleScopes.add(scopeKey)
      scheduleBackgroundAttempt(task.id, scopeKey, versionKey, task.modelId)
    }
    for (const scopeKey of [...timers.keys()]) {
      if (!eligibleScopes.has(scopeKey)) cancelBackgroundRecommendationTimer(scopeKey)
    }
  }, [
    state.tasks,
    activeTask?.id,
    engineReady,
    restored,
    source,
    epoch,
    settings.showNextStepRecommendations,
    settings.utilityModelId,
    settings.lastModelId,
    agentIdentity.model,
    canonicalModelId,
    cancelBackgroundRecommendationTimer
  ])

  const completedPrewarmAttemptedRef = useRef(new Map<string, string>())
  const completedPrewarmTimersRef = useRef(new Map<string, { versionKey: string; timer: ReturnType<typeof setTimeout> }>())
  useEffect(() => {
    const attempts = completedPrewarmAttemptedRef.current
    const timers = completedPrewarmTimersRef.current
    return () => {
      for (const entry of timers.values()) clearTimeout(entry.timer)
      timers.clear()
      attempts.clear()
    }
  }, [source, epoch, engineReady])

  // Prewarm newly completed unread background sessions into the LRU view cache
  // so clicking their purple unread dot swaps synchronously in one frame.
  useEffect(() => {
    if (!engineReady) return
    const currentActiveId = activeTask?.id
    const attempts = completedPrewarmAttemptedRef.current
    const timers = completedPrewarmTimersRef.current
    const eligibleKeys = new Set<string>()

    const cancelPrewarmTimer = (key: string): void => {
      const existing = timers.get(key)
      if (!existing) return
      clearTimeout(existing.timer)
      timers.delete(key)
    }

    const completedVersionKey = (task: SessionTask): string => {
      const activity = task.activity
      if (activity) {
        return JSON.stringify([activity.runId, activity.attemptId, activity.seq, activity.version, activity.status])
      }
      return `done:${task.updatedAt}`
    }

    for (const task of state.tasks) {
      const key = `${source}\0${task.id}`
      if (
        task.id === currentActiveId ||
        task.archived ||
        task.status !== 'done' ||
        !task.completionUnread ||
        stoppingTaskIdsRef.current.has(task.id) ||
        deletingTaskKeysRef.current.has(key) ||
        (pendingStart.current?.source === source && pendingStart.current.id === task.id)
      ) {
        cancelPrewarmTimer(key)
        continue
      }

      const cached = sessionViewCache.peek(epoch, source, task.id)
      if (
        cached &&
        !cached.stale &&
        fingerprintMatchesActivity(cached.versionFingerprint, task.activity) &&
        !shouldSkipCachedView(cached, { activity: task.activity, status: task.status, archived: task.archived })
      ) {
        cancelPrewarmTimer(key)
        continue
      }

      const versionKey = completedVersionKey(task)
      eligibleKeys.add(key)
      if (attempts.get(key) === versionKey) continue
      const scheduled = timers.get(key)
      if (scheduled && scheduled.versionKey === versionKey) continue
      cancelPrewarmTimer(key)

      const taskId = task.id
      const taskActivity = task.activity
      const taskStatus = task.status
      const taskArchived = task.archived
      const stillEligible = (): boolean => {
        if (
          epoch !== getEngineSource() ||
          !isEngineReady() ||
          stoppingTaskIdsRef.current.has(taskId) ||
          deletingTaskKeysRef.current.has(key) ||
          pendingStart.current?.id === taskId
        ) {
          return false
        }
        const latestState = getSessionState(source)
        if (latestState.activeTaskId === taskId) return false
        const latestTask = latestState.tasks.find(item => item.id === taskId)
        return Boolean(
          latestTask &&
          !latestTask.archived &&
          latestTask.status === 'done' &&
          latestTask.completionUnread &&
          completedVersionKey(latestTask) === versionKey
        )
      }

      const timer = setTimeout(() => {
        timers.delete(key)
        if (!stillEligible() || attempts.get(key) === versionKey) return
        attempts.set(key, versionKey)
        void prewarmCompletedSessionView({
          sessionId: taskId,
          engineSource: epoch,
          storageKey: source,
          activity: taskActivity,
          status: taskStatus,
          archived: taskArchived,
          isStillEligible: stillEligible
        })
      }, 120)
      timers.set(key, { versionKey, timer })
    }

    for (const key of [...timers.keys()]) {
      if (!eligibleKeys.has(key)) cancelPrewarmTimer(key)
    }
  }, [state.tasks, activeTask?.id, engineReady, source, epoch])

  const createTask = useCallback(
    async (text?: string, mentions: Mention[] = [], projectPath?: string, draftId?: string): Promise<string | undefined> => {
      flushSessionDrafts(source)
      if (workspaceSelectionRef.current?.epoch === epoch) {
        setError('正在切换工作区，请稍后开始任务。')
        return
      }
      if (uploadCountRef.current || (text !== undefined && hasPendingUpload(null))) {
        setError('附件仍在上传，请完成后再新建任务。')
        return
      }
      assertEngineSource(epoch)
      const current = getSessionState(source)
      const fromHome = text !== undefined
      const originalDraft = getSessionDraft(source, null)
      const workspaceRevision = workspaceSelectionRevision.current
      const modelRevision = mediaModelRevision.current
      const targetWorkspacePath = projectPath ?? current.homeWorkspacePath
      const homeWorkspaceKey = current.homeWorkspacePath ? sessionWorkspacePathKey(current.homeWorkspacePath) : ''
      const targetWorkspaceKey = targetWorkspacePath ? sessionWorkspacePathKey(targetWorkspacePath) : ''
      const homeMediaScope = composerMediaScopeKey(epoch, source, 'home', homeWorkspaceKey)
      const selectedHomeMedia = mediaSelectionsRef.current.get(homeMediaScope)
      const mediaTurnDraft = fromHome ? originalDraft.mediaTurnDraft : undefined
      const homeMediaSelections = fromHome && homeWorkspaceKey === targetWorkspaceKey
        ? restoreMediaTurnDelegates(selectedHomeMedia, mediaTurnDraft) : undefined
      const catalog = getModelState()
      const homeDirect = fromHome && current.homeDirectMediaChoice === current.homeModelId
      const submissionReference = fromHome ? resolveSubmissionModel(catalog, current.homeModelId, settings.lastModelId,
        undefined, undefined, { directMedia: homeDirect }) : undefined
      const submissionDirect = submissionReference && 'directMedia' in submissionReference
        ? readDirectMedia(submissionReference.directMedia) : undefined
      const directMedia = homeDirect && submissionDirect
        ? directMediaFromDraft(mediaTurnDraft, submissionDirect) : undefined
      const mediaTurnOverrides = directMedia ? undefined : mediaTurnOverridesFromDraft(mediaTurnDraft)
      if (directMedia) {
        if (text !== originalDraft.text || !sameMentions(mentions, originalDraft.mentions) || homeWorkspaceKey !== targetWorkspaceKey)
          throw new Error('首页草稿或工作区已变化，请核对本轮参数后重新发送。')
        if (mentions.length || current.homeAgentId || draftAttachments(current.homeAttachments, current.homeSources, mentions).length)
          throw new Error('直接媒体不能混用引用、附件或 Agent。')
        if (Object.values(current.homeResources).some(resources => resources.length))
          throw new Error('直接媒体不能混用工具包、技能、MCP 或知识库。')
        const models = selectedMediaTurnModels(catalog, submissionReference?.value ?? '', undefined, homeMediaSelections)
        const issue = mediaTurnDraftIssue(mediaTurnDraft, models, true)
        if (issue) throw new Error(issue)
      }
      if (mediaTurnOverrides) {
        if (text !== originalDraft.text || !sameMentions(mentions, originalDraft.mentions) || homeWorkspaceKey !== targetWorkspaceKey)
          throw new Error('首页草稿或工作区已变化，请核对本轮参数后重新发送。')
        const models = selectedMediaTurnModels(catalog, submissionReference?.value ?? '', current.homeImageModelChoice, homeMediaSelections)
        const issue = mediaTurnDraftIssue(mediaTurnDraft, models)
        if (issue) throw new Error(issue)
        await requireMediaTurnOverrides(epoch)
      }
      if (fromHome && homeMediaSelections && catalog.loaded) {
        const isImageMainModel = submissionReference?.model?.modelKind === 'image'
        const isDirectMediaMainModel = Boolean(directMedia)
        const canCallTools = submissionReference?.model?.resolvedCapabilities?.toolCalling ?? submissionReference?.model?.capabilities?.toolCalling
        const mediaSettings = {
          imageDelegates: settings.imageDelegates,
          videoDelegates: settings.videoDelegates,
          audioTtsDelegates: settings.audioTtsDelegates,
          audioMusicDelegates: settings.audioMusicDelegates
        }
        const explicitSlots: ComposerMediaDelegateSlot[] = []
        for (const slot of ['image', 'video', 'audio-tts', 'audio-music'] as const) {
          const candidate = resolveComposerMediaCandidate({
            slot,
            selection: composerMediaSelectionOf(homeMediaSelections, slot),
            settings: mediaSettings,
            source,
            catalog,
            isImageMainModel,
            isDirectMediaMainModel,
            canCallTools
          })
          if (candidate.mode === 'explicit') explicitSlots.push(slot)
        }
        await Promise.all(explicitSlots.map(async slot => {
          const feature: ImageEngineFeature = MEDIA_DELEGATE_ENGINE_FEATURE[slot]
          try {
            await requireImageFeature(feature, epoch)
          } catch (cause) {
            if (cause instanceof ImageHostCapabilityError) {
              const isUnsupported = cause.message === imageFeatureUnavailable[feature]
              throw new UnavailableMediaDelegateError(slot, 'engine-unsupported', isUnsupported ? undefined : cause.message)
            }
            throw cause
          }
        }))
      }
      assertEngineSource(epoch)
      const latest = getSessionState(source)
      if (fromHome && (selectedViewRef.current !== selectedView || latest.activeTaskId !== null ||
        workspaceSelectionRef.current?.epoch === epoch || workspaceSelectionRevision.current !== workspaceRevision ||
        latest.homeWorkspacePath !== current.homeWorkspacePath || latest.homeModelId !== current.homeModelId ||
        latest.homeImageModelChoice !== current.homeImageModelChoice || latest.homeDirectMediaChoice !== current.homeDirectMediaChoice || latest.homeAgentId !== current.homeAgentId ||
        current.homeSessionId && latest.homeSessionId !== current.homeSessionId ||
        latest.homeAttachments !== current.homeAttachments || latest.homeSources !== current.homeSources ||
        latest.homeResources !== current.homeResources || uploadCountRef.current || hasPendingUpload(null) || getSessionDraft(source, null) !== originalDraft ||
        mediaModelRevision.current !== modelRevision || mediaSelectionsRef.current.get(homeMediaScope) !== selectedHomeMedia)) {
        throw new Error('首页草稿、模型或工作区已变化，消息尚未发送。')
      }
      const initialModel = fromHome ? submissionReference!.value
        : current.homeModelId || canonicalModelId(settings.lastModelId)
      const draft = text ?? ''
      const id = (fromHome ? latest.homeSessionId : draftId) ?? 'work-' + crypto.randomUUID()
      const now = Date.now()
      const task: SessionTask = {
        id,
        title: sessionTaskTitle(draft, mentions),
        autoTitle: 'eligible',
        draft,
        status: 'draft',
        createdAt: now,
        updatedAt: now,
        // A null selection belongs to this session’s scratch directory, including on remote engines.
        workspacePath: targetWorkspacePath,
        modelId: initialModel,
        attachments: fromHome ? current.homeAttachments : [],
        sources: fromHome ? current.homeSources : [],
        agentId: fromHome ? current.homeAgentId || undefined : undefined,
        mentions,
        resources: fromHome ? current.homeResources : { skills: [], mcpServers: [], knowledgeBases: [], toolkits: [] },
        archived: false
      }
      if (fromHome) {
        task.mediaTurnDraft = mediaTurnDraft
        const taskMediaScope = composerMediaScopeKey(epoch, source, `task:${id}`, targetWorkspaceKey)
        updateMediaSelections(previous => {
          if (!previous.has(homeMediaScope) && !homeMediaSelections) return previous
          const next = new Map(previous)
          next.delete(homeMediaScope)
          if (homeMediaSelections) next.set(taskMediaScope, homeMediaSelections)
          return next
        })
        if (directMedia) {
          const selection: SessionModelSelection = { modelId: initialModel, explicitDirectMedia: true }
          saveSessionModelSelection(id, selection, source)
          setSelectedModel({ source, id, selection, defaultSelection: null })
        } else if (current.homeImageModelChoice === initialModel && submissionReference?.model?.modelKind === 'image') {
          const selection: SessionModelSelection = { modelId: initialModel, explicitImage: true }
          saveSessionModelSelection(id, selection, source)
          setSelectedModel({ source, id, selection, defaultSelection: null })
        }
        if (hasNonResourceContent({ text: draft, mentions }) || draftAttachments(task.attachments, task.sources, mentions).length) {
          pendingStart.current = { source, epoch, id, text: draft, mentions, mediaTurnOverrides, mediaTurnDraft, directMedia }
          setLaunchingDraftTask({ source, epoch, id })
        }
      }
      setPreserveConversationOnSwitch(false)
      updateSessionState(source, (previous) => ({
        ...previous,
        tasks: [task, ...previous.tasks],
        activeTaskId: id,
        ...(fromHome ? { homeDraft: '', homeAttachments: [], homeSources: [], homeSessionId: null, homeAgentId: '', homeMentions: [],
          homeResources: { skills: [], mcpServers: [], knowledgeBases: [], toolkits: [] }, homeMediaTurnDraft: undefined, homeImageModelChoice: undefined, homeDirectMediaChoice: undefined } : {})
      }))
      onTaskCreatedRef.current?.(id)
      return id
    },
    [source, epoch, selectedView, settings.lastModelId, settings.videoDelegates, settings.audioTtsDelegates, settings.audioMusicDelegates, canonicalModelId, updateMediaSelections, setLaunchingDraftTask]
  )

  const moveTaskWorkspace = useCallback(async (id: string, root: string | null): Promise<void> => {
    if (!isEngineReady() || epoch !== getEngineSource() || source !== getEngineStorageKey()) throw new Error('引擎连接已变化，请重新拖放会话。')
    if (workspaceSelectionRef.current?.epoch === epoch || workspaceRebindRef.current?.epoch === epoch) throw new Error('正在切换工作区，请稍后重试。')
    if (root !== null && !validSessionWorkspacePath(root)) throw new Error('请输入有效的绝对目录路径。')
    const task = getSessionState(source).tasks.find(item => item.id === id)
    if (!task || task.archived) throw new Error('此会话当前不可切换工作区，请刷新后重试。')
    if (root === null) {
      if (!task.workspacePath) return
    } else if (task.workspacePath && normalizeProjectPath(task.workspacePath) === normalizeProjectPath(root)) {
      return
    }
    if (task.attachments.some(file => file.material !== undefined))
      throw new Error('草稿包含当前项目的素材，请先移除后再切换工作区。')
    if (deletingTaskKeysRef.current.has(`${source}\0${id}`) || forkingRef.current || messageActionRef.current?.taskId === id) throw new Error('会话正在处理，请稍后切换工作区。')
    if (activeId === id) {
      if (!restored || !isHistoryReady(id) || hasSessionWork(id) || restartPending || pending.length || uploadCountRef.current || hasPendingUpload(id) || stoppingTaskIdsRef.current.has(id))
        throw new Error('请等待当前会话的执行、审批、上传或历史处理完成后再切换工作区。')
      if (workspaceSendRef.current.has(JSON.stringify([source, epoch, id])) || pendingStart.current?.source === source && pendingStart.current.id === id)
        throw new Error('消息正在准备发送，请完成后再切换工作区。')
    }
    if (['running', 'waiting'].includes(task.status) || task.activity && ['running', 'waiting'].includes(task.activity.status))
      throw new Error('会话正在运行或等待审批，完成后才能切换工作区。')
    const revision = (taskRevisionsRef.current.get(id) ?? 0) + 1
    taskRevisionsRef.current.set(id, revision)
    const operation = { source, epoch, id, revision, ...workspaceTransition() }
    if (activeId === id) workspaceSelectionRevision.current++
    workspaceRebindRef.current = operation
    try {
      await assertSessionNextTurnQueueIdle(id, epoch)
      if (activeId === id) {
        const snapshot = await requestOrThrow<ChatRecoverySnapshot>({ method: 'GET', path: '/chat/snapshot', query: { sessionId: id } })
        if (epoch !== getEngineSource() || workspaceRebindRef.current !== operation) throw new Error('会话或引擎连接已变化，请重新切换工作区。')
        const recovered = restoreChatSnapshot(snapshot)
        const activeRun = [...(snapshot.runs ?? []), ...(snapshot.run ? [snapshot.run] : [])].find(run => ['running', 'waiting'].includes(run.status))
        if (activeRun || recovered.messages.some(message => message.interactions?.some(interaction => interaction.status === 'pending')))
          throw new Error('会话仍有执行或待审批操作，完成后才能切换工作区。')
      }
      if (root !== null && !isRemoteEngine()) {
        await allowRoot(root)
        if (!(await stat(root)).isDirectory) throw new Error('工作区必须是可访问的目录。')
      }
      if (workspaceRebindRef.current !== operation) throw new Error('工作区切换已变化，请重新操作。')
      const binding = root === null
        ? await unbindSessionWorkspace(id, { verifyReceipt: true })
        : await bindSessionWorkspace(id, root, { verifyReceipt: true, rebind: true })
      if (workspaceRebindRef.current !== operation || epoch !== getEngineSource() || source !== getEngineStorageKey()) throw new Error('会话或引擎连接已变化，请重新核对工作区。')
      if (isRemoteEngine() && !binding.epoch) throw new Error('引擎未提供工作区绑定版本，请升级引擎后重试。')
      invalidateSessionFileTarget(id)
      sessionViewCache.invalidate(epoch, source, id)
      const nextWorkspacePath = root === null ? null : binding.root
      const mediaTurnDraft = mediaDraftForWorkspace(id, task.workspacePath, nextWorkspacePath)
      updateSessionState(source, previous => ({ ...previous, tasks: previous.tasks.map(item => item.id === id && item.workspacePath === task.workspacePath
        ? { ...item, workspacePath: nextWorkspacePath, mediaTurnDraft } : item) }))
      if (nextWorkspacePath) rememberSessionWorkspace(source, nextWorkspacePath)
      setError(null)
      if (getSessionState(source).activeTaskId === id) {
        await resumeStream(id, { force: true })
        triggerForceHistory()
      }
    } finally {
      if (workspaceRebindRef.current === operation) workspaceRebindRef.current = null
      operation.finish()
    }
  }, [activeId, epoch, hasSessionWork, isHistoryReady, mediaDraftForWorkspace, pending.length, restartPending, restored, resumeStream, source, triggerForceHistory])

  const createWorkspaceTask = useCallback(async (path: string, isCurrentView: () => boolean): Promise<string | undefined> => {
    const assertCurrent = (): void => {
      if (!isEngineReady() || epoch !== getEngineSource() || source !== getEngineStorageKey() ||
        !isCurrentView() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId)
        throw new Error('当前会话或引擎连接已变化，请重新选择工作区。')
      if (workspaceSelectionRef.current?.epoch === epoch) throw new Error('正在切换工作区，请稍后重试。')
      if (uploadCountRef.current) throw new Error('附件仍在上传，请完成后再新建任务。')
    }
    assertCurrent()
    if (!validSessionWorkspacePath(path)) throw new Error('请输入有效的绝对目录路径。')
    const id = 'work-' + crypto.randomUUID()
    const remote = isRemoteEngine()
    if (!remote) {
      await allowRoot(path)
      assertCurrent()
      if (!(await stat(path)).isDirectory) throw new Error('工作区必须是可访问的目录。')
      assertCurrent()
    }
    const binding = await bindSessionWorkspace(id, path, { verifyReceipt: true })
    assertCurrent()
    if (remote && !binding.epoch) throw new Error('远端引擎未提供工作区绑定版本，请升级远端引擎后重试。')
    setError(null)
    const created = await createTask(undefined, [], binding.root, id)
    if (created && epoch === getEngineSource() && source === getEngineStorageKey()) rememberSessionWorkspace(source, binding.root)
    return created
  }, [activeId, createTask, epoch, selectedView, source])

  const createProjectTask = useCallback(async (path: string, isCurrentView: () => boolean): Promise<string | undefined> => {
    if (epoch !== getEngineSource() || source !== getEngineStorageKey() || !isCurrentView())
      throw new Error('工作区连接已变化，请重新打开项目菜单。')
    const key = normalizeProjectPath(path)
    const preferences = readProjectPreferences(sessionStorageKey(PROJECT_PREFERENCES_KEY, source))
    if (preferences.archivedPaths.includes(key)) throw new Error('请先恢复项目再新建会话。')
    const registered = preferences.registeredPaths.find(root => normalizeProjectPath(root) === key)
    if (registered) return createWorkspaceTask(registered, isCurrentView)
    const project = path && getSessionState(source).tasks.find(task => !task.archived && task.workspacePath &&
      normalizeProjectPath(task.workspacePath) === key)
    if (!project || !project.workspacePath)
      throw new Error('此项目已不在当前列表中，请重新选择项目。')
    setError(null)
    // An explicit project starts a fresh unsent draft. Reusing or temporarily
    // rewriting Home would consume its session, attachments, or unsent text.
    return createTask(undefined, [], project.workspacePath)
  }, [createTask, createWorkspaceTask, epoch, source])

  const forkSessionFromReply = useCallback(
    async (taskId: string, anchor: ConversationForkAnchor): Promise<string> => {
      if (!engineReady) throw new Error('引擎尚未就绪，请稍后再试')
      if (epoch !== getEngineSource() || source !== getEngineStorageKey())
        throw new Error('工作区连接已变化，请重试')
      if (forkingRef.current) throw new Error('正在创建分支会话，请稍候')
      flushSessionDrafts(source)
      const sourceTask = getSessionState(source).tasks.find(item => item.id === taskId)
      if (!sourceTask) throw new Error('原会话不存在')
      if (!anchor.anchorMessageId && !anchor.anchorTurnId && !anchor.anchorRunId)
        throw new Error('当前回复缺少可分支的会话标识')

      forkingRef.current = true
      setForking(true)
      const targetSessionId = 'work-' + crypto.randomUUID()
      const requestKey = crypto.randomUUID()
      try {
        const forked = await requestOrThrow<ConversationForkResponse>({
          method: 'POST',
          path: '/conversation/fork',
          body: {
            sourceSessionId: taskId,
            targetSessionId,
            sourceTitle: sourceTask.title,
            ...(anchor.anchorMessageId ? { anchorMessageId: anchor.anchorMessageId } : {}),
            ...(anchor.anchorTurnId ? { anchorTurnId: anchor.anchorTurnId } : {}),
            ...(anchor.anchorRunId ? { anchorRunId: anchor.anchorRunId } : {}),
            includeMetadata: {
              workspace: true,
              toolkits: true,
              securityMode: true,
              memorySettings: true
            },
            requestKey
          }
        })
        assertEngineSource(epoch)
        if (source !== getEngineStorageKey()) throw new Error('工作区连接已变化，请重试')
        const latestSource = getSessionState(source).tasks.find(item => item.id === taskId) ?? sourceTask
        const newTask = buildForkedSessionTask(latestSource, forked, Date.now())
        try {
          const inheritedModel = loadSessionModelSelection(taskId, source)
          if (inheritedModel) saveSessionModelSelection(newTask.id, { modelId: inheritedModel.modelId }, source)
          const inheritedKnowledge = loadKnowledgeBinding(taskId, source)
          if (inheritedKnowledge.length) saveKnowledgeBinding(newTask.id, inheritedKnowledge, source)
          patchSessionMeta(newTask.id, {
            name: newTask.title,
            ...(newTask.workspacePath ? { workspacePath: newTask.workspacePath } : {})
          })
          if (newTask.workspacePath) rememberSessionWorkspace(source, newTask.workspacePath)
        } catch {
          /* Local UI preferences are advisory; the engine fork already succeeded. */
        }
        setError(null)
        setPreserveConversationOnSwitch(true)
        updateSessionState(
          source,
          previous => ({
            ...previous,
            tasks: [newTask, ...previous.tasks.filter(item => item.id !== newTask.id)],
            activeTaskId: newTask.id
          }),
          { trackCompletion: false }
        )
        setHistoryAttempt(attempt => attempt + 1)
        return newTask.id
      } finally {
        forkingRef.current = false
        setForking(false)
      }
    },
    [engineReady, epoch, source]
  )

  const selectTask = useCallback(
    (id: string): void => {
      flushSessionDrafts(source)
      const currentState = getSessionState(source)
      const nextTask = currentState.tasks.find((task) => task.id === id)
      if (!nextTask) return
      const alreadyActive = currentState.activeTaskId === id
      setPreserveConversationOnSwitch(!alreadyActive)
      // Warm a previously visited session before publishing the sidebar
      // selection. hydrateCachedView is synchronous, so cached conversations
      // can swap in the same React batch instead of rendering an empty frame
      // between the old and the new session.
      if (!alreadyActive && engineReady) {
        hydrateCachedView(id, {
          activity: nextTask.activity,
          status: nextTask.status,
          archived: nextTask.archived
        })
      }
      setError(null)
      updateSessionState(source, previous => {
        const task = previous.tasks.find(item => item.id === id)
        return { ...previous, activeTaskId: id,
          ...(!alreadyActive && task?.completionUnread ? {
            tasks: previous.tasks.map(item => item.id === id ? { ...item, completionUnread: undefined, manualUnread: undefined } : item)
          } : {}) }
      })
      if (alreadyActive && (!isHistoryReady(id) || Boolean(chat.historyError))) {
        triggerForceHistory()
      }
      setDraftFocusRequest(previous => ({ source, taskId: id, token: (previous?.token ?? 0) + 1 }))
    },
    [engineReady, flushSessionDrafts, hydrateCachedView, source, isHistoryReady, chat.historyError, triggerForceHistory]
  )

  useEffect(() => {
    const onSessionImported = (event: Event): void => {
      const detail = (event as CustomEvent<{ sessionId?: string; source?: string }>).detail
      if (!detail?.sessionId || (detail.source !== undefined && detail.source !== source)) return
      if (detail.sessionId === activeId) {
        detachView({ sessionId: detail.sessionId, saveSnapshot: false })
        triggerForceHistory()
      }
    }
    window.addEventListener(SESSION_IMPORTED_EVENT, onSessionImported)
    return () => window.removeEventListener(SESSION_IMPORTED_EVENT, onSessionImported)
  }, [activeId, source, detachView, triggerForceHistory])

  const renameTask = useCallback(
    (id: string, title: string): void => {
      const next = title.trim().replace(/\s+/g, ' ').slice(0, 80)
      if (!next) throw new Error('任务名称不能为空')
      if (!getSessionState(source).tasks.some((task) => task.id === id)) return
      updateTask(id, { title: next, autoTitle: 'settled', updatedAt: Date.now() })
    },
    [source, updateTask]
  )

  const setTaskPinned = useCallback((id: string, pinned: boolean): void => {
    updateTask(id, { pinned: pinned || undefined })
  }, [updateTask])

  const setTaskUnread = useCallback((id: string, unread: boolean): void => {
    setSessionTaskUnread(source, id, unread)
  }, [source])

  const setTaskLabelColor = useCallback((id: string, color: SessionTaskLabelColor | undefined): void => {
    if (color !== undefined && !SESSION_TASK_LABEL_COLORS.includes(color)) return
    updateTask(id, { labelColor: color })
  }, [updateTask])

  const archiveTask = useCallback(
    (id: string, archived = true): void => {
      const task = getSessionState(source).tasks.find((item) => item.id === id)
      if (!task) return
      const previousPinned = task.pinned
      const previousUpdatedAt = task.updatedAt
      sessionViewCache.setArchived(epoch, source, id, archived)
      updateSessionState(source, (previous) => ({
        ...previous,
        tasks: previous.tasks.map((item) =>
          item.id === id
            ? {
                ...item,
                archived,
                archivedAt: archived ? Date.now() : undefined,
                pinned: previousPinned,
                updatedAt: previousUpdatedAt
              }
            : item
        )
      }))
      if (archived) {
        toast.info(`已归档「${task.title}」`, {
          durationMs: 6000,
          action: {
            label: '撤销',
            onClick: () => {
              sessionViewCache.setArchived(epoch, source, id, false)
              updateSessionState(source, (previous) => ({
                ...previous,
                tasks: previous.tasks.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        archived: false,
                        archivedAt: undefined,
                        pinned: previousPinned,
                        updatedAt: previousUpdatedAt
                      }
                    : item
                )
              }))
            }
          }
        })
      }
    },
    [epoch, source]
  )

  const deleteTask = useCallback((id: string): Promise<void> => {
    const key = `${source}\0${id}`
    const existing = taskDeletionsRef.current.get(key)
    if (existing) return existing
    const operation = (async (): Promise<void> => {
      const task = getSessionState(source).tasks.find(item => item.id === id)
      if (!task) return
      const confirmed = await confirmDialog({ title: '删除任务', danger: true, confirmText: '删除',
        body: `删除「${task.title}」？对话和画布将永久删除，工作区文件会保留。` })
      if (!confirmed) return
      assertEngineSource(epoch)
      const latest = getSessionState(source).tasks.find(item => item.id === id)
      if (!latest) return
      deletingTaskKeysRef.current.add(key)
      setDeletingTaskKeys(new Set(deletingTaskKeysRef.current))
      invalidateStatusProbe(id)
      flushSessionDrafts(source)
      if (pendingStart.current?.source === source && pendingStart.current.id === id) pendingStart.current = null
      clearLaunchingDraft(id)
      const unstartedDraft = latest.status === 'draft' && !latest.activity && !latest.agentLocked &&
        !submitted.current.has(id) && !(chat.sessionModel?.sessionId === id && chat.messages.length > 0)
      const result = await request({ method: 'DELETE', path: `/sessions/${encodeURIComponent(id)}`,
        query: { keepWorkspace: 'true' }, expectedEngine: getExpectedEngine(), toolProfile: 'general' })
      // Older engines may report a missing session for a never-sent local draft.
      // Only that explicit absence is equivalent to success; transport failures retain it.
      if (!result.ok && !(unstartedDraft && (result.code === 404 || result.code === 40400))) {
        throw new Error(result.message || '删除任务失败，请重试')
      }
      const wasActive = getSessionState(source).activeTaskId === id
      sessionViewCache.forget(epoch, source, id)
      if (wasActive && epoch === getEngineSource() && source === getEngineStorageKey()) {
        detachView({ sessionId: id, saveSnapshot: false })
      }
      removeSessionTask(source, id)
      const deletedScope = nextStepScopeKey(source, id, epoch)
      observedRunningRecommendationsRef.current.delete(deletedScope)
      cancelBackgroundRecommendationTimer(deletedScope)
      backgroundRecommendationStateRef.current.delete(deletedScope)
      deleteNextStepRecommendations(deletedScope)
      try { forgetCanvasBoard(localStorage, source, id, window.aether.canvasBoard) } catch { /* task deletion is authoritative; storage may be unavailable */ }
      forgetSessionTaskPreferences(id, source)
      if (submitted.current.get(id)?.source === source) submitted.current.delete(id)
      recoveredSources.current.delete(`${source}\0${epoch}\0${id}`)
      setLoaded(previous => previous?.source === source && previous.id === id ? null : previous)
      setSelectedModel(previous => previous?.source === source && previous.id === id ? null : previous)
      setNextModel(previous => previous?.source === source && previous.taskId === id ? null : previous)
      updateMediaSelections(previous => {
        const prefix = JSON.stringify([epoch, source, `task:${id}`]).slice(0, -1) + ','
        let changed = false
        const next = new Map<string, ComposerMediaSelections>()
        for (const [entryKey, value] of previous.entries()) {
          if (entryKey.startsWith(prefix)) changed = true
          else next.set(entryKey, value)
        }
        return changed ? next : previous
      })
      if (epoch === getEngineSource() && source === getEngineStorageKey()) {
        invalidateHistoryRuntimeCache(id)
        forgetCommandSession(id)
        forgetConversationViewCache(id)
        forgetSubagentPanelMemory(id)
        invalidateSessionFileTarget(id)
        removeSessionMeta(id)
        removePendingSession(id)
        if (wasActive) setError(null)
      }
    })().finally(() => {
      taskDeletionsRef.current.delete(key)
      deletingTaskKeysRef.current.delete(key)
      setDeletingTaskKeys(new Set(deletingTaskKeysRef.current))
      if (epoch === getEngineSource()) invalidateStatusProbe(id)
    })
    taskDeletionsRef.current.set(key, operation)
    return operation
  }, [source, epoch, chat.sessionModel, chat.messages, detachView])

  const continueTask = useCallback(
    (id: string): void => {
      invalidateStatusProbe(id)
      flushSessionDrafts(source)
      const currentState = getSessionState(source)
      const task = currentState.tasks.find((item) => item.id === id)
      if (!task) return
      const alreadyActive = currentState.activeTaskId === id
      setPreserveConversationOnSwitch(!alreadyActive)
      sessionViewCache.setArchived(epoch, source, id, false)
      updateSessionState(source, (previous) => ({
        ...previous,
        activeTaskId: id,
        tasks: previous.tasks.map((item) =>
          item.id === id
            ? {
                ...item,
                archived: false,
                archivedAt: undefined,
                status: ['done', 'error', 'stopped', 'interrupted'].includes(item.status) ? 'draft' : item.status,
                ...(item.status === 'running' || item.status === 'waiting' ? {} : { runStartedAt: undefined }),
                updatedAt: Date.now()
              }
            : item
        )
      }))
      setError(null)
      if (alreadyActive && (!isHistoryReady(id) || Boolean(chat.historyError))) {
        triggerForceHistory()
      }
    },
    [epoch, source, isHistoryReady, chat.historyError, triggerForceHistory]
  )
  const showHome = useCallback((): void => {
    setPreserveConversationOnSwitch(false)
    flushSessionDrafts(source)
    detachView({ sessionId: activeId ?? undefined, saveSnapshot: true })
    setError(null)
    updateSessionState(source, (previous) => {
      const currentTask = previous.activeTaskId
        ? previous.tasks.find((item) => item.id === previous.activeTaskId)
        : undefined
      return {
        ...previous,
        activeTaskId: null,
        // Inherit the active session's agent when starting a new task from a conversation.
        ...(currentTask ? { homeAgentId: currentTask.agentId ?? '' } : {})
      }
    })
  }, [activeId, detachView, source])
  const preparePluginTask = useCallback((): void => {
    assertEngineSource(epoch)
    detachView({ sessionId: activeId ?? undefined, saveSnapshot: true })
    const draft = appendSessionMentions(getSessionDraft(source, null), [{ source: 'toolkit', path: 'plugin-management', displayText: '插件管理' }])
    updateSessionDraft(source, null, `${draft.text}\n请帮我创建一个自定义插件：\n`, draft.mentions)
    updateSessionState(source, previous => ({ ...previous, activeTaskId: null, homeResources: {
      ...previous.homeResources, toolkits: [...new Set([...(previous.homeResources.toolkits ?? []), 'plugin-management'])]
    } }))
    setDraftFocusRequest(previous => ({ source, taskId: null, token: (previous?.token ?? 0) + 1 }))
  }, [activeId, detachView, source, epoch])
  const setDraft = useCallback(
    (draft: string, mentions: Mention[] = []): void => {
      updateSessionDraft(source, activeId, draft, mentions)
    },
    [activeId, source]
  )
  const updateDraftResources = useCallback((draft: ResourceDraft, restore = false, sentSelection?: Partial<ResourceBindings>): void => {
    if (epoch !== getEngineSource()) return
    updateSessionState(source, previous => {
      const task = activeId ? previous.tasks.find(item => item.id === activeId) : undefined
      if (activeId && !task) return previous
      const current = task ? task.resources : previous.homeResources
      const patch = restore ? restoredResourcePatch(current ?? {}, draft) : consumedSessionResourcePatch(current, draft, sentSelection)
      const resources = withDraftResourcePatch(current, patch)
      if (resources === current) return previous
      return task ? { ...previous, tasks: previous.tasks.map(item => item.id === task.id ? { ...item, resources } : item) }
        : { ...previous, homeResources: resources ?? previous.homeResources }
    })
  }, [activeId, source, epoch])
  const editDraft = useCallback((text: string, mentions: Mention[]): boolean => {
    if (epoch !== getEngineSource()) return false
    const wasLaunchingDraft = Boolean(
      activeId && launchingDraftRef.current?.source === source && launchingDraftRef.current.epoch === epoch && launchingDraftRef.current.id === activeId
    )
    const before = wasLaunchingDraft ? { text: '', mentions: [] } : getSessionDraft(source, activeId)
    const current = getSessionState(source)
    const currentResources = activeId ? current.tasks.find(item => item.id === activeId)?.resources : current.homeResources
    let selection: string[] | undefined
    try { selection = editDraftToolkits(currentResources?.toolkits, before, { text, mentions }) }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); retryToolkitSelection(); return false }
    const bindingSelection = editResourceBindings(currentResources, before, { text, mentions })
    const bindingEdits = resourceBindingEdits(before, { text, mentions })
    if (wasLaunchingDraft && activeId) clearLaunchingDraft(activeId)
    updateSessionDraft(source, activeId, text, mentions)
    // Ordinary typing keeps the existing debounced draft persistence.
    if ((selection === undefined) === (currentResources?.toolkits === undefined) && sameToolkits(selection, currentResources?.toolkits) && sameResourceBindings(currentResources, bindingSelection) &&
      bindingEdits.every(key => currentResources?.resourceOverrides?.includes(key))) return true
    updateSessionState(source, previous => {
      const task = activeId ? previous.tasks.find(item => item.id === activeId) : undefined
      if (activeId && !task) return previous
      const resources = task ? task.resources : previous.homeResources
      const toolkits = editDraftToolkits(resources?.toolkits, before, { text, mentions })
      const bindings = editResourceBindings(resources, before, { text, mentions })
      if ((toolkits === undefined) === (resources?.toolkits === undefined) && sameToolkits(toolkits, resources?.toolkits) && sameResourceBindings(resources, bindings) &&
        bindingEdits.every(key => resources?.resourceOverrides?.includes(key))) return previous
      const next = { ...resources, ...bindings, toolkits,
        ...(resources?.knowledgeBaseMentionsConsumed ? { knowledgeBaseMentionsConsumed: resources.knowledgeBaseMentionsConsumed.filter(id => bindings.knowledgeBases.includes(id)) } : {}),
        ...(bindingEdits.length ? { resourceOverrides: [...new Set([...(resources?.resourceOverrides ?? []), ...bindingEdits])] } : {}) }
      return task ? { ...previous, tasks: previous.tasks.map(item => item.id === task.id ? { ...item, resources: next } : item) }
        : { ...previous, homeResources: next }
    })
    return true
  }, [activeId, source, epoch, retryToolkitSelection, clearLaunchingDraft])
  const addMentions = useCallback((mentions: readonly Mention[]): boolean => {
    if (workspaceSelectionRef.current?.epoch === epoch) return false
    if (epoch !== getEngineSource() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId) return false
    const draft = appendSessionMentions(getSessionDraft(source, activeId), mentions)
    setDraft(draft.text, draft.mentions)
    setDraftFocusRequest(previous => ({ source, taskId: activeId, token: (previous?.token ?? 0) + 1 }))
    return true
  }, [source, activeId, epoch, selectedView, setDraft])
  const addWorkspaceReferences = useCallback((entries: { path: string; kind: 'file' | 'directory' }[]): boolean =>
    addMentions(workspaceReferenceMentions(entries, activeTask ? activeTask.workspacePath : state.homeWorkspacePath)),
  [addMentions, activeTask, state.homeWorkspacePath])
  const addConversationReference = useCallback(async (id: string): Promise<void> => {
    const { mention } = await resolveConversationReference(buildConversationLink({ sessionId: id, mode: 'work', source }))
    if (!addMentions([mention])) throw new Error('当前对话已切换，请在需要引用的对话中重新添加。')
  }, [source, addMentions])
  const setModel = useCallback(
    (next: string, fromPicker = true): void => {
      if (!isCurrentMediaScope()) return
      const currentTask = activeId && getSessionState(source).tasks.find(task => task.id === activeId)
      if (currentTask && (['running', 'waiting'].includes(currentTask.status) || preparing || !sessionModelReady)) return
      const catalog = getModelState()
      const chosen = resolveCatalogModel(catalog, next)
      const canonical = chosen.value || next
      const explicitImage = chosen.model?.modelKind === 'image' && (fromPicker || chosen.model.id === explicitImageModelId) ? chosen.model.id : undefined
      const explicitDirectMedia = fromPicker && chosen.model?.id === canonical && directMediaSlotOf(chosen.model) ? true as const : undefined
      const draft = getSessionDraft(source, activeId).mediaTurnDraft
      rememberDraftMediaDelegates(currentMediaScopeKey, draft)
      const primary = chosen.model ?? (!canonical ? resolveCatalogModel(catalog, defaultModelId).model : undefined)
      const retained = retainMediaTurnPrimary(draft, primary, explicitImage)
      mediaModelRevision.current++
      setNextModel(previous => previous?.source === source && previous.epoch === epoch && previous.taskId === activeId ? null : previous)
      updateSessionMediaTurnDraft(source, activeId, retained)
      if (activeId) {
        const selection: SessionModelSelection | null = canonical ? { modelId: canonical, anchorRunId: chat.sessionModel?.runId,
          ...(explicitImage ? { explicitImage: true } : {}), ...(explicitDirectMedia ? { explicitDirectMedia: true } : {}) } : null
        const defaultSelection = canonical ? null : { anchorRunId: chat.sessionModel?.runId, clientDefault: !followsEngineDefault }
        setSelectedModel({ source, id: activeId, selection, defaultSelection })
        saveSessionModelSelection(activeId, selection, source)
        saveSessionDefaultModelSelection(activeId, defaultSelection, source)
        updateTask(activeId, { modelId: canonical || (followsEngineDefault ? '' : canonicalModelId(settings.lastModelId)) })
      } else updateSessionState(source, previous => ({ ...previous, homeModelId: canonical, homeImageModelChoice: explicitImage, homeDirectMediaChoice: explicitDirectMedia ? canonical : undefined }))
    },
    [activeId, isCurrentMediaScope, source, updateTask, epoch, preparing, sessionModelReady, chat.sessionModel, canonicalModelId,
      settings.lastModelId, followsEngineDefault, defaultModelId, explicitImageModelId, currentMediaScopeKey, rememberDraftMediaDelegates]
  )
  const prepareCanvasImageDraft = useCallback((text: string, modelId: string): void => {
    if (!activeId || epoch !== getEngineSource() || getSessionState(source).activeTaskId !== activeId) throw new Error('会话已切换，请回到原画布重试。')
    assertTaskNotArchived(source, activeId)
    if (!sessionModelReady || !engineReady || !restored) throw new Error('会话尚未就绪，便签已保留。')
    if (hasSessionWork(activeId) || streaming || pending.length || restartPending || nextTurnQueue.pendingCount || ['running', 'waiting'].includes(activeTask?.status ?? ''))
      throw new Error('请等当前任务完成后再准备出图，便签已保留。')
    const choice = getModelState().models.find(m => m.id === modelId && m.modelKind === 'image' && m.isEnabled !== false && m.credentialStatus !== 'unavailable')
    if (!choice) throw new Error('该图像模型已不可用，请到模型设置中确认。')
    // Keep any unsent instructions and mention tokens. Preparing a note must never submit a turn.
    const draft = restoreMessageDraft(getSessionDraft(source, activeId), { text, mentions: [] })
    setModel(choice.id, false)
    updateSessionDraft(source, activeId, draft.text, draft.mentions)
    setDraftFocusRequest(previous => ({ source, taskId: activeId, token: (previous?.token ?? 0) + 1 }))
  }, [activeId, epoch, source, sessionModelReady, engineReady, restored, hasSessionWork, streaming, pending.length, restartPending, nextTurnQueue.pendingCount, activeTask?.status, setModel])
  const setAgent = useCallback(
    (agentId: string): boolean => {
      if (agentLocked || (activeId && pendingStart.current?.source === source && pendingStart.current.id === activeId)) return false
      if (activeId) updateTask(activeId, { agentId: agentId || '' })
      else updateSessionState(source, (previous) => ({ ...previous, homeAgentId: agentId }))
      return true
    },
    [activeId, agentLocked, source, updateTask]
  )
  const resources = activeTask ? activeTask.resources ?? { skills: [], mcpServers: [], knowledgeBases: [] } : state.homeResources
  const setResource = useCallback((kind: 'skill' | 'mcp' | 'kb' | 'toolkit', id: string): boolean => {
    if (epoch !== getEngineSource()) return false
    const key = kind === 'skill' ? 'skills' : kind === 'mcp' ? 'mcpServers' : kind === 'toolkit' ? 'toolkits' : 'knowledgeBases'
    let changed = false
    updateSessionState(source, previous => {
      const task = activeId ? previous.tasks.find(item => item.id === activeId) : undefined
      if (activeId && !task) return previous
      const current = task ? task.resources ?? { skills: [], mcpServers: [], knowledgeBases: [] } : previous.homeResources
      if (kind === 'toolkit' && current.toolkits === undefined) return previous
      changed = true
      const next = { ...current, [key]: kind === 'toolkit' ? withToolkitSelection(current.toolkits ?? [], id) : current[key]?.includes(id) ? current[key] : [...(current[key] ?? []), id] }
      return task ? { ...previous, tasks: previous.tasks.map(item => item.id === task.id ? { ...item, resources: next } : item) }
        : { ...previous, homeResources: next }
    })
    if (!changed && kind === 'toolkit') setError('正在读取会话工具包选择，请稍后再修改工具包。')
    return changed
  }, [activeId, source, epoch])
  const removeResource = useCallback((kind: 'skill' | 'mcp' | 'kb' | 'toolkit', id: string): void => {
    if (epoch !== getEngineSource()) return
    const key = kind === 'skill' ? 'skills' : kind === 'mcp' ? 'mcpServers' : kind === 'toolkit' ? 'toolkits' : 'knowledgeBases'
    const update = (current: SessionResources) => {
      if (kind === 'toolkit' && current.toolkits === undefined) { setError('正在读取会话工具包选择，请稍后再修改工具包。'); return current }
      return { ...current, [key]: (current[key] ?? []).filter(item => item !== id),
        ...(kind === 'kb' ? { knowledgeBaseMentionsConsumed: current.knowledgeBaseMentionsConsumed?.filter(item => item !== id),
          resourceOverrides: [...new Set([...(current.resourceOverrides ?? []), 'knowledgeBases' as const])] } : {}) }
    }
    updateSessionState(source, previous => activeId ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId
      ? { ...task, resources: update(task.resources ?? { skills: [], mcpServers: [], knowledgeBases: [] }) } : task) }
      : { ...previous, homeResources: update(previous.homeResources) })
  }, [activeId, source, epoch])
  const send = useCallback(
    async (text?: string, mentions: Mention[] = []): Promise<void> => {
      flushSessionDrafts(source)
      if (hasPendingUpload(activeId)) { setError('请先完成上传或移除未就绪的附件。'); return }
      if (workspaceSelectionRef.current?.epoch === epoch) { setError('正在切换工作区，请稍后发送。'); return }
      const currentTaskSending = activeTask ? hasSessionWork(activeTask.id) : false
      if (!engineReady || streaming || restartPending || currentTaskSending || pending.length || uploadCountRef.current || messageActionRef.current?.taskId === activeId) return
      if (!activeTask) {
        const home = getSessionDraft(source, null)
        await createTask(text ?? home.text, mentions.length ? mentions : home.mentions)
        return
      }
      if (!restored || !isHistoryReady(activeTask.id)) return
      const currentTask = getSessionState(source).tasks.find(task => task.id === activeTask.id)
      if (!currentTask) return
      const draft = text ?? currentTask.draft, currentMentions = mentions.length ? mentions : currentTask.mentions ?? []
      if (!hasNonResourceContent({ text: draft, mentions: currentMentions }) &&
        !draftAttachments(currentTask.attachments, currentTask.sources, currentMentions, currentTask.imageEditBase).length) return
      await sendTask(currentTask, draft, currentMentions)
    },
    [
      engineReady,
      streaming,
      restartPending,
      hasSessionWork,
      pending.length,
      uploadCount,
      activeTask,
      createTask,
      state.homeDraft,
      state.homeMentions,
      restored,
      sendTask,
      isHistoryReady,
      source,
      epoch
    ]
  )

  const sendFollowUpRecommendation = useCallback(
    async (text: string): Promise<void> => {
      const trimmed = text.trim()
      if (!trimmed || !activeTask || activeTask.archived) return
      flushSessionDrafts(source)
      if (workspaceSelectionRef.current?.epoch === epoch) { setError('正在切换工作区，请稍后发送。'); return }
      const currentTaskSending = hasSessionWork(activeTask.id)
      if (!engineReady || streaming || restartPending || currentTaskSending || pending.length || uploadCountRef.current || messageActionRef.current?.taskId === activeId) return
      if (!restored || !isHistoryReady(activeTask.id)) return
      const currentTask = getSessionState(source).tasks.find(task => task.id === activeTask.id)
      if (!currentTask || currentTask.archived) return
      invalidateNextStepRecommendations(nextStepScopeKey(source, currentTask.id, epoch))
      try {
        await sendTask(currentTask, trimmed, [], 'follow-up')
      } catch {
        /* sendTask already surfaces the error on the task banner */
      }
    },
    [
      activeTask,
      activeId,
      engineReady,
      streaming,
      restartPending,
      hasSessionWork,
      pending.length,
      restored,
      isHistoryReady,
      sendTask,
      source,
      epoch
    ]
  )

  const fillRecommendationDraft = useCallback(
    (text: string): void => {
      const trimmed = text.trim()
      if (!trimmed || !activeTask || activeTask.archived) return
      if (epoch !== getEngineSource()) return
      const current = getSessionDraft(source, activeTask.id)
      const nextText = current.text.trim() ? `${current.text.replace(/\s+$/, '')}\n\n${trimmed}` : trimmed
      updateSessionDraft(source, activeTask.id, nextText, current.mentions)
      flushSessionDrafts(source)
      setDraftFocusRequest(previous => ({ source, taskId: activeTask.id, token: (previous?.token ?? 0) + 1, collapseToEnd: true }))
    },
    [activeTask, source, epoch]
  )

  /** Admission is owned durably by main, so a lost response cannot replay a task. */
  const restartFailedTask = useCallback(async (taskId: string, assistantId: string): Promise<void> => {
    assertEngineSource(epoch)
    assertTaskNotArchived(source, taskId)
    if (activeId !== taskId || getSessionState(source).activeTaskId !== taskId) throw new Error('任务已切换，请在原任务中重试')
    if (!activeTask || !engineReady) throw new Error('引擎尚未就绪，请稍后重试')
    if (messageActionRef.current) throw new Error('正在处理历史消息，请稍后重启')
    if (streaming || pending.length || uploadCount > 0 || hasSessionWork(activeTask.id))
      throw new Error('当前任务仍在执行，请等待本轮结束后重试')
    if (!restored || !isHistoryReady(activeTask.id)) {
      triggerForceHistory()
      throw new Error('任务历史尚未就绪，正在重新读取后再试')
    }
    const failed = messages.find(message => message.id === assistantId && message.role === 'assistant')
    const run = failed?.run
    // A logical turn contains several assistant segments. The card may retain
    // an earlier segment object after a refresh; use the latest durable root
    // snapshot for the continuation predecessor, while preserving that card's
    // error presentation.
    const latestRun = run && messages.findLast(message => message.run?.runId === run.runId)?.run
    const target = latestRun && continuationTarget(latestRun)
    if (!run || run.sessionId !== taskId || !target)
      throw new Error('未取得可继续的执行身份，请同步会话并确认引擎已更新')
    const previousRecovery = nextTurnQueue.state?.entries.find(entry => entry.envelope.recovery?.runId === run.runId && entry.envelope.recovery.attemptId === run.attemptId)
    if (!previousRecovery && messages.findLast(message => message.role === 'assistant')?.id !== assistantId)
      throw new Error('任务已有新的轮次，请在最新错误处重启')
    // Only a picker choice anchored to this run can override its saved model. Receipt retries keep their frozen route.
    if (previousRecovery) {
      const frozenModel = previousRecovery.envelope.recovery?.model
      if (frozenModel) target.model = frozenModel
    } else {
      const selected = modelSelection?.anchorRunId === target.runId ? modelSelection.modelId
        : defaultModelSelection?.anchorRunId === target.runId && defaultModelSelection.clientDefault ? settings.lastModelId : ''
      if (selected && selected !== latestRun?.modelId) {
        const reference = resolveSubmissionModel(getModelState(), selected)
        const route = requestModelFields(reference)
        if (!reference.model || reference.model.isEnabled === false) throw new Error('所选模型不可用，请重新选择模型后继续。')
        if (reference.model.modelKind === 'image' || (reference.model.resolvedCapabilities?.toolCalling ?? reference.model.capabilities?.toolCalling) === false)
          throw new Error('所选模型不支持当前任务，请选择支持工具调用的对话模型后继续。')
        target.model = route.modelRef ?? route.model
      }
    }
    const result = await nextTurnQueue.restart(target)
    if (result.dispatchError && !result.state.entries.some(entry => entry.envelope.recovery?.attemptId === target.attemptId))
      throw new Error(result.dispatchError)
    const restartScope = nextStepScopeKey(source, taskId, epoch)
    invalidateNextStepRecommendations(restartScope)
    observedRunningRecommendationsRef.current.add(restartScope)
    assertEngineSource(epoch)
    sessionViewCache.invalidate(epoch, source, taskId)
    if (getSessionState(source).activeTaskId === taskId) await resumeStream(taskId, { force: true })
  }, [activeTask, activeId, epoch, engineReady, streaming, pending.length, uploadCount, hasSessionWork, restored, isHistoryReady, source, messages, nextTurnQueue.state, nextTurnQueue.restart, resumeStream, triggerForceHistory, modelSelection, defaultModelSelection, settings.lastModelId])

  const restoredTurnPatch = useCallback((task: SessionTask, incoming: Parameters<typeof restoreMessageDraft>[1],
    files: readonly ChatAttachment[], base?: ImageEditBase | null, originalDirect?: DirectMediaRequest | null, originalOverrides?: MediaTurnOverrides | null) => {
    const merged = restoreMessageDraft(getSessionDraft(source, task.id), incoming)
    const imageEditBase = restoreImageEditBase(task.imageEditBase, base)
    const restored = restoreSessionAttachments(task.attachments, task.sources, files, incoming.mentions, base)
    if (imageEditBase) freezeDraftAttachmentReferences(restored.attachments, restored.sources, merged.mentions, imageEditBase)
    return { ...restored, imageEditBase, draft: merged.text, mentions: merged.mentions,
      mediaTurnDraft: originalDirect === undefined && originalOverrides === undefined
        ? task.mediaTurnDraft : mediaTurnDraftForHistory(originalDirect, originalOverrides),
      resources: withDraftResourcePatch(task.resources, restoredResourcePatch(task.resources ?? {}, merged)) }
  }, [source])

  const refillTurnDraft = useCallback((taskId: string, incoming: Parameters<typeof restoreMessageDraft>[1],
    files: readonly ChatAttachment[], base?: ImageEditBase | null, originalDirect?: DirectMediaRequest | null, originalOverrides?: MediaTurnOverrides | null): void => {
    updateSessionState(source, previous => ({ ...previous, tasks: previous.tasks.map(task => task.id === taskId
      ? { ...task, ...restoredTurnPatch(task, incoming, files, base, originalDirect, originalOverrides) } : task) }))
    if (base !== undefined) invalidateImageBaseSelection()
    setDraftFocusRequest(previous => ({ source, taskId, token: (previous?.token ?? 0) + 1 }))
  }, [source, restoredTurnPatch, invalidateImageBaseSelection])

  const editSettledTurn = useCallback((taskId: string, assistantId: string): void => {
    if (epoch !== getEngineSource() || activeId !== taskId || getSessionState(source).activeTaskId !== taskId || restartPending || hasSessionWork(taskId) || messageActionRef.current) return
    const task = getSessionState(source).tasks.find(item => item.id === taskId)
    if (!task || task.archived) return
    const original = recoverSessionTurn(messages, assistantId)
    if (!original) { setError('原始指令不可用，请回到最新消息后编辑'); return }
    const expectedKey = expectedMaterialScopeKey(source, task.workspacePath)
    const recovered = recoverHistoryMaterialAttachments(
      task,
      original.content,
      attachPublishedSources(original.attachments, publishedAttachmentSources(messages)),
      expectedKey
    )
    if (recovered.problem) { setError(recovered.problem); return }
    try {
      refillTurnDraft(taskId, original, recovered.attachments, original.imageEditBase, original.directMedia ?? null, original.mediaTurnOverrides ?? null)
    } catch (error) { setError(messageOf(error)) }
  }, [activeId, epoch, source, hasSessionWork, messages, restartPending, refillTurnDraft])

  const userMessageAction = useCallback(async (taskId: string, messageId: string, action: SessionUserMessageAction, options?: { onBeforeLocalRemove?: () => Promise<void> }): Promise<boolean> => {
    const current = (): boolean => selectedViewRef.current === selectedView && epoch === getEngineSource() && activeId === taskId && getSessionState(source).activeTaskId === taskId
    if (!current()) return false
    const message = messages.find(item => item.id === messageId && item.role === 'user')
    const task = getSessionState(source).tasks.find(item => item.id === taskId)
    if (!message || !task) throw new Error('这条消息已不可用，请重新加载会话')
    assertTaskNotArchived(source, taskId)
    if (messageActionRef.current || restartPending) throw new Error('正在处理消息，请稍候')
    const draft = editableHistoryDraft(message.content)
    const published = publishedAttachmentSources(messages)
    const expectedKey = expectedMaterialScopeKey(source, task.workspacePath)
    const recovered = recoverHistoryMaterialAttachments(
      task,
      message.content,
      attachPublishedSources(message.attachments ?? [], published),
      expectedKey
    )
    if (action !== 'delete' && recovered.problem) throw new Error(recovered.problem)
    const files = recovered.attachments
    const refill = (): void => refillTurnDraft(taskId, draft, files, message.imageEditBase,
      message.run?.requestConfig?.directMedia ?? null, message.run?.requestConfig?.mediaTurnOverrides ?? null)
    if (action === 'add') { refill(); return true }
    if (!engineReady || !restored || !isHistoryReady(taskId)) throw new Error('会话历史尚未就绪，请稍后重试')
    if (streaming || pending.length || uploadCountRef.current || hasSessionWork(taskId) || pendingStart.current?.id === taskId)
      throw new Error('任务仍在执行，请先停止后再操作历史消息')
    if ((action === 'edit' || action === 'revert') && message.imageEditBase !== undefined)
      restoredTurnPatch(task, draft, files, message.imageEditBase)
    const operation = { source, taskId, action }
    messageActionRef.current = operation
    setMessageAction(operation)
    const resetHistoryStatus = (): void => {
      if (epoch !== getEngineSource()) return
      // Deleting/reverting history can remove the newest root itself. The next
      // snapshot establishes a new baseline; old in-flight probes stay invalid.
      invalidateStatusProbe(taskId)
      const mutationScope = nextStepScopeKey(source, taskId, epoch)
      invalidateNextStepRecommendations(mutationScope)
      if (action === 'retry') observedRunningRecommendationsRef.current.add(mutationScope)
      else observedRunningRecommendationsRef.current.delete(mutationScope)
      submitted.current.delete(taskId)
      updateTask(taskId, { activity: undefined })
    }
    try {
      if (action === 'retry') {
        const prepared = buildSessionAgentMessage(draft.text, draft.mentions)
        const retryTask = { ...task, resources: withDraftResourcePatch(task.resources, restoredResourcePatch(task.resources ?? {}, draft)) }
        const retryDirect = message.run?.requestConfig?.directMedia
        const retryOverrides = message.run?.requestConfig?.mediaTurnOverrides
        const retryOptions = await optionsWithWorkspaceBinding(retryTask, await optionsFor(retryTask,
          { queueModel: retryDirect?.connectionId ?? retryOverrides?.image?.connectionId,
            requiredModelKind: retryOverrides?.image ? 'image' : undefined,
            directMedia: retryDirect, mediaTurnOverrides: retryOverrides }))
        await chat.retryFrom(message, { ...retryOptions, mediaTurnOverrides: retryOverrides, attachments: retryDirect ? [] : files,
          ...(!retryDirect && prepared.collaborators.length ? { collaborators: prepared.collaborators } : {}) }, resetHistoryStatus, async (row: EngineHistoryRow) => {
          const rowContent = extractText(row.content)
          const rowDraft = editableHistoryDraft(rowContent)
          const rowPrepared = buildSessionAgentMessage(rowDraft.text, rowDraft.mentions)
          const latestTask = getSessionState(source).tasks.find(item => item.id === taskId) ?? task
          const scopedTask = { ...latestTask, resources: withDraftResourcePatch(latestTask.resources, restoredResourcePatch(latestTask.resources ?? {}, rowDraft)) }
          const latestOptions = await optionsWithWorkspaceBinding(scopedTask, await optionsFor(scopedTask,
            { queueModel: retryDirect?.connectionId ?? retryOverrides?.image?.connectionId,
              requiredModelKind: retryOverrides?.image ? 'image' : undefined,
              directMedia: retryDirect, mediaTurnOverrides: retryOverrides }))
          const verifiedRoot = latestOptions.workspaceRoot
          const isDefaultWorkspace = Boolean(verifiedRoot && isDefaultMaterialWorkspace(verifiedRoot, latestOptions.workspaceBindingEpoch))
          const verifiedKey = verifiedRoot && validSessionWorkspacePath(verifiedRoot)
            ? materialScopeKey(source, isDefaultWorkspace ? null : sessionWorkspacePathKey(verifiedRoot))
            : null
          const rowFiles = attachPublishedSources(displayHistoryAttachments(row.metadata?.attachments), published)
          const checked = recoverHistoryMaterialAttachments(latestTask, rowContent, rowFiles, verifiedKey)
          if (checked.problem) throw new ChatRequestRejectedError(checked.problem)
          if (checked.attachments.some(file => file.material !== undefined)) {
            if (!verifiedRoot || !verifiedKey) {
              throw new ChatRequestRejectedError('未能确认当前会话的有效工作区，原记录不会被清除。')
            }
            await verifyMaterialAttachmentsBeforeSend(
              taskId,
              verifiedKey,
              verifiedRoot,
              latestOptions.workspaceBindingEpoch,
              isDefaultWorkspace,
              checked.attachments,
              epoch
            )
          }
          return {
            text: withMaterialBindings(rowPrepared.message, checked.attachments),
            options: {
              ...latestOptions,
              mediaTurnOverrides: retryOverrides,
              attachments: retryDirect ? [] : checked.attachments,
              ...(!retryDirect && rowPrepared.collaborators.length ? { collaborators: rowPrepared.collaborators } : {})
            }
          }
        })
      } else if (action === 'delete') {
        await chat.deleteTurn(taskId, message, resetHistoryStatus, options?.onBeforeLocalRemove)
      } else {
        if (action === 'revert') { if (!await chat.revertFrom(taskId, message, resetHistoryStatus)) return false }
        else await chat.truncateFrom(taskId, message, resetHistoryStatus)
        if (!current()) return false
        refill()
      }
      if (!current()) return false
      setError(null)
      return true
    } catch (cause) {
      if (!current()) return false
      throw cause
    } finally {
      if (messageActionRef.current === operation) {
        messageActionRef.current = null
        setMessageAction(null)
      }
      // Leaving and returning to the same task is a different view. A server
      // mutation may have completed after that view loaded its old history.
      if (selectedViewRef.current !== selectedView && epoch === getEngineSource() && getSessionState(source).activeTaskId === taskId)
        triggerForceHistory()
    }
  }, [activeId, selectedView, epoch, source, messages, engineReady, restored, isHistoryReady, streaming, pending.length,
    hasSessionWork, chat.retryFrom, chat.deleteTurn, chat.revertFrom, chat.truncateFrom, optionsFor, optionsWithWorkspaceBinding,
    updateTask, restartPending, restoredTurnPatch, refillTurnDraft, triggerForceHistory])

  const stop = useCallback(async (): Promise<void> => {
    if (!activeTask || !engineReady || stoppingTaskIdsRef.current.has(activeTask.id)) return
    // The user can stop before the first stream exists. Clearing the queued
    // start prevents the history preflight from launching it after this click.
    if (pendingStart.current?.source === source && pendingStart.current.id === activeTask.id) {
      const key = `${source}\0${activeTask.id}`
      const intent = (sendIntentsRef.current.get(key) ?? 0) + 1
      sendIntentsRef.current.set(key, intent)
      cancelledStartsRef.current.set(key, intent)
      pendingStart.current = null
      clearLaunchingDraft(activeTask.id)
      updateTask(activeTask.id, { status: 'stopped', runStartedAt: undefined, updatedAt: Date.now() })
      return
    }
    invalidateStatusProbe(activeTask.id)
    const stoppedScope = nextStepScopeKey(source, activeTask.id, epoch)
    observedRunningRecommendationsRef.current.delete(stoppedScope)
    invalidateNextStepRecommendations(stoppedScope)
    stoppingTaskIdsRef.current.add(activeTask.id)
    setStoppingTaskIds(new Set(stoppingTaskIdsRef.current))
    setError(null)
    try {
      if (chat.streaming) await abort()
      else {
        await cancelSessionTask({
          sessionId: activeTask.id,
          readStatus: () => requestOrThrow({ method: 'GET', path: '/chat/status', query: { sessionId: activeTask.id } }),
          cancel: body => requestOrThrow({ method: 'POST', path: '/chat/cancel', body }),
          isCurrent: () => epoch === getEngineSource() && getSessionState(source).tasks.some(task => task.id === activeTask.id)
        })
        assertEngineSource(epoch)
        sessionViewCache.invalidate(epoch, source, activeTask.id)
        if (getSessionState(source).activeTaskId === activeTask.id) await resumeStream(activeTask.id, { force: true })
      }
    } catch (cause) {
      if (epoch === getEngineSource() && getSessionState(source).activeTaskId === activeTask.id) setError(messageOf(cause))
    } finally {
      stoppingTaskIdsRef.current.delete(activeTask.id)
      setStoppingTaskIds(new Set(stoppingTaskIdsRef.current))
      invalidateStatusProbe(activeTask.id)
    }
  }, [activeTask, engineReady, chat.streaming, abort, epoch, resumeStream, source, updateTask, clearLaunchingDraft])

  const continueSubagent = useCallback(async (run: SubagentRun, instruction: string): Promise<void> => {
    if (!activeTask) throw new Error('请先选择子代理所属任务')
    if (!engineReady || !restored || !isHistoryReady(activeTask.id) || streaming || pending.length || uploadCount > 0)
      throw new Error('请等待当前任务完成或处理待确认事项，再继续子代理')
    const current = await requestOrThrow<SubagentRun>({ method: 'GET', path: `/subagent/runs/${encodeURIComponent(run.runId)}` })
    assertEngineSource(epoch)
    const latest = getSessionState(source)
    const task = latest.tasks.find(item => item.id === activeTask.id)
    if (latest.activeTaskId !== activeTask.id || !task || current.parentSessionId !== activeTask.id || current.runId !== run.runId)
      throw new Error('任务已切换，请在对应任务中继续子代理')
    if (['running', 'waiting'].includes(task.status) || !isHistoryReady(task.id))
      throw new Error('当前任务正在执行或等待确认，请完成后再继续子代理')
    if (['queued', 'running', 'cancelling'].includes(current.status)) throw new Error('这个子代理仍在运行，请等待本轮结束')
    if (hasSessionWork(activeTask.id)) throw new Error('当前任务已有请求正在发送')
    if (!instruction.trim()) {
      const root = messages.findLast(message => message.role === 'assistant')?.run
      const target = root && continuationTarget(root, current.runId)
      if (!target || root?.sessionId !== activeTask.id) throw new Error('未取得主任务的继续身份，请同步会话后重试')
      await nextTurnQueue.restart(target)
      const subagentScope = nextStepScopeKey(source, activeTask.id, epoch)
      invalidateNextStepRecommendations(subagentScope)
      observedRunningRecommendationsRef.current.add(subagentScope)
      assertEngineSource(epoch)
      sessionViewCache.invalidate(epoch, source, activeTask.id)
      if (getSessionState(source).activeTaskId === activeTask.id) await resumeStream(activeTask.id, { force: true })
      return
    }
    await sendTaskRef.current(task, instruction.trim(), [], 'follow-up', [{ resumeRunId: current.runId, task: instruction.trim() }])
  }, [activeTask, engineReady, restored, isHistoryReady, streaming, pending.length, uploadCount, epoch, source, hasSessionWork, sendTask, messages, nextTurnQueue.restart, resumeStream])

  const stopTask = useCallback(async (id: string): Promise<void> => {
    const task = getSessionState(source).tasks.find((item) => item.id === id)
    if (!task || !engineReady || stoppingTaskIdsRef.current.has(id)) return
    if (activeTask?.id === id) {
      await stop()
      return
    }
    invalidateStatusProbe(id)
    const revision = taskRevisionsRef.current.get(id)
    stoppingTaskIdsRef.current.add(id)
    setStoppingTaskIds(new Set(stoppingTaskIdsRef.current))
    try {
      const status = await cancelSessionTask({
        sessionId: id,
        readStatus: () => requestOrThrow({ method: 'GET', path: '/chat/status', query: { sessionId: id } }),
        cancel: body => requestOrThrow({ method: 'POST', path: '/chat/cancel', body }),
        isCurrent: () => epoch === getEngineSource() && getSessionState(source).tasks.some(item => item.id === id)
      })
      // A newer selected-session event takes precedence over this background read.
      sessionViewCache.invalidate(epoch, source, id)
      if (taskRevisionsRef.current.get(id) === revision) updateTask(id, {
        status, ...(!['running', 'waiting'].includes(status) ? { runStartedAt: undefined } : {}), updatedAt: Date.now()
      })
    } finally {
      stoppingTaskIdsRef.current.delete(id)
      setStoppingTaskIds(new Set(stoppingTaskIdsRef.current))
      invalidateStatusProbe(id)
    }
  }, [source, engineReady, activeTask?.id, stop, epoch, updateTask])

  const exportTask = useCallback(async (id: string): Promise<string> => {
    flushSessionDrafts(source)
    const task = getSessionState(source).tasks.find((item) => item.id === id)
    if (!task) throw new Error('任务不存在')
    let snapshot: ChatRecoverySnapshot | null = null
    let fetched: ChatRecoverySnapshot | undefined
    let requestFailure: { cause: unknown } | undefined
    try {
      fetched = await requestOrThrow<ChatRecoverySnapshot>({
        method: 'GET', path: '/chat/snapshot', query: { sessionId: id }
      })
    } catch (cause) {
      requestFailure = { cause }
    }
    // A transport failure may permit an unsent local draft, but a connection
    // switch or a response for another session must never enter that fallback.
    assertEngineSource(epoch)
    if (requestFailure) {
      // A never-sent draft has no engine session yet; it is still useful to
      // export its local metadata and attachments. Sent tasks must surface a
      // snapshot error instead of silently exporting an empty transcript.
      const currentTask = getSessionState(source).tasks.find(item => item.id === id)
      const knownMessages = activeId === id && messages.length > 0 ||
        chat.sessionModel?.source === epoch && chat.sessionModel.sessionId === id && Boolean(chat.sessionModel.runId) ||
        submitted.current.get(id)?.source === source
      if (!currentTask || currentTask.status !== 'draft' || currentTask.activity || currentTask.agentLocked || knownMessages)
        throw requestFailure.cause
    } else {
      if (!fetched || fetched.schemaVersion !== 1 || fetched.sessionId !== id)
        throw new Error('任务历史不匹配，请重试导出')
      snapshot = fetched
    }
    const exportedMessages = snapshot
      ? restoreChatSnapshot(snapshot).messages
      : activeId === id ? messages : []
    const prompt = exportedMessages.find((message) => message.role === 'user')?.content || task.draft
    const snapshotStatus: SessionTask['status'] = snapshot?.run?.status === 'running' ? 'running' :
      snapshot?.run?.status === 'waiting' ? 'waiting' :
        snapshot?.run?.status === 'cancelled' ? 'stopped' :
          snapshot?.run?.status === 'interrupted' ? 'interrupted' :
            snapshot?.run?.status === 'failed' ? 'error' :
              snapshot?.run?.status === 'succeeded' ? 'done' : task.status
    const payload = JSON.stringify({
      title: task.title,
      status: snapshotStatus,
      workspacePath: task.workspacePath,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      prompt,
      attachments: task.attachments,
      sources: task.sources,
      historyCompacted: snapshot?.historyCompacted === true,
      transcript: exportedMessages.map((message) => ({
              role: message.role,
              content: message.content,
              thinking: message.thinking,
              status: message.status,
              createdAt: message.createdAt,
              attachments: message.attachments
            })),
      artifacts: sessionArtifacts(exportedMessages, snapshot ? snapshot.commandJobs ?? [] : activeId === id ? chat.commandJobs : [], id)
    }, null, 2)
    if (typeof document !== 'undefined') {
      const blob = new Blob([payload], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${task.title.replace(/[\\/:*?"<>|]/g, '_') || 'work-task'}.json`
      // Chromium only promotes blob downloads from an attached anchor. A
      // detached `click()` is ignored in Electron, which made export appear
      // to work while never producing a file.
      link.style.display = 'none'
      document.body.append(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    }
    return payload
  }, [source, epoch, activeId, messages, chat.commandJobs, chat.sessionModel])
  const respond = useCallback(
    async (requestId: string, values: string[]): Promise<void> => {
      if (!activeTask || !restored) return
      if (workspaceRebindRef.current?.epoch === epoch && workspaceRebindRef.current.id === activeTask.id)
        throw new Error('工作区正在切换，请稍后再处理此请求。')
      assertTaskNotArchived(source, activeTask.id)
      invalidateStatusProbe(activeTask.id)
      setError(null)
      try {
        await chatRespond(requestId, values, await optionsWithWorkspaceBinding(activeTask, await optionsFor(activeTask, { activeRun: true })))
      } catch (cause) {
        // The pending card owns this interaction's error and recovery action.
        // Re-throw so it can offer a real response retry instead of leaving a
        // second, unrelated composer-level error behind.
        throw cause
      }
    },
    [activeTask, restored, chatRespond, optionsFor, optionsWithWorkspaceBinding, source, epoch]
  )

  const assertPendingResponse = useCallback((requestId: string, runId: string): void => {
    if (!activeTask || !restored || getSessionState(source).activeTaskId !== activeTask.id) {
      throw new Error('当前任务已变化，请在当前会话重试')
    }
    assertTaskNotArchived(source, activeTask.id)
    chat.assertPendingResponse(requestId, activeTask.id, runId)
  }, [activeTask, restored, source, chat.assertPendingResponse])

  const selectWorkspace = useCallback(async (root: string | null): Promise<boolean> => {
    if (!isCurrentMediaScope() || workspaceRebindRef.current?.epoch === epoch) return false
    const operation = { source, epoch, activeId, ...workspaceTransition() }
    const initial = getSessionState(source)
    const originalTask = activeId ? initial.tasks.find(task => task.id === activeId) : null
    const originalRoot = originalTask ? originalTask.workspacePath : initial.homeWorkspacePath
    // The Home session is normally created by an effect during boot. The
    // workspace picker can be used before that effect commits, so establish the
    // identity synchronously before any remote bind or same-path fast path.
    const originalSession = activeId ?? initial.homeSessionId ?? (!activeId ? `work-home-${crypto.randomUUID()}` : null)
    if (!activeId && !initial.homeSessionId && originalSession) {
      updateSessionState(source, previous => previous.homeSessionId ? previous : { ...previous, homeSessionId: originalSession })
    }
    const originalDraft = getSessionDraft(source, activeId)
    const originalAttachments = originalTask?.attachments ?? initial.homeAttachments
    const originalSources = originalTask?.sources ?? initial.homeSources
    const originalResources = JSON.stringify([originalAttachments, originalSources])
    const remote = isRemoteEngine()
    let previousBinding: string | undefined
    let rebound = false
    let rollbackFailed = false
    let destinationSession = originalSession ?? ''
    const assertCurrent = (): void => {
      assertEngineSource(epoch)
      if (source !== getEngineStorageKey() || selectedViewRef.current !== selectedView) throw new Error('当前任务已变化，请重新选择工作区。')
      const latest = getSessionState(source)
      const task = activeId ? latest.tasks.find(item => item.id === activeId) : null
      if (latest.activeTaskId !== activeId || activeId && !task || (task ? task.workspacePath : latest.homeWorkspacePath) !== originalRoot
        || (!activeId && latest.homeSessionId !== originalSession)) throw new Error('当前工作区已变化，请重新选择。')
      if (uploadCountRef.current || (!workspaceSelectionRef.current && hasPendingUpload(activeId))) throw new Error('请先完成上传或移除未就绪的附件。')
      const latestDraftHasWorkspaceReferences = Boolean(
        // Draft attachments/sources now live in the engine's global per-session scratch workspace.
        // Only explicit project file/dir/code mentions lock workspace switching.
        getSessionDraft(source, activeId).mentions.some(isWorkspaceMention)
      )
      if (latestDraftHasWorkspaceReferences) throw new Error('移除草稿中的附件或文件引用后可切换工作区。')
      if (task && (task.agentLocked || task.activity || messages.length || task.status !== 'draft' || hasSessionWork(task.id) || workspaceSendRef.current.has(JSON.stringify([source, epoch, task.id])) ||
        pendingStart.current?.source === source && pendingStart.current.id === task.id)) throw new Error('任务已开始，工作目录保持固定。请新建任务以使用另一个目录。')
      if (task && !isHistoryReady(task.id)) throw new Error('正在读取会话，请稍后切换工作区。')
      if (getSessionDraft(source, activeId) !== originalDraft ||
        JSON.stringify([task?.attachments ?? latest.homeAttachments, task?.sources ?? latest.homeSources]) !== originalResources)
        throw new Error('草稿或附件已变化，本次切换已取消，请重试。')
    }
    try {
      assertCurrent()
      if (root !== null && !validSessionWorkspacePath(root)) throw new Error('请输入有效的绝对目录路径。')
      setError(null)
      workspaceSelectionRevision.current++
      workspaceSelectionRef.current = operation
      setWorkspaceSelection(operation)
      if ((!root && !originalRoot) || root && originalRoot && sessionWorkspacePathKey(root) === sessionWorkspacePathKey(originalRoot)) {
        // A persisted remoteWorkspaceRoot is only a renderer hint; even an unchanged path may need a real binding.
        const context = remote && root && originalSession ? await bindSessionWorkspace(originalSession, root) : undefined
        assertCurrent()
        const workspacePath = context?.root ?? root
        const mediaTurnDraft = mediaDraftForWorkspace(activeId, originalRoot, workspacePath)
        updateSessionState(source, previous => activeId
          ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId ? { ...task, workspacePath, mediaTurnDraft } : task) }
          : { ...previous, homeWorkspacePath: workspacePath, homeMediaTurnDraft: mediaTurnDraft })
        return true
      }
      // Stage through a separate session so an interrupted copy never changes
      // the original draft's binding. Only one file's bytes are held at a time.
      const hasFiles = originalAttachments.length || originalSources.length ||
        originalDraft.mentions.some(mention => mention.path && ['file', 'dir', 'code', 'terminal'].includes(mention.source))
      if (!originalSession && hasFiles) throw new Error('附件所属任务尚未准备好，请稍后重试。')
      // A home draft without attachments already has a stable session target.
      // Rebinding that target keeps late responses and binding receipts attached
      // to the same task; a transfer session is only needed when bytes must move.
      destinationSession = !activeId && !hasFiles && originalSession && root !== null
        ? originalSession
        : (activeId ? 'work-transfer-' : 'work-home-') + crypto.randomUUID()
      const previousContext = originalSession && (!activeId || remote || hasFiles)
        ? await sessionWorkspaceContext(originalSession) : undefined
      assertCurrent()
      previousBinding = previousContext?.root
      const sourceRoot = (!remote && originalRoot) || previousContext?.root || ''
      if (!remote && originalRoot && hasFiles) await allowRoot(originalRoot)
      let canonicalRoot = root
      if (!activeId && destinationSession === originalSession && (previousBinding || originalRoot)) rebound = true
      if (remote && root) {
        const context = await bindSessionWorkspace(destinationSession, root)
        canonicalRoot = context.root
        assertCurrent()
      } else if (!remote && root) {
        await allowRoot(root)
        assertCurrent()
        if (!(await stat(root)).isDirectory) throw new Error('工作区必须是可访问的目录。')
        assertCurrent()
      }
      const destinationContext = remote ? await sessionWorkspaceContext(destinationSession) : undefined
      if (remote && !destinationContext?.epoch) throw new Error('远端引擎未提供工作区绑定版本，请升级远端引擎后重试')
      const destinationRoot = canonicalRoot ?? (hasFiles || activeId
        ? (destinationContext ?? await sessionWorkspaceContext(destinationSession)).root : '')
      assertCurrent()
      const plan = planSessionWorkspaceTransfer(originalDraft, originalAttachments, originalSources, sourceRoot, destinationRoot)
      if (activeId && !root && (!remote || !plan.files.length)) {
        // Listing a fresh scratch scope only resolves its path; binding needs
        // a real directory even when this draft has no file bytes to write.
        await requestOrThrow({ method: 'POST', path: '/workspace/folder/create',
          body: { sessionId: destinationSession, path: ATTACHMENTS_DIRECTORY } })
        assertCurrent()
      }
      const replacements = new Map<string, ChatAttachment>()
      for (const file of plan.files) {
        assertCurrent()
        const data = await window.aether.engine.readWorkspaceAttachment({ sessionId: originalSession!, path: workspaceTransferRelativePath(sourceRoot, file.path),
          workspaceRoot: previousContext?.root, bindingEpoch: previousContext?.epoch,
          ...(!remote && originalRoot ? { localWorkspaceHint: originalRoot } : {}), expectedEngine: getExpectedEngine() })
        assertCurrent()
        const result = remote ? await uploadAttachment({ requestId: crypto.randomUUID(), sessionId: destinationSession,
          ...(destinationContext ? { workspaceRoot: destinationContext.root, bindingEpoch: destinationContext.epoch } : {}),
          fileName: file.name, type: file.type, data })
          : await persistScratchAttachment(activeId ?? destinationSession, file.name, file.type, data)
        assertCurrent()
        // An active draft keeps its ID. The new relative receipt remains valid
        // after binding; the staging session's opaque upload token does not.
        const { remoteUploadId: _oldToken, ...metadata } = file
        replacements.set(plan.key(file.path), { ...metadata, attachmentId: attachmentIdentity(file),
          path: 'relativePath' in result ? result.relativePath : result.path, size: result.size,
          ...(!activeId && 'remoteUploadId' in result ? { remoteUploadId: result.remoteUploadId } : {}) })
      }
      const draft = remapSessionWorkspaceDraft(originalDraft, sourceRoot, replacements)
      const attachments = originalAttachments.map(file => replacements.get(plan.key(file.path))!)
      const sources = mergeSessionAttachments(originalSources.map(file => replacements.get(plan.key(file.path))!),
        plan.files.filter(file => !originalAttachments.includes(file) && !originalSources.includes(file)).map(file => replacements.get(plan.key(file.path))!))
      if (activeId && (remote || !root)) {
        previousBinding ??= (await sessionWorkspaceContext(activeId)).root
        assertCurrent()
        rebound = true
        await bindSessionWorkspace(activeId, destinationRoot)
        assertCurrent()
      }
      const mediaTurnDraft = mediaDraftForWorkspace(activeId, originalRoot, canonicalRoot)
      updateSessionState(source, previous => activeId
        ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId ? { ...task, workspacePath: canonicalRoot,
          attachments, sources, draft: draft.text, mentions: draft.mentions, mediaTurnDraft } : task) }
        : { ...previous, homeWorkspacePath: canonicalRoot, homeSessionId: destinationSession,
          homeAttachments: attachments, homeSources: sources, homeDraft: draft.text, homeMentions: draft.mentions, homeMediaTurnDraft: mediaTurnDraft })
      if (canonicalRoot) rememberSessionWorkspace(source, canonicalRoot)
      return true
    } catch (cause) {
      let failure = messageOf(cause)
      const rollbackRoot = previousBinding ?? originalRoot
      if (rebound && rollbackRoot && originalSession && epoch === getEngineSource()) {
        try { await bindSessionWorkspace(originalSession, rollbackRoot) }
        catch { rollbackFailed = true; failure += ' 原工作区连接暂时无法恢复，请恢复连接后重试；草稿与原文件仍保留。' }
      }
      if (!activeId && originalRoot === null && destinationSession === originalSession && rollbackFailed && epoch === getEngineSource() && source === getEngineStorageKey()) {
        // A home draft without a selected project must remain
        // usable even when the old session's binding cannot be restored.
        // Move only the session identity; preserve the user's draft text.
        const safeSession = `work-home-${crypto.randomUUID()}`
        updateSessionState(source, previous => ({ ...previous, homeSessionId: safeSession, homeWorkspacePath: null,
          homeAttachments: [], homeSources: [], homeMentions: [] }))
      }
      if (epoch === getEngineSource() && source === getEngineStorageKey() && getSessionState(source).activeTaskId === activeId) setError(failure)
      return false
    } finally {
      if (workspaceSelectionRef.current === operation) workspaceSelectionRef.current = null
      operation.finish()
      setWorkspaceSelection(previous => previous === operation ? null : previous)
    }
  }, [source, epoch, activeId, selectedView, isCurrentMediaScope, mediaDraftForWorkspace, hasSessionWork, isHistoryReady, messages.length, draftHasWorkspaceReferences])

  const clearWorkspace = useCallback((): Promise<boolean> => selectWorkspace(null), [selectWorkspace])

  const chooseWorkspace = useCallback(async (): Promise<boolean> => {
    if (isRemoteEngine()) { setError('请选择历史工作区，或输入远端的绝对目录。'); return false }
    if (workspaceSelectionReason || workspaceSelectionRef.current?.epoch === epoch) { setError(workspaceSelectionReason); return false }
    try {
      const before = getSessionState(source)
      const beforeRoot = activeId ? before.tasks.find(task => task.id === activeId)?.workspacePath : before.homeWorkspacePath
      const root = await pickFolder()
      if (!root || epoch !== getEngineSource() || selectedViewRef.current !== selectedView) return false
      const latest = getSessionState(source)
      const latestRoot = activeId ? latest.tasks.find(task => task.id === activeId)?.workspacePath : latest.homeWorkspacePath
      if (latest.activeTaskId !== activeId || beforeRoot !== latestRoot || !activeId && before.homeSessionId !== latest.homeSessionId) return false
      return selectWorkspace(root)
    } catch (cause) {
      if (epoch === getEngineSource()) setError(messageOf(cause))
      return false
    }
  }, [epoch, source, activeId, selectedView, workspaceSelectionReason, selectWorkspace])

  const storeFiles = useCallback(
    async (files: File[], referenceOnly = false, imageEdit?: { replacePath?: string; sourceImage?: ChatAttachment['sourceImage']; sourceAttachment?: ChatAttachment['sourceAttachment']; role?: 'base'; assertCurrent: () => void }, queued?: PendingUpload, uploading?: () => void): Promise<ChatAttachment[]> => {
      if (!files.length) return []
      const selectingBase = imageEdit?.role === 'base'
      if (selectingBase && (!activeId || files.length !== 1 || referenceOnly || !isImageReferenceMime(files[0].type) || !files[0].size))
        throw new Error(INVALID_IMAGE_EDIT_BASE)
      imageEdit?.assertCurrent()
      assertEngineSource(epoch)
      if (!queued && workspaceSelectionRef.current?.epoch === epoch) throw new Error('正在切换工作区，请稍后添加附件。')
      if (!queued) setError(null)
      const taskId = activeId
      const initial = getSessionState(source)
      if (!queued && initial.activeTaskId !== taskId) throw new Error('任务已切换，请在当前任务中重新添加附件')
      const task = taskId ? initial.tasks.find(item => item.id === taskId) : null
      if (taskId && !task) throw new Error('附件所属任务已不可用，请返回任务后重试')
      const remote = isRemoteEngine()
      const root = task ? task.workspacePath : initial.homeWorkspacePath
      if (imageEdit?.replacePath && !(task?.attachments ?? initial.homeAttachments).some(file => file.path === imageEdit.replacePath))
        throw new Error('原图片已不在当前草稿中，请重新打开图片。')
      let sessionId = taskId ?? initial.homeSessionId
      if (!sessionId) {
        sessionId = 'work-' + crypto.randomUUID()
        const homeSessionId = sessionId
        updateSessionState(source, (previous) => ({ ...previous, homeSessionId }))
      }
      const checkOwner = (): void => {
        if (!queued) return
        queued.signal.throwIfAborted()
        assertEngineSource(epoch)
        const latest = getSessionState(source)
        const owner = latest.tasks.find(item => item.id === queued.sessionId)
        if (sessionId !== queued.sessionId || root !== queued.root || (taskId
          ? !owner || owner.archived || owner.workspacePath !== root
          : latest.homeSessionId !== sessionId || latest.homeWorkspacePath !== root)) throw new Error('WORKSPACE_BINDING_CHANGED')
      }
      checkOwner()
      const uploaded: ChatAttachment[] = []
      if (!selectingBase && !queued) {
        uploadCountRef.current += 1
        setUploadCount((count) => count + 1)
      }
      try {
        const independent = !remote && await independentStorage()
        if (queued) {
          queued.independent = independent
          while (!independent) {
            const selection = workspaceSelectionRef.current
            const rebind = workspaceRebindRef.current
            const pending = selection?.epoch === epoch && selection.activeId === activeId ? selection
              : rebind?.epoch === epoch && rebind.id === activeId ? rebind : null
            if (!pending) break
            await pending.wait(queued.signal)
            checkOwner()
          }
        }
        assertEngineSource(epoch)
        imageEdit?.assertCurrent()
        checkOwner()
        if (!independent && !remote && root) await allowRoot(root)
        // Remote upload resolves a session binding, not the renderer's hint.
        // Establish an explicitly chosen project before any bytes are written.
        checkOwner()
        if (queued && !independent) await waitForSessionBinding(sessionId, queued.signal)
        checkOwner()
        if (remote && root && !queued?.binding) await bindSessionWorkspace(sessionId, root)
        checkOwner()
        const uploadBinding = remote ? await sessionWorkspaceContext(sessionId, root) : undefined
        if (queued && !independent) {
          let target = uploadBinding
          if (!remote) {
            const current = await request<{ workspaceRoot: string; bindingEpoch: string }>({ method: 'GET', path: '/workspace/current', query: { sessionId } })
            if (current.ok && current.data?.workspaceRoot && current.data.bindingEpoch) {
              target = { sessionId, root: current.data.workspaceRoot, epoch: current.data.bindingEpoch }
            } else if (current.code !== 404) throw new Error(current.message || 'WORKSPACE_BINDING_CHANGED')
          }
          if (queued.binding && (queued.binding.expectedRoot !== target?.root || queued.binding.bindingEpoch !== target?.epoch)) throw new Error('WORKSPACE_BINDING_CHANGED')
          if (target) queued.binding = { expectedRoot: target.root, bindingEpoch: target.epoch }
          checkOwner()
        }
        if (remote && !uploadBinding?.epoch) throw new Error('远端引擎未提供工作区绑定版本，请升级远端引擎后重试')
        for (const file of files) {
          if (file.size > 20 * 1024 * 1024)
            throw new Error(`「${file.name}」超过 20 MB，请缩小文件后重试`)
          assertEngineSource(epoch)
          const bytes = await file.arrayBuffer()
          const data = new Uint8Array(bytes)
          const sha256 = await attachmentSha256(bytes)
          assertEngineSource(epoch)
          imageEdit?.assertCurrent()
          checkOwner()
          // 内容去重：同一任务里若已有相同大小与 SHA-256 的原件，直接复用，避免重复落盘和重复占用空间。
          const canReuseByDigest = !imageEdit?.replacePath && !selectingBase && !imageEdit?.sourceImage && !imageEdit?.sourceAttachment
          if (canReuseByDigest) {
            const latestState = getSessionState(source)
            const currentOwner = latestState.tasks.find(item => item.id === sessionId)
            const existingPool = [
              ...(currentOwner?.attachments ?? latestState.homeAttachments),
              ...(currentOwner?.sources ?? latestState.homeSources)
            ]
            const existing = existingPool.find(item =>
              item.sha256 === sha256 && item.size === data.byteLength && (!remote || Boolean(item.remoteUploadId))
            )
            if (existing) {
              if (!referenceOnly) {
                const reused: ChatAttachment = { ...existing, sha256 }
                updateSessionState(source, previous => {
                  imageEdit?.assertCurrent()
                  const owner = previous.tasks.find(item => item.id === sessionId)
                  if (owner) {
                    if (!remote && owner.workspacePath !== root) throw new Error('附件所属工作目录已变化，请重新添加附件')
                    return { ...previous, tasks: previous.tasks.map(item => item.id === owner.id
                      ? { ...item, attachments: mergeSessionAttachments(item.attachments, [reused]) } : item) }
                  }
                  if (taskId || previous.homeSessionId !== sessionId || previous.homeWorkspacePath !== root)
                    throw new Error('附件所属任务已变化，请返回原任务后重试')
                  return { ...previous, homeAttachments: mergeSessionAttachments(previous.homeAttachments, [reused]) }
                })
                uploaded.push(reused)
              } else {
                uploaded.push(existing)
              }
              continue
            }
          }
          uploading?.()
          const requestId = crypto.randomUUID()
          const cancel = (): void => { void cancelAttachmentUpload(requestId).catch(() => undefined) }
          queued?.signal.addEventListener('abort', cancel, { once: true })
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              cancel()
              reject(new Error('附件上传超时，请重试'))
            }, 120_000)
          })
          const result = await Promise.race([
            remote
              ? uploadAttachment({
                  requestId,
                  sessionId,
                  ...(uploadBinding ? { workspaceRoot: uploadBinding.root, bindingEpoch: uploadBinding.epoch } : {}),
                  fileName: file.name,
                  type: file.type || 'application/octet-stream',
                  data
                })
              : persistScratchAttachment(sessionId, file.name, file.type, data, queued?.binding, queued?.path, independent, requestId),
            timeout
          ]).finally(() => {
            clearTimeout(timer)
            queued?.signal.removeEventListener('abort', cancel)
          })
          checkOwner()
          assertEngineSource(epoch)
          imageEdit?.assertCurrent()
          if (selectingBase && result.size !== data.byteLength) throw new Error(INVALID_IMAGE_EDIT_BASE)
          const attachmentId = queued?.id ?? crypto.randomUUID()
          const base = !selectingBase ? undefined : { attachmentId, sha256 }
          const attachment: ChatAttachment = {
            attachmentId,
            ...(imageEdit?.sourceImage ? { sourceImage: imageEdit.sourceImage } : {}),
            ...(imageEdit?.sourceAttachment ? { sourceAttachment: imageEdit.sourceAttachment } : {}),
            path: 'relativePath' in result ? result.relativePath : result.path,
            ...('remoteUploadId' in result ? { remoteUploadId: result.remoteUploadId } : {}),
            name: file.name,
            type: file.type || 'application/octet-stream',
            size: result.size,
            sha256,
            ...(base ? { inlineReference: true } : {})
          }
          updateSessionState(source, previous => {
            imageEdit?.assertCurrent()
            const applyImage = (attachments: ChatAttachment[]): ChatAttachment[] => {
              if (queued) {
                const before = uploads.insertBefore(queued, attachments)
                if (before >= 0) return [...attachments.slice(0, before), attachment, ...attachments.slice(before)]
              }
              if (!imageEdit?.replacePath) return imageEdit?.sourceImage && !base
                ? mergeSessionAttachments([attachment], attachments)
                : mergeSessionAttachments(attachments, [attachment])
              const original = attachments.find(file => file.path === imageEdit.replacePath)
              if (!original) throw new Error('原图片已发送或移除，编辑结果未替换草稿。')
              attachment.attachmentId = attachmentIdentity(original)
              return attachments.map(file => file.path === imageEdit.replacePath ? attachment : file)
            }
            // A completed upload belongs to its captured session even if the
            // user has selected another task while the bytes were being stored.
            const owner = previous.tasks.find(item => item.id === sessionId)
            const originalImage = imageEdit?.replacePath
              ? (owner?.attachments ?? previous.homeAttachments).find(file => file.path === imageEdit.replacePath) : undefined
            if (originalImage) attachment.attachmentId = attachmentIdentity(originalImage)
            if (owner) {
              if (!remote && owner.workspacePath !== root) throw new Error('附件所属工作目录已变化，请重新添加附件')
              const draft = imageEdit?.replacePath ? replaceImageAttachmentReferences({ text: owner.draft, mentions: owner.mentions ?? [] },
                { path: imageEdit.replacePath }, attachment) : null
              const replacedBase = originalImage && owner.imageEditBase && originalImage.attachmentId === owner.imageEditBase.attachmentId
              return { ...previous, tasks: previous.tasks.map(item => item.id === owner.id
                ? referenceOnly
                  ? { ...item, sources: mergeSessionAttachments(item.sources, [attachment]) }
                  : { ...item, attachments: applyImage(item.attachments), ...(draft ? { draft: draft.text, mentions: draft.mentions } : {}),
                    ...(base ? { imageEditBase: base } : replacedBase ? { imageEditBase: null } : {}) }
                : item) }
            }
            if (taskId || previous.homeSessionId !== sessionId || previous.homeWorkspacePath !== root)
              throw new Error('附件所属任务已变化，请返回原任务后重试')
            const draft = imageEdit?.replacePath ? replaceImageAttachmentReferences({ text: previous.homeDraft, mentions: previous.homeMentions },
              { path: imageEdit.replacePath }, attachment) : null
            return referenceOnly
              ? { ...previous, homeSources: mergeSessionAttachments(previous.homeSources, [attachment]) }
              : { ...previous, homeAttachments: applyImage(previous.homeAttachments), ...(draft ? { homeDraft: draft.text, homeMentions: draft.mentions } : {}) }
          })
          uploaded.push(attachment)
        }
        return uploaded
      } catch (cause) {
        if (!queued && !selectingBase && !referenceOnly && epoch === getEngineSource() && [taskId, sessionId].includes(getSessionState(source).activeTaskId)) setError(messageOf(cause))
        throw cause
      } finally {
        if (!selectingBase && !queued) {
          uploadCountRef.current -= 1
          setUploadCount((count) => count - 1)
        }
      }
    },
    [activeId, epoch, source, uploads, independentStorage]
  )

  const runUpload = useCallback((item: PendingUpload, uploading: () => void) =>
    storeFiles([item.file], false, undefined, item, uploading), [storeFiles])
  const addFiles = useCallback(async (files: File[]): Promise<void> => {
    const initial = getSessionState(source)
    if (!files.length || epoch !== getEngineSource() || initial.activeTaskId !== activeId) return
    const task = initial.tasks.find(item => item.id === activeId)
    if (activeId && (!task || task.archived)) return
    const sessionId = activeId ?? initial.homeSessionId ?? 'work-home-' + crypto.randomUUID()
    if (!activeId && !initial.homeSessionId) updateSessionState(source, previous => ({ ...previous, homeSessionId: sessionId }))
    setError(null)
    const root = task ? task.workspacePath : initial.homeWorkspacePath
    // 批量拖拽/粘贴时先按大小 + SHA-256 折叠同一批里的完全重复文件，避免并发落盘两份。
    const seen = new Set<string>()
    const uniqueFiles: File[] = []
    for (const file of files) {
      if (file.size <= 20 * 1024 * 1024) {
        try {
          const digest = await attachmentSha256(await file.arrayBuffer())
          const key = `${file.size}:${digest}`
          if (seen.has(key)) continue
          seen.add(key)
        } catch {
          // 读字节失败时保留原项，交给后续上传链路报出真实错误。
        }
      }
      uniqueFiles.push(file)
    }
    if (epoch !== getEngineSource() || getSessionState(source).activeTaskId !== activeId) return
    await Promise.all(uniqueFiles.map(file => uploads.add(sessionId, root, file, scratchAttachmentPath(file.name), runUpload)))
  }, [uploads, runUpload, epoch, source, activeId])

  const addImage = useCallback(async (file: File, replacePath?: string, sourceImage?: ChatAttachment['sourceImage'], sourceAttachment?: ChatAttachment['sourceAttachment']): Promise<void> => {
    const assertCurrent = (): void => {
      assertEngineSource(epoch)
      if (selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId)
        throw new Error('图片所属任务已切换，请返回原任务后重试。')
    }
    assertCurrent()
    // Unlike the general file picker, an editor needs the real failure receipt
    // so it can keep its canvas open and retain the user's annotations.
    await storeFiles([file], false, { replacePath, sourceImage, sourceAttachment, assertCurrent })
    assertCurrent()
  }, [activeId, epoch, selectedView, source, storeFiles])

  const addProjectMaterial = useCallback(async (
    scope: MaterialScope,
    materialId: string,
    version: number,
    imageIds: readonly string[]
  ): Promise<ChatAttachment[]> => {
    if (!imageIds.length || imageIds.length > MATERIAL_MAX_IMAGES) {
      throw new Error('请选择要加入本轮的素材参考图。')
    }
    if (new Set(imageIds).size !== imageIds.length) {
      throw new Error('同一张素材参考图不能重复加入同一批选择。')
    }
    const taskId = activeId
    if (!taskId) throw new Error('请先进入会话，再选择素材。')
    const assertCurrent = (): SessionTask => {
      assertEngineSource(epoch)
      if (source !== getEngineStorageKey()) throw new Error('引擎或账号已变化，请重新选择素材。')
      if (selectedViewRef.current !== selectedView) throw new Error('会话已切换，未加入素材。')
      if (workspaceSelectionRef.current?.epoch === epoch || workspaceRebindRef.current?.epoch === epoch) {
        throw new Error('正在切换工作区，请稍后再选择素材。')
      }
      const state = getSessionState(source)
      if (state.activeTaskId !== taskId) throw new Error('会话已切换，未加入素材。')
      const currentTask = state.tasks.find(item => item.id === taskId)
      if (!currentTask || currentTask.archived) throw new Error('当前会话已不可用或已归档，未加入素材。')
      const root = currentTask.workspacePath
      if (root !== null && !validSessionWorkspacePath(root)) {
        throw new Error('当前会话工作区无效，未加入素材。')
      }
      const taskIsDefault = root === null || isSessionScratchPath(root)
      if (scope.sessionId !== taskId || scope.source !== epoch || scope.isDefault !== taskIsDefault ||
        (!scope.isDefault && sessionWorkspacePathKey(scope.root) !== sessionWorkspacePathKey(root!)) ||
        scope.projectKey !== materialScopeKey(source, scope.isDefault ? null : sessionWorkspacePathKey(scope.root))) {
        throw new Error('素材所属的工作区或会话已变化，请重新打开素材库。')
      }
      return currentTask
    }
    assertCurrent()
    const remote = isRemoteEngine()
    if (remote && !scope.bindingEpoch) throw new Error('远端引擎未提供工作区绑定版本，请升级远端引擎后重试。')
    uploadCountRef.current += 1
    setUploadCount(count => count + 1)
    try {
      await assertMaterialScope(scope)
      assertCurrent()
      const card = await getMaterialCard(scope, materialId, version)
      assertCurrent()
      if (card.version !== version || card.archived) throw new Error('素材版本已变化或已归档，请重新选择。')
      const images = imageIds.map(id => {
        const found = card.images.find(image => image.id === id)
        if (!found) throw new Error('所选参考图不在当前素材卡版本中。')
        return found
      })
      if (!remote && !scope.isDefault) await allowRoot(scope.root)
      const staged: ChatAttachment[] = []
      const stagedPaths = new Set<string>()
      for (const image of images) {
        assertCurrent()
        const blob = await readMaterialBlob(scope, image)
        assertCurrent()
        const bytes = await blob.arrayBuffer()
        if (bytes.byteLength !== image.size || bytes.byteLength <= 0 || bytes.byteLength > MATERIAL_MAX_FILE_BYTES) {
          throw new Error('素材原件大小与记录不符，未加入草稿。')
        }
        const sha256 = await attachmentSha256(bytes)
        if (sha256 !== image.sha256) throw new Error('素材原件校验失败，未加入草稿。')
        let verifiedSourceImage: ChatAttachment['sourceImage'] | undefined
        if (image.origin && image.origin.sessionId === taskId) {
          try {
            const originBytes = await readResultImage({
              sessionId: taskId,
              runId: image.origin.runId,
              assetId: image.origin.assetId,
              mimeType: image.mime,
              size: image.size,
              sha256: image.sha256
            })
            if (originBytes.byteLength === image.size && await attachmentSha256(Uint8Array.from(originBytes).buffer) === image.sha256) {
              verifiedSourceImage = {
                runId: image.origin.runId,
                assetId: image.origin.assetId
              }
            }
          } catch {
            // Unverifiable origin in this session must never fabricate canvas lineage.
          }
        }
        assertCurrent()
        const data = new Uint8Array(bytes)
        const requestId = crypto.randomUUID()
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (remote) void cancelAttachmentUpload(requestId).catch(() => undefined)
            reject(new Error('素材参考图写入超时，请重试。'))
          }, 120_000)
        })
        const result = await Promise.race([
          remote
            ? uploadAttachment({
                requestId,
                sessionId: taskId,
                workspaceRoot: scope.root,
                bindingEpoch: scope.bindingEpoch,
                fileName: image.name,
                type: image.mime,
                data
              })
            : scope.isDefault
              ? persistScratchAttachment(taskId, image.name, image.mime, data, {
                  expectedRoot: scope.root,
                  ...(scope.bindingEpoch ? { bindingEpoch: scope.bindingEpoch } : {})
                })
              : persistScratchAttachment(taskId, image.name, image.mime, data),
          timeout
        ]).finally(() => clearTimeout(timer))
        assertCurrent()
        if (result.size !== bytes.byteLength) throw new Error('素材参考图写入不完整，未加入草稿。')
        const storedPath = 'relativePath' in result ? result.relativePath : result.path
        const pathKey = sessionWorkspacePathKey(workspaceTransferRelativePath(scope.root, storedPath))
        if (stagedPaths.has(pathKey)) throw new Error('素材参考图路径冲突，未加入草稿。')
        stagedPaths.add(pathKey)
        staged.push({
          attachmentId: crypto.randomUUID(),
          ...(verifiedSourceImage ? { sourceImage: verifiedSourceImage } : {}),
          material: makeMaterialReceipt(scope.projectKey, card, image),
          path: storedPath,
          ...('remoteUploadId' in result ? { remoteUploadId: result.remoteUploadId } : {}),
          name: image.name,
          type: image.mime,
          size: result.size
        })
      }
      await assertMaterialScope(scope)
      assertCurrent()
      // Commit the whole batch atomically so a failed second image never leaves partial attachments.
      updateSessionState(source, previous => {
        const owner = previous.tasks.find(item => item.id === taskId)
        const ownerIsDefault = owner ? owner.workspacePath === null || isSessionScratchPath(owner.workspacePath) : false
        if (previous.activeTaskId !== taskId || !owner || owner.archived ||
          (owner.workspacePath !== null && !validSessionWorkspacePath(owner.workspacePath)) ||
          ownerIsDefault !== scope.isDefault ||
          (!scope.isDefault && sessionWorkspacePathKey(owner.workspacePath!) !== sessionWorkspacePathKey(scope.root))) {
          throw new Error('会话或工作区已变化，未加入素材。')
        }
        const existingKeys = new Set(owner.attachments.map(file =>
          sessionWorkspacePathKey(workspaceTransferRelativePath(scope.root, file.path))
        ))
        for (const key of stagedPaths) {
          if (existingKeys.has(key)) throw new Error('素材参考图路径与现有附件冲突，未加入草稿。')
        }
        return {
          ...previous,
          tasks: previous.tasks.map(item => item.id === taskId
            ? { ...item, attachments: mergeSessionAttachments(item.attachments, staged) }
            : item)
        }
      })
      return staged
    } finally {
      uploadCountRef.current -= 1
      setUploadCount(count => count - 1)
    }
  }, [activeId, epoch, selectedView, source])

  const setCanvasImageEditBase = useCallback(async (load: () => Promise<File>, sourceImage: NonNullable<ChatAttachment['sourceImage']>): Promise<boolean> => {
    const viewIsCurrent = (): boolean => epoch === getEngineSource() && selectedViewRef.current === selectedView &&
      getSessionState(source).activeTaskId === activeId
    if (!activeId || !viewIsCurrent()) return false
    assertTaskNotArchived(source, activeId)
    if (messageActionRef.current || workspaceSelectionRef.current?.epoch === epoch || deletingTaskKeysRef.current.has(`${source}\0${activeId}`))
      throw new Error('当前会话正在切换或处理历史，请稍后再指定底图。')
    const revision = ++imageBaseRevision.current
    if (!imageBaseSelectionRef.current) {
      uploadCountRef.current++
      setUploadCount(count => count + 1)
    }
    imageBaseSelectionRef.current = { view: selectedView, revision }
    setImageBaseSelection(selectedView)
    const ownsSelection = (): boolean => viewIsCurrent() && imageBaseSelectionRef.current?.revision === revision
    const assertCurrent = (): void => {
      if (!ownsSelection()) throw new Error('底图选择已变化，未更新草稿。')
      assertTaskNotArchived(source, activeId)
      if (deletingTaskKeysRef.current.has(`${source}\0${activeId}`)) throw new Error('会话正在删除，未更新底图。')
    }
    try {
      await requireImageFeature('imageEditBase', epoch)
      assertCurrent()
      const file = await load()
      assertCurrent()
      await storeFiles([file], false, { sourceImage, role: 'base', assertCurrent })
      return ownsSelection()
    } catch (error) {
      if (!ownsSelection()) return false
      throw error
    } finally { finishImageBaseSelection(revision) }
  }, [activeId, epoch, source, selectedView, storeFiles, finishImageBaseSelection])

  const clearImageEditBase = useCallback((): void => {
    if (!activeId || epoch !== getEngineSource() || selectedViewRef.current !== selectedView ||
      getSessionState(source).activeTaskId !== activeId || messageActionRef.current) return
    invalidateImageBaseSelection()
    updateSessionState(source, previous => ({ ...previous, tasks: previous.tasks.map(task =>
      task.id !== activeId || task.archived || task.imageEditBase === undefined ? task : { ...task, imageEditBase: undefined }) }))
  }, [activeId, epoch, source, selectedView, invalidateImageBaseSelection])

  const addPastedText = useCallback(async (text: string, textSource: FoldedTextSource = 'paste'): Promise<ChatAttachment> => {
    const [file] = await storeFiles([createPastedTextFile(text, textSource)], true)
    if (!file) throw new Error(textSource === 'note' ? '备忘录未保存，请重试' : '粘贴文本未保存，请重试')
    return file
  }, [storeFiles])

  const importAttachmentsFromSession = useCallback(async (
    sourceSessionId: string | undefined,
    sourceRoot: string | null,
    files: readonly MentionClipboardAttachment[]
  ): Promise<Map<string, ChatAttachment>> => {
    assertEngineSource(epoch)
    if (!files.length) return new Map()
    if (!sourceSessionId) throw new Error('原会话附件已失效，请重新添加。')
    const remote = isRemoteEngine()
    let resolvedRoot = sourceRoot ?? undefined
    let bindingEpoch: string | undefined
    try {
      const context = await sessionWorkspaceContext(sourceSessionId, sourceRoot)
      resolvedRoot = context.root
      bindingEpoch = context.epoch
    } catch (error) {
      if (remote || !sourceRoot) throw error
    }
    assertEngineSource(epoch)
    const clonedFiles: File[] = []
    const sourceIds: string[] = []
    for (const entry of files) {
      assertEngineSource(epoch)
      const relativePath = resolvedRoot ? workspaceTransferRelativePath(resolvedRoot, entry.file.path) : normalizeRelativeDotSegments(entry.file.path)
      const data = await window.aether.engine.readWorkspaceAttachment({
        sessionId: sourceSessionId,
        path: relativePath,
        ...(resolvedRoot ? { workspaceRoot: resolvedRoot } : {}),
        ...(bindingEpoch ? { bindingEpoch } : {}),
        ...(!remote && sourceRoot ? { localWorkspaceHint: sourceRoot } : {}),
        expectedEngine: getExpectedEngine()
      })
      assertEngineSource(epoch)
      const bytes = Uint8Array.from(data)
      clonedFiles.push(new File([bytes], entry.file.name, { type: entry.file.type || 'application/octet-stream' }))
      sourceIds.push(entry.attachmentId)
    }
    const stored = await storeFiles(clonedFiles, true)
    assertEngineSource(epoch)
    const result = new Map<string, ChatAttachment>()
    for (let index = 0; index < sourceIds.length; index += 1) {
      const file = stored[index]
      if (file) result.set(sourceIds[index]!, file)
    }
    return result
  }, [epoch, storeFiles])

  const attachmentsForMentions = useCallback((mentions: readonly Mention[]): ChatAttachment[] => {
    const current = getSessionState(source)
    const task = activeId ? current.tasks.find(item => item.id === activeId) : null
    if (activeId && !task) return []
    return draftAttachments(task?.attachments ?? current.homeAttachments, task?.sources ?? current.homeSources, mentions, task?.imageEditBase)
  }, [source, activeId])

  const inlinePendingFiles = useCallback((insert: (file: ChatAttachment) => boolean): void => {
    if (epoch !== getEngineSource() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId) return
    const current = getSessionState(source)
    const files = (activeId ? current.tasks.find(task => task.id === activeId)?.attachments ?? [] : current.homeAttachments)
      .filter(file => !file.type.startsWith('image/') && file.inlineReference === undefined)
    if (!files.length) return
    const ids = new Set(files.filter(file => insert(file)).map(attachmentIdentity))
    if (!ids.size) return
    const mark = (attachments: ChatAttachment[]): ChatAttachment[] => attachments.map(file =>
      ids.has(attachmentIdentity(file)) ? { ...file, inlineReference: true } : file)
    // Keep receipts after deleting a tag so undo and @ can reselect the same upload.
    updateSessionState(source, previous => activeId
      ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId ? { ...task, attachments: mark(task.attachments) } : task) }
      : { ...previous, homeAttachments: mark(previous.homeAttachments) })
  }, [source, activeId, epoch, selectedView])

  const removeAttachment = useCallback((path: string): void => {
    if (epoch !== getEngineSource() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId) return
    const currentTask = activeId ? getSessionState(source).tasks.find(task => task.id === activeId) : undefined
    const currentRemoved = currentTask?.attachments.find(item => item.path === path)
    if (currentTask?.imageEditBase && currentRemoved && currentTask.imageEditBase.attachmentId === currentRemoved.attachmentId) {
      invalidateImageBaseSelection()
    }
    updateSessionState(source, previous => activeId
      ? { ...previous, tasks: previous.tasks.map(task => {
          if (task.id !== activeId) return task
          const removed = task.attachments.find(item => item.path === path)
          if (!removed) return task
          return { ...task, attachments: task.attachments.filter(item => item.path !== path),
            ...(task.imageEditBase && task.imageEditBase.attachmentId === removed.attachmentId ? { imageEditBase: undefined } : {}) }
        }) }
      : { ...previous, homeAttachments: previous.homeAttachments.filter(item => item.path !== path) })
  }, [source, activeId, epoch, selectedView, invalidateImageBaseSelection])
  const reorderAttachments = useCallback((ids: readonly string[]): void => {
    assertEngineSource(epoch)
    updateSessionState(source, previous => activeId
      ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId
        ? { ...task, attachments: orderAttachments(task.attachments, ids) } : task) }
      : { ...previous, homeAttachments: orderAttachments(previous.homeAttachments, ids) })
  }, [source, activeId, epoch])

  /** Atomically replace composer draft and pending attachment strip while preserving uploaded source records. */
  const replaceComposerDraft = useCallback((next: {
    text: string
    mentions: Mention[]
    attachments: readonly ChatAttachment[]
    imageEditBase?: ImageEditBase | null
    mediaTurnDraft?: MediaTurnDraft
  }): boolean => {
    if (epoch !== getEngineSource() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId) return false
    const currentTask = activeId ? getSessionState(source).tasks.find(task => task.id === activeId) : undefined
    if (activeId && !currentTask) return false
    const prevBase = currentTask?.imageEditBase
    if (prevBase !== next.imageEditBase) invalidateImageBaseSelection()
    updateSessionState(source, previous => activeId
      ? {
          ...previous,
          tasks: previous.tasks.map(task => {
            if (task.id !== activeId) return task
            const sources = mergeSessionAttachments(task.sources, task.attachments, next.attachments)
            return {
              ...task,
              draft: next.text,
              mentions: [...next.mentions],
              attachments: [...next.attachments],
              sources,
              imageEditBase: next.imageEditBase,
              mediaTurnDraft: next.mediaTurnDraft,
              updatedAt: Date.now()
            }
          })
        }
      : {
          ...previous,
          homeDraft: next.text,
          homeMentions: [...next.mentions],
          homeAttachments: [...next.attachments],
          homeSources: mergeSessionAttachments(previous.homeSources, previous.homeAttachments, next.attachments),
          homeMediaTurnDraft: next.mediaTurnDraft
        })
    updateSessionDraft(source, activeId, next.text, [...next.mentions])
    updateSessionMediaTurnDraft(source, activeId, next.mediaTurnDraft)
    return true
  }, [source, activeId, epoch, selectedView, invalidateImageBaseSelection])
  const setAttachmentInline = useCallback((id: string, inlineReference: boolean): void => {
    if (epoch !== getEngineSource() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId) return
    updateSessionState(source, previous => activeId
      ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId
        ? { ...task, attachments: setAttachmentInlineState(task.attachments, id, inlineReference) } : task) }
      : { ...previous, homeAttachments: setAttachmentInlineState(previous.homeAttachments, id, inlineReference) })
  }, [source, activeId, epoch, selectedView])
  const moveAttachmentToStrip = useCallback((file: ChatAttachment, stripIds: readonly string[], target?: { id: string; after: boolean }): void => {
    if (epoch !== getEngineSource() || selectedViewRef.current !== selectedView || getSessionState(source).activeTaskId !== activeId) return
    updateSessionState(source, previous => activeId
      ? { ...previous, tasks: previous.tasks.map(task => task.id === activeId
        ? { ...task, attachments: moveAttachmentIntoStripOrder(task.attachments, file, stripIds, target) } : task) }
      : { ...previous, homeAttachments: moveAttachmentIntoStripOrder(previous.homeAttachments, file, stripIds, target) })
  }, [source, activeId, epoch, selectedView])
  const addReference = useCallback(
    (artifact: SessionArtifact): void => {
      if (workspaceSelectionRef.current?.epoch === epoch || epoch !== getEngineSource()) return
      const latest = getSessionDraft(source, activeId)
      const current = latest.text
      const existing = latest.mentions
      const prefix = `${current}${current ? '\n\n' : ''}针对成果 `
      const mention: Mention = {
        source: 'file',
        origin: 'artifact',
        displayText: artifact.name,
        path: artifact.path,
        textOffset: prefix.length
      }
      const token = mentionToken(mention)
      setDraft(`${prefix}${token}：\n`, [...existing, mention])
    },
    [source, activeId, setDraft, epoch]
  )

  const removeSource = useCallback((path: string): void => {
    if (epoch !== getEngineSource()) return
    // A task reference has a shorter lifetime than the bytes used by its history.
    updateSessionState(source, previous => activeId ? { ...previous, tasks: previous.tasks.map(task =>
      task.id === activeId ? { ...task, sources: task.sources.filter(item => item.path !== path) } : task) }
      : { ...previous, homeSources: previous.homeSources.filter(item => item.path !== path) })
  }, [source, activeId, epoch])

  const addSourceReference = useCallback((attachment: ChatAttachment): void => {
    if (epoch !== getEngineSource() || workspaceSelectionRef.current?.epoch === epoch) return
    const latest = getSessionDraft(source, activeId)
    const prefix = `${latest.text}${latest.text ? '\n\n' : ''}参考资料 `
    const mention: Mention = { source: 'file', origin: 'attachment', displayText: attachment.name, path: attachment.path, attachmentId: attachmentIdentity(attachment), textOffset: prefix.length }
    setDraft(`${prefix}${mentionToken(mention)}：\n`, [...latest.mentions, mention])
  }, [source, activeId, epoch, setDraft])

  const autoArchiveScannedRef = useRef<string>('')
  useEffect(() => {
    const thresholdDays = settings.autoArchiveInactiveDays ?? 0
    if (!engineReady || thresholdDays <= 0) return
    const scanKey = `${epoch}\0${source}\0${thresholdDays}`
    if (autoArchiveScannedRef.current === scanKey) return
    autoArchiveScannedRef.current = scanKey
    const snapshot = getSessionState(source)
    const candidateIds = selectAutoArchiveCandidateIds(snapshot.tasks, snapshot.activeTaskId, thresholdDays)
    if (!candidateIds.length) return
    const candidateSet = new Set(candidateIds)
    const previousMeta = new Map(
      snapshot.tasks
        .filter((item) => candidateSet.has(item.id))
        .map((item) => [item.id, { pinned: item.pinned, updatedAt: item.updatedAt }])
    )
    const archivedAt = Date.now()
    for (const id of candidateIds) sessionViewCache.setArchived(epoch, source, id, true)
    updateSessionState(source, (previous) => ({
      ...previous,
      tasks: previous.tasks.map((item) => {
        const saved = previousMeta.get(item.id)
        if (!saved || item.archived) return item
        return {
          ...item,
          archived: true,
          archivedAt,
          pinned: saved.pinned,
          updatedAt: saved.updatedAt
        }
      })
    }))
    toast.info(`已自动归档 ${candidateIds.length} 条超过 ${thresholdDays} 天未活跃的会话`, {
      durationMs: 8000,
      action: {
        label: '撤销',
        onClick: () => {
          for (const id of candidateIds) sessionViewCache.setArchived(epoch, source, id, false)
          updateSessionState(source, (previous) => ({
            ...previous,
            tasks: previous.tasks.map((item) => {
              const saved = previousMeta.get(item.id)
              if (!saved) return item
              return {
                ...item,
                archived: false,
                archivedAt: undefined,
                pinned: saved.pinned,
                updatedAt: saved.updatedAt
              }
            })
          }))
        }
      }
    })
  }, [engineReady, epoch, source, settings.autoArchiveInactiveDays])

  const archivedTasks = useMemo(() => state.tasks.filter((task) => task.archived === true), [state.tasks])
  const workspaceHistory = useMemo(
    () => sessionWorkspaceChoices(source, state.tasks, activeWorkspacePath),
    [source, state.tasks, activeWorkspacePath]
  )
  const commandJobs = useMemo(() => {
    if (!(restored || previewReady) || !activeId) return EMPTY_COMMAND_JOBS
    const filtered = chat.commandJobs.filter(job => job.sessionId === activeId)
    return filtered.length ? filtered : EMPTY_COMMAND_JOBS
  }, [restored, previewReady, activeId, chat.commandJobs])
  const deletingTaskIds = useMemo(() => {
    if (!deletingTaskKeys.size) return EMPTY_STRING_SET
    const ids = state.tasks.filter(task => deletingTaskKeys.has(`${source}\0${task.id}`)).map(task => task.id)
    return ids.length ? new Set(ids) : EMPTY_STRING_SET
  }, [state.tasks, deletingTaskKeys, source])
  const consumeDraftResources = useCallback(
    (draft: ResourceDraft, sentSelection: Partial<ResourceBindings>) => updateDraftResources(draft, false, sentSelection),
    [updateDraftResources]
  )
  const restoreDraftResources = useCallback(
    (draft: ResourceDraft) => updateDraftResources(draft, true),
    [updateDraftResources]
  )
  const setNextQueueModel = useCallback((value: string): void => {
    if (!activeId || !isCurrentMediaScope() || preparing) return
    const catalog = getModelState()
    const selected = resolveCatalogModel(catalog, value)
    const draft = getSessionDraft(source, activeId).mediaTurnDraft
    rememberDraftMediaDelegates(currentMediaScopeKey, draft)
    const primary = selected.model ?? (!value ? resolveCatalogModel(catalog, defaultModelId).model : undefined)
    updateSessionMediaTurnDraft(source, activeId, retainMediaTurnPrimary(draft, primary,
      selected.model?.modelKind === 'image' ? selected.model.id : undefined))
    mediaModelRevision.current++
    setNextModel({ source, epoch, taskId: activeId, modelId: selected.value || value,
      ...imageRequestRequirement(selected.model) })
  }, [activeId, currentMediaScopeKey, defaultModelId, epoch, isCurrentMediaScope, preparing, rememberDraftMediaDelegates, source])
  const editMediaTurnParameter = useCallback((slot: MediaTurnSlot, connectionId: string, field: MediaTurnField, value: string, queueIntent: boolean): boolean => {
    if (!isCurrentMediaScope() || preparing) return false
    const before = getSessionDraft(source, activeId).mediaTurnDraft
    const catalog = getModelState()
    const primary = (queueIntent ? nextModelForView?.modelId ?? resolvedModelId : resolvedModelId) || defaultModelId
    const selections = restoreMediaTurnDelegates(mediaSelectionsRef.current.get(currentMediaScopeKey), before)
    const choices = selectedMediaTurnModels(catalog, primary, queueIntent ? nextQueueImageModelChoice : explicitImageModelId, selections)
    if (choices[slot]?.id !== connectionId) return false
    const next = editMediaTurnDraft(before, slot, connectionId, field, value)
    if (next === before) return false
    rememberDraftMediaDelegates(currentMediaScopeKey, before)
    updateSessionMediaTurnDraft(source, activeId, next)
    return true
  }, [activeId, currentMediaScopeKey, defaultModelId, explicitImageModelId, isCurrentMediaScope, nextQueueImageModelChoice,
    nextModelForView?.modelId, preparing, rememberDraftMediaDelegates, resolvedModelId, source])
  const clearMediaTurnParameters = useCallback((): boolean => {
    if (!isCurrentMediaScope() || preparing) return false
    const draft = getSessionDraft(source, activeId).mediaTurnDraft
    if (!draft) return false
    rememberDraftMediaDelegates(currentMediaScopeKey, draft)
    updateSessionMediaTurnDraft(source, activeId, undefined)
    return true
  }, [activeId, currentMediaScopeKey, isCurrentMediaScope, preparing, rememberDraftMediaDelegates, source])
  const loadArchive = useCallback(
    (action: ArchivePageAction = 'older') => activeId ? chat.loadArchive(activeId, action) : Promise.resolve(),
    [activeId, chat.loadArchive]
  )
  const loadDisplayTurn = useCallback(
    (userMessageId?: string, options?: DisplayReadOptions) => activeId ? chat.loadDisplayTurn(activeId, userMessageId, options) : Promise.resolve(false),
    [activeId, chat.loadDisplayTurn]
  )
  const clearError = useCallback(() => setError(null), [])
  const retryHistory = useCallback(() => {
    if (activeId) sessionViewCache.invalidate(epoch, source, activeId)
    triggerForceHistory()
  }, [activeId, epoch, source, triggerForceHistory])

  return {
    draftSource: source,
    tasks: state.tasks,
    archivedTasks,
    activeTask,
    get homeDraft() { return getSessionDraft(source, null).text },
    get draft() { return getSessionDraft(source, activeId).text },
    attachments: activeTask?.attachments ?? state.homeAttachments,
    messages,
    sources: activeTask?.sources ?? state.homeSources,
    workspacePath: activeWorkspacePath,
    agentId,
    agentIdentity,
    agentLocked,
    workspaceLocked,
    workspaceHistory,
    workspaceSelectionBusy,
    workspaceSelectionReason,
    get mentions() { return getSessionDraft(source, activeId).mentions },
    utilityModel: settings.utilityModelId,
    resources,
    retryToolkitSelection,
    editDraft,
    consumeDraftResources,
    restoreDraftResources,
    preparePluginTask,
    securitySessionId,
    thinkingMode,
    thinkingModeForModel,
    setThinkingMode,
    modelId,
    pickerModelId: resolvedModelId,
    explicitImageModelId,
    defaultModelId,
    defaultModelSource: followsEngineDefault ? undefined : settings.lastModelId ? '客户端默认' : agentIdentity.model ? 'Agent 配置' : undefined,
    mediaDelegates,
    setMediaDelegate,
    editMediaTurnParameter,
    clearMediaTurnParameters,
    mediaScopeKey: currentMediaScopeKey,
    models,
    commandJobs,
    // Match the transcript scope before showing lifetime totals from useChat.
    sessionUsage: restored || previewReady ? chat.sessionUsage : null,
    usageSyncNotice: restored ? chat.usageSyncNotice : null,
    publishedRecovery: chat.publishedRecovery?.source === epoch && chat.publishedRecovery.sessionId === activeId ? chat.publishedRecovery : null,
    publishedFixedChildren: (restored || previewReady) && chat.publishedFixedChildren,
    cancelPublishedRecovery: chat.cancelPublishedRecovery,
    loadPublishedBody: chat.loadPublishedBody,
    retryPublishedRecovery: chat.retryPublishedRecovery,
    nextTurnQueue,
    restartPending,
    enqueueNextTurn,
    enqueueStashedDraft,
    nextQueueModelId: nextModelForView?.modelId ?? resolvedModelId,
    nextQueueImageModelChoice,
    setNextQueueModel,
    workspaceRunId,
    currentRun,
    contextCompaction: restored && chat.sessionModel?.source === epoch && chat.sessionModel.sessionId === activeId ? chat.sessionModel.compaction : undefined,
    todos: restored ? chat.todos : EMPTY_TODOS,
    assignTodos: restored ? chat.assignTodos : EMPTY_ASSIGN_TODOS,
    pendingMcpElicitations: restored ? chat.pendingMcpElicitations : EMPTY_MCP_ELICITATIONS,
    mcpEventState: restored ? chat.mcpEventState : EMPTY_MCP_EVENT_STATE,
    dismissMcpNotice: chat.dismissMcpNotice,
    respondMcpElicitation: chat.respondMcpElicitation,
    artifacts,
    pending,
    assertPendingResponse,
    waitForSourceChange: chat.waitForSourceChange,
    streaming,
    pendingInitialStart: preparing,
    suppressInitialDraft: Boolean(activeId && launchingDraft?.source === source && launchingDraft.epoch === epoch && launchingDraft.id === activeId),
    launching: Boolean(engineReady && !error && !chat.historyError && activeId && pendingStart.current?.source === source && pendingStart.current.id === activeId),
    remote: isRemoteEngine(),
    ready: engineReady,
    modelReady: !activeId || sessionModelReady,
    loading: Boolean(activeId && engineReady && !restored && !previewReady),
    reconciling: Boolean(activeId && restored && chat.reconciling),
    preserveConversationOnSwitch,
    historyReady: !activeId || (restored && isHistoryReady(activeId)),
    historyRecovery: activeId && chat.connection.scope?.source === epoch && chat.connection.scope.sessionId === activeId
      ? chat.connection : null,
    recoveryNotice: activeId && chat.sessionModel?.source === epoch && chat.sessionModel.sessionId === activeId ? chat.recoveryNotice : null,
    dismissRecoveryNotice: chat.dismissRecoveryNotice,
    historyCompacted: restored && chat.historyCompacted,
    archiveRemaining: restored ? chat.archiveRemaining : null,
    archivePage: restored ? chat.archivePage : null,
    archiveLoading: restored && chat.archiveLoading,
    archiveError: restored ? chat.archiveError : null,
    loadArchive,
    displayTurns: restored ? chat.displayTurns : null,
    displayLoadedTurnIds: restored ? chat.displayLoadedTurnIds : EMPTY_STRING_ARRAY,
    displayHistoryLoading: restored && chat.displayHistoryLoading,
    displayHistoryError: restored ? chat.displayHistoryError : null,
    displayHistoryCompleteness: restored ? chat.displayHistoryCompleteness : null,
    loadDisplayTurn,
    retainDisplayViewport: chat.retainDisplayViewport,
    pendingUploads,
    retryUpload: (id: string) => { if (pendingUploads.some(item => item.id === id)) void uploads.retry(id, runUpload) },
    removeUpload: uploads.remove,
    uploading: uploadCount > 0,
    canWaitForUploads: engineReady && !otherUploads && !streaming && !restartPending && !(activeTask && hasSessionWork(activeTask.id)) && !pending.length && !workspaceSelection,
    imageEditBasePending: imageBaseSelection === selectedView,
    error: error ?? (activeId ? chat.historyError : null),
    actionError: error,
    historyError: activeId ? chat.historyError : null,
    createTask,
    createProjectTask,
    createWorkspaceTask,
    forkSessionFromReply,
    forking,
    forkIndex,
    selectTask,
    showHome,
    setDraft,
    draftFocusRequest,
    editSettledTurn,
    prepareCanvasImageDraft,
    userMessageAction,
    messageActionBusy: restartPending || messageAction?.source === source && messageAction.taskId === activeId,
    send,
    sendFollowUpRecommendation,
    fillRecommendationDraft,
    stop,
    stopping: Boolean(activeId && stoppingTaskIds.has(activeId)) || Boolean(restored && chat.stopping),
    stopTask,
    renameTask,
    setTaskPinned,
    setTaskUnread,
    setTaskLabelColor,
    archiveTask,
    deleteTask,
    deletingTaskIds,
    continueTask,
    exportTask,
    respond,
    chooseWorkspace,
    clearWorkspace,
    selectWorkspace,
    moveTaskWorkspace,
    addFiles,
    addImage,
    addProjectMaterial,
    setCanvasImageEditBase,
    clearImageEditBase,
    addPastedText,
    importAttachmentsFromSession,
    attachmentsForMentions,
    inlinePendingFiles,
    addMentions,
    addWorkspaceReferences,
    addConversationReference,
    removeAttachment,
    reorderAttachments,
    replaceComposerDraft,
    setAttachmentInline,
    moveAttachmentToStrip,
    removeSource,
    addSourceReference,
    setModel,
    setAgent,
    continueSubagent,
    setResource,
    removeResource,
    addReference,
    clearError,
    retryHistory,
    restartFailedTask
  }
}
