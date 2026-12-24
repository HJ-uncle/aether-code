import { normalizeImageBatch, normalizeRootRunActivity, normalizeRootRunCompaction, normalizeRootRunRequestConfig, type RootRun, type RootRunStatus } from '@shared/root-run'
import type { ChatMessage } from './useChat'
import { normalizeRunPending } from './pending'
import { mergeContinuationAssistantSegments } from './chat-timeline'

const statuses: RootRunStatus[] = ['running', 'waiting', 'succeeded', 'failed', 'cancelled', 'interrupted']
// One snapshot belongs to one session/run. A tool may ask more than once;
// only a durable request ID identifies a decision, and answers are final.
function uniqueRequests(items: RootRun['pending']): RootRun['pending'] {
  if (items.length < 2) return items
  const byId = new Map<string, RootRun['pending'][number]>()
  for (const item of items) {
    if (byId.get(item.requestId)?.status !== 'answered') byId.set(item.requestId, item)
  }
  return byId.size === items.length ? items : [...byId.values()]
}

export function normalizeRootRun(raw: unknown): RootRun | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const run = raw as RootRun & { outputMetrics?: unknown }
  if (run.schemaVersion !== 1 || !run.runId || !run.sessionId || !run.turnId || !run.userMessageId ||
    !statuses.includes(run.status) || !Number.isInteger(run.version) || !Array.isArray(run.pending)) return undefined
  // Older engines may still return the retired output-measurement field; never let it back into live state.
  const { outputMetrics: _retiredOutputMetrics, ...current } = run
  return { ...current, pending: uniqueRequests(run.pending), imageBatch: normalizeImageBatch(run.imageBatch, run.status), requestConfig: normalizeRootRunRequestConfig(run.requestConfig), compaction: normalizeRootRunCompaction(run.compaction),
    deferredToolCallIds: Array.isArray(run.deferredToolCallIds) && run.deferredToolCallIds.every(id => typeof id === 'string') ? [...run.deferredToolCallIds] : undefined,
    activity: run.status === 'running' ? normalizeRootRunActivity(run.activity) : undefined }
}
export function rootStatus(status: RootRunStatus): ChatMessage['status'] {
  return status === 'succeeded' ? 'done' : status === 'failed' ? 'error' :
    status === 'cancelled' ? 'aborted' : status === 'running' ? 'streaming' : status
}
export function rootStatusLabel(status: RootRunStatus): string {
  return { running: '运行中', waiting: '等待应答', succeeded: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }[status]
}
export function mergeRootRun(previous: RootRun | undefined, next: RootRun): RootRun {
  if (!previous) return next
  if (previous.runId !== next.runId || previous.sessionId !== next.sessionId || next.version <= previous.version) return previous
  if (!next.pending.some(item => item.status === 'pending')) return next
  const answered = new Map(previous.pending.filter(item => item.status === 'answered').map(item => [item.requestId, item]))
  if (!answered.size) return next
  return { ...next, pending: next.pending.map(item => item.status === 'pending' ? answered.get(item.requestId) ?? item : item) }
}

function rootRunErrorMessage(run: RootRun): string | undefined {
  const error = typeof run.error === 'string' ? run.error : run.error?.message
  const code = typeof run.error === 'object' ? run.error?.code : undefined
  // 旧引擎和历史记录只有通用英文；更具体的服务端诊断应原样保留。
  if (error === 'Upstream stream ended before a terminal completion marker') return '模型服务提前结束了连接，未收到完整回复。请先查看本轮是否已有成果，再决定是否重试。'
  if (error === 'Model returned no final answer' && (code === 'EMPTY_OUTPUT' || run.stopReason === 'empty_output')) {
    return '未收到模型的最终回答。模型服务可能返回了空内容，或响应未被正确解析；请重试，若仍失败请检查模型服务配置。'
  }
  return error
}

type RootRunBoundary = { id: string; createdAt: number } | undefined

