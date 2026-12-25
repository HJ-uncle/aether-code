/**
 * 交互帧归一化（纯函数，无副作用，可直接单测）
 *
 * 引擎在流里会发出两类需要用户应答的帧，且**形状不统一** —— 这是历史包袱：
 *
 *   1. ask_user 工具：`{ question, options: [{label, description}], multiSelect, toolCallId }`
 *   2. 安全策略拦截：先发一个 ask_user 别名帧（options 是**字符串数组** ['approved','rejected']），
 *      再发 `{ requestId, toolName, args, description }`
 *
 * 应答方式只有一条路：再发一次 /chat 带 toolResponse，没有专用端点。
 *    - 提问：name = 'ask_user'，output = 所选 label
 *    - 授权：name = **被拦截的真实工具名**，普通应答为 'approved' / 'rejected'，额外选择须由引擎提供
 *      （引擎侧是严格 === 匹配，写成别的值会被当成拒绝）
 *
 * 因此这里统一成同一形状，并把「回传时要用的工具名」一并算好，
 * UI 层不需要知道这些差异。
 */
import type { ChatSsePayload } from '@shared/ipc'
import type { RootPending } from '@shared/root-run'
import { normalizeGuardianDecisionMeta, type GuardianDecisionMeta } from './security'
import { toolDisplayName } from './tool-labels'

export interface PendingOption {
  /** 选项标题（选项卡第一行） */
  label: string
  /** 回传给引擎的选项值 */
  value: string
  description?: string
}

/** Choices emitted by the engine when a source version changed during a
 * build/write. They are protocol values, never free-form model text. */
export const SOURCE_CHANGE_CHOICES = ['pause', 'recheck', 'rebuild', 'skip'] as const
export type SourceChangeChoice = typeof SOURCE_CHANGE_CHOICES[number]
const sourceChangeLabels: Record<SourceChangeChoice, { label: string; description: string }> = {
  pause: { label: '暂停', description: '保留当前状态，等待你确认后再继续。' },
  recheck: { label: '重新检查', description: '写入时中止本次写入并促使重新读取最新版本；构建时以最新源码重新执行命令。' },
  rebuild: { label: '重新构建', description: '以当前源码版本重新生成候选结果或重新执行构建。' },
  skip: { label: '跳过', description: '更新快照基线并继续本次写入或构建（写入落盘前仍会做终态校验）。' }
}

/** Public, bounded status for a source guard that is waiting for another
 * execution owner to finish. It intentionally contains identifiers and paths
 * only; command text and output stay in the durable run. */
export interface SourceChangeWaitBlocker {
  kind?: 'command' | 'run'
  id?: string
  sessionId?: string
  ownerSessionId?: string
  runId?: string
  ownerRunId?: string
  jobId?: string
  cwd?: string
  status: 'running' | 'cancelling'
}

export interface SourceChangeWait {
  mode: 'external-writer'
  startedAt: number
  pollMs: number
  stableWindowMs: number
  blockers: SourceChangeWaitBlocker[]
}

export interface SourceChangeWaitStatus {
  ready: boolean
  reason: 'external-writer' | 'source-changing' | 'stable-window' | 'ready'
  observedAt: number
  stableSince?: number
  stableWindowMs: number
  blockers: SourceChangeWaitBlocker[]
}

/**
 * 提问卡片里的一个「问题分组」（对齐 wuzu AskUserQuestion 的 tab + question 结构）。
 *
 * 引擎 ask_user 工具的完整形态是 questions 数组（一次可问多个问题，各有自己的
 * tab 标签与选项）；老形态只有一个 question + options，归一化成单元素数组。
 */
export interface PendingQuestionGroup {
  /** 问题前的胶囊标签（如「去掉哪里」「图标来源」），无则空串 */
  tab: string
  question: string
  options: PendingOption[]
  /** 该组是否允许多选 */
  multiSelect: boolean
  /** 该组是否允许自由输入（对应 wuzu 的「或直接输入回复…」框） */
  allowInput: boolean
}

