import { issueDiagnostic } from './issue-diagnostics'

const messages = {
  'subagent-sync': ['暂时无法获取代理状态', '状态同步延迟'],
  'subagent-transcript': ['暂时无法读取对话', '对话更新延迟'],
  'subagent-history': ['暂时无法读取执行记录', '记录更新延迟'],
  'subagent-result': ['暂时无法读取结果', '完整结果暂时无法读取'],
  'subagent-followup': ['补充要求未能处理', '发送结果暂未确认，请先核对原请求'],
  'subagent-stop': ['未能停止任务', '停止结果暂未确认'],
  'session-history': ['暂时无法加载历史记录', '历史记录更新延迟'],
  'session-queue': ['暂时无法读取队列', '队列状态更新延迟'],
  'session-run': ['任务执行出现问题', '操作结果暂未确认'],
  'command-output': ['暂时无法读取输出', '输出更新延迟'],
  'command-receipt': ['暂时无法读取命令结果', '暂时无法读取更多输出'],
  'command-stop': ['未能停止命令', '停止结果暂未确认'],
  'command-run': ['命令执行失败', '命令执行结果暂未确认']
} as const
export type IssueOperation = keyof typeof messages
export type IssueLevel = 'silent' | 'recovering' | 'notice' | 'action' | 'critical'
export type IssueKind = 'superseded' | 'transient' | 'timeout' | 'unavailable' | 'conflict' | 'not-found' | 'permission' | 'invalid-input' | 'unconfirmed' | 'execution-failed' | 'unknown'
export interface IssueContext {
  operation: IssueOperation
  intent: 'background-read' | 'user-read' | 'mutation' | 'execution'
  hasContent: boolean
  consecutiveFailures?: number
  superseded?: boolean
  code?: string | number
}
export interface ClientIssue {
  kind: IssueKind
  level: IssueLevel
  message: string
  diagnostic?: string
  recovery: 'none' | 'read' | 'reconcile' | 'manual'
}

function classify(code: string, cause: unknown): IssueKind {
  const text = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  if (/^(?:40[13](?:00)?|EACCES|EPERM|FORBIDDEN|PERMISSION_DENIED)$/i.test(code) || /权限不足|无权访问|没有权限|\b(?:EACCES|EPERM)\b/.test(text)) return 'permission'
  if (/^(404(00)?|ENOENT|NOT_FOUND)$/i.test(code)) return 'not-found'
  if (/^(400(00)?|422(00)?|INVALID_ARGUMENT)$/i.test(code)) return 'invalid-input'
  if (/^409(00)?$/.test(code) || /identity-or-version-conflict/.test(code || text)) return 'conflict'
  if (/^(408|504|ETIMEDOUT)$/.test(code) || /timeout|timed out|超时/i.test(text)) return 'timeout'
  if (/^(429|5\d\d)(00)?$/.test(code)) return 'unavailable'
  if (/ECONNRESET|Failed to fetch|网络中断/i.test(text)) return 'transient'
  return 'unknown'
}

export function presentClientIssue(cause: unknown, context: IssueContext): ClientIssue {
  if (context.superseded) return { kind: 'superseded', level: 'silent', recovery: 'none', message: '' }
  const rawCode = context.code ?? (cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined)
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? rawCode : undefined
  const kind = classify(String(code ?? ''), cause)
  const diagnostic = issueDiagnostic(cause, code)
  const [initial, delayed] = messages[context.operation]
  if (context.intent === 'execution') return { kind: 'execution-failed', level: 'critical', message: initial, diagnostic, recovery: 'none' }
  if (kind === 'permission' || kind === 'invalid-input' || kind === 'not-found') {
    const message = kind === 'permission' ? '权限不足，无法完成此操作' : kind === 'not-found' ? '找不到对应记录' : '请求无效，请检查输入或刷新后再试'
    return { kind, level: 'action', message, diagnostic, recovery: 'none' }
  }
  // No transport failure proves whether a write was accepted. Never suggest replay.
  if (context.intent === 'mutation') return { kind: 'unconfirmed', level: 'action', diagnostic, recovery: 'reconcile',
    message: context.operation === 'session-queue' ? '队列操作结果暂未确认，请先核对' : delayed }
  const background = context.intent === 'background-read'
  const quiet = background && context.hasContent && (context.consecutiveFailures ?? 1) < 2
  return { kind, level: quiet ? 'recovering' : background && context.hasContent ? 'notice' : 'action',
    message: context.hasContent ? delayed : initial, diagnostic, recovery: 'read' }
}