interface RootRunBatchIndex {
  usersById: Map<string, number[]>
  assistantsById: Map<string, number[]>
  assistantsByRunId: Map<string, number[]>
  assistantsByTurnId: Map<string, number[]>
  runMessagesByRunId: Map<string, number[]>
  boundaries: RootRunBoundary[]
  maxRunVersion: Map<string, number>
}

function addIndex(map: Map<string, number[]>, key: string | undefined, index: number): void {
  if (!key) return
  const entries = map.get(key)
  if (entries) entries.push(index)
  else map.set(key, [index])
}
function addIndexIfMissing(map: Map<string, number[]>, key: string | undefined, index: number): void {
  if (!key) return
  const entries = map.get(key)
  if (entries) {
    if (!entries.includes(index)) entries.push(index)
  } else map.set(key, [index])
}

/**
 * Build the identities needed by a snapshot restore once, rather than asking
 * every historical run to scan the complete transcript.  The index only
 * contains stable identities; a complex run still falls back to applyRootRun.
 */
function indexRootRunMessages(messages: ChatMessage[]): RootRunBatchIndex {
  const usersById = new Map<string, number[]>()
  const assistantsById = new Map<string, number[]>()
  const assistantsByRunId = new Map<string, number[]>()
  const assistantsByTurnId = new Map<string, number[]>()
  const runMessagesByRunId = new Map<string, number[]>()
  const boundaries: RootRunBoundary[] = Array.from({ length: messages.length })
  const maxRunVersion = new Map<string, number>()

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role === 'user') addIndex(usersById, message.id, index)
    if (message.role === 'assistant') {
      addIndex(assistantsById, message.id, index)
      addIndex(assistantsByRunId, message.runId, index)
      addIndex(assistantsByTurnId, message.conversationId, index)
    }
    if (message.run?.runId) {
      addIndex(runMessagesByRunId, message.run.runId, index)
      const previous = maxRunVersion.get(message.run.runId)
      if (previous === undefined || message.run.version > previous) maxRunVersion.set(message.run.runId, message.run.version)
    }
  }

  // This is the same backwards user-boundary calculation used by applyRootRun.
  // Store only the fields needed for segment IDs and terminal timestamps so the
  // batch path does not retain an extra reference to every historical user row.
  let nextUser: ChatMessage | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') nextUser = message
    else if (nextUser) boundaries[index] = { id: nextUser.id, createdAt: nextUser.createdAt }
  }

  return { usersById, assistantsById, assistantsByRunId, assistantsByTurnId, runMessagesByRunId, boundaries, maxRunVersion }
}

function mergedAssistantIndices(index: RootRunBatchIndex, run: RootRun): number[] {
  const indices = new Set<number>()
  for (const source of [
    index.assistantsById.get(run.assistantMessageId),
    index.assistantsByRunId.get(run.runId),
    index.assistantsByTurnId.get(run.turnId),
  ]) {
    for (const position of source ?? []) indices.add(position)
  }
  return [...indices].sort((a, b) => a - b)
}

function hasContinuationDecision(index: RootRunBatchIndex, messages: ChatMessage[], run: RootRun): boolean {
  if (!run.attemptId) return false
  for (const position of index.runMessagesByRunId.get(run.runId) ?? []) {
    const message = messages[position]
    if (message.run?.turnId === run.turnId && message.run.attemptId &&
      message.run.attemptId !== run.attemptId && message.run.version < run.version &&
      message.run.assistantMessageId !== run.assistantMessageId) return true
  }
  return false
}

/**
 * The normal cold-history run has no pending decision, deferred sibling, or
 * continuation boundary.  In that case all work is local to the run's user and
 * assistant rows.  Keep the old implementation for the exceptional protocols;
 * this makes the optimization behavior-preserving instead of silently dropping
 * approval, retry, or continuation semantics.
 */