export interface PendingInteraction {
  requestId?: string
  runId?: string
  status?: 'pending' | 'answered'
  output?: string
  kind: 'ask' | 'permission'
  /** 兼容字段：第一组的问题文本（授权场景与旧形态只有一组） */
  question: string
  options: PendingOption[]
  /** 回传用的 toolCallId；授权场景即 permissionRequest.requestId */
  toolCallId: string
  /** 回传时 toolResponse.name 该填什么 */
  toolName: string
  /** 原始工具参数仅用于审批展示，不授予额外权限。 */
  args?: Record<string, unknown>
  npmBuildApproval?: boolean
  multiSelect: boolean
  /** 问题分组（提问场景可能多组；授权场景恒为一组） */
  groups: PendingQuestionGroup[]
  /** Present only when the engine explicitly parked a source-change choice. */
  sourceChange?: { choices: SourceChangeChoice[]; wait?: SourceChangeWait }
  /** Guardian 自动审批审查结果（升级人工确认或回退时随 pendingAction 下发）。 */
  guardianReview?: GuardianDecisionMeta
}

export const APPROVE_NPM_BUILD = 'approved_npm_build'

/** 授权场景的固定选项：值必须与引擎严格匹配 */
export const PERMISSION_OPTIONS: PendingOption[] = [
  { label: '允许执行', value: 'approved' },
  { label: '拒绝', value: 'rejected' }
]

/** 分段切换胶囊上的类型标签。
 *  授权与源码冲突按请求性质区分；提问按是否允许多选区分，否则同一批里的多项提问
 *  在胶囊上看起来完全一样，切换前无法分辨。混合分组只要有一组可多选就标「多选」。 */
export function pendingKindLabel(pending: PendingInteraction): string {
  if (pending.kind === 'ask') return pending.groups.some(group => group.multiSelect) ? '多选' : '单选'
  return pending.sourceChange ? '源码' : '授权'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function readString(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value) return value
  }
  return ''
}

/**
 * 把 asks 的 options 统一成对象数组。
 * 引擎两种形状都出现过：字符串数组 与 {label, description} 对象数组。
 */
function normalizeOptions(raw: unknown): PendingOption[] {
  if (!Array.isArray(raw)) return []

  const options: PendingOption[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      options.push({ label: item, value: item })
      continue
    }
    const record = asRecord(item)
    if (!record) continue

    const label = readString(record, 'label', 'title', 'text', 'value')
    if (!label) continue
    const description = readString(record, 'description', 'detail')
    options.push({ label, value: label, ...(description ? { description } : {}) })
  }
  return options
}

function sourceChangeOptions(raw: unknown): PendingOption[] | null {
  const options = normalizeOptions(raw)
  if (!options.length) return null
  const values = options.map(option => option.value)
  if (new Set(values).size !== values.length || !values.every((value): value is SourceChangeChoice =>
    (SOURCE_CHANGE_CHOICES as readonly string[]).includes(value))) return null
  return values.map(value => ({ value, ...sourceChangeLabels[value] }))
}

function sourceChangeWait(raw: unknown): SourceChangeWait | undefined {
  const value = asRecord(raw)
  if (!value || value.mode !== 'external-writer' || typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt) ||
    typeof value.pollMs !== 'number' || !Number.isFinite(value.pollMs) || value.pollMs <= 0 || typeof value.stableWindowMs !== 'number' || !Number.isFinite(value.stableWindowMs) ||
    value.stableWindowMs < 0 || !Array.isArray(value.blockers) || value.blockers.length > 16) return undefined
  const blockers: SourceChangeWaitBlocker[] = []
  for (const item of value.blockers) {
    const blocker = asRecord(item)
    if (!blocker || (blocker.kind !== undefined && blocker.kind !== 'command' && blocker.kind !== 'run')) return undefined
    // Durable root-run blockers do not have a command-job status. They are
    // active by definition; normalize them to running for the compact UI.
    const status = blocker.status === undefined && blocker.kind === 'run' ? 'running' : blocker.status
    if (status !== 'running' && status !== 'cancelling') return undefined
    const result: SourceChangeWaitBlocker = { status, ...(blocker.kind ? { kind: blocker.kind } : {}) }
    for (const key of ['id', 'sessionId', 'ownerSessionId', 'runId', 'ownerRunId', 'jobId', 'cwd'] as const) {
      const entry = blocker[key]
      if (typeof entry === 'string' && entry.length <= 512) result[key] = entry
    }
    blockers.push(result)
  }
  return { mode: 'external-writer', startedAt: value.startedAt, pollMs: value.pollMs,
    stableWindowMs: value.stableWindowMs, blockers }
}

