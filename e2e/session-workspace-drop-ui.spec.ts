/** Real Electron + isolated mock engine: project-scoped session drag/drop,
 * explicit workspace-switch confirmation, identity/draft/history preservation,
 * empty registered targets, failed moves, and idle-only submission. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { SessionState, SessionTask } from '../src/renderer/src/features/sessions/state'
import { engineStorageKey, sessionStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp/session-workspace-drop')
const token = 'session-workspace-drop-token'
const sourceRoot = 'D:/workspace-drop/source', targetRoot = 'D:/workspace-drop/empty', independentRoot = 'D:/workspace-drop/independent'
const now = Date.now() - 60_000
const idleDraft = `尚未发送的草稿 @${sourceRoot}/旧目录资料.txt`
const idleAttachment = { path: `${sourceRoot}/旧目录资料.txt`, name: '旧目录资料.txt', type: 'text/plain', size: 24, inlineReference: true }
const idleSource = { path: `${sourceRoot}/原始资料.txt`, name: '原始资料.txt', type: 'text/plain', size: 36 }
const idleMention = { displayText: '旧目录资料.txt', source: 'file' as const, origin: 'attachment' as const, path: idleAttachment.path, textOffset: idleDraft.indexOf(`@${idleAttachment.path}`) }
const task = (id: string, workspacePath: string | null, status: SessionTask['status'] = 'done'): SessionTask => ({
  id: `work-${id}`, title: `拖拽会话 ${id}`, workspacePath, status, createdAt: now - 10_000, updatedAt: now,
  draft: id === 'idle' ? idleDraft : '尚未发送的草稿', modelId: '',
  attachments: id === 'idle' ? [idleAttachment] : [], sources: id === 'idle' ? [idleSource] : [],
  ...(id === 'idle' ? { mentions: [idleMention] } : {}),
  ...(status === 'running' || status === 'waiting' ? { activity: {
    runId: `root-${id}`, seq: 1, version: 2, status: 'running' as const, updatedAt: now, pendingAsk: 0, pendingPermission: 0,
  } } : {}),
})
const seededTasks: SessionTask[] = [task('idle', sourceRoot), task('running', sourceRoot, 'running'), task('waiting', sourceRoot, 'waiting'), task('other', independentRoot), task('unbound', null)]
const bindings = new Map(seededTasks.map(item => [item.id, item.workspacePath ?? sourceRoot]))
const rebindRequests: Array<{ sessionId: string; workspaceRoot: string | null }> = []
const ordinaryBindRequests: Array<{ sessionId: string; workspaceRoot?: string }> = []
const directoryReads: Array<{ sessionId: string; workspaceRoot: string }> = []
const chatRequests: Array<{ sessionId: string; workspaceRoot?: string; workspaceBindingEpoch?: string; workspacePaths?: string[] }> = []
const historyReads: string[] = [], snapshotReads: string[] = [], activeSnapshotReads: string[] = []
const remoteActive = new Set<string>()
const errors: string[] = [], fixtureErrors: string[] = []
let app: ElectronApplication | undefined, page: Page, profile = '', storageKey = '', preferencesKey = ''
let failRebind = false, failOldDirectoryOnce = false
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  let raw = ''; for await (const chunk of request) raw += chunk.toString()
  const body: unknown = raw ? JSON.parse(raw) : null
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (path === '/api/v1/workspace/rebind') {
    if (request.method !== 'POST' || !body || typeof body !== 'object' || !('sessionId' in body) || !('workspaceRoot' in body) ||
      typeof body.sessionId !== 'string' || (body.workspaceRoot !== null && typeof body.workspaceRoot !== 'string')) throw new Error(`Unexpected rebind ${request.method} ${path}: ${raw}`)
    rebindRequests.push({ sessionId: body.sessionId, workspaceRoot: body.workspaceRoot })
    if (failRebind) { response.writeHead(500).end(JSON.stringify({ code: 500, message: '模拟工作区切换失败', data: null })); return }
    const nextRoot = body.workspaceRoot ?? `D:/workspace-drop/scratch/${body.sessionId}`
    bindings.set(body.sessionId, nextRoot)
    response.end(envelope({ workspaceRoot: nextRoot, bindingEpoch: 'two', bound: body.workspaceRoot !== null, contractVersion: 2 })); return
  }
  if (path === '/api/v1/workspace/bind') {
    if (!body || typeof body !== 'object' || typeof body.sessionId !== 'string') throw new Error(`Unexpected bind ${request.method} ${path}: ${raw}`)
    ordinaryBindRequests.push({ sessionId: body.sessionId, ...(typeof body.workspaceRoot === 'string' ? { workspaceRoot: body.workspaceRoot } : {}) })
    response.end(envelope({ workspaceRoot: bindings.get(body.sessionId) ?? sourceRoot, bindingEpoch: 'one', contractVersion: 2 })); return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    if (!body || typeof body !== 'object' || !('sessionId' in body) || typeof body.sessionId !== 'string' ||
      !('workspacePaths' in body) || !Array.isArray(body.workspacePaths)) throw new Error(`Unexpected chat ${raw}`)
    chatRequests.push({ sessionId: body.sessionId, workspacePaths: body.workspacePaths,
      ...('workspaceBindingEpoch' in body && typeof body.workspaceBindingEpoch === 'string' ? { workspaceBindingEpoch: body.workspaceBindingEpoch } : {}) })
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return
  }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') {
    response.end(envelope({ text: '[]' })); return
  }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation ${request.method} ${path}: ${raw}`)
  const item = seededTasks.find(task => task.id === id), active = item?.status === 'running' || item?.status === 'waiting' || remoteActive.has(id)
  const workspaceRoot = bindings.get(id) ?? sourceRoot
  if (path === '/api/v1/workspace/directory') {
    directoryReads.push({ sessionId: id, workspaceRoot })
    if (id === 'work-idle' && workspaceRoot === sourceRoot && failOldDirectoryOnce) {
      response.writeHead(404).end(JSON.stringify({ code: 40400, message: '原工作区不可用', data: null })); return
    }
  }
  if (path === '/api/v1/chat/snapshot') {
    snapshotReads.push(id)
    if (active) activeSnapshotReads.push(id)
  }
  if (path === '/api/v1/conversation/display') historyReads.push(id)
  const run: RootRun | undefined = item ? { schemaVersion: 1, runId: `root-${id}`, sessionId: id, turnId: `turn-${id}`,
    userMessageId: `user-${id}`, assistantMessageId: `assistant-${id}`, seq: 1, version: 2,
    status: active ? item?.status === 'waiting' ? 'waiting' : 'running' : 'succeeded', modelId: '',
    pending: [], workspacePaths: [workspaceRoot], createdAt: item.createdAt, updatedAt: item.updatedAt,
    ...(active ? {} : { finishedAt: item.updatedAt }) } : undefined
  const history = item ? [
    { id: `user-${id}`, role: 'user', content: '保留的历史问题', createdAt: item.createdAt, conversationId: `turn-${id}`, metadata: { rootRunId: `root-${id}` } },
    { id: `assistant-${id}`, role: 'assistant', content: `HISTORY:${id}`, createdAt: item.updatedAt, conversationId: `turn-${id}`, metadata: { rootRunId: `root-${id}` } },
  ] : []
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'d'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general'], subagentSchemaVersion: 1, instanceId: 'workspace-drop-fixture' }
    : path === '/api/v1/models' ? []
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'workspace-drop-fixture', sessionId: id,
      namespace: { id: 'workspace-drop-db', generation: 'one' }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 }, root: null, predecessor: null }
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: !active, history, projection: [], run, runs: run ? [run] : [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: active, finished: !active, run, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: run ? [run] : [] }
    : path === '/api/v1/conversation/history' ? history
    : path === '/api/v1/conversation/display' ? { schemaVersion: 1, grouping: 'root', turns: history.filter(row => row.role === 'user').map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: history, loadedTurnIds: history.filter(row => row.role === 'user').map(row => row.id), revision: id, mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' }
    : path === '/api/v1/conversation/sessions' ? []
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [], bindingEpoch: 'two' }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(item), agentId: null, metadata: null, agent: null }
    : /\/sessions\/[^/]+\/toolkits$/.test(path) ? { toolkits: [] }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'off', effectiveScope: 'off', enabled: false, sessionId: id }
    : path === '/api/v1/memory/preferences' ? { enabled: false, globalEnabled: false, sessionDefaultEnabled: false }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] }
    : path === '/api/v1/settings' ? {} : []
  response.end(envelope(data))
})().catch(error => { fixtureErrors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end('Workspace drop fixture failed') }) })

const sidebar = (): Locator => page.locator('.work-sidebar')
const group = (path: string): Locator => sidebar().locator(`.work-sidebar__project-group[data-project-key=${JSON.stringify(path)}]`)
const row = (id: string): Locator => sidebar().locator(`.work-sidebar__task-row[data-task-id="work-${id}"]`)
const taskButton = (id: string): Locator => row(id).locator('.work-sidebar__task')
const targetHeading = (path: string): Locator => group(path).locator('.work-sidebar__project-heading-row')
const savedState = async (): Promise<SessionState> => {
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}') as SessionState, storageKey)
}
async function seed(activeTaskId: string | null = null, unavailable = false): Promise<void> {
  bindings.clear(); for (const item of seededTasks) bindings.set(item.id, item.workspacePath ?? sourceRoot)
  rebindRequests.length = 0; ordinaryBindRequests.length = 0; directoryReads.length = 0; chatRequests.length = 0
  historyReads.length = 0; snapshotReads.length = 0; activeSnapshotReads.length = 0; remoteActive.clear()
  failRebind = false; failOldDirectoryOnce = unavailable
  await page.evaluate(({ storageKey, preferencesKey, tasks, activeTaskId, sourceRoot, targetRoot }) => {
    localStorage.setItem(storageKey, JSON.stringify({ tasks, activeTaskId: activeTaskId ? `work-${activeTaskId}` : null, homeDraft: '', homeWorkspacePath: sourceRoot,
      homeSessionId: null, homeAttachments: [], homeSources: [] }))
    localStorage.setItem(preferencesKey, JSON.stringify({ registeredPaths: [targetRoot], pinnedPaths: [], archivedPaths: [], names: {},
      selectedPath: sourceRoot, selectedCollection: 'projects', sort: 'recent' }))
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 50 }))
  }, { storageKey, preferencesKey, tasks: seededTasks, activeTaskId, sourceRoot, targetRoot })
  await page.reload(); await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
  await sidebar().getByRole('tab', { name: '项目', exact: true }).click()
  await expect(targetHeading(targetRoot)).toBeVisible()
}

async function drag(id: string, target: string): Promise<void> {
  await taskButton(id).dragTo(targetHeading(target))
}

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true }); profile = mkdtempSync(join(fixtureRoot, 'profile-'))
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  const origin = `http://127.0.0.1:${address.port}`, source = engineStorageKey({ mode: 'remote', baseUrl: origin })
  storageKey = sessionStorageKey('aether.work.state.v1', source); preferencesKey = sessionStorageKey('aether.work.projects.v1', source)
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: sourceRoot,
    autoStartEngine: true, lastFolder: '', lastModelId: '', appearance: 'light', thinkingMode: 'off' }))
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
    'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL', 'AETHER_IDE_REMOTE_INSTANCE_TOKEN'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(profile, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`], cwd: root, env })
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setContentSize(1440, 1000); win.show(); win.focus() })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
})
test.beforeEach(async () => { await seed() })
test.afterEach(async ({}, info) => {
  await info.attach('workspace-drop-fixture', { body: JSON.stringify({ errors, fixtureErrors, rebindRequests }, null, 2), contentType: 'application/json' })
  if (info.status !== info.expectedStatus && page && !page.isClosed()) await page.screenshot({ path: info.outputPath('failure.png') })
  expect(errors).toEqual([]); expect(fixtureErrors).toEqual([])
})
test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections(); if (server.listening) await new Promise<void>(done => server.close(() => done()))
    if (profile) { const target = resolve(profile); if (dirname(target) !== fixtureRoot || !basename(target).startsWith('profile-')) throw new Error('Unsafe workspace drop fixture cleanup')
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  }
})

test('取消确认和运行中会话不提交，空闲时独立组不高亮', async () => {
  // 空闲时 dropTarget 为 null；独立组使用固定 key，不会在空闲时误命中拖放高亮。
  const independentHeading = group('__independent__').locator('.work-sidebar__project-heading-row')
  await expect(independentHeading).not.toHaveAttribute('data-workspace-drop-target', /./)
  await expect(taskButton('idle')).toHaveAttribute('draggable', 'true')
  await expect(taskButton('running')).toHaveAttribute('draggable', 'false')
  await expect(taskButton('waiting')).toHaveAttribute('draggable', 'false')
  await expect(taskButton('unbound')).toHaveAttribute('draggable', 'true')
  await drag('idle', sourceRoot)
  await expect(page.getByRole('dialog', { name: '切换主工作区', exact: true })).toHaveCount(0)
  expect(rebindRequests).toEqual([])
  await drag('unbound', '__independent__')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(rebindRequests).toEqual([])
  await drag('idle', targetRoot)
  const dialog = page.getByRole('dialog', { name: '切换主工作区', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText(sourceRoot); await expect(dialog).toContainText(targetRoot)
  await expect(dialog).toContainText('保留原会话 ID、历史和草稿'); await expect(dialog).toContainText('不搬迁任何文件')
  expect(rebindRequests).toEqual([])
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toHaveCount(0); expect(rebindRequests).toEqual([])
  expect((await savedState()).tasks.find(item => item.id === 'work-idle')?.workspacePath).toBe(sourceRoot)
  await expect(independentHeading).not.toHaveAttribute('data-workspace-drop-target', /./)
  await taskButton('idle').click()
  await expect.poll(() => savedState().then(state => state.activeTaskId)).toBe('work-idle')
})

test('项目会话可拖到独立会话解绑，独立会话可拖进项目绑定', async () => {
  await drag('idle', '__independent__')
  const unbindDialog = page.getByRole('dialog', { name: '解绑项目工作区', exact: true })
  await expect(unbindDialog).toBeVisible()
  await expect(unbindDialog).toContainText(sourceRoot)
  await unbindDialog.getByRole('button', { name: '解绑工作区', exact: true }).click()
  await expect.poll(() => savedState().then(state => state.tasks.find(item => item.id === 'work-idle')?.workspacePath)).toBeNull()
  expect(rebindRequests).toEqual([{ sessionId: 'work-idle', workspaceRoot: null }])

  await drag('unbound', targetRoot)
  const bindDialog = page.getByRole('dialog', { name: '绑定项目工作区', exact: true })
  await expect(bindDialog).toBeVisible()
  await expect(bindDialog).toContainText(targetRoot)
  await bindDialog.getByRole('button', { name: '绑定工作区', exact: true }).click()
  await expect.poll(() => savedState().then(state => state.tasks.find(item => item.id === 'work-unbound')?.workspacePath)).toBe(targetRoot)
  expect(rebindRequests).toEqual([
    { sessionId: 'work-idle', workspaceRoot: null },
    { sessionId: 'work-unbound', workspaceRoot: targetRoot },
  ])
})

test('选中会话移动后仅展开定位目标项目，不额外切换会话', async () => {
  await seed('idle')
  const target = group(targetRoot)
  await target.locator('.work-sidebar__project-heading').click()
  await expect(target).toHaveAttribute('data-collapsed', 'true')
  await drag('idle', targetRoot)
  await page.getByRole('dialog', { name: '切换主工作区', exact: true }).getByRole('button', { name: '切换工作区', exact: true }).click()
  await expect.poll(() => savedState().then(state => state.tasks.find(item => item.id === 'work-idle')?.workspacePath)).toBe(targetRoot)
  await expect(target).not.toHaveAttribute('data-collapsed', 'true')
  await expect(target.locator('[data-task-id="work-idle"]')).toBeVisible()
  await expect(target.locator('[data-task-id="work-idle"]')).toHaveAttribute('data-selected', 'true')
  expect((await savedState()).activeTaskId).toBe('work-idle')
})

test('确认后改绑原 ID，保留草稿与历史并接收登记空目录', async () => {
  await drag('idle', targetRoot)
  const dialog = page.getByRole('dialog', { name: '切换主工作区', exact: true })
  expect(rebindRequests).toEqual([])
  await dialog.getByRole('button', { name: '切换工作区', exact: true }).click()
  await expect.poll(() => rebindRequests).toEqual([{ sessionId: 'work-idle', workspaceRoot: targetRoot }])
  await expect.poll(() => savedState().then(state => state.tasks.find(item => item.id === 'work-idle')?.workspacePath)).toBe(targetRoot)
  const state = await savedState(), moved = state.tasks.find(item => item.id === 'work-idle')
  expect(moved).toMatchObject({ id: 'work-idle', draft: idleDraft, workspacePath: targetRoot, attachments: [idleAttachment], sources: [idleSource], mentions: [idleMention] })
  await expect(group(targetRoot).locator('[data-task-id="work-idle"]')).toBeVisible()
  await expect(group(sourceRoot).locator('[data-task-id="work-idle"]')).toHaveCount(0)
  expect(state.activeTaskId).toBeNull()
  await taskButton('idle').click()
  await expect(page.locator('.work-main')).toContainText('保留的历史问题')
  await expect(page.locator('.work-main')).toContainText('HISTORY:work-idle')
  await expect.poll(() => savedState().then(current => current.activeTaskId)).toBe('work-idle')
  await expect.poll(() => savedState().then(current => current.tasks.find(item => item.id === 'work-idle')?.draft)).toBe(idleDraft)
})

test('选中会话在原目录失效时改绑，恢复历史草稿附件且不触发普通绑定', async () => {
  await seed('idle', true)
  const unavailable = page.getByRole('button', { name: '当前工作区：原工作区不可用', exact: true })
  await expect(unavailable).toBeVisible()
  await expect(page.locator('.work-main')).toContainText('保留的历史问题')
  await expect(page.locator('.work-main')).toContainText('HISTORY:work-idle')
  await expect(page.locator('.work-main .work-chat__input')).toContainText('尚未发送的草稿')
  await expect(page.locator('.work-main .work-chat__input [data-mention-key]')).toContainText(idleMention.displayText)
  await expect(page.locator('.work-main').getByText(idleAttachment.name, { exact: true }).first()).toBeVisible()
  const bindsBefore = ordinaryBindRequests.length
  const historyBefore = historyReads.filter(id => id === 'work-idle').length
  const snapshotsBefore = snapshotReads.filter(id => id === 'work-idle').length
  await drag('idle', targetRoot)
  await page.getByRole('dialog', { name: '切换主工作区', exact: true }).getByRole('button', { name: '切换工作区', exact: true }).click()
  await expect.poll(() => rebindRequests).toEqual([{ sessionId: 'work-idle', workspaceRoot: targetRoot }])
  await expect.poll(() => savedState().then(state => state.tasks.find(item => item.id === 'work-idle')?.workspacePath)).toBe(targetRoot)
  await expect.poll(() => directoryReads.filter(read => read.sessionId === 'work-idle' && read.workspaceRoot === targetRoot).length).toBeGreaterThan(0)
  await expect.poll(() => historyReads.filter(id => id === 'work-idle').length).toBeGreaterThan(historyBefore)
  await expect.poll(() => snapshotReads.filter(id => id === 'work-idle').length).toBeGreaterThan(snapshotsBefore)
  expect(ordinaryBindRequests.slice(bindsBefore)).toEqual([])
  await expect(page.getByRole('button', { name: `当前工作区：${targetRoot}`, exact: true })).toBeVisible()
  await expect(page.locator('.work-main')).toContainText('保留的历史问题')
  await expect(page.locator('.work-main')).toContainText('HISTORY:work-idle')
  await expect(page.locator('.work-main .work-chat__input')).toContainText('尚未发送的草稿')
  await expect(page.locator('.work-main .work-chat__input [data-mention-key]')).toContainText(idleMention.displayText)
  await expect(page.locator('.work-main').getByText(idleAttachment.name, { exact: true }).first()).toBeVisible()
  const moved = (await savedState()).tasks.find(item => item.id === 'work-idle')
  expect(moved).toMatchObject({ id: 'work-idle', draft: idleDraft, attachments: [idleAttachment], sources: [idleSource], mentions: [idleMention] })
  expect(ordinaryBindRequests.slice(bindsBefore)).toEqual([])
})

test('改绑后下一轮发送沿用原会话 ID 与新目录', async () => {
  await seed('idle')
  await expect(page.locator('.work-main')).toContainText('HISTORY:work-idle')
  await drag('idle', targetRoot)
  await page.getByRole('dialog', { name: '切换主工作区', exact: true }).getByRole('button', { name: '切换工作区', exact: true }).click()
  await expect.poll(() => savedState().then(state => state.tasks.find(item => item.id === 'work-idle')?.workspacePath)).toBe(targetRoot)
  const input = page.locator('.work-main .work-chat__input')
  await input.click()
  await input.pressSequentially('请在新目录继续')
  await page.locator('.work-main').getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => chatRequests).toEqual([{ sessionId: 'work-idle', workspacePaths: [targetRoot] }])
  expect(ordinaryBindRequests).toEqual([{ sessionId: 'work-idle', workspaceRoot: targetRoot }])
  await expect.poll(() => directoryReads.filter(read => read.sessionId === 'work-idle' && read.workspaceRoot === targetRoot).length).toBeGreaterThan(0)
})

test('本地已完成但引擎快照仍运行时不允许改绑', async () => {
  await seed('idle')
  await expect(page.locator('.work-main')).toContainText('HISTORY:work-idle')
  remoteActive.add('work-idle')
  await drag('idle', targetRoot)
  await page.getByRole('dialog', { name: '切换主工作区', exact: true }).getByRole('button', { name: '切换工作区', exact: true }).click()
  await expect(page.locator('.toast-host__item--error')).toContainText(/运行|执行|待处理|审批|空闲/)
  await expect.poll(() => activeSnapshotReads.filter(id => id === 'work-idle').length).toBeGreaterThan(0)
  expect(rebindRequests).toEqual([])
  expect(ordinaryBindRequests).toEqual([])
  expect((await savedState()).tasks.find(item => item.id === 'work-idle')?.workspacePath).toBe(sourceRoot)
  await expect(group(sourceRoot).locator('[data-task-id="work-idle"]')).toBeVisible()
  await expect(group(targetRoot).locator('[data-task-id="work-idle"]')).toHaveCount(0)
})

test('改绑失败显示错误且会话留在原项目', async () => {
  failRebind = true
  await drag('idle', targetRoot)
  await page.getByRole('dialog', { name: '切换主工作区', exact: true }).getByRole('button', { name: '切换工作区', exact: true }).click()
  await expect(page.locator('.toast-host__item--error')).toContainText('模拟工作区切换失败')
  await expect.poll(() => rebindRequests).toEqual([{ sessionId: 'work-idle', workspaceRoot: targetRoot }])
  expect((await savedState()).tasks.find(item => item.id === 'work-idle')?.workspacePath).toBe(sourceRoot)
  await expect(group(sourceRoot).locator('[data-task-id="work-idle"]')).toBeVisible()
  await expect(group(targetRoot).locator('[data-task-id="work-idle"]')).toHaveCount(0)
  await expect(targetHeading(targetRoot)).not.toHaveAttribute('data-workspace-drop-target', 'true')
})
