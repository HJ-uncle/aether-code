/**
 * 引擎安全策略客户端
 *
 * 对接引擎的 /api/v1/security 系列接口。理解这块的关键是三个概念：
 *
 *  1. **安全模式（会话级）**：safe / standard / full-access。
 *     引擎按 tenant+sessionId 在内存中保存模式；客户端 security-state 会按
 *     引擎端点 + sessionId 恢复用户已确认的选择。所有模式读写都必须带 sessionId。
 *     各模式的实际行为（见引擎 policy-engine）：
 *       - safe:        完整策略 + 注入/穿越检测，高危命令硬拒绝，未知命令弹确认
 *       - standard:    能放行的放行；deny 降级为确认、ask 升为放行，零硬报错
 *       - full-access: 本会话的操作确认自动通过，提问仍需用户回答（仍写审计日志）
 *
 *  2. **策略规则（全局）**：按 command + argPattern 匹配，priority 越小越优先。
 *     界面上的「放行 / 询问 / 拒绝」调的是规则本身，对所有会话生效。
 *
 *  3. **会话白名单**：用户在授权卡片上点「允许执行」后，引擎把该命令
 *     写入当前会话白名单，同会话同参数不再询问。这条链路不走本文件
 *     （它由 /chat 的 toolResponse 驱动），但它是"反复打断"的直接来源之一。
 *
 * standard / full-access 都会跳过工具路径边界检查，允许读写工作区外文件。
 * UI 必须分别说明命令审批与文件路径范围，不能把后者仅归于 full-access。
 */
import { request } from './client'

export type SecurityMode = 'safe' | 'standard' | 'full-access'
export type PolicyAction = 'allow' | 'ask' | 'deny'

export type GuardianRiskLevel = 'low' | 'medium' | 'high' | 'unknown'
export type GuardianFallbackCode =
  | 'timeout'
  | 'no_model'
  | 'invalid_output'
  | 'provider_error'
  | 'risk_threshold_exceeded'

export interface GuardianConfig {
  enabled: boolean
  maxAutoApproveRisk: 'low'
  modelKey: string | null
  timeoutMs: number
}

export interface GuardianDecisionMeta {
  decision: 'approve' | 'escalate'
  riskLevel: GuardianRiskLevel
  reason: string
  modelKey?: string
  durationMs: number
  fallback?: boolean
  fallbackCode?: GuardianFallbackCode
  reviewedAt: number
}

export interface GuardianReviewEvent {
  phase: 'started' | 'completed'
  toolCallId: string
  toolName: string
  startedAt: number
  decision?: 'approve' | 'escalate'
  riskLevel?: GuardianRiskLevel
  reason?: string
  modelKey?: string
  durationMs?: number
  fallback?: boolean
  fallbackCode?: GuardianFallbackCode
  reviewedAt?: number
}

export interface ToolGuardianReviewState {
  phase: 'started' | 'completed'
  startedAt: number
  decision?: 'approve' | 'escalate'
  riskLevel?: GuardianRiskLevel
  reason?: string
  modelKey?: string
  durationMs?: number
  fallback?: boolean
  fallbackCode?: GuardianFallbackCode
  reviewedAt?: number
}

export const GUARDIAN_TIMEOUT_MIN_MS = 2000
export const GUARDIAN_TIMEOUT_MAX_MS = 15000
export const GUARDIAN_TIMEOUT_DEFAULT_MS = 8000

export const DEFAULT_GUARDIAN_CONFIG: GuardianConfig = {
  enabled: false,
  maxAutoApproveRisk: 'low',
  modelKey: null,
  timeoutMs: GUARDIAN_TIMEOUT_DEFAULT_MS
}

export const SECURITY_AUDIT_EVENT_LABELS: Record<string, string> = {
  guardian_approved: 'Guardian 自动放行',
  guardian_escalated: 'Guardian 转人工确认',
  guardian_fallback: 'Guardian 审查回退',
  guardian_overridden: 'Guardian 人工覆写放行',
  guardian_config_updated: '更新 Guardian 配置'
}

export function getSecurityAuditEventLabel(eventType: string): string {
  return SECURITY_AUDIT_EVENT_LABELS[eventType] ?? eventType
}

