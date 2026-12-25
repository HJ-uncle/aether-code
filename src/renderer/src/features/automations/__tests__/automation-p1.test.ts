import { describe, expect, it } from 'vitest'
import type { CronCapabilities } from '@shared/automation'
import { automationWriteBody, createAutomationDraft } from '../automation-draft'
import { validateAutomationCapabilities, validateAutomationRun } from '../automation-response'

const p1Capabilities: CronCapabilities = {
  version: 2,
  executionSupported: true,
  schedules: ['once', 'interval', 'calendar', 'legacy'],
  targets: ['session', 'standalone', 'workspace'],
  notificationPolicies: ['all_runs', 'on_alert', 'silent'],
  overlapPolicy: 'skip',
  missedRunPolicy: 'skip',
  missedRunPolicies: ['skip', 'coalesce'],
  manualRun: true,
  authEnabledDispatch: false,
  runHistory: true,
  ownedCancellation: true,
  persistentNotifications: true,
  workspacePathTarget: true,
  maxConcurrency: 3,
  jobMemory: true,
  worktreeIsolation: true,
  autoArchive: true
}

describe('P1 client automation contract & draft serialization', () => {
  it('validates P1 capabilities and P1 run fields (worktree + archive + coalescedFrom)', () => {
    expect(validateAutomationCapabilities(p1Capabilities).worktreeIsolation).toBe(true)
    const run = validateAutomationRun({
      id: 'run-1',
      tenantId: 'default',
      jobId: 'job-1',
      jobRevision: 1,
      scheduleRevision: 1,
      scheduledAt: 1700000000000,
      triggerKind: 'scheduled',
      status: 'succeeded',
      sessionId: 'sess-1',
      rootRunId: 'root-1',
      worktreePath: '/tmp/wt/run-1',
      worktreeBranch: 'aether/auto/job1-run1',
      worktreeState: 'retained_dirty',
      archivedAt: 1700000060000,
      archivedReason: 'manual',
      reviewState: 'archived',
      snapshot: {
        name: 'Code check',
        message: 'Run tests',
        coalescedFrom: 1699996400000,
        worktreeDiffSummary: '2 个文件有未提交变更',
        configuration: {
          version: 2,
          schedule: { kind: 'calendar', localTime: '09:00', timeZone: 'Asia/Shanghai' },
          target: { kind: 'workspace', workspacePath: '/repo', isolation: 'worktree', baseRef: 'main' },
          notificationPolicy: 'on_alert',
          missedRunPolicy: 'coalesce',
          autoArchive: true,
          toolProfile: 'general'
        }
      }
    })
    expect(run.worktreeBranch).toBe('aether/auto/job1-run1')
    expect(run.archivedReason).toBe('manual')
  })

  it('serializes missedRunPolicy, worktree isolation, baseRef, and autoArchive cleanly and suppresses autoArchive for session targets', () => {
    const draft = createAutomationDraft({ capabilities: p1Capabilities, workspacePath: 'D:\\repo' })
    draft.name = 'Nightly lint'
    draft.message = 'Fix lint warnings'
    draft.target = 'workspace'
    draft.workspacePath = 'D:\\repo'
    draft.workspaceIsolation = 'worktree'
    draft.workspaceBaseRef = 'main'
    draft.missedRunPolicy = 'coalesce'
    draft.autoArchive = true

    const body = automationWriteBody(draft, p1Capabilities) as { configuration: Record<string, unknown> }
    expect(body.configuration.missedRunPolicy).toBe('coalesce')
    expect(body.configuration.autoArchive).toBe(true)
    expect(body.configuration.target).toEqual({
      kind: 'workspace',
      workspacePath: 'D:\\repo',
      isolation: 'worktree',
      baseRef: 'main'
    })

    // Reused session targets must never send autoArchive=true.
    draft.target = 'session'
    draft.sessionId = 'sess-main'
    const sessionBody = automationWriteBody(draft, p1Capabilities) as { configuration: Record<string, unknown> }
    expect(sessionBody.configuration.autoArchive).toBeUndefined()
  })
})
