import { describe, expect, it } from 'vitest'
import { getSectionRequest, openAppSettings, resolveSettingsSection } from '../app-settings-navigation'
import { searchSettings } from '../settings-registry'
import type { CronCapabilities, CronConfigurationV2 } from '@shared/automation'
import type { AutomationJob } from '../../automations/automation-client'
import { automationWriteBody, createAutomationDraft, draftErrors } from '../../automations/automation-draft'

describe('settings section consolidation & backward compatibility', () => {
  it('maps all legacy section ids to consolidated sections and sub-tabs', () => {
    expect(resolveSettingsSection('files')).toEqual({ section: 'files-search', tab: 'files' })
    expect(resolveSettingsSection('search')).toEqual({ section: 'files-search', tab: 'search' })
    expect(resolveSettingsSection('knowledge')).toEqual({ section: 'knowledge-memory', tab: 'knowledge' })
    expect(resolveSettingsSection('memory')).toEqual({ section: 'knowledge-memory', tab: 'memory' })
    expect(resolveSettingsSection('codegraph')).toEqual({ section: 'knowledge-memory', tab: 'codegraph' })
    expect(resolveSettingsSection('mcp')).toEqual({ section: 'extensions', tab: 'mcp' })
    expect(resolveSettingsSection('skills')).toEqual({ section: 'extensions', tab: 'skills' })
    expect(resolveSettingsSection('conversation')).toEqual({ section: 'conversation' })
    expect(resolveSettingsSection('security')).toEqual({ section: 'security' })
  })

  it('publishes resolved section & tab through openAppSettings', () => {
    openAppSettings('codegraph')
    expect(getSectionRequest()).toMatchObject({ section: 'knowledge-memory', tab: 'codegraph' })

    openAppSettings('memory')
    expect(getSectionRequest()).toMatchObject({ section: 'knowledge-memory', tab: 'memory' })

    openAppSettings('skills')
    expect(getSectionRequest()).toMatchObject({ section: 'extensions', tab: 'skills' })
  })

  it('keeps legacy search aliases reachable in settings-registry', () => {
    const cases: Array<[string, string, string | undefined]> = [
      ['代码图', 'knowledge-memory', 'codegraph'],
      ['代码索引', 'knowledge-memory', 'codegraph'],
      ['长期记忆', 'knowledge-memory', 'memory'],
      ['知识库', 'knowledge-memory', 'knowledge'],
      ['Skill', 'extensions', 'skills'],
      ['MCP', 'extensions', 'mcp'],
      ['Guardian', 'security', undefined],
      ['源码变更保护', 'security', undefined],
      ['沙箱域名出网代理', 'security', undefined],
      ['并发', 'conversation', undefined],
      ['智能循环保护', 'conversation', undefined],
      ['显示会话用量', 'conversation', undefined],
      ['下一步建议', 'conversation', undefined],
      ['搜索排除', 'files-search', 'search'],
      ['文件排除', 'files-search', 'files']
    ]

    for (const [query, expectedSection, expectedSubTab] of cases) {
      const hits = searchSettings(query)
      expect(hits.some((item) => item.section === expectedSection && item.subTab === expectedSubTab)).toBe(true)
    }
  })

  it('preserves automation backend fields while using plain Chinese validation errors', () => {
    const capabilities: CronCapabilities = {
      version: 2, executionSupported: true, runHistory: true, ownedCancellation: true, persistentNotifications: true,
      overlapPolicy: 'skip', missedRunPolicy: 'skip', manualRun: false, authEnabledDispatch: false,
      schedules: ['once', 'interval', 'calendar', 'legacy'], targets: ['session', 'standalone', 'workspace'],
      notificationPolicies: ['all_runs', 'on_alert', 'silent']
    }
    const draft = createAutomationDraft({ capabilities })
    draft.target = 'session'
    draft.sessionId = ''
    expect(draftErrors(draft, capabilities).target).toBe('请选择要在其中运行的已有会话。')

    draft.target = 'workspace'
    draft.sourceSessionId = ''
    expect(draftErrors(draft, capabilities).target).toBe('请选择一个已绑定项目的会话。')

    draft.name = '每日巡检'
    draft.message = '检查依赖更新'
    draft.target = 'standalone'
    draft.agentId = 'builtin:developer'
    const body = automationWriteBody(draft, capabilities) as { agentId: string; configuration: CronConfigurationV2 }
    expect(body.agentId).toBe('builtin:developer')
    expect(body.configuration.toolProfile).toBe('general')
    expect(body.configuration.target.kind).toBe('standalone')
    expect(draft).not.toHaveProperty('toolProfile')
    const oldJob: AutomationJob = { id: 'legacy', name: draft.name, message: draft.message, enabled: true, revision: 7, createdAt: 0,
      configuration: { ...body.configuration, toolProfile: 'code' } }
    expect(createAutomationDraft({ job: oldJob, capabilities })).toMatchObject({ enabled: false, confirmToolMigration: false })
    expect(() => automationWriteBody(draft, capabilities, oldJob)).toThrow('工具范围')
    draft.confirmToolMigration = true
    expect(automationWriteBody(draft, capabilities, oldJob)).toMatchObject({ confirmToolMigration: true, enabled: false, expectedRevision: 7,
      agentId: 'builtin:developer', configuration: { toolProfile: 'general' } })
    draft.target = 'session'
    draft.sessionId = 'existing'
    expect(automationWriteBody(draft, capabilities)).not.toHaveProperty('agentId')
  })
})