const GUARDIAN_RISK_LEVELS = new Set<GuardianRiskLevel>(['low', 'medium', 'high', 'unknown'])
const GUARDIAN_FALLBACK_CODES = new Set<GuardianFallbackCode>([
  'timeout',
  'no_model',
  'invalid_output',
  'provider_error',
  'risk_threshold_exceeded'
])

export function clampGuardianTimeoutMs(value: unknown): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(num)) return GUARDIAN_TIMEOUT_DEFAULT_MS
  return Math.min(GUARDIAN_TIMEOUT_MAX_MS, Math.max(GUARDIAN_TIMEOUT_MIN_MS, Math.round(num)))
}

export function normalizeGuardianReviewEvent(value: unknown): GuardianReviewEvent | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const phase = raw.phase === 'started' || raw.phase === 'completed' ? raw.phase : undefined
  const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId.trim() : ''
  const toolName = typeof raw.toolName === 'string' ? raw.toolName.trim() : ''
  if (!phase || !toolCallId) return undefined
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) ? raw.startedAt : 0
  const decision = raw.decision === 'approve' || raw.decision === 'escalate' ? raw.decision : undefined
  const riskLevel = typeof raw.riskLevel === 'string' && GUARDIAN_RISK_LEVELS.has(raw.riskLevel as GuardianRiskLevel)
    ? raw.riskLevel as GuardianRiskLevel
    : undefined
  const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : undefined
  const modelKey = typeof raw.modelKey === 'string' && raw.modelKey.trim() ? raw.modelKey.trim() : undefined
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
    ? Math.max(0, Math.round(raw.durationMs))
    : undefined
  const fallback = typeof raw.fallback === 'boolean' ? raw.fallback : undefined
  const fallbackCode = typeof raw.fallbackCode === 'string' && GUARDIAN_FALLBACK_CODES.has(raw.fallbackCode as GuardianFallbackCode)
    ? raw.fallbackCode as GuardianFallbackCode
    : undefined
  const reviewedAt = typeof raw.reviewedAt === 'number' && Number.isFinite(raw.reviewedAt) ? raw.reviewedAt : undefined
  return {
    phase,
    toolCallId,
    toolName,
    startedAt,
    ...(decision ? { decision } : {}),
    ...(riskLevel ? { riskLevel } : {}),
    ...(reason ? { reason } : {}),
    ...(modelKey ? { modelKey } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
    ...(fallbackCode ? { fallbackCode } : {}),
    ...(reviewedAt !== undefined ? { reviewedAt } : {})
  }
}

