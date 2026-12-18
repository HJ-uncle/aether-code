import type { EngineHistoryRow } from './chat-history'

export function planStepId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value ? value : undefined
}

const PLAN_CONTROLS = new Set(['plan_update', 'todo_create', 'todo_list', 'todo_update', 'todo_delete'])
const FAILURES = new Set(['error', 'failed', 'blocked', 'denied', 'rejected'])

export function isTaskPlanControl(name: string | undefined): boolean {
  return Boolean(name && PLAN_CONTROLS.has(name))
}

interface PlanReceipt {
  name?: string
  state?: string
  status?: string
  success?: boolean
  error?: unknown
  subagentDeletion?: unknown
  metadata?: { status?: unknown; success?: unknown; error?: unknown; code?: unknown; notExecuted?: unknown; notExecutedReason?: unknown }
}

function pendingCode(receipt: PlanReceipt): string | undefined {
  const reason = receipt.metadata?.notExecutedReason
  return receipt.metadata?.notExecuted === true && (reason === 'user_input_pending' || reason === 'collaboration_pending')
    ? reason.toUpperCase() : undefined
}

/** A cancellation can coexist with a failed preflight. Inspect all evidence,
 * not just the outer state or the first code (which may be the yield). */
export function receiptFailure(receipt: PlanReceipt): string | undefined {
  const { metadata } = receipt
  const pending = pendingCode(receipt)
  let issue: string | undefined
  for (const error of [metadata?.code, metadata?.error, receipt.error]) {
    if (!error) continue
    const value = typeof error === 'object' && 'code' in error ? error.code : error
    if (value === 'TOOL_NOT_ALLOWED' || value === 'Tool execution was blocked') return 'TOOL_NOT_ALLOWED'
    if (pending && value === pending) continue
    if (value === 'Cancelled' && !pending && (receipt.state === 'cancelled' || metadata?.notExecuted === true)) continue
    issue ??= typeof value === 'string' && value ? value : 'TOOL_ERROR'
  }
  if (issue) return issue
  const states = [receipt.state, receipt.status, metadata?.status]
  if (states.some(state => typeof state === 'string' && FAILURES.has(state))) return 'TOOL_ERROR'
  if (isTaskPlanControl(receipt.name) && !metadata?.notExecuted && !states.includes('cancelled') &&
      (receipt.success === false || metadata?.success === false)) return 'TOOL_ERROR'
  return undefined
}

/** Plans have their own state surface. Keep failures visible without marking
 * receipts hidden, which would also erase their audit/export evidence. Pending
 * and incomplete legacy controls are silent; they never prove plan completion. */
export function isSilentTaskPlanActivity(receipt: PlanReceipt): boolean {
  if (!isTaskPlanControl(receipt.name)) return false
  if (receiptFailure(receipt)) return false
  const states = [receipt.state, receipt.status, receipt.metadata?.status]
  if (receipt.metadata?.notExecuted === true) {
    return Boolean(pendingCode(receipt)) && states.every(state => state == null || state === 'cancelled') &&
      receipt.success !== true && receipt.metadata.success !== true
  }
  return !states.some(state => state === 'cancelled' || state === 'interrupted' || state === 'waiting') &&
    receipt.success !== false && receipt.metadata?.success !== false && !receipt.error && !receipt.metadata?.error
}

export function isVisibleToolActivity<T extends PlanReceipt & { hidden?: boolean }>(receipt: T): boolean {
  // Only stale plan visibility flags may be overridden. Interaction cards and
  // deleted subagent calls keep their own visibility boundaries.
  if (receipt.hidden) return !receipt.subagentDeletion && isTaskPlanControl(receipt.name) && Boolean(receiptFailure(receipt))
  return !isSilentTaskPlanActivity(receipt)
}

/** The archive remains intact in memory/storage. Its user-facing transcript
 * omits silent control calls/results while retaining their surrounding prose. */
export function taskPlanTranscriptRows(rows: readonly EngineHistoryRow[]): EngineHistoryRow[] {
  const calls = new Map<string, string>()
  const outcomes = new Map<string, EngineHistoryRow>()
  for (const row of rows) {
    if (row.toolCall?.id && row.toolCall.name) calls.set(row.toolCall.id, row.toolCall.name)
    if (row.role === 'tool' && typeof row.toolCallId === 'string') outcomes.set(row.toolCallId, row)
  }
  const displayed: EngineHistoryRow[] = []
  for (const row of rows) {
    const name = row.toolCall?.name ?? row.toolName ?? row.metadata?.toolName ?? (typeof row.toolCallId === 'string' ? calls.get(row.toolCallId) : undefined)
    const outcome = row.role === 'tool' ? row : row.toolCall?.id ? outcomes.get(row.toolCall.id) : undefined
    if (!isSilentTaskPlanActivity({ name, ...(outcome ?? row) })) { displayed.push(row); continue }
    if (row.role === 'tool') continue
    if (row.role === 'assistant' && row.toolCall) {
      if (row.content || row.reasoningContent || row.usage || row.metadata?.attachments?.length) displayed.push({ ...row, toolCall: undefined })
    } else displayed.push(row)
  }
  return displayed
}
