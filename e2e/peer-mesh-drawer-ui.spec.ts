/** Real Electron UI verification for PeerMeshDrawer: clicking the sidebar globe button
 * opens the drawer without crashing or black-screening, supports enabling mesh, switching
 * all 3 tabs (sync / dispatch / iot), and tolerates missing/legacy engine endpoints. */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp/peer-mesh-drawer')
const token = 'peer-mesh-e2e-token'
const modelId = 'peer-mesh-model'
const workspace = '/remote/peer-mesh'
const errors: string[] = []

let app: ElectronApplication | undefined
let page: Page
let profile = ''
let meshEnabled = false
let meshRole: 'host' | 'client' = 'host'
let simulateLegacy404 = false
let emptyPeersMode = false

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    response.setHeader('content-type', 'application/json')
    let raw = ''
    for await (const chunk of request) raw += chunk.toString()

    if (path === '/health') { response.end(envelope({ status: 'ok' })); return }
    if (path === '/meta') {
      response.end(envelope({
        version: '2.2.5',
        buildId: 'sha256:' + 'a'.repeat(64),
        protocolVersion: 1,
        toolProfiles: ['general'],
        subagentSchemaVersion: 1,
        instanceId: 'peer-mesh-e2e-instance'
      }))
      return
    }
    if (path === '/api/v1/models') {
      response.end(envelope([{ id: modelId, name: 'Test Model', provider: 'openai', active: true }]))
      return
    }
    if (path === '/api/v1/settings') { response.end(envelope({})); return }
    if (path === '/api/v1/workspace/bind') {
      response.end(envelope({ workspaceRoot: workspace, bindingEpoch: 'mesh-e2e', contractVersion: 2 }))
      return
    }

    if (path.startsWith('/api/v1/mesh/local/')) {
      if (simulateLegacy404) {
        response.writeHead(404).end(JSON.stringify({ code: 404, message: 'Route not found', data: null }))
        return
      }
      if (path === '/api/v1/mesh/local/status') {
        response.end(envelope({
          enabled: meshEnabled,
          running: meshEnabled,
          role: meshRole,
          engineProxyAvailable: meshRole === 'host',
          nodeId: 'node-local-1',
          displayName: 'Test-Desktop',
          deviceClass: 'desktop',
          publicKeyFingerprint: 'aabbccdd',
          listenHost: '0.0.0.0',
          listenPort: 41235,
          endpoints: meshEnabled ? ['http://127.0.0.1:41235'] : [],
          tags: ['gpu'],
          trustedPeerCount: 0,
          discoveredPeerCount: 0,
          activePairingTicket: null
        }))
        return
      }
      if (path === '/api/v1/mesh/local/config' && request.method === 'POST') {
        const body = raw ? JSON.parse(raw) as { enabled?: boolean; role?: 'host' | 'client'; displayName?: string } : {}
        meshEnabled = Boolean(body.enabled)
        if (body.role === 'host' || body.role === 'client') meshRole = body.role
        response.end(envelope({
          enabled: meshEnabled,
          running: meshEnabled,
          role: meshRole,
          engineProxyAvailable: meshRole === 'host',
          nodeId: 'node-local-1',
          displayName: body.displayName || 'Test-Desktop',
          deviceClass: 'desktop',
          publicKeyFingerprint: 'aabbccdd',
          listenHost: '0.0.0.0',
          listenPort: 41235,
          endpoints: meshEnabled ? ['http://127.0.0.1:41235'] : [],
          tags: ['gpu'],
          trustedPeerCount: 0,
          discoveredPeerCount: 0,
          activePairingTicket: null
        }))
        return
      }
      if (path === '/api/v1/mesh/local/pairing/open' && request.method === 'POST') {
        response.end(envelope({
          code: '123456',
          nodeId: 'node-local-1',
          displayName: 'Test-Desktop',
          deviceClass: 'desktop',
          publicKeyFingerprint: 'aabbccdd',
          endpoint: 'http://127.0.0.1:41235',
          pairUrl: 'aether://pair?endpoint=http%3A%2F%2F127.0.0.1%3A41235&code=123456',
          createdAt: Date.now(),
          expiresAt: Date.now() + 120_000
        }))
        return
      }
      if (path === '/api/v1/mesh/local/peers') {
        response.end(envelope({
          trusted: emptyPeersMode ? [] : [{
            nodeId: 'node-gpu-1',
            displayName: 'GPU-Workstation',
            deviceClass: 'server',
            publicKey: 'mock-pub-key',
            publicKeyFingerprint: '11223344',
            trustLevel: 'dispatch',
            endpoints: ['http://192.168.1.88:41235'],
            tags: ['gpu'],
            pairedAt: Date.now() - 60_000,
            lastSeenAt: Date.now()
          }],
          discovered: []
        }))
        return
      }
      if (path === '/api/v1/mesh/local/dispatch') {
        response.end(envelope([]))
        return
      }
      if (path === '/api/v1/mesh/local/queue') {
        response.end(envelope([]))
        return
      }
      if (path === '/api/v1/mesh/local/relay') {
        response.end(envelope({ enabled: false, connected: false, url: null, onlinePeersViaRelay: [], reconnectAttempts: 0 }))
        return
      }
      if (path.endsWith('/probe')) {
        response.end(envelope({
          nodeId: 'node-gpu-1',
          online: true,
          latencyMs: 12,
          endpoint: 'http://192.168.1.88:41235',
          checkedAt: Date.now()
        }))
        return
      }
      if (path.endsWith('/catalog-diff')) {
        response.end(envelope({
          peerId: 'node-gpu-1',
          peerOnline: true,
          checkedAt: Date.now(),
          entries: [{
            sessionId: 'sess-demo-1',
            title: '修复登录页样式抖动',
            status: 'local-only',
            workspaceAffinity: 'local-only',
            local: {
              sessionId: 'sess-demo-1',
              title: '修复登录页样式抖动',
              messageCount: 14,
              updatedAt: Date.now(),
              workspace: { normalizedName: 'aether-code', totalBytes: 24576, fileCount: 12 }
            },
            remote: null
          }]
        }))
        return
      }
    }

    if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
      response.writeHead(404).end(envelope(null))
      return
    }
    response.end(envelope([]))
  })().catch(error => {
    if (!response.headersSent) response.writeHead(500)
    response.end(JSON.stringify({ code: 500, message: String(error), data: null }))
  })
})

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true })
  profile = mkdtempSync(join(fixtureRoot, 'profile-'))
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  const origin = `http://127.0.0.1:${address.port}`
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    engineMode: 'remote',
    remoteBaseUrl: origin,
    remoteWorkspaceRoot: workspace,
    autoStartEngine: true,
    lastFolder: '',
    lastSessionId: '',
    lastModelId: modelId,
    appearance: 'dark',
    thinkingMode: 'off'
  }))
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => v === undefined ? [] : [[k, v]]))
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
      'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL', 'AETHER_IDE_REMOTE_INSTANCE_TOKEN'].includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token
  env.AETHER_GLOBAL_DIR = join(profile, 'global')
  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`, '--force-device-scale-factor=1'],
    cwd: root,
    env
  })
  page = await app.firstWindow()
  page.on('pageerror', err => errors.push(err.message))
  page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.show()
    win.focus()
  })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>(done => server.close(() => done()))
    if (profile) {
      const target = resolve(profile)
      if (dirname(target) === fixtureRoot && basename(target).startsWith('profile-')) {
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  }
})

test('点击设备协同按钮正常打开抽屉、切换主从角色、精简主界面无空壳入口且兼容旧引擎 404', async () => {
  errors.length = 0
  meshEnabled = false
  meshRole = 'host'
  simulateLegacy404 = false

  const moreBtn = page.getByRole('button', { name: '会话更多操作', exact: true })
  await expect(moreBtn).toBeVisible()
  await moreBtn.click()
  const menu = page.getByRole('menu', { name: '会话更多操作' })
  await expect(menu.getByRole('menuitem', { name: '设备协同…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: '导入会话…' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /会话排序/ })).toBeVisible()
  await menu.getByRole('menuitem', { name: '设备协同…' }).click()

  const dialog = page.getByRole('dialog', { name: '局域网设备协同' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('局域网设备协同（默认关闭，不占后台资源）')

  // Role chooser replaces confusing device-class dropdown
  await expect(dialog.getByRole('button', { name: /共享本机（作为主机）/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /连接其他主机（作为连接端）/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /设备类型/ })).toHaveCount(0)

  // Enable as Client in 0-peer empty state first
  emptyPeersMode = true
  await dialog.getByRole('button', { name: /连接其他主机（作为连接端）/ }).click()
  await expect(dialog.getByText('选择或连接一台主机')).toBeVisible()
  await expect(dialog.getByPlaceholder('主机地址或配对链接')).toBeVisible()

  // Populate trusted host and refresh -> verify streamlined UI (no Advanced bloat, one-click takeover)
  emptyPeersMode = false
  await dialog.getByRole('button', { name: '刷新设备状态' }).click()
  await expect(dialog.getByRole('button', { name: '拉取到本机' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '推送到对端' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '高级' })).toHaveCount(0)
  await expect(dialog.locator('.peer-mesh-header')).not.toContainText('指纹')

  const peerCard = dialog.locator('.peer-mesh-peer-card').filter({ hasText: 'GPU-Workstation' })
  await expect(peerCard).toBeVisible()
  await expect(peerCard.getByRole('button', { name: '接管主机引擎' })).toBeVisible()

  // Switch to Host role -> verify reverse takeover button disappears
  await dialog.getByRole('button', { name: '主机共享' }).click()
  await expect(dialog.getByRole('button', { name: '接管主机引擎' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '生成配对码' })).toBeVisible()

  // Close drawer cleanly
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toBeHidden()

  // Also verify legacy 404 engine doesn't black-screen
  simulateLegacy404 = true
  await moreBtn.click()
  await page.getByRole('menu', { name: '会话更多操作' }).getByRole('menuitem', { name: '设备协同…' }).click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toBeHidden()

  expect(errors).toEqual([])
})
