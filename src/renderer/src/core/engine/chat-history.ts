import { commandJobActive, normalizeCommandJob, mergeCommandJob, commandToolState } from './command-job-state'
import { normalizeGuardianDecisionMeta, type GuardianDecisionMeta } from './security'
import { isSubagentProtocol } from './subagent-protocol'
import { retainConfirmedContext } from './context-input'
import { mergeFileChanges } from './tool-file-changes'
import { normalizeFinalResult } from '@shared/final-result'
import { boundedToolResultJson, boundedToolResultText, boundedToolResultTextKeepingImages } from '@shared/tool-result-limit'
import { isImageReferenceMime, storedImageEditBase } from '@shared/model-kind'
import { normalizePublishedChildReference } from './published-child-recovery'
import { normalizeRootFollowupMessage } from './root-followup-message'
import { planStepId } from './task-plan'
import { peerDeliveryOrigin } from './peer-delivery-origin'
import { displayHistoryAttachments } from './chat-attachments'
import type { ChatMessage, TimelineItem, ToolActivity } from './useChat'
import type { SubagentRun } from '@shared/subagent'
import {
  errorText,
  isSubagentActive,
  mergeSubagentRun,
  normalizeSubagentRun,
  runToolState,
  toolResultState
} from './subagent-state'

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
}
/**
 * 回放时合并用量帧。
 *
 * 引擎的流式 `__usage__` 帧下发的是**整个提问的累计值**（一轮 ReAct 里每次
 * 迭代都会重新下发全量累计），而落库时每条 assistant 行只存**该次迭代的增量**。
 * 回放如果按「后一行覆盖前一行」取用量，整轮的消耗就被压成最后一次迭代的量
 * —— 与生成期间看到的累计值差一个数量级（重启后 282k 变 10.4k 就是这么来的）。
 *
 * 累计字段（输入/输出/总 token）按增量相加，还原与实时帧同口径的累计值；
 * 但「快照字段」（当次调用的输入、上下文窗口上限）语义是「最后一次调用的状态」，
 * 累加会膨胀失真，应取**最后一行的值**（覆盖而非相加）。
 */
/** 快照字段：取最后一行的值，不累加（语义是「当前/最后一次调用」的状态） */
const USAGE_SNAPSHOT_KEYS = new Set(['currentPromptTokens', 'contextWindow', 'requestInputTokenEstimate'])

function mergeUsageFrame(previous: unknown, next: unknown): Record<string, number> {
  const base = asNumberRecord(previous)
  const incoming = asNumberRecord(next)
  if ((incoming.currentPromptTokens !== undefined || incoming.promptTokens !== undefined) && incoming.contextWindow === undefined) {
    delete base.contextWindow
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (USAGE_SNAPSHOT_KEYS.has(key)) base[key] = value
    else base[key] = (base[key] ?? 0) + value
  }
  return base
}

function asNumberRecord(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return result
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = value
  }
  return result
}

export interface ProcessWindow {
  total: number
  start: number
  end: number
  pageSize: number
  assistantId: string
  startedAt?: number
}

export function validProcessWindow(value: ProcessWindow): boolean {
  return Boolean(value && typeof value.assistantId === 'string' && value.assistantId.trim() &&
    [value.start, value.end, value.total, value.pageSize].every(Number.isSafeInteger) &&
    value.pageSize > 0 && value.total > value.pageSize && value.end > 0 && value.end <= value.total &&
    (value.total - value.end) % value.pageSize === 0 &&
    (value.start === value.total && value.end === value.total || value.start === Math.max(0, value.end - value.pageSize)) &&
    (value.startedAt === undefined || Number.isFinite(value.startedAt)))
}

/**
 * 引擎 conversations 表回放行（GET /conversation/history 的 data 项）。
 *
 * 字段按引擎 rowToMessage 的输出宽松声明：user/assistant 的 content 可能是
 * multipart 数组（JSON.parse 过），assistant 行可携带发起的 toolCall，
 * 工具结果以 role=tool 的独立行跟随其后。
 */
