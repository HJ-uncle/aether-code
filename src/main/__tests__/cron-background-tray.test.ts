import { describe, expect, it } from 'vitest'
import { shouldKeepAliveInTray } from '../plugin-background'
import { remoteRequestError } from '../engine/protocol'

describe('Cron tray keep-alive & remote protocol routes', () => {
  it('keeps embedded engine alive in tray when Cron has enabled, active, or waiting schedules', () => {
    expect(shouldKeepAliveInTray({
      mode: 'embedded',
      pluginTaskCount: 0,
      cron: { schedulerRunning: true, enabledJobCount: 1, activeRunCount: 0, waitingRunCount: 0, unreadNotificationCount: 0 }
    })).toBe(true)

    expect(shouldKeepAliveInTray({
      mode: 'embedded',
      pluginTaskCount: 0,
      cron: { schedulerRunning: true, enabledJobCount: 0, activeRunCount: 1, waitingRunCount: 0, unreadNotificationCount: 0 }
    })).toBe(true)

    expect(shouldKeepAliveInTray({
      mode: 'embedded',
      pluginTaskCount: 0,
      cron: { schedulerRunning: true, enabledJobCount: 0, activeRunCount: 0, waitingRunCount: 1, unreadNotificationCount: 1 }
    })).toBe(true)

    expect(shouldKeepAliveInTray({
      mode: 'embedded',
      pluginTaskCount: 0,
      cron: { schedulerRunning: true, enabledJobCount: 0, activeRunCount: 0, waitingRunCount: 0, unreadNotificationCount: 5 }
    })).toBe(false)

    // Remote mode never stays in local tray solely for remote Cron schedules.
    expect(shouldKeepAliveInTray({
      mode: 'remote',
      pluginTaskCount: 0,
      cron: { schedulerRunning: true, enabledJobCount: 3, activeRunCount: 1, waitingRunCount: 0, unreadNotificationCount: 0 }
    })).toBe(false)

    // Plugin background tasks always keep tray alive regardless of Cron state.
    expect(shouldKeepAliveInTray({
      mode: 'remote',
      pluginTaskCount: 1,
      cron: null
    })).toBe(true)
  })

  it('allows GET /api/v1/cron/runtime/status and /api/v1/cron/events in remote protocol allow-list', () => {
    expect(remoteRequestError('remote', 'GET', '/api/v1/cron/runtime/status')).toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/cron/events')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/api/v1/cron/runtime/status')).not.toBeNull()
  })
})
