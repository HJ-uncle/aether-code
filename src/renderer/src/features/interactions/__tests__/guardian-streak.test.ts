import { beforeEach, describe, expect, it } from 'vitest'
import type { GuardianDecisionMeta } from '@renderer/core/engine/security'
import {
  observeGuardianPendingReview,
  recordGuardianAutoApproval,
  resetGuardianStreak
} from '../guardian-streak'

const escalatedReview: GuardianDecisionMeta = {
  decision: 'escalate',
  riskLevel: 'high',
  reason: '修改系统目录文件',
  durationMs: 420,
  reviewedAt: 1
}

const fallbackReview: GuardianDecisionMeta = {
  decision: 'escalate',
  riskLevel: 'unknown',
  reason: 'Guardian 审查超时',
  durationMs: 8000,
  fallback: true,
  fallbackCode: 'timeout',
  reviewedAt: 2
}

describe('guardian-streak circuit breaker', () => {
  beforeEach(() => {
    resetGuardianStreak()
  })

  it('deduplicates repeated observations for the same pendingId', () => {
    expect(observeGuardianPendingReview('s1', 'p1', escalatedReview)).toBeNull()
    expect(observeGuardianPendingReview('s1', 'p1', escalatedReview)).toBeNull()
    expect(observeGuardianPendingReview('s1', 'p1', escalatedReview)).toBeNull()
  })

  it('triggers escalation-breaker after 3 distinct consecutive escalations in a session', () => {
    expect(observeGuardianPendingReview('s1', 'p1', escalatedReview)).toBeNull()
    expect(observeGuardianPendingReview('s1', 'p2', escalatedReview)).toBeNull()
    const third = observeGuardianPendingReview('s1', 'p3', escalatedReview)
    expect(third).toMatchObject({
      kind: 'escalation-breaker',
      count: 3,
      canDisableGuardian: true
    })
    // Other sessions stay isolated
    expect(observeGuardianPendingReview('s2', 'p4', escalatedReview)).toBeNull()
  })

  it('triggers fallback-breaker after 3 consecutive fallbacks and resets on approval or reset', () => {
    expect(observeGuardianPendingReview('s1', 'f1', fallbackReview)).toBeNull()
    expect(observeGuardianPendingReview('s1', 'f2', fallbackReview)).toBeNull()
    const third = observeGuardianPendingReview('s1', 'f3', fallbackReview)
    expect(third).toMatchObject({
      kind: 'fallback-breaker',
      count: 3,
      canDisableGuardian: true
    })

    recordGuardianAutoApproval('s1')
    expect(observeGuardianPendingReview('s1', 'f4', fallbackReview)).toBeNull()

    resetGuardianStreak('s1')
    expect(observeGuardianPendingReview('s1', 'f5', fallbackReview)).toBeNull()
  })
})
