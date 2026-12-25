import type { AutomationReceipt, CronCapabilities, CronConfigurationV2, CronMissedRunPolicy, CronNotificationPolicy, CronRunStatus, CronSchedule, CronThinkingMode, CronWorkspaceIsolation } from '@shared/automation'
import { isValidReasoningEffort } from '@shared/reasoning-effort'
import type { AutomationJob } from './automation-client'

export interface AutomationDraft {
  name: string
  message: string
  description: string
  repeat: 'once' | 'interval' | 'daily' | 'weekdays' | 'weekly' | 'legacy'
  runAt: number
  everyMinutes: string
  anchorAt: number
  localTime: string
  daysOfWeek: number[]
  timeZone: string
  expression: string
  target: CronConfigurationV2['target']['kind']
  sessionId: string
  workspaceMode: 'path' | 'session'
  workspacePath: string
  sourceSessionId: string
  workspaceIsolation: CronWorkspaceIsolation
  workspaceBaseRef: string
  agentId: string
  thinking: 'auto' | 'off' | 'on' | (string & {})
  timeoutPreset: string
  customTimeout: string
  timeoutChanged: boolean
  notificationPolicy: CronNotificationPolicy
  missedRunPolicy: CronMissedRunPolicy
  autoArchive: boolean
  confirmToolMigration: boolean
  enabled: boolean
}
export const AUTOMATION_TIMEOUT_OPTIONS = [
  { value: 'unlimited', label: '不限' }, { value: '120', label: '2 分钟' },
  { value: '600', label: '10 分钟' }, { value: '1800', label: '30 分钟' },
  { value: '3600', label: '60 分钟' }, { value: '10800', label: '3 小时' },
  { value: '21600', label: '6 小时' }, { value: '86400', label: '24 小时' },
  { value: 'custom', label: '自定义时长' }
]
export const RUN_LABELS: Record<CronRunStatus, string> = {
  claimed: '准备中', running: '运行中', waiting: '等待你回复', succeeded: '已完成',
  failed: '执行失败', cancelled: '已停止', interrupted: '已中断', skipped: '已跳过'
}
export function localTimeZone(): string { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }
interface ZoneParts { year: number; month: number; day: number; hour: number; minute: number }
function zoneParts(at: number, timeZone: string): ZoneParts | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    })
    const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]))
    return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute) }
  } catch { return null }
}
/** Format an epoch timestamp as a datetime-local string in the specified IANA time zone. */
export function formatDateTimeInputInZone(epochMs: number, timeZone: string): string {
  const parts = zoneParts(epochMs, timeZone)
  if (!parts) {
    const date = new Date(epochMs)
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(parts.year).padStart(4, '0')}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`
}
/** Parse a datetime-local string in the given IANA time zone, keeping the earliest instant on DST fall-back. */
export function parseDateTimeInputInZone(value: string, timeZone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const local: ZoneParts = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4]), minute: Number(match[5]) }
  const nominal = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)
  const offsets = new Set<number>()
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = nominal + hours * 3_600_000
    const actual = zoneParts(probe, timeZone)
    if (!actual) return null
    const actualNominal = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute)
    offsets.add(actualNominal - Math.floor(probe / 60_000) * 60_000)
  }
  const candidates = [...offsets]
    .map(offset => nominal - offset)
    .filter(at => {
      const actual = zoneParts(at, timeZone)
      return Boolean(actual && actual.year === local.year && actual.month === local.month && actual.day === local.day && actual.hour === local.hour && actual.minute === local.minute)
    })
    .sort((a, b) => a - b)
  return candidates[0] ?? null
}
export function automationTimeoutLabel(seconds?: number | null): string {
  if (seconds == null || seconds <= 0) return '不限'
  const preset = AUTOMATION_TIMEOUT_OPTIONS.find(option => option.value === String(seconds))
  if (preset) return preset.label
  const minutes = Math.floor(seconds / 60), remainder = seconds % 60
  return minutes ? `${minutes} 分钟${remainder ? ` ${remainder} 秒` : ''}` : `${remainder} 秒`
}
export function createAutomationDraft(options: { job?: AutomationJob; sessionId?: string; workspacePath?: string | null; agentId?: string; thinkingMode?: CronThinkingMode; capabilities: CronCapabilities | null; now?: number }): AutomationDraft {
  const { job, capabilities } = options
  const schedule = job?.configuration?.schedule
  const timeout = String(job?.timeoutSeconds ?? 0)
  const thinking = job ? job.thinkingMode : options.thinkingMode
  const target = job?.configuration?.target
  const supportsPathTarget = capabilities?.workspacePathTarget === true
  const workspaceMode: 'path' | 'session' = target?.kind === 'workspace'
    ? ('workspacePath' in target ? 'path' : 'session')
    : supportsPathTarget ? 'path' : 'session'
  return {
    name: job?.name ?? '', message: job?.message ?? '', description: job?.description ?? '',
    repeat: schedule?.kind === 'once' ? 'once' : schedule?.kind === 'interval' ? 'interval' : schedule?.kind === 'calendar'
      ? !schedule.daysOfWeek?.length || schedule.daysOfWeek.length === 7 ? 'daily'
        : schedule.daysOfWeek.length === 5 && [1, 2, 3, 4, 5].every(day => schedule.daysOfWeek!.includes(day)) ? 'weekdays' : 'weekly'
      : job || !capabilities ? 'legacy' : 'daily',
    runAt: schedule?.kind === 'once' ? schedule.runAt : Math.floor(((options.now ?? Date.now()) + 10 * 60000) / 60000) * 60000,
    everyMinutes: String(schedule?.kind === 'interval' ? schedule.everyMinutes : 60),
    anchorAt: schedule?.kind === 'interval' ? schedule.anchorAt : Math.floor((options.now ?? Date.now()) / 60000) * 60000,
    localTime: schedule?.kind === 'calendar' ? schedule.localTime : '09:00',
    daysOfWeek: schedule?.kind === 'calendar' ? schedule.daysOfWeek ?? [] : [1],
    timeZone: schedule && schedule.kind !== 'interval' ? schedule.timeZone : localTimeZone(),
    expression: schedule?.kind === 'legacy' ? schedule.expression : job?.cronExpr ?? '0 9 * * 1-5',
    target: target?.kind ?? (job?.sessionId ? 'session' : capabilities?.targets.includes('standalone') ? 'standalone' : 'session'),
    sessionId: target?.kind === 'session' ? target.sessionId : job?.sessionId ?? options.sessionId ?? '',
    workspaceMode,
    workspacePath: target?.kind === 'workspace' && 'workspacePath' in target ? target.workspacePath : options.workspacePath?.trim() ?? '',
    sourceSessionId: target?.kind === 'workspace' && 'sourceSessionId' in target ? target.sourceSessionId : options.sessionId ?? '',
    workspaceIsolation: target?.kind === 'workspace' && target.isolation === 'worktree' ? 'worktree' : 'direct',
    workspaceBaseRef: target?.kind === 'workspace' && target.baseRef ? target.baseRef : '',
    agentId: job ? job.agentId ?? '' : options.agentId ?? '',
    thinking: thinking === false ? 'off' : thinking === true ? 'on' : thinking ?? 'auto',
    timeoutPreset: Number(timeout) <= 0 ? 'unlimited' : AUTOMATION_TIMEOUT_OPTIONS.some(option => option.value === timeout) ? timeout : 'custom',
    customTimeout: timeout, timeoutChanged: false,
    notificationPolicy: job?.configuration?.notificationPolicy ?? 'all_runs',
    missedRunPolicy: job?.configuration?.missedRunPolicy ?? 'skip',
    autoArchive: Boolean(job?.configuration?.autoArchive),
    confirmToolMigration: false,
    enabled: job?.configuration?.toolProfile === 'code' ? false : job?.enabled ?? (capabilities ? capabilities.executionSupported : true)
  }
}
export function scheduleFromDraft(draft: AutomationDraft): CronSchedule {
  if (draft.repeat === 'interval') {
    const minutes = Number(draft.everyMinutes)
    if (!/^\d+$/.test(draft.everyMinutes.trim()) || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > Math.floor(Number.MAX_SAFE_INTEGER / 60000)) throw new Error('请输入有效的大于 0 的整数分钟数。')
    if (!Number.isSafeInteger(draft.anchorAt) || draft.anchorAt < 0 || draft.anchorAt > 8640000000000000 || draft.anchorAt % 60000 !== 0) throw new Error('起始时间必须有效并精确到分钟。')
    return { kind: 'interval', everyMinutes: minutes, anchorAt: draft.anchorAt }
  }
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: draft.timeZone }).format(0) } catch { throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai。') }
  if (draft.repeat === 'once') {
    if (!Number.isSafeInteger(draft.runAt) || draft.runAt < 0 || draft.runAt > 8640000000000000 || draft.runAt % 60000 !== 0) throw new Error('请选择有效的执行日期与时间（精确到分钟）。')
    return { kind: 'once', runAt: draft.runAt, timeZone: draft.timeZone }
  }
  if (draft.repeat === 'legacy') {
    if (!draft.expression.trim()) throw new Error('请输入时间表达式。')
    return { kind: 'legacy', expression: draft.expression.trim(), timeZone: draft.timeZone }
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.localTime)) throw new Error('请选择有效的执行时间。')
  const days = draft.repeat === 'weekdays' ? [1, 2, 3, 4, 5] : draft.repeat === 'weekly' ? draft.daysOfWeek : []
  if (draft.repeat === 'weekly' && (!days.length || days.some(day => !Number.isInteger(day) || day < 0 || day > 6))) throw new Error('至少选择一个星期。')
  return { kind: 'calendar', localTime: draft.localTime, timeZone: draft.timeZone, ...(days.length ? { daysOfWeek: [...new Set(days)].sort() } : {}) }
}
export function draftErrors(draft: AutomationDraft, capabilities: CronCapabilities | null): Partial<Record<'name' | 'message' | 'schedule' | 'target' | 'thinking' | 'timeout' | 'capabilities', string>> {
  const errors: ReturnType<typeof draftErrors> = {}
  if (!draft.name.trim()) errors.name = '请输入自动化名称。'
  if (!draft.message.trim()) errors.message = '请说明每次运行需要完成什么。'
  try {
    const schedule = scheduleFromDraft(draft)
    if (capabilities && !capabilities.schedules.includes(schedule.kind)) errors.schedule = '当前引擎不支持这种执行规则。'
  } catch (error) { errors.schedule = error instanceof Error ? error.message : '执行规则无效。' }
  if (draft.target === 'session' && !draft.sessionId) errors.target = '请选择要在其中运行的已有会话。'
  if (draft.target === 'workspace') {
    if (draft.workspaceMode === 'path' && !draft.workspacePath.trim()) errors.target = '请选择或填写项目工作目录路径。'
    if (draft.workspaceMode === 'session' && !draft.sourceSessionId) errors.target = '请选择一个已绑定项目的会话。'
  }
  if (capabilities && !capabilities.targets.includes(draft.target)) errors.target = '当前引擎不支持这个运行目标。'
  if (draft.thinking !== 'auto' && draft.thinking !== 'off' && draft.thinking !== 'on' && !isValidReasoningEffort(draft.thinking)) {
    errors.thinking = '思考档位须为 1–64 位字母、数字或 . _ : - 组成的标识。'
  }
  const seconds = draft.timeoutPreset === 'unlimited' ? '0' : draft.timeoutPreset === 'custom' ? draft.customTimeout : draft.timeoutPreset
  if (!/^\d+$/.test(seconds.trim()) || !Number.isSafeInteger(Number(seconds))) errors.timeout = '请输入非负整数秒数，0 表示不限。'
  if (capabilities && !capabilities.executionSupported && draft.enabled) errors.capabilities = '当前引擎无法执行自动化，请先保存为已暂停。'
  if (capabilities && !capabilities.notificationPolicies.includes(draft.notificationPolicy)) errors.capabilities = '当前引擎不支持这个通知策略。'
  return errors
}
/** Names/metadata can be edited without replacing the legacy null/0 timeout. */
export function automationWriteBody(draft: AutomationDraft, capabilities: CronCapabilities | null, job?: AutomationJob): object {
  const migrating = job?.configuration?.toolProfile === 'code'
  if (migrating && (!draft.confirmToolMigration || job.revision === undefined)) {
    throw new Error('请先确认旧版工具范围变更，保存后计划将保持暂停。')
  }
  const errors = draftErrors(draft, capabilities)
  if (Object.keys(errors).length) throw new Error(Object.values(errors)[0])
  const seconds = Number(draft.timeoutPreset === 'unlimited' ? 0 : draft.timeoutPreset === 'custom' ? draft.customTimeout : draft.timeoutPreset)
  const thinkingMode = draft.thinking === 'off' ? false : draft.thinking === 'on' ? true : draft.thinking === 'auto' ? null : draft.thinking.trim()
  const common = { name: draft.name.trim(), message: draft.message.trim(), description: draft.description.trim(), thinkingMode,
    ...(!job || draft.timeoutChanged ? { timeoutSeconds: seconds > 0 ? seconds : null } : {}),
    ...(migrating ? { confirmToolMigration: true, enabled: false } : !job || draft.enabled !== job.enabled ? { enabled: draft.enabled } : {}) }
  if (!capabilities) {
    if (job?.configuration) throw new Error('当前引擎无法安全编辑新版自动化，请重新连接支持 v2 的引擎。')
    return { ...common, cronExpr: draft.expression.trim(), sessionId: job?.sessionId || draft.sessionId }
  }
  const supportsWorktree = capabilities.worktreeIsolation === true
  const worktreeExtra = draft.target === 'workspace' && supportsWorktree && draft.workspaceIsolation === 'worktree'
    ? { isolation: 'worktree' as const, ...(draft.workspaceBaseRef.trim() ? { baseRef: draft.workspaceBaseRef.trim() } : {}) }
    : {}
  const target: CronConfigurationV2['target'] = draft.target === 'session'
    ? { kind: 'session', sessionId: draft.sessionId }
    : draft.target === 'workspace'
      ? draft.workspaceMode === 'path'
        ? { kind: 'workspace', workspacePath: draft.workspacePath.trim(), ...worktreeExtra }
        : { kind: 'workspace', sourceSessionId: draft.sourceSessionId, ...worktreeExtra }
      : { kind: 'standalone' }
  const supportsCoalesce = capabilities.missedRunPolicies?.includes('coalesce') === true
  const supportsAutoArchive = capabilities.autoArchive === true
  return { ...common, ...(draft.target === 'session' ? {} : draft.agentId ? { agentId: draft.agentId } : job?.agentId ? { agentId: null } : {}), configuration: {
    version: 2, schedule: scheduleFromDraft(draft), target, notificationPolicy: draft.notificationPolicy,
    ...(supportsCoalesce && draft.missedRunPolicy === 'coalesce' ? { missedRunPolicy: 'coalesce' as const } : {}),
    ...(supportsAutoArchive && draft.target !== 'session' && draft.autoArchive ? { autoArchive: true } : {}),
    toolProfile: 'general'
  }, ...(job?.revision !== undefined ? { expectedRevision: job.revision } : {}) }
}
export function scheduleLabel(job: Pick<AutomationJob, 'configuration' | 'cronExpr'>): string {
  const schedule = job.configuration?.schedule
  if (!schedule) return job.cronExpr || '规则不可用'
  if (schedule.kind === 'once') return `运行一次 · ${new Date(schedule.runAt).toLocaleString('zh-CN', { timeZone: schedule.timeZone, hour12: false })} · ${schedule.timeZone}`
  if (schedule.kind === 'interval') return `每 ${schedule.everyMinutes} 分钟`
  if (schedule.kind === 'legacy') return `${schedule.expression} · ${schedule.timeZone}`
  const days = schedule.daysOfWeek
  const label = !days?.length || days.length === 7 ? '每天' : days.length === 5 && [1, 2, 3, 4, 5].every(day => days.includes(day)) ? '工作日'
    : days.map(day => ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day]).join('、')
  return `${label} ${schedule.localTime} · ${schedule.timeZone}`
}
export function parseAutomationReceipt(value: unknown): AutomationReceipt | null {
  let parsed: unknown = value
  if (typeof value === 'string') { try { parsed = JSON.parse(value) } catch { return null } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const candidate = record.automationReceipt ?? parsed
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
  const receipt = candidate as Record<string, unknown>
  if (receipt.kind !== 'automation' || receipt.schemaVersion !== 2 || typeof receipt.jobId !== 'string' || !receipt.jobId.trim()
    || !['created', 'updated', 'enabled', 'disabled'].includes(String(receipt.operation))) return null
  return { kind: 'automation', schemaVersion: 2, jobId: receipt.jobId, operation: receipt.operation as AutomationReceipt['operation'] }
}
