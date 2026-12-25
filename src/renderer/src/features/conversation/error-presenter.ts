import { sanitizeDiagnostic } from '../../core/errors/issue-diagnostics'
import { denialSummary } from '../../core/engine/tool-feedback'
import type { RootRun } from '@shared/root-run'

export type SessionErrorContext = Pick<RootRun, 'status' | 'runId' | 'error' | 'stopReason'>

export interface SessionErrorPresentation {
  title: string
  summary: string
  detail: string
  /** A terminal Work error can be safely offered as a user initiated retry. */
  retryable: boolean
  status?: string
  runId?: string
  code?: string
}

const MAX_DETAIL_LENGTH = 16_000
const STATUS_LABELS: Record<string, string> = {
  queued: '排队中', running: '运行中', cancelling: '取消中', succeeded: '已完成',
  failed: '失败', cancelled: '已取消', blocked: '受阻', interrupted: '已中断', waiting: '等待处理'
}

export function sessionErrorStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status
}

function parseState(raw: string): Record<string, unknown> | undefined {
  const match = raw.match(/\[子任务状态\]\s*(\{[^\n]*\})/)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function modelResponseIssue(raw: string, state: Record<string, unknown> | undefined): 'output-limit' | 'incomplete-response' | undefined {
  const status = textField(state?.status)
  if (status && status !== 'failed' && status !== 'interrupted') return undefined
  const code = textField(state?.errorCode)?.toUpperCase()
  const stopReason = textField(state?.stopReason)?.toLowerCase()
  if (code === 'OUTPUT_LIMIT' || stopReason === 'output_limit') return 'output-limit'
  if (code === 'INCOMPLETE_RESPONSE' || stopReason === 'incomplete_response') return 'incomplete-response'
  // Older providers used the same sentence for multiple causes. Without the
  // structured reason, report only incompleteness, never guess a length limit.
  if (!code && !stopReason && raw === 'Model response ended before completion') return 'incomplete-response'
  return undefined
}

function responsesGatewayReason(text: string): string | undefined {
  const match = /^Responses gateway failed(?:\s*\(([^)]+)\))?(?::\s*([\s\S]*)|\.?)?$/i.exec(text.trim())
  if (!match) return undefined
  const code = match[1]?.trim().toLowerCase() ?? ''
  const message = match[2]?.trim() ?? ''
  if (code === 'rate_limit_exceeded') return '模型服务达到用量或速率限制，请稍后重试。'
  if (code === 'gateway_timeout') return '模型网关请求超时，本次执行未完成。请稍后重试。'
  if (code === 'upstream_error' || code === 'upstream_stream_error' || code === 'bad_gateway'
    || /\b(?:upstream[_ ](?:stream[_ ])?error|upstream request failed)\b/i.test(message)) {
    return '模型服务上游请求失败，本次执行未完成。请稍后重试或切换其他模型。'
  }
  if (code === 'service_unavailable' || code === 'overloaded_error' || code === 'server_error' || code === 'internal_error') {
    return '模型服务暂时异常，本次执行未完成。请稍后重试或切换其他模型。'
  }
  return '模型网关返回错误，本次执行未完成。请查看诊断详情或稍后重试。'
}

