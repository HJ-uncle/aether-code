import { describe, expect, it, vi } from 'vitest'
import { ExtensionRegistry } from '../registry'
import { remoteRequestError } from '../../../../../main/engine/protocol'
import type { ExtensionRegistration } from '../types'

function registration(pluginId: string, revision = 1): ExtensionRegistration {
  return {
    identity: { pluginId, revision, hash: `sha256:${pluginId}-${revision}`, source: 1, instanceId: `${pluginId}-r${revision}` },
    contributes: {
      pages: [{ id: 'main', title: `${pluginId} Main`, kind: 'webview', entry: 'ui/main.html', tools: ['run'] }],
      commands: [{ id: 'open', title: 'Open', page: 'main' }],
      menus: [{ id: 'toolbar', title: `${pluginId} Action`, location: 'composer.toolbar', command: 'open', icon: 'sparkles' }],
    },
  }
}

describe('WP-03 ExtensionRegistry batching & page reference stability', () => {
  it('coalesces multiple registrations inside batch() into one subscriber notification', () => {
    const registry = new ExtensionRegistry()
    const listener = vi.fn()
    registry.subscribe(listener)

    registry.batch(() => {
      registry.register(registration('plugin-a'))
      registry.register(registration('plugin-b'))
      registry.register(registration('plugin-c'))
    })

    expect(listener).toHaveBeenCalledTimes(1)
    expect(registry.getSnapshot().pages).toHaveLength(3)
  })

  it('preserves exact ExtensionPage object reference for plugin A when plugin B changes', () => {
    const registry = new ExtensionRegistry()
    registry.register(registration('plugin-a', 1))
    const pageABefore = registry.getPage('plugin:plugin-a:main')
    expect(pageABefore).toBeDefined()

    // Register, update, and remove an unrelated plugin B
    registry.register(registration('plugin-b', 1))
    expect(registry.getPage('plugin:plugin-a:main')).toBe(pageABefore)

    registry.register(registration('plugin-b', 2))
    expect(registry.getPage('plugin:plugin-a:main')).toBe(pageABefore)

    registry.unregister('plugin-b')
    expect(registry.getPage('plugin:plugin-a:main')).toBe(pageABefore)

    // Updating plugin A itself produces a new page identity
    registry.register(registration('plugin-a', 2))
    expect(registry.getPage('plugin:plugin-a:main')).not.toBe(pageABefore)
  })

  it('exposes menu icon field in ExtensionSnapshot.menus', () => {
    const registry = new ExtensionRegistry()
    registry.register(registration('plugin-a', 1))
    expect(registry.getSnapshot().menus[0]).toMatchObject({
      id: 'plugin:plugin-a:toolbar',
      location: 'composer.toolbar',
      icon: 'sparkles',
    })
  })
})

describe('WP-03 & WP-05 remote protocol route allow-list', () => {
  it('allows lazy UI document GET and dev hot-reload events GET routes', () => {
    expect(remoteRequestError('remote', 'GET', '/plugins/runtime/apps/my-plugin/documents/main?revision=1')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/plugins/runtime/apps/my-plugin/documents/main?revision=1')).not.toBeNull()
    expect(remoteRequestError('remote', 'GET', '/plugins/dev/11111111-2222-3333-4444-555555555555/events')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/plugins/dev/11111111-2222-3333-4444-555555555555/events')).not.toBeNull()
  })
})
