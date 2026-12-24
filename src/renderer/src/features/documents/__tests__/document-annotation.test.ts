import { afterEach, describe, expect, it } from 'vitest'
import { formatDocumentAnnotationForAi } from '../document-annotation'
import {
  dismissGuardianEnableNudge,
  GUARDIAN_NUDGE_APPROVAL_THRESHOLD,
  recordManualPermissionApproval,
  resetGuardianStreak,
  shouldShowGuardianEnableNudge
} from '../../interactions/guardian-streak'

afterEach(() => {
  resetGuardianStreak()
})

describe('P3 Batch 1: Document annotation formatting', () => {
  it('formats document name, location, excerpt and user comment safely', () => {
    const text = formatDocumentAnnotationForAi({
      documentName: 'Q4-财报.pdf',
      location: '第 3 页',
      excerpt: '营收同比增长 24%',
      comment: '核对这段数据和后文表格口径是否一致'
    })
    expect(text).toContain('文档批注：`Q4-财报.pdf`（第 3 页）')
    expect(text).toContain('```text\n营收同比增长 24%\n```')
    expect(text).toContain('批注意见：核对这段数据和后文表格口径是否一致')
  })

  it('returns empty string for blank comments and omits empty excerpt fence', () => {
    expect(formatDocumentAnnotationForAi({ documentName: 'a.docx', comment: '   ' })).toBe('')
    const withoutExcerpt = formatDocumentAnnotationForAi({
      documentName: '方案.docx',
      comment: '帮我精简结论段'
    })
    expect(withoutExcerpt).not.toContain('```')
    expect(withoutExcerpt).toContain('批注意见：帮我精简结论段')
  })
})

describe('P3 Batch 1: Guardian progressive enable nudge', () => {
  it('triggers only after threshold unique manual approvals when Guardian is disabled', () => {
    const sid = 'sess-nudge-1'
    for (let i = 1; i < GUARDIAN_NUDGE_APPROVAL_THRESHOLD; i += 1) {
      recordManualPermissionApproval(sid, `req-${i}`)
      expect(
        shouldShowGuardianEnableNudge(sid, {
          guardianEnabled: false,
          allowFullAccess: true,
          hasGuardianReview: false
        })
      ).toBe(false)
    }
    // Duplicate pendingId is idempotent and must not bump count prematurely
    recordManualPermissionApproval(sid, 'req-1')
    expect(
      shouldShowGuardianEnableNudge(sid, {
        guardianEnabled: false,
        allowFullAccess: true,
        hasGuardianReview: false
      })
    ).toBe(false)

    recordManualPermissionApproval(sid, `req-${GUARDIAN_NUDGE_APPROVAL_THRESHOLD}`)
    expect(
      shouldShowGuardianEnableNudge(sid, {
        guardianEnabled: false,
        allowFullAccess: true,
        hasGuardianReview: false
      })
    ).toBe(true)

    // Suppressed when Guardian already enabled, full-access disallowed, or already Guardian-reviewed
    expect(
      shouldShowGuardianEnableNudge(sid, {
        guardianEnabled: true,
        allowFullAccess: true,
        hasGuardianReview: false
      })
    ).toBe(false)
    expect(
      shouldShowGuardianEnableNudge(sid, {
        guardianEnabled: false,
        allowFullAccess: false,
        hasGuardianReview: false
      })
    ).toBe(false)
    expect(
      shouldShowGuardianEnableNudge(sid, {
        guardianEnabled: false,
        allowFullAccess: true,
        hasGuardianReview: true
      })
    ).toBe(false)

    // Dismissing hides permanently
    dismissGuardianEnableNudge()
    expect(
      shouldShowGuardianEnableNudge(sid, {
        guardianEnabled: false,
        allowFullAccess: true,
        hasGuardianReview: false
      })
    ).toBe(false)
  })
})
