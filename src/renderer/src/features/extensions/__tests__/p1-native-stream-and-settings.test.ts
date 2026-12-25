import { describe, expect, it } from 'vitest'
import { parseNativeDocument } from '../native-document'
import { parsePluginSettingsChange } from '@renderer/core/engine/plugin-catalogue-sync'
import { permissionBucketOf, permissionLabelOf } from '@renderer/features/plugins/plugin-permission-groups'

describe('P0 + P1 client plugin contracts', () => {
  it('parses native v2 stream action and streamMarkdown statusFrom/cancellable fields', () => {
    const doc = parseNativeDocument(JSON.stringify({
      version: 2,
      initialState: { md: '', status: { phase: 'idle' } },
      root: {
        type: 'stack',
        children: [
          {
            type: 'button',
            label: '生成',
            action: {
              stream: 'ai.run',
              args: { modelId: 'default', prompt: { $field: 'q' } },
              target: 'md',
              statusTarget: 'status',
              finalTarget: 'final',
              append: false,
            },
          },
          { type: 'input', bind: 'q', label: '问题' },
          { type: 'streamMarkdown', textFrom: 'md', statusFrom: 'status', cancellable: true, placeholder: '等待生成' },
        ],
      },
    }))
    expect(doc.version).toBe(2)
  })

  it('rejects native v2 stream action in onMount or with forbidden state paths', () => {
    expect(() => parseNativeDocument(JSON.stringify({
      version: 2,
      onMount: { stream: 'ai.run', target: 'md' },
      root: { type: 'text', text: 'hi' },
    }))).toThrow()

    expect(() => parseNativeDocument(JSON.stringify({
      version: 2,
      root: { type: 'button', label: 'bad', action: { stream: 'ai.run', target: '__proto__.x' } },
    }))).toThrow()
  })

  it('parses targeted plugin settings hot-reload frames without triggering full catalogue refresh', () => {
    expect(parsePluginSettingsChange({
      pluginCatalogueChange: {
        kind: 'plugin',
        action: 'settings',
        id: 'currency-converter',
        settingsVersion: 3,
        changedKeys: ['precision'],
        hotReload: true,
      },
    })).toEqual({
      pluginId: 'currency-converter',
      settingsVersion: 3,
      changedKeys: ['precision'],
      hotReload: true,
    })

    expect(parsePluginSettingsChange({
      pluginCatalogueChange: { kind: 'plugin', action: 'update', id: 'currency-converter' },
    })).toBeNull()
  })

  it('classifies engine.tools into ai-background high-risk bucket with readable label', () => {
    expect(permissionBucketOf('engine.tools')).toBe('ai-background')
    expect(permissionLabelOf('engine.tools').title).toContain('Agent')
  })
})