export function toToolGuardianReviewState(event: GuardianReviewEvent): ToolGuardianReviewState {
  return {
    phase: event.phase,
    startedAt: event.startedAt,
    ...(event.decision ? { decision: event.decision } : {}),
    ...(event.riskLevel ? { riskLevel: event.riskLevel } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.modelKey ? { modelKey: event.modelKey } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    ...(event.fallback !== undefined ? { fallback: event.fallback } : {}),
    ...(event.fallbackCode ? { fallbackCode: event.fallbackCode } : {}),
    ...(event.reviewedAt !== undefined ? { reviewedAt: event.reviewedAt } : {})
  }
}

export function clearPendingGuardianReview<T extends { guardianReview?: ToolGuardianReviewState }>(tool: T): T {
  if (tool.guardianReview?.phase !== 'started') return tool
  return { ...tool, guardianReview: undefined }
}

export function guardianReviewToDecisionMeta(review?: ToolGuardianReviewState): GuardianDecisionMeta | undefined {
  if (!review || review.phase !== 'completed') return undefined
  const decision = review.decision ?? (review.fallback ? 'escalate' : undefined)
  if (!decision) return undefined
  return {
    decision,
    riskLevel: review.riskLevel ?? 'unknown',
    reason: review.reason ?? '',
    ...(review.modelKey ? { modelKey: review.modelKey } : {}),
    durationMs: review.durationMs ?? 0,
    ...(review.fallback !== undefined ? { fallback: review.fallback } : {}),
    ...(review.fallbackCode ? { fallbackCode: review.fallbackCode } : {}),
    reviewedAt: review.reviewedAt ?? 0
  }
}

export function normalizeGuardianModelKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

export function normalizeGuardianConfig(raw: unknown): GuardianConfig {
  const outer = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  const source =
    outer && outer.config && typeof outer.config === 'object'
      ? (outer.config as Record<string, unknown>)
      : outer
  if (!source) return { ...DEFAULT_GUARDIAN_CONFIG }
  return {
    enabled: source.enabled === true,
    maxAutoApproveRisk: 'low',
    modelKey: normalizeGuardianModelKey(source.modelKey),
    timeoutMs: clampGuardianTimeoutMs(source.timeoutMs)
  }
}

export function normalizeGuardianDecisionMeta(raw: unknown): GuardianDecisionMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (record.decision !== 'approve' && record.decision !== 'escalate') return undefined
  const riskLevel: GuardianRiskLevel =
    typeof record.riskLevel === 'string' && GUARDIAN_RISK_LEVELS.has(record.riskLevel as GuardianRiskLevel)
      ? (record.riskLevel as GuardianRiskLevel)
      : 'unknown'
  const reason = typeof record.reason === 'string' ? record.reason.trim() : ''
  const modelKey = normalizeGuardianModelKey(record.modelKey) ?? undefined
  const durationMs =
    typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) && record.durationMs >= 0
      ? Math.round(record.durationMs)
      : 0
  const fallback = typeof record.fallback === 'boolean' ? record.fallback : undefined
  const fallbackCode: GuardianFallbackCode | undefined =
    typeof record.fallbackCode === 'string' && GUARDIAN_FALLBACK_CODES.has(record.fallbackCode as GuardianFallbackCode)
      ? (record.fallbackCode as GuardianFallbackCode)
      : undefined
  const reviewedAt =
    typeof record.reviewedAt === 'number' && Number.isFinite(record.reviewedAt) && record.reviewedAt >= 0
      ? record.reviewedAt
      : 0
  return {
    decision: record.decision,
    riskLevel,
    reason,
    ...(modelKey ? { modelKey } : {}),
    durationMs,
    ...(fallback !== undefined ? { fallback } : {}),
    ...(fallbackCode ? { fallbackCode } : {}),
    reviewedAt
  }
}

export interface PolicyRule {
  /** 新建时省略；引擎会忽略请求体里的 id */
  id?: number
  name: string
  /** 命令名（basename，大小写不敏感）；'*' 表示匹配所有命令 */
  command: string
  /** 可选：对「参数以空格 join 后的整串」做正则匹配 */
  argPattern?: string | null
  action: PolicyAction
  /** 数字越小越优先命中 */
  priority: number
  enabled: boolean
  description?: string | null
  createdAt?: number
  updatedAt?: number
}

export interface ModeDescriptor {
  value: SecurityMode
  label: string
  summary: string
  /** 选中时需要额外警示的副作用 */
  warning?: string
}

export const SECURITY_MODES: readonly SecurityMode[] = ['safe', 'standard', 'full-access']

export const MODE_DESCRIPTORS: readonly ModeDescriptor[] = [
  {
    value: 'safe',
    label: '安全模式',
    summary: '白名单 + 完整策略检查：高危命令直接拒绝，未知命令先问你。'
  },
  {
    value: 'standard',
    label: '标准模式',
    summary: '普通命令默认在沙箱内执行；申请脱离沙箱、命中拒绝规则或注入检测时需确认。',
    warning: '允许 Agent 读写工作区以外的文件。'
  },
  {
    value: 'full-access',
    label: '完全访问',
    summary: '本会话的操作确认自动通过，提问仍需你回答（保留审计日志）。',
    warning: '同时会解除工具的工作区路径限制，Agent 可读写工作区以外的文件。'
  }
]

export const ACTION_LABELS: Record<PolicyAction, string> = {
  allow: '放行',
  ask: '询问',
  deny: '拒绝'
}

/** 模式取值校验（纯函数，用于校验外部返回与界面入参） */
export function isSecurityMode(value: unknown): value is SecurityMode {
  return typeof value === 'string' && (SECURITY_MODES as readonly string[]).includes(value)
}