export interface EngineHistoryRow {
  processWindow?: ProcessWindow
  id?: string
  clientMessageId?: string
  role?: string
  content?: unknown
  deferredBody?: { sessionId: string; messageId: string; bytes: number }
  deferredContent?: { sessionId: string; messageIds: string[]; bytes: number }
  deferredReasoning?: { sessionId: string; messageId: string; bytes: number }
  reasoningContent?: unknown
  usage?: unknown
  createdAt?: number
  modelId?: string
  /** 所属轮次 id（引擎 conversations 表的 conversation_id），删除整轮时定位用 */
  conversationId?: string
  toolCallId?: unknown
  toolName?: string
  planStepId?: string
  toolCall?: { id?: string; name?: string; args?: unknown; planStepId?: string } | null
  success?: boolean
  error?: unknown
  metadata?: { planStepId?: string; steer?: boolean; steerSource?: string; senderParticipantId?: string; recipientParticipantId?: string; rootUserMessageId?: string; assistantSegmentId?: string; attemptId?: string; rootAttemptId?: string; clientMessageId?: string; executionContinuation?: { kind?: string; previousAttemptId?: string; attemptId?: string }; finalResult?: unknown; contextUsageEstimated?: boolean; contextUsageProvisional?: boolean; requestInputTokenEstimate?: number; outputContinuation?: boolean; commandJob?: unknown; commandJobs?: unknown[]; subagent?: unknown; guardianApproval?: unknown; guardian_approval?: unknown; subagentNotification?: unknown; dependencyHooks?: unknown; success?: boolean; error?: unknown; status?: string; outputPreview?: string; durationMs?: number; startedAt?: number; finishedAt?: number; runId?: string; rootRunId?: string; subagentRunId?: string; turnId?: string; collaborationDelivery?: unknown; imageEditBase?: unknown; attachments?: Array<{ name: string; type?: string; size?: number; displayName?: string; attachmentId?: string; referenceLabel?: string }>; change?: import('@shared/ipc').EngineFileChange; changes?: import('@shared/ipc').EngineFileChange[]; isCompactSummary?: boolean; toolName?: string; interruptedToolArguments?: unknown; notExecuted?: boolean; interrupted?: boolean }
  isSidechain?: boolean
}

function deferredContentFor(row: EngineHistoryRow, sessionId: string): { sessionId: string; messageIds: string[]; bytes: number } | undefined {
  const value = row.deferredContent
  if (!value || value.sessionId !== sessionId || !Array.isArray(value.messageIds) ||
    value.messageIds.some(id => typeof id !== 'string' || !id) ||
    !Number.isSafeInteger(value.bytes) || value.bytes <= 0) return undefined
  if (!row.id || !value.messageIds.includes(row.id)) return undefined
  return { sessionId, messageIds: [...value.messageIds], bytes: value.bytes }
}

/** Internal completion notes are model evidence, not a new answer from the
 * parent. Require the producer's structured identity; quoted prose is untouched. */
function ownedSubagentNotification(row: EngineHistoryRow): SubagentRun | undefined {
  const raw = row.metadata?.subagentNotification
  if (row.role !== 'assistant' || row.toolCall || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const notice = raw as Record<string, unknown>
  const run = normalizeSubagentRun(row.metadata?.subagent)
  if (!run || isSubagentActive(run.status) || row.id !== `subagent-result:${run.runId}` ||
    notice.runId !== run.runId || notice.parentToolCallId !== run.parentToolCallId ||
    (row.conversationId ?? row.metadata?.turnId) !== run.parentConversationId) return undefined
  return run
}

/** Recovered child-result and dependency-hook notifications are model-facing
 * protocol notes; skip them so internal payloads never render as prose. */
export function isInternalSubagentResultRow(row: EngineHistoryRow): boolean {
  if (row.role !== 'assistant' || row.toolCall) return false
  if (typeof row.id === 'string' && (row.id.startsWith('subagent-result:') || row.id.startsWith('dependency-hooks:'))) return true
  if (row.metadata?.dependencyHooks != null || row.metadata?.subagentNotification != null) return true
  return isSubagentProtocol(extractText(row.content))
}

function finishSubagentNotification(previous: ToolActivity, run: SubagentRun): ToolActivity {
  const tool = finishTool(previous, { subagent: run })
  return { ...tool, result: tool.subagent?.resultSummary || tool.subagent?.partialOutput || '' }
}

/**
 * 把引擎存的 content 还原为可读文本。
 *
 * user/assistant 的 content 可能是 multipart 数组（文本+图片等混合），
 * 渲染层只关心文本块；纯非文本内容时标注类型，避免显示成空白。
 */
export function extractText(content: unknown): string {
  if (typeof content === 'string') {
    // 历史数据里存在把 multipart 结构整体 JSON.stringify 后当字符串存进来的情况
    // （会话列表曾直接显示 [{"role":"user","content":"… 原文）。看起来像 JSON 时
    // 先尝试解析回结构化内容再走正常提取。
    const trimmed = content.trim()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed) || (parsed && typeof parsed === 'object' && 'content' in parsed)) {
          const text = extractText(parsed)
          if (text) return text
        }
      } catch {
        // 不是合法 JSON，按纯文本处理
      }
    }
    return content
  }
  if (Array.isArray(content)) {
    // 消息结构数组（[{role, content}]）：取最后一条的文本
    if (
      content.length > 0 &&
      content.every(
        (part) => part && typeof part === 'object' && 'role' in (part as Record<string, unknown>)
      )
    ) {
      return extractText((content[content.length - 1] as Record<string, unknown>).content)
    }
    const texts = content
      .filter(
        (part) =>
          part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text'
      )
      .map((part) => String((part as Record<string, unknown>).text ?? ''))
      .filter(Boolean)
    if (texts.length > 0) return texts.join('\n')
    const kinds = content
      .map((part) =>
        part && typeof part === 'object'
          ? String((part as Record<string, unknown>).type ?? 'unknown')
          : 'unknown'
      )
      .filter((kind) => kind !== 'text')
    return kinds.length > 0 ? `[${kinds.join('、')}内容]` : ''
  }
  // 单条消息结构（{role, content}）：提取其 content 文本
  if (content && typeof content === 'object' && 'content' in (content as Record<string, unknown>)) {
    return extractText((content as Record<string, unknown>).content)
  }
  return content == null ? '' : String(content)
}