function knownReason(raw: string, state: Record<string, unknown> | undefined, original?: string): string | undefined {
  // Structured terminal state is authoritative.  Do not let a successful
  // result that quotes an old error code become a new error card.
  const structured = `${textField(state?.errorCode) ?? ''} ${textField(state?.stopReason) ?? ''}`.trim()
  const haystack = (state ? structured : raw).toLowerCase()
  const status = textField(state?.status)
  if ((!state || status === 'failed' || status === 'interrupted') &&
    (textField(state?.errorCode)?.toUpperCase() === 'REPEATED_FAILURE'
      || textField(state?.stopReason)?.toLowerCase() === 'repeated_failure'
      || !state && raw === 'Tool failure or repetition limit exceeded')) {
    return '工具连续失败或重复调用，任务已停止。请补充新的处理方式后继续，避免重复执行。'
  }
  const isProviderFailure = !state || ((status === 'failed' || status === 'interrupted')
    && (!state.stopReason || state.stopReason === 'provider_error')
    && (!state.errorCode || state.errorCode === 'PROVIDER_ERROR'))
  if (isProviderFailure) {
    const gateway = responsesGatewayReason(original || raw)
    if (gateway) return gateway
  }
  if (haystack.includes('engine_restarted') || haystack.includes('engine restarted')) return '引擎已重启，这次任务未能继续。'
  if (haystack.includes('empty_output') || haystack.includes('no final answer')) return '模型没有返回最终回答。请重试；若持续发生，请检查模型服务配置。'
  if (haystack.includes('context_limit') || haystack.includes('context limit')) return '任务超过了模型上下文容量。请缩小范围或从当前结果继续。'
  if (haystack.includes('output_limit') || haystack.includes('output limit')) return '模型本轮输出达到上限，已保留现有内容。可调整思考或输出设置后重试。'
  if (haystack.includes('incomplete_response') || haystack.includes('incomplete response')) return '模型响应提前结束，未返回完整结果。'
  if (haystack.includes('timeout') || haystack.includes('timed out')) return '任务执行超时，已停止继续等待。请缩小范围或重新发起任务。'
  if (haystack.includes('step_limit') || haystack.includes('steps limit') || haystack.includes('max_steps') || haystack.includes('maximum iterations')) return '任务达到单轮最大执行步数，已停止继续运行。请基于当前进度继续或拆分任务。'
  if (haystack.includes('usage_limit') || haystack.includes('rate limit')) return '模型服务达到用量或速率限制，请稍后重试。'
  if (haystack.includes('authorization') || haystack.includes('needs approval')) return '任务正在等待授权，完成授权后可继续执行。'
  // Generic provider failures may carry the specific cause only in the original diagnostic.
  if (!state || status === 'failed' || status === 'interrupted') {
    if (state?.errorCode === 'CAPACITY_RETRIES_EXHAUSTED') {
      return '当前模型服务容量不足，已自动重试 3 次，请稍后重试或切换模型。'
    }
    const capacity = /\b(?:capacity_exceeded|model capacity is unavailable)\b/i
    if (capacity.test(haystack) || (state && (capacity.test(original ?? '') || capacity.test(raw)))) {
      return '当前模型服务容量不足，请稍后重试或切换其他模型。'
    }
  }
  if (isProviderFailure && /\bazureai_error_chunk\s+code\s*:\s*server_error\b/i.test(original || raw)) {
    return '模型服务暂时出错，本次执行未完成。请先核对已有结果，稍后继续。'
  }
  // HTTP/SSE envelopes are provider diagnostics, not a user-facing answer.
  // A successful or pending structured state must not be reclassified from a
  // quoted transport error in its text; known structured reasons take priority.
  if ((!state || status === 'failed' || status === 'interrupted') && /^5\d{2}\s+(?:event:\s*error\b|(?:data:\s*)?\{)/i.test(raw)) {
    return '模型服务暂时异常，本次执行未完成。请稍后重试。'
  }
  return undefined
}

function humanSummary(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const explicit = lines.find(line => /^子代理(?:未完成|已取消|需要授权)[：:]/.test(line))
  if (explicit) return explicit.replace(/^子代理(?:未完成|已取消|需要授权)[：:]/, '').trim()
  return lines.find(line => !line.startsWith('[子代理最终结果') && !line.startsWith('[子任务状态]') &&
    !line.startsWith('以上为当前调用的机器状态') && !line.startsWith('原始诊断') && !line.startsWith('{') &&
    !/^部分结果(?:（[^）]+）)?[：:]/.test(line))
}

function validationIssueSummary(raw: string): string | undefined {
  const text = raw.trim()
  if (text.length > MAX_DETAIL_LENGTH || !text.startsWith('[') || !text.endsWith(']')) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined
  const isIssue = (item: unknown): item is Record<string, unknown> => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const record = item as Record<string, unknown>
    return typeof record.code === 'string' && typeof record.message === 'string'
      && (record.path === undefined || Array.isArray(record.path))
  }
  if (!parsed.every(isIssue)) return undefined
  const tooBigArray = parsed.find(item => item.code === 'too_big' && item.type === 'array'
    && typeof item.maximum === 'number' && Number.isFinite(item.maximum))
  if (tooBigArray) {
    return `内部状态校验失败：单批数量超出上限（最多 ${tooBigArray.maximum} 项）。请缩小单批范围或更新引擎后重试。`
  }
  return '内部参数或状态校验失败，请查看诊断详情。'
}

// Stored runs predate the structured error code. Accept only the old SDK envelope,
// not a quoted code in a transcript or a different authoritative terminal reason.
function inspectionNotice(raw: string, code?: string): { summary: string; id?: string } | undefined {
  const bounded = raw.length <= 8192 ? raw.trim() : ''
  const safeId = (v: unknown): string | undefined => typeof v === 'string' &&
    (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || /^(?:req|request|msg|resp)_[A-Za-z0-9]{8,64}$/.test(v)) ? v : undefined
  let direction = '', id: string | undefined
  if (code === 'DATA_INSPECTION_FAILED') {
    direction = bounded.startsWith('模型服务报告本次请求的输入') ? '输入' : bounded.startsWith('模型服务报告本次模型输出') ? '输出' : ''
    id = safeId(/ 请求 ID：([^\s]+)$/.exec(bounded)?.[1])
  } else {
    const body = bounded.replace(/^\[Error: LLM call failed - ([\s\S]*)\]$/, '$1')
    const match = /^400[ \t]+(?:event:[ \t]*error[ \t]*\r?\ndata:[ \t]*)?(\{[\s\S]*\})$/.exec(body)
    if (!match || (code && code !== 'PROVIDER_ERROR')) return
    try {
      const envelope = JSON.parse(match[1]), detail = envelope?.error ?? envelope
      if (detail?.code !== 'DataInspectionFailed') return
      const message = typeof detail.message === 'string' ? detail.message : ''
      direction = /input or output/i.test(message) ? '' : /\binput data may contain inappropriate content/i.test(message) ? '输入'
        : /\boutput data may contain inappropriate content/i.test(message) ? '输出' : ''
      id = safeId(envelope.request_id) ?? safeId(detail.request_id)
    } catch { return }
  }
  return { summary: `模型服务报告本次${direction || '调用'}未通过内容审核，执行已停止。请先检查已有成果和任务内容。`, id }
}

