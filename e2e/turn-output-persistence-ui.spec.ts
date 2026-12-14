/** Real Electron + authenticated HTTP/SSE: scalar measurements synchronize to
 * engine runs, restore without local cache, and follow regeneration/deletion.
 * Build first; runs with workers: 1 because Electron holds a single-instance lock. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { SESSION_TITLE_SYSTEM_PROMPT } from '../src/renderer/src/features/sessions/task-title'

interface SessionStore { history: EngineHistoryRow[]; roots: RootRun[] }
const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const token = 'turn-output-token', modelId = 'turn-output-model', workspaceRoot = '/remote/turn-output'
const errors: string[] = []
const submissions: Array<{ runId: string; metrics: Record<string, unknown> }> = []
let firstFrameGate: Promise<void> | undefined
let usageFrameGate: Promise<void> | undefined
let finalFrameGate: Promise<void> | undefined
const session: SessionStore = { history: [], roots: [] }
let nextRun = 0, app: ElectronApplication | undefined, page: Page, fixture = ''
let launchEnvironment: Record<string, string> = {}
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

async function sendSse(response: ServerResponse, runId: string, payloads: ChatSsePayload[], options?: {
  before?: Map<number, Promise<void> | undefined>
  frameIntervalMs: number
}): Promise<void> {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const [index, payload] of payloads.entries()) {
    await options?.before?.get(index)
    response.write(`id: ${runId}:${index + 1}\ndata: ${JSON.stringify(payload)}\n\n`)
    await sleep(options?.frameIntervalMs ?? 20)
  }
  response.end('data: [DONE]\n\n')
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname
  const sessionId = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  let raw = ''
  for await (const chunk of request) raw += chunk.toString()
  const parsed: unknown = raw ? JSON.parse(raw) : {}
  const input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  if (path === '/api/v1/utility/chat' && request.method === 'POST') {
    response.end(envelope({ text: input.systemPrompt === SESSION_TITLE_SYSTEM_PROMPT ? '测量会话' : '[]' }))
    return
  }
  if (path === '/api/v1/chat/admission/context') {
    const latestRun = session.roots.at(-1)
    const latest = latestRun ? { ...latestRun, attemptId: `attempt-${latestRun.runId}` } : null
    response.end(envelope({
      protocolVersion: 1, tenantId: 'turn-output-tenant', sessionId,
      namespace: { id: 'turn-output-db', generation: 'one' },
      transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: latest,
      predecessor: latest ? { runId: latest.runId, attemptId: `attempt-${latest.runId}`, version: latest.version } : null
    }))
    return
  }
  if (/^\/api\/v1\/chat\/runs\/[^/]+\/output-metrics$/.test(path) && request.method === 'PUT') {
    const runId = decodeURIComponent(path.split('/').at(-2) ?? '')
    const current = session.roots.find(candidate => candidate.runId === runId && candidate.sessionId === sessionId)
    const metrics = input.metrics
    if (!current || !metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
      response.writeHead(current ? 400 : 404).end(envelope(null))
      return
    }
    submissions.push({ runId, metrics: structuredClone(metrics as Record<string, unknown>) })
    current.outputMetrics = { schemaVersion: 1, reporter: 'aether-renderer', ...current.outputMetrics,
      ...metrics } as RootRun['outputMetrics']
    current.version++
    current.updatedAt = Date.now()
    response.end(envelope({ run: current }))
    return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    const sessionId = String(input.sessionId ?? '')
    const ordinal = ++nextRun, now = Date.now()
    const run: RootRun = {
      schemaVersion: 1, runId: `output-run-${ordinal}`, attemptId: `attempt-output-run-${ordinal}`, sessionId,
      turnId: `output-turn-${ordinal}`, userMessageId: `output-user-${ordinal}`,
      assistantMessageId: `output-assistant-${ordinal}`, seq: session.roots.length + 1,
      version: 2, status: 'succeeded', modelId, pending: [], workspacePaths: [workspaceRoot],
      createdAt: now, updatedAt: now + 100, startedAt: now, finishedAt: now + 100
    }
    const answerText = `回答_${String(input.message ?? '')}`, usage = { promptTokens: 12, completionTokens: 4, totalTokens: 16, modelId }
    const processText = ordinal === 1 ? '先检查文件。文件已读取。正在修改。' : ''
    const finalResult = { schemaVersion: 1 as const, sessionId, turnId: run.turnId, runId: run.runId,
      assistantMessageId: run.assistantMessageId, text: answerText, publishedAt: now + 100, items: [] }
    const userRow: EngineHistoryRow = { id: run.userMessageId, role: 'user', content: String(input.message ?? ''),
      createdAt: now, conversationId: run.turnId, metadata: { rootRunId: run.runId, turnId: run.turnId } }
    const assistantRow: EngineHistoryRow = { id: run.assistantMessageId, role: 'assistant', content: processText + answerText,
      createdAt: now + 100, conversationId: run.turnId, modelId, usage,
      metadata: { rootRunId: run.runId, turnId: run.turnId, finalResult } }
    session.history.push(userRow, assistantRow)
    session.roots.push(run)
    const start: ChatSsePayload[] = [
      { run: { ...run, status: 'running', version: 1, finishedAt: undefined } },
      { userMessage: userRow }
    ]
    if (ordinal === 1) {
      await sendSse(response, run.runId, [...start,
        { content: '先检查文件。' },
        { toolStart: { id: 'output-read', name: 'read_file', args: { path: 'input.txt' } } },
        { toolEnd: { id: 'output-read', name: 'read_file', args: { path: 'input.txt' }, output: '工具输出不计入测量', success: true } },
        { content: '文件已读取。' }, { content: '正在修改。' }, { usage },
        { run }, { finalResult }
      ], { before: new Map([[2, firstFrameGate], [7, usageFrameGate], [8, finalFrameGate]]), frameIntervalMs: 20 })
    } else {
      const frames: ChatSsePayload[] = ordinal === 2
        ? [{ content: answerText.slice(0, 3) }, { content: answerText.slice(3) }, { run }]
        : [{ run }, { content: answerText }]
      await sendSse(response, run.runId, [...start, ...frames, { finalResult }, { usage }])
    }
    return
  }
  if (path === '/api/v1/chat/stream') {
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n')
    return
  }
  if (path === '/api/v1/conversation/truncate' && request.method === 'POST') {
    const messageId = String(input.messageId ?? ''), cutoff = session.history.findIndex(row => row.id === messageId)
    if (cutoff < 0) throw new Error(`Missing turn anchor ${messageId}`)
    session.history = session.history.slice(0, cutoff)
    session.roots = session.roots.filter(run => session.history.some(row => row.conversationId === run.turnId))
    response.end(envelope({ deleted: true }))
    return
  }
  if (/^\/api\/v1\/conversation\/turns\/[^/]+$/.test(path) && request.method === 'DELETE') {
    const turnId = decodeURIComponent(path.split('/').at(-1) ?? '')
    session.history = session.history.filter(row => row.conversationId !== turnId)
    session.roots = session.roots.filter(run => run.turnId !== turnId)
    response.end(envelope({ deleted: true }))
    return
  }
  if (path === '/api/v1/conversation/display') {
    const users = session.history.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({
      userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt
    })), messages: session.history, loadedTurnIds: users.map(row => row.id),
      revision: `output-${session.history.length}`, mutationRevision: `output-${session.history.length}`,
      backend: 'jsonl', completeness: 'complete' }))
    return
  }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients',
    '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null))
    return
  }
  const latestRun = session.roots.at(-1)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'turn-output-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '测量测试模型',
      isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId, source: 'persisted', eventId: null,
      finished: true, projection: [], history: session.history, run: latestRun, runs: session.roots,
      subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run: latestRun, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: session.roots }
    : path === '/api/v1/conversation/history' ? session.history
    : path === '/api/v1/conversation/sessions' ? [{ sessionId, title: '测量会话',
      lastAt: latestRun?.updatedAt ?? Date.now(), messageCount: session.history.length }]
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'],
      toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(session.roots.length), agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'safe', sessionId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId }
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [] }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => {
  errors.push(String(error))
  if (!response.headersSent) response.writeHead(500)
  response.end(String(error))
}) })

const work = (): Locator => page.locator('.work-view')
const conversation = (): Locator => work().getByRole('region', { name: '协作对话', exact: true })

async function openApplication(): Promise<void> {
  app = await electron.launch({ args: [join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env: launchEnvironment })
  page = await app.firstWindow()
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.setContentSize(1440, 960)
    window.show()
    window.focus()
  })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
}

async function reopenApplication(): Promise<void> {
  await app?.close()
  app = undefined
  await openApplication()
}

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'turn-output-profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote',
    remoteBaseUrl: `http://127.0.0.1:${address.port}`, remoteWorkspaceRoot: workspaceRoot,
    autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, thinkingMode: 'off', appearance: 'light' }))
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_E2E_APP_ENTRY', 'AETHER_IDE_REMOTE_API_KEY',
    'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token
  env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  launchEnvironment = env
  await openApplication()
})

test.afterEach(() => { expect(errors).toEqual([]) })
test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    if (fixture) {
      const target = resolve(fixture)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('turn-output-profile-')) throw new Error(`Unsafe fixture cleanup: ${target}`)
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('shows live estimated token speed, restores engine metrics without cache, and isolates regeneration and deletion', async () => {
  const rows = (): Promise<Array<Record<string, unknown>>> => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('aether-turn-output', 1)
    request.onsuccess = () => {
      const transaction = request.result.transaction('turns', 'readonly')
      const all = transaction.objectStore('turns').getAll()
      all.onsuccess = () => resolve(all.result)
      all.onerror = () => reject(all.error)
      transaction.oncomplete = () => request.result.close()
    }
    request.onerror = () => reject(request.error)
  }))
  const clearCache = (): Promise<void> => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('aether-turn-output')
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Turn-output cache is still open'))
  }))
  const trigger = (): Locator => conversation().locator('.turn-usage__trigger')
  const speed = (): Locator => trigger().locator('.turn-usage__time + .turn-usage__speed')
  const metric = (label: string): Locator => page.getByRole('dialog', { name: '本次问答用量', exact: true })
    .locator('.usage-detail__row').filter({ has: page.getByText(label, { exact: true }) }).locator('.usage-detail__value')
  const firstWait = (): Locator => metric('首次 Token 等待')
  const averageSpeed = (): Locator => metric('平均 Token 速度')
  const startTask = async (text: string): Promise<void> => {
    await work().getByRole('button', { name: '新任务', exact: true }).click()
    await work().getByRole('textbox', { name: '任务目标', exact: true }).fill(text)
    await work().getByRole('button', { name: '开始任务', exact: true }).click()
  }
  let releaseFirst = (): void => {}
  let releaseUsage = (): void => {}
  let releaseFinal = (): void => {}
  firstFrameGate = new Promise<void>(resolve => { releaseFirst = resolve })
  usageFrameGate = new Promise<void>(resolve => { releaseUsage = resolve })
  finalFrameGate = new Promise<void>(resolve => { releaseFinal = resolve })
  try {
    await startTask('第一次')
    await expect(speed()).toHaveText('— Token/秒')
    await expect(trigger().locator('.turn-usage__tokens')).toHaveCount(0)
    await trigger().click()
    await expect(page.getByText('总 Token 未报告', { exact: true })).toBeVisible()
    await expect(firstWait()).toHaveText('—')
    await expect(averageSpeed()).toHaveText('—')
    await page.keyboard.press('Escape')
    releaseFirst()
    await expect(conversation()).toContainText('先检查文件。')
    await expect(speed()).toHaveText(/^≈ [\d.]+ Token\/秒$/)
    await expect(trigger().locator('.turn-usage__tokens')).toHaveCount(0)
    releaseUsage()
    await expect(trigger().locator('.turn-usage__value')).toHaveText('16')
    await expect(trigger().locator('.turn-usage__tokens + .turn-usage__time + .turn-usage__speed')).toBeVisible()
    await expect(speed()).toHaveText('— Token/秒')
  } finally {
    releaseFirst()
    releaseUsage()
    releaseFinal()
    firstFrameGate = undefined
    usageFrameGate = undefined
    finalFrameGate = undefined
  }
  await expect.poll(() => submissions.filter(item => item.runId === 'output-run-1').length).toBe(2)
  const first = session.roots.find(run => run.runId === 'output-run-1')?.outputMetrics
  expect(first).toMatchObject({ schemaVersion: 1, reporter: 'aether-renderer', firstOutputMs: expect.any(Number),
    sampleTokens: expect.any(Number), sampleDurationMs: expect.any(Number), measuredAt: expect.any(Number) })
  for (const submission of submissions.filter(item => item.runId === 'output-run-1')) {
    expect(Object.keys(submission.metrics).sort()).toEqual(expect.arrayContaining(['measuredAt']))
    expect(submission.metrics).not.toHaveProperty('runId')
    expect(submission.metrics).not.toHaveProperty('source')
    expect(submission.metrics).not.toHaveProperty('reporter')
    expect(JSON.stringify(submission)).not.toContain('回答_')
  }
  await expect(speed()).toHaveText(/^平均 ≈ [\d.]+ Token\/秒$/)
  const settledSpeed = await speed().innerText()
  await trigger().click()
  await expect(firstWait()).toHaveText(/^[\d.]+ 秒$/)
  await expect(averageSpeed()).toHaveText(/^≈ [\d.]+ Token\/秒$/)
  const settledFirstWait = await firstWait().innerText()
  const settledAverage = await averageSpeed().innerText()
  await page.keyboard.press('Escape')

  await clearCache()
  await reopenApplication()
  await expect(conversation()).toContainText('回答_第一次')
  await expect(speed()).toHaveText(settledSpeed)
  await trigger().click()
  await expect(firstWait()).toHaveText(settledFirstWait)
  await expect(averageSpeed()).toHaveText(settledAverage)
  await page.keyboard.press('Escape')
  expect(submissions.filter(item => item.runId === 'output-run-1')).toHaveLength(2)

  const firstReply = conversation().locator('.work-message--assistant').filter({ hasText: '回答_第一次' })
  await firstReply.hover()
  await firstReply.getByRole('button', { name: '重新生成', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '重新生成', exact: true }).click()
  await expect.poll(() => submissions.filter(item => item.runId === 'output-run-2').length).toBe(2)
  const regenerated = session.roots.find(run => run.runId === 'output-run-2')?.outputMetrics
  expect(regenerated).toMatchObject({ firstOutputMs: expect.any(Number), sampleTokens: expect.any(Number), sampleDurationMs: expect.any(Number) })
  expect(submissions.find(item => item.runId === 'output-run-2')?.metrics).not.toHaveProperty('sampleTokens')
  expect(regenerated?.measuredAt).not.toBe(first?.measuredAt)
  await expect(speed()).toHaveText(/^平均 ≈ [\d.]+ Token\/秒$/)

  const userMessage = conversation().locator('.work-message--user').filter({ hasText: '第一次' })
  await userMessage.hover()
  await userMessage.getByRole('button', { name: '删除本轮', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
  await expect.poll(rows).toEqual([])
  expect(session.roots).toEqual([])
  await reopenApplication()
  expect(await rows()).toEqual([])
  expect(session.roots).toEqual([])

  await startTask('单段回复')
  await expect(conversation()).toContainText('回答_单段回复')
  await expect.poll(() => submissions.filter(item => item.runId === 'output-run-3').length).toBe(2)
  const single = session.roots.find(run => run.runId === 'output-run-3')?.outputMetrics
  expect(single?.firstOutputMs).toEqual(expect.any(Number))
  expect(single?.sampleDurationMs).toBeUndefined()
  await expect(trigger().locator('.turn-usage__value')).toHaveText('16')
  await expect(trigger().locator('.turn-usage__speed')).toHaveCount(0)
  await trigger().click()
  await expect(firstWait()).toHaveText(/^[\d.]+ 秒$/)
  await expect(averageSpeed()).toHaveText('—')
})
