import { commandJobDisplayLabel } from './command-job-state'
import { commandFailureLabel } from './tool-feedback'
import { toolDisplayName } from './tool-labels'
import { subagentResultPresentation } from './subagent-result'
import {
  SUBAGENT_STATUS_LABELS,
  errorText,
  isSubagentActive,
  isSubagentNeedsUser,
  isSubagentWaitingForRoot,
  mergeSubagentRun,
  normalizeSubagentRun,
  subagentStopReasonLabel
} from '@shared/subagent-reducer'
import type {
  SubagentDiscoveryRef,
  SubagentRun,
  SubagentRunStatus
} from '@shared/subagent'
import type { ChatMessage, ToolActivity } from './useChat'

export * from '@shared/subagent-reducer'

const STATUS_LABELS = SUBAGENT_STATUS_LABELS

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function runToolState(run: SubagentRun): ToolActivity['state'] {
  if (isSubagentActive(run.status)) return 'running'
  if (isSubagentNeedsUser(run) || isSubagentWaitingForRoot(run)) return 'waiting'
  if (run.status === 'succeeded') return 'done'
  if (run.status === 'cancelled') return 'cancelled'
  return 'error'
}


export function isDeferredTool(tool: ToolActivity): boolean {
  return tool.state === 'waiting' && tool.metadata?.deferred === true
}

export function isNotExecutedTool(tool: ToolActivity): boolean {
  return tool.metadata?.notExecuted === true
}

const PARTIAL_BATCH_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'delete_file', 'office_inspect'])

