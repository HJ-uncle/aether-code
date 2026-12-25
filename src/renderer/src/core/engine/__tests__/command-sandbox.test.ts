import { describe, expect, it } from 'vitest'
import type { CommandSandboxStatus } from '@shared/command-job'
import { sandboxBadgeInfo } from '../command-sandbox'

const active: CommandSandboxStatus = {
  requestedMode: 'read-only', effectiveMode: 'read-only', enforced: true, mechanism: 'windows-appcontainer',
  fsMode: 'read-only', networkIsolated: true
}

describe('command sandbox evidence', () => {
  it.each([
    ['none', true, '禁止联网'], ['proxy-only', true, '仅策略代理'], ['full', false, '网络未隔离'],
    ['full', true, '网络状态未知'], [undefined, true, '网络状态未知'], ['none', undefined, '网络状态未知'], ['proxy-only', false, '网络未隔离']
  ] as const)('shows %s with networkIsolated=%s', (networkMode, networkIsolated, expected) => {
    const badge = sandboxBadgeInfo({ ...active, networkMode, networkIsolated })!
    expect(badge.label).toContain(expected)
    expect(badge.title).toContain(expected)
    expect(badge.title).toContain('Windows AppContainer')
  })
  it('does not infer read-only from a restricted process or expose secrets in fallback diagnostics', () => {
    const restricted = sandboxBadgeInfo({ ...active, fsMode: undefined, effectiveMode: 'restricted' })!
    expect(restricted.label).toContain('文件限制未知')
    expect(restricted.warning).toBe(true)
    const fallback = sandboxBadgeInfo({ ...active, enforced: false, fallbackReason: 'denied: token=secret-value' })!
    expect(fallback.title).toContain('denied')
    expect(fallback.title).not.toContain('secret-value')
  })
  it('does not imply enforcement when a requested sandbox falls back or has not started', () => {
    const off = { ...active, enforced: false, effectiveMode: 'none', mechanism: 'none' } as const
    expect(sandboxBadgeInfo()).toBeUndefined()
    expect(sandboxBadgeInfo({ ...off, requestedMode: 'none' })).toBeUndefined()
    expect(sandboxBadgeInfo(off)?.label).toContain('未确认')
    const fallback = sandboxBadgeInfo({ ...off, fallbackReason: 'SANDBOX_UNAVAILABLE' })!
    expect(fallback.label).toContain('未生效')
    expect(fallback.title).toContain('SANDBOX_UNAVAILABLE')
    expect(fallback.warning).toBe(true)
    expect(sandboxBadgeInfo({ ...active, fsMode: 'workspace-write', networkMode: 'proxy-only' })?.label).toContain('工作区可写')
  })
})
