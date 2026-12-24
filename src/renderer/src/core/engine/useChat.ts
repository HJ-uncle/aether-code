import type { CommandJobSnapshot } from '@shared/command-job'
import { attachCommandJobs } from './command-job-state'
import { subscribeCommandJobs, getCommandJobs, ingestCommandJob, refreshCommandJobs, activateCommandSession, deactivateCommandSession } from './command-job-store'
import type { SubagentRun, SubagentDiscoveryRef } from '@shared/subagent'
import { normalizeRootRunCompaction, normalizeRootRunRequestConfig, type RootRun, type RootRunCompaction, type RootRunRequestConfig } from '@shared/root-run'
import { applyRootRun, finishTransport, mergeRootRun, normalizeRootRun } from './root-run-state'
import { applyToolResult, normalizeTool, type EngineHistoryRow } from './chat-history'
import { hasAgentCatalogueChange, notifyAgentCatalogueChanged } from './agent-catalogue'
import { resourceCatalogueChange, notifyResourceCatalogueChanged } from './resource-catalogue'
import { mergeFileChanges } from './tool-file-changes'
import type { ToolGuardianReviewState } from './security'
import { requestSessionPreviews } from '../workbench/preview-request'
export { extractText } from './chat-history'
import { attachSubagentRuns, applySubagentDeletions } from './subagent-state'
import { pushToast, toast } from '../toast'
import { errorSummary } from '../errors/localized-error'
import { ingestSubagentEventResult, ingestSubagentRun, ingestSubagentRunResult, getSubagentRuns, getSubagentRunSnapshot, isUtilitySubagentAggregatorActive, refreshSubagentRun, refreshSubagentRuns, subscribeSubagents, subscribeSubagentDeletions, hasActiveSubagents } from './subagent-store'
import type { SubagentRun as SubagentRunRecord } from '@shared/subagent'

function shouldRefreshCommandJobsForSubagentEvent(
  rawEvent: Record<string, unknown> | null,
  previousStatus: SubagentRunRecord['status'] | undefined,
  nextRun: SubagentRunRecord
): boolean {
  if (previousStatus !== nextRun.status) return true
  const kind =
    typeof rawEvent?.kind === 'string'
      ? rawEvent.kind
      : typeof rawEvent?.type === 'string'
        ? rawEvent.type
        : ''
  if (
    kind === 'snapshot' ||
    kind === 'run_completed' ||
    kind === 'run_failed' ||
    kind === 'run_cancelled'
  ) {
    return true
  }
  const tool = (rawEvent?.toolUpsert ?? rawEvent?.tool) as { name?: unknown } | undefined
  const toolName = typeof tool?.name === 'string' ? tool.name.toLowerCase() : ''
  return (
    toolName.includes('cmd') ||
    toolName.includes('command') ||
    toolName.includes('terminal') ||
    toolName.includes('shell') ||
    toolName.includes('bash')
  )
}
import { invalidateHistoryRuntimeCache } from './history-runtime-cache'
import {
  type CachedViewOptions,
  shouldSkipCachedView,
  buildVersionFingerprint,
  fingerprintMatchesActivity,
  fingerprintMatchesStatus,
  sessionViewCache
} from './session-view-cache'
import type { SessionTaskActivity } from '@renderer/features/sessions/state'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createSessionUsageAnchor, sessionUsageTotal, type SessionUsageAnchor } from '@renderer/features/conversation/shared/session-usage'
import type { UsageTotal } from '@renderer/features/conversation/shared/usage'
import { commandOutputDeltaKey, mergeCommandOutputDelta, reducePayload } from './chat-payload'
import { restoreChatSnapshot, type ChatRecoverySnapshot } from './chat-recovery'
import { SessionTurnTodoLedger, sessionTodoToolOwners } from '@renderer/features/conversation/turn-todos'
import { inspectStreamCursor, parseEngineStreamCursor } from '@shared/stream-event'
import type { McpElicitationWireEvent } from '@shared/ipc'
import {
  EMPTY_MCP_EVENT_STATE,
  cleanupMcpElicitationsOnStreamEnd,
  reduceMcpElicitations,
  reduceMcpServerEvent,
  removeMcpElicitation,
  type McpEventState
} from './mcp-elicitation-state'
import { snapshotRecoveryNotice, streamRecoveryNoticeText, type StreamRecoveryNotice } from './stream-recovery-notice'
import { preparePublishedSnapshot } from './published-snapshot-client'
import { createPublishedHydrationBuffer } from './published-hydration-buffer'
import { advancePublishedChild, parsePublishedUsage } from './published-child-recovery'
import { createPublishedUsageRefresh, publishedUsageOwner, type PublishedUsageScope } from './published-usage-refresh'
import { createPublishedRecoveryControl, PublishedRecoveryCancelledError, type PublishedRecoveryProgress } from './published-recovery-control'
import { createRecoveryLoop, createRecoverySingleFlight, durableCancelBody, recoverSnapshot, recoveryFailure, reducedEventCursor,
  sameRecoveryScope, type RecoveryLease, type RecoveryOutcome, type RecoveryRestoreResult, type RecoveryScope, type RecoveryState } from './chat-recovery-loop'
import type { EngineCommandOutputDelta, EngineFileChange, EngineTodo, StreamEvent } from '@shared/ipc'
import * as engine from './client'
import { assertEngineSource, getEngineSource, getEngineStorageKey, isEngineReady, isRemoteEngine, subscribeEngineSource } from './source'
import { getRevertReport, revertConversationFrom, subscribeReverts } from './change-revert'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import {
  buildToolResponse,
  normalizeRunPending,
  normalizePending,
  normalizeSourceChangeWaitStatus,
  type PendingInteraction
} from './pending'
import { hasBlockingPendingStream, transitionWaitingStream } from './pending-response-guard'
import { patchSessionMeta } from '@renderer/features/history/session-meta'
import type { MemoryScope } from './memory'
import { ARCHIVE_PAGE_SIZE, loadArchiveWindow, archiveDisplayHistory, type ArchiveWindow, type ArchivePageAction, type ArchivePageInfo } from './archive-pages'
import { createIdleRootDiscovery, latestKnownRootRun } from './idle-root-discovery'
import { createHistoryMutationGuard } from './history-mutation'
import { boundDisplayHistoryBodies, snapshotDisplayCache, mergeDisplayHistory, removeDisplayHistoryTurns, type DisplayHistoryCache, type DisplayHistoryCompleteness, type DisplayHistoryPage, type DisplayHistoryTurn } from './display-history'
import { DisplayHistoryUnsupportedError, loadCompleteDisplayHistory } from './complete-display-history'
import { DisplayHistoryReadScheduler } from './display-history-read-scheduler'
import { isRootFollowupFor, normalizeRootFollowupMessage, type RootFollowupMessage } from './root-followup-message'
import { applyProjectedFinalResult } from './final-result'
import { applyProjectedUserMessage, applyProjectedAssistantSegment, bindProjectedAssistantId, applyProjectedUsage } from './chat-timeline'
import { ChatRequestRejectedError, dispatchChatRequest } from './chat-send-request'
import { requireImageProtocol, requireImageFeature, requireMediaTurnOverrides } from './model-settings-request'
import { imageEditBaseForChat, type ImageEditBase } from '@shared/model-kind'
import { createStreamBatchScheduler, STREAM_BATCH_MAX_WAIT_MS, type StreamBatchScheduler } from './stream-batch-scheduler'
import { acknowledgeSteer, clearSessionSteers } from './steer-queue'
// ==================== 模型 ====================

export interface ToolActivity {
  planStepId?: string
  deferredBody?: { sessionId: string; messageId: string; bytes: number }
  id: string
  name: string
  args: string
  result: string
  state: 'running' | 'done' | 'error' | 'unknown' | 'cancelled' | 'waiting' | 'interrupted'
  durationMs?: number
  finishedAt?: number
  metadata?: Record<string, unknown>
  error?: string
  subagent?: SubagentRun
  /** Unloaded exact published reference; never a latest/complete run. */
  subagentRef?: import('@shared/published-child').PublishedChildReference
  /** A trusted lifecycle deletion prevents an older resident projection from reviving this dispatch. */
  subagentDeletion?: SubagentDiscoveryRef
  commandJob?: CommandJobSnapshot
  /** 纯内存瞬态字段：运行中命令工具的实时输出预览（不落库，工具结束时清空） */
  liveOutput?: string
  liveOutputTruncated?: boolean
  liveOutputDroppedBytes?: number
  liveOutputPty?: boolean
  /** Guardian 实时安全评估状态（started 评估中 / completed 放行或升级人工确认） */
  guardianReview?: ToolGuardianReviewState
  /**
   * 该调用由交互卡片（提问 / 安全授权）代表，不再单独渲染工具条目。
   *
   * ask_user 会同时下发工具帧与提问帧，两者是同一件事；而且它永远等不到
   * tool_end（引擎发出提问帧后即挂起等应答），不隐藏就会留下一个「执行中」
   * 且展示原始 args JSON 的残留卡片。
   */
  hidden?: boolean
  /** 引擎下发的文件改动记录（write_file/delete_file 后），供 diff 卡片渲染 */
  change?: EngineFileChange
  changes?: EngineFileChange[]
  /** 工具开始执行的时间戳（ms，本机时钟），子代理卡片运行中耗时跳动用 */
  startedAt?: number
}

/**
 * 时间线条目：记录本轮各类输出（思考 / 正文 / 工具调用 / 交互）的**真实发生顺序**。
 *
 * content/thinking/tools 三个扁平字段为了渲染与导出分别聚合了全文，
 * 但把「先想一段 → 调个工具 → 再想一段」的穿插顺序丢掉了。
 * SSE 帧本身是严格按发生顺序到达的，这里顺手记下顺序，渲染层据此穿插排布。
 */
export type TimelineItem =
  | { kind: 'thinking'; text: string }
  | { kind: 'content'; text: string }
  | { kind: 'tool'; id: string }
  | { kind: 'interaction' }

export interface ChatMessage {
  processWindow?: EngineHistoryRow['processWindow']
  /** Search returns physical text rows; playback can merge them into one reply. */
  historyTextRows?: { id: string; start: number }[]
  finalResult?: import('@shared/final-result').FinalResult
  publishedChildFence?: import('@shared/published-child').PublishedChildFence
  runId?: string
  attemptId?: string
  run?: RootRun
  interactions?: PendingInteraction[]
  id: string
  clientMessageId?: string
  role: 'user' | 'assistant'
  capacityRetry?: 1 | 2 | 3
  rootFollowup?: RootFollowupMessage
  content: string
  thinking: string
  /** Display history may omit large user/assistant content until the turn is visible. */
  deferredContent?: { sessionId: string; messageIds: string[]; bytes: number }
  /** Display history may omit large reasoning until the user opens the process. */
  deferredReasoning?: { sessionId: string; messageIds: string[]; bytes: number }
  /** 工具调用列表（按发生顺序） */
  tools: ToolActivity[]
  /** 本轮通过 fileChange 事件汇总的文件变更（流式期间实时追加） */
  fileChanges?: EngineFileChange[]
  /** 输出时间线（流式期间精确保序；历史回放为近似顺序） */
  items: TimelineItem[]
  status: 'streaming' | 'done' | 'error' | 'aborted' | 'waiting' | 'interrupted'
  error?: string
  usage?: unknown
  createdAt: number
  /**
   * 等待用户应答的交互（提问 / 安全授权）。
   *
   * 引擎发出该帧后会**挂起当前流**等待应答 —— 不是断连。
   * 不渲染它会让用户看到"卡在某个工具执行中"。
   */
  pending?: PendingInteraction
  /** 已提交的应答值，用于回显并禁用按钮 */
  answered?: string
  /** 本轮开始时间（首次收到该帧时打点），用于计算「使用时间」 */
  startedAt?: number
  /** 本轮结束时间（done/error/aborted 时打点）；缺失表示仍在进行中 */
  endedAt?: number
  /** 用户消息携带的附件（仅 role=user），用于气泡内展示附件条 */
  attachments?: ChatAttachment[]
  imageEditBase?: ImageEditBase | null
  /** 产生该条消息的模型 id（仅 assistant）；回放历史时由引擎给出 */
  modelId?: string
  /** Model owning the latest input snapshot; a model-only frame can announce the next model independently. */
  contextModelId?: string
  /** Source of the latest input snapshot, independent of output usage estimates. */
  contextUsageEstimated?: boolean
  /** 所属轮次 id（引擎 conversations 表的 conversation_id）；历史回放合并同轮 assistant 行用 */
  conversationId?: string
  /** Authenticated peer delivery origin for child transcript user rows. */
  childSenderId?: string
  planStepId?: string
  collaborationOrigin?: import('./peer-delivery-origin').PeerDeliveryOrigin
  /** A supplied attachment could not be displayed; the message itself remains. */
  attachmentUnavailable?: boolean
}

/**
 * 一条已上传到工作区的附件。
 *
 * `path` 是相对工作区根的路径 —— 引擎的 `/workspace` 白名单只认工作区内的路径，
 * 所以渲染层先把字节落盘到工作区，再把相对路径交给引擎读回。
 */
export interface ChatAttachment {
  material?: import('@shared/project-material-contract').MaterialReceipt
  sourceImage?: import('@shared/final-result').ImageAssetLocator
  /** Canonical published attachment identity when reusing an existing session image across turns. */
  sourceAttachment?: import('@shared/final-result').ImageSourceAttachment
  /** Stable identity across edits, queue staging and history replay. */
  attachmentId?: string
  /** Label frozen for the submitted turn; never renumber a historical message. */
  referenceLabel?: string
  /** Draft receipt retained for undo; only an inline mention selects it for sending. */
  inlineReference?: boolean
  /** 相对工作区根的路径（引擎 attachments[].name 用的就是它） */
  path: string
  /** 远端上传后由主进程分配的 opaque 引用；本地附件不设置。 */
  remoteUploadId?: string
  /** 原始文件名（界面展示用） */
  name: string
  /** MIME，仅作提示 */
  type: string
  size: number
  /** 文件内容 SHA-256（64 位小写十六进制），仅用于客户端去重，不透传给远端引擎。 */
  sha256?: string
}

/** 排队中的一条待发消息（流式进行中入队，回合结束后按序/合并发出） */
export interface QueuedMessage {
  id: string
  text: string
  attachments: ChatAttachment[]
  phase?: 'pending' | 'dispatching' | 'admission-unknown' | 'accepted' | 'terminal'
  reason?: string
}

/** 队列发送模式：serial 按序逐条 / batch 合并成一条；localStorage 持久化 */
export type QueueSendMode = 'serial' | 'batch'


