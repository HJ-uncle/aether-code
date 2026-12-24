import type { ChatMessage } from '@renderer/core/engine/useChat'
import type { ConversationSearchHighlightTarget } from '@renderer/core/engine/conversation-search-contract'
import type { SessionResources, SessionTask, SessionTaskForkOrigin } from './state'

export interface ConversationForkAnchor {
  anchorMessageId?: string
  anchorTurnId?: string
  anchorRunId?: string
}

export interface ConversationForkRequest extends ConversationForkAnchor {
  sourceSessionId: string
  targetSessionId: string
  sourceTitle?: string
  includeMetadata?: {
    workspace?: boolean
    toolkits?: boolean
    securityMode?: boolean
    memorySettings?: boolean
  }
  requestKey?: string
}

export interface ConversationForkResponse {
  sessionId: string
  sourceSessionId: string
  anchor: {
    turnId: string | null
    runId?: string | null
    assistantMessageId: string
    mappedTurnId: string | null
    mappedRunId?: string | null
    mappedAssistantMessageId: string
  }
  copiedMessages: number
  copiedRuns: number
  inheritedSeqWatermark?: number
  inheritedTurnCount?: number
  compacted: boolean
  forkedAt?: number
  workspaceRoot?: string
  modelId?: string
}

export interface EngineForkOrigin {
  sourceSessionId: string
  sourceTitle?: string
  sourceTurnId?: string
  sourceRunId?: string
  sourceAssistantMessageId?: string
  mappedTurnId?: string
  mappedRunId?: string
  mappedAssistantMessageId?: string
  inheritedSeqWatermark?: number
  inheritedTurnCount?: number
  forkedAt: number
  sourceExists?: boolean
}

export interface SessionForkIndex {
  byId: Map<string, SessionTask>
  childrenBySource: Map<string, SessionTask[]>
}

export interface ResolvedForkParent {
  origin: SessionTaskForkOrigin
  parentTask: SessionTask | null
  parentTitle: string
}

export interface MessageRevealTarget {
  assistantMessageId?: string
  runId?: string
  turnId?: string
  /** 精确消息 id（会话搜索/消息跳转可直接定位用户或助手消息）。 */
  messageId?: string
  /** 与 messageId 联合使用的角色约束，缺省时任意角色均可匹配。 */
  role?: 'user' | 'assistant'
  /** 跳入会话后的词级高亮与精确定位上下文。 */
  highlight?: ConversationSearchHighlightTarget
}

const FORK_TITLE_SUFFIX = ' (分支)'
const MAX_TASK_TITLE_LENGTH = 80

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function isSyntheticMessageId(id: string | undefined): boolean {
  if (!id) return true
  return id.startsWith('segment:') || id.startsWith('run-')
}

/**
 * Extract the engine-addressable fork anchor for a completed assistant reply.
 * Returns null for user messages, running/failed/cancelled replies, or rows
 * that lack any persisted engine identifier.
 */
export function buildConversationForkAnchor(
  message: Pick<ChatMessage, 'id' | 'role' | 'status' | 'conversationId' | 'runId' | 'run'>
): ConversationForkAnchor | null {
  if (message.role !== 'assistant') return null
  if (message.status !== 'done') return null
  if (message.run && message.run.status !== 'succeeded') return null

  const runAssistantId = nonEmpty(message.run?.assistantMessageId)
  const rawMessageId = nonEmpty(message.id)
  const anchorMessageId =
    runAssistantId && !isSyntheticMessageId(runAssistantId)
      ? runAssistantId
      : rawMessageId && !isSyntheticMessageId(rawMessageId)
        ? rawMessageId
        : undefined
  const anchorTurnId = nonEmpty(message.run?.turnId) ?? nonEmpty(message.conversationId)
  const anchorRunId = nonEmpty(message.run?.runId) ?? nonEmpty(message.runId)

  if (!anchorMessageId && !anchorTurnId && !anchorRunId) return null
  return {
    ...(anchorMessageId ? { anchorMessageId } : {}),
    ...(anchorTurnId ? { anchorTurnId } : {}),
    ...(anchorRunId ? { anchorRunId } : {})
  }
}

export function canForkAssistantReply(
  message: Pick<ChatMessage, 'id' | 'role' | 'status' | 'conversationId' | 'runId' | 'run'>
): boolean {
  return buildConversationForkAnchor(message) !== null
}

