/** Real Electron: Default workspace message navigation advances through short turns,
 * loads the complete Work catalog while fetching only requested or nearby bodies,
 * respects boundaries and keyboard operation, and keeps its compact popover within
 * the reading pane in both appearances. Long conversations use a bounded turn window.
 * The isolated HTTP fixture does not send prompts or mutate conversation data. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

type Mode = 'work'
const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp', 'message-navigation')
const sessionId = 'work-message-nav', model = 'message-nav-fixture'
const token = 'disposable-message-navigation-token', workspaceRoot = '/remote/message-navigation'
// 21 轮 = 阈值 20 的上一档，保证雷达面板流程仍被覆盖。
const count = 21, now = Date.now() - 180_000
const session = (_mode: Mode): string => sessionId
const prompt = (index: number): string => `导航第 ${String(index + 1).padStart(2, '0')} 条：检查这一项。`
const userId = (id: string, index: number): string => `${id}-user-${index}`
const histories = new Map<string, EngineHistoryRow[]>(), runs = new Map<string, RootRun[]>()
for (const id of [sessionId]) {
  const roots = Array.from({ length: count }, (_, index): RootRun => ({
    schemaVersion: 1, runId: `${id}-run-${index}`, sessionId: id, turnId: `${id}-turn-${index}`,
    userMessageId: userId(id, index), assistantMessageId: `${id}-assistant-${index}`,
    seq: index + 1, version: 2, status: 'succeeded', modelId: model, pending: [], workspacePaths: [workspaceRoot],
    createdAt: now + index * 1000, updatedAt: now + index * 1000 + 100, finishedAt: now + index * 1000 + 100
  }))
  runs.set(id, roots)
  histories.set(id, roots.flatMap((run, index) => [
    { id: run.userMessageId, role: 'user', content: prompt(index), createdAt: run.createdAt,
      conversationId: run.turnId, metadata: { rootRunId: run.runId } },
    { id: run.assistantMessageId, role: 'assistant', content: `ANSWER_${index + 1}：已检查。`, createdAt: run.updatedAt,
      conversationId: run.turnId, metadata: { rootRunId: run.runId } }
  ]))
}
const errors: string[] = [], mutations: string[] = []
const reads: Array<{ sessionId: string; anchor: string | null; limit: number }> = []
let heldAnchor: string | undefined, held: { response: ServerResponse; body: string } | undefined
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
function releaseRead(nextAnchor?: string, preserveHeldAnchor = false): void {
  held?.response.end(held.body); held = undefined
  if (!preserveHeldAnchor) heldAnchor = nextAnchor
}
function appendServerTurn(id: string): number {
  const ownRuns = runs.get(id)!, index = ownRuns.length, previous = ownRuns.at(-1)!, createdAt = previous.createdAt + 1000
  const next: RootRun = { ...previous, runId: `${id}-run-${index}`, turnId: `${id}-turn-${index}`,
    userMessageId: userId(id, index), assistantMessageId: `${id}-assistant-${index}`, seq: index + 1,
    createdAt, updatedAt: createdAt + 100, finishedAt: createdAt + 100 }
  runs.set(id, [...ownRuns, next])
  histories.set(id, [...histories.get(id)!,
    { id: next.userMessageId, role: 'user', content: prompt(index), createdAt,
      conversationId: next.turnId, metadata: { rootRunId: next.runId } },
    { id: next.assistantMessageId, role: 'assistant', content: `ANSWER_${index + 1}：后台新增消息。`, createdAt: createdAt + 100,
      conversationId: next.turnId, metadata: { rootRunId: next.runId } }
  ])
  return index
}
// A durable, disconnected stream can advance while there is no subscriber.
let live: { cursor: number; text: string; resumes: (string | null)[]; stream?: ServerResponse } | undefined
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  const rows = histories.get(id) ?? [], ownRuns = runs.get(id) ?? [], current = ownRuns.at(-1) ?? null
  if (path === '/api/v1/codegraph/activate' && request.method === 'POST') { response.end(envelope({ leaseRequired: false })); return }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot })); return }
  if (path === '/api/v1/chat/stream' && request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (!live) { response.end('data: [DONE]\n\n'); return }
    live.resumes.push(url.searchParams.get('lastEventId'))
    live.stream = response
    response.flushHeaders(); return
  }
  if (request.method !== 'GET') { mutations.push(`${request.method} ${path}`); throw new Error(`Navigation must not mutate ${path}`) }
  if (live && current && path === '/api/v1/chat/snapshot') {
    if (url.searchParams.get('liveDisplay') !== '1' || url.searchParams.get('displayMode') !== 'window' ||
      url.searchParams.get('initialDisplay') !== '1') throw new Error('Live window was not requested')
    response.end(envelope({ schemaVersion: 1, sessionId: id, source: 'live', eventId: 'live:' + live.cursor,
      finished: current.status === 'waiting', history: rows.slice(-2, -1), projection: [{ run: current }, { content: live.text }],
      run: current, executionRun: current, runs: ownRuns.slice(-12), subagentRuns: [], todos: [], changes: [], commandJobs: [],
      displayHistory: { schemaVersion: 1, grouping: 'root', turns: rows.filter(row => row.role === 'user').map(row => ({
        userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
        messagesFromHistory: true, pageTruncated: true, loadedTurnIds: [current.userMessageId],
        revision: id + '-stable', mutationRevision: 'unchanged', backend: 'jsonl', completeness: 'complete' } }))
    return
  }
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user'), anchor = url.searchParams.get('anchorMessageId')
    const limit = Number(url.searchParams.get('limit') ?? 2)
    const start = anchor ? users.findIndex(row => row.id === anchor) : Math.max(0, users.length - limit)
    if (start < 0) throw new Error(`Missing requested turn ${anchor}`)
    const selected = users.slice(start, start + limit), ids = new Set(selected.map(row => row.conversationId))
    reads.push({ sessionId: id, anchor, limit })
    const body = envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({
      userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: rows.filter(row => ids.has(row.conversationId)), loadedTurnIds: selected.map(row => row.id),
      revision: `${id}-stable`, mutationRevision: 'unchanged', backend: 'jsonl', completeness: 'complete' })
    if (id === sessionId && anchor === heldAnchor) { held = { response, body }; return }
    response.end(body); return
  }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'e'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'message-navigation' }
    : path === '/api/v1/models' ? [{ id: model, modelId: model, provider: 'openai', displayName: '消息导航测试模型', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: true,
      history: id === sessionId ? rows.slice(-4) : rows, projection: [], run: current, runs: ownRuns, subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: current?.status === 'running', finished: current?.status !== 'running', run: current, lastEventId: live ? 'live:' + live.cursor : null }
    : path === '/api/v1/chat/runs' ? { runs: ownRuns }
    : path === '/api/v1/conversation/history' ? (id === sessionId ? rows.slice(-4) : rows)
    : path === '/api/v1/conversation/sessions' ? [{ sessionId, title: '消息导航', lastAt: now, messageCount: histories.get(sessionId)!.length }]
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'nav-test', sessionId: id,
      namespace: { id: 'nav-test-db', generation: 'one' }, transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 }, root: null, predecessor: null }
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, bindingEpoch: 'one', entries: [] }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

let app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = ''
const surface = (_mode: Mode): Locator => page.locator('.work-view')
const nav = (mode: Mode): Locator => surface(mode).getByRole('navigation', { name: '消息导航', exact: true })
const scroller = (mode: Mode): Locator => surface(mode).locator('.work-conversation__scroll')
const row = (mode: Mode, index: number): Locator => nav(mode).locator(`[data-nav-index="${index}"]`)
const turnId = (mode: Mode, index: number, targetSessionId = session(mode)): string => `message:${userId(targetSessionId, index)}`

async function seed(mode: Mode, targetSessionId = session(mode), preserveReadHold = false): Promise<void> {
  releaseRead(undefined, preserveReadHold)
  await app!.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 900) })
  await page.evaluate(({ key, id, model, workspaceRoot, now }) => {
    window.dispatchEvent(new Event('blur'))
    const state = { tasks: [{ id, title: 'Work 消息导航', status: 'done', draft: '', mentions: [],
      createdAt: now, updatedAt: now, workspacePath: workspaceRoot, modelId: model, attachments: [], sources: [] }], activeTaskId: id, homeSources: [] }
    if (!window.aether.storage.set(key, state)) throw new Error('Unable to seed the isolated session list')
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }))
  }, { key: storageKey, id: sessionId, model, workspaceRoot, now })
  await expect.poll(() => page.evaluate(async key => {
    const stored = (await window.aether.storage.loadAll()).entries[key] as { activeTaskId?: string }
    return stored?.activeTaskId
  }, storageKey)).toBe(sessionId)
  await page.reload(); await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
  const expectedCount = runs.get(targetSessionId)!.length
  await expect(nav(mode)).toHaveAttribute('data-variant', 'waves')
  await expect(nav(mode).locator('.chat__nav-waves')).toHaveAttribute('data-nav-count', String(expectedCount))
  await expect(nav(mode).locator('[data-nav-index]')).toHaveCount(Math.min(40, expectedCount))
  await expect(scroller(mode)).toContainText(live?.text ?? `ANSWER_${expectedCount}`, { useInnerText: true })
  await page.locator('html').evaluate(element => element.setAttribute('data-appearance', 'light'))
}
async function assertTarget(mode: Mode, index: number, targetSessionId = session(mode)): Promise<void> {
  const id = turnId(mode, index, targetSessionId)
  await expect(scroller(mode).locator(`[data-turn-id="${id}"]`).first()).toBeVisible()
  // Wait through scroll callbacks and host layout effects. A transient active
  // class alone would pass while the next frame silently selects another turn.
  await scroller(mode).evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(row(mode, index)).toHaveAttribute('aria-current', 'true')
  await expect.poll(async () => scroller(mode).evaluate((container, id) => {
    const anchor = Array.from(container.querySelectorAll<HTMLElement>('[data-turn-id]')).find(node => node.dataset.turnId === id)
    if (!anchor) return Number.POSITIVE_INFINITY
    const top = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
    const expected = Math.min(Math.max(0, top - 8), Math.max(0, container.scrollHeight - container.clientHeight))
    return Math.abs(container.scrollTop - expected)
  }, id)).toBeLessThanOrEqual(3)
}
async function select(mode: Mode, index: number, targetSessionId = session(mode)): Promise<void> {
  await row(mode, index).click(); await assertTarget(mode, index, targetSessionId)
}

test.describe.serial('默认工作台消息导航', () => {
  test.beforeAll(async () => {
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    storageKey = 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin }))
    mkdirSync(fixtures, { recursive: true }); fixture = mkdtempSync(join(fixtures, 'message-navigation-profile-'))
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: workspaceRoot,
      autoStartEngine: true, lastSessionId: sessionId, lastFolder: '', lastModelId: model, appearance: 'light', thinkingMode: 'off' }))
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 900); window.show(); window.focus() })
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  })
  test.afterEach(async ({}, info) => {
    releaseRead()
    if (info.status !== info.expectedStatus && page && !page.isClosed()) {
      const path = info.outputPath('message-navigation-failure.png'); await page.screenshot({ path }); await info.attach('失败时页面', { path, contentType: 'image/png' })
    }
    await info.attach('navigation-http', { body: JSON.stringify({ errors, mutations, reads }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([]); expect(mutations).toEqual([])
  })
  test.afterAll(async () => {
    releaseRead()
    try { await app?.close() } finally {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtures || !basename(target).startsWith('message-navigation-profile-')) throw new Error(`Unsafe cleanup ${target}`)
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('Work 初次加载完整目录和尾部正文，导航按需读取未加载目标', async () => {
    const beforeSeed = reads.length
    await seed('work')
    const host = scroller('work').locator('.conversation-turn-window')
    await expect(host).toHaveAttribute('data-window-count', String(count))
    await expect(host).toHaveAttribute('data-virtualized', 'true')
    // This legacy engine sends the two-row tail and a separate ten-turn display page.
    await expect(host.locator('.work-conversation-turn').first()).toBeVisible()
    expect(await host.locator('.work-conversation-turn').count()).toBeLessThan(count)
    await expect(scroller('work')).toContainText(`ANSWER_${count}：已检查。`)
    await expect.poll(() => reads.slice(beforeSeed).filter(read => read.sessionId === sessionId && read.anchor === null).length).toBe(1)
    expect(reads.slice(beforeSeed).filter(read => read.sessionId === sessionId)[0]).toEqual({ sessionId, anchor: null, limit: 10 })
    // 较早轮次的正文可以后续补齐，但每个轮次只能读一次。
    await expect.poll(() => {
      const anchors = reads.slice(beforeSeed).filter(read => read.sessionId === sessionId && read.anchor !== null).map(read => read.anchor)
      return new Set(anchors).size === anchors.length
    }).toBe(true)
    const cachedReadCount = reads.length
    await select('work', 18)
    for (const index of [17, 16, 15]) {
      await nav('work').getByRole('button', { name: '上一条', exact: true }).click(); await assertTarget('work', index)
    }
    for (const index of [16, 17, 18]) {
      await nav('work').getByRole('button', { name: '下一条', exact: true }).click(); await assertTarget('work', index)
    }
    expect(reads.length, 'cached tail navigation must not reread bodies').toBe(cachedReadCount)
    const firstNavigationReadCount = reads.filter(read => read.anchor === userId(sessionId, 0)).length
    await select('work', 0); await expect(nav('work').getByRole('button', { name: '上一条', exact: true })).toBeDisabled()
    expect(firstNavigationReadCount).toBe(0)
    expect(reads.filter(read => read.anchor === userId(sessionId, 0))).toHaveLength(1)
    await expect(scroller('work').locator(`[data-turn-id="${turnId('work', 0)}"]`)).toContainText('ANSWER_1：已检查。')
    await select('work', count - 1); await expect(nav('work').getByRole('button', { name: '下一条', exact: true })).toBeDisabled()
    await select('work', 0)
    await expect(host.locator(`[data-turn-id="${turnId('work', 0)}"]`)).toContainText('ANSWER_1：已检查。')
    expect(reads.filter(read => read.anchor === userId(sessionId, 0)), 'the cached first turn must not be read twice').toHaveLength(1)
    expect(reads.slice(beforeSeed).filter(read => read.anchor === null), 'returning to the cached tail must not reread it').toHaveLength(1)
  })

  test('Work 未加载正文迟到返回时保留最新导航意图', async () => {
    heldAnchor = userId(sessionId, 0)
    await seed('work', sessionId, true)
    await row('work', 0).click()
    await expect.poll(() => Boolean(held)).toBe(true)
    await expect(row('work', 0)).toHaveAttribute('aria-current', 'true')
    await expect(scroller('work')).not.toContainText('ANSWER_1：')
    await row('work', count - 1).click()
    await assertTarget('work', count - 1)
    releaseRead()
    // Electron receives HTTP replies over IPC, not Playwright's network stack.
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    await assertTarget('work', count - 1)
    await expect(row('work', 0)).not.toHaveAttribute('aria-current', 'true')
    await select('work', 0)
    await expect(scroller('work')).toContainText('ANSWER_1：已检查。')
  })

  test('Work 21轮长正文按内容体量限制挂载并准确跳转', async () => {
    const original = histories.get(sessionId)!
    const body = '这是用于测试消息虚拟化的长正文。'.repeat(512)
    histories.set(sessionId, original.map(item => item.role === 'assistant'
      ? { ...item, content: `${item.content}\n\n${body}` } : item))
    try {
      await page.addInitScript(() => {
        const samples: number[][] = []
        Object.assign(window, { openingFrames: samples })
        const sample = (): void => {
          const pane = document.querySelector<HTMLElement>('.work-conversation__scroll')
          const host = pane?.querySelector<HTMLElement>('[data-virtualized="true"]')
          if (pane && host) samples.push([Number(host.dataset.windowCount), Number(host.dataset.layoutCount) - Number(host.dataset.windowEnd),
            Math.round(pane.scrollHeight - pane.clientHeight - pane.scrollTop), Number(host.textContent?.includes('ANSWER_21：'))])
          if (samples.length < 4) requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
      })
      await seed('work')
      const frames = () => page.evaluate(() => (window as Window & { openingFrames?: number[][] }).openingFrames ?? [])
      await expect.poll(async () => (await frames()).length).toBe(4)
      const opening = await frames()
      console.log('opening frames', opening)
      for (const [catalog, remaining, gap, answer] of opening) {
        expect(catalog).toBe(count)
        expect(remaining).toBe(0)
        expect(answer).toBe(1)
        expect(Math.abs(gap)).toBeLessThanOrEqual(3)
      }
      const host = scroller('work').locator('.conversation-turn-window')
      const mounted = host.locator('[data-window-turn]')
      for (const index of [9, 1, 19]) {
        await select('work', index)
        await expect(scroller('work')).toContainText(`ANSWER_${index + 1}：`)
        await assertTarget('work', index)
        console.log(`heavy-turns target=${index} mounted=${await mounted.count()}`)
        await expect(host).toHaveAttribute('data-virtualized', 'true')
        expect(await mounted.count()).toBeLessThanOrEqual(12)
      }
    } finally {
      histories.set(sessionId, original)
    }
  })

  test('Work 140轮完整目录跨未挂载轮次导航，正文懒加载且DOM窗口有界', async () => {
    const originalHistory = histories.get(sessionId)!, originalRuns = runs.get(sessionId)!
    const total = 140, before = reads.length
    while (runs.get(sessionId)!.length < total) appendServerTurn(sessionId)
    try {
      await seed('work')
      const window = scroller('work').locator('.conversation-turn-window')
      const turns = window.locator('.work-conversation-turn')
      const expectBoundedWindow = async (): Promise<void> => {
        await expect(window).toHaveAttribute('data-virtualized', 'true')
        await expect.poll(() => turns.count()).toBeLessThanOrEqual(26)
        const range = await window.evaluate(element => ({ start: Number(element.dataset.windowStart), end: Number(element.dataset.windowEnd) }))
        expect(range.start).toBeGreaterThanOrEqual(0)
        expect(range.end).toBeLessThanOrEqual(total)
        expect(range.end - range.start, 'the base window mounts at most 24 turns; focus and navigation may retain two more').toBeLessThanOrEqual(24)
      }
      await expectBoundedWindow()
      await expect(window.locator(`[data-turn-id="${turnId('work', 0)}"]`)).toHaveCount(0)
      await expect(window.locator(`[data-turn-id="${turnId('work', total - 1)}"] .work-message`)).toHaveCount(2)
      const rail = nav('work').locator('.chat__nav-waves')
      await expect(row('work', 0)).toHaveCount(0)
      await expect(row('work', total - 1)).toHaveAttribute('aria-current', 'true')
      expect(await rail.evaluate(node => node.scrollHeight)).toBe(total * 24)
      const lookups = (index: number): number => reads.slice(before).filter(read => read.anchor === userId(sessionId, index)).length
      for (const index of [0, 70, total - 1, 70]) {
        // Keep the pointer off the old row while we reposition the virtual rail.
        await page.mouse.move(10, 100)
        await rail.evaluate((node, index) => {
          node.scrollTop = index * 24 - 96
          return new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
        }, index)
        await expect(row('work', index)).toBeInViewport()
        await expect(rail.locator('[tabindex="0"]')).toBeInViewport()
        await row('work', index).hover()
        await expect(nav('work').getByRole('tooltip')).toContainText(prompt(index))
        await select('work', index)
        await expectBoundedWindow()
        await expect(rail.locator('[data-nav-index]')).toHaveCount(40)
        const target = window.locator(`.work-conversation-turn[data-turn-id="${turnId('work', index)}"]`)
        await expect(target.locator('.work-message')).toHaveCount(2)
        await expect(target).toContainText(`ANSWER_${index + 1}：`)
        expect(lookups(index)).toBe(index === total - 1 ? 0 : 1)
      }
      expect(reads.slice(before).filter(read => read.anchor === null)).toHaveLength(1)
      expect(lookups(40), 'jumping must not scan unrelated turns').toBe(0)
      await row('work', 70).hover()
      await page.mouse.wheel(0, 120)
      await assertTarget('work', 71)
      await row('work', 71).click({ button: 'right' })
      await expect(page.getByText('添加标记', { exact: true })).toBeVisible()
      await page.keyboard.press('Escape')
      // Leave the old viewport before replacing its fixture underneath outstanding prefetches.
      await page.locator('.work-breadcrumb').click()
      await page.locator('.work-home h1').waitFor()
    } finally {
      releaseRead()
      histories.set(sessionId, originalHistory)
      runs.set(sessionId, originalRuns)
    }
  })

  test('首页返回后正文跟随滚轮重新挂载，跳转后不会停在空白窗口', async () => {
    const original = histories.get(sessionId)!
    const body = '多行正文验证实际可见区域。'.repeat(220)
    histories.set(sessionId, original.map(item => item.role === 'assistant'
      ? { ...item, content: item.content + '\n\n' + body } : item))
    try {
      await seed('work')
      const pane = scroller('work')
      const list = pane.locator('.conversation-turn-window')
      const goHome = async () => {
        await page.locator('.work-breadcrumb').click()
        await page.locator('.work-home h1').waitFor()
      }
      await goHome()
      await page.locator('.work-sidebar__task-row[data-task-id="' + sessionId + '"] .work-sidebar__task').click()
      await expect(list).toHaveAttribute('data-virtualized', 'true')
      await expect(list).toContainText('ANSWER_21：')
      const wheelUp = async () => {
        // Prepending estimated turns can increase scrollTop during an upward wheel.
        const previous = await pane.evaluate(node => {
          const top = node.scrollTop
          node.addEventListener('scroll', () => { node.dataset.wheelAck = 'yes' }, { once: true })
          delete node.dataset.wheelAck
          return top
        })
        expect(previous).toBeGreaterThan(0)
        await pane.hover({ position: { x: 24, y: 120 } })
        await page.mouse.wheel(0, -540)
        await expect(pane).toHaveAttribute('data-wheel-ack', 'yes', { timeout: 2000 })
        // Mounted rows outside the viewport do not count. Require multiple
        // consecutive visible frames after the follow state has changed.
        await expect.poll(() => pane.evaluate(async node => {
          for (let n = 0; n < 4; n++) {
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
            const viewport = node.getBoundingClientRect()
            if (!Array.from(node.querySelectorAll('.work-message')).some(message => {
              const bounds = message.getBoundingClientRect()
              return bounds.bottom > viewport.top && bounds.top < viewport.bottom && message.textContent?.trim()
            })) return false
          }
          return true
        }), { timeout: 3000 }).toBe(true)
      }
      await wheelUp()
      await nav('work').getByRole('button', { name: '回到顶部', exact: true }).click()
      await expect(list).toContainText('ANSWER_1：')
      await nav('work').getByRole('button', { name: '回到底部', exact: true }).click()
      await expect(list).toContainText('ANSWER_21：')
      const before = reads.length
      for (let i = 0; i < 32 && reads.length === before; i++) await wheelUp()
      expect(reads.slice(before).some(read => read.anchor !== null)).toBe(true)
      await goHome()
    } finally { histories.set(sessionId, original) }
  })

  test('拖住滑块不连续追读历史，松手到顶只按目录补首段，迟到的正文不顶走视口', async () => {
    const originalHistory = histories.get(sessionId)!, originalRuns = runs.get(sessionId)!
    while (runs.get(sessionId)!.length < 140) appendServerTurn(sessionId)
    histories.set(sessionId, histories.get(sessionId)!.map(row => row.role === 'assistant'
      ? { ...row, content: row.content + '\n\n' + '确认落点和消息。'.repeat(360) } : row))
    const pane = scroller('work')
    try {
      await seed('work')
      await pane.hover({ position: { x: 20, y: 120 } })
      const bar = page.locator('.overlay-scrollbar--y.is-visible'), grip = bar.locator('.overlay-scrollbar__thumb')
      await grip.hover()
      const box = await bar.boundingBox(), viewport = await pane.boundingBox()
      if (!box || !viewport) throw new Error('消息区缺少可拖动的滑块')
      expect(Math.abs(box.x + box.width - viewport.x - viewport.width)).toBeLessThanOrEqual(2)
      const before = reads.length
      releaseRead(userId(sessionId, 0))
      await page.mouse.down()
      try {
        await expect(bar).toHaveClass(/is-dragging/)
        await page.mouse.move(box.x + box.width / 2, box.y - 12, { steps: 12 })
        await expect.poll(() => pane.evaluate(el => el.scrollTop)).toBeLessThanOrEqual(1)
        await pane.evaluate(async () => {
          for (let i = 0; i < 24; i++) await new Promise<void>(done => requestAnimationFrame(() => done()))
        })
        expect(reads.slice(before), 'passing over gaps must not scan pages while dragging').toEqual([])
      } finally { await page.mouse.up() }
      await expect.poll(() => Boolean(held), { timeout: 3000 }).toBe(true)
      expect(reads.slice(before).map(item => item.anchor)).toEqual([userId(sessionId, 0)])
      releaseRead()
      await expect(pane).toContainText('ANSWER_1：')
      await expect(pane.locator('[data-turn-id="' + turnId('work', 0) + '"] .work-message--user')).toBeInViewport()
      await pane.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      expect(await pane.evaluate(el => el.scrollTop)).toBeLessThanOrEqual(1)
      await nav('work').getByRole('button', { name: '回到底部', exact: true }).click()
      await expect(pane).toContainText('ANSWER_140：')
    } finally {
      releaseRead()
      histories.set(sessionId, originalHistory); runs.set(sessionId, originalRuns)
    }
  })

  test('长会话在末尾跟随新增正文，上翻阅读时保持位置，回到最新后继续跟随', async () => {
    const originalHistory = histories.get(sessionId)!, originalRuns = runs.get(sessionId)!
    while (runs.get(sessionId)!.length < 140) appendServerTurn(sessionId)
    const roots = runs.get(sessionId)!, index = roots.length - 1
    roots[index] = { ...roots[index], status: 'running', finishedAt: undefined }
    const pane = scroller('work'), latest = surface('work').getByRole('button', { name: '回到最新', exact: true })
    const lines = (label: string, n: number) => Array.from({ length: n }, (_, i) => label + '_' + (i + 1)).join('\n\n')
    live = { cursor: 2, text: lines('LIVE', 70), resumes: [] }
    const geometry = () => pane.evaluate(async node => {
      // Wait through resize observations and any resulting scroll adjustments.
      let stable = 0, previous = ''
      for (let i = 0; i < 120; i++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        const key = [node.scrollTop, node.scrollHeight, node.clientHeight].join(':')
        stable = key === previous ? stable + 1 : 0
        previous = key
        if (i >= 12 && stable >= 6) return { top: node.scrollTop, height: node.scrollHeight,
          gap: node.scrollHeight - node.clientHeight - node.scrollTop }
      }
      throw new Error('滚动位置没有稳定')
    })
    const grow = async (label: string) => {
      const before = await geometry()
      const content = '\n\n' + lines(label, 8)
      live!.stream!.write('id: live:' + ++live!.cursor + '\ndata: ' + JSON.stringify({ content }) + '\n\n')
      live!.text += content
      await expect(pane).toContainText(label + '_8')
      const after = await geometry()
      expect(after.height).toBeGreaterThan(before.height + 80)
      return { before, after }
    }
    try {
      await seed('work')
      await expect.poll(() => live?.resumes).toEqual(['live:2'])
      await expect(pane.locator('.conversation-turn-window')).toHaveAttribute('data-virtualized', 'true')
      expect(Math.abs((await grow('FOLLOW')).after.gap)).toBeLessThanOrEqual(4)
      await pane.hover({ position: { x: 32, y: 120 } })
      await page.mouse.wheel(0, -540)
      await expect(latest).toBeVisible()
      const { before, after } = await grow('READ')
      expect(before.gap).toBeGreaterThan(150)
      expect(Math.abs(before.top - after.top)).toBeLessThanOrEqual(4)
      await latest.click()
      await expect(latest).toBeHidden()
      expect(Math.abs((await grow('RESUME')).after.gap)).toBeLessThanOrEqual(4)
      await page.locator('.work-breadcrumb').click()
      await page.locator('.work-home h1').waitFor()
    } finally {
      live.stream?.destroy(); live = undefined
      histories.set(sessionId, originalHistory); runs.set(sessionId, originalRuns)
    }
  })

  test('运行中跨页定位与断线重连不丢输出，审批重新打开后仍可操作', async () => {
    const originalHistory = histories.get(sessionId)!, originalRuns = runs.get(sessionId)!
    while (runs.get(sessionId)!.length < 140) appendServerTurn(sessionId)
    const roots = runs.get(sessionId)!, index = roots.length - 1
    const active: RootRun = { ...roots[index], status: 'running', finishedAt: undefined }
    roots[index] = active
    const before = reads.length
    live = { cursor: 2, text: 'VISIBLE_PREFIX', resumes: [] }
    try {
      await seed('work')
      await expect.poll(() => live?.resumes).toEqual(['live:2'])
      const tail = scroller('work').locator(`.work-conversation-turn[data-turn-id="${turnId('work', index)}"]`)
      await expect(tail).not.toContainText('ANSWER_140')
      live.stream!.write('id: live:3\ndata: {"content":"_BEFORE_DROP"}\n\n')
      live.text += '_BEFORE_DROP'; live.cursor = 3
      await expect(tail).toContainText(live.text)
      // Drop TCP without DONE. The second snapshot includes a frame missed by the first reader.
      live.text += '_OFFLINE'; live.cursor = 4
      live.stream!.destroy()
      await expect.poll(() => live?.resumes).toEqual(['live:2', 'live:4'])
      live.stream!.write('id: live:5\ndata: {"content":"_RESUMED"}\n\n')
      live.text += '_RESUMED'; live.cursor = 5
      await expect(tail).toContainText(live.text)
      await nav('work').getByRole('button', { name: '回到顶部' }).click()
      await expect(scroller('work')).toContainText('ANSWER_1：')
      await nav('work').getByRole('button', { name: '回到底部' }).click()
      await expect(tail).toContainText(live.text)
      expect((await tail.innerText()).match(/VISIBLE_PREFIX/g)).toHaveLength(1)
      expect(reads.slice(before).filter(read => read.anchor === null), 'a live window already includes its catalog').toHaveLength(0)
      const waiting: RootRun = { ...active, status: 'waiting', version: active.version + 1, pending: [{ requestId: 'approval',
        toolCallId: 'cmd', toolName: 'execute_command', kind: 'permission', args: { command: 'fixture-only' },
        description: '隔离测试，不执行任何命令', status: 'pending' }] }
      roots[index] = waiting
      live.cursor++
      live.stream!.end('id: live:6\ndata: ' + JSON.stringify({ run: waiting }) + '\n\ndata: [DONE]\n\n')
      const cards = surface('work').locator('.work-pending')
      await expect(cards).toHaveCount(1)
      await seed('work')
      await expect(cards).toHaveCount(1)
      await expect(cards.locator('.work-permission__command')).toHaveText('fixture-only')
      await expect(cards.getByRole('button', { name: '拒绝', exact: true })).toBeEnabled()
      await expect(tail).toContainText(live.text)
      expect(live.resumes).toEqual(['live:2', 'live:4'])
      await page.locator('.work-breadcrumb').click()
      await page.locator('.work-home h1').waitFor()
    } finally {
      live.stream?.destroy(); live = undefined
      histories.set(sessionId, originalHistory); runs.set(sessionId, originalRuns)
    }
  })

  test('消息导航高度上限：20 轮以内自然铺开，超出 20 轮固定约 20 条高度并内部滚动与渐变提示', async () => {
    const originalRuns = runs.get(sessionId)!, originalHistory = histories.get(sessionId)!
    try {
      // 少于容器可视上限（12 轮）：自然铺开，不溢出，无顶/底渐变。
      const twelve = originalRuns.slice(0, 12)
      const twelveIds = new Set(twelve.map(run => run.turnId))
      runs.set(sessionId, twelve)
      histories.set(sessionId, originalHistory.filter(row => row.conversationId && twelveIds.has(row.conversationId)))
      await seed('work', sessionId, false)
      const wrap = nav('work').locator('.chat__nav-waves-wrap')
      const waves = nav('work').locator('.chat__nav-waves')
      await expect(nav('work').locator('[data-nav-index]')).toHaveCount(12)
      const twelveHeight = await wrap.evaluate(el => el.getBoundingClientRect().height)
      expect(twelveHeight).toBeCloseTo(12 * 24, 0)
      await expect.poll(async () => waves.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
      await expect(wrap).not.toHaveClass(/has-fade-top/)
      await expect(wrap).not.toHaveClass(/has-fade-bottom/)

      // 超过 20 轮（26 轮）：不切换雷达，容器高度锁在约 20 条上限（<= 480px 且贴合可视区），超出部分内部滚动；顶/底渐变随位置显隐。
      runs.set(sessionId, [...originalRuns])
      histories.set(sessionId, [...originalHistory])
      while (runs.get(sessionId)!.length < 26) appendServerTurn(sessionId)
      await seed('work', sessionId, false)
      await expect(nav('work').locator('[data-nav-index]')).toHaveCount(26)
      await expect(nav('work').getByRole('button', { name: '展开消息导航', exact: true })).toHaveCount(0)
      const wrapHeight = await wrap.evaluate(el => el.getBoundingClientRect().height)
      expect(wrapHeight).toBeGreaterThan(twelveHeight)
      expect(wrapHeight).toBeLessThanOrEqual(481)
      await expect.poll(async () => waves.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
      await waves.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')) })
      await expect(wrap).not.toHaveClass(/has-fade-top/)
      await expect(wrap).toHaveClass(/has-fade-bottom/)
      await waves.evaluate(el => { el.scrollTop = 48; el.dispatchEvent(new Event('scroll')) })
      await expect(wrap).toHaveClass(/has-fade-top/)
      await expect(wrap).toHaveClass(/has-fade-bottom/)
      await waves.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')) })
      await expect(wrap).toHaveClass(/has-fade-top/)
      await expect(wrap).not.toHaveClass(/has-fade-bottom/)

      // 单箭头步进：回到底部定在末轮后向上/向下步进，边界禁用。
      await nav('work').getByRole('button', { name: '回到底部', exact: true }).click()
      await expect(nav('work').getByRole('button', { name: '下一条', exact: true })).toBeDisabled()
      await nav('work').getByRole('button', { name: '上一条', exact: true }).click()
      await assertTarget('work', 24)
      await nav('work').getByRole('button', { name: '下一条', exact: true }).click()
      await assertTarget('work', 25)
    } finally {
      releaseRead()
      runs.set(sessionId, originalRuns)
      histories.set(sessionId, originalHistory)
    }
  })

  for (const mode of ['work'] as const) test(`${mode} 键盘跳转与窄窗深浅色导航保持紧凑可操作`, async ({}, info) => {
    await seed(mode)
    await row(mode, 0).focus()
    await page.keyboard.press('ArrowDown'); await expect(row(mode, 1)).toBeFocused()
    await page.keyboard.press('Enter'); await assertTarget(mode, 1)
    await page.keyboard.press('End'); await expect(row(mode, count - 1)).toBeFocused()
    await page.keyboard.press('Enter'); await assertTarget(mode, count - 1)
    await page.keyboard.press('Home'); await expect(row(mode, 0)).toBeFocused()
    await page.keyboard.press('Escape')
    await app!.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(600, 600); window.setContentSize(760, 900) })
    for (const appearance of ['light', 'dark']) {
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-appearance', value), appearance)
      const bounds = await nav(mode).boundingBox()
      if (!bounds) throw new Error('Missing message navigation rail')
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width)
      expect(bounds.y).toBeGreaterThanOrEqual(0); expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height)
      for (const label of ['上一条', '下一条']) {
        const button = await nav(mode).getByRole('button', { name: label, exact: true }).boundingBox()
        if (!button) throw new Error(`Missing navigation control ${label}`)
        expect(button.height).toBeGreaterThanOrEqual(24); expect(button.height).toBeLessThanOrEqual(40)
      }
      const path = info.outputPath(`${mode}-navigation-${appearance}-narrow.png`)
      await page.screenshot({ path, animations: 'disabled' }); await info.attach(`${mode}-${appearance}`, { path, contentType: 'image/png' })
    }
  })
})
