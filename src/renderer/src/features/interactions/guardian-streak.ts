import type { GuardianDecisionMeta } from '@renderer/core/engine/security'

/**
 * 会话级 Guardian 连续回退 / 连续转人工熔断追踪器（对标 Codex `tooManyDenials` 体验闭环）。
 *
 * - 按 `pendingId` 幂等去重，免疫 React 重复渲染与 StrictMode 双调用。
 * - 连续 >= 3 次审查回退（如超时/模型异常）时提示用户一键关闭 Guardian，避免每次操作确认白等超时。
 * - 连续 >= 3 次转人工确认时给出清晰提醒与快捷动作入口，让用户在「逐条仍然允许」「本会话完全访问」
 *   与「暂关自动审查」之间无摩擦切换。
 */

export const GUARDIAN_FALLBACK_BREAKER_THRESHOLD = 3
export const GUARDIAN_ESCALATION_BREAKER_THRESHOLD = 3
export const GUARDIAN_NUDGE_APPROVAL_THRESHOLD = 3
export const GUARDIAN_NUDGE_DISMISSED_KEY = 'aether:guardian-nudge-dismissed'

const MAX_SEEN_IDS_PER_SESSION = 64
const MAX_TRACKED_SESSIONS = 32

export interface GuardianStreakWarning {
  kind: 'fallback-breaker' | 'escalation-breaker'
  count: number
  headline: string
  detail: string
  canDisableGuardian: boolean
}

interface SessionGuardianStreak {
  seenIds: string[]
  escalationStreak: number
  fallbackStreak: number
  manualApprovedIds: string[]
}

const sessionStreaks = new Map<string, SessionGuardianStreak>()
let nudgeDismissedInMemory = false

function isNudgeDismissed(): boolean {
  if (nudgeDismissedInMemory) return true
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(GUARDIAN_NUDGE_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

export function dismissGuardianEnableNudge(): void {
  nudgeDismissedInMemory = true
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(GUARDIAN_NUDGE_DISMISSED_KEY, '1')
  } catch {
    // ignore storage errors in restricted environments
  }
}

function normalizeSessionKey(sessionId?: string | null): string {
  const trimmed = sessionId?.trim()
  return trimmed || '__default__'
}

function getOrCreateStreak(sessionKey: string): SessionGuardianStreak {
  const existing = sessionStreaks.get(sessionKey)
  if (existing) return existing
  if (sessionStreaks.size >= MAX_TRACKED_SESSIONS) {
    const oldestKey = sessionStreaks.keys().next().value
    if (oldestKey !== undefined) sessionStreaks.delete(oldestKey)
  }
  const created: SessionGuardianStreak = {
    seenIds: [],
    escalationStreak: 0,
    fallbackStreak: 0,
    manualApprovedIds: []
  }
  sessionStreaks.set(sessionKey, created)
  return created
}

function evaluateWarning(state: SessionGuardianStreak): GuardianStreakWarning | null {
  if (state.fallbackStreak >= GUARDIAN_FALLBACK_BREAKER_THRESHOLD) {
    return {
      kind: 'fallback-breaker',
      count: state.fallbackStreak,
      headline: `Guardian 已连续 ${state.fallbackStreak} 次审查回退`,
      detail: '可能因审查模型不可用或频繁超时导致等待。建议暂时关闭 Guardian 自动审查，改为直接人工确认。',
      canDisableGuardian: true
    }
  }
  if (state.escalationStreak >= GUARDIAN_ESCALATION_BREAKER_THRESHOLD) {
    return {
      kind: 'escalation-breaker',
      count: state.escalationStreak,
      headline: `Guardian 已连续 ${state.escalationStreak} 次转人工确认`,
      detail: '当前任务包含较多敏感操作，可继续逐条「仍然允许」、切至完全访问，或暂时关闭 Guardian 自动审查。',
      canDisableGuardian: true
    }
  }
  return null
}

export function observeGuardianPendingReview(
  sessionId: string | null | undefined,
  pendingId: string,
  review?: GuardianDecisionMeta
): GuardianStreakWarning | null {
  if (!review || !pendingId) return null
  const key = normalizeSessionKey(sessionId)
  const state = getOrCreateStreak(key)
  if (!state.seenIds.includes(pendingId)) {
    state.seenIds.push(pendingId)
    if (state.seenIds.length > MAX_SEEN_IDS_PER_SESSION) {
      state.seenIds.splice(0, state.seenIds.length - MAX_SEEN_IDS_PER_SESSION)
    }
    state.escalationStreak += 1
    if (review.fallback) {
      state.fallbackStreak += 1
    } else {
      state.fallbackStreak = 0
    }
  }
  return evaluateWarning(state)
}

export function recordGuardianAutoApproval(sessionId?: string | null): void {
  const key = normalizeSessionKey(sessionId)
  const state = sessionStreaks.get(key)
  if (!state) return
  state.escalationStreak = 0
  state.fallbackStreak = 0
}

export function recordManualPermissionApproval(
  sessionId: string | null | undefined,
  pendingId: string
): number {
  if (!pendingId) return 0
  const key = normalizeSessionKey(sessionId)
  const state = getOrCreateStreak(key)
  if (!state.manualApprovedIds.includes(pendingId)) {
    state.manualApprovedIds.push(pendingId)
    if (state.manualApprovedIds.length > MAX_SEEN_IDS_PER_SESSION) {
      state.manualApprovedIds.splice(0, state.manualApprovedIds.length - MAX_SEEN_IDS_PER_SESSION)
    }
  }
  return state.manualApprovedIds.length
}

export function shouldShowGuardianEnableNudge(
  sessionId: string | null | undefined,
  options: { guardianEnabled: boolean | null; allowFullAccess: boolean; hasGuardianReview: boolean }
): boolean {
  if (options.guardianEnabled !== false || !options.allowFullAccess || options.hasGuardianReview) return false
  if (isNudgeDismissed()) return false
  const state = sessionStreaks.get(normalizeSessionKey(sessionId))
  return (state?.manualApprovedIds.length ?? 0) >= GUARDIAN_NUDGE_APPROVAL_THRESHOLD
}

export function resetGuardianStreak(sessionId?: string | null): void {
  if (sessionId === undefined) {
    sessionStreaks.clear()
    nudgeDismissedInMemory = false
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(GUARDIAN_NUDGE_DISMISSED_KEY)
    } catch {
      // ignore
    }
    return
  }
  sessionStreaks.delete(normalizeSessionKey(sessionId))
}