/**
 * 把引擎历史行回放成 ChatMessage[]。
 *
 * 对齐 SSE 渲染的语义：assistant 行生成消息并登记其工具调用，随后的
 * role=tool 行按 toolCallId 回填结果；system 行（压缩摘要）不对外展示。
 */
export function replayMessages(rows: EngineHistoryRow[], sessionId?: string): ChatMessage[] {
  const result: ChatMessage[] = []
  /** 尚未收到结果的工具调用，按 toolCallId 索引，用于回填 tool 结果行 */
  const openTools = new Map<string, { message: ChatMessage; index: number }>()
  // An async admission settles its tool before its child finishes. Keep the
  // original anchor independently so the terminal note updates that same card.
  const subagentAnchors = new Map<string, Array<{ row: EngineHistoryRow; message: ChatMessage; index: number }>>()
  const detachedNotifications = new Map<string, ChatMessage>()
  const outputContinuations = new WeakSet<ChatMessage>()

  for (const row of rows) {
    if (row.role === 'system' || row.isSidechain === true) continue
    const createdAt = Number(row.createdAt) || 0

    const notification = ownedSubagentNotification(row)
    if (notification) {
      const anchors = (subagentAnchors.get(notification.parentToolCallId) ?? []).filter(anchor =>
        anchor.row.id === notification.parentMessageId &&
        (anchor.row.conversationId ?? anchor.row.metadata?.turnId) === notification.parentConversationId)
      const anchor = anchors.length === 1 ? anchors[0] : undefined
      if (anchor) {
        const previous = anchor.message.tools[anchor.index]
        anchor.message.tools[anchor.index] = finishSubagentNotification(previous, notification)
      } else {
        // A partial archive page can contain the result without its invocation.
        // Retain a child result card, without claiming the parent's answer or
        // inventing a root-run identity from the child's invocation ID.
        const key = JSON.stringify([notification.parentSessionId, notification.runId])
        const prior = detachedNotifications.get(key)
        const tool: ToolActivity = { id: notification.parentToolCallId, planStepId: notification.planStepId, name: 'subagent_start', args: '',
          result: notification.resultSummary || notification.partialOutput || '', state: runToolState(notification), subagent: notification }
        if (prior) prior.tools[0] = finishSubagentNotification(prior.tools[0], notification)
        else {
          const message: ChatMessage = { id: row.id!, role: 'assistant', conversationId: notification.parentConversationId,
            content: '', thinking: '', tools: [tool], items: [{ kind: 'tool', id: tool.id }], status: 'done', createdAt }
          detachedNotifications.set(key, message)
          result.push(message)
        }
      }
      continue
    }
    if (isInternalSubagentResultRow(row)) continue

    if (row.role === 'user') {
      // Production history records use `rootRunId` for the parent execution
      // identity, while older fixtures used `runId`. Preserve either identity
      // so a restart can bind a row even when conversationId was compacted.
      const rowRunId = row.metadata?.runId ?? row.metadata?.rootRunId
    const attemptId = row.metadata?.attemptId ?? row.metadata?.rootAttemptId
      const collaborationOrigin = peerDeliveryOrigin(row)
      // Unlike legacy peer envelopes, a steer owns a visible history row.
      const sender = row.metadata?.senderParticipantId
      const childSenderId = row.metadata?.steer === true && row.metadata.steerSource === 'subagent_send' &&
        typeof sender === 'string' && /^child:\S+$/.test(sender) ? sender.slice(6) : undefined
      const suppliedAttachments = row.metadata?.attachments
      const attachments = suppliedAttachments !== undefined ? displayHistoryAttachments(suppliedAttachments) : undefined
      const selection = storedImageEditBase(row.metadata?.imageEditBase)
      const matches = selection && attachments?.filter(file => file.attachmentId === selection.attachmentId)
      const imageEditBase = selection && (matches?.length !== 1 || !isImageReferenceMime(matches[0].type)) ? null : selection
      const deferredContent = sessionId ? deferredContentFor(row, sessionId) : undefined
      result.push({
        id: row.id || newId(),
        role: 'user',
        conversationId: row.conversationId ?? row.metadata?.turnId,
        runId: rowRunId, attemptId,
        rootFollowup: normalizeRootFollowupMessage(row),
        ...(row.metadata?.steer && typeof row.metadata.clientMessageId === 'string' ? { clientMessageId: row.metadata.clientMessageId } : {}),
        planStepId: collaborationOrigin?.planStepId ?? planStepId(row.metadata?.planStepId) ?? planStepId(row.planStepId),
        content: deferredContent ? '' : collaborationOrigin?.body ?? extractText(row.content),
        ...(deferredContent ? { deferredContent } : {}),
        ...(collaborationOrigin ? { collaborationOrigin } : childSenderId ? { childSenderId } : {}),
        ...(imageEditBase !== undefined ? { imageEditBase } : {}),
        ...(attachments !== undefined ? { attachments, attachmentUnavailable: attachments.length === 0 && (!Array.isArray(suppliedAttachments) || suppliedAttachments.length > 0) } : {}),
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt
      })
      continue
    }

    if (row.role === 'tool') {
      const toolCallId = typeof row.toolCallId === 'string' ? row.toolCallId : ''
      const open = toolCallId ? openTools.get(toolCallId) : undefined
      if (open) {
        const previous = open.message.tools[open.index]
        const subagent = normalizeSubagentRun(row.metadata?.subagent)
        const tool = finishTool(previous, { ...row, output: row.content, subagent })
        const body = row.deferredBody
        if (sessionId && body?.sessionId === sessionId && body.messageId && body.messageId === row.id && Number.isSafeInteger(body.bytes) && body.bytes > 0) {
          tool.deferredBody = { sessionId, messageId: body.messageId, bytes: body.bytes }
        }
        open.message.tools[open.index] = tool
        openTools.delete(toolCallId)
      }
      continue
    }

    if (row.role !== 'assistant') continue
    // 一轮 ReAct 会存成多条 assistant 行（每次工具调用截断一次）。
    // 对齐 wuzu-client：同一轮（conversationId 相同或紧邻）的 assistant 行
    // 合并回一条消息，过程块收成同一个折叠块，正文只在轮末出现一次。
    const prev = result[result.length - 1]
    const turnId = row.conversationId ?? row.metadata?.turnId
    const rowRunId = row.metadata?.runId ?? row.metadata?.rootRunId
    const attemptId = row.metadata?.attemptId ?? row.metadata?.rootAttemptId
    // Identity is an ownership boundary.  If either side carries a turn/run
    // identity, an unmarked row cannot be silently merged into it: legacy
    // rows without metadata are still merged with one another, but they must
    // never inherit a newer or older retry's error/status card by adjacency.
    const continuation = row.metadata?.executionContinuation
    const sameAttempt =
      prev && prev.role === 'assistant' &&
      turnId === prev.conversationId &&
      rowRunId === prev.runId && attemptId === prev.attemptId
    // Explicit execution continuation has a fresh physical attempt by design,
    // but it is still the same visible answer.  Require the exact predecessor
    // receipt; adjacency alone must never merge an unrelated retry/follow-up.
    const continuationAttemptId = continuation?.attemptId
    const continuationPreviousAttemptId = continuation?.previousAttemptId
    const sameContinuation = Boolean(prev && prev.role === 'assistant' &&
      turnId === prev.conversationId && rowRunId === prev.runId &&
      continuationAttemptId === attemptId && continuationPreviousAttemptId === prev.attemptId &&
      typeof continuationPreviousAttemptId === 'string' && continuationPreviousAttemptId.length > 0)
    const sameTurn = Boolean(sameAttempt || sameContinuation)
    const continueOutput = Boolean(sameTurn && prev && outputContinuations.has(prev))
    let message: ChatMessage
    if (sameTurn && prev) {
      message = prev
      if (sameContinuation) {
        // Keep one renderer card while moving its identity to the current
        // durable segment. The previous attempt remains in the server audit.
        message.id = row.metadata?.assistantSegmentId || row.id || message.id
        message.attemptId = attemptId
        // Any foreground tool from the predecessor attempt without a tool result
        // cannot still be running once continuation has moved to a fresh attempt.
        for (let toolIndex = 0; toolIndex < message.tools.length; toolIndex++) {
          const tool = message.tools[toolIndex]
          const detached = Boolean(
            tool.subagent ||
            tool.subagentRef ||
            tool.name === 'subagent' ||
            tool.name === 'subagent_start' ||
            tool.name === 'subagent_followup' ||
            tool.commandJob?.status === 'running' && tool.commandJob.background !== false
          )
          if (!detached && (tool.state === 'running' || tool.state === 'unknown') && openTools.has(tool.id)) {
            const settledJob = tool.commandJob && tool.commandJob.background === false && commandJobActive(tool.commandJob)
              ? { ...tool.commandJob, status: 'interrupted' as const }
              : tool.commandJob
            message.tools[toolIndex] = {
              ...tool,
              ...(settledJob ? { commandJob: settledJob } : {}),
              state: 'interrupted',
              metadata: {
                ...tool.metadata,
                status: 'interrupted',
                notExecuted: tool.metadata?.notExecuted ?? true,
                interrupted: true
              }
            }
          }
        }
      }
      // 轮内后续行时间更晚：更新为「本轮已知的最后时刻」，
      // 供历史回放后「任务耗时」用 startedAt~endedAt 跨度计算
      if (createdAt > (message.endedAt ?? 0)) message.endedAt = createdAt
    } else {
      message = {
        id: row.metadata?.assistantSegmentId || row.id || newId(),
        role: 'assistant',
        runId: rowRunId, attemptId,
        content: '',
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt,
        // 回放场景没有真实的流式起止点，用首行/末行 createdAt 兜底
        startedAt: createdAt,
        ...(turnId ? { conversationId: turnId } : {})
      }
      result.push(message)
    }
    const deferredContent = sessionId ? deferredContentFor(row, sessionId) : undefined
    if (deferredContent) {
      const previous = message.deferredContent
      const messageIds = previous?.messageIds.includes(deferredContent.messageIds[0])
        ? previous.messageIds
        : [...(previous?.messageIds ?? []), ...deferredContent.messageIds]
      message.deferredContent = { sessionId: deferredContent.sessionId, messageIds,
        bytes: (previous?.bytes ?? 0) + deferredContent.bytes }
    }
    if (row.processWindow && validProcessWindow(row.processWindow)) {
      // Even a slice starting halfway through a tool batch belongs to the original answer.
      message.processWindow = row.processWindow
      message.id = row.processWindow.assistantId
      message.startedAt = row.processWindow.startedAt ?? message.startedAt
    }
    const finalResult = normalizeFinalResult(row.metadata?.finalResult)
    if (finalResult && finalResult.runId === rowRunId && finalResult.turnId === turnId && finalResult.assistantMessageId === row.id) {
      message.finalResult = finalResult
    }
    if (row.modelId) message.modelId = row.modelId
    const deferredReasoning = row.deferredReasoning
    if (deferredReasoning && typeof deferredReasoning.sessionId === 'string' && deferredReasoning.sessionId === sessionId &&
      typeof deferredReasoning.messageId === 'string' && deferredReasoning.messageId === row.id &&
      Number.isSafeInteger(deferredReasoning.bytes) && deferredReasoning.bytes > 0) {
      const messageIds = message.deferredReasoning?.messageIds.includes(deferredReasoning.messageId)
        ? message.deferredReasoning.messageIds
        : [...(message.deferredReasoning?.messageIds ?? []), deferredReasoning.messageId]
      message.deferredReasoning = { sessionId, messageIds,
        bytes: (message.deferredReasoning?.bytes ?? 0) + deferredReasoning.bytes }
    }
    if (row.usage) {
      const precedingUsage = message.usage && typeof message.usage === 'object'
        ? message.usage as Record<string, unknown> : {}
      const rawUsage = typeof row.usage === 'object' ? row.usage as Record<string, unknown> : {}
      // Billing counters remain numeric and additive. Context phases and the
      // confirmed observation must survive without becoming billing increments.
      const usage: Record<string, unknown> = mergeUsageFrame(precedingUsage, row.usage)
      message.usage = usage
      const rowUsage = asNumberRecord(row.usage)
      const rowPrompt = rowUsage.currentPromptTokens ?? rowUsage.promptTokens
      if (rowPrompt !== undefined) {
        usage.currentPromptTokens = rowPrompt
        message.contextModelId = typeof rawUsage.contextModelId === 'string' && rawUsage.contextModelId
          ? rawUsage.contextModelId : row.modelId ??
            (typeof rawUsage.modelId === 'string' && rawUsage.modelId ? rawUsage.modelId : message.modelId)
        message.contextUsageEstimated = typeof row.metadata?.contextUsageEstimated === 'boolean'
          ? row.metadata.contextUsageEstimated
          : typeof rawUsage.contextUsageEstimated === 'boolean' ? rawUsage.contextUsageEstimated : undefined
        if (message.contextUsageEstimated !== undefined) usage.contextUsageEstimated = message.contextUsageEstimated
        const provisional = typeof row.metadata?.contextUsageProvisional === 'boolean'
          ? row.metadata.contextUsageProvisional
          : typeof rawUsage.contextUsageProvisional === 'boolean' ? rawUsage.contextUsageProvisional : undefined
        if (provisional !== undefined) usage.contextUsageProvisional = provisional
        const metadataEstimate = row.metadata?.requestInputTokenEstimate
        const rawEstimate = rawUsage.requestInputTokenEstimate
        const estimate = typeof metadataEstimate === 'number' && Number.isFinite(metadataEstimate) && metadataEstimate >= 0
          ? metadataEstimate : typeof rawEstimate === 'number' && Number.isFinite(rawEstimate) && rawEstimate >= 0 ? rawEstimate : undefined
        if (estimate !== undefined) usage.requestInputTokenEstimate = estimate
        else delete usage.requestInputTokenEstimate
        const confirmed = retainConfirmedContext(precedingUsage,
          { ...rawUsage, currentPromptTokens: rowPrompt, contextUsageProvisional: provisional },
          { modelId: message.contextModelId, estimated: message.contextUsageEstimated })
        if (confirmed) usage.confirmedContext = confirmed
      } else {
        // A later model/metadata announcement carries no new input sample.
        // Preserve its original model, phase, estimate and effective window.
        for (const key of [...USAGE_SNAPSHOT_KEYS, 'contextUsageEstimated', 'contextUsageProvisional', 'confirmedContext']) {
          if (Object.hasOwn(precedingUsage, key)) usage[key] = precedingUsage[key]
          else delete usage[key]
        }
      }
    }
    message.thinking += typeof row.reasoningContent === 'string' ? row.reasoningContent : ''

    // 本行的正文是调用工具前的说明，按「思考 → 正文 → 工具」回放，避免移到结果之后
    const rowItems: TimelineItem[] = []
    const rowThinking = typeof row.reasoningContent === 'string' ? row.reasoningContent : ''
    // 纯空白思考没有意义（一轮工具列表自检会产生 20+ 条碎 thinking 空段，回放时渲染成一列孤立箭头）
    if (rowThinking.trim()) rowItems.push({ kind: 'thinking', text: rowThinking })
    const rowContent = deferredContent ? '' : extractText(row.content)
    if (rowContent) {
      // Provider length continuations are one uninterrupted response, including inside code/JSON.
      const separator = message.content && !continueOutput ? '\n\n' : ''
      if (row.id) (message.historyTextRows ??= []).push({ id: row.id, start: message.content.length + separator.length })
      message.content += separator + rowContent
      rowItems.push({ kind: 'content', text: rowContent })
    }
    if (row.toolCall && typeof row.toolCall === 'object' && row.toolCall.name) {
      const interruptedAnnouncement = Boolean(
        row.metadata?.interruptedToolArguments !== undefined ||
        row.metadata?.notExecuted === true ||
        row.metadata?.interrupted === true
      )
      const tool: ToolActivity = {
        id: row.toolCall.id || newId(),
        planStepId: planStepId(row.toolCall.planStepId) ?? planStepId(row.metadata?.planStepId) ?? planStepId(row.planStepId),
        name: row.toolCall.name,
        args: JSON.stringify(row.toolCall.args ?? {}, null, 2),
        result: '',
        state: interruptedAnnouncement ? 'interrupted' : 'unknown',
        ...(interruptedAnnouncement ? { metadata: { status: 'interrupted', notExecuted: true, interrupted: true } } : {}),
        ...(row.toolCall.name === 'ask_user' ? { hidden: true } : {})
      }
      message.tools.push(tool)
      rowItems.push({ kind: 'tool', id: tool.id })
      if (tool.id) openTools.set(tool.id, { message, index: message.tools.length - 1 })
      if (tool.name === 'subagent_start' || tool.name === 'subagent_followup') {
        const anchors = subagentAnchors.get(tool.id) ?? []
        anchors.push({ row, message, index: message.tools.length - 1 })
        subagentAnchors.set(tool.id, anchors)
      }
    }
    // 对齐流式路径 appendTimeline：相邻同 kind 条目合并，避免一轮 ReAct 拆出 N 段碎 thinking
    for (const item of rowItems) {
      const last = message.items[message.items.length - 1]
      if (
        last &&
        (last.kind === 'thinking' || last.kind === 'content') &&
        last.kind === item.kind &&
        (item.kind === 'thinking' || item.kind === 'content')
      ) {
        last.text += item.kind === 'thinking' || continueOutput ? item.text : `\n\n${item.text}`
      } else {
        message.items.push(item)
      }
    }
    if (row.metadata?.outputContinuation === true) outputContinuations.add(message)
    else outputContinuations.delete(message)
  }

  return result
}

