/** Real Electron + authenticated HTTP: a text-only follow-up preserves the
 * latest published files and selected preview; a new delivery replaces them.
 * Also verifies the published-file list's drag, collapse, reload, and width reset.
 * The fixture owns one profile and server and never contacts the user's engine. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { RootRun } from '../src/shared/root-run'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import type { ChatSsePayload, EngineFileChange } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp', 'artifact-retention')
const token = 'artifact-retention-token', model = 'artifact-retention-model'
const task = 'work-retained-delivery', emptyTask = 'work-no-delivery'
const titles = new Map([[task, '保留上一轮交付'], [emptyTask, '没有文件的独立会话']])
const workspaceRoot = '/remote/retention'
const histories = new Map<string, EngineHistoryRow[]>(), runs = new Map<string, RootRun[]>()
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
const assets = new Map<string, { item: FinalResultItem; text: string; bytes: Buffer; runId: string; sessionId: string }>()
const errors: string[] = [], chats: Record<string, unknown>[] = []
const assetReads: Array<{ sessionId: string; runId: string; assetId: string }> = []
let app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = '', generation = 0
let pending: { response: ServerResponse; run: RootRun; sequence: number } | undefined
let original: FinalResult
let changeReads = 0
const ledger: EngineFileChange[] = []
const revertRequests: Record<string, unknown>[] = []
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const latest = (id: string): RootRun | undefined => runs.get(id)?.at(-1)

function runFor(id: string, seq: number, status: RootRun['status'] = 'succeeded'): RootRun {
  const start = Date.now() - 60_000 + seq * 1000
  return { schemaVersion: 1, sessionId: id, runId: `${id}-${generation}-root-${seq}`, turnId: `${id}-${generation}-turn-${seq}`,
    userMessageId: `${id}-${generation}-user-${seq}`, assistantMessageId: `${id}-${generation}-assistant-${seq}`,
    seq, version: status === 'running' ? 1 : 2, status, modelId: model, pending: [], workspacePaths: [workspaceRoot],
    createdAt: start, updatedAt: start + 500, startedAt: start, ...(status === 'running' ? {} : { finishedAt: start + 500 }) }
}
async function delivery(run: RootRun, files: Array<[string, string]>): Promise<FinalResult> {
  const items = await Promise.all(files.map(async ([name, text], index): Promise<FinalResultItem> => {
    const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([600, 800]).drawText(text, { x: 50, y: 720, size: 18, font })
    const bytes = Buffer.from(await pdf.save())
    const item: FinalResultItem = { id: `${run.runId}-item-${index}`, assetId: `${run.runId}-asset-${index}`,
      name, path: `交付/${name}`, kind: 'file', mimeType: 'application/pdf', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') }
    assets.set(item.assetId, { item, text, bytes, runId: run.runId, sessionId: run.sessionId })
    return item
  }))
  return { schemaVersion: 1, sessionId: run.sessionId, runId: run.runId, turnId: run.turnId,
    assistantMessageId: run.assistantMessageId, text: files.length ? '文件已交付。' : '这轮只回答问题，没有生成新的文件。',
    publishedAt: run.finishedAt ?? run.updatedAt, items }
}
function append(run: RootRun, prompt: string, result?: FinalResult): void {
  runs.set(run.sessionId, [...(runs.get(run.sessionId) ?? []), run])
  const metadata = { rootRunId: run.runId }
  histories.set(run.sessionId, [...(histories.get(run.sessionId) ?? []),
    { id: run.userMessageId, role: 'user', content: prompt, conversationId: run.turnId, createdAt: run.createdAt, metadata },
    { id: run.assistantMessageId, role: 'assistant', content: result?.text ?? '仅有文字答复。', conversationId: run.turnId,
      createdAt: run.finishedAt ?? run.createdAt, metadata: { ...metadata, ...(result ? { finalResult: result } : {}) } }])
}
function closePending(): void {
  pending?.response.end('data: [DONE]\n\n')
  pending = undefined
}
async function reset(): Promise<void> {
  closePending(); generation++; histories.clear(); runs.clear(); assets.clear(); admissions.clear()
  ledger.length = 0; revertRequests.length = 0
  const first = runFor(task, 1)
  original = await delivery(first, [['工作汇报.pdf', 'FIRST_REPORT_CONTENT'], ['项目梳理.pdf', 'SECOND_REPORT_CONTENT']])
  append(first, '生成工作汇报与项目梳理', original)
  const followup = runFor(task, 2)
  append(followup, '你看过全部代码了吗', await delivery(followup, []))
  const empty = runFor(emptyTask, 1)
  append(empty, '你好', await delivery(empty, []))
}
function frame(stream: NonNullable<typeof pending>, payload: ChatSsePayload): void {
  stream.response.write(`id: ${stream.run.runId}:${++stream.sequence}\ndata: ${JSON.stringify(payload)}\n\n`)
}
async function finish(files: Array<[string, string]> | null): Promise<FinalResult | undefined> {
  if (!pending) throw new Error('No active send to finish')
  const stream = pending, run: RootRun = { ...stream.run, version: 2, status: 'succeeded', updatedAt: Date.now(), finishedAt: Date.now() }
  const result = files === null ? undefined : await delivery(run, files)
  const content = result?.text ?? '纯文字答复，不发布任何文件。'
  runs.set(task, [...runs.get(task)!.slice(0, -1), run])
  histories.set(task, histories.get(task)!.map(row => row.id === run.assistantMessageId
    ? { ...row, content, metadata: { ...row.metadata, ...(result ? { finalResult: result } : {}) } } : row))
  frame(stream, { content })
  if (result) frame(stream, { finalResult: result })
  frame(stream, { run })
  for (const [key, value] of admissions) if (value.run.runId === run.runId) admissions.set(key, { ...value, run })
  closePending()
  return result
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, sessionId = url.searchParams.get('sessionId') ?? ''
  if (path === '/api/v1/changes' && request.method === 'GET') changeReads++
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  let raw = ''; for await (const chunk of request) raw += chunk.toString()
  const parsed: unknown = raw ? JSON.parse(raw) : {}, input = isRecord(parsed) ? parsed : {}
  const current = latest(sessionId), rows = histories.get(sessionId) ?? []
  if (path === '/api/v1/conversation/result-asset') {
    const runId = url.searchParams.get('runId') ?? '', assetId = url.searchParams.get('assetId') ?? ''
    const asset = assets.get(assetId)
    if (!asset || asset.sessionId !== sessionId || asset.runId !== runId) throw new Error('Asset request escaped its owning publication')
    assetReads.push({ sessionId, runId, assetId })
    response.end(envelope({ content: asset.bytes.toString('base64'), isBinary: true, encoding: 'base64', totalSize: asset.item.size,
      mimeType: asset.item.mimeType, tooLarge: false, truncated: false })); return
  }
  if (path === '/api/v1/chat/admission/context') {
    const matching = current ? { ...current, attemptId: `attempt-${current.runId}` } : null
    response.end(envelope({ protocolVersion: 1, tenantId: 'retention-tenant', sessionId,
      namespace: { id: 'retention-db', generation: 'one' }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: matching, predecessor: matching ? { runId: matching.runId, attemptId: matching.attemptId, version: matching.version } : null })); return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    const accepted = admissions.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission, sessionId: accepted.run.sessionId,
      rootRunId: accepted.run.runId, turnId: accepted.run.turnId, userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId },
      run: accepted.run, projection: { rootVersion: accepted.run.version, rootAttemptId: `attempt-${accepted.run.runId}`,
        user: { messageId: accepted.run.userMessageId, state: 'projected' }, assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    if (input.sessionId !== task || typeof input.message !== 'string' || pending) throw new Error('Unexpected chat send')
    chats.push(input)
    const run = runFor(task, (runs.get(task)?.length ?? 0) + 1, 'running')
    append(run, input.message)
    if (isRecord(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run })
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    pending = { response, run, sequence: 0 }
    frame(pending, { run }); frame(pending, { userMessage: histories.get(task)!.at(-2)! })
    response.flushHeaders(); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot: input.workspaceRoot })); return }
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows,
      loadedTurnIds: users.map(row => row.id), revision: `${sessionId}-${generation}-${rows.length}-${current?.version ?? 0}`,
      mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/codegraph/activate' && request.method === 'POST') { response.end(envelope({ leaseRequired: false })); return }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') { response.end(envelope({ text: '[]' })); return }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (path === '/api/v1/changes' && request.method === 'GET') {
    response.end(envelope(ledger.filter(change => change.sessionId === sessionId &&
      (!url.searchParams.has('status') || change.status === url.searchParams.get('status'))))); return
  }
  if (path === '/api/v1/changes/revert-batch' && request.method === 'POST') {
    revertRequests.push(input)
    const ids: unknown[] = Array.isArray(input.ids) ? input.ids : []
    const results = ledger.filter(change => change.sessionId === input.sessionId && ids.includes(change.id)).map(change => {
      if (change.status === 'kept') return { id: change.id, path: change.path, status: 'conflict' }
      change.status = 'reverted'
      return { id: change.id, path: change.path, status: 'reverted' }
    })
    const conflicts = results.filter(item => item.status === 'conflict').length
    response.end(envelope({ results, total: ids.length, reverted: results.length - conflicts, conflicts, unavailable: 0, failed: 0 })); return
  }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation: ${request.method} ${path}`)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'e'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'artifact-retention' }
    : path === '/api/v1/models' ? [{ id: model, modelId: model, provider: 'openai', displayName: '成果保留测试模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId, source: current?.status === 'running' ? 'live' : 'persisted',
      eventId: current?.status === 'running' ? `${current.runId}:${pending?.sequence ?? 0}` : null, finished: current?.status !== 'running',
      history: rows, projection: [], run: current, runs: runs.get(sessionId) ?? [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: current?.status === 'running', finished: current?.status !== 'running', run: current, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: runs.get(sessionId) ?? [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...titles].map(([id, title]) => ({ sessionId: id, title, lastAt: Date.now(), messageCount: histories.get(id)?.length ?? 0 }))
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, bindingEpoch: `binding-${sessionId}`, entries: [] }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const workspace = (): Locator => work().locator('.work-artifacts-workspace')
const preview = (): Locator => workspace().locator('.work-final-result')
const cards = (runId: string): Locator => work().locator(`.work-final-deliverables[data-final-result-run="${runId}"]`)
async function selectTask(id: string): Promise<void> {
  await work().locator(`.work-sidebar__task-row[data-task-id="${id}"] .work-sidebar__task`).click()
  await expect(work().getByRole('heading', { name: titles.get(id)!, exact: true })).toBeVisible()
}
async function begin(prompt: string): Promise<string> {
  const count = chats.length
  await work().getByRole('textbox', { name: '继续对话', exact: true }).fill(prompt)
  const send = work().getByRole('button', { name: '发送', exact: true })
  await expect(send).toBeEnabled(); await send.click()
  await expect.poll(() => chats.length).toBe(count + 1)
  await expect.poll(() => pending?.run.runId).toBeTruthy()
  const runId = pending!.run.runId
  await expect(work().getByText(prompt, { exact: true })).toBeVisible()
  return runId
}
async function assertSelected(item: FinalResultItem): Promise<void> {
  await expect(preview()).toHaveAttribute('data-final-result-item', item.id)
  await expect(workspace().locator(`.work-artifacts-workspace__files [data-final-result-item="${item.id}"]`)).toHaveAttribute('aria-current', 'true')
  await expect(preview().locator('.document-preview__pdf-text')).toContainText(assets.get(item.assetId)!.text)
}

test.describe.serial('Work 成果保留', () => {
  test.beforeAll(async () => {
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`, source = engineStorageKey({ mode: 'remote', baseUrl: origin })
    storageKey = 'aether.work.state.v1:' + encodeURIComponent(source)
    mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'artifact-retention-profile-'))
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: workspaceRoot,
      autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: model, appearance: 'dark', thinkingMode: 'off' }))
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 900); window.show(); window.focus() })
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  })
  test.beforeEach(async () => {
    await reset()
    const tasks = [...titles].map(([id, title]) => ({ id, title, status: 'done', draft: '', mentions: [], createdAt: Date.now(), updatedAt: Date.now(),
      workspacePath: workspaceRoot, modelId: model, attachments: [], sources: [] }))
    await page.evaluate(({ key, tasks, activeTaskId }) => {
      window.dispatchEvent(new Event('blur'))
      localStorage.setItem(key, JSON.stringify({ tasks, activeTaskId, homeSources: [] }))
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: true, tab: 'files', pane: 'conversation', ratio: 56 }))
    }, { key: storageKey, tasks, activeTaskId: task })
    await page.reload()
    await expect(work().getByRole('heading', { level: 1, name: titles.get(task)!, exact: true })).toBeVisible()
    await cards(original.runId).getByRole('button', { name: `预览 ${original.items[0].name}`, exact: true }).click()
    await expect(workspace()).toBeVisible()
  })
  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus && page && !page.isClosed()) {
      const path = info.outputPath('artifact-retention-failure.png'); await page.screenshot({ path })
      await info.attach('失败时页面', { path, contentType: 'image/png' })
    }
    await info.attach('artifact-retention-http', { body: JSON.stringify({ errors, chats, assetReads }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([])
  })
  test.afterAll(async () => {
    closePending()
    try { await app?.close() }
    finally {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtureRoot || !basename(target).startsWith('artifact-retention-profile-')) throw new Error(`Unsafe cleanup: ${target}`)
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('会话顶栏不单列成果，有待确认改动时仍可从更多工作区打开成果', async () => {
    const heading = work().locator('.work-task-heading__actions')
    const entry = heading.getByRole('button', { name: /^成果/ })
    const more = heading.getByRole('button', { name: '更多工作区' })
    await expect(more).toBeVisible()
    await expect(entry).toHaveCount(0)
    await work().getByRole('button', { name: '收起工作区', exact: true }).click()
    await expect(workspace()).toBeHidden()

    const readsBefore = changeReads
    const runId = await begin('生成一处待确认改动')
    const stream = pending!
    const toolId = `${runId}-write`
    const change = { id: `${toolId}-change`, sessionId: task, path: `${workspaceRoot}/note.txt`,
      kind: 'write' as const, status: 'pending' as const, createdAt: Date.now(), oldContent: null, newContent: 'draft' }
    frame(stream, { toolStart: { id: toolId, name: 'write_file', args: { path: change.path } } })
    frame(stream, { toolEnd: { id: toolId, name: 'write_file', output: '已写入', success: true, metadata: { change, changes: [change] } } })
    await finish(null)
    await expect(entry).toHaveCount(0)
    await expect(workspace()).toBeHidden()
    expect(changeReads).toBe(readsBefore)
    await more.click()
    await page.getByRole('menuitem', { name: '成果', exact: true }).click()
    await expect(workspace()).toBeVisible()
  })

  test('整轮撤回只提交所选轮次并在右侧统一显示结果', async () => {
    const [older, selected] = runs.get(task)!
    const makeChange = (run: RootRun, name: string, status: EngineFileChange['status']): EngineFileChange => ({
      id: `${run.runId}-${name}`, sessionId: task, turnId: run.turnId, runId: run.runId,
      path: `${workspaceRoot}/${name}.txt`, kind: 'write', status, createdAt: run.createdAt,
      oldContent: null, newContent: name, isNew: true, truncated: false
    })
    const other = makeChange(older, 'other', 'pending')
    const visible = makeChange(selected, 'visible', 'pending')
    const kept = makeChange(selected, 'kept', 'kept')
    ledger.push(other, visible, kept)
    await workspace().getByRole('button', { name: '文件改动', exact: true }).click()
    const panel = workspace().getByRole('region', { name: '本会话成果与改动' })
    const action = panel.getByRole('button', { name: '撤回本轮成果', exact: true })
    await expect(action).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '批量改动操作' })).toBeEnabled()
    await panel.getByRole('button', { name: '文件改动轮次' }).click()
    await page.getByRole('menuitem', { name: /你看过全部代码了吗/ }).click()
    await panel.getByRole('searchbox', { name: '搜索当前范围文件' }).fill('visible')
    await expect(action).toBeEnabled()
    await action.click()
    const dialog = page.getByRole('dialog', { name: '撤回本轮成果', exact: true })
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    expect(revertRequests).toHaveLength(0)
    await action.click()
    await dialog.getByRole('button', { name: '确认撤回', exact: true }).click()
    const notice = workspace().getByRole('region', { name: '本次回退结果' })
    await expect(notice).toContainText('部分改动未能回退')
    await expect(notice).toContainText('版本冲突')
    expect(revertRequests).toEqual([{ sessionId: task, scope: 'all', ids: expect.arrayContaining([visible.id, kept.id]) }])
    expect(revertRequests[0].ids).toHaveLength(2)
    expect(other.status).toBe('pending')
    await expect(work().locator('.work-conversation .change-revert-report')).toHaveCount(0)
    await workspace().getByRole('button', { name: '成果', exact: true }).click()
    await expect(notice).toBeVisible()
    await notice.getByRole('button', { name: '关闭回退结果' }).click()
    await expect(notice).toHaveCount(0)
  })

  test('本轮空交付保留上轮两个文件，重载仍显示最近成果且对话卡不移入本轮', async ({}, info) => {
    await assertSelected(original.items[0])
    await expect(workspace().getByRole('button', { name: '选择交付轮次', exact: true })).toContainText('最近成果')
    await expect(workspace().locator('.work-artifacts-workspace__toolbar')).toContainText('2 个交付物')
    await expect(cards(original.runId).locator('.work-final-deliverable')).toHaveCount(2)
    await expect(cards(latest(task)!.runId)).toHaveCount(0)
    await workspace().screenshot({ path: info.outputPath('previous-delivery-retained.png'), animations: 'disabled' })
    await page.reload()
    await assertSelected(original.items[0])
    await expect(workspace().getByRole('button', { name: '选择交付轮次', exact: true })).toContainText('最近成果')
  })

  test('交付物列表可拖动宽度、记住收起状态并恢复默认宽度', async () => {
    const preference = 'aether:work-artifacts-nav'
    await page.evaluate(key => {
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: true, workspace: true, tab: 'files', pane: 'workspace', ratio: 35 }))
      localStorage.setItem(`${key}-ratio`, '36')
      localStorage.setItem(`${key}-open`, 'true')
    }, preference)
    try {
      await page.reload()
      const split = workspace().locator('.work-artifacts-workspace__split')
      const list = split.locator(':scope > .preview-split__list')
      const detail = split.locator(':scope > .preview-split__detail')
      const separator = split.getByRole('separator', { name: '调整交付物列表与预览宽度' })
      const toggle = split.locator('.preview-split__toggle')
      const listPercent = () => list.evaluate(element => Math.round(100 * element.getBoundingClientRect().width / element.parentElement!.getBoundingClientRect().width))
      const detailWidth = () => detail.evaluate(element => element.getBoundingClientRect().width)
      await expect(separator).toBeVisible()
      await expect.poll(listPercent).toBe(36)
      const before = await detailWidth()
      const bounds = (await split.boundingBox())!
      const bar = (await separator.boundingBox())!
      // Use a point on the seam that is not covered by the centered toggle.
      const offset = { x: bar.width / 2, y: bar.height / 4 }
      await separator.hover({ position: offset })
      const x = bar.x + offset.x, y = bar.y + offset.y
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + bounds.width * 0.10, y, { steps: 6 })
      await page.mouse.up()
      await expect.poll(listPercent).toBe(46)
      await expect.poll(detailWidth).toBeLessThan(before)

      const second = original.items[1]
      await list.getByRole('button', { name: second.name, exact: true }).click()
      await assertSelected(second)
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(list).toBeHidden()
      await expect(list.locator('[aria-current="true"]')).toHaveAttribute('data-final-result-item', second.id)
      await assertSelected(second)
      await expect.poll(detailWidth).toBeGreaterThan(before)

      await page.reload()
      await expect(toggle).toHaveAccessibleName('展开成果列表')
      await expect(list).toBeHidden()
      await toggle.click()
      await expect.poll(listPercent).toBe(46)
      await separator.dblclick({ position: offset })
      await expect.poll(listPercent).toBe(30)
      // A reload restores the split preference, not the selected delivery item.
      await list.getByRole('button', { name: second.name, exact: true }).click()
      await assertSelected(second)

      // Narrow the actual workspace pane without triggering the app's single-pane window mode.
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1250, 900))
      const outer = page.getByRole('separator', { name: '调整对话与工作区宽度' })
      for (let index = 0; index < 14; index++) await outer.press('ArrowRight')
      await expect.poll(async () => (await split.boundingBox())!.width).toBeLessThanOrEqual(520)
      await expect(split).toHaveCSS('flex-direction', 'column')
      await expect(separator).toBeHidden()
      await toggle.click()
      await expect(list).toBeHidden()
      await assertSelected(second)
      await toggle.click()
      await expect(list).toBeVisible()
    } finally {
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 900))
      await page.evaluate(key => {
        const viewKey = 'aether.work.view.v1'
        localStorage.setItem(viewKey, JSON.stringify({ ...JSON.parse(localStorage.getItem(viewKey) || '{}'), ratio: 35 }))
        localStorage.removeItem(`${key}-ratio`)
        localStorage.removeItem(`${key}-open`)
      }, preference)
    }
  })

  test('手动查看第二个文件后，新提问和无文件答复保持预览，新的非空交付才更新', async () => {
    const second = original.items[1]
    await cards(original.runId).getByRole('button', { name: `预览 ${second.name}`, exact: true }).click()
    await assertSelected(second)
    await preview().evaluate(element => element.setAttribute('data-retention-marker', 'preserve-preview'))
    const readsBefore = assetReads.filter(read => read.assetId === second.assetId).length
    const emptyRun = await begin('只解释原报告，不生成新的文件')
    await assertSelected(second)
    await expect(preview()).toHaveAttribute('data-retention-marker', 'preserve-preview')
    await finish([])
    await expect(work().getByRole('button', { name: '发送', exact: true })).toBeVisible()
    await assertSelected(second)
    await expect(preview()).toHaveAttribute('data-retention-marker', 'preserve-preview')
    await expect(cards(emptyRun)).toHaveCount(0)
    expect(assetReads.filter(read => read.assetId === second.assetId)).toHaveLength(readsBefore)

    await workspace().locator(`.work-artifacts-workspace__files [data-final-result-item="${original.items[0].id}"]`).click()
    await workspace().locator(`.work-artifacts-workspace__files [data-final-result-item="${second.id}"]`).click()
    const textRun = await begin('继续解释，也不发布成果清单')
    await finish(null)
    await expect(work().getByRole('button', { name: '发送', exact: true })).toBeVisible()
    await assertSelected(second)
    await expect(cards(textRun)).toHaveCount(0)

    const newRun = await begin('现在生成修订后的新报告')
    await assertSelected(second)
    const result = (await finish([['修订报告.pdf', 'NEW_REPORT_CONTENT']]))!
    await assertSelected(result.items[0])
    await expect(preview()).toHaveAttribute('data-final-result-run', newRun)
    await expect(workspace().getByRole('button', { name: '选择交付轮次', exact: true })).toContainText('本轮成果')
    await expect(cards(newRun).locator('.work-final-deliverable')).toHaveCount(1)
    await expect(cards(original.runId).locator('.work-final-deliverable')).toHaveCount(2)
  })

  test('切换到没有文件的另一会话不会带入旧交付物', async () => {
    await assertSelected(original.items[0])
    const before = assetReads.length
    await selectTask(emptyTask)
    await expect(workspace()).toHaveAttribute('data-final-result-session', emptyTask)
    await expect(workspace()).toHaveAttribute('data-final-result-fallback', 'changes')
    await expect(workspace()).toContainText('本会话还没有文件改动。')
    await expect(preview()).toHaveCount(0)
    await expect(workspace()).not.toContainText(original.items[0].name)
    expect(assetReads.slice(before)).toEqual([])
    await selectTask(task)
    await assertSelected(original.items[0])
  })
})