/** Convert raw engine/subagent error text into a concise, truthful Work notice. */
export function presentSessionError(rawValue: string, context?: SessionErrorContext): SessionErrorPresentation {
  const raw = rawValue.trim()
  // The durable root run takes precedence over protocol-like text quoted in
  // a diagnostic. Its original message remains available in the details.
  const state = context ? {
    status: context.status,
    runId: context.runId,
    errorCode: typeof context.error === 'object' ? context.error?.code : undefined,
    stopReason: context.stopReason
  } : parseState(raw)
  const status = textField(state?.status)
  const runId = textField(state?.runId)
  const code = textField(state?.errorCode)
  const stopReason = textField(state?.stopReason)
  const issue = modelResponseIssue(raw, state)
  const original = typeof context?.error === 'string' ? context.error : context?.error?.message
  const denied = (!state || status === 'blocked' || status === 'failed') && (!stopReason || stopReason === 'permission')
    ? denialSummary(code, original ?? (state ? humanSummary(raw) ?? '' : raw)) : undefined
  const refusal = (!state || status === 'failed') && (!stopReason || stopReason === 'provider_error')
    ? inspectionNotice(original ?? raw, code) ?? inspectionNotice(raw, code) : undefined
  const validation = (!state || status === 'failed' || status === 'interrupted') && (!stopReason || stopReason === 'runtime_error')
    ? validationIssueSummary(original ?? raw) ?? validationIssueSummary(raw) : undefined
  const reason = denied ?? refusal?.summary ?? (issue === 'output-limit' ? '模型本轮输出达到上限，已保留现有内容。可调整思考或输出设置后重试。'
    : issue === 'incomplete-response' ? '模型响应提前结束，未返回完整结果。'
      : knownReason(raw, state, original) ?? validation)
  // Allow technical identifiers in Chinese explanations, not raw provider envelopes or paths.
  const candidate = sanitizeDiagnostic(humanSummary(raw) ?? '')
  const explicit = /\p{Script=Han}/u.test(candidate) && /^[\p{Script=Han}\w .,:;!?()`，。、；：！？（）「」“”\-]+$/u.test(candidate)
    ? (candidate.length > 160 ? `${candidate.slice(0, 159)}…` : candidate) : undefined
  const title = denied ? '工具调用被拒绝' : status === 'cancelled' ? '任务已取消' : status === 'blocked' || status === 'waiting' ? '任务需要处理'
    : issue === 'output-limit' ? '模型输出达到上限' : issue === 'incomplete-response' ? '模型响应未完成'
      : status === 'interrupted' ? '任务已中断' : status === 'failed' ? '任务执行失败'
        : raw.includes('连接已结束') ? '任务连接已结束' : '任务执行出现问题'
  const summary = reason ?? explicit ?? (status === 'interrupted'
    ? '任务在执行过程中被中断。请查看诊断详情并重新发起任务。'
    : status === 'cancelled'
      ? '任务已停止，未继续执行。'
      : status === 'failed' && (code === 'PROVIDER_ERROR' || stopReason === 'provider_error')
        ? '模型服务请求失败，本次执行未完成。请查看诊断详情或稍后重试。'
        : '暂时无法提取错误原因，请查看诊断详情。')
  const diagnostic = refusal ? ['DataInspectionFailed', refusal.id ? `请求 ID：${refusal.id}` : ''].filter(Boolean).join('\n') : original && original.trim() !== raw ? `${raw}\n\n运行原始错误：\n${original}` : raw
  const capped = diagnostic.length > MAX_DETAIL_LENGTH
    ? `${diagnostic.slice(0, MAX_DETAIL_LENGTH)}\n\n…诊断信息过长，已折叠其余 ${diagnostic.length - MAX_DETAIL_LENGTH} 个字符。` : diagnostic
  const detail = [status ? `状态：${sessionErrorStatusLabel(status)}` : '', runId ? `运行 ID：${runId}` : '',
    code ? `错误码：${code}` : '', stopReason ? `停止原因：${stopReason}` : '', `原始诊断：\n${capped}`].filter(Boolean).join('\n')
  // Waiting/blocked states still have an outstanding interaction or require a
  // user decision. Replaying the original request from an error card would
  // create a second run and can duplicate side effects, so those surfaces only
  // expose diagnostics (the pending card owns its real response action).
  const retryable = !denied && !refusal && status !== 'waiting' && status !== 'blocked'
  return { title, summary, detail: sanitizeDiagnostic(detail), retryable, status, runId, code }
}