/**
 * 解析 GET /security/mode 的返回。
 *
 * 引擎返回的是 `{ sessionId, mode }`（不是裸字符串），但这里对两种形状都兼容，
 * 避免引擎侧改字段名时整个界面挂掉。无法识别时返回 null，由调用方兜底。
 */
export function parseSecurityMode(data: unknown): SecurityMode | null {
  if (isSecurityMode(data)) return data
  if (data && typeof data === 'object') {
    const mode = (data as Record<string, unknown>).mode
    if (isSecurityMode(mode)) return mode
  }
  return null
}

/** 构造 PUT /security/mode 的请求体；参数非法时抛错（宁可失败也不要静默设错模式） */
export function buildModePayload(
  sessionId: string,
  mode: SecurityMode
): { sessionId: string; mode: SecurityMode } {
  if (!sessionId) throw new Error('缺少会话 ID，无法切换安全模式')
  if (!isSecurityMode(mode)) throw new Error(`未知的安全模式：${String(mode)}`)
  return { sessionId, mode }
}

/** 该模式是否需要显著提示风险（用于 UI 决定是否加警示样式） */
export function isRiskyMode(mode: SecurityMode | null): boolean {
  return mode === 'standard' || mode === 'full-access'
}

// ==================== 安全模式 ====================

export async function getSecurityMode(sessionId: string): Promise<SecurityMode> {
  if (!sessionId) throw new Error('缺少会话 ID，无法读取安全模式')
  const result = await request({ method: 'GET', path: '/security/mode', query: { sessionId } })
  if (!result.ok) throw new Error(result.message || '读取安全模式失败')
  const mode = parseSecurityMode(result.data)
  if (!mode) throw new Error('引擎返回了未知的安全模式，请重新读取')
  if (result.data && typeof result.data === 'object' && 'sessionId' in result.data && result.data.sessionId !== sessionId) {
    throw new Error('安全模式响应的会话不匹配，请重新读取')
  }
  return mode
}

export async function setSecurityMode(sessionId: string, mode: SecurityMode): Promise<void> {
  const result = await request({
    method: 'PUT',
    path: '/security/mode',
    body: buildModePayload(sessionId, mode)
  })
  if (!result.ok) throw new Error(result.message || '切换安全模式失败')
}

// ==================== 策略规则 ====================

export async function listPolicies(): Promise<PolicyRule[]> {
  const result = await request<PolicyRule[]>({
    method: 'GET',
    path: '/security/policies',
    query: { current: 1, pageSize: 200 }
  })
  if (!result.ok) throw new Error(result.message || '读取策略规则失败')
  return result.data ?? []
}

/**
 * 更新规则。引擎会与库中现有记录做浅合并（PUT /security/policies/:id），
 * 因此只传要改的字段即可。
 */
export async function updatePolicy(id: number, patch: Partial<PolicyRule>): Promise<void> {
  const result = await request({ method: 'PUT', path: `/security/policies/${id}`, body: patch })
  if (!result.ok) throw new Error(result.message || '更新策略规则失败')
}

export async function deletePolicy(id: number): Promise<void> {
  const result = await request({ method: 'DELETE', path: `/security/policies/${id}` })
  if (!result.ok) throw new Error(result.message || '删除策略规则失败')
}

/** 恢复默认规则：引擎会清空后重新注入内置规则，用户的改动会丢失 */
export async function resetPolicies(): Promise<void> {
  const result = await request({ method: 'POST', path: '/security/policies/reset' })
  if (!result.ok) throw new Error(result.message || '恢复默认规则失败')
}

// ==================== 源码变更保护 ====================

export async function getSourceChangeProtection(): Promise<boolean> {
  const result = await request<{ enabled?: unknown }>({ method: 'GET', path: '/security/source-change-protection' })
  if (!result.ok) throw new Error(result.message || '读取源码变更保护设置失败')
  return result.data?.enabled === true
}

export async function setSourceChangeProtection(enabled: boolean): Promise<boolean> {
  const result = await request<{ enabled?: unknown }>({
    method: 'PUT',
    path: '/security/source-change-protection',
    body: { enabled }
  })
  if (!result.ok) throw new Error(result.message || '保存源码变更保护设置失败')
  return result.data?.enabled === true
}

