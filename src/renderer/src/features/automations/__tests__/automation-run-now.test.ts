import { describe, expect, it } from 'vitest'
import { validateAutomationCapabilities, validateAutomationRun } from '../automation-response'
import { remoteRequestError } from '../../../../../main/engine/protocol'

describe('Automation Batch 1: Run Now and relaxed capability validation', () => {
  it('accepts both legacy manualRun=false and upgraded manualRun=true capabilities', () => {
    const base = {
      version: 2,
      executionSupported: true,
      schedules: ['once', 'interval', 'calendar', 'legacy'],
      targets: ['session', 'standalone', 'workspace'],
      notificationPolicies: ['all_runs', 'on_alert', 'silent'],
      overlapPolicy: 'skip',
      missedRunPolicy: 'skip',
      authEnabledDispatch: false,
      runHistory: true,
      ownedCancellation: true,
      persistentNotifications: true
    }
    expect(validateAutomationCapabilities({ ...base, manualRun: false }).manualRun).toBe(false)
    expect(validateAutomationCapabilities({ ...base, manualRun: true }).manualRun).toBe(true)
    expect(validateAutomationCapabilities({ ...base, manualRun: true, overlapPolicy: 'queue', missedRunPolicy: 'coalesce' })).toMatchObject({
      manualRun: true,
      overlapPolicy: 'queue',
      missedRunPolicy: 'coalesce'
    })
  })

  it('validates runs with optional triggerKind=manual or scheduled', () => {
    const runBase = {
      id: 'run-1',
      tenantId: 'default',
      jobId: 'job-1',
      jobRevision: 1,
      scheduleRevision: 1,
      scheduledAt: Date.now(),
      status: 'running',
      sessionId: 'sess-1',
      snapshot: {
        name: 'Daily check',
        message: 'Check status',
        configuration: {
          version: 2,
          schedule: { kind: 'interval', everyMinutes: 15, anchorAt: 60000 },
          target: { kind: 'standalone' },
          notificationPolicy: 'all_runs',
          toolProfile: 'general'
        }
      }
    }
    expect(validateAutomationRun(runBase).triggerKind).toBeUndefined()
    expect(validateAutomationRun({ ...runBase, triggerKind: 'manual' }).triggerKind).toBe('manual')
    expect(validateAutomationRun({ ...runBase, triggerKind: 'scheduled' }).triggerKind).toBe('scheduled')
    expect(() => validateAutomationRun({ ...runBase, triggerKind: 'unknown' })).toThrow()
  })

  it('allows POST /api/v1/cron/:id/run in remote engine protocol allow-list', () => {
    expect(remoteRequestError('remote', 'POST', '/api/v1/cron/job-123/run')).toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/cron/job-123/run')).not.toBeNull()
  })
})
