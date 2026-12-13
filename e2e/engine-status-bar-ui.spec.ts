/** Real Electron engine status: one compact status, private connection metadata,
 * settings navigation by keyboard/click, and management controls -> preload ->
 * IPC dispatch. Lifecycle handlers are intercepted inside this disposable main
 * process, so tests never start/stop the user's engine. */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { IPC, type EngineSnapshot } from '../src/shared/ipc'
import type { EngineDiagnostics, EngineProcessDetail } from '../src/shared/engine-diagnostics'
import { ResourceSettingsFixture, resourceModel, resourceToken, resourceWorkspace } from './fixtures/resource-settings'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp/engine-status-bar')
const fixture = new ResourceSettingsFixture(), errors: string[] = []
let app: ElectronApplication | undefined, page: Page, profile = '', original: EngineSnapshot
type MainFixture = typeof globalThis & { __engineStatusFixture: { snapshot: EngineSnapshot; calls: string[]; monitorInputs: Array<{ refresh?: boolean; refreshResources?: boolean; refreshStorage?: boolean }>; requestHandler?: (event: unknown, input: unknown) => unknown; diagnosticsHandler?: (event: unknown, input: unknown) => unknown; releaseDiagnostics?: () => void } }
const bar = () => page.locator('.status-bar')
const engine = () => bar().locator('.status-bar__engine')
const settingsDialog = () => page.getByRole('dialog', { name: '设置', exact: true })
const controls = () => settingsDialog().getByTestId('engine-connection-draft')
const currentConnection = () => settingsDialog().getByRole('region', { name: '当前引擎连接', exact: true })

async function snapshot(patch: Partial<EngineSnapshot> = {}): Promise<void> {
  const value = { ...original, ...patch, updatedAt: Date.now() }
  await app!.evaluate(({ BrowserWindow }, { value, channel }) => {
    (globalThis as MainFixture).__engineStatusFixture.snapshot = value
    BrowserWindow.getAllWindows()[0].webContents.send(channel, value)
  }, { value, channel: IPC.event.engineSnapshot })
}
async function windowSize(width: number): Promise<void> {
  await app!.evaluate(({ BrowserWindow }, width) => { const win = BrowserWindow.getAllWindows()[0]; win.setMinimumSize(520, 600); win.setContentSize(width, 850) }, width)
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
}

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true }); profile = mkdtempSync(join(fixtureRoot, 'profile-')); await fixture.start()
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: fixture.origin,
    remoteWorkspaceRoot: resourceWorkspace, autoStartEngine: true, lastFolder: '', lastSessionId: '',
    lastModelId: resourceModel, appearance: 'light', thinkingMode: 'off' }))
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
    'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL', 'AETHER_IDE_REMOTE_INSTANCE_TOKEN', 'AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = resourceToken; env.AETHER_GLOBAL_DIR = join(profile, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`], cwd: root, env })
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.show(); win.focus() })
  await expect(bar()).toContainText('引擎：就绪', { timeout: 90_000 })
  original = await page.evaluate(() => window.aether.engine.getSnapshot())
  await app.evaluate(({ ipcMain }, { channels, snapshot }) => {
    const state = (globalThis as MainFixture).__engineStatusFixture = { snapshot, calls: [] }
    for (const channel of channels) {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => { state.calls.push(channel); return channel === 'engine:apply-connection' ? { ok: true, snapshot: state.snapshot } : state.snapshot })
    }
    ipcMain.removeHandler('engine:get-snapshot')
    ipcMain.handle('engine:get-snapshot', () => state.snapshot)
  }, { channels: [IPC.invoke.engineApplyConnection, IPC.invoke.engineStop, IPC.invoke.engineRestart], snapshot: original })
})

test.beforeEach(async () => {
  await snapshot()
  await app!.evaluate(() => { (globalThis as MainFixture).__engineStatusFixture.calls.length = 0 })
  await page.reload(); await expect(bar()).toContainText('引擎：就绪')
  await snapshot()
  await expect(bar()).toContainText('引擎：就绪')
  await windowSize(1320)
})