function canApplyIndexedRootRun(index: RootRunBatchIndex, messages: ChatMessage[], run: RootRun, assistants: number[]): boolean {
  if (run.pending.length || run.deferredToolCallIds?.length || run.continuationReceipt || hasContinuationDecision(index, messages, run)) return false
  // Missing assistants need the legacy positional/synthetic-card recovery path.
  if (!assistants.length) return false
  return true
}

function indexedRootRunUpdate(message: ChatMessage, position: number, rootAssistantPosition: number, boundary: RootRunBoundary, run: RootRun): ChatMessage {
  const current = position === rootAssistantPosition
  const error = run.status === 'failed' || run.status === 'interrupted' || run.status === 'cancelled'
    ? rootRunErrorMessage(run)
    : undefined
  const tools = message.tools.map(tool => {
    if (tool.subagent || tool.commandJob) return tool
    if (tool.state === 'running' && run.status !== 'running' && run.status !== 'waiting') return {
      ...tool,
      state: run.status === 'cancelled' ? 'cancelled' as const : 'interrupted' as const,
      error: tool.error ?? '工具未报告最终结果'
    }
    return tool
  })
  return {
    ...message,
    runId: run.runId,
    conversationId: run.turnId,
    run,
    attemptId: message.attemptId ?? (current ? run.attemptId : undefined),
    id: current ? run.assistantMessageId || message.id : message.id === run.assistantMessageId
      ? `segment:${run.runId}:before:${boundary?.id ?? message.createdAt}` : message.id,
    status: current ? rootStatus(run.status) : 'done',
    modelId: (current ? run.actualModelId : message.modelId) ||
      (message.usage && typeof message.usage === 'object' && typeof (message.usage as Record<string, unknown>).modelId === 'string'
        ? (message.usage as { modelId: string }).modelId : undefined) || message.modelId || run.modelId,
    startedAt: current ? run.startedAt ?? message.startedAt ?? run.createdAt : message.startedAt ?? message.createdAt,
    endedAt: current ? run.finishedAt : message.endedAt ?? (boundary?.createdAt || undefined),
    error: current ? error || (run.status === 'interrupted' ? '运行已中断，未自动重试' : undefined) : undefined,
    interactions: [],
    pending: undefined,
    answered: undefined,
    tools,
  }
}

function applyIndexedRootRun(messages: ChatMessage[], index: RootRunBatchIndex, run: RootRun, assistants: number[]): void {
  const users = index.usersById.get(run.userMessageId) ?? []
  const rootAssistantPosition = assistants[assistants.length - 1]
  for (const position of users) {
    const message = messages[position]
    messages[position] = { ...message, runId: run.runId, conversationId: run.turnId, run }
    addIndexIfMissing(index.runMessagesByRunId, run.runId, position)
  }
  for (const position of assistants) {
    const previousId = messages[position].id
    const updated = indexedRootRunUpdate(messages[position], position, rootAssistantPosition, index.boundaries[position], run)
    messages[position] = updated
    addIndexIfMissing(index.assistantsByRunId, run.runId, position)
    addIndexIfMissing(index.assistantsByTurnId, run.turnId, position)
    addIndexIfMissing(index.runMessagesByRunId, run.runId, position)
    if (updated.id !== previousId) {
      const previous = index.assistantsById.get(previousId)
      if (previous) {
        const remaining = previous.filter(item => item !== position)
        if (remaining.length) previous.splice(0, previous.length, ...remaining)
        else index.assistantsById.delete(previousId)
      }
      addIndexIfMissing(index.assistantsById, updated.id, position)
    }
  }
  index.maxRunVersion.set(run.runId, run.version)
}