export function normalizeSourceChangeWaitStatus(raw: unknown): SourceChangeWaitStatus | null {
  const value = asRecord(raw)
  if (!value || typeof value.ready !== 'boolean' ||
    !['external-writer', 'source-changing', 'stable-window', 'ready'].includes(String(value.reason)) ||
    typeof value.observedAt !== 'number' || !Number.isFinite(value.observedAt) ||
    (value.stableSince !== undefined && (typeof value.stableSince !== 'number' || !Number.isFinite(value.stableSince))) ||
    typeof value.stableWindowMs !== 'number' || !Number.isFinite(value.stableWindowMs) || value.stableWindowMs < 0 ||
    !Array.isArray(value.blockers) || value.blockers.length > 16) return null
  const blockers: SourceChangeWaitBlocker[] = []
  for (const item of value.blockers) {
    const blocker = asRecord(item)
    if (!blocker || (blocker.status !== undefined && blocker.status !== 'running' && blocker.status !== 'cancelling')) return null
    blockers.push({
      ...(typeof blocker.sessionId === 'string' ? { sessionId: blocker.sessionId } : {}),
      ...(typeof blocker.runId === 'string' ? { runId: blocker.runId } : {}),
      ...(typeof blocker.jobId === 'string' ? { jobId: blocker.jobId } : {}),
      ...(blocker.status ? { status: blocker.status } : { status: 'running' })
    })
  }
  return { ready: value.ready, reason: value.reason as SourceChangeWaitStatus['reason'], observedAt: value.observedAt,
    ...(value.stableSince !== undefined ? { stableSince: value.stableSince } : {}), stableWindowMs: value.stableWindowMs, blockers }
}

function sourceChangeWaitFrom(source: Record<string, unknown>): SourceChangeWait | undefined {
  const nested = asRecord(source.sourceChange)
  return sourceChangeWait(source.wait) ?? sourceChangeWait(source.sourceChangeWait) ??
    sourceChangeWait(nested?.wait) ?? sourceChangeWait(asRecord(source.pendingAction)?.wait)
}

/**
 * 归一化一个 SSE 帧。
 *
 * 同时返回 permission 与 ask 两种可能的解析结果由调用方按 toolCallId 去重
 * （引擎对授权场景会连发两帧），见 mergePending。
 */
export function normalizePendingPermission(raw: unknown): PendingInteraction | null {
  const permission = asRecord(raw)
  if (!permission) return null
  const toolName = readString(permission, 'toolName', 'name') || 'unknown'
  const toolCallId = readString(permission, 'requestId', 'toolCallId', 'id')
  if (!toolCallId) return null

  // ask_user 的别名 permission 帧（引擎对真正的提问也会补发这一帧）不是安全拦截：
  // 真实的问题与选项都在 args 里，归一化成 ask，避免被套上「安全策略」的壳
  if (toolName === 'ask_user') {
    const args = asRecord(permission.args)
    if (args && (args.question || args.options || Array.isArray(args.questions))) return askInteraction(toolCallId, args)
  }

  const description = readString(permission, 'description', 'question', 'message')
  const question = description || `安全策略拦截了 ${toolDisplayName(toolName)}，是否允许执行？`
  const args = Array.isArray(permission.args) ? null : asRecord(permission.args)
  const sourceOptions = sourceChangeOptions(permission.options)
  const wait = sourceOptions ? sourceChangeWaitFrom(permission) : undefined
  const options = sourceOptions ?? PERMISSION_OPTIONS
  const npmBuild = toolName === 'execute_cmd' && args?.unsandboxed === true && !sourceOptions &&
    Array.isArray(permission.options) && permission.options.includes(APPROVE_NPM_BUILD)
  const guardianReview = normalizeGuardianDecisionMeta(permission.guardianReview ?? permission.guardian_review)
  return {
    kind: 'permission',
    question,
    options,
    toolCallId,
    // 关键：授权回传必须用被拦截的真实工具名
    toolName,
    ...(args ? { args } : {}),
    ...(npmBuild ? { npmBuildApproval: true } : {}),
    multiSelect: false,
    groups: [{ tab: '', question, options, multiSelect: false, allowInput: false }],
    ...(sourceOptions ? { sourceChange: { choices: sourceOptions.map(option => option.value as SourceChangeChoice), ...(wait ? { wait } : {}) } } : {}),
    ...(guardianReview ? { guardianReview } : {})
  }
}

export function normalizePending(payload: ChatSsePayload): PendingInteraction | null {
  const permission = asRecord(payload.permissionRequest)
  if (permission) return normalizePendingPermission(permission)

  const ask = asRecord(payload.ask_user)
  if (ask) {
    const toolCallId = readString(ask, 'toolCallId', 'tool_call_id', 'id')
    if (!toolCallId) return null
    // The stream sends an ask_user alias before the authoritative permission
    // frame. Source-change values must never become an ask_user response.
    if (sourceChangeOptions(ask.options)) return null
    return askInteraction(toolCallId, ask)
  }

  return null
}