/** Avoid stacking repeated "(分支)" suffixes when branching from an existing branch. */
export function forkedSessionTitle(sourceTitle: string): string {
  const normalized = sourceTitle.trim().replace(/\s+/g, ' ') || '新任务'
  if (normalized.endsWith(FORK_TITLE_SUFFIX)) {
    return normalized.slice(0, MAX_TASK_TITLE_LENGTH)
  }
  const baseLimit = Math.max(1, MAX_TASK_TITLE_LENGTH - FORK_TITLE_SUFFIX.length)
  const base = normalized.slice(0, baseLimit).trimEnd()
  return `${base}${FORK_TITLE_SUFFIX}`
}

function cloneSessionResources(resources: SessionResources | undefined): SessionResources | undefined {
  if (!resources) return undefined
  return {
    skills: [...resources.skills],
    mcpServers: [...resources.mcpServers],
    knowledgeBases: [...resources.knowledgeBases],
    ...(resources.knowledgeBaseMentionsConsumed ? { knowledgeBaseMentionsConsumed: [...resources.knowledgeBaseMentionsConsumed] } : {}),
    ...(resources.resourceOverrides ? { resourceOverrides: [...resources.resourceOverrides] } : {}),
    ...(resources.toolkits !== undefined ? { toolkits: [...resources.toolkits] } : {})
  }
}

/** Build the independent client task record for a newly forked engine session. */
export function buildForkedSessionTask(
  sourceTask: SessionTask,
  forkResult: ConversationForkResponse,
  now: number
): SessionTask {
  const sourceTurnId = nonEmpty(forkResult.anchor.turnId)
  const sourceRunId = nonEmpty(forkResult.anchor.runId)
  const sourceAssistantMessageId = nonEmpty(forkResult.anchor.assistantMessageId)
  const mappedTurnId = nonEmpty(forkResult.anchor.mappedTurnId)
  const mappedRunId = nonEmpty(forkResult.anchor.mappedRunId)
  const mappedAssistantMessageId = nonEmpty(forkResult.anchor.mappedAssistantMessageId)
  const inheritedSeqWatermark =
    typeof forkResult.inheritedSeqWatermark === 'number' && Number.isInteger(forkResult.inheritedSeqWatermark) && forkResult.inheritedSeqWatermark >= 0
      ? forkResult.inheritedSeqWatermark
      : undefined
  const inheritedTurnCount =
    typeof forkResult.inheritedTurnCount === 'number' && Number.isInteger(forkResult.inheritedTurnCount) && forkResult.inheritedTurnCount >= 0
      ? forkResult.inheritedTurnCount
      : undefined
  const forkedAt = typeof forkResult.forkedAt === 'number' && Number.isFinite(forkResult.forkedAt) ? forkResult.forkedAt : now
  const forkedFrom: SessionTaskForkOrigin = {
    sourceSessionId: nonEmpty(forkResult.sourceSessionId) ?? sourceTask.id,
    sourceTitle: nonEmpty(sourceTask.title) ?? '原会话',
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceAssistantMessageId ? { sourceAssistantMessageId } : {}),
    ...(mappedTurnId ? { mappedTurnId } : {}),
    ...(mappedRunId ? { mappedRunId } : {}),
    ...(mappedAssistantMessageId ? { mappedAssistantMessageId } : {}),
    ...(inheritedSeqWatermark !== undefined ? { inheritedSeqWatermark } : {}),
    ...(inheritedTurnCount !== undefined ? { inheritedTurnCount } : {}),
    forkedAt
  }
  return {
    id: forkResult.sessionId,
    title: forkedSessionTitle(sourceTask.title),
    draft: '',
    status: 'done',
    createdAt: now,
    updatedAt: now,
    workspacePath: forkResult.workspaceRoot ?? sourceTask.workspacePath ?? null,
    modelId: forkResult.modelId || sourceTask.modelId,
    attachments: [],
    sources: [],
    mentions: [],
    ...(sourceTask.agentId !== undefined ? { agentId: sourceTask.agentId } : {}),
    ...(sourceTask.agentLocked !== undefined ? { agentLocked: sourceTask.agentLocked } : {}),
    ...(sourceTask.resources ? { resources: cloneSessionResources(sourceTask.resources) } : {}),
    forkedFrom
  }
}