// ==================== Guardian 语义自动审批 ====================

function isGuardianEndpointUnsupported(result: { code: number; message: string }): boolean {
  if (result.code === 404 || result.code === 405 || result.code === 501) return true
  return /\b(?:404|405|501)\b|not\s+found|cannot\s+(?:get|put)\s+\/api\/v1\/security\/guardian/i.test(result.message)
}

/** 读取 Guardian 配置；旧引擎尚未实现 /security/guardian 时优雅降级为默认关闭。 */
export async function getGuardianConfig(): Promise<GuardianConfig> {
  const result = await request<unknown>({ method: 'GET', path: '/security/guardian' })
  if (!result.ok) {
    if (isGuardianEndpointUnsupported(result)) return { ...DEFAULT_GUARDIAN_CONFIG }
    throw new Error(result.message || '读取 Guardian 自动审批设置失败')
  }
  return normalizeGuardianConfig(result.data)
}

/** 保存 Guardian 配置；旧引擎尚未实现 /security/guardian 时优雅降级不报错。 */
export async function updateGuardianConfig(patch: Partial<GuardianConfig>): Promise<GuardianConfig> {
  const body: Partial<GuardianConfig> = {
    maxAutoApproveRisk: 'low',
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.modelKey !== undefined ? { modelKey: normalizeGuardianModelKey(patch.modelKey) } : {}),
    ...(patch.timeoutMs !== undefined ? { timeoutMs: clampGuardianTimeoutMs(patch.timeoutMs) } : {})
  }
  const result = await request<unknown>({
    method: 'PUT',
    path: '/security/guardian',
    body
  })
  if (!result.ok) {
    if (isGuardianEndpointUnsupported(result)) return { ...DEFAULT_GUARDIAN_CONFIG }
    throw new Error(result.message || '保存 Guardian 自动审批设置失败')
  }
  return normalizeGuardianConfig(result.data ?? body)
}

// ==================== 沙箱域名出网代理策略（proxy-only） ====================

export interface NetworkPolicyConfig {
  allowedProtocols: string[]
  denyListEnabled: boolean
  denyDomains: string[]
  denyCidrs: string[]
  allowListEnabled: boolean
  allowDomains: string[]
  blockPrivateIP: boolean
  sandboxProxyEnabled: boolean
  sandboxAllowedPorts: number[]
  dnsCacheTtl: number
  maxResponseBytes: number
  timeoutMs: number
}

export const DEFAULT_NETWORK_POLICY_CONFIG: NetworkPolicyConfig = {
  allowedProtocols: ['https:', 'http:'],
  denyListEnabled: true,
  denyDomains: ['metadata.google.internal', 'metadata.aws.internal'],
  denyCidrs: [],
  allowListEnabled: false,
  allowDomains: [],
  blockPrivateIP: true,
  sandboxProxyEnabled: false,
  sandboxAllowedPorts: [80, 443],
  dnsCacheTtl: 300,
  maxResponseBytes: 5 * 1024 * 1024,
  timeoutMs: 30_000
}

export const SANDBOX_DOMAIN_PRESETS: ReadonlyArray<{ label: string; domains: readonly string[] }> = [
  { label: 'npm', domains: ['registry.npmjs.org'] },
  { label: 'PyPI', domains: ['pypi.org', 'files.pythonhosted.org'] },
  { label: 'GitHub', domains: ['github.com', 'api.github.com', 'raw.githubusercontent.com'] },
  { label: 'Go / Cargo', domains: ['proxy.golang.org', 'crates.io', 'static.crates.io'] }
]

/** 解析用户输入的域名白名单文本（支持换行、逗号、分号与空格分隔，自动去重与小写规范化）。 */
export function parseDomainListInput(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(/[\s,;，；]+/)) {
    const cleaned = part
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '')
      .replace(/\.$/, '')
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    result.push(cleaned)
  }
  return result
}

