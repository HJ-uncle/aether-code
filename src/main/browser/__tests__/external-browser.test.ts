import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const fakeSession = {
    clearStorageData: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
    clearAuthCache: vi.fn(async () => undefined)
  }
  return {
    app: {
      getPath: vi.fn(() => tmpdir()),
      isReady: vi.fn(() => true)
    },
    protocol: {
      registerSchemesAsPrivileged: vi.fn()
    },
    session: {
      fromPartition: vi.fn(() => fakeSession)
    },
    BrowserWindow: class {},
    WebContentsView: class {},
    nativeImage: {
      createFromBuffer: vi.fn()
    }
  }
})

import { DEFAULT_BROWSER_SETTINGS, type BrowserSettings } from '../../../shared/browser'
import { CdpClient, probeCdpEndpoint } from '../cdp-client'
import { ExternalBrowserBackend } from '../external-backend'
import {
  buildChrome136LaunchCommand,
  detectInstalledExternalBrowsers,
  getExternalProfileDir,
  parseDevToolsActivePort,
  readDevToolsActivePort
} from '../external-chrome'
import { BrowserService } from '../service'
import { BrowserSettingsStore } from '../settings'
import {
  ExternalBrowserError,
  isAllowedExternalPageUrl,
  sanitizeStoredBrowserSettings,
  validateLoopbackCdpUrl
} from '../validation'

interface MockTarget {
  targetId: string
  type: string
  title: string
  url: string
}

interface MockCdpServerHandle {
  port: number
  httpUrl: string
  wsUrl: string
  receivedMethods: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }>
  targets: MockTarget[]
  sendEvent: (event: { method: string; params?: Record<string, unknown>; sessionId?: string }) => void
  setDelayMethod: (method: string, delayMs: number) => void
  close: () => Promise<void>
}