export function forkOriginFromEngine(
  origin: EngineForkOrigin | null | undefined,
  fallbackTitle?: string
): SessionTaskForkOrigin | undefined {
  if (!origin) return undefined
  const sourceSessionId = nonEmpty(origin.sourceSessionId)
  if (!sourceSessionId) return undefined
  const sourceTitle = nonEmpty(origin.sourceTitle) ?? nonEmpty(fallbackTitle) ?? '原会话'
  const sourceTurnId = nonEmpty(origin.sourceTurnId)
  const sourceRunId = nonEmpty(origin.sourceRunId)
  const sourceAssistantMessageId = nonEmpty(origin.sourceAssistantMessageId)
  const mappedTurnId = nonEmpty(origin.mappedTurnId)
  const mappedRunId = nonEmpty(origin.mappedRunId)
  const mappedAssistantMessageId = nonEmpty(origin.mappedAssistantMessageId)
  const inheritedSeqWatermark =
    typeof origin.inheritedSeqWatermark === 'number' && Number.isInteger(origin.inheritedSeqWatermark) && origin.inheritedSeqWatermark >= 0
      ? origin.inheritedSeqWatermark
      : undefined
  const inheritedTurnCount =
    typeof origin.inheritedTurnCount === 'number' && Number.isInteger(origin.inheritedTurnCount) && origin.inheritedTurnCount >= 0
      ? origin.inheritedTurnCount
      : undefined
  const forkedAt = typeof origin.forkedAt === 'number' && Number.isFinite(origin.forkedAt) ? origin.forkedAt : 0
  return {
    sourceSessionId,
    sourceTitle,
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceAssistantMessageId ? { sourceAssistantMessageId } : {}),
    ...(mappedTurnId ? { mappedTurnId } : {}),
    ...(mappedRunId ? { mappedRunId } : {}),
    ...(mappedAssistantMessageId ? { mappedAssistantMessageId } : {}),
    ...(inheritedSeqWatermark !== undefined ? { inheritedSeqWatermark } : {}),
    ...(inheritedTurnCount !== undefined ? { inheritedTurnCount } : {}),
    forkedAt
  }
}

export function buildSessionForkIndex(tasks: readonly SessionTask[]): SessionForkIndex {
  const byId = new Map<string, SessionTask>()
  const childrenBySource = new Map<string, SessionTask[]>()
  for (const task of tasks) {
    byId.set(task.id, task)
    const sourceId = task.forkedFrom?.sourceSessionId
    if (!sourceId || sourceId === task.id) continue
    const list = childrenBySource.get(sourceId)
    if (list) list.push(task)
    else childrenBySource.set(sourceId, [task])
  }
  for (const list of childrenBySource.values()) {
    list.sort((a, b) => {
      const aTime = a.forkedFrom?.forkedAt || a.createdAt
      const bTime = b.forkedFrom?.forkedAt || b.createdAt
      return bTime - aTime || a.id.localeCompare(b.id)
    })
  }
  return { byId, childrenBySource }
}

export function resolveForkParent(task: SessionTask, index: SessionForkIndex): ResolvedForkParent | null {
  const origin = task.forkedFrom
  if (!origin) return null
  const parentTask = index.byId.get(origin.sourceSessionId) ?? null
  const parentTitle = nonEmpty(parentTask?.title) ?? nonEmpty(origin.sourceTitle) ?? '原会话'
  return { origin, parentTask, parentTitle }
}

export function getForkChildren(taskId: string, index: SessionForkIndex): SessionTask[] {
  return index.childrenBySource.get(taskId) ?? []
}

function messageIdentifiers(
  message: Pick<ChatMessage, 'id' | 'role' | 'conversationId' | 'runId' | 'run'>
): { assistantIds: Set<string>; runIds: Set<string>; turnIds: Set<string> } {
  const assistantIds = new Set<string>()
  const runIds = new Set<string>()
  const turnIds = new Set<string>()
  const rawId = nonEmpty(message.id)
  if (rawId) assistantIds.add(rawId)
  const runAssistantId = nonEmpty(message.run?.assistantMessageId)
  if (runAssistantId) assistantIds.add(runAssistantId)
  const runId = nonEmpty(message.runId)
  if (runId) runIds.add(runId)
  const rootRunId = nonEmpty(message.run?.runId)
  if (rootRunId) runIds.add(rootRunId)
  const convId = nonEmpty(message.conversationId)
  if (convId) turnIds.add(convId)
  const rootTurnId = nonEmpty(message.run?.turnId)
  if (rootTurnId) turnIds.add(rootTurnId)
  return { assistantIds, runIds, turnIds }
}