export interface SendOptions {
  sessionId: string
  /** Authored chips for durable queue editing; the direct wire message is already serialized. */
  queueDraft?: import('@shared/next-turn-queue').NextTurnQueueEnvelope['draft']
  agentId?: string
  collaborators?: import('@shared/subagent').AgentCollaborator[]
  model?: string
  /** Exact imported gateway configuration; legacy model selections never use it. */
  modelRef?: string
  /** An explicit image selection must not fall back to text when the catalog changes. */
  requiredModelKind?: 'image'
  requiredImageHostModel?: string
  /** Independent tool connections; leave the conversation model untouched. */
  imageGenerationModelRef?: string
  videoGenerationModelRef?: string
  audioTtsModelRef?: string
  audioTranscriptionModelRef?: string
  audioMusicModelRef?: string
  mediaTurnOverrides?: import('@shared/media-turn-overrides-contract').MediaTurnOverrides
  /** Frozen V1 route; selection UI and generation are enabled only by later stages. */
  directMedia?: import('@shared/direct-media-contract').DirectMediaRequest
  imageEditBase?: ImageEditBase
  /** Knowledge-base IDs selected for this session; an empty array explicitly disables RAG. */
  knowledgeBases?: string[]
  /** Skill IDs explicitly selected from the composer resource menu. */
  skills?: string[]
  /** MCP server IDs explicitly selected from the composer resource menu. */
  mcpServers?: string[]
  /** Explicit session capability selection; [] removes previously enabled toolkits. */
  toolkits?: string[]
  /**
   * 绑定的工作区路径。
   *
   * 引擎以 workspacePaths[0] 作为主工作区（Agent 相对路径的基准），
   * 沙箱目录退为兜底 —— 因此把用户打开的文件夹放在首位传进来，
   * Agent 的 write_file 等工具才会真正作用于同一份代码。
   * 注意只有 /chat 会读取该字段，且每轮都必须带上，丢了就会切回沙箱目录。
   */
  workspacePaths?: string[]
  /** Canonical session binding returned by the Engine workspace contract. */
  workspaceRoot?: string
  workspaceBindingEpoch?: string
  /** 本轮要随消息发给引擎的附件（图片走视觉/OCR，文本走 smart_read） */
  attachments?: ChatAttachment[]
  /**
   * 思考档位：任意合法 effort 字符串（如 minimal / low / medium / high / xhigh 或自定义值）显式下发引擎；
   * false 强制关闭思考；true 强制开启思考；undefined 遵循所选模型的默认思考配置。
   */
  thinkingMode?: string | boolean
  /** 子代理专用模型（空/undefined = 跟随主模型）；来自设置「按用途指派」 */
  subagentModel?: string
  /** 轻任务专用模型（图片理解等旁路调用）；来自设置「按用途指派」 */
  utilityModel?: string
  /**
   * 已由会话设置确认的长期记忆范围。缺省时由引擎兼容旧客户端并自行决定；
   * Aether UI 会在设置尚未确认时显式发送 off，避免误把旧会话升级成全局记忆。
   */
  memoryScope?: MemoryScope
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

// ==================== Hook ====================

export interface ChatSendAdmission {
  run: RootRun
  firstTurn: boolean
}

type OnChatSendAdmitted = (admission: ChatSendAdmission) => void

export interface ChatSessionModelContext {
  source: number
  sessionId: string
  modelId?: string
  runId?: string
  requestConfig?: RootRunRequestConfig
  compaction?: RootRunCompaction
}

export interface DisplayReadOptions {
  complete?: boolean
  background?: boolean
  fullBodies?: boolean
  processPage?: number | 'summary'
  signal?: AbortSignal
  selectedTurnIds?: ReadonlySet<string>
  /** An export reads a consistent transcript without replacing the reader's page. */
  onTranscript?: (messages: ChatMessage[], turns: DisplayHistoryTurn[], loaded: string[]) => void
}

const DISPLAY_HISTORY_COMMIT_DELAY_MS = 32

export function useChat(options: {
  commandOwner?: 'work'
} = {}): {
  messages: ChatMessage[]
  /** Authoritative lifetime billing plus only usage added after the current snapshot. */
  sessionUsage: UsageTotal
  usageSyncNotice: string | null
  publishedRecovery: PublishedRecoveryProgress | null
  publishedFixedChildren: boolean
  cancelPublishedRecovery: () => void
  loadPublishedBody: () => void
  retryPublishedRecovery: () => void
  commandJobs: CommandJobSnapshot[]
  sessionModel: ChatSessionModelContext | null
  streaming: boolean
  stopping: boolean
  stopError: string | null
  dismissStopError: () => void
  /** Transport recovery is independent of the durable execution outcome. */
  connection: RecoveryState
  historyError: string | null
  /** A bounded, user-visible notice when the live cursor needs a snapshot replay. */
  recoveryNotice: string | null
  dismissRecoveryNotice: () => void
  isHistoryReady: (sessionId: string) => boolean
  /** The compact snapshot omitted older JSONL rows that can be loaded on demand. */
  historyCompacted: boolean
  forkOrigin: ChatRecoverySnapshot['forkOrigin'] | null
  archiveRemaining: number | null
  archivePage: ArchivePageInfo | null
  archiveLoading: boolean
  archiveError: string | null
  /** Expand the explicit transcript archive into the visible chat timeline. */
  loadArchive: (sessionId: string, action?: ArchivePageAction) => Promise<void>
  displayTurns: DisplayHistoryTurn[] | null
  displayLoadedTurnIds: string[]
  displayHistoryLoading: boolean
  displayHistoryError: string | null
  displayHistoryCompleteness: DisplayHistoryCompleteness | null
  retainDisplayViewport: (sessionId: string, ids: string[]) => void
  loadDisplayTurn: (sessionId: string, userMessageId?: string, options?: DisplayReadOptions) => Promise<boolean>
  /** 会话待办清单（引擎 todo 工具维护，随 \x00__todo__ 帧整表下发） */
  todos: EngineTodo[]
  assignTodos: (groups: readonly { id: string; identity?: string; owners?: readonly string[] }[]) => Map<string, EngineTodo[]>
  /** 当前会话活跃的 MCP Elicitation 结构化表单请求 */
  pendingMcpElicitations: McpElicitationWireEvent[]
  /** 当前会话最近的 MCP 进度与变更通知状态 */
  mcpEventState: McpEventState
  dismissMcpNotice: () => void
  respondMcpElicitation: (
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ) => Promise<{ ok: boolean; code?: number; message?: string }>
  /** onAdmitted releases the composer; the returned promise still owns the full stream. */
  send: (text: string, options: SendOptions, onAdmitted?: OnChatSendAdmitted) => Promise<void>
  /** Exact selected-session admission gate, including synchronous dispatch and recovery. */
  hasSessionWork: (sessionId?: string | null) => boolean
  /**
   * 从引擎回放指定会话的历史消息（启动 / 会话切换时调用）。
   *
   * 引擎的 conversations 表本来就是 AI 上下文的来源，这里只是把同一份数据
   * 以消息列表的形式还原到界面 —— 不引入新的持久化，也就不会出现两边不一致。
   */
  loadHistory: (sessionId: string) => Promise<void>
  /** 应答提问/授权；会以 toolResponse 续跑同一条会话 */
  respond: (
    requestId: string,
    values: string[],
    options: Pick<SendOptions, 'sessionId' | 'model' | 'workspacePaths' | 'workspaceRoot' | 'workspaceBindingEpoch'> &
      Partial<Pick<SendOptions, 'thinkingMode' | 'subagentModel' | 'utilityModel'>>
  ) => Promise<void>
  /** Recheck the selected durable request before a related UI side effect. */
  assertPendingResponse: (requestId: string, sessionId: string, runId: string) => void
  /** Read the authoritative source guard state before automatic recheck. */
  waitForSourceChange: (input: { sessionId: string; runId: string; requestId: string }) => Promise<import('./pending').SourceChangeWaitStatus>
  abort: () => Promise<void>
  /** 清空当前会话；传入 sessionId 时同步删除引擎侧历史；失败时抛错且不清理界面 */
  clear: (sessionId?: string) => Promise<void>
  /** 删除一整轮对话（引擎侧 + 界面） */
  deleteTurn: (sessionId: string, message: ChatMessage, onHistoryChanged?: () => void, onBeforeLocalRemove?: () => Promise<void>) => Promise<void>
  /** 从某条用户消息处截断重发（重新发送 / 重新生成共用） */
  retryFrom: (
    userMessage: ChatMessage,
    options: SendOptions,
    onHistoryChanged?: () => void,
    prepareRetry?: (row: EngineHistoryRow) => Promise<{ text: string; options: SendOptions }>
  ) => Promise<void>
  /** 删除该用户消息及后续历史，保留文件，不自动重发。 */
  truncateFrom: (sessionId: string, userMessage: ChatMessage, onHistoryChanged?: () => void) => Promise<void>
  /** 消息级回退：恢复该消息之后的所有文件改动（含 kept）并截断对话，不自动重发 */
  revertFrom: (sessionId: string, userMessage: ChatMessage, onHistoryChanged?: () => void) => Promise<boolean>
  /** 合并发送：把排队中的消息与本条合并成一条立即发出（流中时合并全部队列） */
  mergeAndSend: (text: string, options: SendOptions) => Promise<void>
  /** 当前排队中的消息（供队列托盘渲染） */
  queue: QueuedMessage[]
  /** 从队列移除一条 */
  removeQueued: (id: string) => Promise<void>
  /** 清空队列（不影响正在跑的回合） */
  clearQueue: () => Promise<void>
  /** 编辑队列中一条消息的正文与附件 */
  updateQueued: (id: string, text: string, attachments: ChatAttachment[]) => Promise<void>
  /** 拖拽排序：把 fromIndex 的消息挪到 toIndex */
  moveQueued: (fromIndex: number, toIndex: number) => Promise<void>
  /** 手动发出队列：空闲时按当前模式（serial 发队首 / batch 合并全部）立即发送 */
  flushQueue: () => Promise<void>
  mergeQueued: () => Promise<void>
  queueState: { ready: boolean; saving: boolean; paused: boolean; unknown: boolean; error: string | null }
  pauseQueue: () => Promise<void>
  reconcileQueue: (retryIfAbsent?: boolean) => Promise<void>
  /**
   * 运行中切换模型时，把队列里所有待发消息的模型改写为新模型
   * （已发出的回合不受影响，避免出现「正在运行的模型显示成后选的模型」）
   */
  retargetQueuedModel: (model: string, sessionId: string) => Promise<void>
  /**
   * 恢复断开的流（刷新页面 / 切回会话后调用）。
   * 返回 true 表示该会话确有进行中的流且已成功挂接；false 表示无需恢复。
   */
  resumeStream: (sessionId: string, options?: { force?: boolean }) => Promise<boolean>
  /** Synchronously hydrate a cached session view without clearing the viewport first. */
  hydrateCachedView: (sessionId: string, options?: CachedViewOptions) => boolean
  /** Reconcile a cache-hydrated session against the engine in the background. */
  reconcileCachedView: (sessionId: string, activity?: SessionTaskActivity) => Promise<boolean>
  /** Detach the active view (e.g. navigating Home or deleting the active session). */
  detachView: (options?: { sessionId?: string; saveSnapshot?: boolean }) => void
} {
  // Work is the sole mounted chat owner after Code mode removal. Keep the
  // optional argument for callers compiled against the older hook contract,
  // but default every unscoped consumer to the surviving Work transport.
  const commandOwner = options.commandOwner ?? 'work'
  const renderSource = getEngineSource()
  const sourceRef = useRef(renderSource)
  const [messages, dispatchMessages] = useState<ChatMessage[]>([])
  const messagesRef = useRef<ChatMessage[]>(messages)
  const commitMessages = useCallback((update: ChatMessage[] | ((previous: ChatMessage[]) => ChatMessage[])): void => {
    if (typeof update === 'function') {
      const next = update(messagesRef.current)
      messagesRef.current = next
      dispatchMessages(next)
    } else {
      messagesRef.current = update
      dispatchMessages(update)
    }
  }, [])
  const publishedHydrationRef = useRef<{
    snapshotId: string; sessionId: string; source: number
    buffer: ReturnType<typeof createPublishedHydrationBuffer<ChatMessage[]>>
    active: () => boolean; activate: () => void; cancel: () => void
  } | null>(null)
  const setMessages = useCallback((update: ChatMessage[] | ((previous: ChatMessage[]) => ChatMessage[]), input?: unknown): void => {
    const hydration = publishedHydrationRef.current
    if (typeof update === 'function' && hydration?.active()) {
      if (input !== undefined) hydration?.buffer.account(input)
      hydration?.buffer.record(update)
    } else if (typeof update !== 'function') { hydration?.cancel(); publishedHydrationRef.current = null }
    commitMessages(update)
  }, [commitMessages])
  const [sessionUsageAnchor, setSessionUsageAnchor] = useState<SessionUsageAnchor | null>(null)
  const sessionUsageAnchorRef = useRef<SessionUsageAnchor | null>(null)
  const [usageSyncNotice, setUsageSyncNoticeState] = useState<string | null>(null)
  const usageSyncNoticeRef = useRef<string | null>(null)
  const setUsageSyncNotice = useCallback((next: string | null): void => {
    usageSyncNoticeRef.current = next
    setUsageSyncNoticeState(next)
  }, [])
  const usageRefreshRef = useRef<ReturnType<typeof createPublishedUsageRefresh> | null>(null)
  const publishedControlRef = useRef<ReturnType<typeof createPublishedRecoveryControl> | null>(null)
  const [publishedRecovery, setPublishedRecoveryState] = useState<PublishedRecoveryProgress | null>(null)
  const publishedRecoveryRef = useRef<PublishedRecoveryProgress | null>(null)
  const setPublishedRecovery = useCallback((
    update: PublishedRecoveryProgress | null | ((previous: PublishedRecoveryProgress | null) => PublishedRecoveryProgress | null)
  ): void => {
    if (typeof update === 'function') {
      const next = update(publishedRecoveryRef.current)
      publishedRecoveryRef.current = next
      setPublishedRecoveryState(next)
    } else {
      publishedRecoveryRef.current = update
      setPublishedRecoveryState(update)
    }
  }, [])
  const commitUsageAnchor = useCallback((anchor: SessionUsageAnchor | null): void => {
    sessionUsageAnchorRef.current = anchor
    setSessionUsageAnchor(anchor)
    setUsageSyncNotice(null)
  }, [setUsageSyncNotice])
  const sessionUsage = useMemo(() => sessionUsageTotal(messages, sessionUsageAnchor), [messages, sessionUsageAnchor])
  const [commandJobs, setCommandJobs] = useState<CommandJobSnapshot[]>([])
  const [sessionModel, setSessionModelState] = useState<ChatSessionModelContext | null>(null)
  const sessionModelRef = useRef<ChatSessionModelContext | null>(null)
  const setSessionModel = useCallback((next: ChatSessionModelContext | null): void => {
    sessionModelRef.current = next
    setSessionModelState(next)
  }, [])
  const [streaming, setStreamingState] = useState(false)
  const streamingRef = useRef(false)
  const setStreaming = useCallback((next: boolean): void => {
    streamingRef.current = next
    setStreamingState(next)
  }, [])
  const [historyError, setHistoryErrorState] = useState<string | null>(null)
  const historyErrorRef = useRef<string | null>(null)
  const setHistoryError = useCallback((next: string | null): void => {
    historyErrorRef.current = next
    setHistoryErrorState(next)
  }, [])
  const [recoveryNoticeState, setRecoveryNoticeRaw] = useState<StreamRecoveryNotice | null>(null)
  const recoveryNoticeRef = useRef<StreamRecoveryNotice | null>(null)
  const setRecoveryNoticeState = useCallback((
    update: StreamRecoveryNotice | null | ((previous: StreamRecoveryNotice | null) => StreamRecoveryNotice | null)
  ): void => {
    if (typeof update === 'function') {
      const next = update(recoveryNoticeRef.current)
      recoveryNoticeRef.current = next
      setRecoveryNoticeRaw(next)
    } else {
      recoveryNoticeRef.current = update
      setRecoveryNoticeRaw(update)
    }
  }, [])
  const restoredSessionRef = useRef<string | null>(null)
  const restoredEmptySessionRef = useRef<string | null>(null)
  const viewStaleRef = useRef(false)
  const hydratedDisplayKeyRef = useRef<string | null>(null)
  const displayRefreshVersionRef = useRef(0)
  const isHistoryReady = useCallback((sessionId: string): boolean => restoredSessionRef.current === sessionId && sourceRef.current === getEngineSource(), [])
  const [todos, setTodosState] = useState<EngineTodo[]>([])
  const [pendingMcpElicitations, setPendingMcpElicitations] = useState<McpElicitationWireEvent[]>([])
  const [mcpEventState, setMcpEventState] = useState<McpEventState>(EMPTY_MCP_EVENT_STATE)
  const todosRef = useRef<EngineTodo[]>([])
  const setTodos = useCallback((next: EngineTodo[]): void => {
    todosRef.current = next
    setTodosState(next)
  }, [])
  const todoLedgerRef = useRef(new SessionTurnTodoLedger())
  const todoToolOwnersRef = useRef(new Map<string, string>())
  const lastTodoToolRef = useRef<string | null>(null)
  const updateTodos = useCallback((items: EngineTodo[], frame?: { runId?: string; turnId?: string }): void => {
    const activeRun = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
    const lastTool = lastTodoToolRef.current
    todoLedgerRef.current.update({ todos: items, ...frame }, activeRun?.runId ? `run:${activeRun.runId}` : undefined, lastTool ? todoToolOwnersRef.current.get(lastTool) : undefined)
    setTodos(items)
  }, [setTodos])
  const assignTodos = useCallback((groups: readonly { id: string; identity?: string; owners?: readonly string[] }[]): Map<string, EngineTodo[]> => todoLedgerRef.current.assign(groups), [])
  const [historyCompacted, setHistoryCompactedState] = useState(false)
  const historyCompactedRef = useRef(false)
  const setHistoryCompacted = useCallback((next: boolean): void => {
    historyCompactedRef.current = next
    setHistoryCompactedState(next)
  }, [])
  const [forkOrigin, setForkOriginState] = useState<ChatRecoverySnapshot['forkOrigin'] | null>(null)
  const forkOriginRef = useRef<ChatRecoverySnapshot['forkOrigin'] | null>(null)
  const setForkOrigin = useCallback((next: ChatRecoverySnapshot['forkOrigin'] | null): void => {
    forkOriginRef.current = next
    setForkOriginState(next)
  }, [])
  const [archiveExpanded, setArchiveExpandedState] = useState(false)
  const archiveExpandedRef = useRef(false)
  const setArchiveExpanded = useCallback((next: boolean): void => {
    archiveExpandedRef.current = next
    setArchiveExpandedState(next)
  }, [])
  const [archiveRemaining, setArchiveRemainingState] = useState<number | null>(null)
  const archiveRemainingRef = useRef<number | null>(null)
  const setArchiveRemaining = useCallback((next: number | null): void => {
    archiveRemainingRef.current = next
    setArchiveRemainingState(next)
  }, [])
  const [archivePage, setArchivePageState] = useState<ArchivePageInfo | null>(null)
  const archivePageRef = useRef<ArchivePageInfo | null>(null)
  const setArchivePage = useCallback((next: ArchivePageInfo | null): void => {
    archivePageRef.current = next
    setArchivePageState(next)
  }, [])
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const archiveWindowRef = useRef<ArchiveWindow | undefined>(undefined)
  const archiveLoadingRef = useRef<object | null>(null)
  // Display history is a read-only overlay. Keeping it outside messages prevents
  // old archive bodies from changing live patches, recovery cursors or billing.
  const [displayHistory, setDisplayHistory] = useState<DisplayHistoryCache | null>(null)
  const displayHistoryRef = useRef<DisplayHistoryCache | null>(null)
  // Background viewport reads can complete faster than React can reconcile a
  // visible turn. Keep the authoritative cache current immediately, but publish
  // the newest snapshot at a bounded cadence so one scroll gesture does not
  // schedule a full conversation render for every 10-turn page.
  const displayHistoryCommitRef = useRef<DisplayHistoryCache | null>(null)
  const displayHistoryCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelDisplayHistoryCommit = useCallback((): void => {
    if (displayHistoryCommitTimerRef.current !== null) {
      clearTimeout(displayHistoryCommitTimerRef.current)
      displayHistoryCommitTimerRef.current = null
    }
    displayHistoryCommitRef.current = null
  }, [])
  const publishDisplayHistory = useCallback((next: DisplayHistoryCache | null, background = false): void => {
    displayHistoryRef.current = next
    if (!background) {
      cancelDisplayHistoryCommit()
      setDisplayHistory(next)
      return
    }
    displayHistoryCommitRef.current = next
    if (displayHistoryCommitTimerRef.current !== null) return
    displayHistoryCommitTimerRef.current = setTimeout(() => {
      displayHistoryCommitTimerRef.current = null
      const latest = displayHistoryCommitRef.current
      displayHistoryCommitRef.current = null
      if (latest !== displayHistoryRef.current) return
      setDisplayHistory(latest)
    }, DISPLAY_HISTORY_COMMIT_DELAY_MS)
  }, [cancelDisplayHistoryCommit])
  useEffect(() => cancelDisplayHistoryCommit, [cancelDisplayHistoryCommit])
  const displayLiveTurnIdsRef = useRef(new Set<string>())
  const displayViewportRef = useRef<{ sessionId: string; ids: string[] } | null>(null)
  const retainDisplayViewport = useCallback((sessionId: string, ids: string[]) => {
    displayViewportRef.current = { sessionId, ids }
  }, [])
  const displayReadQueueRef = useRef(new DisplayHistoryReadScheduler())
  const displayForegroundCountRef = useRef(0)
  const displayForegroundEpochRef = useRef(0)
  const [displayHistoryLoading, setDisplayHistoryLoading] = useState(false)
  const [displayHistoryError, setDisplayHistoryError] = useState<string | null>(null)
  const [displayRefreshVersion, setDisplayRefreshVersionState] = useState(0)
  const bumpDisplayRefreshVersion = useCallback((): void => {
    displayRefreshVersionRef.current += 1
    setDisplayRefreshVersionState(displayRefreshVersionRef.current)
  }, [])
  const displayUnsupportedRef = useRef(false)
  const resetDisplayHistory = useCallback((): void => {
    hydratedDisplayKeyRef.current = null
    cancelDisplayHistoryCommit()
    displayHistoryRef.current = null
    displayViewportRef.current = null
    displayLiveTurnIdsRef.current.clear()
    displayReadQueueRef.current.reset()
    displayForegroundEpochRef.current += 1
    displayForegroundCountRef.current = 0
    displayUnsupportedRef.current = false
    setDisplayHistory(null)
    setDisplayHistoryLoading(false)
    setDisplayHistoryError(null)
  }, [cancelDisplayHistoryCommit])

  /**
   * 流式帧合批（rAF 与 48ms 定时器竞速）：
   * SSE 的 content/thinking delta 频率高于屏幕刷新率，这里把同一帧内的多个 patch 攒进队列：
   * - 前台窗口由 requestAnimationFrame 按显示器刷新节拍提交一次 setMessages，更跟手流畅；
   * - 后台/遮挡页签 rAF 暂停时，由 48ms 定时器兜底落盘，避免 patch 堆积；
   * - done/error 等关键帧到达时立即 flush，保证终态不延迟。
   *
   * patch 以 (prev) => next 函数形式攒着，flush 时依次折叠 ——
   * 与直接 setMessages 的 updater 语义一致，不会丢帧。
   */
  type PendingStreamPatch =
    | { kind: 'patch'; apply: (prev: ChatMessage[]) => ChatMessage[] }
    | {
        kind: 'commandOutputDelta'
        key: string
        delta: EngineCommandOutputDelta
        receipt: { now: number; fallbackId: string }
        apply: (
          prev: ChatMessage[],
          merged: EngineCommandOutputDelta,
          latestReceipt: { now: number; fallbackId: string }
        ) => ChatMessage[]
      }

  const SUBAGENT_ATTACH_THROTTLE_MS = 80
  const pendingPatchesRef = useRef<PendingStreamPatch[]>([])
  const flushStreamPatchesRef = useRef<() => void>(() => {})
  const streamBatchSchedulerRef = useRef<StreamBatchScheduler | null>(null)
  streamBatchSchedulerRef.current ??= createStreamBatchScheduler(
    () => flushStreamPatchesRef.current(),
    STREAM_BATCH_MAX_WAIT_MS
  )
  // Subagent store notifications can arrive for every child tool delta. Keep
  // them on a bounded cadence so a hidden Work pane cannot turn a
  // high-frequency child transcript into a full-tree render.
  const subagentAttachTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flushStreamPatches = useCallback((): void => {
    streamBatchSchedulerRef.current?.cancel()
    const patches = pendingPatchesRef.current
    pendingPatchesRef.current = []
    if (patches.length === 0) return
    // Each patch was admitted to the recovery ledger when scheduled. Recording
    // this group again would both duplicate replay and hide its actual size.
    const sessionId = viewSessionRef.current
    const runs = sessionId ? getSubagentRuns(sessionId) : []
    if (runs.length > 0) {
      const hydration = publishedHydrationRef.current
      if (hydration?.active()) {
        hydration.buffer.account(runs)
        hydration.buffer.record(previous => attachSubagentRuns(previous, runs))
      }
    }
    let next = messagesRef.current
    for (const patch of patches) {
      next = patch.kind === 'patch' ? patch.apply(next) : patch.apply(next, patch.delta, patch.receipt)
    }
    commitMessages(runs.length > 0 ? attachSubagentRuns(next, runs) : next)
  }, [commitMessages])
  flushStreamPatchesRef.current = flushStreamPatches

  const scheduleStreamPatch = useCallback(
    (patch: (prev: ChatMessage[]) => ChatMessage[], input?: unknown): void => {
      const hydration = publishedHydrationRef.current
      if (hydration?.active()) {
        if (input !== undefined) hydration.buffer.account(input)
        hydration.buffer.record(patch)
      }
      pendingPatchesRef.current.push({ kind: 'patch', apply: patch })
      streamBatchSchedulerRef.current?.schedule()
    },
    []
  )

  // 同帧内将同一 toolCallId（或同 jobId）的连续 commandOutputDelta 预合并后再交给 reducePayload，
  // 确保高频命令输出在单帧内单卡至多一次状态更新，且不打乱与 toolStart/toolEnd 之间的相对顺序。
  const scheduleCommandOutputDelta = useCallback(
    (
      delta: EngineCommandOutputDelta,
      receipt: { now: number; fallbackId: string },
      apply: (
        prev: ChatMessage[],
        merged: EngineCommandOutputDelta,
        latestReceipt: { now: number; fallbackId: string }
      ) => ChatMessage[]
    ): void => {
      const key = commandOutputDeltaKey(delta)
      const queue = pendingPatchesRef.current
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const entry = queue[i]
        if (entry.kind !== 'commandOutputDelta') break
        if (entry.key === key) {
          entry.delta = mergeCommandOutputDelta(entry.delta, delta)
          entry.receipt = receipt
          streamBatchSchedulerRef.current?.schedule()
          return
        }
      }
      queue.push({ kind: 'commandOutputDelta', key, delta, receipt, apply })
      streamBatchSchedulerRef.current?.schedule()
    },
    []
  )