/**
 * 工具帧负载归一化。
 *
 * 引擎的 toolStart/toolCall/toolResult 等帧由工具层自行构造，字段名不完全统一，
 * 这里做一层容错提取，避免某个字段改名直接让 UI 空白。
 */
export function normalizeTool(raw: unknown): Partial<ToolActivity> {
  if (!raw || typeof raw !== 'object') return {}
  const record = raw as Record<string, unknown>

  const readField = (keys: string[], keepImages: boolean): string => {
    for (const key of keys) {
      const value = record[key]
      // 工具输出可能整体就是图片载荷；散文预算不能先把它截半，
      // 否则展示层永远解不出可渲染的图片。
      if (typeof value === 'string' && value) return keepImages ? boundedToolResultTextKeepingImages(value) : boundedToolResultText(value)
      if (value !== undefined && value !== null && typeof value === 'object') {
        return boundedToolResultJson(value)
      }
    }
    return ''
  }
  const readString = (...keys: string[]): string => readField(keys, false)

  const metadata = record.metadata && typeof record.metadata === 'object' ? record.metadata as Record<string, unknown> : undefined
  const guardianApproval = normalizeGuardianDecisionMeta(
    metadata?.guardianApproval ?? metadata?.guardian_approval ?? record.guardianApproval ?? record.guardian_approval
  )
  const output = readField(['output', 'result', 'content', 'text', 'outputPreview'], true)
  const preview = typeof metadata?.outputPreview === 'string' ? boundedToolResultTextKeepingImages(metadata.outputPreview) : ''
  // Context compaction changes what the model reads, not the user's evidence.
  // Older SQLite records may have lost the original bytes; disclose that loss.
  const result = output.trim() === '[tool result cleared]'
    ? preview && preview.trim() !== '[tool result cleared]' ? preview : '原工具输出已被旧版上下文压缩清除，当前记录无法恢复。'
    : output || preview
  const baseMetadata = (record.error as { code?: unknown } | undefined)?.code === 'TOOL_NOT_ALLOWED'
    ? { ...metadata, error: record.error }
    : metadata
  const resolvedMetadata = guardianApproval
    ? { ...baseMetadata, guardianApproval }
    : baseMetadata

  return {
    planStepId: planStepId(record.planStepId) ?? planStepId(metadata?.planStepId),
    id: readString('id', 'toolCallId', 'tool_call_id', 'callId', 'call_id'),
    name: readString('name', 'toolName', 'tool'),
    args: readString('args', 'arguments', 'input', 'params'),
    result,
    durationMs: numericField(record, 'durationMs'),
    startedAt: numericField(record, 'startedAt'),
    finishedAt: numericField(record, 'finishedAt'),
    // errorText flattens the frame to a message; keep the denial code for live and replayed rows.
    metadata: resolvedMetadata,
    error: errorText(
      record.error ??
        (record.metadata && typeof record.metadata === 'object'
          ? (record.metadata as Record<string, unknown>).error
          : undefined)
    ),
    commandJob: normalizeCommandJob(record.commandJob ?? (record.metadata as Record<string, unknown> | undefined)?.commandJob),
    subagentRef: normalizePublishedChildReference(record.publishedChild),
    subagent: normalizeSubagentRun(
      record.subagent ??
        (record.metadata && typeof record.metadata === 'object'
          ? (record.metadata as Record<string, unknown>).subagent
          : undefined)
    )
  }
}