async function startMockCdpServer(options?: {
  versionHandler?: (req: IncomingMessage, res: ServerResponse, port: number) => void
  initialTargets?: MockTarget[]
}): Promise<MockCdpServerHandle> {
  const receivedMethods: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = []
  const targets: MockTarget[] = options?.initialTargets
    ? options.initialTargets.map((item) => ({ ...item }))
    : [
        { targetId: 'target-user-1', type: 'page', title: 'Personal Bank', url: 'https://bank.example.com/account' },
        { targetId: 'target-chrome', type: 'page', title: 'Settings', url: 'chrome://settings' },
        { targetId: 'target-edge', type: 'page', title: 'Edge Flags', url: 'edge://flags' },
        { targetId: 'target-ext', type: 'page', title: 'Ext', url: 'chrome-extension://abcdef123456/popup.html' },
        { targetId: 'target-file', type: 'page', title: 'Secret File', url: 'file:///C:/Users/me/secret.txt' },
        { targetId: 'target-devtools', type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html' }
      ]
  const delays = new Map<string, number>()
  const sockets = new Set<WebSocket>()
  let nextSessionCounter = 1
  let nextTargetCounter = 100
  const sessionToTarget = new Map<string, string>()

  const server: Server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port
    if (req.url === '/json/version') {
      if (options?.versionHandler) {
        options.versionHandler(req, res, port)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          Browser: 'Chrome/136.0.7103.48',
          'Protocol-Version': '1.3',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock-guid`
        })
      )
      return
    }
    res.writeHead(404)
    res.end('Not Found')
  })

  const wss = new WebSocketServer({ server, path: '/devtools/browser/mock-guid' })
  wss.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      receivedMethods.push({
        method: msg.method,
        ...(msg.params ? { params: msg.params } : {}),
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {})
      })

      const reply = (): void => {
        if (socket.readyState !== socket.OPEN) return
        let result: Record<string, unknown> = {}

        if (msg.method === 'Target.getTargets') {
          result = { targetInfos: targets.map((t) => ({ ...t })) }
        } else if (msg.method === 'Target.createTarget') {
          const id = `target-owned-${nextTargetCounter++}`
          const url = String(msg.params?.url ?? 'https://example.com')
          targets.push({ targetId: id, type: 'page', title: 'New Owned Page', url })
          result = { targetId: id }
        } else if (msg.method === 'Target.attachToTarget') {
          const targetId = String(msg.params?.targetId ?? '')
          const sessionId = `session-${nextSessionCounter++}-${targetId}`
          sessionToTarget.set(sessionId, targetId)
          result = { sessionId }
        } else if (msg.method === 'Target.detachFromTarget') {
          const sessionId = String(msg.params?.sessionId ?? '')
          sessionToTarget.delete(sessionId)
          result = {}
        } else if (msg.method === 'Target.closeTarget') {
          const targetId = String(msg.params?.targetId ?? '')
          const idx = targets.findIndex((t) => t.targetId === targetId)
          if (idx !== -1) targets.splice(idx, 1)
          result = { success: idx !== -1 }
        } else if (msg.method === 'Page.navigate') {
          const targetId = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined
          const target = targets.find((t) => t.targetId === targetId)
          if (target && typeof msg.params?.url === 'string') {
            target.url = msg.params.url
          }
          result = { frameId: 'main-frame' }
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '')
          const targetId = msg.sessionId ? sessionToTarget.get(msg.sessionId) : undefined
          const target = targets.find((t) => t.targetId === targetId)
          if (expr === 'document.readyState') {
            result = { result: { type: 'string', value: 'complete' } }
          } else if (expr.includes('__SESSION_PROBE__')) {
            result = { result: { type: 'object', value: { sessionId: msg.sessionId, targetId } } }
          } else {
            result = {
              result: {
                type: 'object',
                value: {
                  url: target?.url ?? 'https://example.com',
                  title: target?.title ?? 'Mock Page',
                  text: `Hello from ${targetId ?? 'unknown'}`,
                  elements: [],
                  truncated: false,
                  viewport: { width: 1280, height: 800, deviceScaleFactor: 1, scrollX: 0, scrollY: 0 }
                }
              }
            }
          }
        }

        socket.send(JSON.stringify({ id: msg.id, result }))
      }

      const delayMs = delays.get(msg.method) ?? 0
      if (delayMs > 0) {
        setTimeout(reply, delayMs)
      } else {
        reply()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port

  return {
    port,
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock-guid`,
    receivedMethods,
    targets,
    sendEvent: (event) => {
      const payload = JSON.stringify(event)
      for (const s of sockets) {
        if (s.readyState === s.OPEN) s.send(payload)
      }
    },
    setDelayMethod: (method, delayMs) => {
      delays.set(method, delayMs)
    },
    close: async () => {
      for (const s of sockets) {
        try { s.close() } catch { /* ignore */ }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

const activeServers: MockCdpServerHandle[] = []
const tempDirs: string[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const handle = activeServers.pop()!
    await handle.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aether-ext-browser-test-'))
  tempDirs.push(dir)
  return dir
}

describe('validateLoopbackCdpUrl SSRF matrix', () => {
  it('accepts valid loopback HTTP and WS endpoints on ports 1024..65535', () => {
    expect(validateLoopbackCdpUrl('http://127.0.0.1:9222')).toMatchObject({
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: 9222,
      origin: 'http://127.0.0.1:9222'
    })
    expect(validateLoopbackCdpUrl('http://localhost:9222/')).toMatchObject({
      protocol: 'http:',
      hostname: 'localhost',
      port: 9222,
      origin: 'http://localhost:9222'
    })
    expect(validateLoopbackCdpUrl('http://[::1]:9222')).toMatchObject({
      protocol: 'http:',
      hostname: '[::1]',
      port: 9222
    })
    expect(validateLoopbackCdpUrl('ws://127.0.0.1:1024/devtools/browser/abc')).toMatchObject({
      protocol: 'ws:',
      hostname: '127.0.0.1',
      port: 1024
    })
    expect(validateLoopbackCdpUrl('ws://[::1]:65535/devtools/browser/xyz')).toMatchObject({
      protocol: 'ws:',
      port: 65535
    })
  })

  it.each([
    ['wildcard 0.0.0.0', 'http://0.0.0.0:9222'],
    ['non-127.0.0.1 loopback', 'http://127.0.0.2:9222'],
    ['LAN 192.168.x.x', 'http://192.168.1.10:9222'],
    ['LAN 10.x.x.x', 'http://10.0.0.5:9222'],
    ['LAN 172.16.x.x', 'http://172.16.0.1:9222'],
    ['cloud metadata IP', 'http://169.254.169.254:9222'],
    ['remote domain', 'http://example.com:9222'],
    ['spoofed localhost domain', 'http://localhost.evil.com:9222'],
    ['obfuscated IPv4 short form', 'http://127.1:9222'],
    ['obfuscated IPv4 decimal', 'http://2130706433:9222'],
    ['obfuscated IPv4 hex', 'http://0x7f000001:9222'],
    ['embedded credentials user:pass', 'http://user:pass@127.0.0.1:9222'],
    ['embedded username only', 'http://admin@localhost:9222'],
    ['ws embedded credentials', 'ws://u:p@127.0.0.1:9222/devtools/browser/1'],
    ['privileged port 80', 'http://127.0.0.1:80'],
    ['privileged port 22', 'http://127.0.0.1:22'],
    ['privileged port 1023', 'http://127.0.0.1:1023'],
    ['port 0', 'http://127.0.0.1:0'],
    ['port > 65535', 'http://127.0.0.1:65536'],
    ['missing port', 'http://127.0.0.1'],
    ['https protocol', 'https://127.0.0.1:9222'],
    ['wss protocol', 'wss://127.0.0.1:9222/devtools/browser/1'],
    ['file protocol', 'file:///etc/passwd'],
    ['ftp protocol', 'ftp://127.0.0.1:9222'],
    ['javascript protocol', 'javascript:alert(1)'],
    ['URL fragment', 'http://127.0.0.1:9222/#frag'],
    ['empty string', '']
  ])('rejects %s (%s)', (_label, badUrl) => {
    try {
      validateLoopbackCdpUrl(badUrl)
      expect.unreachable(`Expected SSRF URL to be rejected: ${badUrl}`)
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalBrowserError)
      expect((error as ExternalBrowserError).code).toBe('EXTERNAL_CDP_INVALID_URL')
    }
  })

  it('allows only http/https in isAllowedExternalPageUrl', () => {
    expect(isAllowedExternalPageUrl('https://github.com/aether')).toBe(true)
    expect(isAllowedExternalPageUrl('http://localhost:3000/app')).toBe(true)
    expect(isAllowedExternalPageUrl('chrome://settings')).toBe(false)
    expect(isAllowedExternalPageUrl('edge://flags')).toBe(false)
    expect(isAllowedExternalPageUrl('chrome-extension://abcdef/index.html')).toBe(false)
    expect(isAllowedExternalPageUrl('file:///C:/secret.txt')).toBe(false)
    expect(isAllowedExternalPageUrl('devtools://devtools/bundled/inspector.html')).toBe(false)
    expect(isAllowedExternalPageUrl('about:blank')).toBe(false)
  })
})

describe('Legacy 5-field browser-settings.json backward compatibility', () => {
  it('reads legacy 5-field JSON file and fills new external fields with safe defaults', () => {
    const dir = makeTempDir()
    const legacySettings = {
      homeUrl: 'http://localhost:5173',
      zoomFactor: 1.25,
      persistSession: false,
      aiEnabled: true,
      defaultViewport: { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 }
    }
    writeFileSync(join(dir, 'browser-settings.json'), JSON.stringify(legacySettings, null, 2), 'utf8')

    const store = new BrowserSettingsStore(dir)
    const loaded = store.get()
    expect(loaded).toEqual({
      ...legacySettings,
      homeUrl: 'http://localhost:5173/',
      connectionMode: 'builtin',
      externalChannel: 'auto',
      cdpUrl: 'http://127.0.0.1:9222',
      externalAutoAttachExistingTabs: false
    })

    // Updating to a valid external mode persists cleanly.
    const updated = store.update({
      connectionMode: 'external-cdp',
      externalChannel: 'chrome',
      cdpUrl: 'http://localhost:9333',
      externalAutoAttachExistingTabs: true
    })
    expect(updated.connectionMode).toBe('external-cdp')
    expect(updated.cdpUrl).toBe('http://localhost:9333')
    expect(updated.externalAutoAttachExistingTabs).toBe(true)

    // Re-reading from disk preserves all fields.
    const reloaded = new BrowserSettingsStore(dir).get()
    expect(reloaded).toEqual(updated)

    // Updating with non-loopback CDP URL throws EXTERNAL_CDP_INVALID_URL.
    expect(() => store.update({ cdpUrl: 'http://192.168.1.2:9222' })).toThrow(ExternalBrowserError)
  })

  it('falls back per-field when a persisted new field is corrupted while preserving valid legacy fields', () => {
    const result = sanitizeStoredBrowserSettings(DEFAULT_BROWSER_SETTINGS, {
      homeUrl: 'https://example.com',
      zoomFactor: 1.5,
      persistSession: true,
      aiEnabled: false,
      defaultViewport: null,
      connectionMode: 'invalid-mode',
      cdpUrl: 'http://evil.com:9222'
    })
    expect(result.homeUrl).toBe('https://example.com/')
    expect(result.zoomFactor).toBe(1.5)
    expect(result.aiEnabled).toBe(false)
    expect(result.connectionMode).toBe('builtin')
    expect(result.cdpUrl).toBe('http://127.0.0.1:9222')
  })
})

describe('CdpClient + Mock HTTP/WS CDP Server', () => {
  it('blocks HTTP redirects on /json/version', async () => {
    const mock = await startMockCdpServer({
      versionHandler: (_req, res, port) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/other` })
        res.end()
      }
    })
    activeServers.push(mock)

    await expect(probeCdpEndpoint(mock.httpUrl)).rejects.toMatchObject({
      code: 'EXTERNAL_BROWSER_UNREACHABLE'
    })
  })

  it('re-validates server-supplied webSocketDebuggerUrl against loopback SSRF rules', async () => {
    const maliciousWsUrls = [
      'ws://evil.example.com:9222/devtools/browser/1',
      'ws://192.168.1.50:9222/devtools/browser/1',
      'ws://user:pass@127.0.0.1:9222/devtools/browser/1',
      'ws://127.0.0.1:80/devtools/browser/1',
      'wss://127.0.0.1:9222/devtools/browser/1'
    ]
    for (const badWsUrl of maliciousWsUrls) {
      const mock = await startMockCdpServer({
        versionHandler: (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ Browser: 'Fake/1.0', webSocketDebuggerUrl: badWsUrl }))
        }
      })
      activeServers.push(mock)

      await expect(probeCdpEndpoint(mock.httpUrl)).rejects.toMatchObject({
        code: 'EXTERNAL_CDP_INVALID_URL'
      })
    }
  })

  it('routes multi-target sessionId commands & events independently, supports AbortSignal, and never sends Browser.close on disconnect', async () => {
    const mock = await startMockCdpServer({
      initialTargets: [
        { targetId: 't1', type: 'page', title: 'Tab 1', url: 'https://one.example.com' },
        { targetId: 't2', type: 'page', title: 'Tab 2', url: 'https://two.example.com' }
      ]
    })
    activeServers.push(mock)

    const probe = await probeCdpEndpoint(mock.httpUrl)
    expect(probe.browser).toBe('Chrome/136.0.7103.48')

    const client = await CdpClient.connect(probe.wsUrl)
    const s1 = await client.attachToTarget('t1')
    const s2 = await client.attachToTarget('t2')

    const s1Events: string[] = []
    const s2Events: string[] = []
    client.onSessionEvent(s1, (method) => s1Events.push(method))
    client.onSessionEvent(s2, (method) => s2Events.push(method))

    const [r1, r2] = await Promise.all([
      client.send<{ result: { value: { sessionId: string; targetId: string } } }>(
        'Runtime.evaluate',
        { expression: '__SESSION_PROBE__' },
        { sessionId: s1 }
      ),
      client.send<{ result: { value: { sessionId: string; targetId: string } } }>(
        'Runtime.evaluate',
        { expression: '__SESSION_PROBE__' },
        { sessionId: s2 }
      )
    ])
    expect(r1.result.value).toEqual({ sessionId: s1, targetId: 't1' })
    expect(r2.result.value).toEqual({ sessionId: s2, targetId: 't2' })

    // Emit session-scoped events and verify strict session isolation.
    mock.sendEvent({ method: 'Runtime.consoleAPICalled', sessionId: s1, params: { type: 'log', args: [] } })
    mock.sendEvent({ method: 'Page.loadEventFired', sessionId: s2, params: {} })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(s1Events).toEqual(['Runtime.consoleAPICalled'])
    expect(s2Events).toEqual(['Page.loadEventFired'])

    // Verify AbortSignal cancels an in-flight CDP command promptly.
    mock.setDelayMethod('Runtime.evaluate', 1500)
    const ac = new AbortController()
    const pending = client.send('Runtime.evaluate', { expression: 'slow()' }, { sessionId: s1, signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    mock.setDelayMethod('Runtime.evaluate', 0)

    // Disconnect must ONLY detach sessions + close WS, NEVER send Browser.close!
    await client.disconnect()
    expect(client.isOpen()).toBe(false)

    const methodNames = mock.receivedMethods.map((item) => item.method)
    expect(methodNames).toContain('Target.detachFromTarget')
    expect(methodNames).not.toContain('Browser.close')
  })
})

describe('ExternalBrowserBackend security invariants & clearData isolation', () => {
  const ctx = { sessionId: 'sess-1', engineId: 'eng-1' }

  it('filters sensitive URLs, protects non-owned tabs and last tab on close, and never sends Browser.close on dispose', async () => {
    const mock = await startMockCdpServer()
    activeServers.push(mock)
    const dir = makeTempDir()

    let settings: BrowserSettings = {
      ...DEFAULT_BROWSER_SETTINGS,
      connectionMode: 'external-cdp',
      cdpUrl: mock.httpUrl,
      externalAutoAttachExistingTabs: false
    }

    const backend = new ExternalBrowserBackend({
      getSettings: () => settings,
      getUserDataDir: () => dir
    })

    // With externalAutoAttachExistingTabs=false, existing user tab and sensitive tabs are hidden.
    const tabsHidden = await backend.execute({ action: 'tabs' }, ctx)
    expect(tabsHidden.success).toBe(true)
    expect(tabsHidden.output).toEqual([])

    // Attempting to snapshot an existing user tab while autoAttach=false is denied.
    const deniedExisting = await backend.execute({ action: 'snapshot', tabId: 'target-user-1' }, ctx)
    expect(deniedExisting.success).toBe(false)
    expect(deniedExisting.metadata?.code).toBe('EXTERNAL_PAGE_FORBIDDEN')

    // Enable externalAutoAttachExistingTabs: ONLY http/https tabs become visible; chrome://, edge://, file://, etc. stay blocked.
    settings = { ...settings, externalAutoAttachExistingTabs: true }
    const tabsVisible = await backend.execute({ action: 'tabs' }, ctx)
    expect(tabsVisible.success).toBe(true)
    const visibleUrls = (tabsVisible.output as Array<{ url: string }>).map((t) => t.url)
    expect(visibleUrls).toEqual(['https://bank.example.com/account'])

    // Sensitive pages are rejected even if addressed directly by tabId.
    for (const forbiddenTabId of ['target-chrome', 'target-edge', 'target-ext', 'target-file', 'target-devtools']) {
      const res = await backend.execute({ action: 'snapshot', tabId: forbiddenTabId }, ctx)
      expect(res.success).toBe(false)
      expect(res.metadata?.code).toBe('EXTERNAL_PAGE_FORBIDDEN')
    }

    // Opening a new tab records ownership in ownedTargetIds.
    const opened = await backend.execute({ action: 'open', url: 'https://app.example.com/home' }, ctx)
    expect(opened.success).toBe(true)
    const ownedTabId = (opened.output as { tabId: string }).tabId
    expect(backend.getOwnedTargetIds()).toContain(ownedTabId)

    // Closing a non-owned tab is strictly denied.
    const closeNonOwned = await backend.execute({ action: 'close', tabId: 'target-user-1' }, ctx)
    expect(closeNonOwned.success).toBe(false)
    expect(closeNonOwned.metadata?.code).toBe('EXTERNAL_TAB_CLOSE_DENIED')

    // Closing an owned tab when total page targets > 1 succeeds.
    const closeOwnedOk = await backend.execute({ action: 'close', tabId: ownedTabId }, ctx)
    expect(closeOwnedOk.success).toBe(true)
    expect(backend.getOwnedTargetIds()).not.toContain(ownedTabId)

    // Now test the "last tab" protection: open a new owned tab and remove all other targets so total page count == 1.
    const openedLast = await backend.execute({ action: 'open', url: 'https://app.example.com/only' }, ctx)
    expect(openedLast.success).toBe(true)
    const lastOwnedId = (openedLast.output as { tabId: string }).tabId
    mock.targets.splice(
      0,
      mock.targets.length,
      mock.targets.find((t) => t.targetId === lastOwnedId)!
    )
    expect(mock.targets.length).toBe(1)

    const closeLastDenied = await backend.execute({ action: 'close', tabId: lastOwnedId }, ctx)
    expect(closeLastDenied.success).toBe(false)
    expect(closeLastDenied.metadata?.code).toBe('EXTERNAL_TAB_CLOSE_DENIED')
    expect(mock.targets.length).toBe(1)

    // Calling BrowserService.clearData() MUST NOT touch external CDP at all.
    const beforeClearCount = mock.receivedMethods.length
    const service = new BrowserService(() => undefined, () => undefined)
    await service.clearData()
    expect(mock.receivedMethods.length).toBe(beforeClearCount)
    expect(mock.receivedMethods.some((m) => m.method.startsWith('Storage.') || m.method.includes('clearBrowser'))).toBe(false)

    // dispose() must detach and close WS without EVER calling Browser.close!
    await backend.dispose()
    const allMethods = mock.receivedMethods.map((m) => m.method)
    expect(allMethods).toContain('Target.detachFromTarget')
    expect(allMethods).not.toContain('Browser.close')
  })

  it('returns chrome136HintNeeded and launchCommand when external-cdp port is unreachable', async () => {
    const dir = makeTempDir()
    const backend = new ExternalBrowserBackend({
      getSettings: () => ({
        ...DEFAULT_BROWSER_SETTINGS,
        connectionMode: 'external-cdp',
        externalChannel: 'chrome',
        cdpUrl: 'http://127.0.0.1:59997'
      }),
      getUserDataDir: () => dir,
      detectOptions: {
        platform: 'win32',
        env: { PROGRAMFILES: 'C:\\Program Files' },
        existsSync: (p) => p.endsWith('chrome.exe')
      }
    })

    const status = await backend.testConnection()
    expect(status.connected).toBe(false)
    expect(status.errorCode).toBe('EXTERNAL_BROWSER_UNREACHABLE')
    expect(status.chrome136HintNeeded).toBe(true)
    expect(status.launchCommand).toContain('--remote-debugging-port=59997')
    expect(status.launchCommand).toContain('--user-data-dir=')
    expect(status.launchCommand).toContain('external-browser-profiles')

    // AI tool execution does NOT silently fall back to builtin; returns structured error.
    const result = await backend.execute({ action: 'tabs' }, ctx)
    expect(result.success).toBe(false)
    expect(result.metadata?.code).toBe('EXTERNAL_BROWSER_UNREACHABLE')
    expect(result.metadata?.chrome136HintNeeded).toBe(true)
    expect(result.metadata?.launchCommand).toContain('--user-data-dir=')
  })
})

describe('DevToolsActivePort parsing & Chrome 136+ launch command generation', () => {
  it('parses valid DevToolsActivePort content (LF and CRLF) and rejects invalid files', () => {
    const parsedLf = parseDevToolsActivePort('9333\n/devtools/browser/1111-2222\n')
    expect(parsedLf).toEqual({
      port: 9333,
      wsPath: '/devtools/browser/1111-2222',
      httpUrl: 'http://127.0.0.1:9333',
      wsUrl: 'ws://127.0.0.1:9333/devtools/browser/1111-2222'
    })

    const parsedCrlf = parseDevToolsActivePort('45123\r\n/devtools/browser/abcd\r\n')
    expect(parsedCrlf?.port).toBe(45123)
    expect(parsedCrlf?.wsUrl).toBe('ws://127.0.0.1:45123/devtools/browser/abcd')

    expect(parseDevToolsActivePort('80\n/devtools/browser/x')).toBeNull()
    expect(parseDevToolsActivePort('9222\n')).toBeNull()
    expect(parseDevToolsActivePort('9222\ndevtools/no-leading-slash')).toBeNull()
    expect(parseDevToolsActivePort('not-a-port\n/devtools/browser/x')).toBeNull()

    const dir = makeTempDir()
    writeFileSync(join(dir, 'DevToolsActivePort'), '9444\n/devtools/browser/from-disk\n', 'utf8')
    expect(readDevToolsActivePort(dir)?.port).toBe(9444)
  })

  it('detects installed browsers and builds Chrome 136+ compatible commands with isolated profile dir', () => {
    const winDetected = detectInstalledExternalBrowsers({
      platform: 'win32',
      env: {
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
        PROGRAMFILES: 'C:\\Program Files',
        'PROGRAMFILES(X86)': 'C:\\Program Files (x86)'
      },
      existsSync: (p) =>
        p === join('C:\\Users\\Alice\\AppData\\Local', 'Google', 'Chrome', 'Application', 'chrome.exe') ||
        p === join('C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    })
    expect(winDetected.map((c) => c.channel)).toEqual(['chrome', 'msedge'])

    const cmdWin = buildChrome136LaunchCommand({
      userDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\aether-code',
      channel: 'chrome',
      cdpUrl: 'http://127.0.0.1:9222',
      platform: 'win32',
      detectOptions: {
        platform: 'win32',
        env: { PROGRAMFILES: 'C:\\Program Files' },
        existsSync: (p) => p === join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')
      }
    })
    expect(cmdWin.channel).toBe('chrome')
    expect(cmdWin.cdpPort).toBe(9222)
    expect(cmdWin.profileDir).toBe(getExternalProfileDir('C:\\Users\\Alice\\AppData\\Roaming\\aether-code', 'chrome'))
    expect(cmdWin.command).toContain('--remote-debugging-port=9222')
    expect(cmdWin.command).toContain('--remote-debugging-address=127.0.0.1')
    expect(cmdWin.command).toContain('--user-data-dir=')
    expect(cmdWin.command).toContain('external-browser-profiles')
    expect(cmdWin.command).not.toContain('Google\\Chrome\\User Data')

    const cmdMac = buildChrome136LaunchCommand({
      userDataDir: '/Users/alice/Library/Application Support/aether-code',
      channel: 'msedge',
      cdpUrl: 'http://127.0.0.1:9555',
      platform: 'darwin',
      detectOptions: {
        platform: 'darwin',
        existsSync: () => false
      }
    })
    expect(cmdMac.channel).toBe('msedge')
    expect(cmdMac.cdpPort).toBe(9555)
    expect(cmdMac.command).toContain('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    expect(cmdMac.command).toContain('--remote-debugging-port=9555')
    expect(cmdMac.command).toContain('--user-data-dir=')
  })
})