  // 卸载时清掉 pending 帧/定时器，避免组件销毁后 setState
  useEffect(() => {
    return () => {
      streamBatchSchedulerRef.current?.cancel()
      if (subagentAttachTimerRef.current) clearTimeout(subagentAttachTimerRef.current)
    }
  }, [])

  /** 当前流式请求 ID；用 ref 是因为事件回调拿不到最新 state */
  const activeStreamRef = useRef<string | null>(null)
  /** 已收到 durable waiting 状态但 SSE 尚未关闭的流 ID，允许用户直接响应并在发回执前摘除旧读流 */
  const waitingStreamIdRef = useRef<string | null>(null)
  const settledStreamIdRef = useRef<string | null>(null)

  /** 当前流对应的引擎会话 ID，停止时用它显式取消引擎侧运行 */
  const activeSessionRef = useRef<string | null>(null)
  /** Viewing a session outlives its parent stream; child results must still reach its dispatch card. */
  const viewSessionRef = useRef<string | null>(null)
  const rootRunsRef = useRef(new Map<string, RootRun>())
  const activeRunIdRef = useRef<string | null>(null)
  const optimisticIdsRef = useRef<{ userId?: string; assistantId?: string }>({})
  const answeringRef = useRef(new Set<string>())
  const approvalRefreshRef = useRef<{ sessionId: string; source: number } | null>(null)
  const historyRequestRef = useRef(0)
  const consumedEventIdRef = useRef<string | null>(null)
  const viewEpochRef = useRef(0)
  const mountedRef = useRef(true)
  const stoppingRef = useRef<RecoveryScope | null>(null)
  const stoppingFlightRef = useRef<{ scope: RecoveryScope; promise: Promise<void> } | null>(null)
  const outgoingSendRef = useRef<{ scope: RecoveryScope; streamId: string; knownRunIds: Set<string>; firstTurn: boolean; admitted: boolean; onAdmitted?: OnChatSendAdmitted } | null>(null)
  const rejectedSendScopeRef = useRef<RecoveryScope | null>(null)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState<string | null>(null)
  const dismissStopError = useCallback((): void => setStopError(null), [])
  const recoveryAttemptRef = useRef<(lease: RecoveryLease) => Promise<RecoveryOutcome>>(async () => 'retry')
  const [connection, setConnection] = useState<RecoveryState>({ scope: null, phase: 'idle', failures: 0 })
  const [snapshotReads] = useState(() => createRecoverySingleFlight<RecoveryRestoreResult<ChatRecoverySnapshot>>())
  const [idleRootDiscovery] = useState(createIdleRootDiscovery)
  const [historyMutationGuard] = useState(createHistoryMutationGuard)
  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => {
      if (pendingPatchesRef.current.length) flushStreamPatches()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [streaming, flushStreamPatches])
  const [recoveryLoop] = useState(() => createRecoveryLoop({
    attempt: lease => recoveryAttemptRef.current(lease),
    isScopeCurrent: scope => mountedRef.current && sourceRef.current === getEngineSource() &&
      scope.source === sourceRef.current && scope.sessionId === viewSessionRef.current && scope.viewEpoch === viewEpochRef.current,
    onState: state => { if (mountedRef.current) setConnection(state) }
  }))
  const recoveryScope = useCallback((sessionId: string): RecoveryScope => ({
    source: sourceRef.current, sessionId, viewEpoch: viewEpochRef.current
  }), [])
  const scopeIsCurrent = useCallback((scope: RecoveryScope): boolean => mountedRef.current &&
    sourceRef.current === getEngineSource() && sameRecoveryScope(scope, recoveryScope(viewSessionRef.current ?? '')), [recoveryScope])
  const invalidateRecovery = useCallback((): void => {
    viewEpochRef.current++
    recoveryLoop.cancel()
    snapshotReads.clear()
    idleRootDiscovery.clear()
    usageRefreshRef.current?.clear()
    publishedHydrationRef.current?.cancel()
    publishedHydrationRef.current = null
    publishedControlRef.current?.cancel()
    publishedControlRef.current = null
    if (mountedRef.current) setPublishedRecovery(null)
    if (mountedRef.current) setRecoveryNoticeState(null)
    stoppingRef.current = null
    stoppingFlightRef.current = null
    outgoingSendRef.current = null
    rejectedSendScopeRef.current = null
    if (mountedRef.current) { setStopping(false); setStopError(null) }
  }, [recoveryLoop, snapshotReads, idleRootDiscovery])
  const hasSessionWork = useCallback((sessionId = viewSessionRef.current): boolean => {
    if (!sessionId || sessionId !== viewSessionRef.current) return false
    const scope = recoveryScope(sessionId)
    const recovery = recoveryLoop.state()
    const run = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
    const liveStreamId = activeStreamRef.current && activeStreamRef.current !== settledStreamIdRef.current
      ? activeStreamRef.current
      : null
    return Boolean(liveStreamId || durableCancelBody(sessionId, run) ||
      (stoppingRef.current && sameRecoveryScope(scope, stoppingRef.current)) ||
      (recovery.scope && sameRecoveryScope(scope, recovery.scope) && ['connecting', 'retrying'].includes(recovery.phase)))
  }, [recoveryLoop, recoveryScope])
  const rejectOutgoingSend = useCallback((streamId: string, message: string): boolean => {
    const submission = outgoingSendRef.current
    if (!submission || submission.streamId !== streamId || !scopeIsCurrent(submission.scope) || activeRunIdRef.current) return false
    flushStreamPatches()
    rejectedSendScopeRef.current = submission.scope
    activeStreamRef.current = null
    settledStreamIdRef.current = null
    setStreaming(false)
    setHistoryError(message)
    const receivedAt = Date.now()
    setMessages(previous => patchLastAssistant(previous, assistant => finishTransport(assistant, message, receivedAt)), { message, receivedAt })
    return true
  }, [flushStreamPatches, scopeIsCurrent])
  const acknowledgeOutgoingSend = useCallback((streamId: string, run: RootRun): void => {
    const submission = outgoingSendRef.current
    if (!submission || submission.admitted || submission.streamId !== streamId || !scopeIsCurrent(submission.scope)
      || run.sessionId !== submission.scope.sessionId || submission.knownRunIds.has(run.runId)) return
    // Only a new, validated root on this submission's stream proves admission.
    // Keep stream completion separate so callers that await execution still do.
    submission.admitted = true
    restoredEmptySessionRef.current = null
    submission.onAdmitted?.({ run, firstTurn: submission.firstTurn })
  }, [scopeIsCurrent])
  const recoverRef = useRef<(sessionId: string) => Promise<boolean>>(async () => false)
  const [publishedUsageRefresh] = useState(() => createPublishedUsageRefresh({
    current: scope => scopeIsCurrent(scope) && scope.historyEpoch === historyRequestRef.current &&
      restoredSessionRef.current === scope.sessionId && !historyMutationGuard.blocked(scope),
    authority: () => sessionUsageAnchorRef.current?.publishedChildren,
    read: async scope => {
      const result = await engine.request<ChatRecoverySnapshot>({ method: 'GET', path: '/chat/snapshot', subagentProtocol: 2,
        query: { sessionId: scope.sessionId, childRecoveryProtocol: 1 } })
      if (!result.ok || !result.data || result.data.schemaVersion !== 1 || result.data.sessionId !== scope.sessionId)
        throw new Error(result.message || '无法同步用量统计')
      return parsePublishedUsage(result.data.subagentRecovery, scope.source, scope.sessionId)
    },
    accept: (_scope, usage) => {
      const anchor = sessionUsageAnchorRef.current
      if (!anchor) return
      const next = { ...anchor, children: usage.scalar, publishedChildren: usage }
      sessionUsageAnchorRef.current = next
      setSessionUsageAnchor(next)
    },
    pending: (_scope, message) => setUsageSyncNotice(message),
    ownerChanged: scope => { void recoverRef.current(scope.sessionId).catch(() => {}) }
  }))
  useEffect(() => { usageRefreshRef.current = publishedUsageRefresh }, [publishedUsageRefresh])
  const cancelPublishedRecovery = useCallback((): void => {
    publishedHydrationRef.current?.cancel()
    publishedHydrationRef.current = null
    publishedControlRef.current?.cancel()
    setPublishedRecovery(previous => previous ? { ...previous, phase: 'cancelled' } : previous)
  }, [])
  const loadPublishedBody = useCallback((): void => { publishedControlRef.current?.requestBody() }, [])
  const retryPublishedRecovery = useCallback((): void => {
    const sessionId = viewSessionRef.current
    if (!sessionId) return
    const oldStream = activeStreamRef.current
    flushStreamPatches()
    invalidateRecovery()
    activeStreamRef.current = null
    settledStreamIdRef.current = null
    // This detaches only the renderer reader; the durable run keeps executing.
    if (oldStream) void engine.abortStream(oldStream).catch(() => {})
    void recoverRef.current(sessionId).catch(() => {})
  }, [flushStreamPatches, invalidateRecovery])
  const freezeCurrentView = useCallback((expectedSessionId?: string): void => {
    const sessionId = viewSessionRef.current
    if (!sessionId || (expectedSessionId && sessionId !== expectedSessionId)) return
    const source = getEngineSource()
    if (sourceRef.current !== source || !isEngineReady()) return
    flushStreamPatches()
    if (subagentAttachTimerRef.current) {
      clearTimeout(subagentAttachTimerRef.current)
      subagentAttachTimerRef.current = null
      const runs = getSubagentRuns(sessionId)
      if (runs.length > 0) commitMessages(previous => attachSubagentRuns(previous, runs))
    }
    const scope = recoveryScope(sessionId)
    const publishedPhase = publishedRecoveryRef.current?.phase
    if (
      restoredSessionRef.current !== sessionId ||
      historyErrorRef.current ||
      publishedHydrationRef.current?.active() ||
      (publishedPhase && publishedPhase !== 'complete' && publishedPhase !== 'retained') ||
      historyMutationGuard.blocked(scope) ||
      stoppingRef.current ||
      (outgoingSendRef.current && !outgoingSendRef.current.admitted) ||
      (rejectedSendScopeRef.current && sameRecoveryScope(rejectedSendScopeRef.current, scope)) ||
      approvalRefreshRef.current ||
      answeringRef.current.size > 0 ||
      archiveLoadingRef.current
    ) return
    const storageKey = getEngineStorageKey()
    const existing = sessionViewCache.peek(source, storageKey, sessionId)
    const latestRun = latestKnownRootRun(sessionId, rootRunsRef.current.values(), activeRunIdRef.current)
    const displaySnapshot = displayHistoryRef.current?.sessionId === sessionId ? displayHistoryRef.current : null
    sessionViewCache.put({
      engineSource: source,
      storageKey,
      sessionId,
      messages: messagesRef.current,
      displayHistory: displaySnapshot,
      displayLiveTurnIds: [...displayLiveTurnIdsRef.current],
      displayUnsupported: displayUnsupportedRef.current,
      historyCompacted: historyCompactedRef.current,
      forkOrigin: forkOriginRef.current,
      archiveExpanded: archiveExpandedRef.current,
      archiveWindow: archiveWindowRef.current,
      archiveRemaining: archiveRemainingRef.current,
      archivePage: archivePageRef.current,
      restoredEmpty: restoredEmptySessionRef.current === sessionId,
      sessionModel: sessionModelRef.current,
      sessionUsageAnchor: sessionUsageAnchorRef.current,
      usageSyncNotice: usageSyncNoticeRef.current,
      todos: todosRef.current,
      todoLedger: todoLedgerRef.current.snapshot(),
      todoToolOwners: [...todoToolOwnersRef.current.entries()],
      lastTodoTool: lastTodoToolRef.current,
      rootRuns: [...rootRunsRef.current.values()],
      activeRunId: activeRunIdRef.current,
      consumedEventId: consumedEventIdRef.current,
      recoveryNotice: recoveryNoticeRef.current,
      streaming: streamingRef.current,
      versionFingerprint: buildVersionFingerprint(latestRun, consumedEventIdRef.current),
      stale: viewStaleRef.current,
      archived: existing?.archived ?? false,
      capturedAt: Date.now()
    })
  }, [commitMessages, flushStreamPatches, historyMutationGuard, recoveryScope])

  const resetViewState = useCallback((nextSessionId: string | null): void => {
    viewSessionRef.current = nextSessionId
    restoredSessionRef.current = null
    restoredEmptySessionRef.current = null
    viewStaleRef.current = false
    setHistoryError(null)
    consumedEventIdRef.current = null
    activeStreamRef.current = null
    settledStreamIdRef.current = null
    activeSessionRef.current = null
    activeRunIdRef.current = null
    todoLedgerRef.current.reset()
    todoToolOwnersRef.current.clear()
    lastTodoToolRef.current = null
    optimisticIdsRef.current = {}
    rootRunsRef.current.clear()
    answeringRef.current.clear()
    approvalRefreshRef.current = null
    pendingPatchesRef.current = []
    streamBatchSchedulerRef.current?.cancel()
    if (subagentAttachTimerRef.current) clearTimeout(subagentAttachTimerRef.current)
    subagentAttachTimerRef.current = null
    setStreaming(false)
    setMessages([])
    commitUsageAnchor(null)
    setSessionModel(null)
    setCommandJobs([])
    setTodos([])
    setPendingMcpElicitations([])
    setMcpEventState(EMPTY_MCP_EVENT_STATE)
    setHistoryCompacted(false)
    setForkOrigin(null)
    resetDisplayHistory()
    setArchiveExpanded(false)
    archiveWindowRef.current = undefined
    archiveLoadingRef.current = null
    setArchiveRemaining(null)
    setArchivePage(null)
    setArchiveLoading(false)
    setArchiveError(null)
  }, [commitUsageAnchor, resetDisplayHistory, setArchiveExpanded, setArchivePage, setArchiveRemaining, setForkOrigin, setHistoryCompacted, setHistoryError, setMessages, setSessionModel, setStreaming, setTodos])

  const selectView = useCallback((sessionId: string): void => {
    if (pendingDeleteRef.current && pendingDeleteRef.current.sessionId !== sessionId) {
      void flushPendingDeleteRef.current(pendingDeleteRef.current.sessionId)
    }
    if (viewSessionRef.current === sessionId) {
      activateCommandSession(sessionId, commandOwner)
      return
    }
    if (viewSessionRef.current) freezeCurrentView(viewSessionRef.current)
    activateCommandSession(sessionId, commandOwner)
    const oldStream = activeStreamRef.current
    invalidateRecovery()
    resetViewState(sessionId)
    // Detach only this client. The server owns the old run's eventual outcome.
    if (oldStream) void engine.abortStream(oldStream)
  }, [commandOwner, freezeCurrentView, invalidateRecovery, resetViewState])

  const hydrateCachedView = useCallback((sessionId: string, opts?: CachedViewOptions): boolean => {
    const source = getEngineSource()
    if (!sessionId || !isEngineReady() || renderSource !== source) return false
    const storageKey = getEngineStorageKey()
    if (viewSessionRef.current === sessionId) {
      activateCommandSession(sessionId, commandOwner)
      return restoredSessionRef.current === sessionId && !historyErrorRef.current
    }
    const cached = sessionViewCache.get(source, storageKey, sessionId)
    if (!cached || shouldSkipCachedView(cached, opts)) return false
    if (viewSessionRef.current) freezeCurrentView(viewSessionRef.current)
    activateCommandSession(sessionId, commandOwner)
    const oldStream = activeStreamRef.current
    invalidateRecovery()
    streamBatchSchedulerRef.current?.cancel()
    if (subagentAttachTimerRef.current) clearTimeout(subagentAttachTimerRef.current)
    subagentAttachTimerRef.current = null
    pendingPatchesRef.current = []
    optimisticIdsRef.current = {}
    answeringRef.current.clear()
    approvalRefreshRef.current = null
    displayReadQueueRef.current.reset()
    displayForegroundEpochRef.current += 1
    displayForegroundCountRef.current = 0
    archiveLoadingRef.current = null
    if (opts?.archived !== undefined) cached.archived = opts.archived
    if (opts?.activity && !fingerprintMatchesActivity(cached.versionFingerprint, opts.activity)) cached.stale = true
    viewStaleRef.current = cached.stale

    activeStreamRef.current = null
    settledStreamIdRef.current = null
    viewSessionRef.current = sessionId
    activeSessionRef.current = sessionId
    restoredSessionRef.current = sessionId
    restoredEmptySessionRef.current = cached.restoredEmpty ? sessionId : null
    consumedEventIdRef.current = cached.consumedEventId
    rootRunsRef.current.clear()
    for (const run of cached.rootRuns) rootRunsRef.current.set(run.runId, run)
    activeRunIdRef.current = cached.activeRunId
    todoLedgerRef.current.restore(cached.todoLedger)
    todoToolOwnersRef.current = new Map(cached.todoToolOwners)
    lastTodoToolRef.current = cached.lastTodoTool

    const jobs = getCommandJobs(sessionId)
    const runs = getSubagentRuns(sessionId)
    const hydratedMessages = attachCommandJobs(attachSubagentRuns(cached.messages, runs), jobs, sessionId)
    const effectiveStreaming = cached.streaming || opts?.activity?.status === 'running'
    commitMessages(hydratedMessages)
    sessionUsageAnchorRef.current = cached.sessionUsageAnchor
    setSessionUsageAnchor(cached.sessionUsageAnchor)
    setUsageSyncNotice(cached.usageSyncNotice)
    setSessionModel(cached.sessionModel)
    setCommandJobs(jobs)
    setTodos(cached.todos)
    setHistoryCompacted(cached.historyCompacted)
    setForkOrigin(cached.forkOrigin)
    setArchiveExpanded(cached.archiveExpanded)
    archiveWindowRef.current = cached.archiveWindow
    setArchiveRemaining(cached.archiveRemaining)
    setArchivePage(cached.archivePage)
    setArchiveLoading(false)
    setArchiveError(null)
    displayHistoryRef.current = cached.displayHistory
    displayLiveTurnIdsRef.current = new Set(cached.displayLiveTurnIds)
    displayUnsupportedRef.current = cached.displayUnsupported
    let hydratedLatestUserId: string | undefined
    for (let index = hydratedMessages.length - 1; index >= 0; index--) {
      if (hydratedMessages[index].role === 'user') {
        hydratedLatestUserId = hydratedMessages[index].id
        break
      }
    }
    hydratedDisplayKeyRef.current = cached.displayHistory && !cached.stale
      ? `${sessionId}\0${hydratedLatestUserId ?? ''}\0${effectiveStreaming ? 1 : 0}\0${displayRefreshVersionRef.current}`
      : null
    publishDisplayHistory(cached.displayHistory)
    setDisplayHistoryLoading(false)
    setDisplayHistoryError(null)
    setHistoryError(null)
    setRecoveryNoticeState(cached.recoveryNotice)
    setStreaming(effectiveStreaming)

    if (oldStream) void engine.abortStream(oldStream)
    return true
  }, [commandOwner, commitMessages, freezeCurrentView, invalidateRecovery, publishDisplayHistory, renderSource, setArchiveExpanded, setArchivePage, setArchiveRemaining, setForkOrigin, setHistoryCompacted, setHistoryError, setRecoveryNoticeState, setSessionModel, setStreaming, setTodos, setUsageSyncNotice])