export function finishTool(previous: ToolActivity, raw: unknown): ToolActivity {
  const normalized = normalizeTool(raw)
  const name = normalized.name || previous.name
  const waiting = !normalized.subagent && toolResultState(raw, name) === 'waiting'
  const fallbackState = toolResultState(raw, name)
  let commandJob = name === 'execute_cmd'
    ? normalized.commandJob ? mergeCommandJob(previous.commandJob, normalized.commandJob) : previous.commandJob
    : undefined
  // A foreground tool can receive an early live commandJob snapshot before finishing.
  // If its terminal tool_end arrives without an updated commandJob (e.g. abort/error),
  // do not let the stale running snapshot pin the finished tool back to "running".
  if (commandJob && !normalized.commandJob && commandJob.background === false && commandJobActive(commandJob) &&
    fallbackState !== 'running' && fallbackState !== 'waiting') {
    const settledStatus = fallbackState === 'cancelled' ? 'cancelled'
      : fallbackState === 'interrupted' ? 'interrupted'
        : fallbackState === 'error' ? 'failed' : 'succeeded'
    commandJob = { ...commandJob, status: settledStatus }
  }
  const subagent = normalized.subagent
    ? mergeSubagentRun(previous.subagent, normalized.subagent)
    : previous.subagent
  const {
    liveOutput: _liveOutput,
    liveOutputTruncated: _liveOutputTruncated,
    liveOutputDroppedBytes: _liveOutputDroppedBytes,
    liveOutputPty: _liveOutputPty,
    guardianReview,
    ...rest
  } = previous
  const settledGuardianReview = guardianReview?.phase === 'started' ? undefined : guardianReview
  return {
    ...rest,
    ...(settledGuardianReview ? { guardianReview: settledGuardianReview } : {}),
    planStepId: normalized.planStepId ?? previous.planStepId ?? subagent?.planStepId ?? normalized.subagentRef?.identity.planStepId,
    name,
    result:
      subagent?.resultSummary ?? subagent?.partialOutput ?? (normalized.result || previous.result),
    state: normalized.subagentRef && !subagent ? 'unknown' : commandJob ? commandToolState(commandJob) : subagent
      ? runToolState(subagent)
      : toolResultState(raw, normalized.name || previous.name),
    error: commandJob ? commandJob.error?.message : subagent?.error?.message ?? normalized.error,
    durationMs: normalized.durationMs ?? previous.durationMs,
    startedAt: normalized.startedAt ?? previous.startedAt,
    finishedAt: waiting ? undefined : normalized.finishedAt ?? previous.finishedAt,
    metadata: previous.metadata && normalized.metadata
      ? { ...previous.metadata, ...normalized.metadata }
      : normalized.metadata ?? previous.metadata,
    change: (normalized.metadata?.change as ToolActivity['change']) ?? previous.change,
    changes: mergeFileChanges(previous.change, previous.changes, normalized.metadata?.change, normalized.metadata?.changes, normalized.commandJob?.changes),
    subagent,
    commandJob,
    subagentRef: normalized.subagentRef ?? previous.subagentRef
  }
}

/** Late tool results belong to the original dispatch, not the last assistant of a newer turn. */
export function applyToolResult(messages: ChatMessage[], raw: unknown, runId?: string): ChatMessage[] {
  const id = normalizeTool(raw).id
  if (!id) return messages
  const owner = messages.findIndex((message) => (!runId || message.runId === runId) && message.tools.some((tool) => tool.id === id))
  if (owner < 0) return messages
  const message = messages[owner]
  return messages.map((item, index) =>
    index !== owner
      ? item
      : {
          ...message,
          tools: message.tools.map((tool) => (tool.id === id ? finishTool(tool, raw) : tool))
        }
  )
}

function numericField(record: Record<string, unknown>, key: string): number | undefined {
  const metadata = record.metadata && typeof record.metadata === 'object' ? record.metadata as Record<string, unknown> : {}
  const value = record[key] ?? metadata[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function readGuardianApproval(metadata?: Record<string, unknown>): GuardianDecisionMeta | undefined {
  if (!metadata) return undefined
  const decision = normalizeGuardianDecisionMeta(metadata.guardianApproval ?? metadata.guardian_approval)
  return decision?.decision === 'approve' ? decision : undefined
}