/** Match child branches forked from a specific completed assistant reply in the source session. */
export function matchForkChildrenForMessage(
  children: readonly SessionTask[],
  message: Pick<ChatMessage, 'id' | 'role' | 'conversationId' | 'runId' | 'run'>
): SessionTask[] {
  if (message.role !== 'assistant' || !children.length) return []
  const ids = messageIdentifiers(message)
  return children.filter(child => {
    const origin = child.forkedFrom
    if (!origin) return false
    if (origin.sourceAssistantMessageId && ids.assistantIds.has(origin.sourceAssistantMessageId)) return true
    if (origin.sourceRunId && ids.runIds.has(origin.sourceRunId)) return true
    if (origin.sourceTurnId && ids.turnIds.has(origin.sourceTurnId)) return true
    return false
  })
}

/** Find the index of the inherited anchor reply inside a forked session (where the fork divider belongs). */
export function findForkOriginAnchorIndex(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'conversationId' | 'runId' | 'run'>[],
  origin: SessionTaskForkOrigin | undefined
): number {
  if (!origin) return -1
  const byAnchor = findMessageIndexForReveal(messages, {
    assistantMessageId: origin.mappedAssistantMessageId,
    runId: origin.mappedRunId,
    turnId: origin.mappedTurnId
  })
  if (byAnchor >= 0) return byAnchor
  // Deterministic turn-count boundary fallback when exact anchor IDs are unavailable.
  if (typeof origin.inheritedTurnCount === 'number' && origin.inheritedTurnCount > 0) {
    let seenUsers = 0
    let lastAssistantBeforeBoundary = -1
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (msg.role === 'user') {
        seenUsers += 1
        if (seenUsers > origin.inheritedTurnCount) break
      } else if (msg.role === 'assistant' && seenUsers > 0 && seenUsers <= origin.inheritedTurnCount) {
        lastAssistantBeforeBoundary = i
      }
    }
    if (lastAssistantBeforeBoundary >= 0) return lastAssistantBeforeBoundary
  }
  return -1
}

/** Resolve a message index in a transcript by exact messageId -> assistantMessageId -> runId -> turnId. */
export function findMessageIndexForReveal(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'conversationId' | 'runId' | 'run' | 'historyTextRows'>[],
  target: MessageRevealTarget
): number {
  const messageId = nonEmpty(target.messageId)
  const role = target.role
  const assistantId = nonEmpty(target.assistantMessageId)
  const runId = nonEmpty(target.runId)
  const turnId = nonEmpty(target.turnId)
  if (!messageId && !assistantId && !runId && !turnId) return -1

  if (messageId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (role && msg.role !== role) continue
      if (msg.id === messageId) return i
    }
    const merged = messages.findIndex(msg => (!role || msg.role === role) && msg.historyTextRows?.some(row => row.id === messageId))
    if (merged >= 0) return merged
    // messageId 未命中时保留后续 assistant/runId/turnId 兼容链，便于引擎
    // 侧返回的 assistantMessageId 与本地行 id 不一致时仍可定位。
    if (!assistantId && !runId && !turnId) return -1
  }

  if (assistantId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role !== 'assistant') continue
      if (msg.id === assistantId || msg.run?.assistantMessageId === assistantId) return i
    }
  }
  if (runId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role !== 'assistant') continue
      if (msg.runId === runId || msg.run?.runId === runId) return i
    }
  }
  if (turnId) {
    // 继续优先命中该轮助手回复，保持 fork 定位语义不变。
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.role !== 'assistant') continue
      if (msg.conversationId === turnId || msg.run?.turnId === turnId) return i
    }
    // 仅提供 turnId 且无助手命中时，回退到该轮次内的任意消息（含用户消息）。
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.id === turnId || msg.conversationId === turnId) return i
    }
  }
  return -1
}

export function revealTargetForParent(origin: SessionTaskForkOrigin): MessageRevealTarget {
  return {
    ...(origin.sourceAssistantMessageId ? { assistantMessageId: origin.sourceAssistantMessageId } : {}),
    ...(origin.sourceRunId ? { runId: origin.sourceRunId } : {}),
    ...(origin.sourceTurnId ? { turnId: origin.sourceTurnId } : {})
  }
}

export function revealTargetForBranch(origin: SessionTaskForkOrigin): MessageRevealTarget {
  return {
    ...(origin.mappedAssistantMessageId ? { assistantMessageId: origin.mappedAssistantMessageId } : {}),
    ...(origin.mappedRunId ? { runId: origin.mappedRunId } : {}),
    ...(origin.mappedTurnId ? { turnId: origin.mappedTurnId } : {})
  }
}
