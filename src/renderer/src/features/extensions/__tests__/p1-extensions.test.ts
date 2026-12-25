import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineRequestError } from '@renderer/core/engine/client'
import * as pluginsApi from '@renderer/core/engine/plugins'
import {
  clearJitConsentStateForTests,
  getActiveJitConsent,
  resolveActiveJitConsent,
  withPluginJitConsent,
} from '../jit-consent'
import { extensionWebviewDocument } from '../webview-document'
import {
  MAX_ALIVE_WEBVIEWS,
  clearWebviewPool,
  getWebviewPoolSnapshot,
  touchPooledWebview,
  webviewPoolKey,
} from '../webview-pool'
import { defaultImportPermissions, groupCapabilitiesByRisk } from '../../plugins/plugin-permission-groups'
import type { ExtensionPage } from '../types'

function makePage(id: string, scope: 'global' | 'session' = 'global'): ExtensionPage {
  return {
    id: `plugin:${id}:main`,
    localId: 'main',
    title: `Plugin ${id}`,
    scope,
    identity: {
      pluginId: id,
      revision: 1,
      hash: `hash-${id}`,
      source: 1,
      instanceId: `1:${id}:1:hash-${id}`,
    },
    declaration: {
      id: 'main',
      title: `Plugin ${id}`,
      kind: 'webview',
      entry: 'ui/main.html',
      tools: ['run'],
    },
  }
}

describe('P1 frontend extension upgrades (WP-11 / WP-12 / WP-14)', () => {
  beforeEach(() => {
    clearJitConsentStateForTests()
    clearWebviewPool()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearJitConsentStateForTests()
    clearWebviewPool()
  })

  it('WP-11: groups capabilities into 4 risk buckets and only pre-checks low-read & ui-interaction', () => {
    const requested = ['workspace.read', 'ui.notifications', 'workspace.write', 'ai.run', 'background.run']
    expect(defaultImportPermissions(requested)).toEqual(['workspace.read', 'ui.notifications'])
    const groups = groupCapabilitiesByRisk(requested)
    expect(groups.map(g => g.bucket.id)).toEqual(['low-read', 'ui-interaction', 'data-write', 'ai-background'])
  })

  it('WP-12: coalesces concurrent JIT prompts, enforces session deny cooldown, and never prompts undeclared capabilities', async () => {
    const undeclaredError = new EngineRequestError({
      code: 403,
      message: 'undeclared',
      data: {
        errorCode: 'PLUGIN_CAPABILITY_UNDECLARED',
        details: { pluginId: 'demo', revision: 1, capability: 'workspace.write', declared: false },
      },
    })
    await expect(
      withPluginJitConsent(() => Promise.reject(undeclaredError), {
        pluginId: 'demo',
        pluginName: 'Demo',
        revision: 1,
        sessionId: 's1',
      }),
    ).rejects.toThrow('undeclared')
    expect(getActiveJitConsent()).toBeNull()

    // Concurrent calls missing the same declared capability should open only 1 prompt and retry once after session grant
    const grantSpy = vi.spyOn(pluginsApi, 'grantPluginSessionPermission').mockResolvedValue(undefined)
    let granted = false
    const makeAction = () =>
      vi.fn(async () => {
        if (!granted) {
          throw new EngineRequestError({
            code: 403,
            message: 'missing permission',
            data: {
              errorCode: 'PLUGIN_PERMISSION',
              details: { pluginId: 'demo', revision: 1, capability: 'workspace.read', declared: true },
            },
          })
        }
        return 'ok'
      })

    const action1 = makeAction()
    const action2 = makeAction()
    const p1 = withPluginJitConsent(action1, { pluginId: 'demo', pluginName: 'Demo', revision: 1, sessionId: 's1' })
    const p2 = withPluginJitConsent(action2, { pluginId: 'demo', pluginName: 'Demo', revision: 1, sessionId: 's1' })

    await Promise.resolve()
    const active = getActiveJitConsent()
    expect(active).not.toBeNull()
    expect(active?.capability).toBe('workspace.read')

    granted = true
    resolveActiveJitConsent(active!.id, 'session')
    expect(await Promise.all([p1, p2])).toEqual(['ok', 'ok'])
    expect(grantSpy).toHaveBeenCalledWith('demo', 1, 's1', 'workspace.read')
    expect(action1).toHaveBeenCalledTimes(2)
    expect(action2).toHaveBeenCalledTimes(2)

    // Denial triggers session cooldown so repeated calls immediately fail without reopening modal
    const denyErr = new EngineRequestError({
      code: 403,
      message: 'missing ai.run',
      data: {
        errorCode: 'PLUGIN_PERMISSION',
        details: { pluginId: 'demo', revision: 1, capability: 'ai.run', declared: true },
      },
    })
    const denyP = withPluginJitConsent(() => Promise.reject(denyErr), {
      pluginId: 'demo',
      pluginName: 'Demo',
      revision: 1,
      sessionId: 's1',
    })
    await Promise.resolve()
    const denyReq = getActiveJitConsent()
    expect(denyReq?.capability).toBe('ai.run')
    resolveActiveJitConsent(denyReq!.id, 'deny')
    await expect(denyP).rejects.toThrow(/已拒绝/)

    // Second attempt in same session skips modal immediately
    await expect(
      withPluginJitConsent(() => Promise.reject(denyErr), {
        pluginId: 'demo',
        pluginName: 'Demo',
        revision: 1,
        sessionId: 's1',
      }),
    ).rejects.toThrow(/已拒绝/)
    expect(getActiveJitConsent()).toBeNull()
  })

  it('WP-14: pre-injects initial theme tokens into <head> safely and enforces 4-entry LRU keep-alive pool', () => {
    const html = extensionWebviewDocument('<main>Hello</main>', 'chan-1', {
      appearance: 'dark',
      tokens: {
        '--bg-surface': '#18181b',
        '--fg': '#f4f4f5',
        '--accent': 'red; } body { display:none', // malicious injection must be dropped
      },
    })
    expect(html).toContain('<html data-appearance="dark">')
    expect(html).toContain('<style id="aether-host-theme">:root{color-scheme:dark;--bg-surface:#18181b;--fg:#f4f4f5}</style>')
    expect(html).not.toContain('display:none')

    // Global page key does not depend on sessionId; session page key does
    const globalPage = makePage('g1', 'global')
    const sessionPage = makePage('s1', 'session')
    expect(webviewPoolKey(globalPage, 'sess-a')).toBe(webviewPoolKey(globalPage, 'sess-b'))
    expect(webviewPoolKey(sessionPage, 'sess-a')).not.toBe(webviewPoolKey(sessionPage, 'sess-b'))

    // Touch 5 distinct pages -> oldest evicted, pool capped at MAX_ALIVE_WEBVIEWS (4)
    const ctx = { sessionId: 'sess-a', workspacePath: '/tmp', engineReady: true }
    for (let i = 1; i <= MAX_ALIVE_WEBVIEWS + 1; i++) {
      touchPooledWebview(makePage(`p${i}`, 'global'), ctx)
    }
    const snap = getWebviewPoolSnapshot()
    expect(snap).toHaveLength(MAX_ALIVE_WEBVIEWS)
    expect(snap.map(e => e.page.identity.pluginId)).toEqual(['p2', 'p3', 'p4', 'p5'])
  })
})