  const detachView = useCallback((opts?: { sessionId?: string; saveSnapshot?: boolean }): void => {
    const currentId = viewSessionRef.current
    if (opts?.sessionId && currentId !== opts.sessionId) {
      if (opts.saveSnapshot === false) sessionViewCache.forget(getEngineSource(), getEngineStorageKey(), opts.sessionId)
      return
    }
    if (!currentId) return
    if (opts?.saveSnapshot !== false) freezeCurrentView(currentId)
    else sessionViewCache.forget(getEngineSource(), getEngineStorageKey(), currentId)
    const oldStream = activeStreamRef.current
    invalidateRecovery()
    resetViewState(null)
    deactivateCommandSession(commandOwner)
    if (oldStream) void engine.abortStream(oldStream)
  }, [commandOwner, freezeCurrentView, invalidateRecovery, resetViewState])
  useEffect(() => () => deactivateCommandSession(commandOwner), [commandOwner])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      invalidateRecovery()
      const streamId = activeStreamRef.current
      activeStreamRef.current = null
      settledStreamIdRef.current = null
      pendingPatchesRef.current = []
      if (streamId) void engine.abortStream(streamId).catch(() => {})
    }
  }, [invalidateRecovery])

  const sendInternalRef = useRef<(text: string, options: SendOptions, onAdmitted?: OnChatSendAdmitted) => Promise<void>>(async () => {})

  useEffect(() => subscribeEngineSource(() => {
    const oldStream = activeStreamRef.current
    invalidateRecovery()
    sourceRef.current = getEngineSource()
    resetViewState(null)
    // Detach only: POST cancel would target the new server.
    if (oldStream) void engine.abortStream(oldStream)
  }), [invalidateRecovery, resetViewState])

  useEffect(() => {
    const offCommands = subscribeCommandJobs(() => {
      const sessionId = viewSessionRef.current
      if (sessionId) {
        const jobs = getCommandJobs(sessionId)
        setCommandJobs(previous => previous.length === jobs.length && previous.every((job, index) => job === jobs[index]) ? previous : jobs)
        setMessages(previous => attachCommandJobs(previous, jobs, sessionId), jobs)
      }
    })
    let childScope: string | null = null
    let childStatuses = new Map<string, SubagentRun['status']>()
    const attachChildren = (): void => {
      if (subagentAttachTimerRef.current) clearTimeout(subagentAttachTimerRef.current)
      subagentAttachTimerRef.current = null
      const sessionId = viewSessionRef.current
      if (!sessionId) return
      const runs = getSubagentRuns(sessionId)
      setMessages((prev) => attachSubagentRuns(prev, runs), runs)
    }
    const offSubagents = subscribeSubagents(() => {
      const sessionId = viewSessionRef.current
      if (!sessionId) return
      if (childScope !== sessionId) { childScope = sessionId; childStatuses = new Map() }
      const runs = getSubagentRuns(sessionId)
      const urgent = runs.some(run => childStatuses.get(run.runId) !== run.status &&
        run.status !== 'queued' && run.status !== 'running')
      childStatuses = new Map(runs.map(run => [run.runId, run.status]))
      if (urgent) { attachChildren(); reconcileChildren(true); return }
      if (subagentAttachTimerRef.current) return
      // The latest durable child snapshot is read when the timer fires rather
      // than captured per notification; intermediate revisions are folded into
      // one parent projection. Cancelling and terminal transitions bypass the
      // timer so stop/error feedback never waits behind streaming updates.
      subagentAttachTimerRef.current = setTimeout(attachChildren, SUBAGENT_ATTACH_THROTTLE_MS)
    })
    const offDeletions = subscribeSubagentDeletions((observation) => {
      const sessionId = viewSessionRef.current
      if (!sessionId || sessionId !== observation.parentSessionId || sourceRef.current !== observation.source) return
      // Capture the accepted tombstones before discovery releases its bounded
      // W fences. React can run the updater after that acknowledgement.
      setMessages(previous => viewSessionRef.current === sessionId && sourceRef.current === observation.source
        ? applySubagentDeletions(previous, observation.refs) : previous, observation.refs)
    })
    const reconcileChildren = (force = false): void => {
      const sessionId = viewSessionRef.current
      if (!sessionId || !mountedRef.current || sourceRef.current !== getEngineSource() || !isEngineReady() ||
        commandOwner !== 'work' || document.hidden || historyMutationGuard.blocked(recoveryScope(sessionId))) return
      const authority = sessionUsageAnchorRef.current?.publishedChildren
      if (authority) {
        const scope: PublishedUsageScope = { ...recoveryScope(sessionId), historyEpoch: historyRequestRef.current,
          owner: publishedUsageOwner(authority) }
        void publishedUsageRefresh.request(scope, force)
        return
      }
      // Discovery must not depend on a previously loaded active child or an
      // open panel. An idle parent's later-page child remains server-owned.
      void refreshSubagentRuns(sessionId, { force }).catch(() => {})
      if (hasActiveSubagents(sessionId)) void refreshCommandJobs(sessionId).catch(() => {})
    }
    const reconcile = (): void => {
      const sessionId = viewSessionRef.current
      reconcileChildren()
      if (!sessionId) return
      const scope = recoveryScope(sessionId)
      const current = (): boolean => scopeIsCurrent(scope) && isEngineReady() && commandOwner === 'work' &&
        restoredSessionRef.current === sessionId && !activeStreamRef.current && !stoppingRef.current &&
        !(rejectedSendScopeRef.current && sameRecoveryScope(rejectedSendScopeRef.current, scope)) &&
        !historyMutationGuard.blocked(scope) && !approvalRefreshRef.current && answeringRef.current.size === 0 && recoveryLoop.state().phase === 'idle'
      if (!current()) return
      // Finishing one root detaches its SSE, but does not freeze the selected
      // session. Other clients and automation can start the next root there.
      void idleRootDiscovery.check(scope, {
        current,
        read: async () => {
          const result = await engine.request<{ run?: unknown }>({ method: 'GET', path: '/chat/status', query: { sessionId } })
          return result.ok ? normalizeRootRun(result.data?.run) : undefined
        },
        known: () => latestKnownRootRun(sessionId, rootRunsRef.current.values(), activeRunIdRef.current),
        refresh: () => recoverRef.current(sessionId)
      }).catch(() => {})
    }
    const timer = setInterval(reconcile, 2500)
    const onVisible = (): void => { if (!document.hidden) reconcileChildren(true) }
    document.addEventListener('visibilitychange', onVisible)
    const off = engine.onStreamEvent((event: StreamEvent) => {
      // Reject before ingesting child/job snapshots; IDs can collide across engines.
      if (sourceRef.current !== getEngineSource() || event.streamId !== activeStreamRef.current) return
      // Snapshot controls do not consume a cursor. Verify data ownership before
      // admitting it to either the root reducer or a shared child store.
      if (event.type !== 'snapshot-required') {
        const disposition = inspectStreamCursor(consumedEventIdRef.current, event.eventId)
        if (disposition === 'duplicate') return
        if (disposition === 'invalid' || disposition === 'foreign') {
          applyEvent({ streamId: event.streamId, type: 'snapshot-required', reason: disposition === 'foreign' ? 'stream-changed' : 'invalid-cursor' })
          return
        }
      }
      publishedHydrationRef.current?.buffer.account(event)
      const acknowledge = (status: 'applied' | 'verified-duplicate' | 'gap' | 'invalid' = 'applied'): void => {
        consumedEventIdRef.current = reducedEventCursor(consumedEventIdRef.current, event.eventId, status)
        if (event.eventId && (status === 'applied' || status === 'verified-duplicate')) recoveryLoop.progress(recoveryScope(viewSessionRef.current ?? ''))
      }
      if (event.type === 'payload') {
        if (event.payload.subagentEvent) {
          const rawEvent = event.payload.subagentEvent as unknown as Record<string, unknown> | null
          const rawRunId = typeof rawEvent?.runId === 'string' ? rawEvent.runId : ''
          const previousStatus = rawRunId ? getSubagentRunSnapshot(rawRunId)?.status : undefined
          if (isUtilitySubagentAggregatorActive()) {
            // utilityProcess SubagentAggregator already reduced this wire event, handled gap recovery,
            // and pushed the minimal `subagent-patch` over the direct MessagePort.
            acknowledge('applied')
            const run = rawRunId ? getSubagentRunSnapshot(rawRunId) : undefined
            if (run) {
              const scope = recoveryScope(viewSessionRef.current ?? '')
              const eventId = event.eventId
              if (publishedHydrationRef.current?.active() || messagesRef.current.some(message => Boolean(message.publishedChildFence))) {
                setMessages(previous => scopeIsCurrent(scope) ? advancePublishedChild(previous, run, { source: scope.source, sessionId: scope.sessionId, eventId }) : previous, { run, scope, eventId })
              }
              if (shouldRefreshCommandJobsForSubagentEvent(rawEvent, previousStatus, run)) {
                void refreshCommandJobs(run.parentSessionId).catch(() => {})
              }
            }
            return
          }
          const result = ingestSubagentEventResult(event.payload.subagentEvent)
          if (result.status === 'gap' || result.status === 'invalid') {
            if (rawRunId) {
              void refreshSubagentRun(rawRunId, undefined, 'foreground').catch(() => {})
            }
            applyEvent({ streamId: event.streamId, type: 'snapshot-required', reason: 'child-gap' })
            return
          }
          acknowledge(result.status)
          if (result.run) {
            const scope = recoveryScope(viewSessionRef.current ?? '')
            const run = result.run, eventId = event.eventId
            if (publishedHydrationRef.current?.active() || messagesRef.current.some(message => Boolean(message.publishedChildFence))) {
              setMessages(previous => scopeIsCurrent(scope) ? advancePublishedChild(previous, run, { source: scope.source, sessionId: scope.sessionId, eventId }) : previous, { run, scope, eventId })
            }
            if (shouldRefreshCommandJobsForSubagentEvent(rawEvent, previousStatus, run)) {
              void refreshCommandJobs(run.parentSessionId).catch(() => {})
            }
          }
          return
        }
        const result = event.payload.toolEnd ?? event.payload.toolResult
        if (result) {
          const normalized = normalizeTool(result)
          if (normalized.subagent) {
            const child = ingestSubagentRunResult(normalized.subagent)
            if (child.status === 'gap' || child.status === 'invalid') {
              applyEvent({ streamId: event.streamId, type: 'snapshot-required', reason: 'child-gap' })
              return
            }
            if (child.run) {
              const scope = recoveryScope(viewSessionRef.current ?? '')
              const run = child.run, eventId = event.eventId
              setMessages(previous => scopeIsCurrent(scope) ? advancePublishedChild(previous, run, { source: scope.source, sessionId: scope.sessionId, eventId }) : previous, { run, scope, eventId })
            }
          }
          if (normalized.commandJob) ingestCommandJob(normalized.commandJob)
          // Child snapshots carry their own session ownership; ordinary results require the active stream below.
        }
      }
      // 只处理当前这条流，忽略历史流的迟到事件
      if (event.streamId !== activeStreamRef.current) return
      // Delta gaps require a fresh exact snapshot. Ordinary content remains on
      // v1 acknowledgement until its reducer supplies a corresponding result.
      if (event.type !== 'snapshot-required' && !(event.type === 'payload' && (event.payload as { code?: string }).code === 'snapshot_required')) acknowledge()
      applyEvent(event)
    })
    return () => {
      off(); offSubagents(); offDeletions(); offCommands(); clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      if (subagentAttachTimerRef.current) clearTimeout(subagentAttachTimerRef.current)
      subagentAttachTimerRef.current = null
    }

    function recover(sessionId: string): void {
      recoveryLoop.retry(recoveryScope(sessionId))
      void recoverRef.current(sessionId)
    }

    function refreshWaitingRun(sessionId: string): void {
      const refresh = { sessionId, source: getEngineSource() }
      approvalRefreshRef.current = refresh
      setStreaming(true)
      // A conflict says this client's request may be stale, not that it was
      // rejected. Let the durable snapshot decide whether it remains pending.
      void recoverRef.current(sessionId).catch(() => {}).finally(() => {
        if (approvalRefreshRef.current !== refresh) return
        approvalRefreshRef.current = null
        if (refresh.source === getEngineSource() && viewSessionRef.current === sessionId && !activeStreamRef.current) setStreaming(false)
      })
    }

    function isApprovalConflict(status: number | undefined, code: unknown, message: string): boolean {
      // Older engines wrap admission failures in HTTP 200 JSON or SSE errors.
      // Match only explicit request conflicts; temporary outages stay retryable.
      return status === 404 || status === 409 || [404, 409, 40400, 40900].includes(Number(code)) ||
        /^(Run is no longer waiting|Request already answered differently|Pending request not found(?: for this run and session)?|Run not found)$/.test(message)
    }

    function applyEvent(event: StreamEvent): void {
      const eventScope = recoveryScope(viewSessionRef.current ?? '')
      if (event.type === 'error' && event.requestRejected && rejectOutgoingSend(event.streamId, event.message)) return
      if (event.type === 'snapshot-required' || (event.type === 'payload' && (event.payload as { code?: string }).code === 'snapshot_required')) {
        flushStreamPatches()
        setRecoveryNoticeState({ reason: event.type === 'snapshot-required' ? event.reason ?? 'retention-gap' : 'retention-gap', restored: false })
        const sessionId = activeSessionRef.current
        const previousStream = activeStreamRef.current
        activeStreamRef.current = null
        waitingStreamIdRef.current = null
        settledStreamIdRef.current = null
        answeringRef.current.clear()
        if (previousStream) void engine.abortStream(previousStream)
        const run = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
        setStreaming(run?.status === 'running')
        if (sessionId && viewSessionRef.current === sessionId) recover(sessionId)
        return
      }
      if (event.type === 'payload') {
        const failure = event.payload as { error?: unknown; code?: unknown }
        if (typeof failure.error === 'string' && isApprovalConflict(undefined, failure.code, failure.error)) {
          applyEvent({ streamId: event.streamId, type: 'error', message: failure.error,
            code: typeof failure.code === 'number' ? failure.code : undefined })
          return
        }
      }
      if (event.type === 'done' || event.type === 'error') {
        // 终态是关键帧：先立即 flush 掉攒着的流式 patch，再落终态 ——
        // 否则最后一波正文会晚 80ms 出现在「已完成」的消息上
        flushStreamPatches()
        const run = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
        // A closed subscription cannot turn a still-running durable task into a failure.
        const closedAt = Date.now()
        if (!run || run.status !== 'running') setMessages((prev) => patchLastAssistant(prev, (msg) => finishTransport(msg, event.type === 'error' && !run ? event.message : undefined, closedAt)), { event, receivedAt: closedAt })
        setStreaming(run?.status === 'running')
        activeStreamRef.current = null
        waitingStreamIdRef.current = null
        settledStreamIdRef.current = null
        answeringRef.current.clear()
        setPendingMcpElicitations((prev) => cleanupMcpElicitationsOnStreamEnd(prev, closedAt))
        setMcpEventState((prev) => (Object.keys(prev.progressByKey).length > 0 ? { ...prev, progressByKey: {} } : prev))
        reconcileChildren(true)
        reconcile()
        if (run && run.status !== 'running') recoveryLoop.cancel()
        if ((!run || (run.status !== 'running' && run.status !== 'waiting')) && activeSessionRef.current) {
          clearSessionSteers(activeSessionRef.current)
        }
        if (!run && event.type === 'done' && activeSessionRef.current === viewSessionRef.current) {
          // A remote proxy may close the SSE stream just after the payloads and
          // before the terminal run frame is observed locally. Recover the
          // durable snapshot so the message gets its real status instead of
          // remaining an unlabelled interrupted transport.
          const sessionId = activeSessionRef.current
          if (sessionId) {
            recover(sessionId)
          }
        }
        else if (event.type === 'error' && run?.status === 'waiting' && isApprovalConflict(event.status, event.code, event.message) &&
          activeSessionRef.current === viewSessionRef.current) {
          const sessionId = activeSessionRef.current
          if (sessionId) refreshWaitingRun(sessionId)
        }
        else if ((!run || run.status === 'running') && activeSessionRef.current === viewSessionRef.current) {
          const sessionId = activeSessionRef.current
          if (sessionId) recover(sessionId)
        }
        return
      }

      const run = normalizeRootRun(event.payload.run)
      if (run && run.sessionId === activeSessionRef.current) {
        flushStreamPatches()
        const previous = rootRunsRef.current.get(run.runId)
        const merged = mergeRootRun(previous, run)
        rootRunsRef.current.set(run.runId, merged)
        displayLiveTurnIdsRef.current.add(merged.userMessageId)
        activeRunIdRef.current = run.runId
        setSessionModel({ source: sourceRef.current, sessionId: merged.sessionId, runId: merged.runId, modelId: merged.modelId, requestConfig: merged.requestConfig, compaction: merged.compaction })
        const optimistic = { ...optimisticIdsRef.current }
        setMessages((prev) => scopeIsCurrent(eventScope) ? applyRootRun(prev, merged, optimistic) : prev, { merged, optimistic, eventScope })
        if (merged.status !== 'running' && merged.status !== 'waiting') clearSessionSteers(merged.sessionId)
        const waitingTransition = transitionWaitingStream({
          streamId: event.streamId,
          activeStreamId: activeStreamRef.current,
          currentWaitingStreamId: waitingStreamIdRef.current,
          runStatus: merged.status
        })
        waitingStreamIdRef.current = waitingTransition.waitingStreamId
        if (event.streamId === activeStreamRef.current) {
          settledStreamIdRef.current = merged.status !== 'running' && merged.status !== 'waiting'
            ? event.streamId
            : null
        }
        if (waitingTransition.streaming !== null) setStreaming(waitingTransition.streaming)
        acknowledgeOutgoingSend(event.streamId, merged)
        return
      }
      if (event.payload.assistantSegment) {
        const currentRun = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
        if (currentRun && currentRun.attemptId === event.payload.assistantSegment.attemptId) {
          flushStreamPatches()
          setMessages(previous => scopeIsCurrent(eventScope) ? applyProjectedAssistantSegment(previous, event.payload.assistantSegment, currentRun) : previous,
            { event, currentRun, eventScope })
        }
        return
      }
      if (event.payload.userMessage) {
        const currentRun = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
        if (currentRun) {
          flushStreamPatches()
          const row = event.payload.userMessage as EngineHistoryRow & { clientMessageId?: unknown }
          const clientMessageId = typeof row.clientMessageId === 'string' && row.clientMessageId
            ? row.clientMessageId
            : typeof row.metadata?.clientMessageId === 'string' && row.metadata.clientMessageId
              ? row.metadata.clientMessageId
              : undefined
          if (clientMessageId && !row.metadata?.senderParticipantId && (!row.metadata?.steerSource || row.metadata.steerSource === 'user') &&
            (!row.metadata?.rootRunId || row.metadata.rootRunId === currentRun.runId) && (!row.conversationId || row.conversationId === currentRun.turnId)) {
            acknowledgeSteer(currentRun.sessionId, clientMessageId, currentRun.runId)
          }
          const followup = normalizeRootFollowupMessage(row)
          if (row.id) displayLiveTurnIdsRef.current.add(followup?.rootRunId === currentRun.runId && followup.turnId === currentRun.turnId
            ? currentRun.userMessageId : row.id)
          setMessages(prev => scopeIsCurrent(eventScope) ? applyProjectedUserMessage(prev, row, currentRun) : prev, { row, currentRun, eventScope })
        }
        return
      }
      if (event.payload.userMsgId || event.payload.assistantMsgId) {
        if (event.payload.userMsgId) displayLiveTurnIdsRef.current.add(event.payload.userMsgId)
        const ids = { ...optimisticIdsRef.current }
        const activeRunId = activeRunIdRef.current
        flushStreamPatches()
        setMessages((prev) => {
          if (!scopeIsCurrent(eventScope)) return prev
          const updated = prev.map(message => event.payload.userMsgId && message.id === ids.userId ? { ...message, id: event.payload.userMsgId } : message)
          return event.payload.assistantMsgId && activeRunId ? bindProjectedAssistantId(updated, activeRunId, event.payload.assistantMsgId) : updated
        }, { event, ids, activeRunId, eventScope })
        // React may apply these queued updaters after subsequent SSE frames. Never mutate a captured ID map.
        optimisticIdsRef.current = {
          ...ids,
          ...(event.payload.userMsgId ? { userId: event.payload.userMsgId } : {}),
          ...(event.payload.assistantMsgId ? { assistantId: event.payload.assistantMsgId } : {})
        }
        return
      }

      // 整表保持全局同步；归属只决定清单固定显示在哪一轮。
      const todoFrame = event.payload.todo
      if (todoFrame && Array.isArray(todoFrame.todos)) {
        updateTodos(todoFrame.todos, { runId: todoFrame.runId, turnId: todoFrame.turnId })
        return
      }

      const payload = event.payload
      if (hasAgentCatalogueChange(payload.toolEnd ?? payload.toolResult)) notifyAgentCatalogueChanged(eventScope.source)
      const resourceChange = resourceCatalogueChange(payload.toolEnd ?? payload.toolResult)
      if (resourceChange) notifyResourceCatalogueChanged(resourceChange, eventScope.source)
      if (eventScope.sessionId) {
        const rawToolResult = (payload.toolEnd ?? payload.toolResult) as {
          metadata?: { change?: unknown; changes?: unknown }
          commandJob?: { changes?: unknown }
        } | undefined
        const mutatedFiles = mergeFileChanges(
          payload.fileChange,
          rawToolResult?.metadata?.change,
          rawToolResult?.metadata?.changes,
          rawToolResult?.commandJob?.changes
        )
        const mutatedPaths = mutatedFiles.map(change => change.path).filter(Boolean)
        if (mutatedPaths.length) requestSessionPreviews(eventScope.source, eventScope.sessionId, mutatedPaths)
      }
      const receipt = { now: Date.now(), fallbackId: newId() }
      const ownerRunId = activeRunIdRef.current ?? undefined
      const rawPlanTool = payload.toolEnd ?? payload.toolResult ?? payload.toolCall
      if (rawPlanTool && typeof rawPlanTool === 'object' && 'id' in rawPlanTool && 'name' in rawPlanTool &&
        typeof rawPlanTool.id === 'string' && typeof rawPlanTool.name === 'string' && ['plan_update', 'todo_create', 'todo_update', 'todo_delete'].includes(rawPlanTool.name)) {
        const raw = rawPlanTool as { id: string; success?: unknown; status?: unknown }
        if (raw.success === true || raw.status === 'succeeded' || raw.status === 'done') {
          const owner = ownerRunId ? `run:${ownerRunId}` : undefined
          if (owner) {
            todoToolOwnersRef.current.set(raw.id, owner)
            lastTodoToolRef.current = raw.id
          }
        }
      }
      if (
        payload.commandOutputDelta &&
        !payload.finalResult &&
        !payload.usage &&
        !payload.toolEnd &&
        !payload.toolResult &&
        !payload.toolStart &&
        !payload.toolCall &&
        !payload.toolArgs &&
        !payload.content &&
        !payload.thinking &&
        !payload.fileChange &&
        !payload.mcpElicitation &&
        !payload.mcpEvent &&
        !(payload as { guardianReview?: unknown }).guardianReview &&
        !normalizePending(payload)
      ) {
        scheduleCommandOutputDelta(payload.commandOutputDelta, receipt, (prev, merged, latestReceipt) => {
          if (!scopeIsCurrent(eventScope)) return prev
          return patchLastAssistant(prev, (msg) => ({
            ...(msg.startedAt ? {} : { startedAt: latestReceipt.now }),
            ...reducePayload(msg, { commandOutputDelta: merged }, latestReceipt)
          }))
        })
        return
      }
      if (payload.mcpElicitation || payload.mcpEvent) {
        if (scopeIsCurrent(eventScope)) {
          if (payload.mcpElicitation) {
            const elicitation = payload.mcpElicitation
            setPendingMcpElicitations((prev) => reduceMcpElicitations(prev, elicitation))
          }
          if (payload.mcpEvent) {
            const mcpEvt = payload.mcpEvent
            setMcpEventState((prev) => reduceMcpServerEvent(prev, mcpEvt, receipt.now))
          }
        }
        if (
          !payload.content &&
          !payload.thinking &&
          !payload.fileChange &&
          !payload.commandOutputDelta &&
          !payload.finalResult &&
          !payload.usage &&
          !payload.toolCall &&
          !payload.toolEnd &&
          !payload.toolResult &&
          !(payload as { guardianReview?: unknown }).guardianReview &&
          !normalizePending(payload)
        ) {
          return
        }
      }
      // 流式数据帧走节流队列：高频 content/thinking delta 攒 80ms 合并一次渲染
      scheduleStreamPatch((prev) => {
        if (!scopeIsCurrent(eventScope)) return prev
        if (payload.finalResult) return applyProjectedFinalResult(prev, payload.finalResult)
        if (payload.usage && ownerRunId) return applyProjectedUsage(prev, payload.usage, ownerRunId)
        const result = payload.toolEnd ?? payload.toolResult
        // Approval frames can also carry tool results; preserve their pending interaction first.
        const updated = result && !normalizePending(payload) ? applyToolResult(prev, result, ownerRunId) : prev
        if (updated !== prev) return updated
        return patchLastAssistant(prev, (msg) => ({
          // 首个数据帧即本轮真实起点：起流到首帧之间的建连耗时不计入使用时间
          ...(msg.startedAt ? {} : { startedAt: receipt.now }),
          ...reducePayload(msg, payload, receipt)
        }))
      }, { payload, receipt, ownerRunId, eventScope })
    }
  }, [flushStreamPatches, scheduleCommandOutputDelta, scheduleStreamPatch, recoveryLoop, recoveryScope, scopeIsCurrent, commandOwner, idleRootDiscovery, historyMutationGuard, publishedUsageRefresh, rejectOutgoingSend, acknowledgeOutgoingSend])

  /** 统一起流：设置激活流 ID 并发出请求 */
  const runStream = useCallback(async (body: Record<string, unknown>, onAdmitted?: OnChatSendAdmitted) => {
    assertEngineSource(renderSource)
    invalidateRecovery()
    const scope = recoveryScope(typeof body.sessionId === 'string' ? body.sessionId : '')
    const streamId = newId()
    activeStreamRef.current = streamId
    waitingStreamIdRef.current = null
    settledStreamIdRef.current = null
    consumedEventIdRef.current = null
    activeSessionRef.current = typeof body.sessionId === 'string' ? body.sessionId : null
    viewSessionRef.current = activeSessionRef.current
    const newSubmission = typeof body.message === 'string' && !body.toolResponse
    const submission = newSubmission ? {
      streamId, scope, knownRunIds: new Set(rootRunsRef.current.keys()),
      firstTurn: restoredEmptySessionRef.current === scope.sessionId && rootRunsRef.current.size === 0,
      admitted: false, onAdmitted
    } : null
    if (submission) outgoingSendRef.current = submission
    let dispatched = false
    try {
    if (imageEditBaseForChat(body)) await requireImageFeature('imageEditBase', renderSource)
    if (newSubmission && body.requiredModelKind === 'image') {
      await requireImageProtocol(body.requiredImageHostModel ? 'responses' : 'images', renderSource)
      if (Array.isArray(body.attachments) && body.attachments.length) await requireImageFeature('imageReferenceEditing', renderSource)
    } else if (newSubmission) {
      if (body.imageGenerationModelRef) await requireImageFeature('delegatedImageGeneration', renderSource)
      if (body.videoGenerationModelRef) await requireImageFeature('delegatedVideoGeneration', renderSource)
      if (body.audioTtsModelRef) await requireImageFeature('delegatedAudioGeneration', renderSource)
      if (body.audioTranscriptionModelRef) await requireImageFeature('delegatedAudioTranscription', renderSource)
      if (body.audioMusicModelRef) await requireImageFeature('delegatedAudioMusicGeneration', renderSource)
    }
    const protocol = await engine.getSubagentProtocol()
    if (!scopeIsCurrent(scope) || activeStreamRef.current !== streamId) {
      if (newSubmission) throw new ChatRequestRejectedError('会话已切换或发送已取消，消息尚未发出')
      return
    }
    dispatched = true
    const result = await engine.startStream({
      ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}),
      streamId,
      path: '/chat',
      body,
      // A Work stream may be resumed while its surface is hidden behind Code;
      // derive the profile from the hook owner so a mode switch cannot turn a
      // general-profile run into a Code-profile resume.
      toolProfile: 'general'
    })
    if (result?.rejection) throw new ChatRequestRejectedError(result.rejection.message)
    if (submission && !submission.admitted) throw new Error('尚未取得这条消息的接纳确认，原稿已保留，请先核对任务状态')
    } catch (error) {
      if (error instanceof ChatRequestRejectedError || newSubmission && !dispatched) {
        const rejection = error instanceof ChatRequestRejectedError ? error
          : new ChatRequestRejectedError(error instanceof Error ? error.message : '请求未能发出，请重试')
        rejectOutgoingSend(streamId, rejection.message)
        throw rejection
      }
      if (!scopeIsCurrent(scope) || activeStreamRef.current !== streamId) return
      flushStreamPatches()
      activeStreamRef.current = null
      setHistoryError(error instanceof Error ? error.message : '连接中断，正在重新连接')
      if (scope.sessionId) {
        recoveryLoop.retry(scope)
        void recoverRef.current(scope.sessionId)
      }
      throw error
    }
  }, [commandOwner, renderSource, invalidateRecovery, recoveryLoop, recoveryScope, scopeIsCurrent, rejectOutgoingSend, flushStreamPatches])

  const send = useCallback(
    async (text: string, options: SendOptions, onAdmitted?: OnChatSendAdmitted) => {
      assertEngineSource(renderSource)
      const trimmed = text.trim()
      // Remote attachments are uploaded into the server session workspace by
      // useAttachments; keep their registered paths when constructing chat
      // requests. Only local workspace paths remain mode-gated below.
      const attachments = options.attachments ?? []
      if ((!trimmed && attachments.length === 0)) return

      // 顺手记下「这条会话在哪个项目里」——会话历史面板的「打开项目目录」靠它
      const workspacePath = options.workspacePaths?.[0]
      if (!isRemoteEngine() && options.sessionId && workspacePath) {
        patchSessionMeta(options.sessionId, { workspacePath })
      }

      if (activeStreamRef.current && activeStreamRef.current === settledStreamIdRef.current) {
        const settledStream = activeStreamRef.current
        activeStreamRef.current = null
        settledStreamIdRef.current = null
        void engine.abortStream(settledStream).catch(() => {})
      }
      if (hasSessionWork(options.sessionId)) {
        // When no live stream or stop flight is active, a leftover recovery loop or
        // stale activeRunId from before an engine restart should not permanently block sends.
        if (!activeStreamRef.current && !stoppingRef.current) {
          invalidateRecovery()
          activeRunIdRef.current = null
        } else {
          throw new ChatRequestRejectedError('当前任务正在运行，请使用本轮补充或待发队列')
        }
      }
      if (options.sessionId && !(await flushPendingDeleteRef.current(options.sessionId))) {
        throw new ChatRequestRejectedError('上一条删除未能同步，请重试后再发送')
      }
      await sendInternalRef.current(trimmed, options, onAdmitted)
    },
    [renderSource, hasSessionWork, invalidateRecovery]
  )

  /**
   * 合并发送：把队列中尚未发出的消息与本条合并成一条（正文用空行拼接）。
   * 本条已在流中时合并队列全部；本条未发送时只合并队列。
   */
  const mergeAndSend = useCallback(
    async (_text: string, _options: SendOptions): Promise<void> => {
      assertEngineSource(renderSource)
      throw new ChatRequestRejectedError('Work 使用任务队列，请从当前任务发送待发消息')
    },
    [renderSource]
  )

  const flushQueue = useCallback(async () => {
    // The retired Code chat had its own durable queue. Work owns queue
    // dispatch through work-next-turn-queue and does not use this hook API.
  }, [])

  const sendInternal = useCallback(
    async (text: string, options: SendOptions, onAdmitted?: OnChatSendAdmitted) => {
      assertEngineSource(renderSource)
      const trimmed = text.trim()
      const attachments = options.attachments ?? []
      // 允许「只发附件不发文字」：多模态模型的常见用法就是丢张图让它看
      if ((!trimmed && attachments.length === 0) || hasSessionWork(options.sessionId)) return
      selectView(options.sessionId)

      const now = Date.now()
      const userMessage: ChatMessage = {
        id: newId(),
        role: 'user',
        content: trimmed,
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt: now,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(options.imageEditBase ? { imageEditBase: options.imageEditBase } : {})
      }
      const assistantMessage: ChatMessage = {
        id: newId(),
        role: 'assistant',
        content: '',
        thinking: '',
        tools: [],
        items: [],
        status: 'streaming',
        createdAt: now + 1,
        // 记下本轮实际请求的模型，供每轮问答末尾展示
        ...(options.model ? { modelId: options.model } : {})
      }

      activeRunIdRef.current = null
      optimisticIdsRef.current = { userId: userMessage.id, assistantId: assistantMessage.id }
      displayLiveTurnIdsRef.current.add(userMessage.id)
      setMessages((prev) => [...prev, userMessage, assistantMessage], [userMessage, assistantMessage])
      setStreaming(true)

      await dispatchChatRequest(body => runStream(body, onAdmitted), trimmed, options, isRemoteEngine())
    },
    [runStream, renderSource, hasSessionWork, selectView]
  )

  // Bridge the later declaration without writing the ref during render.
  /* eslint-disable react-hooks/immutability */
  useEffect(() => {
    sendInternalRef.current = sendInternal
  })
  /* eslint-enable react-hooks/immutability */

  /**
   * 回放引擎历史。
   *
   * 流式进行中不回放（会覆盖正在生成的消息）；拉取失败静默处理 ——
   * 启动时引擎可能尚未就绪，等下一次会话变化仍有机会。
   */
  const prepareInView = useCallback((snapshot: ChatRecoverySnapshot, source: number, current: () => boolean): Promise<ChatRecoverySnapshot> => {
    const control = createPublishedRecoveryControl()
    publishedHydrationRef.current?.cancel()
    publishedControlRef.current?.cancel()
    publishedControlRef.current = control
    let active = false, finished = false, settled = false
    let latest: ChatRecoverySnapshot | undefined
    let resolve!: (preview: ChatRecoverySnapshot) => void, reject!: (cause: unknown) => void
    const ready = new Promise<ChatRecoverySnapshot>((done, fail) => { resolve = done; reject = fail })
    const buffer = createPublishedHydrationBuffer<ChatMessage[]>({ current,
      exhausted: () => {
        control.cancel()
        if (current()) setPublishedRecovery(previous => previous ? { ...previous, phase: 'cancelled',
          message: '实时更新较多，已暂停较早记录加载；当前任务继续更新，可重新同步记录' } : previous)
      }
    })
    const publish = (preview: ChatRecoverySnapshot): void => {
      if (!current() || !buffer.valid()) return
      latest = preview
      if (!active) return
      flushStreamPatches()
      // Only replace the fixed prefix. Reapply each already accepted live
      // message edit, while todos, ownership and scalar billing stay live.
      commitMessages(buffer.rebase(restoreChatSnapshot(preview).messages))
    }
    const hydration = { snapshotId: snapshot.subagentProjectionArchive!.snapshotId, sessionId: snapshot.sessionId, source, buffer,
      active: () => active,
      activate: () => { active = true; if (latest) publish(latest); if (finished) buffer.finish() },
      cancel: () => { buffer.cancel(); control.cancel() }
    }
    publishedHydrationRef.current = hydration
    void preparePublishedSnapshot(snapshot, source, () => { if (!current()) throw new Error('会话或连接已切换') }, {
      signal: control.signal, waitForBody: control.waitForBody,
      progress: (preview, progress) => {
        if (!current() || !buffer.valid()) return
        latest = preview
        setPublishedRecovery(progress)
        if (!settled) { settled = true; resolve(preview) }
        else publish(preview)
      }
    }).then(() => { finished = true; if (active) buffer.finish() }, cause => {
      if (!settled) { settled = true; reject(cause) }
      if (current()) setPublishedRecovery(previous => previous ? { ...previous,
        phase: cause instanceof PublishedRecoveryCancelledError ? 'cancelled' : 'failed',
        message: previous.message ?? (cause instanceof Error ? cause.message : '记录恢复失败，请重新同步') } : previous)
      buffer.cancel()
    }).finally(() => {
      if (publishedControlRef.current === control) publishedControlRef.current = null
    })
    return ready
  }, [flushStreamPatches])
  const activatePublishedSnapshot = useCallback((snapshot: ChatRecoverySnapshot, source: number): void => {
    const hydration = publishedHydrationRef.current
    if (hydration && hydration.source === source && hydration.sessionId === snapshot.sessionId &&
      hydration.snapshotId === snapshot.publishedUsage?.snapshotId) hydration.activate()
  }, [])
  const loadDisplayTurn = useCallback((sessionId: string, userMessageId?: string, options: DisplayReadOptions = {}): Promise<boolean> => {
    const { complete = false, background = false, fullBodies = false, processPage, signal, onTranscript } = options
    if (commandOwner !== 'work' || !sessionId || !isEngineReady() || renderSource !== getEngineSource() ||
      viewSessionRef.current !== sessionId) return Promise.resolve(false)
    const scope = recoveryScope(sessionId)
    // Until DELETE settles the engine still serves the old turn, including on tail refresh.
    const current = (): boolean => !signal?.aborted && scopeIsCurrent(scope) && !historyMutationGuard.blocked(scope) &&
      pendingDeleteRef.current?.sessionId !== sessionId
    if (!current()) return Promise.resolve(false)
    const read = async (scheduledCurrent: () => boolean): Promise<boolean> => {
      const valid = (): boolean => current() && scheduledCurrent()
      if (valid() && !background) setDisplayHistoryError(null)
      try {
        const previous = displayHistoryRef.current
        const boundBodies = (cache: DisplayHistoryCache): DisplayHistoryCache => {
          if (complete) return cache
          const keep = new Set(cache.page.turns.slice(-6).map(turn => turn.userMessageId))
          const viewport = displayViewportRef.current
          const visible = viewport?.sessionId === sessionId ? viewport.ids : []
          for (const id of visible) keep.add(id)
          for (const id of cache.page.loadedTurnIds) keep.add(id)
          const active = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
          if (active?.userMessageId) keep.add(active.userMessageId)
          if (userMessageId) keep.add(userMessageId)
          return boundDisplayHistoryBodies(cache, keep, undefined, undefined, userMessageId ?? visible[0])
        }
        const ingestDisplayRuns = (cache: DisplayHistoryCache): void => {
          for (const run of cache.page.rootRuns ?? []) {
            const prior = rootRunsRef.current.get(run.runId)
            const merged = prior ? mergeRootRun(prior, run) : run
            if (merged !== prior) rootRunsRef.current.set(run.runId, merged)
          }
          // Display paging is allowed to forget old bodies, so it must also
          // forget their run metadata. Keeping a 5,000-run ledger here would
          // defeat the bounded transcript cache even though only a few turns
          // are mounted. Retain the current page, the active run, and a small
          // latest recovery window for status/retry decisions.
          const keep = new Set((cache.page.rootRuns ?? []).map(run => run.runId))
          if (activeRunIdRef.current) keep.add(activeRunIdRef.current)
          const latest = [...rootRunsRef.current.values()]
            .sort((left, right) => right.seq - left.seq || right.updatedAt - left.updatedAt)
            .slice(0, 12)
          for (const run of latest) keep.add(run.runId)
          for (const runId of rootRunsRef.current.keys()) if (!keep.has(runId)) rootRunsRef.current.delete(runId)
        }
        // The queue may have filled this gap since the requesting render.
        if (background && previous?.sessionId === sessionId && valid()) {
          if (complete && !userMessageId && previous.page.turns.every(turn => previous.bodies.has(turn.userMessageId))) return true
          if (!complete && userMessageId && previous.bodies.has(userMessageId)) return true
        }
        // Explicit reveals and export request ordinary rows. Only viewport
        // reads and a process page opt in to the smaller display projection.
        const windowed = !fullBodies && (background || !complete && (!userMessageId || processPage !== undefined))
        const selectedTurnIds = onTranscript && complete ? options.selectedTurnIds : undefined
        const sparse = selectedTurnIds && previous && selectedTurnIds.size * 2 < previous.page.turns.length
        let limit = (userMessageId && !complete) || sparse ? 1 : 10
        if (background && userMessageId && !complete && previous) {
          const start = previous.page.turns.findIndex(turn => turn.userMessageId === userMessageId)
          while (start >= 0 && limit < 5 && start + limit < previous.page.turns.length &&
            !previous.bodies.has(previous.page.turns[start + limit].userMessageId)) limit++
        }
        const loaded = await loadCompleteDisplayHistory({ sessionId, previous, userMessageId, complete, limit, fullBodies, allowProcessWindows: windowed, selectedTurnIds,
          current: valid,
          onPage: !complete || onTranscript ? undefined : cache => {
            if (!valid()) return
            const bounded = boundBodies(cache)
            ingestDisplayRuns(bounded)
            publishDisplayHistory(bounded, background)
          },
          request: (anchor, limit, index?: DisplayHistoryPage) => engine.request<unknown>({ method: 'GET', path: '/conversation/display',
            query: { sessionId, initialDisplay: fullBodies ? '0' : '1', limit: String(limit), groupRootFollowups: 'true', groupSteers: 'true',
              ...(windowed ? { displayMode: 'window' } : {}),
              ...(typeof processPage === 'number' && anchor === userMessageId ? { processPage: String(processPage) } : {}),
              ...(index ? { includeTurns: '0', indexRevision: index.revision, indexMutationRevision: index.mutationRevision } : {}),
              ...(anchor ? { anchorMessageId: anchor } : {}) } }) })
        if (!loaded || !valid()) return false
        const { cache: loadedCache, missingAnchor } = loaded
        if (onTranscript) {
          if (missingAnchor) return false
          onTranscript(mergeDisplayHistory(loadedCache, messagesRef.current, displayLiveTurnIdsRef.current,
            [...rootRunsRef.current.values()]), loadedCache.page.turns, [...loadedCache.bodies.keys()])
          return true
        }
        const cache = boundBodies(loadedCache)
        ingestDisplayRuns(cache)
        displayUnsupportedRef.current = false
        const mutated = previous?.sessionId === sessionId && previous.page.mutationRevision !== cache.page.mutationRevision
        if (mutated) {
          // An externally edited/deleted old turn cannot stay authoritative
          // merely because this viewer observed it before the mutation.
          const running = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
          for (const turn of previous.page.turns) if (turn.userMessageId !== running?.userMessageId ||
            !['running', 'waiting'].includes(running.status)) displayLiveTurnIdsRef.current.delete(turn.userMessageId)
        }
        publishDisplayHistory(cache, background)
        if (missingAnchor && !background) setDisplayHistoryError('这轮对话已被删除或回退，已刷新对话列表')
        else if (valid()) setDisplayHistoryError(null)
        return !missingAnchor && (!userMessageId || cache.bodies.has(userMessageId))
      } catch (cause) {
        if (valid()) {
          const unsupported = cause instanceof DisplayHistoryUnsupportedError
          displayUnsupportedRef.current = unsupported
          // Background viewport prefetches report retryable failures locally on
          // the affected row instead of interrupting reading with a top banner.
          if ((!background && typeof processPage !== 'number' && !onTranscript) || unsupported) {
            setDisplayHistoryError(cause instanceof Error ? cause.message : '加载完整对话失败，请重试')
          }
        }
        return false
      }
    }
    if (background && complete && !userMessageId) return displayReadQueueRef.current.recover(read)
    if (background) return displayReadQueueRef.current.request(read, true)
    const epoch = displayForegroundEpochRef.current
    displayForegroundCountRef.current += 1
    setDisplayHistoryLoading(true)
    const result = displayReadQueueRef.current.request(read)
    return result.finally(() => {
      if (epoch !== displayForegroundEpochRef.current) return
      displayForegroundCountRef.current = Math.max(0, displayForegroundCountRef.current - 1)
      if (displayForegroundCountRef.current === 0) setDisplayHistoryLoading(false)
    })
  }, [commandOwner, historyMutationGuard, publishDisplayHistory, recoveryScope, renderSource, scopeIsCurrent])
  let latestUserId: string | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'user') {
      latestUserId = messages[index].id
      break
    }
  }
  useEffect(() => {
    const sessionId = viewSessionRef.current
    if (commandOwner !== 'work' || !sessionId || restoredSessionRef.current !== sessionId || displayUnsupportedRef.current) return
    const key = `${sessionId}\0${latestUserId ?? ''}\0${streaming ? 1 : 0}\0${displayRefreshVersion}`
    if (hydratedDisplayKeyRef.current === key) {
      hydratedDisplayKeyRef.current = null
      return
    }
    void loadDisplayTurn(sessionId)
  }, [commandOwner, latestUserId, streaming, displayRefreshVersion, loadDisplayTurn])
  const restoreSession = useCallback((sessionId: string): Promise<RecoveryRestoreResult<ChatRecoverySnapshot>> => {
    if (!sessionId || !isEngineReady() || renderSource !== getEngineSource()) return Promise.resolve({ kind: 'stale' })
    selectView(sessionId)
    const scope = recoveryScope(sessionId)
    if (activeStreamRef.current) return Promise.resolve({ kind: 'attached' })
    return snapshotReads.read(scope, async () => {
    await flushPendingDeleteRef.current(sessionId)
    if (!scopeIsCurrent(scope) || !isEngineReady()) return { kind: 'stale' }
    const source = scope.source
    const generation = ++historyRequestRef.current
    const current = () => scopeIsCurrent(scope) && generation === historyRequestRef.current && !activeStreamRef.current
    const started = performance.now()
    let stage = 'capabilities'
    // Only fixed labels, numeric codes and duration. No request, message or session identifiers.
    const recordFailure = (code: number): void => {
      console.warn('[chat-recovery] snapshot failed', { stage, code: Number.isFinite(code) ? code : 0, elapsedMs: Math.round(performance.now() - started) })
    }
    try {
      const capabilities = await engine.getSubagentCapabilities()
      const protocol = capabilities.protocol
      if (!current()) return { kind: 'stale' }
      stage = 'request'
      const [result] = await Promise.all([
        engine.request<ChatRecoverySnapshot>({ ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}), method: 'GET', path: '/chat/snapshot',
          query: { sessionId, ...(commandOwner === 'work' ? { initialDisplay: '1', displayMode: 'window' } : {}),
            ...(capabilities.childRecovery ? { childRecoveryProtocol: 1 } : commandOwner === 'work' ? { liveDisplay: '1' } : {}) } }),
        capabilities.childRecovery ? Promise.resolve() : refreshSubagentRuns(sessionId).catch(() => {})
      ])
      if (!current()) return { kind: 'stale' }
      if (!result.ok || !result.data || result.data.schemaVersion !== 1 || result.data.sessionId !== sessionId ||
        result.data.eventId !== null && !parseEngineStreamCursor(result.data.eventId)) {
        if (result.ok) stage = 'validation'
        recordFailure(result.code)
        const message = !result.ok && result.message ? result.message : '无法读取任务历史，正在重新连接'
        setHistoryError(message)
        const failure = result.ok ? 'retry' : recoveryFailure(result.code, message)
        if (typeof failure === 'object') sessionViewCache.invalidate(source, getEngineStorageKey(), sessionId)
        return typeof failure === 'object' ? { kind: 'blocked', message: failure.blocked } : { kind: 'retry' }
      }
      stage = 'child-recovery'
      const snapshot = capabilities.childRecovery
        ? await prepareInView(result.data, source, () => scopeIsCurrent(scope) && generation === historyRequestRef.current)
        : result.data
      if (!current()) return { kind: 'stale' }
      stage = 'replay'
      const restored = restoreChatSnapshot(snapshot)
      displayLiveTurnIdsRef.current.clear()
      if (snapshot.source !== 'persisted' && snapshot.run) displayLiveTurnIdsRef.current.add(snapshot.run.userMessageId)
      setHistoryCompacted(Boolean(snapshot.historyCompacted) || snapshot.history.some(row =>
        row.role === 'system' && row.metadata?.isCompactSummary === true))
      setForkOrigin(snapshot.forkOrigin ?? null)
      setArchiveExpanded(false)
      archiveWindowRef.current = undefined
      archiveLoadingRef.current = null
      setArchiveRemaining(null)
      setArchivePage(null)
      setArchiveLoading(false)
      setArchiveError(null)
      for (const job of snapshot.commandJobs ?? []) ingestCommandJob(job)
      for (const run of snapshot.subagentRuns ?? []) ingestSubagentRun(run)
      rootRunsRef.current.clear()
      const recoveryRuns = snapshot.executionRecovery?.schemaVersion === 1
        ? snapshot.executionRecovery.runs
        : snapshot.runs
      for (const run of recoveryRuns) rootRunsRef.current.set(run.runId, run)
      // Keep the visible projection authoritative when a live/published
      // snapshot carries a newer run than the recovery index.
      for (const run of snapshot.runs) {
        const previous = rootRunsRef.current.get(run.runId)
        const merged = previous ? mergeRootRun(previous, run) : run
        if (merged !== previous) rootRunsRef.current.set(run.runId, merged)
      }
      if (snapshot.run) rootRunsRef.current.set(snapshot.run.runId, snapshot.run)
      if (snapshot.executionRun) rootRunsRef.current.set(snapshot.executionRun.runId, snapshot.executionRun)
      const configuredRun = snapshot.executionRun ?? snapshot.run ?? [...snapshot.runs].filter(run => run.sessionId === sessionId).sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0]
      setSessionModel({ source, sessionId, modelId: configuredRun?.modelId, runId: configuredRun?.runId, requestConfig: normalizeRootRunRequestConfig(configuredRun?.requestConfig), compaction: normalizeRootRunCompaction(configuredRun?.compaction) })
      const activeRun = snapshot.executionRun ?? snapshot.run
      // Keep the current stopped decision addressable without marking it as streaming.
      activeRunIdRef.current = activeRun && ['running', 'waiting'].includes(activeRun.status) ? activeRun.runId
        : configuredRun?.status === 'cancelled' && configuredRun.sessionId === sessionId &&
          configuredRun.pending.some(item => item.status === 'pending') ? configuredRun.runId : null
      activeSessionRef.current = sessionId
      todoLedgerRef.current.reset()
      todoToolOwnersRef.current = sessionTodoToolOwners(restored.messages)
      lastTodoToolRef.current = restored.messages.flatMap(message => message.tools).findLast(tool => todoToolOwnersRef.current.has(tool.id))?.id ?? null
      consumedEventIdRef.current = snapshot.eventId
      optimisticIdsRef.current = {}
      for (const message of restored.messages) for (const tool of message.tools) {
        if (tool.subagent) ingestSubagentRun(tool.subagent)
        if (tool.commandJob) ingestCommandJob(tool.commandJob)
      }
      const restoredMessages = attachCommandJobs(attachSubagentRuns(restored.messages, getSubagentRuns(sessionId), true), getCommandJobs(sessionId), sessionId)
      commitUsageAnchor(createSessionUsageAnchor(restoredMessages, snapshot.sessionUsage, snapshot.sessionSubagentUsage, snapshot.subagentRuns, snapshot.publishedUsage))
      commitMessages(restoredMessages)
      activatePublishedSnapshot(snapshot, source)
      setCommandJobs(getCommandJobs(sessionId))
      // Recovery has no per-item frames: stamping the whole table with the last
      // plan tool or the running root would hang an old plan under a new turn.
      todoLedgerRef.current.update({ todos: restored.todos })
      todoLedgerRef.current.attribute(restored.todoOrigins)
      setTodos(restored.todos)
      setHistoryError(null)
      setRecoveryNoticeState(notice => snapshotRecoveryNotice(snapshot, notice))
      setStreaming((snapshot.executionRun ?? snapshot.run)?.status === 'running')
      const isEmptySession = !rootRunsRef.current.size && !snapshot.history.length && !snapshot.historyCompacted && !snapshot.forkOrigin
      if (isEmptySession) resetDisplayHistory()
      restoredSessionRef.current = sessionId
      restoredEmptySessionRef.current = isEmptySession ? sessionId : null
      viewStaleRef.current = false
      hydratedDisplayKeyRef.current = null
      bumpDisplayRefreshVersion()
      const initial = commandOwner === 'work' && !historyMutationGuard.blocked(scope) && !pendingDeleteRef.current
        ? snapshotDisplayCache(snapshot, displayHistoryRef.current) : null
      if (initial) {
        for (const run of initial.page.rootRuns ?? []) {
          const prior = rootRunsRef.current.get(run.runId)
          const merged = prior ? mergeRootRun(prior, run) : run
          if (merged !== prior) rootRunsRef.current.set(run.runId, merged)
        }
        displayUnsupportedRef.current = false
        publishDisplayHistory(initial)
        setDisplayHistoryError(null)
        const lastUser = restoredMessages.findLast(message => message.role === 'user')
        hydratedDisplayKeyRef.current = `${sessionId}\0${lastUser?.id ?? ''}\0${(snapshot.executionRun ?? snapshot.run)?.status === 'running' ? 1 : 0}\0${displayRefreshVersionRef.current}`
      }
      return { kind: 'restored', snapshot }
    } catch (cause) {
      if (!current()) return { kind: 'stale' }
      if (cause instanceof PublishedRecoveryCancelledError) return { kind: 'blocked', message: cause.message }
      const message = cause instanceof Error ? cause.message : '无法读取任务历史，正在重新连接'
      setHistoryError(message)
      const code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'number' ? cause.code : 0
      recordFailure(code)
      const failure = recoveryFailure(code, message)
      if (typeof failure === 'object') sessionViewCache.invalidate(source, getEngineStorageKey(), sessionId)
      return typeof failure === 'object' ? { kind: 'blocked', message: failure.blocked } : { kind: 'retry' }
    }
    })
  }, [activatePublishedSnapshot, bumpDisplayRefreshVersion, commitMessages, commitUsageAnchor, prepareInView, publishDisplayHistory, recoveryScope, renderSource, selectView, setArchiveExpanded, setArchivePage, setArchiveRemaining, setForkOrigin, setHistoryCompacted, setHistoryError, setRecoveryNoticeState, setSessionModel, setStreaming, setTodos, snapshotReads, scopeIsCurrent])

  useEffect(() => {
    let lastReport: ReturnType<typeof getRevertReport> = null
    return subscribeReverts(() => {
      const sessionId = viewSessionRef.current
      if (!sessionId || renderSource !== getEngineSource()) return
      const report = getRevertReport(sessionId)
      if (!report || report === lastReport) return
      lastReport = report
      // Message rollback owns its refresh and truncation. Standalone file
      // decisions also revoke deliveries, so they must refresh the transcript.
      if (historyMutationGuard.blocked(recoveryScope(sessionId)) || hasSessionWork(sessionId)) return
      invalidateRecovery()
      resetDisplayHistory()
      void restoreSession(sessionId)
    })
  }, [renderSource, restoreSession, recoveryScope, historyMutationGuard, hasSessionWork, invalidateRecovery, resetDisplayHistory])

  const loadArchive = useCallback(async (sessionId: string, action: ArchivePageAction = 'older'): Promise<void> => {
    if (!sessionId || !isEngineReady() || renderSource !== getEngineSource() || hasSessionWork(sessionId) || archiveLoadingRef.current || historyMutationGuard.blocked(recoveryScope(sessionId))) return
    const source = getEngineSource()
    const generation = ++historyRequestRef.current
    const loading = {}
    archiveLoadingRef.current = loading
    setArchiveLoading(true)
    setArchiveError(null)
    const current = () => source === getEngineSource() && generation === historyRequestRef.current && viewSessionRef.current === sessionId && !activeStreamRef.current
    try {
      const window = await loadArchiveWindow(async (page, pageSize) => {
        if (!current()) throw new Error('会话或连接已切换')
        const result = await engine.request<EngineHistoryRow[]>({ method: 'GET', path: '/conversation/archive', query: { sessionId, current: String(page), pageSize: String(pageSize) } })
        if (!current()) throw new Error('会话或连接已切换')
        return result
      }, sessionId, archiveWindowRef.current, action)
      const capabilities = await engine.getSubagentCapabilities()
      const protocol = capabilities.protocol
      if (!current()) return
      const result = await engine.request<ChatRecoverySnapshot>({ ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}), method: 'GET', path: '/chat/snapshot', query: { sessionId, ...(capabilities.childRecovery ? { childRecoveryProtocol: 1 } : {}) } })
      if (!current()) return
      if (!result.ok || !result.data || result.data.schemaVersion !== 1 || result.data.sessionId !== sessionId) throw new Error(result.message || '读取会话快照失败，请重试')
      const snapshot = capabilities.childRecovery && window.revision !== undefined
        ? await prepareInView({ ...result.data, history: archiveDisplayHistory(window, result.data.history) }, source, () => source === getEngineSource() && generation === historyRequestRef.current && viewSessionRef.current === sessionId && mountedRef.current)
        : result.data
      if (!current()) return
      const restored = restoreChatSnapshot({ ...snapshot, history: archiveDisplayHistory(window, snapshot.history), historyCompacted: false,
        ...(window.revision === undefined ? { source: 'persisted' as const, projection: [] } : {}) })
      for (const job of snapshot.commandJobs ?? []) ingestCommandJob(job)
      for (const run of snapshot.subagentRuns ?? []) ingestSubagentRun(run)
      for (const message of restored.messages) for (const tool of message.tools) {
        if (tool.subagent) ingestSubagentRun(tool.subagent)
        if (tool.commandJob) ingestCommandJob(tool.commandJob)
      }
      rootRunsRef.current.clear()
      for (const run of snapshot.runs) rootRunsRef.current.set(run.runId, run)
      if (snapshot.run) rootRunsRef.current.set(snapshot.run.runId, snapshot.run)
      if (snapshot.executionRun) rootRunsRef.current.set(snapshot.executionRun.runId, snapshot.executionRun)
      const configuredRun = snapshot.executionRun ?? snapshot.run ?? [...snapshot.runs].filter(run => run.sessionId === sessionId).sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0]
      setSessionModel({ source, sessionId, modelId: configuredRun?.modelId, runId: configuredRun?.runId, requestConfig: normalizeRootRunRequestConfig(configuredRun?.requestConfig), compaction: normalizeRootRunCompaction(configuredRun?.compaction) })
      todoLedgerRef.current.reset()
      todoToolOwnersRef.current = sessionTodoToolOwners(restored.messages)
      lastTodoToolRef.current = restored.messages.flatMap(message => message.tools).findLast(tool => todoToolOwnersRef.current.has(tool.id))?.id ?? null
      const restoredMessages = attachCommandJobs(attachSubagentRuns(restored.messages, getSubagentRuns(sessionId), window.revision !== undefined), getCommandJobs(sessionId), sessionId)
      commitUsageAnchor(createSessionUsageAnchor(restoredMessages, snapshot.sessionUsage, snapshot.sessionSubagentUsage, snapshot.subagentRuns, snapshot.publishedUsage))
      commitMessages(restoredMessages)
      activatePublishedSnapshot(snapshot, source)
      setCommandJobs(getCommandJobs(sessionId))
      todoLedgerRef.current.update({ todos: restored.todos })
      todoLedgerRef.current.attribute(restored.todoOrigins)
      setTodos(restored.todos)
      archiveWindowRef.current = window
      setArchiveRemaining((window.firstPage - 1) * ARCHIVE_PAGE_SIZE)
      setArchivePage({ firstPage: window.firstPage, lastPage: window.lastPage, totalPages: Math.max(1, Math.ceil(window.total / ARCHIVE_PAGE_SIZE)), unversioned: window.revision === undefined })
      setArchiveExpanded(true)
    } catch (error) {
      if (current()) setArchiveError(error instanceof Error ? error.message : '加载历史归档失败，请重试')
    } finally {
      if (archiveLoadingRef.current === loading) { archiveLoadingRef.current = null; setArchiveLoading(false) }
    }
  }, [renderSource, hasSessionWork, historyMutationGuard, recoveryScope, commitUsageAnchor, commitMessages, prepareInView, activatePublishedSnapshot, setArchiveExpanded, setArchivePage, setArchiveRemaining, setSessionModel, setTodos])

  const startResumedStream = useCallback(async (
    scope: RecoveryScope,
    eventId: string,
    isCurrent: () => boolean,
    fallbackRunning: () => boolean
  ): Promise<boolean> => {
    const protocol = await engine.getSubagentProtocol()
    if (!isCurrent()) return false
    const sessionId = scope.sessionId
    const streamId = 'resume-' + newId()
    activeStreamRef.current = streamId
    settledStreamIdRef.current = null
    activeSessionRef.current = sessionId
    setStreaming(true)
    // A resumed stream is a long-lived subscription. Awaiting the IPC call
    // here keeps Work's history gate closed until the server finishes, so
    // switching to another running task would remain stuck on "读取任务".
    // Stream frames still arrive through the shared event listener; only the
    // short-lived admission result is needed by the caller.
    const disconnected = (error?: unknown): void => {
      if (!isCurrent() || activeStreamRef.current !== streamId) return
      flushStreamPatches()
      activeStreamRef.current = null
      // Keep session/run ownership so Stop works even with no active subscription.
      setStreaming(fallbackRunning())
      setHistoryError(error instanceof Error ? error.message : '连接中断，正在重新连接')
      recoveryLoop.retry(scope)
    }
    void engine.startStream({ streamId, path: '/chat/stream', method: 'GET',
      ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}),
      toolProfile: 'general',
      query: { sessionId, lastEventId: eventId }, body: undefined }).then(result => {
        // IPC can fail before the stream reader is registered (for example
        // when the engine switches during recovery). Do not leave the task
        // permanently marked as streaming in that narrow window.
        if (!result.ok) disconnected()
      }).catch(disconnected)
    return true
  }, [flushStreamPatches, recoveryLoop, setHistoryError, setStreaming])

  /** Snapshot and watermark describe the same state; subscribe only after replacing the current turn. */
  const attemptRecovery = useCallback((lease: RecoveryLease): Promise<RecoveryOutcome> => recoverSnapshot(lease,
    () => restoreSession(lease.scope.sessionId), async (snapshot, subscription) => {
    await startResumedStream(
      subscription.scope,
      snapshot.eventId!,
      subscription.isCurrent,
      () => (snapshot.executionRun ?? snapshot.run)?.status === 'running'
    )
  }), [restoreSession, startResumedStream])

  const resumeStream = useCallback((sessionId: string, opts?: { force?: boolean }): Promise<boolean> => {
    if (!sessionId || !isEngineReady() || renderSource !== getEngineSource()) return Promise.resolve(false)
    if (opts?.force) {
      sessionViewCache.invalidate(getEngineSource(), getEngineStorageKey(), sessionId)
      if (viewSessionRef.current === sessionId) viewStaleRef.current = true
    }
    selectView(sessionId)
    if (activeStreamRef.current) return Promise.resolve(true)
    // A caller retry after authentication/session repair is an explicit new
    // attempt; the blocked generation never spins by itself.
    if (recoveryLoop.state().phase === 'blocked') recoveryLoop.cancel()
    return recoveryLoop.resume(recoveryScope(sessionId))
  }, [selectView, recoveryLoop, recoveryScope, renderSource])

  const reconcileCachedView = useCallback(async (sessionId: string, activity?: SessionTaskActivity): Promise<boolean> => {
    if (!sessionId || !isEngineReady() || renderSource !== getEngineSource()) return false
    if (viewSessionRef.current !== sessionId || restoredSessionRef.current !== sessionId) {
      return resumeStream(sessionId)
    }
    if (activeStreamRef.current) return true
    const scope = recoveryScope(sessionId)
    const stillCurrent = (): boolean =>
      scopeIsCurrent(scope) && !activeStreamRef.current && !historyMutationGuard.blocked(scope) && !stoppingRef.current
    if (!stillCurrent()) return false
    const currentRun = latestKnownRootRun(sessionId, rootRunsRef.current.values(), activeRunIdRef.current)
    const fingerprint = buildVersionFingerprint(currentRun, consumedEventIdRef.current)
    if (activity && !fingerprintMatchesActivity(fingerprint, activity)) {
      viewStaleRef.current = true
    }
    if (viewStaleRef.current) {
      return resumeStream(sessionId)
    }
    try {
      const result = await engine.request<{ running?: boolean; finished?: boolean; run?: unknown; lastEventId?: string | null }>({
        method: 'GET',
        path: '/chat/status',
        query: { sessionId }
      })
      if (!stillCurrent()) return false
      if (!result.ok || !result.data) {
        const message = !result.ok && result.message ? result.message : '无法读取任务状态，正在重新连接'
        const failure = result.ok ? 'retry' : recoveryFailure(result.code, message)
        if (typeof failure === 'object') {
          sessionViewCache.invalidate(scope.source, getEngineStorageKey(), sessionId)
          viewStaleRef.current = true
        }
        return resumeStream(sessionId)
      }
      const statusRun = normalizeRootRun(result.data.run)
      const statusLastEventId = typeof result.data.lastEventId === 'string' && result.data.lastEventId.trim()
        ? result.data.lastEventId : null
      const serverRunning = Boolean(result.data.running || statusRun?.status === 'running')

      if (serverRunning) {
        const cursor = consumedEventIdRef.current
        const sameRun = !statusRun || (
          currentRun?.runId === statusRun.runId &&
          (currentRun.attemptId === undefined || statusRun.attemptId === undefined || currentRun.attemptId === statusRun.attemptId)
        )
        const cursorValid = Boolean(cursor && parseEngineStreamCursor(cursor))
        const cursorCompatible = cursorValid && (
          !statusLastEventId ||
          !['foreign', 'invalid'].includes(inspectStreamCursor(cursor, statusLastEventId))
        )
        if (!viewStaleRef.current && sameRun && cursor && cursorCompatible && !publishedHydrationRef.current?.active()) {
          const attached = await startResumedStream(
            scope,
            cursor,
            () => scopeIsCurrent(scope),
            () => {
              const run = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
              return run?.status === 'running'
            }
          )
          if (attached) {
            void refreshCommandJobs(sessionId).catch(() => {})
            void refreshSubagentRuns(sessionId).catch(() => {})
            return true
          }
          return false
        }
        viewStaleRef.current = true
        return resumeStream(sessionId)
      }

      const unchanged = fingerprintMatchesStatus(fingerprint, statusRun, {
        finished: result.data.finished, lastEventId: statusLastEventId
      })
      const emptyConsistent = statusRun !== undefined || restoredEmptySessionRef.current === sessionId || messagesRef.current.length > 0
      if (!viewStaleRef.current && unchanged && emptyConsistent) {
        if (streamingRef.current) setStreaming(false)
        void refreshCommandJobs(sessionId).catch(() => {})
        void refreshSubagentRuns(sessionId).catch(() => {})
        return false
      }
      viewStaleRef.current = true
      return resumeStream(sessionId)
    } catch {
      if (!stillCurrent()) return false
      return resumeStream(sessionId)
    }
  }, [historyMutationGuard, recoveryScope, renderSource, resumeStream, scopeIsCurrent, setStreaming, startResumedStream])
  useEffect(() => { recoveryAttemptRef.current = attemptRecovery; recoverRef.current = resumeStream }, [attemptRecovery, resumeStream])

  const loadHistory = useCallback(async (sessionId: string): Promise<void> => {
    await resumeStream(sessionId)
  }, [resumeStream])

  const pendingResponseTarget = useCallback((requestId: string, sessionId: string, expectedRunId?: string) => {
    assertEngineSource(renderSource)
    const runId = expectedRunId ?? activeRunIdRef.current
    const target = messages.findLast(message => message.role === 'assistant' && message.runId === runId && message.run?.sessionId === sessionId)
    const entry = target?.run?.pending.find(item => item.requestId === requestId && item.status === 'pending')
    const pending = entry && runId ? normalizeRunPending(entry, runId) : null
    const currentRun = runId ? rootRunsRef.current.get(runId) : undefined
    const currentPending = currentRun?.pending.find(item => item.requestId === requestId)
    // History keeps unanswered requests after cancellation. Only the currently
    // bound waiting/stopped root can accept an explicit decision, before React
    // has committed the terminal frame and unmounted its old card.
    if (viewSessionRef.current !== sessionId || !target?.run || !pending?.runId || !['waiting', 'cancelled'].includes(target.run.status) ||
      target.run.sessionId !== sessionId || pending.runId !== target.run.runId || target.runId !== pending.runId ||
      activeRunIdRef.current !== pending.runId || (expectedRunId !== undefined && expectedRunId !== pending.runId) ||
      currentRun?.sessionId !== sessionId || !['waiting', 'cancelled'].includes(currentRun.status) || currentPending?.status !== 'pending' ||
      currentPending.toolCallId !== pending.toolCallId || currentPending.toolName !== pending.toolName || currentPending.kind !== pending.kind) {
      throw new Error('待应答请求已变化，请重新加载会话')
    }
    return { target, pending, key: JSON.stringify([renderSource, sessionId, pending.runId, requestId]) }
  }, [messages, renderSource])

  const assertPendingResponse = useCallback((requestId: string, sessionId: string, runId: string): void => {
    const { key } = pendingResponseTarget(requestId, sessionId, runId)
    if (hasBlockingPendingStream(activeStreamRef.current, waitingStreamIdRef.current) || approvalRefreshRef.current || stoppingRef.current || answeringRef.current.has(key)) {
      throw new Error('当前请求正在更新或任务已停止，请等待会话同步')
    }
  }, [pendingResponseTarget])

  /**
   * 应答提问/授权。
   *
   * 引擎没有专用端点，唯一方式是再发一次 /chat 带 toolResponse；
   * 引擎按持久化 requestId 恢复原运行；批准后执行保存的参数，重复应答不重复执行。
   */
  const respond = useCallback(
    async (
      requestId: string,
      values: string[],
      options: Pick<SendOptions, 'sessionId' | 'model' | 'workspacePaths' | 'workspaceRoot' | 'workspaceBindingEpoch'> &
        Partial<Pick<SendOptions, 'thinkingMode' | 'subagentModel' | 'utilityModel'>>
    ) => {
      const source = getEngineSource()
      assertEngineSource(renderSource)
      // A security-mode request may finish after its card was unmounted. Old
      // callbacks must never retarget the hook to the session they captured.
      if (viewSessionRef.current !== options.sessionId) return
      if (hasBlockingPendingStream(activeStreamRef.current, waitingStreamIdRef.current) || approvalRefreshRef.current || stoppingRef.current) return
      const { target, pending, key } = pendingResponseTarget(requestId, options.sessionId)
      if (answeringRef.current.has(key)) return
      answeringRef.current.add(key)
      const parkedWaitingStream = activeStreamRef.current && activeStreamRef.current === waitingStreamIdRef.current
        ? activeStreamRef.current
        : null
      if (parkedWaitingStream) {
        activeStreamRef.current = null
        waitingStreamIdRef.current = null
        settledStreamIdRef.current = null
        // Detach only this renderer SSE reader so the resume POST /chat can own the active stream.
        void engine.abortStream(parkedWaitingStream).catch(() => {})
      }
      activeRunIdRef.current = target.runId ?? null
      optimisticIdsRef.current = { assistantId: target.id }
      setStreaming(true)
      let responseStreamId: string | null = null
      let responseScope: RecoveryScope | null = null
      try {
        // The engine restores the original model/workspace and acknowledges the request before UI marks it answered.
        const response = runStream({
          sessionId: options.sessionId,
          runId: target.runId,
          toolResponse: buildToolResponse(pending, values),
          ...(options.workspaceRoot && options.workspaceBindingEpoch
            ? { workspaceRoot: options.workspaceRoot, workspaceBindingEpoch: options.workspaceBindingEpoch }
            : {})
        })
        responseStreamId = activeStreamRef.current
        responseScope = recoveryScope(options.sessionId)
        await response
      } catch (error) {
        if (source !== getEngineSource() || (responseScope && !scopeIsCurrent(responseScope)) || viewSessionRef.current !== options.sessionId ||
          (activeStreamRef.current !== null && activeStreamRef.current !== responseStreamId)) return
        answeringRef.current.delete(key)
        // IPC failures can reject before emitting a stream event. Release only
        // this submission so the unchanged durable request can be retried.
        if (activeStreamRef.current === responseStreamId) activeStreamRef.current = null
        setStreaming(false)
        throw error
      }
    }, [pendingResponseTarget, runStream, renderSource, recoveryScope, scopeIsCurrent]
  )

  const dismissMcpNotice = useCallback(() => {
    setMcpEventState((prev) => (prev.latestNotice ? { ...prev, latestNotice: null } : prev))
  }, [])

  const respondMcpElicitation = useCallback(
    async (
      requestId: string,
      action: 'accept' | 'decline' | 'cancel',
      content?: Record<string, unknown>
    ): Promise<{ ok: boolean; code?: number; message?: string }> => {
      assertEngineSource(renderSource)
      const result = await engine.respondMcpElicitation(requestId, {
        action,
        ...(content !== undefined ? { content } : {})
      })
      if (result.ok) {
        setPendingMcpElicitations((prev) => removeMcpElicitation(prev, requestId))
        return { ok: true }
      }
      return {
        ok: false,
        code: result.code,
        message: result.message || `提交失败（错误码 ${result.code}）`
      }
    },
    [renderSource]
  )

  const waitForSourceChange = useCallback(async (input: { sessionId: string; runId: string; requestId: string }): Promise<import('./pending').SourceChangeWaitStatus> => {
    assertEngineSource(renderSource)
    const result = await engine.request<unknown>({ method: 'GET', path: '/chat/source-change-status', query: input })
    if (!result.ok) throw new Error(result.message || '源码等待状态暂时不可用')
    const status = normalizeSourceChangeWaitStatus(result.data)
    if (!status) throw new Error('源码等待状态协议无效')
    return status
  }, [renderSource])

  const abort = useCallback((): Promise<void> => {
    assertEngineSource(renderSource)
    const streamId = activeStreamRef.current
    const sessionId = viewSessionRef.current ?? activeSessionRef.current
    if (!sessionId) return Promise.resolve()
    const pending = stoppingFlightRef.current
    if (pending && scopeIsCurrent(pending.scope)) return pending.promise
    const knownRun = activeRunIdRef.current ? rootRunsRef.current.get(activeRunIdRef.current) : undefined
    if (!streamId && !durableCancelBody(sessionId, knownRun) && !hasSessionWork(sessionId)) return Promise.resolve()
    flushStreamPatches()
    sessionViewCache.invalidate(getEngineSource(), getEngineStorageKey(), sessionId)
    viewStaleRef.current = true
    invalidateRecovery()
    const scope = recoveryScope(sessionId)
    stoppingRef.current = scope
    setStopping(true)
    setStopError(null)
    activeStreamRef.current = null
    settledStreamIdRef.current = null
    if (streamId) void engine.abortStream(streamId).catch(() => {})
    setStreaming(false)
    // Immediately reflect the stop intent in the active turn so running tool rows
    // do not stay stuck on "运行中" while the engine finishes process/store cleanup.
    setMessages(prev => {
      let changed = false
      const next = prev.map((msg, idx) => {
        if (idx !== prev.length - 1 || msg.role !== 'assistant') return msg
        const hasRunningTools = msg.tools.some(tool => tool.state === 'running')
        if (!hasRunningTools && msg.status !== 'streaming' && msg.status !== 'waiting') return msg
        changed = true
        return {
          ...msg,
          status: 'aborted' as const,
          tools: hasRunningTools
            ? msg.tools.map(tool => tool.state === 'running' ? { ...tool, state: 'cancelled' as const } : tool)
            : msg.tools,
        }
      })
      return changed ? next : prev
    })
    let backgroundCleanupPending = false
    const promise = (async (): Promise<void> => {
      try {
        let body = durableCancelBody(sessionId, knownRun)
        if (!body) {
          // Admission may have succeeded before the first run frame reached this
          // client. Read its durable identity; never fall back to session-wide stop.
          const restored = await restoreSession(sessionId)
          if (!scopeIsCurrent(scope)) return
          if (restored.kind !== 'restored') throw new Error('未能确认要停止的运行，请稍后重试')
          const run = restored.snapshot.executionRun ?? restored.snapshot.run
          body = durableCancelBody(sessionId, run)
          if (!body) {
            if (!run) throw new Error('尚未确认运行是否已接收，请等待连接恢复后重试停止')
            return
          }
        }
        const acknowledgement = await engine.requestOrThrow<{
          sessionId: string; runId?: string; cancelled: boolean; settled?: boolean
        }>({ method: 'POST', path: '/chat/cancel', body: { ...body, waitForCleanup: false } })
        if (!scopeIsCurrent(scope)) return
        if (!acknowledgement || acknowledgement.sessionId !== body.sessionId ||
          (acknowledgement.runId !== undefined && acknowledgement.runId !== body.runId) || typeof acknowledgement.cancelled !== 'boolean' ||
          (acknowledgement.settled !== undefined && typeof acknowledgement.settled !== 'boolean')) {
          throw new Error('停止回执与当前运行不匹配，请重试')
        }
        if (acknowledgement.cancelled && acknowledgement.settled === false) {
          // The engine has already interrupted the run and fenced all new tool calls;
          // process/storage cleanup continues in the background without blocking UI.
          backgroundCleanupPending = true
          clearSessionSteers(sessionId)
          return
        }
        // An accepted cancellation is not a renderer terminal state. A false
        // acknowledgement may also mean this precise run finished naturally.
        const restored = await restoreSession(sessionId)
        if (!scopeIsCurrent(scope)) return
        if (restored.kind !== 'restored') throw new Error('已请求停止，但未能确认运行结果，请稍后重试')
        const snapshot = restored.snapshot
        const run = [snapshot.executionRun, snapshot.run, ...snapshot.runs]
          .find(candidate => candidate?.sessionId === body.sessionId && candidate.runId === body.runId)
        if (!run || run.status === 'running' || run.status === 'waiting') {
          throw new Error(acknowledgement.cancelled && acknowledgement.settled
            ? '引擎已确认停止，但运行状态尚未同步，请稍后重试'
            : '停止未确认，任务仍可能在运行，请重试')
        }
        clearSessionSteers(sessionId)
      } catch (error) {
        if (!scopeIsCurrent(scope)) return
        setStopError(error instanceof Error ? error.message : String(error))
        throw error
      } finally {
        if (stoppingRef.current === scope) {
          stoppingRef.current = null
          stoppingFlightRef.current = null
          if (scopeIsCurrent(scope)) {
            setStopping(false)
            // Reattach after settled/failed outcomes so failure does not hide a still-live
            // run. Skip immediate reattach when background cleanup is still draining so the
            // UI does not briefly flip back to running before cleanup finishes.
            if (!backgroundCleanupPending) void resumeStream(sessionId, { force: true }).catch(() => {})
          }
        }
      }
    })()
    stoppingFlightRef.current = { scope, promise }
    return promise
  }, [flushStreamPatches, renderSource, hasSessionWork, invalidateRecovery, recoveryScope, scopeIsCurrent, restoreSession, resumeStream])

  /**
   * 清空当前会话。
   *
   * 必须同时删引擎侧历史：conversations 表会随启动回放还原到界面，
   * 只清内存的话「清空」过的记录下次启动又会全部回来。
   *
   * 顺序上先删引擎再清界面：引擎侧删除失败时保留消息并抛错，
   * 让调用方给出明确提示 —— 否则用户看着「清空成功」，重启后记录复活。
   */
  const clear = useCallback(
    async (sessionId?: string): Promise<void> => {
      const source = getEngineSource()
      assertEngineSource(renderSource)
      if (hasSessionWork(sessionId)) return
      invalidateRecovery()
      const scope = recoveryScope(viewSessionRef.current ?? '')
      const mutation = historyMutationGuard.begin(scope)
      try {
        if (sessionId) {
          const result = await engine.request({
            method: 'DELETE',
            path: '/conversation/history',
            query: { sessionId }
          })
          assertEngineSource(source)
          if (!result.ok) throw new Error(result.message || '引擎侧历史删除失败')
          invalidateHistoryRuntimeCache(sessionId)
          clearSessionSteers(sessionId)
        }
        if (!scopeIsCurrent(scope)) return
        rootRunsRef.current.clear()
        activeRunIdRef.current = null
        activeSessionRef.current = null
        todoLedgerRef.current.reset()
        todoToolOwnersRef.current.clear()
        lastTodoToolRef.current = null
        consumedEventIdRef.current = null
        restoredEmptySessionRef.current = sessionId ?? viewSessionRef.current
        viewStaleRef.current = false
        pendingPatchesRef.current = []
        streamBatchSchedulerRef.current?.cancel()
        if (subagentAttachTimerRef.current) clearTimeout(subagentAttachTimerRef.current)
        subagentAttachTimerRef.current = null
        setStreaming(false)
        setHistoryError(null)
        setMessages([])
        resetDisplayHistory()
        commitUsageAnchor(null)
        setSessionModel(null)
        setHistoryCompacted(false)
        setForkOrigin(null)
        setArchiveExpanded(false)
        archiveWindowRef.current = undefined
        archiveLoadingRef.current = null
        setArchiveRemaining(null)
        setArchivePage(null)
        setArchiveLoading(false)
        setArchiveError(null)
        setCommandJobs([])
        setTodos([])
      } finally {
        historyMutationGuard.release(mutation)
        if (scopeIsCurrent(scope)) bumpDisplayRefreshVersion()
      }
    },
    [renderSource, hasSessionWork, invalidateRecovery, recoveryScope, scopeIsCurrent, historyMutationGuard, commitUsageAnchor, resetDisplayHistory, bumpDisplayRefreshVersion, setArchiveExpanded, setArchivePage, setArchiveRemaining, setForkOrigin, setHistoryCompacted, setHistoryError, setMessages, setSessionModel, setStreaming, setTodos]
  )

  /**
   * 把界面消息定位到引擎历史行。
   *
   * 界面里只有「历史回放」的消息带引擎 message_id；刚发出去的实时消息
   * id 在 run 首帧回填为引擎 ID。只允许精确 ID，不能按正文猜测轮次。
   */
  const resolveEngineRow = useCallback(
    async (sessionId: string, message: ChatMessage): Promise<EngineHistoryRow | null> => {
      // Resolve by stable identity first. Older engines do not expose the
      // single-row route, so retain the full-history fallback for compatibility.
      if (message.id) {
        const single = await engine.request<EngineHistoryRow>({
          method: 'GET',
          path: '/conversation/message',
          query: { sessionId, messageId: message.id }
        })
        if (single.ok && single.data && single.data.id === message.id) return single.data
      }
      const result = await engine.request<EngineHistoryRow[]>({
        method: 'GET',
        path: '/conversation/history',
        query: { sessionId }
      })
      if (!result.ok || !Array.isArray(result.data)) return null
      const rows = result.data
      const row = rows.find((item) => item.id === message.id)
      if (!row && commandOwner === 'work' && displayHistoryRef.current?.sessionId === sessionId &&
        displayHistoryRef.current.page.turns.some(turn => turn.userMessageId === message.id)) {
        throw new Error('较早归档当前仅支持查看，请从最近对话执行此操作')
      }
      return row ?? null
    },
    [commandOwner]
  )

  interface PendingTurnDelete {
    id: string
    sessionId: string
    turnId: string
    anchorMessageId: string
    source: number
    timerId: ReturnType<typeof setTimeout> | null
    toastId: number | null
    onHistoryChanged?: () => void
    snapshot: {
      removedMessages: ChatMessage[]
      insertBeforeMessageId: string | null
      displayHistoryBefore: DisplayHistoryCache | null
    }
    commitPromise: Promise<boolean> | null
  }

  const pendingDeleteRef = useRef<PendingTurnDelete | null>(null)
  const flushPendingDeleteRef = useRef<(sessionId?: string) => Promise<boolean>>(async () => true)

  const restorePendingDelete = useCallback((pending: PendingTurnDelete, errorReason?: string): void => {
    if (pending.source !== getEngineSource()) return
    if (viewSessionRef.current === pending.sessionId) {
      setMessages(prev => {
        const existingIds = new Set(prev.map(m => m.id))
        const toInsert = pending.snapshot.removedMessages.filter(m => !existingIds.has(m.id))
        if (toInsert.length === 0) return prev
        const anchorId = pending.snapshot.insertBeforeMessageId
        if (anchorId) {
          const idx = prev.findIndex(m => m.id === anchorId)
          if (idx >= 0) {
            return [...prev.slice(0, idx), ...toInsert, ...prev.slice(idx)]
          }
        }
        return [...prev, ...toInsert]
      })
      if (pending.snapshot.displayHistoryBefore && pending.snapshot.displayHistoryBefore.sessionId === pending.sessionId) {
        publishDisplayHistory(pending.snapshot.displayHistoryBefore)
      }
      if (errorReason) {
        toast.error(`删除失败，已恢复本轮对话。${errorSummary(errorReason, '请稍后重试。')}`)
      }
    } else {
      invalidateHistoryRuntimeCache(pending.sessionId)
      if (errorReason) {
        toast.warning('原会话删除未成功，已保留该轮记录')
      }
    }
  }, [setMessages])

  const commitPendingDelete = useCallback((pending: PendingTurnDelete): Promise<boolean> => {
    if (pending.commitPromise) return pending.commitPromise
    if (pending.timerId !== null) {
      clearTimeout(pending.timerId)
      pending.timerId = null
    }
    if (pending.toastId !== null) {
      toast.dismiss(pending.toastId)
      pending.toastId = null
    }
    const promise = (async (): Promise<boolean> => {
      if (pending.source !== getEngineSource()) {
        if (pendingDeleteRef.current === pending) pendingDeleteRef.current = null
        toast.warning('引擎连接已变化，未提交原会话的删除请求')
        return false
      }
      const scope = recoveryScope(pending.sessionId)
      const mutation = historyMutationGuard.begin(scope)
      try {
        const result = await engine.request({
          method: 'DELETE',
          path: `/conversation/turns/${encodeURIComponent(pending.turnId)}`,
          query: { sessionId: pending.sessionId, expectedUserMessageId: pending.anchorMessageId }
        })
        if (!result.ok) {
          throw new Error(result.message || '引擎侧删除失败')
        }
        if (pending.source !== getEngineSource()) return true
        invalidateHistoryRuntimeCache(pending.sessionId)
        if (scopeIsCurrent(scope)) {
          displayLiveTurnIdsRef.current.delete(pending.anchorMessageId)
          for (const [id, run] of rootRunsRef.current) {
            if (run.turnId === pending.turnId) rootRunsRef.current.delete(id)
          }
          const configuredRun = [...rootRunsRef.current.values()]
            .filter(run => run.sessionId === pending.sessionId)
            .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0]
          setSessionModel({
            source: pending.source,
            sessionId: pending.sessionId,
            modelId: configuredRun?.modelId,
            runId: configuredRun?.runId,
            requestConfig: normalizeRootRunRequestConfig(configuredRun?.requestConfig),
            compaction: normalizeRootRunCompaction(configuredRun?.compaction)
          })
          if (messagesRef.current.length || displayHistoryRef.current?.page.turns.length) bumpDisplayRefreshVersion()
          else if (!rootRunsRef.current.size) restoredEmptySessionRef.current = pending.sessionId
          toast.success('已删除本轮对话')
        }
        pending.onHistoryChanged?.()
        return true
      } catch (err) {
        const reason = err instanceof Error ? err.message : '网络或引擎异常'
        restorePendingDelete(pending, reason)
        return false
      } finally {
        historyMutationGuard.release(mutation)
        if (pendingDeleteRef.current?.id === pending.id) {
          pendingDeleteRef.current = null
        }
      }
    })()
    pending.commitPromise = promise
    return promise
  }, [historyMutationGuard, recoveryScope, restorePendingDelete, scopeIsCurrent, setSessionModel, bumpDisplayRefreshVersion])

  const flushPendingDelete = useCallback((sessionId?: string): Promise<boolean> => {
    const pending = pendingDeleteRef.current
    if (!pending) return Promise.resolve(true)
    if (sessionId && pending.sessionId !== sessionId) return Promise.resolve(true)
    return commitPendingDelete(pending)
  }, [commitPendingDelete])
  flushPendingDeleteRef.current = flushPendingDelete

  const undoPendingDelete = useCallback((pendingId: string): void => {
    const pending = pendingDeleteRef.current
    if (!pending || pending.id !== pendingId || pending.commitPromise) return
    if (pending.timerId !== null) {
      clearTimeout(pending.timerId)
      pending.timerId = null
    }
    if (pending.toastId !== null) {
      toast.dismiss(pending.toastId)
      pending.toastId = null
    }
    pendingDeleteRef.current = null
    restorePendingDelete(pending)
  }, [restorePendingDelete])

  useEffect(() => {
    const handleBeforeUnload = (): void => {
      const pending = pendingDeleteRef.current
      if (pending && !pending.commitPromise) {
        void commitPendingDelete(pending)
      }
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      const pending = pendingDeleteRef.current
      if (pending && !pending.commitPromise) {
        void commitPendingDelete(pending)
      }
    }
  }, [commitPendingDelete])

  /** 删除一整轮对话（延迟提交 + 5 秒撤销窗口）：先播放收起动画并原地移除，5 秒后或切会话/发新消息时真正提交引擎 */
  const deleteTurn = useCallback(
    async (sessionId: string, message: ChatMessage, onHistoryChanged?: () => void, onBeforeLocalRemove?: () => Promise<void>): Promise<void> => {
      const source = getEngineSource()
      assertEngineSource(renderSource)
      if (hasSessionWork(sessionId)) return
      if (viewSessionRef.current !== sessionId) return
      // A failed prior deletion must restore its snapshot before we capture the next one.
      const previous = pendingDeleteRef.current
      if (previous) {
        const before = recoveryScope(sessionId)
        if (!await commitPendingDelete(previous) || !scopeIsCurrent(before) || hasSessionWork(sessionId)) return
      }
      invalidateRecovery()
      const scope = recoveryScope(sessionId)
      const row = await resolveEngineRow(sessionId, message)
      assertEngineSource(source)
      if (!scopeIsCurrent(scope)) return
      const turnId = message.conversationId ?? row?.conversationId
      if (!row || !turnId || row.conversationId && row.conversationId !== turnId || message.rootFollowup || message.childSenderId || message.collaborationOrigin || row.metadata?.steer) throw new Error('未能定位该轮对话的引擎记录，请重新加载会话')

      await onBeforeLocalRemove?.()
      if (!scopeIsCurrent(scope)) return

      const currentList = messagesRef.current
      const anchorIdx = currentList.findIndex(m => m.id === message.id)
      const sliceIds = new Set<string>()
      if (hasSessionWork(sessionId) || anchorIdx < 0 || currentList[anchorIdx].role !== 'user' || currentList.some(item =>
        item.role === 'user' && item.id !== message.id && (item.conversationId === turnId || item.run?.turnId === turnId) &&
        !item.collaborationOrigin && !isRootFollowupFor(item, message))) throw new Error('本轮归属已变化，请刷新后再删除')
      {
        let endIdx = anchorIdx + 1
        while (endIdx < currentList.length) {
          const part = currentList[endIdx]
          if (part.conversationId && part.conversationId !== turnId || part.run?.turnId && part.run.turnId !== turnId ||
            part.role === 'user' && !isRootFollowupFor(part, message)) break
          endIdx++
        }
        for (let i = anchorIdx; i < endIdx; i++) sliceIds.add(currentList[i].id)
      }
      const isTarget = (m: ChatMessage): boolean =>
        m.conversationId === turnId
        || m.run?.turnId === turnId
        || m.id === message.id
        || sliceIds.has(m.id)

      const removedMessages: ChatMessage[] = []
      let firstRemovedIdx = -1
      for (let i = 0; i < currentList.length; i++) {
        if (isTarget(currentList[i])) {
          if (firstRemovedIdx < 0) firstRemovedIdx = i
          removedMessages.push(currentList[i])
        }
      }
      let insertBeforeMessageId: string | null = null
      if (firstRemovedIdx >= 0) {
        for (let i = firstRemovedIdx + 1; i < currentList.length; i++) {
          if (!isTarget(currentList[i])) {
            insertBeforeMessageId = currentList[i].id
            break
          }
        }
      }

      const displayHistoryBefore = displayHistoryRef.current && displayHistoryRef.current.sessionId === sessionId
        ? displayHistoryRef.current
        : null

      // Invalidate reads started during row lookup/collapse, even if they finish after commit.
      displayReadQueueRef.current.reset()
      displayForegroundEpochRef.current++
      displayForegroundCountRef.current = 0
      setDisplayHistoryLoading(false)
      setDisplayHistoryError(null)
      setMessages(prev => prev.filter(m => !isTarget(m)))

      if (displayHistoryBefore) {
        const removedKeys = new Set<string>([turnId, message.id])
        for (const turn of displayHistoryBefore.page.turns) {
          if (turn.conversationId === turnId || turn.userMessageId === message.id) {
            removedKeys.add(turn.userMessageId)
            if (turn.conversationId) removedKeys.add(turn.conversationId)
          }
        }
        const nextDisplay = removeDisplayHistoryTurns(displayHistoryBefore, removedKeys)
        publishDisplayHistory(nextDisplay)
      }

      const pendingId = `del-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const entry: PendingTurnDelete = {
        id: pendingId,
        sessionId,
        turnId,
        anchorMessageId: row.id ?? message.id,
        source,
        timerId: null,
        toastId: null,
        onHistoryChanged,
        snapshot: {
          removedMessages,
          insertBeforeMessageId,
          displayHistoryBefore
        },
        commitPromise: null
      }
      pendingDeleteRef.current = entry
      entry.timerId = setTimeout(() => {
        if (pendingDeleteRef.current?.id === entry.id) {
          void commitPendingDelete(entry)
        }
      }, 5000)
      entry.toastId = pushToast('info', '将在 5 秒后删除本轮问答', {
        durationMs: 5000,
        action: {
          label: '撤销',
          onClick: () => undoPendingDelete(entry.id)
        }
      })
    },
    [commitPendingDelete, undoPendingDelete, resolveEngineRow, renderSource, hasSessionWork, invalidateRecovery, recoveryScope, scopeIsCurrent, setMessages]
  )

  const truncateFrom = useCallback(
    async (sessionId: string, userMessage: ChatMessage, onHistoryChanged?: () => void): Promise<void> => {
      const source = getEngineSource()
      assertEngineSource(renderSource)
      if (hasSessionWork(sessionId)) throw new Error('会话运行中，请先停止再重新编辑')
      if (viewSessionRef.current !== sessionId) throw new Error('会话已切换，请在原会话重新编辑')
      if (userMessage.role !== 'user') throw new Error('只能从用户消息开始重新编辑')
      if (!(await flushPendingDeleteRef.current(sessionId))) throw new Error('上一条删除未能同步，请重试')
      if (historyMutationGuard.blocked(recoveryScope(sessionId))) throw new Error('会话历史正在更新，请稍后重试')
      invalidateRecovery()
      const scope = recoveryScope(sessionId)
      const mutation = historyMutationGuard.begin(scope)
      try {
        const row = await resolveEngineRow(sessionId, userMessage)
        assertEngineSource(source)
        if (!scopeIsCurrent(scope)) throw new Error('会话状态已变化，请重新加载后再编辑')
        if (!row?.id || row.role !== 'user') throw new Error('未能定位该用户消息的稳定记录，请重新加载会话')
        const result = await engine.request({
          method: 'POST', path: '/conversation/truncate', body: { sessionId, messageId: row.id }
        })
        assertEngineSource(source)
        if (!result.ok) throw new Error(result.message || '引擎侧截断失败')
        invalidateHistoryRuntimeCache(sessionId)
        if (scopeIsCurrent(scope)) setSessionModel(null)
        onHistoryChanged?.()
        if (!scopeIsCurrent(scope)) throw new Error('历史已截断，但会话状态已变化，请重新加载后查看')
        resetDisplayHistory()
        const refreshed = await restoreSession(sessionId)
        if (!scopeIsCurrent(scope)) throw new Error('历史已截断，但会话状态已变化，请重新加载后查看')
        if (refreshed.kind !== 'restored') throw new Error('历史已截断，但未能重新加载会话，请刷新后查看')
      } finally {
        historyMutationGuard.release(mutation)
        if (scopeIsCurrent(scope)) bumpDisplayRefreshVersion()
      }
    },
    [resolveEngineRow, restoreSession, renderSource, hasSessionWork, invalidateRecovery, recoveryScope, scopeIsCurrent, historyMutationGuard, resetDisplayHistory]
  )

  /**
   * 从某条用户消息处重试：删除该消息及其后的所有历史（引擎侧 + 界面），
   * 再以原内容重新发送。重新发送（用户消息）与重新生成（取其前一条
   * 用户消息）都走这里。
   */
  const retryFrom = useCallback(
    async (
      userMessage: ChatMessage,
      options: SendOptions,
      onHistoryChanged?: () => void,
      prepareRetry?: (row: EngineHistoryRow) => Promise<{ text: string; options: SendOptions }>
    ): Promise<void> => {
      const source = getEngineSource()
      assertEngineSource(renderSource)
      if (hasSessionWork(options.sessionId)) return
      if (viewSessionRef.current !== options.sessionId) return
      const baseRetryNotice = '这条消息指定过底图。请用「添加到对话」恢复草稿，核对原图后重新发送；原记录不会被清除。'
      if (userMessage.imageEditBase !== undefined || options.imageEditBase !== undefined) throw new ChatRequestRejectedError(baseRetryNotice)
      invalidateRecovery()
      const scope = recoveryScope(options.sessionId)
      const mutation = historyMutationGuard.begin(scope)
      try {
        const row = await resolveEngineRow(options.sessionId, userMessage)
        assertEngineSource(source)
        if (!scopeIsCurrent(scope)) return
        if (!row?.id) throw new Error('未能定位该消息的稳定记录，请重新加载会话')
        if (row.metadata?.imageEditBase !== undefined) throw new ChatRequestRejectedError(baseRetryNotice)
        const prepared = prepareRetry ? await prepareRetry(row) : { text: userMessage.content, options: { ...options, attachments: userMessage.attachments } }
        const originalDirectMedia = userMessage.run?.requestConfig?.directMedia
        const originalMediaTurnOverrides = userMessage.run?.requestConfig?.mediaTurnOverrides
        if (originalMediaTurnOverrides) {
          if (!originalDirectMedia) await requireMediaTurnOverrides(source, originalMediaTurnOverrides.image ? 'image' : undefined)
          prepared.options = { ...prepared.options, mediaTurnOverrides: structuredClone(originalMediaTurnOverrides) }
        }
        if (originalDirectMedia) {
          prepared.options = { ...prepared.options, directMedia: structuredClone(originalDirectMedia), attachments: [] }
          delete prepared.options.collaborators
        }
        assertEngineSource(source)
        if (!scopeIsCurrent(scope)) return
        if (row.id) {
          const result = await engine.request({
            method: 'POST',
            path: '/conversation/truncate',
            body: { sessionId: options.sessionId, messageId: row.id }
          })
          assertEngineSource(source)
          if (!result.ok) throw new Error(result.message || '引擎侧截断失败')
          invalidateHistoryRuntimeCache(options.sessionId)
          if (scopeIsCurrent(scope)) setSessionModel(null)
          onHistoryChanged?.()
        }
        if (!scopeIsCurrent(scope)) return
        // Truncation changes authoritative lifetime billing. Re-anchor before the
        // retry stream instead of subtracting only the visible portion locally.
        resetDisplayHistory()
        const refreshed = await restoreSession(options.sessionId)
        if (!scopeIsCurrent(scope)) return
        if (refreshed.kind !== 'restored') throw new Error('历史已截断，但未能重新加载会话，请刷新后重试')
        await send(prepared.text, prepared.options)
      } finally {
        historyMutationGuard.release(mutation)
        if (scopeIsCurrent(scope)) bumpDisplayRefreshVersion()
      }
    },
    [resolveEngineRow, restoreSession, send, renderSource, hasSessionWork, invalidateRecovery, recoveryScope, scopeIsCurrent, historyMutationGuard, resetDisplayHistory]
  )

  /**
   * 消息级回退（对齐 wuzu-client 的 revert-files 语义）：
   * 把该用户消息起之后所有轮次产生的文件改动按快照恢复（含已保留的），
   * 再截断该消息及之后的对话历史。不自动重发，由调用方决定回填输入框。
   */
  const revertFrom = useCallback(
    async (sessionId: string, userMessage: ChatMessage, onHistoryChanged?: () => void): Promise<boolean> => {
      const source = getEngineSource()
      assertEngineSource(renderSource)
      if (hasSessionWork(sessionId)) throw new Error('会话运行中，请先停止再回退')
      if (viewSessionRef.current !== sessionId) return false
      invalidateRecovery()
      const scope = recoveryScope(sessionId)
      if (historyMutationGuard.blocked(scope)) throw new Error('正在处理消息，请稍候')
      const mutation = historyMutationGuard.begin(scope)
      const previousReport = getRevertReport(sessionId)
      let historyRemoved = false
      let rollbackAttempted = false
      try {
        const report = await revertConversationFrom(async <T,>(input: Parameters<typeof engine.requestOrThrow>[0]) => {
          assertEngineSource(source)
          if (input.path === '/conversation/rollback') rollbackAttempted = true
          const result = await engine.requestOrThrow<T>(input)
          assertEngineSource(source)
          return result
        }, sessionId, userMessage, async preview => {
          if (!scopeIsCurrent(scope)) return false
          const commands = preview.changes.filter(item => item.requiresExplicitRevert && item.status !== 'reverted')
          const paths = [...new Set(commands.map(item => item.path))]
          const confirmed = await confirmDialog({ title: '回退文件', danger: true, confirmText: '回退文件',
            body: `将回退这条消息及之后的 ${preview.total} 处文件及目录改动（含已保留的修改），并撤销对应成果。全部安全回退后删除对应对话，将原指令放回输入框。\n\n${paths.length ? `以下 ${paths.length} 个路径包含命令运行期间的改动，也可能包含同期手动编辑，请确认一并回退：\n${paths.join('\n')}\n\n` : ''}遇到版本冲突或缺少快照时保留相关文件和对话，并显示具体原因。` })
          return confirmed && scopeIsCurrent(scope)
        })
        if (!report) return false
        historyRemoved = true
        assertEngineSource(source)
        invalidateHistoryRuntimeCache(sessionId)
        if (scopeIsCurrent(scope)) setSessionModel(null)
        onHistoryChanged?.()
        // A slow rollback may finish after navigation. Do not remove another session's messages.
        if (!scopeIsCurrent(scope)) return true
        resetDisplayHistory()
        const refreshed = await restoreSession(sessionId)
        if (!scopeIsCurrent(scope)) return true
        if (refreshed.kind !== 'restored') throw new Error('回退已完成，但未能重新加载会话，请刷新后查看')
        return true
      } finally {
        // A partial rollback has already changed disk and revoked deliveries.
        // Reload its projection even though the transcript must remain intact.
        try {
          const report = getRevertReport(sessionId)
          if (!historyRemoved && (rollbackAttempted || report && report !== previousReport) && scopeIsCurrent(scope)) {
            invalidateHistoryRuntimeCache(sessionId)
            setSessionModel(null)
            onHistoryChanged?.()
            resetDisplayHistory()
            await restoreSession(sessionId)
          }
        } finally {
          historyMutationGuard.release(mutation)
          if (scopeIsCurrent(scope)) bumpDisplayRefreshVersion()
        }
      }
    },
    [restoreSession, renderSource, hasSessionWork, invalidateRecovery, recoveryScope, scopeIsCurrent, historyMutationGuard, resetDisplayHistory]
  )

  const displayMessages = useMemo(() => mergeDisplayHistory(displayHistory, messages,
    displayLiveTurnIdsRef.current, [...rootRunsRef.current.values()]), [displayHistory, messages])
  const displayLoadedTurnIds = useMemo(() => displayHistory?.page.turns
    .filter(turn => displayHistory.bodies.has(turn.userMessageId)).map(turn => turn.userMessageId) ?? [], [displayHistory])

  return {
    messages: displayMessages,
    sessionUsage,
    usageSyncNotice,
    publishedRecovery,
    publishedFixedChildren: Boolean(sessionUsageAnchor?.publishedChildren),
    cancelPublishedRecovery,
    loadPublishedBody,
    retryPublishedRecovery,
    commandJobs,
    sessionModel,
    streaming,
    stopping,
    stopError,
    dismissStopError,
    hasSessionWork,
    connection,
    historyError,
    recoveryNotice: streamRecoveryNoticeText(recoveryNoticeState, connection),
    dismissRecoveryNotice: () => setRecoveryNoticeState(null),
    isHistoryReady,
    historyCompacted: archiveExpanded ? (archiveRemaining ?? 0) > 0 : historyCompacted,
    forkOrigin,
    archiveRemaining,
    archivePage,
    archiveLoading,
    archiveError,
    loadArchive,
    displayTurns: displayHistory?.page.turns ?? null,
    displayLoadedTurnIds,
    displayHistoryLoading,
    displayHistoryError,
    displayHistoryCompleteness: displayHistory?.page.completeness ?? null,
    loadDisplayTurn,
    retainDisplayViewport,
    todos,
    assignTodos,
    pendingMcpElicitations,
    mcpEventState,
    dismissMcpNotice,
    respondMcpElicitation,
    send,
    respond,
    assertPendingResponse,
    waitForSourceChange,
    abort,
    clear,
    loadHistory,
    deleteTurn,
    retryFrom,
    truncateFrom,
    revertFrom,
    mergeAndSend,
    queue: [],
    queueState: { ready: true, saving: false, paused: false, unknown: false, error: null },
    removeQueued: async () => {},
    clearQueue: async () => {},
    flushQueue,
    updateQueued: async () => {},
    moveQueued: async () => {},
    mergeQueued: async () => {},
    pauseQueue: async () => {},
    reconcileQueue: async () => {},
    retargetQueuedModel: async () => {},
    resumeStream,
    hydrateCachedView,
    reconcileCachedView,
    detachView
  }
}

// ==================== 纯函数辅助 ====================

function patchLastAssistant(
  messages: ChatMessage[],
  patch: (message: ChatMessage) => ChatMessage
): ChatMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      const next = [...messages]
      next[i] = patch(messages[i])
      return next
    }
  }
  return messages
}
