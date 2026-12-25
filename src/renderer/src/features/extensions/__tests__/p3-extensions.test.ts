import { describe, expect, it } from 'vitest'
import { remoteRequestError } from '../../../../../main/engine/protocol'
import { appendManagementPresentation } from '../../interactions/management-permission-presentation'
import type { PermissionPresentation } from '../../interactions/permission-presentation'
import { extensionsHubTabToPage, pageToExtensionsHubTab } from '../ExtensionsHub'
import { isPluginDeliveryCardData } from '../../plugins/PluginDeliveryCard'

describe('P3 frontend extension upgrades (WP-31 / WP-32 / WP-33 / WP-34)', () => {
  it('WP-31: formats plugin_deliver approval cards cleanly and validates PluginDeliveryCardData', () => {
    const presentation: PermissionPresentation = {
      kind: 'generic',
      title: '',
      confirmLabel: '',
      destructive: false,
      fields: [],
      sections: [],
    }
    const preview = {
      action: 'plugin_deliver',
      id: 'quick-board',
      name: '任务看板',
      version: '1.0.0',
      mode: 'enable',
      tools: ['list_items'],
      pages: [{ id: 'board', title: '看板', kind: 'native' }],
      requestedPermissions: ['settings.read'],
      tests: [{ name: 'smoke', tool: 'list_items' }],
    }
    const handled = appendManagementPresentation(presentation, {
      id: 'req-1',
      kind: 'permission',
      toolName: 'plugin_deliver',
      question: `生成并交付插件确认\n\n${JSON.stringify(preview, null, 2)}\n\n确认后执行以上操作。`,
      args: {},
    } as never)
    expect(handled).toBe(true)
    expect(presentation.title).toBe('生成并交付插件')
    expect(presentation.sections[0].label).toBe('插件交付信息')
    expect(presentation.sections[0].facts?.some(f => f.label === '插件名称' && String(f.value).includes('任务看板'))).toBe(true)
    expect(presentation.sections[0].facts?.some(f => f.label === '自动验收' && f.value === '1 个测试用例')).toBe(true)

    expect(isPluginDeliveryCardData({
      pluginId: 'quick-board',
      name: '任务看板',
      version: '1.0.0',
      description: 'desc',
      revision: 1,
      publishedRevision: 1,
      enabled: true,
      primaryPageId: 'board',
      primaryPageKind: 'native',
      tools: ['list_items'],
      rollback: { createdNew: true, previousRevision: null, previousPublishedRevision: null },
    })).toBe(true)
    expect(isPluginDeliveryCardData({ invalid: true })).toBe(false)
  })

  it('WP-32: preserves backward-compatible Page <-> ExtensionsHub tab mapping', () => {
    expect(pageToExtensionsHubTab('plugins')).toBe('plugins')
    expect(pageToExtensionsHubTab('mcp')).toBe('connectors')
    expect(pageToExtensionsHubTab('skills')).toBe('skills')
    expect(pageToExtensionsHubTab('agents')).toBe('agents')
    expect(pageToExtensionsHubTab('automations')).toBe('automations')

    expect(extensionsHubTabToPage('plugins')).toBe('plugins')
    expect(extensionsHubTabToPage('connectors')).toBe('mcp')
    expect(extensionsHubTabToPage('skills')).toBe('skills')
    expect(extensionsHubTabToPage('agents')).toBe('agents')
    expect(extensionsHubTabToPage('automations')).toBe('automations')
  })

  it('WP-31/33/34: allows P3 remote routes and rejects invalid HTTP methods', () => {
    expect(remoteRequestError('remote', 'POST', '/api/v1/plugins/my-plugin/rollback')).toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/plugins/my-plugin/rollback')).not.toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/plugins/my-plugin/connectors/linear/secret')).toBeNull()
    expect(remoteRequestError('remote', 'PUT', '/api/v1/plugins/my-plugin/connectors/linear/secret')).toBeNull()
    expect(remoteRequestError('remote', 'DELETE', '/api/v1/plugins/my-plugin/connectors/linear/secret')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/api/v1/plugins/my-plugin/connectors/linear/secret')).not.toBeNull()
    expect(remoteRequestError('remote', 'GET', '/api/v1/plugins/runtime/diagnostics')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/api/v1/plugins/my-plugin/diagnostics/reset')).toBeNull()
  })
})