function partialBatchCounts(tool: ToolActivity): { succeeded: number; total: number } | null {
  if (!PARTIAL_BATCH_TOOLS.has(tool.name)) return null
  if (tool.state !== 'error' && tool.state !== 'done') return null
  let parsed: Record<string, unknown> | undefined
  if (typeof tool.result === 'string' && /^[[{]/.test(tool.result.trim())) {
    try { parsed = record(JSON.parse(tool.result)) } catch { /* ignore non-JSON */ }
  }
  const meta = record(tool.metadata)
  const source = parsed?.batch === true && Array.isArray(parsed.files)
    ? parsed
    : meta?.batch === true && Array.isArray(meta.files) ? meta : undefined
  if (!source) return null
  if (meta?.batchStatus && meta.batchStatus !== 'partial_success') return null
  const rows = (source.files as unknown[]).map(record)
  if (!rows.length || rows.some(row => !row || typeof row.path !== 'string' || typeof row.success !== 'boolean')) return null
  const succeeded = rows.filter(row => row!.success === true).length
  if (succeeded < 1 || succeeded >= rows.length) return null
  return { succeeded, total: rows.length }
}

export function toolStatusLabel(tool: ToolActivity): string {
  if (isDeferredTool(tool)) return '待继续'
  if (isNotExecutedTool(tool)) return '未执行'
  if (tool.subagentDeletion) return '记录已删除'
  const commandFailure = commandFailureLabel(tool)
  if (commandFailure) return commandFailure
  if (tool.commandJob) return commandJobDisplayLabel(tool.commandJob)
  const partial = partialBatchCounts(tool)
  if (partial) return `部分完成（${partial.succeeded}/${partial.total}）`
  if (tool.state === 'done' && (tool.name === 'generate_image' || tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music' || tool.name === 'transcribe_audio')) return '已完成'
  if (tool.state === 'done' && tool.name === 'subagent_followup') return '已接纳'
  if (tool.state === 'done' && tool.name === 'subagent_wait') return '已读取'
  if (tool.subagent) return isSubagentNeedsUser(tool.subagent) ? '待回答' : isSubagentWaitingForRoot(tool.subagent) ? '待主代理处理' : STATUS_LABELS[tool.subagent.status]
  if (tool.state === 'unknown') return '状态未知'
  if (tool.state === 'waiting') return '等待应答'
  if (tool.state === 'interrupted') return '已中断'
  if (tool.state === 'cancelled') return '已取消'
  if (tool.state === 'error') return '失败'
  return tool.state === 'running' ? '运行中' : '成功'
}

export function subagentStatusLabel(status: SubagentRunStatus): string {
  return STATUS_LABELS[status]
}

/** Child dispatch status requires evidence; ordinary legacy tools keep their existing compatibility. */
export function toolResultState(raw: unknown, name: string): ToolActivity['state'] {
  const r = record(raw) ?? {}
  const nested = record(r.metadata) ?? {}
  const run = normalizeSubagentRun(r.subagent ?? nested.subagent)
  if (run) return runToolState(run)
  const status = r.status ?? nested.status
  if (status === 'waiting') return 'waiting'
  if (status === 'interrupted') return 'interrupted'
  if (status === 'running') return 'running'
  if (status === 'succeeded') return 'done'
  if (status === 'failed') return 'error'
  const success = r.success ?? nested.success
  if (r.status === 'cancelled' || nested.status === 'cancelled') return 'cancelled'
  if (
    success === false ||
    r.isError === true ||
    r.is_error === true ||
    errorText(r.error ?? nested.error)
  )
    return 'error'
  if (success === true) return 'done'
  return name === 'subagent' || name === 'subagent_start' ? 'unknown' : 'done'
}

/** Own snapshots by the dispatch ID, including events arriving after a later parent turn starts. */
export function applySubagentDeletions(messages: ChatMessage[], refs: readonly SubagentDiscoveryRef[]): ChatMessage[] {
  const deleted = refs.filter(ref => ref.deleted)
  if (!deleted.length) return messages
  let changed = false
  const result = messages.map(message => {
    const tools = message.tools.map(tool => {
      const ref = deleted.find(ref => tool.id === ref.parentToolCallId && (
        tool.subagent
          ? ['runId', 'tenantId', 'parentSessionId', 'rootSessionId', 'parentConversationId', 'parentToolCallId', 'childSessionId']
            .every(key => tool.subagent![key as keyof SubagentRun] === ref[key as keyof SubagentDiscoveryRef])
          : tool.name === 'subagent' && !tool.subagentDeletion &&
            (message.id === ref.parentMessageId || message.conversationId === ref.parentConversationId)
      ))
      if (!ref || tool.subagentDeletion) return tool
      changed = true
      // Keep the invocation for diagnostics, but retire its actionable card.
      // A later cached snapshot must not turn the same dispatch back to running.
      return { ...tool, subagentDeletion: ref, state: 'unknown' as const, hidden: true }
    })
    return tools.some((tool, index) => tool !== message.tools[index]) ? { ...message, tools } : message
  })
  return changed ? result : messages
}

export function attachSubagentRuns(
  messages: ChatMessage[],
  runs: readonly SubagentRun[],
  restoreMissing = false
): ChatMessage[] {
  let result = messages
  for (const incoming of runs) {
    let owner = result.findIndex((m) =>
      m.tools.some((tool) => tool.id === incoming.parentToolCallId)
    )
    if (owner < 0)
      owner = result.findIndex(
        (m) =>
          m.role === 'assistant' &&
          (m.id === incoming.parentMessageId ||
            Boolean(
              incoming.parentConversationId && m.conversationId === incoming.parentConversationId
            ))
      )
    if (owner < 0) {
      if (!restoreMissing) continue
      // A committed dispatch can outlive an interrupted transcript projection. Restore the persisted parent identity.
      const restored: ChatMessage = {
        id: incoming.parentMessageId || `subagent-${incoming.runId}`,
        role: 'assistant',
        content: '',
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt: incoming.createdAt,
        conversationId: incoming.parentConversationId || undefined
      }
      const nextIndex = result.findIndex((m) => m.createdAt > incoming.createdAt)
      owner = nextIndex < 0 ? result.length : nextIndex
      result = [...result.slice(0, owner), restored, ...result.slice(owner)]
    }
    const message = result[owner]
    // A recovered prefix has fixed child evidence; independent inventory may be newer.
    if (message.publishedChildFence) continue
    const index = message.tools.findIndex((tool) => tool.id === incoming.parentToolCallId)
    const previous = index >= 0 ? message.tools[index] : undefined
    if (previous?.subagentDeletion) continue
    const run = mergeSubagentRun(previous?.subagent, incoming)
    if (previous?.subagent === run) continue
    const tool: ToolActivity = {
      ...previous,
      id: run.parentToolCallId,
      planStepId: previous?.planStepId ?? run.planStepId,
      name: 'subagent',
      args: previous?.args || JSON.stringify({ task: run.task, description: run.description }),
      result: run.resultSummary ?? run.partialOutput ?? previous?.result ?? '',
      state: runToolState(run),
      subagent: run,
      error: run.error?.message,
      startedAt: run.startedAt ?? run.createdAt
    }
    const tools = [...message.tools]
    if (index < 0) tools.push(tool)
    else tools[index] = tool
    const next = {
      ...message,
      tools,
      items: index < 0 ? [...message.items, { kind: 'tool' as const, id: tool.id }] : message.items
    }
    result = [...result.slice(0, owner), next, ...result.slice(owner + 1)]
  }
  return result
}

export function exportSubagentDetails(tool: ToolActivity): string {
  const run = tool.subagent
  const reason = run?.error?.message ?? tool.error
  const lines = [reason ? `失败原因：${reason}` : '']
  if (run) {
    lines.push(`目标任务：${run.task}`)
    if (run.stopReason) lines.push(`结束原因：${subagentStopReasonLabel(run.stopReason)}`)
    if (run.externalEffectStatus === 'unknown') lines.push('已停止本地执行；外部操作结果可能未知')
    const runTerminal = run.status !== 'running' && run.status !== 'queued' && run.status !== 'cancelling'
    for (const call of run.toolCalls) {
      const statusText =
        call.status === 'succeeded'
          ? '成功'
          : call.status === 'failed'
            ? '失败'
            : call.status === 'cancelled'
              ? '已取消'
              : runTerminal
                ? run.status === 'cancelled' ? '已取消' : '已中断'
                : '运行中'
      lines.push(
        `  - ${toolDisplayName(call.name)}（${statusText}）${call.error?.message ? `：${call.error.message}` : ''}`
      )
      if (call.args !== undefined)
        lines.push(
          `    参数：${typeof call.args === 'string' ? call.args : JSON.stringify(call.args)}`
        )
      if (call.output) lines.push(`    结果：${call.output}`)
      if ('detailTruncated' in call && call.detailTruncated) lines.push('    详情不完整：仅导出当前加载的参数和结果预览。')
    }
    const result = subagentResultPresentation(run)
    if (result.notice) lines.push(`结果完整性：${result.notice}`)
    if (result.referenced) lines.push(`完整结果引用：${run.resultRef}；UTF-8 ${run.resultBytes} bytes；SHA-256 ${run.resultHash}${result.partial ? '；部分输出' : ''}`)
    if (run.resultSummary || run.partialOutput)
      lines.push(run.resultSummary ?? run.partialOutput ?? '')
    lines.push(
      `工具调用 ${run.schemaVersion === 2 ? `${run.toolCount}；已加载 ${run.toolCalls.length}；记录水位 #${run.lastSeq}；完整性 ${run.coverage.completeness}` : run.toolCalls.length}；Tokens ${run.usage.unknown ? '未知' : (run.usage.totalTokens ?? '未知')}`
    )
    if (run.schemaVersion === 2 && (run.coverage.hasMore || run.coverage.completeness !== 'complete'))
      lines.push('工具记录不完整：此导出仅含当前已加载记录，不能据此判定其余工具未执行。')
    if (run.durationMs !== undefined) lines.push(`耗时：${(run.durationMs / 1000).toFixed(1)}s`)
  } else if (tool.name === 'subagent') {
    lines.push('旧记录未保存结构化详情。')
    if (tool.result) lines.push(tool.result.split('__SUBAGENT_META__')[0].trim())
  }
  return lines.filter(Boolean).join('\n')
}
