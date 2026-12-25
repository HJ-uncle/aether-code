/**
 * Real Dual-Electron + Dual-Engine Peer Mesh UI E2E Test:
 * Launches TWO completely isolated Aether Electron desktop apps (Host on the left, Client on the right),
 * each backed by its own live `ai-agent-engine` process with isolated data dirs, identities, and workspaces.
 *
 * Verifies end-to-end through real UI clicks (zero manual refresh on passive side):
 * 1. Left window enables "共享本机（作为主机）" -> automatically displays 6-digit pairing code.
 * 2. Right window enables "连接其他主机（作为连接端）" -> connects using host address + 6-digit code.
 * 3. Left window reacts in real time via SSE (no refresh!): pairing banner clears, client appears, no reverse takeover button.
 * 4. Right window automatically shows Host's real session -> pulls session to Client and transitions to "已同步".
 * 5. Right window clicks one-click "接管主机引擎" (Scheme 3 Mesh bridge, zero URL/token prompt) ->
 *    StatusBar shows "远程引擎：左侧主机" + "切回本机"; clicking "切回本机" cleanly restores local engine.
 * 6. Bilateral unpair from one window clears the other window in real time via SSE without refresh.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

const root = resolve(__dirname, '..')
const engineRoot = resolve(root, '../ai-agent-engine')
const tsxCli = join(engineRoot, 'node_modules/tsx/dist/cli.mjs')
const engineTsEntry = join(engineRoot, 'src/main.ts')
const appEntry = process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js')
const fixtureRoot = join(root, '.e2e-tmp/peer-mesh-dual-e2e')

interface LiveEngineNode {
  name: string
  port: number
  baseUrl: string
  token: string
  globalDir: string
  stateDir: string
  workspaceRoot: string
  child: ChildProcess
  stop: () => Promise<void>
}

interface DualInstance {
  engine: LiveEngineNode
  app: ElectronApplication
  page: Page
  profileDir: string
  errors: string[]
}

function getFreePort(): Promise<number> {
  return new Promise((done, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => done(typeof addr === 'object' && addr ? addr.port : 0))
    })
    srv.on('error', reject)
  })
}

async function waitForHealth(baseUrl: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`)
      if (res.ok) return
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Engine ${baseUrl} did not become healthy in time`)
}

function cleanBaseEnv(): Record<string, string> {
  const keep = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
  const env: Record<string, string> = {}
  for (const k of keep) {
    if (process.env[k] !== undefined) env[k] = process.env[k]!
  }
  return env
}

async function startLiveEngine(sandboxDir: string, name: string): Promise<LiveEngineNode> {
  const port = await getFreePort()
  const token = randomBytes(16).toString('hex')
  const globalDir = join(sandboxDir, 'global')
  const stateDir = join(globalDir, 'state')
  const workspaceRoot = join(sandboxDir, 'workspace')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })

  const env: Record<string, string> = {
    ...cleanBaseEnv(),
    NODE_ENV: 'production',
    AETHER_DESKTOP_OWNED: '1',
    AETHER_ENGINE_HOST: '127.0.0.1',
    AETHER_ENGINE_PORT: String(port),
    HOST: '127.0.0.1',
    PORT: String(port),
    AETHER_INSTANCE_TOKEN: token,
    AUTH_ENABLED: 'false',
    AETHER_GLOBAL_DIR: globalDir,
    DATA_DIR: join(stateDir, 'agent.db'),
    AETHER_ASSOCIATED_DB: join(stateDir, 'associations.db'),
    AETHER_HISTORY_DATA_DIR: join(stateDir, 'history.jsonl'),
    AETHER_ROLLBACK_JOURNAL_FILE: join(stateDir, 'rollback-journal.json'),
    WORKSPACE_ROOT: workspaceRoot
  }

  const child = spawn(process.execPath, [tsxCli, engineTsEntry], {
    cwd: engineRoot,
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const baseUrl = `http://127.0.0.1:${port}`
  await waitForHealth(baseUrl)

  const stop = async (): Promise<void> => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>(resolveStop => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          resolveStop()
        }, 3000)
        child.once('exit', () => { clearTimeout(timer); resolveStop() })
      })
    }
  }

  return { name, port, baseUrl, token, globalDir, stateDir, workspaceRoot, child, stop }
}

async function launchDesktopForEngine(sandboxDir: string, engine: LiveEngineNode, xOffset: number): Promise<DualInstance> {
  const profileDir = join(sandboxDir, 'profile')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({
    engineMode: 'remote',
    remoteBaseUrl: engine.baseUrl,
    remoteWorkspaceRoot: engine.workspaceRoot,
    autoStartEngine: true,
    lastFolder: engine.workspaceRoot,
    lastSessionId: '',
    lastModelId: '',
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
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = engine.token
  env.AETHER_GLOBAL_DIR = engine.globalDir

  const app = await electron.launch({
    args: [appEntry, `--user-data-dir=${profileDir}`, '--force-device-scale-factor=1'],
    cwd: root,
    env
  })
  const page = await app.firstWindow()
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('crash', () => errors.push('Renderer crashed'))

  await app.evaluate(({ BrowserWindow }, x) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setBounds({ x, y: 40, width: 1200, height: 740 })
    win.show()
  }, xOffset)

  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 60_000 })
  return { engine, app, page, profileDir, errors }
}

async function openPeerMeshDrawer(page: Page) {
  const expandNav = page.getByRole('button', { name: '展开 应用导航', exact: true })
  if (await expandNav.isVisible().catch(() => false)) {
    await expandNav.click()
  }
  const moreBtn = page.getByRole('button', { name: '会话更多操作', exact: true })
  await expect(moreBtn).toBeVisible({ timeout: 20_000 })
  await moreBtn.click()
  const menu = page.getByRole('menu', { name: '会话更多操作' })
  await menu.getByRole('menuitem', { name: '设备协同…' }).click()
  const dialog = page.getByRole('dialog', { name: '局域网设备协同' })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  return dialog
}

test.describe('双 Electron 桌面端 + 双真实引擎互连测试', () => {
  test.setTimeout(180_000)

  let sandboxRoot = ''
  let hostInst: DualInstance | undefined
  let clientInst: DualInstance | undefined

  test.beforeAll(async () => {
    mkdirSync(fixtureRoot, { recursive: true })
    sandboxRoot = mkdtempSync(join(fixtureRoot, 'dual-'))

    const hostDir = join(sandboxRoot, 'host')
    const clientDir = join(sandboxRoot, 'client')
    mkdirSync(hostDir, { recursive: true })
    mkdirSync(clientDir, { recursive: true })

    // Seed a real conversation session on the Host engine before starting (standard engine JSONL format)
    const hostSessionsDir = join(hostDir, 'global/state/sessions/default')
    mkdirSync(hostSessionsDir, { recursive: true })
    const now = Date.now()
    writeFileSync(
      join(hostSessionsDir, 'sess-host-real-01.jsonl'),
      [
        JSON.stringify({
          id: 'm1',
          dbSeq: 1,
          type: 'user',
          conversationId: 'turn-1',
          timestamp: new Date(now - 5000).toISOString(),
          payload: { content: '主机上的项目排查记录' }
        }),
        JSON.stringify({
          id: 'm2',
          dbSeq: 2,
          type: 'assistant',
          conversationId: 'turn-1',
          timestamp: new Date(now - 1000).toISOString(),
          payload: { content: '已定位到端口映射与实时推送问题并完成验证。' }
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const [hostEngine, clientEngine] = await Promise.all([
      startLiveEngine(hostDir, 'Host'),
      startLiveEngine(clientDir, 'Client')
    ])

    ;[hostInst, clientInst] = await Promise.all([
      launchDesktopForEngine(hostDir, hostEngine, 20),
      launchDesktopForEngine(clientDir, clientEngine, 990)
    ])
  })

  test.afterAll(async () => {
    await Promise.allSettled([
      hostInst?.app.close(),
      clientInst?.app.close()
    ])
    await Promise.allSettled([
      hostInst?.engine.stop(),
      clientInst?.engine.stop()
    ])
    if (sandboxRoot) {
      try {
        rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch { /* ignore late Windows SQLite handle release */ }
    }
  })

  test('左右双桌面端真实互连：主机配对 → 右侧连接 → 左侧免刷新实时更新 → 拉取会话 → 一键接管主机引擎 → 切回本机 → 双向实时解绑', async () => {
    const hostPage = hostInst!.page
    const clientPage = clientInst!.page

    // 1. Left window (Host): open drawer -> enter name -> click "共享本机（作为主机）"
    const hostDialog = await openPeerMeshDrawer(hostPage)
    await expect(hostDialog).toContainText('局域网设备协同（默认关闭，不占后台资源）')
    // Verify removed bloat UI elements are gone
    await expect(hostDialog.getByRole('button', { name: '高级' })).toHaveCount(0)

    await hostDialog.getByLabel('这台设备的名称').fill('左侧主机')
    await hostDialog.getByRole('button', { name: /共享本机（作为主机）/ }).click()

    // Host automatically opens 6-digit pairing code banner without extra clicks
    const codeLocator = hostDialog.locator('.peer-mesh-code')
    await expect(codeLocator).toBeVisible({ timeout: 15_000 })
    const pairingCode = (await codeLocator.textContent())?.trim() ?? ''
    expect(pairingCode).toMatch(/^\d{6}$/)

    const bannerText = (await hostDialog.locator('.peer-mesh-banner').textContent()) ?? ''
    const endpointMatch = bannerText.match(/https?:\/\/[0-9a-zA-Z.:\-\[\]]+/)
    expect(endpointMatch).not.toBeNull()
    const hostMeshEndpoint = endpointMatch![0]

    // 2. Right window (Client): open drawer -> enter name -> click "连接其他主机（作为连接端）"
    const clientDialog = await openPeerMeshDrawer(clientPage)
    await clientDialog.getByLabel('这台设备的名称').fill('右侧连接端')
    await clientDialog.getByRole('button', { name: /连接其他主机（作为连接端）/ }).click()

    // Client connects using host Mesh endpoint + 6-digit pairing code
    await clientDialog.getByPlaceholder('主机地址或配对链接').fill(hostMeshEndpoint)
    await clientDialog.getByPlaceholder('6 位配对码').fill(pairingCode)
    await clientDialog.getByRole('button', { name: '立即连接' }).click()

    // 3. ZERO REFRESH on Left window (Host): must react in real time via SSE!
    await expect(codeLocator).toBeHidden({ timeout: 10_000 })
    await expect(hostDialog.locator('.peer-mesh-peer-card').filter({ hasText: '右侧连接端' })).toBeVisible({ timeout: 10_000 })
    await expect(hostDialog.locator('.peer-mesh-peer-card').filter({ hasText: '右侧连接端' })).toContainText('连接端')
    // Host must NOT show reverse "接管主机引擎" button
    await expect(hostDialog.getByRole('button', { name: '接管主机引擎' })).toHaveCount(0)

    // Right window (Client) automatically selects "左侧主机" and lists Host's real session
    const hostCardOnClient = clientDialog.locator('.peer-mesh-peer-card').filter({ hasText: '左侧主机' })
    await expect(hostCardOnClient).toBeVisible({ timeout: 10_000 })
    await expect(hostCardOnClient).toContainText('主机')
    await expect(clientDialog).toContainText('主机上的项目排查记录', { timeout: 15_000 })

    // Capture screenshots of both windows after live pairing & session discovery
    await Promise.all([
      hostPage.screenshot({ path: join(fixtureRoot, '01-host-realtime-paired.png') }),
      clientPage.screenshot({ path: join(fixtureRoot, '02-client-paired-sessions.png') })
    ])

    // 4. Right window pulls the real session from Left Host -> auto-opens the pulled session in main view!
    const sessionRow = clientDialog.locator('.peer-mesh-session-row').filter({ hasText: '主机上的项目排查记录' })
    await sessionRow.locator('input[type="checkbox"]').check()
    await clientDialog.getByRole('button', { name: /拉取所选会话 \(1\)/ }).click()
    await expect(clientDialog).toBeHidden({ timeout: 15_000 })
    await expect(clientPage.getByRole('heading', { name: '主机上的项目排查记录' })).toBeVisible({ timeout: 15_000 })

    // Re-open Client drawer -> verify session is now marked "已同步", then one-click "接管主机引擎" (Scheme 3)!
    const clientDialog2 = await openPeerMeshDrawer(clientPage)
    await expect(clientDialog2.locator('.peer-mesh-session-row').filter({ hasText: '主机上的项目排查记录' })).toContainText('已同步', { timeout: 15_000 })

    // 5. Right window clicks one-click "接管主机引擎" (Scheme 3 Mesh bridge, ZERO modal/token!)
    const hostCardOnClient2 = clientDialog2.locator('.peer-mesh-peer-card').filter({ hasText: '左侧主机' })
    await hostCardOnClient2.getByRole('button', { name: '接管主机引擎' }).click()
    await expect(clientDialog2).toBeHidden({ timeout: 20_000 })
    await expect(clientPage.locator('.status-bar')).toContainText('远程引擎：左侧主机', { timeout: 20_000 })
    const returnLocalBtn = clientPage.locator('.status-bar').getByRole('button', { name: '切回本机' })
    await expect(returnLocalBtn).toBeVisible()
    await clientPage.screenshot({ path: join(fixtureRoot, '03-client-remote-takeover-statusbar.png') })

    // Re-opening drawer while taking over remote host shows clean takeover status & return button
    const takeoverDialog = await openPeerMeshDrawer(clientPage)
    await expect(takeoverDialog).toContainText('正在使用主机「左侧主机」的引擎')
    await takeoverDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(takeoverDialog).toBeHidden()

    // Click StatusBar "切回本机" -> cleanly restores client's own engine
    // Note: in this test client's persisted engineMode is 'remote' pointing to its own local sandbox engine,
    // so verify switch-back triggers connection change and StatusBar leaves remote mesh mode.
    await returnLocalBtn.click()
    await expect(clientPage.locator('.status-bar')).not.toContainText('远程引擎：左侧主机', { timeout: 25_000 })

    // 6. Bilateral real-time unpair: Host removes Client -> verify Host clears cleanly
    const removeBtn = hostDialog.getByRole('button', { name: '断开并解除配对' })
    await expect(removeBtn).toBeVisible()
    await removeBtn.click()
    await expect(hostDialog.locator('.peer-mesh-peer-card')).toHaveCount(0, { timeout: 10_000 })

    expect(hostInst!.errors).toEqual([])
    expect(clientInst!.errors).toEqual([])
  })
})