test.afterEach(async ({}, info) => {
  await info.attach('app-errors', { body: JSON.stringify({ errors, fixtureErrors: fixture.errors }, null, 2), contentType: 'application/json' })
  if (info.status !== info.expectedStatus && page && !page.isClosed()) await page.screenshot({ path: info.outputPath('failure.png') })
  expect(errors).toEqual([]); expect(fixture.errors).toEqual([])
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    await fixture.close()
    if (profile) {
      const target = resolve(profile)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('profile-')) throw new Error('Unsafe status fixture cleanup')
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('底栏只显示状态，点击或 Enter 直接打开引擎管理', async () => {
  await expect(page.locator('.work-sidebar')).not.toContainText('引擎已连接')
  await expect(page.locator('.work-sidebar')).not.toContainText('引擎未就绪')
  const status = engine().getByRole('button', { name: '引擎：就绪', exact: true })
  await expect(status).toBeVisible()
  await expect(engine().getByRole('button')).toHaveCount(1)
  await expect(bar().locator('.status-bar__engine-toggle, .status-bar__engine-actions')).toHaveCount(0)
  await expect(bar().getByRole('button', { name: /启动引擎|停止引擎|重启引擎|重新连接远端引擎|展开引擎操作|收起引擎操作/ })).toHaveCount(0)
  await status.focus(); await page.keyboard.press('Enter')
  await expect(settingsDialog().getByRole('heading', { name: '引擎管理', exact: true })).toBeVisible()
  await expect(controls().getByRole('button', { name: '断开连接', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settingsDialog()).toBeHidden(); await expect(status).toBeFocused()
  await status.click()
  await expect(settingsDialog().getByRole('heading', { name: '引擎管理', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
})

test('状态与悬停不暴露地址、端口、进程号及原始错误', async ({}, info) => {
  const privateValues = [fixture.origin, new URL(fixture.origin).port, '918273', 'private-runtime-path', 'private-data-path', 'secret-status-error']
  for (const phase of ['ready', 'error', 'starting'] as const) {
    await snapshot({ phase, pid: 918273, adopted: true, entryPath: 'C:/private-runtime-path/index.js', dataDir: 'C:/private-data-path',
      error: phase === 'ready' ? null : `secret-status-error ${fixture.origin} credentials=private-token` })
    await expect(engine()).toContainText(phase === 'ready' ? '引擎：就绪' : phase === 'error' ? '引擎：异常' : '引擎：连接中')
    for (const value of privateValues) expect(await engine().evaluate(element => element.outerHTML)).not.toContain(value)
    await expect(engine().getByRole('button', { name: /^引擎：/ })).toHaveAttribute('title', '打开引擎设置')
    if (phase !== 'ready') {
      await snapshot({ phase: 'error', mode: 'embedded', connectionIssue: 'authentication-required' })
      await expect(engine()).toContainText('引擎：启动失败')
      await expect(engine()).not.toContainText('需要登录')
      await snapshot({ mode: original.mode, connectionIssue: null })
    }
  }
  await snapshot()
  await engine().getByRole('button', { name: '引擎：就绪', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings).toBeVisible()
  await expect(settings.getByRole('tablist', { name: '设置范围', exact: true })).toHaveCount(0)
  await expect(settings.locator('.app-settings__scope')).toHaveCount(0)
  const search = settings.getByRole('textbox', { name: '搜索设置', exact: true })
  await search.fill('排除')
  const results = settings.getByRole('listbox', { name: '设置搜索结果', exact: true })
  await expect(results.getByRole('option', { name: /资源管理器排除规则/ })).toBeVisible()
  await expect(results.getByRole('option', { name: /搜索排除规则/ })).toBeVisible()
  const path = info.outputPath('settings-without-global-scope.png')
  await page.mouse.move(4, 4); await page.screenshot({ path, animations: 'disabled' })
  await info.attach('settings-without-global-scope', { path, contentType: 'image/png' })
  await search.fill('')
  await expect(results).toHaveCount(0)
  await page.keyboard.press('Escape')
})

test('引擎管理只提供适用的操作；首次连接与自动重连均可取消', async () => {
  await snapshot({ phase: 'idle', baseUrl: '' }); await expect(engine()).toContainText('引擎：未连接')
  await engine().getByRole('button').click()
  const primary = controls().getByTestId('engine-connection-primary')
  await expect(primary).toHaveText('连接引擎'); await primary.click()
  const recorded = () => app!.evaluate(() => (globalThis as MainFixture).__engineStatusFixture.calls)
  await expect.poll(recorded).toEqual([IPC.invoke.engineApplyConnection])
  await snapshot(); await expect(primary).toHaveText('断开连接'); await primary.click()
  await expect.poll(recorded).toEqual([IPC.invoke.engineApplyConnection, IPC.invoke.engineStop])
  for (const attempt of [0, 2]) {
    await snapshot({ phase: 'starting', baseUrl: '', reconnectAttempt: attempt, error: attempt ? 'network temporarily unavailable' : null })
    await expect(engine()).toContainText(attempt ? '引擎：重新连接中' : '引擎：连接中')
    await expect(primary).toHaveText('取消连接'); await expect(primary).toBeEnabled(); await primary.click()
    await expect.poll(recorded).toHaveLength(attempt ? 4 : 3)
  }
  await expect.poll(recorded).toEqual([IPC.invoke.engineApplyConnection, IPC.invoke.engineStop, IPC.invoke.engineStop, IPC.invoke.engineStop])
  await page.keyboard.press('Escape')
})

test('本机换端口与启动失败在两个详情页给出相同事实', async ({}, info) => {
  await snapshot({ mode: 'embedded', phase: 'ready', baseUrl: 'http://127.0.0.1:12325', port: 12325,
    preferredPort: 12323, attemptedPort: 12325, portFallbackReason: 'occupied', pid: 918273,
    runtimeSource: 'imported', buildId: `sha256:${'a'.repeat(64)}` })
  const notice = '首选端口被占用，已自动改用 12325。连接正常，无需操作。'
  await engine().getByRole('button', { name: '引擎：就绪', exact: true }).click()
  await expect(currentConnection()).toContainText(notice)
  await currentConnection().locator('summary').filter({ hasText: /^连接详情$/ }).click()
  await expect(currentConnection()).toContainText(`sha256:${'a'.repeat(64)}`)
  await page.screenshot({ path: info.outputPath('engine-port-fallback.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '引擎监控', exact: true }).click()
  await expect(page.getByRole('heading', { name: '引擎监控', exact: true })).toBeVisible()
  const monitor = page.locator('.work-page--monitor')
  await expect(monitor.getByRole('status').filter({ hasText: notice })).toBeVisible()
  await expect(monitor).toContainText(`sha256:${'a'.repeat(64)}`)
  await page.screenshot({ path: info.outputPath('monitor-port-fallback.png'), animations: 'disabled' })
  await snapshot({ mode: 'embedded', phase: 'error', baseUrl: '', port: null, pid: null, preferredPort: 12323,
    attemptedPort: 12325, startupStage: 'tools', connectionIssue: 'authentication-required',
    error: '本机引擎在验证工具访问时失败（端口 12325）：引擎拒绝了认证' })
  await expect(monitor.getByRole('alert')).toContainText('本机引擎在验证工具访问时失败（端口 12325）')
  await expect(monitor.getByRole('alert')).not.toContainText('个人账号')
  await expect(engine()).toContainText('引擎：启动失败')
  await engine().getByRole('button', { name: '引擎：启动失败', exact: true }).click()
  await expect(currentConnection().getByRole('alert')).toHaveText('本机引擎在验证工具访问时失败（端口 12325）：引擎拒绝了认证')
  await expect(controls().getByRole('button', { name: '前往登录', exact: true })).toHaveCount(0)
  await expect(currentConnection()).not.toContainText('需要登录后才能开始工作')
  await currentConnection().locator('summary').filter({ hasText: /^启动诊断$/ }).click()
  await expect(currentConnection()).toContainText('12325')
  await page.screenshot({ path: info.outputPath('engine-startup-failure.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
})

test('监控页真实渲染趋势、进程排序折叠与独立存储刷新', async ({}, info) => {
  const process = (pid: number, name: string, cpu: number, rss: number): EngineProcessDetail => ({
    pid, parentPid: pid === 100 ? null : 100, kind: pid === 100 ? 'engine' : 'child', name, command: `C:/runtime/${name}.exe`, depth: pid === 100 ? 0 : 1, ageMs: 60000 + pid,
    cpu: { percent: cpu, intervalMs: 5000 }, memory: { rssBytes: rss, privateBytes: rss / 2 },
    io: { readBytes: 1000, writeBytes: 500, readBytesPerSecond: 20, writeBytesPerSecond: 10 }
  })
  const fixture: EngineDiagnostics = {
    identity: '', health: { history: Array.from({ length: 12 }, (_, index) => ({ checkedAt: 1700000000000 + index * 5000, latencyMs: index % 5 === 0 ? null : 4 + index, ok: index % 5 !== 0, consecutiveFailures: index % 5 === 0 ? 1 : 0 })), lastSuccessAt: 1700000055000, lastCheckedAt: 1700000055000, lastLatencyMs: 15, consecutiveFailures: 0, checkIntervalMs: 5000, failureThreshold: 3, activeStreams: 0 },
    resources: { sampledAt: 1700000000000, scope: 'engine-process', state: 'available', pid: 100,
      cpu: { percent: 32, intervalMs: 5000, normalization: 'one-logical-core' }, memory: { rssBytes: 256 * 1024 * 1024, privateBytes: 180 * 1024 * 1024 },
      io: { readBytes: 2048, writeBytes: 1024, readBytesPerSecond: 1024, writeBytesPerSecond: 512 }, hostMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 8 * 1024 ** 3 }, disk: { totalBytes: 1000, availableBytes: 400, path: 'C:/' },
      processTree: { state: 'available', rootPid: 100, rootIdentity: 'fixture', partial: false, processes: [process(100, 'engine', 32, 256), process(101, 'indexer', 11, 128), process(102, 'search', 55, 64), process(103, 'plugin', 7, 96), process(104, 'worker', 22, 32)], totals: { count: 5, cpu: { percent: 127, intervalMs: 5000 }, memory: { rssBytes: 576, privateBytes: 288 }, io: { readBytes: 5000, writeBytes: 2000, readBytesPerSecond: 100, writeBytesPerSecond: 50 } }, sampledAt: 1700000000000, collection: { durationMs: 1, cached: false } }, collection: { durationMs: 1, cached: false }
    },
    storage: { state: 'available', path: 'C:/data', totalBytes: 2048, files: 3, categories: [{ category: 'database', bytes: 1536, files: 1 }, { category: 'logs', bytes: 512, files: 2 }], partial: false, scannedAt: 1700000000000, durationMs: 1, cached: true }
  }
  await app!.evaluate(({ ipcMain }, { channel, requestChannel, value }) => {
    const state = globalThis as MainFixture
    const now = Date.now()
    value.health.history = value.health.history.map((probe, index, history) => ({ ...probe, checkedAt: now - (history.length - index - 1) * 5000 }))
    value.health.lastCheckedAt = now
    value.health.lastSuccessAt = now
    value.resources.sampledAt = now - 5000
    value.resources.processTree.sampledAt = now - 5000
    value.storage.scannedAt = now
    let sampledAt = value.resources.sampledAt
    state.__engineStatusFixture.monitorInputs = []
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, input: { refresh?: boolean; refreshResources?: boolean; refreshStorage?: boolean }) => {
      state.__engineStatusFixture.monitorInputs.push(input)
      sampledAt += 5000
      return { ...value, identity: JSON.stringify(['embedded', 'http://127.0.0.1:1', 'resource-settings-fixture', null, 100, null]), resources: { ...value.resources, sampledAt, cpu: { ...value.resources.cpu, percent: 20 + state.__engineStatusFixture.monitorInputs.length }, processTree: { ...value.resources.processTree, sampledAt } } }
    })
    // The faked snapshot is an embedded engine, so the real host would reject
    // every engine request as "connection switched". Serve the cached runtime
    // read here, exactly as the engine does for the event-loop trend.
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (event: unknown, input: { method: string; path: string }) => unknown> })._invokeHandlers
    const originalRequest = handlers.get(requestChannel)
    state.__engineStatusFixture.requestHandler = originalRequest
    let runtimeReads = 0
    ipcMain.removeHandler(requestChannel)
    ipcMain.handle(requestChannel, (event, input) => {
      if (input.method !== 'GET' || !input.path.startsWith('/performance/runtime')) return originalRequest?.(event, input)
      runtimeReads += 1
      return { ok: true, code: 200, message: '', data: { schemaVersion: 1, instanceId: 'resource-settings-fixture', pid: 100, sampledAt: Date.now(), uptimeMs: 3_600_000 + runtimeReads * 5000,
        collection: { minIntervalMs: 5000, idleTimeoutMs: 15000, delayResolutionMs: 20 },
        memory: { rssBytes: 300_000_000, heapUsedBytes: 60_000_000, heapTotalBytes: 90_000_000, heapLimitBytes: 4_000_000_000, externalBytes: 2_000_000, arrayBuffersBytes: 1_000_000 },
        eventLoop: { state: 'available', intervalMs: 5000, utilization: 0.02 + (runtimeReads % 7) * 0.012, delay: { meanMs: 1.2, p95Ms: 2.4, maxMs: 4.1 } } } }
    })
  }, { channel: IPC.invoke.engineDiagnostics, requestChannel: IPC.invoke.engineRequest, value: fixture })
  await snapshot({ mode: 'embedded', phase: 'ready', baseUrl: 'http://127.0.0.1:1', port: 1, pid: 100, instanceId: 'resource-settings-fixture', accountId: null, dataDir: null })
  await page.getByRole('button', { name: '引擎监控', exact: true }).click()
  const monitor = page.locator('.work-page--monitor')
  await expect(monitor.locator('.engine-resource__metric')).toHaveCount(6)
  await expect(monitor.locator('.engine-resource__metric > header > span')).toHaveText(['CPU', '内存 · 工作集 RSS', '进程读取 I/O', '进程写入 I/O', '事件循环利用率', '心跳延迟'])
  await expect(monitor.locator('.engine-pulse__bars i')).toHaveCount(60)
  await expect(monitor.locator('.engine-pulse__bars i[data-state="empty"]')).toHaveCount(48)
  await expect(monitor.locator('.engine-pulse__bars i[data-state="fail"]')).toHaveCount(3)
  await expect(monitor.getByRole('region', { name: '引擎概览' })).toContainText('0 / 3')
  const table = monitor.locator('.engine-processes__table')
  await expect(table.locator('tbody tr')).toHaveCount(3)
  await expect(table.locator('tbody th')).toHaveText(['engine.exe', 'indexer.exe', 'search.exe'])
  await monitor.getByRole('button', { name: '按CPU排序', exact: true }).click()
  await expect(table.locator('thead th').nth(1)).toHaveAttribute('aria-sort', 'descending')
  await expect(table.locator('tbody th')).toHaveText(['search.exe', 'engine.exe', 'worker.exe'])
  await monitor.getByRole('button', { name: '按CPU排序', exact: true }).click()
  await expect(table.locator('tbody th')).toHaveText(['plugin.exe', 'indexer.exe', 'worker.exe'])
  await monitor.getByRole('button', { name: '展开其余 2 项', exact: true }).click()
  await expect(table.locator('tbody tr')).toHaveCount(5)
  await monitor.getByRole('button', { name: '收起 · 仅显示前 3 项', exact: true }).click()
  await expect(table.locator('tbody tr')).toHaveCount(3)
  await expect(monitor.locator('.engine-sparkline__line')).toHaveCount(6)
  await expect(monitor.locator('.engine-sparkline__line').first()).not.toHaveAttribute('d', '')
  await expect(monitor.locator('.engine-sparkline__area').first()).not.toHaveAttribute('d', '')
  // The trend is line and area only; no end marker sits on the newest point.
  await expect(monitor.locator('.engine-sparkline__dot')).toHaveCount(0)
  // A fresh page holds one reading: the line opens at zero on the baseline one
  // slot left of the right edge and ends on the newest point, so the first
  // reading already shows a rise and nothing stretches across the window.
  const points = (await monitor.locator('.engine-sparkline__line').first().getAttribute('d') ?? '').split(' ').map(part => part.slice(1).split(',').map(Number))
  expect(points[0][0]).toBeGreaterThan(0)
  expect(points[0][1]).toBe(32)
  expect(points.at(-1)?.[0]).toBe(200)
  // Only a bottom baseline remains: no vertical or mid-height grid lines, and
  // every baseline stroke sits on the bottom edge of the window.
  await expect(monitor.locator('.engine-sparkline__grid')).toHaveCount(0)
  const readBaseline = (): Promise<Array<{ y1: number; y2: number; x1: number; x2: number; sampled: boolean }>> => monitor.locator('.engine-sparkline__baseline line').evaluateAll(lines => lines.map(line => ({
    y1: Number(line.getAttribute('y1')), y2: Number(line.getAttribute('y2')),
    x1: Number(line.getAttribute('x1')), x2: Number(line.getAttribute('x2')),
    sampled: line.classList.contains('engine-sparkline__baseline-sampled')
  })))
  const baseline = await readBaseline()
  expect(baseline.length).toBeGreaterThanOrEqual(6)
  expect(baseline.every(line => line.y1 === 32 && line.y2 === 32)).toBe(true)
  // The unsampled part of the window is one dashed placeholder across the full
  // width; the solid span appears under the data once a second sample lands.
  expect(baseline.filter(line => !line.sampled).every(line => line.x1 === 0 && line.x2 === 200)).toBe(true)
  await expect(monitor.locator('.engine-resource__metric').nth(4).locator('strong')).not.toHaveText('不可用')
  await monitor.getByRole('button', { name: '刷新存储用量', exact: true }).click()
  await expect.poll(() => app!.evaluate(() => (globalThis as MainFixture).__engineStatusFixture.monitorInputs)).toContainEqual({ refreshStorage: true })
  await expect.poll(async () => (await readBaseline()).filter(line => line.sampled).length).toBeGreaterThanOrEqual(1)
  const sampledSpan = (await readBaseline()).filter(line => line.sampled)
  expect(sampledSpan.every(line => line.x2 === 200 && line.x1 >= 0 && line.x1 < 200)).toBe(true)
  // The two columns share one height; a short process list must not float.
  const columns = monitor.locator('.engine-resource__grid > *')
  await expect(columns).toHaveCount(2)
  const heights = await columns.evaluateAll(elements => elements.map(element => Math.round(element.getBoundingClientRect().height)))
  expect(Math.abs(heights[0] - heights[1])).toBeLessThanOrEqual(1)
  // The status is plain text like every other fact, not a filled capsule.
  const status = monitor.locator('.engine-monitor__status')
  await expect(status).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(status).toHaveCSS('border-top-style', 'none')
  await expect(status).toHaveCSS('box-shadow', 'none')
  // Both page-level disclosures are the same card, and the title stays above
  // its own body once expanded.
  const runtime = monitor.locator('details.engine-runtime'), identity = monitor.locator('details.engine-monitor__identity')
  await expect(runtime).toHaveClass(/engine-disclosure/); await expect(identity).toHaveClass(/engine-disclosure/)
  await expect(runtime.locator('.engine-disclosure__body')).toBeHidden()
  // The runtime panel stays plain readings: trends live in the six cards above,
  // not inside this disclosure.
  await runtime.locator('summary').click()
  await expect(runtime.locator('.engine-runtime__stats')).toBeVisible()
  await expect(runtime.locator('.engine-runtime__stats > div')).toHaveCount(5)
  await expect(runtime.locator('.engine-runtime__stats .engine-sparkline')).toHaveCount(0)
  const runtimeShot = info.outputPath('monitor-runtime-expanded.png')
  await runtime.screenshot({ path: runtimeShot, animations: 'disabled' }); await info.attach('monitor-runtime-expanded', { path: runtimeShot, contentType: 'image/png' })
  await runtime.locator('summary').click()
  await expect(runtime.locator('.engine-disclosure__body')).toBeHidden()
  await identity.locator('summary').click()
  await expect(identity.locator('.engine-disclosure__body')).toBeVisible()
  // Layout offsets, not screen rects: the disclosure slides in by a few pixels
  // and a mid-transition measurement would read a false overlap.
  const gap = await identity.evaluate(element => {
    const summary = element.querySelector('summary')!, body = element.querySelector<HTMLElement>('.engine-disclosure__body')!
    return body.offsetTop - (summary.offsetTop + summary.offsetHeight)
  })
  expect(gap).toBeGreaterThanOrEqual(0)
  await identity.locator('summary').click()
  await expect(identity.locator('.engine-disclosure__body')).toBeHidden()
  for (const appearance of ['dark', 'light']) {
    await page.evaluate(appearance => { document.documentElement.dataset.appearance = appearance }, appearance)
    await page.mouse.move(4, 4)
    expect(await monitor.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    const path = info.outputPath(`monitor-compact-${appearance}.png`)
    await page.screenshot({ path, animations: 'disabled' }); await info.attach(`monitor-compact-${appearance}`, { path, contentType: 'image/png' })
  }
  await page.getByRole('complementary', { name: '应用导航', exact: true }).getByRole('button', { name: '工作台', exact: true }).click()
  await expect(monitor).toHaveCount(0)
  await app!.evaluate(({ ipcMain }, { requestChannel }) => {
    const state = globalThis as MainFixture
    ipcMain.removeHandler(requestChannel)
    if (state.__engineStatusFixture.requestHandler) ipcMain.handle(requestChannel, state.__engineStatusFixture.requestHandler)
  }, { requestChannel: IPC.invoke.engineRequest })
})

test('监控页回放启动阶段的引擎输出', async () => {
  const marker = `engine-startup-${Date.now()}`
  await app!.evaluate(({ ipcMain }, { channel, marker }) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, () => [
      { level: 'error', line: marker, ts: Date.now() }
    ])
  }, { channel: IPC.invoke.engineGetLogHistory, marker })
  await snapshot({ mode: 'embedded', phase: 'ready', baseUrl: 'http://127.0.0.1:1', port: 1, pid: 100, instanceId: 'fixture', dataDir: null })
  await page.reload()
  await expect(bar()).toContainText('引擎：就绪')
  await page.getByRole('button', { name: '引擎监控', exact: true }).click()
  const monitor = page.locator('.work-page--monitor')
  await monitor.locator('.engine-monitor__logs > summary').click()
  await expect(monitor.getByRole('region', { name: '引擎输出', exact: true })).toContainText(marker)
  await app!.evaluate(({ ipcMain }, channel) => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, () => [])
  }, IPC.invoke.engineGetLogHistory)
})

test('监控页首份样本到达前只显示读取中，不显示不可用', async ({}, info) => {
  const fixture: EngineDiagnostics = {
    identity: '',
    health: { history: [{ checkedAt: 1700000000000, latencyMs: 5, ok: true, consecutiveFailures: 0 }], lastSuccessAt: 1700000000000, lastCheckedAt: 1700000000000, lastLatencyMs: 5, consecutiveFailures: 0, checkIntervalMs: 5000, failureThreshold: 3, activeStreams: 0 },
    resources: { sampledAt: Date.now() - 5000, scope: 'engine-process', state: 'available', pid: 100,
      cpu: { percent: 12, intervalMs: 5000, normalization: 'one-logical-core' }, memory: { rssBytes: 256 * 1024 * 1024, privateBytes: 180 * 1024 * 1024 },
      io: { readBytes: 2048, writeBytes: 1024, readBytesPerSecond: 1024, writeBytesPerSecond: 512 }, hostMemory: { totalBytes: 32 * 1024 ** 3, availableBytes: 8 * 1024 ** 3 }, disk: { totalBytes: 1000, availableBytes: 400, path: 'C:/' },
      processTree: { state: 'unavailable', reason: 'fixture', rootPid: null, rootIdentity: null, partial: false, processes: [], totals: { count: 0, cpu: { percent: null, intervalMs: null }, memory: { rssBytes: null, privateBytes: null }, io: { readBytes: null, writeBytes: null, readBytesPerSecond: null, writeBytesPerSecond: null } }, sampledAt: null, collection: { durationMs: 0, cached: false } }, collection: { durationMs: 1, cached: false }
    },
    storage: { state: 'unavailable', reason: 'fixture', path: null, totalBytes: null, files: 0, categories: [], partial: false, scannedAt: null, durationMs: 0, cached: false }
  }
  // Hold both reads open so the page sits on its very first frame. The shared
  // main process keeps serving later tests, so both handlers are restored.
  await app!.evaluate(({ ipcMain }, { channel, requestChannel, value }) => {
    const state = globalThis as MainFixture
    state.__engineStatusFixture.monitorInputs = []
    state.__engineStatusFixture.releaseDiagnostics = undefined
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (event: unknown, input: { method: string; path: string }) => unknown> })._invokeHandlers
    const originalRequest = handlers.get(requestChannel)
    state.__engineStatusFixture.requestHandler = originalRequest
    state.__engineStatusFixture.diagnosticsHandler = handlers.get(channel)
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, () => new Promise(resolve => {
      state.__engineStatusFixture.releaseDiagnostics = () => resolve({ ...value, identity: JSON.stringify(['embedded', 'http://127.0.0.1:1', 'resource-settings-fixture', null, 100, null]) })
    }))
    ipcMain.removeHandler(requestChannel)
    ipcMain.handle(requestChannel, (event, input) => {
      if (input.method !== 'GET' || !input.path.startsWith('/performance/runtime')) return originalRequest?.(event, input)
      return new Promise(() => {})
    })
  }, { channel: IPC.invoke.engineDiagnostics, requestChannel: IPC.invoke.engineRequest, value: fixture })
  await snapshot({ mode: 'embedded', phase: 'ready', baseUrl: 'http://127.0.0.1:1', port: 1, pid: 100, instanceId: 'resource-settings-fixture', accountId: null, dataDir: null })
  await page.getByRole('button', { name: '引擎监控', exact: true }).click()
  const monitor = page.locator('.work-page--monitor'), resource = monitor.locator('.engine-resource')
  await expect(monitor.locator('.engine-resource__metric')).toHaveCount(6)
  await expect(resource).toHaveAttribute('data-pending', 'true')
  // Nothing is known yet, so nothing may claim to be unavailable.
  await expect(resource).not.toContainText('不可用')
  await expect(monitor.locator('.engine-resource__metric-body > strong')).toHaveText(Array.from({ length: 6 }, () => '正在读取…'))
  await expect(monitor.locator('.engine-resource__capacity strong')).toHaveText(['正在读取…', '正在读取…'])
  await expect(monitor.locator('.engine-resource__scope')).toContainText('正在读取首份样本')
  await expect(monitor.locator('.engine-resource__footer')).toContainText('正在读取首份资源样本')
  const path = info.outputPath('monitor-first-screen.png')
  await page.screenshot({ path, animations: 'disabled' }); await info.attach('monitor-first-screen', { path, contentType: 'image/png' })
  await app!.evaluate(() => (globalThis as MainFixture).__engineStatusFixture.releaseDiagnostics?.())
  await expect(resource).not.toHaveAttribute('data-pending', 'true')
  await expect(monitor.locator('.engine-resource__metric-body > strong').first()).toHaveText('12.0%')
  await app!.evaluate(({ ipcMain }, { channel, requestChannel }) => {
    const state = globalThis as MainFixture
    for (const [target, previous] of [[requestChannel, state.__engineStatusFixture.requestHandler], [channel, state.__engineStatusFixture.diagnosticsHandler]] as const) {
      ipcMain.removeHandler(target)
      if (previous) ipcMain.handle(target, previous)
    }
    state.__engineStatusFixture.requestHandler = undefined
    state.__engineStatusFixture.diagnosticsHandler = undefined
    state.__engineStatusFixture.releaseDiagnostics = undefined
  }, { channel: IPC.invoke.engineDiagnostics, requestChannel: IPC.invoke.engineRequest })
})

test('深浅色和窄窗下底栏状态悬停无背景且不溢出', async ({}, info) => {
  for (const appearance of ['light', 'dark']) for (const width of [1320, 620]) {
    await page.evaluate(appearance => { document.documentElement.dataset.appearance = appearance }, appearance)
    await windowSize(width)
    const bounds = await bar().boundingBox(), engineBounds = await engine().boundingBox()
    expect(bounds).not.toBeNull(); expect(engineBounds).not.toBeNull()
    expect(engineBounds!.x - bounds!.x).toBeLessThan(20)
    expect(engineBounds!.width).toBeLessThan(160)
    await expect(engine().getByRole('button')).toHaveCount(1)
    expect(await bar().evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    const status = engine().getByRole('button', { name: '引擎：就绪', exact: true })
    await expect(status).toBeInViewport({ ratio: 1 })
    await status.hover()
    await expect(status).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    const path = info.outputPath(`engine-status-${appearance}-${width}.png`)
    await page.screenshot({ path, animations: 'disabled' })
    await info.attach(`engine-status-${appearance}-${width}`, { path, contentType: 'image/png' })
  }
})