export function normalizeNetworkPolicyConfig(raw: unknown): NetworkPolicyConfig {
  const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const toStringList = (value: unknown, fallback: string[]): string[] =>
    Array.isArray(value)
      ? Array.from(new Set(value.map(item => String(item).trim().toLowerCase()).filter(Boolean)))
      : [...fallback]
  const toPortList = (value: unknown, fallback: number[]): number[] => {
    if (!Array.isArray(value)) return [...fallback]
    const ports = Array.from(new Set(value.map(Number).filter(p => Number.isInteger(p) && p >= 1 && p <= 65535)))
    return ports.length > 0 ? ports : [...fallback]
  }
  return {
    allowedProtocols: toStringList(record.allowedProtocols, DEFAULT_NETWORK_POLICY_CONFIG.allowedProtocols),
    denyListEnabled: typeof record.denyListEnabled === 'boolean' ? record.denyListEnabled : DEFAULT_NETWORK_POLICY_CONFIG.denyListEnabled,
    denyDomains: toStringList(record.denyDomains, DEFAULT_NETWORK_POLICY_CONFIG.denyDomains),
    denyCidrs: toStringList(record.denyCidrs, DEFAULT_NETWORK_POLICY_CONFIG.denyCidrs),
    allowListEnabled: typeof record.allowListEnabled === 'boolean' ? record.allowListEnabled : DEFAULT_NETWORK_POLICY_CONFIG.allowListEnabled,
    allowDomains: toStringList(record.allowDomains, DEFAULT_NETWORK_POLICY_CONFIG.allowDomains),
    blockPrivateIP: typeof record.blockPrivateIP === 'boolean' ? record.blockPrivateIP : DEFAULT_NETWORK_POLICY_CONFIG.blockPrivateIP,
    sandboxProxyEnabled: record.sandboxProxyEnabled === true,
    sandboxAllowedPorts: toPortList(record.sandboxAllowedPorts, DEFAULT_NETWORK_POLICY_CONFIG.sandboxAllowedPorts),
    dnsCacheTtl: typeof record.dnsCacheTtl === 'number' && Number.isFinite(record.dnsCacheTtl) ? record.dnsCacheTtl : DEFAULT_NETWORK_POLICY_CONFIG.dnsCacheTtl,
    maxResponseBytes: typeof record.maxResponseBytes === 'number' && Number.isFinite(record.maxResponseBytes) ? record.maxResponseBytes : DEFAULT_NETWORK_POLICY_CONFIG.maxResponseBytes,
    timeoutMs: typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs) ? record.timeoutMs : DEFAULT_NETWORK_POLICY_CONFIG.timeoutMs
  }
}

function isNetworkPolicyEndpointUnsupported(result: { code: number; message: string }): boolean {
  if (result.code === 404 || result.code === 405 || result.code === 501) return true
  return /\b(?:404|405|501)\b|not\s+found|cannot\s+(?:get|put|post)\s+\/api\/v1\/security\/network-policy/i.test(result.message)
}

/** 读取网络与沙箱代理策略；旧引擎未实现 /security/network-policy 时优雅降级为默认关闭。 */
export async function getNetworkPolicy(): Promise<NetworkPolicyConfig> {
  const result = await request<unknown>({ method: 'GET', path: '/security/network-policy' })
  if (!result.ok) {
    if (isNetworkPolicyEndpointUnsupported(result)) return { ...DEFAULT_NETWORK_POLICY_CONFIG }
    throw new Error(result.message || '读取沙箱网络代理设置失败')
  }
  return normalizeNetworkPolicyConfig(result.data)
}

/** 更新网络与沙箱代理策略；旧引擎未实现时优雅降级不报错。 */
export async function updateNetworkPolicy(patch: Partial<NetworkPolicyConfig>): Promise<NetworkPolicyConfig> {
  const result = await request<unknown>({
    method: 'PUT',
    path: '/security/network-policy',
    body: patch
  })
  if (!result.ok) {
    if (isNetworkPolicyEndpointUnsupported(result)) return normalizeNetworkPolicyConfig(patch)
    throw new Error(result.message || '保存沙箱网络代理设置失败')
  }
  return normalizeNetworkPolicyConfig(result.data ?? patch)
}