/** Bind only explicit engine identities; optimistic IDs may be supplied exactly once by the owning stream. */
export function applyRootRun(
  messages: ChatMessage[], run: RootRun,
  optimistic?: { userId?: string; assistantId?: string }
): ChatMessage[] {
  if (messages.some(message => message.run?.runId === run.runId && message.run.version > run.version)) return messages
  const receipt = run.continuationReceipt
  const continued = receipt?.protocolVersion === 1 && receipt.rootRunId === run.runId && receipt.turnId === run.turnId &&
    receipt.sessionId === run.sessionId && receipt.attemptId === run.attemptId && receipt.previousAttemptId !== receipt.attemptId &&
    receipt.assistantIdentityKind === 'continuation-segment'
  const resumedDecision = run.attemptId && messages.some(message => message.run?.runId === run.runId && message.run.turnId === run.turnId &&
    message.run.attemptId && message.run.attemptId !== run.attemptId && message.run.version < run.version && message.run.assistantMessageId !== run.assistantMessageId)
  if ((continued || resumedDecision) && run.assistantMessageId &&
    !messages.some(message => message.role === 'assistant' && (message.id === run.assistantMessageId ||
      message.runId === run.runId && message.attemptId === run.attemptId))) {
    const previous = messages.findLastIndex(message => message.runId === run.runId || message.conversationId === run.turnId || message.id === run.userMessageId)
    if (previous >= 0) {
      messages = [...messages]
      messages.splice(previous + 1, 0, { id: run.assistantMessageId, runId: run.runId, attemptId: run.attemptId,
        conversationId: run.turnId, role: 'assistant', content: '', thinking: '', tools: [], items: [],
        status: rootStatus(run.status), createdAt: continued ? receipt!.acceptedAt : run.updatedAt, startedAt: run.startedAt })
    }
  }
  // A continuation gets a new durable segment, but the conversation surface
  // must read as one answer. Merge only the exact server-declared predecessor;
  // steering/follow-up turns without a continuation receipt remain separate.
  if (continued) {
    messages = mergeContinuationAssistantSegments(messages, {
      runId: run.runId, turnId: run.turnId, previousAttemptId: receipt!.previousAttemptId,
      previousMessageId: receipt!.assistantAnchorId,
      attemptId: run.attemptId!, messageId: run.assistantMessageId!,
    })
  }
  let assistantFound = false
  // Steering splits one root into several transcript segments. Only its last
  // assistant owns the live status, final identity and unanswered interaction.
  const ownsAssistant = (message: ChatMessage): boolean => message.role === 'assistant' &&
    (message.id === run.assistantMessageId || message.id === optimistic?.assistantId ||
      message.runId === run.runId || message.conversationId === run.turnId)
  const rootAssistant = [...messages].reverse().find(ownsAssistant)
  const historicalToolOwners = new Map<string, ChatMessage>()
  for (const message of messages) {
    if (message === rootAssistant || !ownsAssistant(message)) continue
    for (const tool of message.tools) if (!historicalToolOwners.has(tool.id)) historicalToolOwners.set(tool.id, message)
  }
  const deferredIds = new Set(run.deferredToolCallIds ?? [])
  const interactions = run.pending.map(item => normalizeRunPending(item, run.runId)).filter(item => item !== null)
  const boundaries = new Map<ChatMessage, ChatMessage | undefined>()
  let nextUser: ChatMessage | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') nextUser = message
    else if (message !== rootAssistant) boundaries.set(message, nextUser)
  }
  /**
   * A few legacy history rows predate the durable identity envelope and have
   * neither conversationId nor runId.  They are still recoverable when they
   * sit directly after this run's user row; the caller marks that positional
   * candidate explicitly so an unrelated orphan later in the transcript is
   * never claimed by a run.
   */
  const update = (message: ChatMessage, positionalAssistant = false): ChatMessage => {
    const own = message.runId === run.runId || message.conversationId === run.turnId ||
      message.id === (message.role === 'user' ? run.userMessageId : run.assistantMessageId) ||
      message.id === (message.role === 'user' ? optimistic?.userId : optimistic?.assistantId) ||
      positionalAssistant && message.role === 'assistant' && !message.runId && !message.conversationId && !message.run
    if (!own) return message
    if (message.run && message.run.version > run.version) return message
    const base = { ...message, runId: run.runId, conversationId: run.turnId, run }
    if (message.role === 'user') return { ...base, id: message.id === optimistic?.userId ? run.userMessageId : message.id }
    assistantFound = true
    const current = message === rootAssistant || positionalAssistant || !rootAssistant
    const boundary = boundaries.get(message)
    // Unanswered requests belong to the live tail, even when their tool began
    // before a supplement. Answered history returns to that tool's segment.
    const ownInteractions = interactions.filter(item => {
      const historyOwner = historicalToolOwners.get(item.toolCallId)
      return item.status === 'answered' && historyOwner ? historyOwner === message : current
    })
    const pending = current ? interactions.find(item => item.status !== 'answered') : undefined
    // A waiting run carries the ask/permission question in `run.error` as a
    // durable diagnostic for recovery. It is not a failure and must not render
    // the question again in the red message error strip below the card.
    const error = run.status === 'failed' || run.status === 'interrupted' || run.status === 'cancelled'
      ? rootRunErrorMessage(run)
      : undefined
    return {
      ...base,
      attemptId: message.attemptId ?? (current ? run.attemptId : undefined),
      id: current ? run.assistantMessageId || message.id : message.id === run.assistantMessageId
        ? `segment:${run.runId}:before:${boundary?.id ?? message.createdAt}` : message.id,
      status: current ? rootStatus(run.status) : 'done',
      modelId: (current ? run.actualModelId : message.modelId) ||
        (message.usage && typeof message.usage === 'object' && typeof (message.usage as Record<string, unknown>).modelId === 'string'
          ? (message.usage as { modelId: string }).modelId : undefined) || message.modelId || run.modelId,
      startedAt: current ? run.startedAt ?? message.startedAt ?? run.createdAt : message.startedAt ?? message.createdAt,
      endedAt: current ? run.finishedAt : message.endedAt ?? (boundary?.createdAt || undefined),
      error: current ? error || (run.status === 'interrupted' ? '运行已中断，未自动重试' : undefined) : undefined,
      interactions: ownInteractions,
      pending,
      answered: undefined,
      tools: message.tools.map(tool => {
        const interaction = interactions.find(item => item.toolCallId === tool.id)
        if (interaction?.status === 'pending') return { ...tool, state: run.status === 'waiting' ? 'waiting' : run.status === 'cancelled' ? 'cancelled' : 'interrupted', hidden: tool.name === 'ask_user' ? true : tool.hidden }
        if (interaction?.status === 'answered' && tool.state === 'waiting' && tool.finishedAt === undefined && !tool.subagent && !tool.commandJob) return {
          ...tool,
          state: interaction.kind === 'ask'
            ? 'done'
            : interaction.output === 'rejected'
              ? 'cancelled'
              : run.status === 'running'
                ? 'running'
                : run.status === 'waiting'
                  ? 'waiting'
                  : run.status === 'cancelled'
                    ? 'cancelled'
                    : 'interrupted',
          result: interaction.output ?? tool.result,
          hidden: tool.name === 'ask_user' ? true : undefined
        }
        if (interaction?.status === 'answered' && tool.hidden) return { ...tool, hidden: tool.name === 'ask_user' ? true : undefined }
        if (tool.subagent || tool.commandJob) return tool
        const deferred = deferredIds.has(tool.id) || tool.state === 'waiting' && tool.metadata?.deferred === true
        if (deferred && run.status !== 'running' && (tool.state === 'waiting' || tool.state === 'unknown')) return {
          ...tool,
          state: run.status === 'waiting' ? 'waiting' : 'cancelled',
          metadata: { ...tool.metadata, ...(run.status === 'waiting'
            ? { deferred: true, waitingReason: 'batch_waiting' }
            : { notExecuted: true, notExecutedReason: run.status === 'cancelled' ? 'run_cancelled' : 'run_ended' }) }
        }
        if (tool.state === 'running' && run.status !== 'running' && run.status !== 'waiting') return {
          ...tool, state: run.status === 'cancelled' ? 'cancelled' : 'interrupted',
          error: tool.error ?? '工具未报告最终结果'
        }
        return tool
      })
    }
  }
  // Do not pass `update` directly to Array#map: its second callback argument
  // is the numeric index, which would accidentally enable the positional
  // legacy-assistant fallback for every other assistant row.
  const result = messages.map(message => update(message))
  if (!assistantFound) {
    // Empty-output/failed turns may have a durable root-run record and a user
    // history row, but no assistant row at all.  Appending the synthetic error
    // card to the end makes it drift below later retries after a restart. Keep
    // the card attached to its own request by inserting it immediately after
    // the matching user message, which is also where the live optimistic turn
    // rendered it before persistence caught up.
    const userIndex = result.findIndex(message => message.role === 'user' && message.id === run.userMessageId)
    if (userIndex >= 0) {
      const positionalAssistant = result[userIndex + 1]
      if (positionalAssistant?.role === 'assistant' && !positionalAssistant.runId && !positionalAssistant.conversationId && !positionalAssistant.run) {
        result[userIndex + 1] = update(positionalAssistant, true)
        return result
      }
      const assistant = update({
        id: run.assistantMessageId || `run-${run.runId}`, runId: run.runId, conversationId: run.turnId,
        role: 'assistant', content: '', thinking: '', tools: [], items: [], status: rootStatus(run.status), createdAt: run.createdAt
      })
      result.splice(userIndex + 1, 0, assistant)
    }
  }
  return result
}

