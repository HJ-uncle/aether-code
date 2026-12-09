/** Real Electron with an isolated engine fixture: empty and long model lists,
 * selection, explicit details, management commands, and light/dark geometry.
 * AETHER_E2E_APP_ENTRY can select an independently built application snapshot. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { EngineModel } from '../src/renderer/src/core/engine/models'
import { engineStorageKey, sessionStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp')
const codeId = 'picker-code', sessionId = 'work-picker', token = 'disposable-picker-ui-token'
const remoteRoot = '/remote/picker-ui', now = Date.now() - 1000
const titles = new Map([[codeId, 'Code 模型选择测试'], [sessionId, 'Work 模型选择测试']])
const alphaId = 'fixture-reasoner-v2', betaId = 'fixture-writer-v1'
const alphaConnection = 'record-alpha', alternateConnection = 'record-alpha-alternate'
const model = (id: string, modelId: string, displayName: string, provider: string): EngineModel => ({
  id, modelId, displayName, provider, tenantId: 'picker-fixture', apiKey: '...fixture-secret',
  baseUrl: 'https://fixture.example.invalid/v1', isEnabled: true, createdAt: now, updatedAt: now
})
const configuredModels: EngineModel[] = [
  { ...model(alphaConnection, alphaId, '深度推理', 'deepseek'), apiFormat: 'openai', version: '2026-11',
    capabilities: { contextWindow: 200_000, thinking: true, vision: true, toolCalling: true },
    resolvedCapabilities: { contextWindow: 200_000, thinking: true, vision: false, toolCalling: true }, effectiveContextWindow: 128_000 },
  { ...model('record-beta', betaId, '轻快写作', 'openai'), capabilities: { contextWindow: 64_000, thinking: false, toolCalling: true } },
  model(alternateConnection, alphaId, '自定义推理', 'custom'),
  model('record-unknown', 'fixture-unreported', '能力待确认', 'custom')
]
let catalog: EngineModel[] = []
const errors: string[] = [], forbidden: string[] = []
let app: ElectronApplication | undefined, page: Page, fixture = '', storageSource = ''
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const run = (id: string): RootRun | undefined => titles.has(id) ? {
  schemaVersion: 1, runId: `root-${id}`, sessionId: id, turnId: `turn-${id}`, userMessageId: `user-${id}`,
  assistantMessageId: `assistant-${id}`, seq: 1, version: 2, status: 'succeeded', modelId: '',
  pending: [], workspacePaths: [], createdAt: now, updatedAt: now, finishedAt: now
} : undefined
const history = (id: string) => titles.has(id) ? [
  { id: `user-${id}`, role: 'user', content: titles.get(id), createdAt: now, conversationId: `turn-${id}`, metadata: { rootRunId: `root-${id}` } },
  { id: `assistant-${id}`, role: 'assistant', content: '模型选择不会发送新请求。', createdAt: now + 1, conversationId: `turn-${id}`, metadata: { rootRunId: `root-${id}` } }
] : []
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  for await (const chunk of request) void chunk
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error('Unauthenticated fixture request')
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot: remoteRoot })); return }
  if (request.method !== 'GET') { forbidden.push(`${request.method} ${path}`); throw new Error(`Picker must not execute tasks or mutate engine configuration: ${path}`) }
  const rows = history(id), current = run(id)
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows,
      loadedTurnIds: users.map(row => row.id), revision: `${id}-stable`, mutationRevision: `${id}-stable`, backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'b'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'picker-ui-fixture' }
    : path === '/api/v1/models' ? catalog
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: true,
      history: rows, projection: [], run: current, runs: current ? [current] : [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run: current, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: current ? [current] : [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...titles].map(([sessionId, title]) => ({ sessionId, title, lastAt: now, messageCount: 2 }))
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'picker-fixture', sessionId: id,
      namespace: { id: 'picker-fixture-db', generation: 'one' }, transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 }, root: null, predecessor: null }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(current), agentId: null, metadata: null, agent: null }
    : path === '/api/v1/memory/settings' ? { sessionId: id, memoryScope: 'off', effectiveScope: 'off', enabled: true, globalEnabled: false, sessionDefaultEnabled: false, sessionOverride: null, sessionEnabled: false, effectiveScopes: [] }
    : path === '/api/v1/memory/preferences' ? { enabled: true, globalEnabled: false, sessionDefaultEnabled: false }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/workspace/directory' ? { root: remoteRoot, bindingEpoch: 'one', entries: [] }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] }
    : path === '/api/v1/settings' ? {} : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end('Picker fixture request failed') }) })

type Mode = 'work'
const menu = (): Locator => page.locator('.model-select-menu')
const options = (): Locator => menu().locator('.select__item:not([data-select-action])')
const detail = (name: string): Locator => page.getByRole('tooltip', { name: `${name}详情`, exact: true })
async function selectMode(mode: Mode): Promise<Locator> {
  const trigger = page.locator('.work-view .model-picker .select__trigger')
  await expect(trigger).toBeEnabled(); return trigger
}
async function openPicker(mode: Mode): Promise<Locator> {
  const trigger = await selectMode(mode); await trigger.click()
  await expect(menu()).toBeVisible(); return trigger
}
async function closePicker(): Promise<void> {
  if (await page.locator('.hover-detail').count()) {
    await page.keyboard.press('Escape')
    await expect(page.locator('.hover-detail')).toHaveCount(0)
  }
  await page.keyboard.press('Escape')
  await expect(menu()).toHaveCount(0)
}
const settingsSurface = (_mode: Mode): Locator => page.getByRole('dialog', { name: '设置', exact: true })
async function closeSettings(mode: Mode): Promise<void> {
  await settingsSurface(mode).getByRole('button', { name: '关闭', exact: true }).click()
  await expect(settingsSurface(mode)).toHaveCount(0)
}
async function manageModels(mode: Mode): Promise<Locator> {
  await openPicker(mode); await menu().locator('[data-select-action="manage"]').click()
  await expect(menu()).toHaveCount(0)
  const settings = settingsSurface(mode)
  await expect(settings.getByRole('tab', { name: '模型', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(settings.locator('.settings-view--models')).toBeVisible(); return settings
}
async function setWindow(width: number, height: number): Promise<void> {
  await app!.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0]; win.setMinimumSize(520, 600); win.setContentSize(size.width, size.height)
  }, { width, height })
  await expect.poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width, height })
}
async function setAppearance(appearance: 'light' | 'dark', mode: Mode): Promise<void> {
  await selectMode(mode)
  await page.locator('.menu-bar').getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('menuitem', { name: /^打开设置/ }).click()
  const settings = settingsSurface(mode)
  await settings.getByRole('tab', { name: '外观', exact: true }).click()
  await settings.getByRole('radio', { name: appearance === 'dark' ? '深色' : '浅色', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance)
  await closeSettings(mode)
}
async function assertFooter(): Promise<void> {
  const add = menu().locator('[data-select-action="add"]'), manage = menu().locator('[data-select-action="manage"]')
  await expect(add).toHaveText('添加模型…'); await expect(manage).toHaveText('管理模型…')
  const [choices, a, b] = await Promise.all([menu().locator('.select__options').boundingBox(), add.boundingBox(), manage.boundingBox()])
  if (!choices || !a || !b) throw new Error('Missing picker geometry')
  expect(choices.y + choices.height).toBeLessThanOrEqual(a.y + 1)
  expect(choices.y + choices.height).toBeLessThanOrEqual(b.y + 1)
  expect(Math.abs(a.y - b.y)).toBeLessThan(1)
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + 1)
}
async function selection(id: string): Promise<unknown> {
  return page.evaluate(({ key, id }) => JSON.parse(localStorage.getItem(key) ?? '{}')[id], {
    key: sessionStorageKey('aether:sessionModelSelections', storageSource), id
  })
}

test.describe.serial('模型选择器', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtures, { recursive: true }); fixture = mkdtempSync(join(fixtures, 'model-picker-profile-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    storageSource = engineStorageKey({ mode: 'remote', baseUrl: origin })
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: remoteRoot,
      autoStartEngine: true, lastSessionId: sessionId, lastFolder: '', lastModelId: '', appearance: 'light', thinkingMode: 'off' }))
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setContentSize(1440, 960); win.show(); win.focus() })
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
    await page.evaluate(({ key, sessionId, title, now }) => {
      localStorage.setItem(key, JSON.stringify({ tasks: [{ id: sessionId, title, status: 'done', draft: '', createdAt: now, updatedAt: now,
        workspacePath: null, modelId: '', attachments: [], sources: [] }], activeTaskId: sessionId, homeDraft: '' }))
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 50 }))
    }, { key: 'aether.work.state.v1:' + encodeURIComponent(storageSource), sessionId, title: titles.get(sessionId)!, now })
    await page.reload(); await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
    await expect(page.locator('.work-view')).toContainText('模型选择不会发送新请求。')
  })
  test.afterEach(async ({}, info) => {
    if (page && !page.isClosed()) {
      const path = info.outputPath('model-picker.png'); await page.screenshot({ path }); await info.attach('model-picker', { path, contentType: 'image/png' })
    }
    await info.attach('model-picker-requests', { body: JSON.stringify({ errors, forbidden }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([]); expect(forbidden).toEqual([])
  })
  test.afterAll(async () => {
    try { await app?.close() } finally {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtures || !basename(target).startsWith('model-picker-profile-')) throw new Error('Unsafe model-picker fixture cleanup')
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('空列表和空选择不生成默认项，Work 可打开添加及管理', async () => {
    for (const mode of ['work'] as const) {
      const trigger = await openPicker(mode)
      await expect(trigger.locator('.select__value')).toHaveText('选择模型')
      await expect(options()).toHaveCount(0)
      await expect(menu().getByRole('status')).toContainText('还没有配置模型')
      await assertFooter()
      await menu().locator('[data-select-action="add"]').click(); await expect(menu()).toHaveCount(0)
      const form = page.getByRole('dialog', { name: '添加模型', exact: true })
      await expect(form.getByRole('textbox', { name: '模型 ID', exact: true })).toBeVisible()
      await expect(form.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
      await form.getByRole('button', { name: '取消', exact: true }).click(); await expect(form).toHaveCount(0)
      const settings = await manageModels(mode)
      await expect(settings.locator('.settings-view--models')).toContainText('尚未配置模型')
      await closeSettings(mode)
    }
  })

  test('列表仅显示名称与服务商，共用上游 ID 的连接可以分别选择', async () => {
    catalog = configuredModels
    const settings = await manageModels('work')
    await settings.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(settings.getByRole('button', { name: '编辑', exact: true })).toHaveCount(4)
    await closeSettings('work')
    const trigger = await openPicker('work')
    await expect(trigger.locator('.select__value')).toHaveText('选择模型')
    await expect(options()).toHaveCount(4)
    await expect(menu().locator('.select__item[aria-current="true"]')).toHaveCount(0)
    await expect(options().locator('.select__item-head')).toHaveText(['深度推理', '轻快写作', '自定义推理', '能力待确认'])
    await expect(options().locator('.select__item-desc')).toHaveText(['DeepSeek', 'OpenAI 兼容', '自定义', '自定义'])
    await expect(options().filter({ hasText: /默认|fixture-/ })).toHaveCount(0)
    await assertFooter()
    await menu().getByRole('menuitem', { name: '自定义推理 自定义', exact: true }).click()
    await expect(menu()).toHaveCount(0)
    await expect(trigger.locator('.select__value')).toHaveText('自定义推理')
    await expect.poll(() => selection(sessionId)).toEqual({ modelId: alternateConnection, anchorRunId: `root-${sessionId}` })

    await openPicker('work')
    await menu().getByRole('menuitem', { name: '深度推理 DeepSeek', exact: true }).click()
    await expect(menu()).toHaveCount(0)
    await expect(trigger.locator('.select__value')).toHaveText('深度推理')
    await expect.poll(() => selection(sessionId)).toEqual({ modelId: alphaConnection, anchorRunId: `root-${sessionId}` })
  })

  test('同名网关模型以服务商区分，选择时保存各自的连接 ID', async () => {
    catalog = [...configuredModels,
      { ...model('gateway-record-one', 'shared-model', '共享模型', 'gateway:one'), apiKey: '', apiFormat: 'openai-responses' },
      { ...model('gateway-record-two', 'shared-model', '共享模型', 'gateway:two'), apiKey: '', apiFormat: 'openai-responses' }]
    const settings = await manageModels('work')
    await settings.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(settings.getByRole('button', { name: '编辑', exact: true })).toHaveCount(4)
    await expect(settings.getByRole('button', { name: /^测试网关模型/ })).toHaveCount(2)
    await closeSettings('work')
    await openPicker('work')
    await expect(options()).toHaveCount(6)
    await expect(menu().getByRole('menuitem', { name: '深度推理 DeepSeek', exact: true })).toHaveAttribute('aria-current', 'true')
    for (const gateway of ['one', 'two']) {
      const option = menu().getByRole('menuitem', { name: `共享模型 gateway:${gateway}`, exact: true })
      await expect(option.locator('.select__item-desc')).toHaveText(gateway)
      await option.click()
      await expect.poll(() => selection(sessionId)).toEqual({ modelId: `gateway-record-${gateway}`, anchorRunId: `root-${sessionId}` })
      await openPicker('work')
      await expect(option).toHaveAttribute('aria-current', 'true')
    }
    await closePicker()
  })

  test('详情可侧边悬停与键盘跟随阅读，选择后更新当前模型并关闭菜单', async () => {
    const trigger = await openPicker('work')
    const alpha = menu().getByRole('menuitem', { name: '深度推理 DeepSeek', exact: true })
    const beta = menu().getByRole('menuitem', { name: '轻快写作 OpenAI 兼容', exact: true })
    const alphaSelection = { modelId: alphaConnection, anchorRunId: `root-${sessionId}` }
    await alpha.click()
    await expect.poll(() => selection(sessionId)).toEqual(alphaSelection)
    await openPicker('work')
    await alpha.hover()
    const info = detail('深度推理')
    await expect(info).toBeVisible()
    await expect(info).toContainText('128,000 tokens'); await expect(info).toContainText('200,000 tokens')
    await expect(info).toContainText('2026-11'); await expect(info).toContainText('OpenAI 兼容')
    await expect(info.locator('.model-picker-detail__capabilities dt')).toHaveText(['思考', '图片理解', '视频', '音频'])
    await expect(info.locator('dl > div').filter({ has: page.getByText('图片理解', { exact: true }) })).toHaveText('图片理解不支持')
    await expect(info.locator('dl > div').filter({ has: page.getByText('思考', { exact: true }) })).toHaveText('思考支持')
    await expect(info.locator('dl > div').filter({ has: page.getByText('音频', { exact: true }) })).toHaveText('音频未声明')
    await expect(info).not.toContainText('工具调用'); await expect(info).not.toContainText(alphaId); await expect(info).not.toContainText('fixture-secret')
    await info.hover()
    await page.waitForTimeout(220); await expect(info).toBeVisible()
    await page.keyboard.press('Escape'); await expect(info).toHaveCount(0); await expect(menu()).toBeVisible()
    await closePicker(); await expect(trigger).toBeFocused()

    await page.keyboard.press('ArrowDown'); await expect(alpha).toBeFocused(); await expect(detail('深度推理')).toBeVisible()
    await page.keyboard.press('ArrowDown'); await expect(beta).toBeFocused()
    await expect(detail('轻快写作')).toBeVisible(); await expect(detail('深度推理')).toHaveCount(0)
    await expect(menu().getByRole('menu')).toHaveAttribute('data-keyboard-navigation', 'true')
    await page.keyboard.press('Enter'); await expect(menu()).toHaveCount(0); await expect(page.locator('.hover-detail')).toHaveCount(0)
    await expect(trigger).toBeFocused(); await expect(trigger.locator('.select__value')).toHaveText('轻快写作')
    await expect.poll(() => selection(sessionId)).toEqual({ modelId: betaId, anchorRunId: `root-${sessionId}` })
    await openPicker('work'); await expect(beta).toHaveAttribute('aria-current', 'true')
    await expect(menu().locator('.select__item[aria-current="true"]')).toHaveCount(1)
    await closePicker()
  })

  test('深浅色和窄窗口中的长列表不盖住触发器，侧边详情自动避让且命令始终可见', async ({}, testInfo) => {
    const longName = '长模型名称'.repeat(12), longProvider = 'long-gateway-name-'.repeat(4) + 'fixture'
    catalog = [...configuredModels, model('long-record', 'long-model', longName, `gateway:${longProvider}`),
      ...Array.from({ length: 20 }, (_, i) => model(`row-${i}`, `model-${i}`, `目录模型 ${i + 1}`, 'custom'))]
    const settings = await manageModels('work')
    await settings.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(settings.getByRole('button', { name: `测试网关模型 ${longName}`, exact: true })).toBeVisible()
    await closeSettings('work')

    for (const appearance of ['light', 'dark'] as const) {
      await setWindow(1440, 960); await setAppearance(appearance, 'work')
      for (const [width, height] of [[1440, 960], [640, 600]] as const) {
        await setWindow(width, height)
        const trigger = await openPicker('work')
        const panel = menu().getByRole('menu'), list = panel.locator('.select__options')
        await expect(options()).toHaveCount(catalog.length)
        await assertFooter()
        const name = list.getByRole('menuitem', { name: `${longName} gateway:${longProvider}`, exact: true })
        const truncation = await name.evaluate(row => {
          const head = row.querySelector<HTMLElement>('.select__item-head')!, desc = row.querySelector<HTMLElement>('.select__item-desc')!
          return { name: head.scrollWidth > head.clientWidth && getComputedStyle(head).textOverflow === 'ellipsis',
            provider: desc.scrollWidth > desc.clientWidth && getComputedStyle(desc).textOverflow === 'ellipsis' }
        })
        expect(truncation).toEqual({ name: true, provider: true })
        const [bounds, anchor] = await Promise.all([menu().boundingBox(), trigger.boundingBox()])
        if (!bounds || !anchor) throw new Error('Missing menu or trigger geometry')
        expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
        expect(bounds.y).toBeGreaterThanOrEqual(0); expect(bounds.y + bounds.height).toBeLessThanOrEqual(height)
        expect(bounds.y + bounds.height <= anchor.y || bounds.y >= anchor.y + anchor.height).toBe(true)
        const alpha = list.getByRole('menuitem', { name: '深度推理 DeepSeek', exact: true })
        await alpha.hover()
        const info = detail('深度推理'); await expect(info).toBeVisible()
        const geometry = await info.evaluate(element => {
          const rect = (node: Element) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width } }
          return { detail: rect(element), menu: rect(document.querySelector('.model-select-menu .select__panel')!),
            side: element.getAttribute('data-placement'), width: innerWidth, height: innerHeight, overflow: element.scrollWidth - element.clientWidth }
        })
        for (const box of [geometry.detail, geometry.menu]) {
          expect(box.left).toBeGreaterThanOrEqual(0); expect(box.right).toBeLessThanOrEqual(geometry.width)
          expect(box.top).toBeGreaterThanOrEqual(0); expect(box.bottom).toBeLessThanOrEqual(geometry.height)
        }
        expect(geometry.overflow).toBeLessThanOrEqual(1)
        if (geometry.width - geometry.menu.right - 14 >= geometry.detail.width) {
          expect(geometry.side).toBe('right'); expect(geometry.detail.left).toBeGreaterThan(geometry.menu.right)
        } else if (geometry.menu.left - 14 >= geometry.detail.width) {
          expect(geometry.side).toBe('left'); expect(geometry.detail.right).toBeLessThan(geometry.menu.left)
        } else expect(['above', 'below']).toContain(geometry.side)
        const screenshot = testInfo.outputPath(`model-menu-${appearance}-${width}.png`)
        await page.screenshot({ path: screenshot, animations: 'disabled' })
        await testInfo.attach(`${appearance}-${width}`, { path: screenshot, contentType: 'image/png' })
        const footerOffset = () => panel.evaluate(el =>
          el.querySelector('.select__actions')!.getBoundingClientRect().top - el.getBoundingClientRect().top)
        const before = await footerOffset()
        await list.evaluate(el => { el.scrollTop = el.scrollHeight })
        await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
        expect(Math.abs(await footerOffset() - before)).toBeLessThan(1)
        await assertFooter()
        await closePicker()
      }
    }
    await setWindow(1440, 960)
  })

  test('已配置视频和音频模型时展示独立分组，切换仅作用于对应媒体而不改变对话模型', async () => {
    const videoI2v: EngineModel = {
      ...model('video-i2v', 'minimax-h3-image-to-video', 'MiniMax 图生视频', 'fal'),
      modelKind: 'video',
      mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video', aspectRatio: '16:9', resolution: '720p', duration: '6s' }
    }
    const videoT2v: EngineModel = {
      ...model('video-t2v', 'veo-3-t2v', 'Veo 文生视频', 'fal'),
      modelKind: 'video',
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', aspectRatio: '16:9', resolution: '1080p', duration: '8s' }
    }
    const ttsModel: EngineModel = {
      ...model('audio-tts-1', 'eleven-multilingual-v2', 'ElevenLabs 配音', 'elevenlabs'),
      modelKind: 'audio',
      mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'Rachel', outputFormat: 'mp3_44100_128' }
    }
    const musicModel: EngineModel = {
      ...model('audio-music-1', 'minimax-music-3', 'MiniMax 音乐', 'fal'),
      modelKind: 'audio',
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '30s' }
    }
    const sttModel: EngineModel = {
      ...model('audio-stt-1', 'whisper-1', 'Whisper 转写', 'openai'),
      modelKind: 'audio',
      mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription' }
    }
    catalog = [...configuredModels, videoI2v, videoT2v, ttsModel, musicModel, sttModel]
    const settings = await manageModels('work')
    await settings.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(settings.locator('.settings-view--models')).toContainText('MiniMax 图生视频')
    await closeSettings('work')

    const trigger = await openPicker('work')
    // Ensure main chat model is selected first.
    await menu().getByRole('menuitem', { name: '深度推理 DeepSeek', exact: true }).click()
    await expect(trigger.locator('.select__value')).toHaveText('深度推理')
    await expect.poll(() => selection(sessionId)).toEqual({ modelId: alphaConnection, anchorRunId: `root-${sessionId}` })

    await openPicker('work')
    const videoGroup = menu().getByRole('group', { name: '视频模型', exact: true })
    const ttsGroup = menu().getByRole('group', { name: '音频模型 · 配音', exact: true })
    const musicGroup = menu().getByRole('group', { name: '音频模型 · 音乐', exact: true })
    await expect(videoGroup).toBeVisible()
    await expect(ttsGroup).toBeVisible()
    await expect(musicGroup).toBeVisible()
    // Transcription must not appear in composer model picker.
    await expect(menu()).not.toContainText('Whisper 转写')
    // Video items show their declared operation.
    await expect(videoGroup).toContainText('图生视频 · 需首帧')
    await expect(videoGroup).toContainText('文生视频')
    // Follow-default is selected initially for each media group, while only primary chat model has aria-current="true".
    await expect(menu().locator('.select__item[aria-current="true"]')).toHaveCount(1)
    await expect(videoGroup.locator('.select__item[data-media-selected="true"]')).toContainText('跟随设置默认')
    await expect(ttsGroup.locator('.select__item[data-media-selected="true"]')).toContainText('跟随设置默认')
    await expect(musicGroup.locator('.select__item[data-media-selected="true"]')).toContainText('跟随设置默认')

    // Hover a video item to confirm detail tooltip shows media facts.
    const veoOption = videoGroup.getByRole('menuitem', { name: /Veo 文生视频/ })
    await veoOption.hover()
    const videoInfo = detail('Veo 文生视频')
    await expect(videoInfo).toBeVisible()
    await expect(videoInfo).toContainText('仅本会话视频生成，不改对话模型')

    // Select Veo video model: primary trigger and persisted chat selection stay unchanged.
    await veoOption.click()
    await expect(menu()).toHaveCount(0)
    await expect(trigger.locator('.select__value')).toHaveText('深度推理')
    await expect.poll(() => selection(sessionId)).toEqual({ modelId: alphaConnection, anchorRunId: `root-${sessionId}` })

    // Reopen and select music model + opt out TTS; verify all three slots are independent.
    await openPicker('work')
    await expect(videoGroup.locator('.select__item[data-media-selected="true"]')).toContainText('Veo 文生视频')
    await musicGroup.getByRole('menuitem', { name: '音频模型 · 音乐 MiniMax 音乐 fal.ai', exact: true }).click()
    await expect(trigger.locator('.select__value')).toHaveText('深度推理')

    await openPicker('work')
    await ttsGroup.getByRole('menuitem', { name: /本轮不使用/ }).click()
    await expect(trigger.locator('.select__value')).toHaveText('深度推理')

    await openPicker('work')
    await expect(menu().locator('.select__item[aria-current="true"]')).toHaveCount(1)
    await expect(menu().getByRole('menuitem', { name: '深度推理 DeepSeek', exact: true })).toHaveAttribute('aria-current', 'true')
    await expect(videoGroup.locator('.select__item[data-media-selected="true"]')).toContainText('Veo 文生视频')
    await expect(musicGroup.locator('.select__item[data-media-selected="true"]')).toContainText('MiniMax 音乐')
    await expect(ttsGroup.locator('.select__item[data-media-selected="true"]')).toContainText('本轮不使用')

    // Disabling the explicitly selected video connection surfaces an inline unavailable marker without reverting to default.
    catalog = [...configuredModels, videoI2v, { ...videoT2v, isEnabled: false }, ttsModel, musicModel, sttModel]
    await closePicker()
    const settingsAfterDisable = await manageModels('work')
    await settingsAfterDisable.getByRole('button', { name: '刷新', exact: true }).click()
    await closeSettings('work')
    await openPicker('work')
    const brokenVideoRow = videoGroup.locator('.select__item[data-media-selected="true"]')
    await expect(brokenVideoRow).toContainText('Veo 文生视频')
    await expect(brokenVideoRow).toContainText('已停用')
    await expect(brokenVideoRow).toBeDisabled()
    await closePicker()
  })
})