/** 把 ask_user 负载（帧本体，或别名帧的 args）归一化成 ask 交互 */
function askInteraction(toolCallId: string, source: Record<string, unknown>): PendingInteraction {
  const groups = normalizeQuestionGroups(source)
  const first = groups[0]
  return {
    kind: 'ask',
    question: first?.question || '需要你的确认',
    options: first?.options ?? [{ label: '继续', value: '继续' }],
    toolCallId,
    toolName: 'ask_user',
    multiSelect: first?.multiSelect ?? false,
    groups
  }
}

/**
 * 解析问题分组：
 *   - 新形态 questions: [{ tab?, question, options?, multiSelect?, allowInput? }]
 *   - 老形态单 question + options → 单组
 * 一组都没有时给一个「继续」兜底，避免 UI 渲染空卡片。
 */
function normalizeQuestionGroups(source: Record<string, unknown>): PendingQuestionGroup[] {
  const raw = Array.isArray(source.questions) ? source.questions : null
  const groups: PendingQuestionGroup[] = []
  if (raw) {
    for (const item of raw) {
      const record = asRecord(item)
      if (!record) continue
      const question = readString(record, 'question', 'message', 'title')
      if (!question) continue
      groups.push({
        tab: readString(record, 'tab', 'label', 'header'),
        question,
        options: normalizeOptions(record.options),
        multiSelect: Boolean(record.multiSelect ?? record.multi_select),
        allowInput: record.allowInput !== false && record.allow_input !== false
      })
    }
  }
  if (groups.length > 0) return groups

  const question = readString(source, 'question', 'message') || '需要你的确认'
  return [
    {
      tab: '',
      question,
      options: normalizeOptions(source.options),
      multiSelect: Boolean(source.multiSelect),
      allowInput: true
    }
  ]
}

/**
 * 合并待应答项。
 *
 * 引擎对安全拦截会连发两帧：ask_user 别名帧（options 是 approved/rejected 字符串）
 * 与 permission_request，两者 toolCallId 相同。别名帧已被 normalizePending 归一化成
 * ask，因此此处 permission 获胜只会发生在真实工具拦截场景 —— 它携带真实工具名，
 * 回传路由需要它。
 */
export function mergePending(
  current: PendingInteraction | undefined,
  incoming: PendingInteraction
): PendingInteraction {
  if (!current) return incoming
  if (current.toolCallId !== incoming.toolCallId) return incoming
  if (incoming.kind === 'permission') return incoming
  return current
}

/** 构造回传给引擎的 toolResponse（多选时把 label 逗号连接） */
export function buildToolResponse(
  pending: PendingInteraction,
  selectedValues: string[]
): { toolCallId: string; name: string; output: string; requestId?: string; runId?: string } {
  // 回传用 value 而非 label：授权场景 value 才是引擎严格匹配的 approved/rejected，
  // 而 label 是给人看的中文
  const output = selectedValues.join(',')
  return { toolCallId: pending.toolCallId, name: pending.toolName, output, ...(pending.requestId ? { requestId: pending.requestId, runId: pending.runId } : {}) }
}

/** Durable run entries are authoritative; request identity is independent of tool-call identity. */
export function normalizeRunPending(item: RootPending, runId: string): PendingInteraction | null {
  const parsed = item.kind === 'ask'
    ? askInteraction(item.toolCallId, { ...item.args, ...(item.question ? { question: item.question } : {}), ...(item.options ? { options: item.options } : {}) })
    : normalizePending({ permissionRequest: { ...item, requestId: item.toolCallId } })
  if (!parsed) return null
  const wait = sourceChangeWaitFrom(item as unknown as Record<string, unknown>)
  return { ...parsed, requestId: item.requestId, runId, status: item.status, output: item.output,
    ...(wait && parsed.sourceChange ? { sourceChange: { ...parsed.sourceChange, wait } } : {}) }
}

/** Task-list counters must classify a durable pending entry exactly like the
 * live pending cards do: an external-writer source guard resumes on its own
 * and is not a user approval, so it must never surface as 「待授权」. */
export function isSourceChangeWaitPending(item: RootPending, runId: string): boolean {
  return item.kind === 'permission' && Boolean(normalizeRunPending(item, runId)?.sourceChange?.wait)
}