export function applyRootRuns(messages: ChatMessage[], runs: RootRun[]): ChatMessage[] {
  const ordered = [...runs].sort((a, b) => a.seq - b.seq)
  if (!ordered.length) return messages

  let result = messages
  let ownsArray = false
  let index = indexRootRunMessages(result)
  for (const run of ordered) {
    // This is the same stale-frame guard as applyRootRun, but served from the
    // one-pass index instead of scanning every message for every run.
    if ((index.maxRunVersion.get(run.runId) ?? -Infinity) > run.version) continue
    const assistants = mergedAssistantIndices(index, run)
    if (canApplyIndexedRootRun(index, result, run, assistants)) {
      if (!ownsArray) {
        result = result.slice()
        ownsArray = true
      }
      applyIndexedRootRun(result, index, run, assistants)
      continue
    }

    // Approval/deferred/continuation/synthetic rows can change the transcript
    // shape. Preserve the battle-tested path and rebuild the index only at that
    // boundary; ordinary historical runs never pay this cost.
    result = applyRootRun(result, run)
    ownsArray = true
    index = indexRootRunMessages(result)
  }
  return result
}

export function finishTransport(message: ChatMessage, error?: string, receivedAt = Date.now()): ChatMessage {
  if (message.run && message.run.status !== 'running') return error ? { ...message, error } : message
  const terminalToolState: ChatMessage['tools'][number]['state'] = error ? 'error' : 'interrupted'
  const fallbackToolError = error ?? '连接已结束，工具未报告最终结果'
  const tools = message.tools.map(tool => {
    const clearedGuardian = tool.guardianReview?.phase === 'started' ? undefined : tool.guardianReview
    if (tool.subagent || tool.commandJob) {
      return clearedGuardian === tool.guardianReview ? tool : { ...tool, guardianReview: clearedGuardian }
    }
    if (tool.state === 'running' || tool.state === 'waiting') {
      return { ...tool, guardianReview: clearedGuardian, state: terminalToolState, error: tool.error ?? fallbackToolError }
    }
    return clearedGuardian === tool.guardianReview ? tool : { ...tool, guardianReview: clearedGuardian }
  })
  return {
    ...message,
    tools,
    status: error ? 'error' : 'interrupted',
    error: error ?? '连接已结束，但尚未收到运行终态；请重新加载会话查看结果',
    endedAt: receivedAt
  }
}
