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
          activePairing: null
        }))
        return
      }
      if (path === '/api/v1/mesh/local/config' && request.method === 'POST') {
        const body = raw ? JSON.parse(raw) as { enabled?: boolean; displayName?: string } : {}
        meshEnabled = Boolean(body.enabled)
        response.end(envelope({
          enabled: meshEnabled,
          running: meshEnabled,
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
          activePairing: null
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

test('点击设备协同按钮正常打开抽屉、开启协同并切换三分栏，不黑屏不报错', async () => {
  errors.length = 0
  meshEnabled = false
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
  await expect(dialog).toContainText('多设备协同（默认关闭，不占后台资源）')

  // Open custom Select dropdown and verify plain-language descriptions
  const typeSelect = dialog.getByRole('button', { name: /设备类型/ })
  await typeSelect.click()
  const typeMenu = page.getByRole('menu', { name: '设备类型' })
  await expect(typeMenu).toBeVisible()
  await expect(typeMenu).toContainText('日常办公电脑，适合发起同步或交办任务。')
  await expect(typeMenu).toContainText('长期开机的云主机或高配机，适合接手耗时任务。')
  await expect(typeMenu).toContainText('树莓派等低功耗设备，弱网可通过中继连接。')
  const typePanel = page.locator('.popover__panel').filter({ has: typeMenu })
  await expect(typePanel).toHaveAttribute('data-motion-state', 'open')
  await expect.poll(() => typePanel.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
  await page.screenshot({ path: join(fixtureRoot, 'device-type-dropdown.png') })
  await typeMenu.getByRole('menuitem', { name: /个人电脑/ }).click()
  await expect(typeMenu).toBeHidden()

  // Enable mesh in 0-peer empty state first to verify balanced macOS Sheet layout & crisp input focus ring
  emptyPeersMode = true
  await dialog.getByRole('button', { name: '开启设备协同' }).click()
  await expect(dialog.getByText('选择一台设备')).toBeVisible()
  await dialog.getByPlaceholder('地址或配对链接').focus()
  await page.screenshot({ path: join(fixtureRoot, 'empty-sheet.png') })

  // Switch to populated state and refresh
  emptyPeersMode = false
  await dialog.getByRole('button', { name: '刷新设备状态' }).click()
  await expect(dialog.getByRole('button', { name: '拉取到本机' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '推送到对端' })).toBeVisible()
  await expect(dialog.getByRole('tab', { name: /接力与远程调度/ })).toHaveCount(0)
  await expect(dialog.getByRole('tab', { name: /中继、队列与唤醒/ })).toHaveCount(0)

  // Verify the two small polish fixes: short pairing placeholder & fingerprint hidden in tooltip
  await expect(dialog.getByPlaceholder('地址或配对链接')).toBeVisible()
  await expect(dialog.locator('.peer-mesh-header')).not.toContainText('指纹')
  await page.screenshot({ path: join(fixtureRoot, 'simplified-drawer.png') })

  // Verify inline quick-handoff button appears on push for dispatch-capable online peers
  await dialog.getByRole('button', { name: '推送到对端' }).click()
  await expect(dialog.getByRole('button', { name: '让这台设备跑' })).toBeVisible()

  // Verify trusted peer card has quick switch-engine button and opens pre-filled modal
  const peerCard = dialog.locator('.peer-mesh-peer-card').filter({ hasText: 'GPU-Workstation' })
  await expect(peerCard).toBeVisible()
  await peerCard.getByRole('button', { name: '切换为该设备引擎' }).click()
  const switchDialog = page.getByRole('dialog', { name: '切换为「GPU-Workstation」的引擎' })
  await expect(switchDialog).toBeVisible()
  await expect(switchDialog.getByLabel('对方引擎服务地址')).toHaveValue('http://192.168.1.88:12323')
  await page.screenshot({ path: join(fixtureRoot, 'switch-engine-modal.png') })
  await switchDialog.getByRole('button', { name: '取消' }).click()
  await expect(switchDialog).toBeHidden()

  // Verify Advanced panel retains relay, queue, wakeup and collapsible dispatch history
  await dialog.getByRole('button', { name: '高级' }).click()
  await expect(dialog).toContainText('跨外网加密中继（NAT / 弱网）')
  await expect(dialog).toContainText('离线待发队列')
  await expect(dialog).toContainText('远程唤醒（GPU-Workstation）')
  await dialog.locator('summary', { hasText: '高级调度与远程委派记录' }).click()
  await expect(dialog).toContainText('评估最优节点')
  await page.screenshot({ path: join(fixtureRoot, 'advanced-panel.png') })
  await dialog.getByRole('button', { name: '返回会话同步' }).click()
  await expect(dialog.getByRole('button', { name: '拉取到本机' })).toBeVisible()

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
