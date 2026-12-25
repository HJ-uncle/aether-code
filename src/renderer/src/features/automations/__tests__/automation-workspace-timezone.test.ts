import { describe, expect, it } from 'vitest'
import {
  automationWriteBody,
  createAutomationDraft,
  formatDateTimeInputInZone,
  parseDateTimeInputInZone
} from '../automation-draft'
import { isAutomationConfiguration } from '../automation-response'
import type { CronCapabilities } from '@shared/automation'

const capabilities: CronCapabilities = {
  version: 2,
  executionSupported: true,
  schedules: ['once', 'interval', 'calendar', 'legacy'],
  targets: ['session', 'standalone', 'workspace'],
  notificationPolicies: ['all_runs', 'on_alert', 'silent'],
  overlapPolicy: 'skip',
  missedRunPolicy: 'skip',
  manualRun: true,
  authEnabledDispatch: false,
  runHistory: true,
  ownedCancellation: true,
  persistentNotifications: true,
  workspacePathTarget: true
}

describe('Automation Batch 2: workspacePath target and cross-timezone once input', () => {
  it('serializes direct workspacePath target and preserves legacy sourceSessionId editing', () => {
    const draft = createAutomationDraft({ capabilities, workspacePath: 'D:\\dev\\demo' })
    draft.name = 'Project Check'
    draft.message = 'Run tests'
    draft.target = 'workspace'
    expect(draft.workspaceMode).toBe('path')
    expect(draft.workspacePath).toBe('D:\\dev\\demo')

    const body = automationWriteBody(draft, capabilities) as { configuration: { target: unknown } }
    expect(body.configuration.target).toEqual({ kind: 'workspace', workspacePath: 'D:\\dev\\demo' })
    expect(isAutomationConfiguration(body.configuration)).toBe(true)

    expect(isAutomationConfiguration({
      ...body.configuration,
      target: { kind: 'workspace', workspacePath: 'D:\\dev\\demo', sourceSessionId: 's1' }
    })).toBe(false)

    const legacyDraft = createAutomationDraft({
      capabilities,
      job: {
        id: 'j1',
        name: 'Legacy',
        message: 'Check',
        enabled: true,
        createdAt: 1000,
        revision: 1,
        configuration: {
          version: 2,
          schedule: { kind: 'calendar', localTime: '09:00', timeZone: 'Asia/Shanghai' },
          target: { kind: 'workspace', sourceSessionId: 'sess-legacy' },
          notificationPolicy: 'all_runs',
          toolProfile: 'general'
        }
      }
    })
    expect(legacyDraft.workspaceMode).toBe('session')
    expect(legacyDraft.sourceSessionId).toBe('sess-legacy')
  })

  it('formats and parses datetime-local accurately across non-local IANA time zones', () => {
    const utcEpoch = Date.UTC(2026, 6, 15, 13, 30) // 2026-07-15 13:30 UTC
    expect(formatDateTimeInputInZone(utcEpoch, 'UTC')).toBe('2026-07-15T13:30')
    expect(formatDateTimeInputInZone(utcEpoch, 'Asia/Shanghai')).toBe('2026-07-15T21:30')
    expect(formatDateTimeInputInZone(utcEpoch, 'America/New_York')).toBe('2026-07-15T09:30')

    expect(parseDateTimeInputInZone('2026-07-15T13:30', 'UTC')).toBe(utcEpoch)
    expect(parseDateTimeInputInZone('2026-07-15T21:30', 'Asia/Shanghai')).toBe(utcEpoch)
    expect(parseDateTimeInputInZone('2026-07-15T09:30', 'America/New_York')).toBe(utcEpoch)
  })
})
