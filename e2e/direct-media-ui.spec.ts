/** Real Electron direct-media selection, frozen parameters, retry and Agent isolation.
 * The authenticated local engine fixture never calls a media provider. Build first;
 * this suite owns its window and must run with the Playwright single worker. */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun, RootRunRequestConfig } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineModel } from '../src/renderer/src/core/engine/models'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp')
const token = 'direct-media-ui-token', now = Date.now() - 1000
const chatModel: EngineModel = {
  id: 'chat-model', tenantId: 'fixture', provider: 'openai', modelId: 'fixture-chat', displayName: '对话模型',
  apiKey: '', baseUrl: 'https://fixture.invalid', isEnabled: true, createdAt: now, updatedAt: now,
  capabilities: { toolCalling: true }
}
const videoModel: EngineModel = {
  ...chatModel, id: 'video-model', provider: 'fal', modelId: 'video-v1', displayName: '文生视频', modelKind: 'video',
  mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', aspectRatio: '16:9', resolution: '720p', duration: '4s' }
}
const ttsModel: EngineModel = {
  ...chatModel, id: 'tts-model', provider: 'elevenlabs', modelId: 'tts-v1', displayName: '配音模型', modelKind: 'audio',
  mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'stored-voice', outputFormat: 'mp3_44100_128' }
}
const musicModel: EngineModel = {
  ...chatModel, id: 'music-model', provider: 'fal', modelId: 'music-v1', displayName: '音乐模型', modelKind: 'audio',
  mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '10s', outputFormat: 'wav' }
}
const models = [chatModel, videoModel, ttsModel, musicModel]
const titles = new Map([['work-direct-video', '视频直发'], ['work-direct-tts', '配音直发'], ['work-direct-music', '音乐直发'], ['work-direct-agent', 'Agent 会话直发']])
const chats: Record<string, unknown>[] = [], errors: string[] = []
const uploads: { sessionId: string; path: string; size: number }[] = []
const histories = new Map<string, EngineHistoryRow[]>(), runs = new Map<string, RootRun[]>()
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
let app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = '', failNext = ''
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, sessionId = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const bytes = Buffer.concat(chunks)
  if (path === '/api/v1/workspace/upload' && request.method === 'POST') {
    const form = await new Request('http://fixture/upload', { method: 'POST', headers: { 'content-type': String(request.headers['content-type']) }, body: bytes }).formData()
    const file = form.get('file'), owner = form.get('sessionId'), relative = form.get('path')
    if (!file || typeof file === 'string' || typeof owner !== 'string' || !titles.has(owner) || typeof relative !== 'string') throw new Error('Unexpected attachment upload')
    uploads.push({ sessionId: owner, path: relative, size: file.size })
    response.end(envelope({ path: relative, size: file.size })); return
  }
  if (path === '/api/v1/workspace/file/info' && request.method === 'GET') {
    const relative = url.searchParams.get('path') ?? ''
    const file = uploads.find(item => item.sessionId === sessionId && item.path === relative)
    if (!file) { response.writeHead(404).end(envelope(null)); return }
    response.end(envelope({ workspacePath: `/remote/direct-media-default/${relative}`, size: file.size, isDirectory: false })); return
  }
  const parsed: unknown = bytes.length ? JSON.parse(bytes.toString('utf8')) : {}
  const input = record(parsed) ? parsed : {}
  const current = runs.get(sessionId)?.at(-1), rows = histories.get(sessionId) ?? []
  if (path === '/api/v1/chat/admission/context') {
    response.end(envelope({ protocolVersion: 1, tenantId: 'fixture', sessionId,
      namespace: { id: 'direct-media-db', generation: 'one' }, transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: current ? { ...current, attemptId: `attempt-${current.runId}` } : null,
      predecessor: current ? { runId: current.runId, attemptId: `attempt-${current.runId}`, version: current.version } : null })); return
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
    const owner = typeof input.sessionId === 'string' ? input.sessionId : ''
    if (!owner.startsWith('work-') || typeof input.message !== 'string' || !record(input.directMedia)) throw new Error(`Unexpected direct-media request: ${JSON.stringify({ sessionId: input.sessionId, message: input.message })}`)
    chats.push(input)
    const direct = input.directMedia, slot = String(direct.slot), ordinal = (runs.get(owner)?.length ?? 0) + 1
    const selected = models.find(model => model.id === direct.connectionId)
    if (!selected) throw new Error('Unknown direct-media connection')
    const timestamp = Date.now(), suffix = `${owner}-${ordinal}`
    const run: RootRun = { schemaVersion: 1, runId: `run-${suffix}`, sessionId: owner, turnId: `turn-${suffix}`,
      userMessageId: `user-${suffix}`, assistantMessageId: `assistant-${suffix}`, seq: ordinal, version: 1, status: 'running',
      modelId: direct.connectionId, actualModelId: selected.modelId, pending: [], workspacePaths: [],
      requestConfig: { directMedia: direct as NonNullable<RootRunRequestConfig['directMedia']> },
      createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp }
    const user: EngineHistoryRow = { id: run.userMessageId, role: 'user', content: input.message, createdAt: timestamp, conversationId: run.turnId, metadata: { rootRunId: run.runId } }
    const assistant: EngineHistoryRow = { id: run.assistantMessageId, role: 'assistant', content: '', createdAt: timestamp + 1, conversationId: run.turnId, metadata: { rootRunId: run.runId } }
    const failed = failNext === String(input.message); failNext = ''
    const terminal: RootRun = { ...run, version: 2, status: failed ? 'failed' : 'succeeded', updatedAt: timestamp + 2, finishedAt: timestamp + 2,
      ...(failed ? { error: { message: '本地媒体任务失败，请重试' } } : {}) }
    assistant.content = failed ? '' : `DIRECT_MEDIA_OK：${slot}`
    runs.set(owner, [...(runs.get(owner) ?? []), terminal]); histories.set(owner, [...(histories.get(owner) ?? []), user, assistant])
    if (record(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: terminal })
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const events: ChatSsePayload[] = [{ run }, { userMessage: user }, ...(failed ? [] : [{ content: String(assistant.content) }] as ChatSsePayload[]), { run: terminal }]
    events.forEach((payload, index) => response.write(`id: ${run.runId}:${index + 1}\ndata: ${JSON.stringify(payload)}\n\n`))
    response.end('data: [DONE]\n\n'); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot: input.workspaceRoot })); return }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') { response.end(envelope({ text: '[]' })); return }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId,
      preview: row.content, createdAt: row.createdAt })), messages: rows, loadedTurnIds: users.map(row => row.id),
      revision: `${sessionId}-${rows.length}`, mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (request.method === 'PUT' && /\/output-metrics$/u.test(path)) { response.end(envelope({})); return }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation: ${request.method} ${path}`)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'d'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'direct-media-ui' }
    : path === '/api/v1/models' ? models
    : path === '/api/v1/model-gateways/capabilities' ? { directMediaV1: true, standaloneImageGeneration: true }
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId, source: 'persisted', eventId: null, finished: true,
      history: rows, projection: [], run: current, runs: runs.get(sessionId) ?? [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run: current, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: runs.get(sessionId) ?? [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...titles].map(([id, title]) => ({ sessionId: id, title, lastAt: Date.now(), messageCount: histories.get(id)?.length ?? 0 }))
    : path === '/api/v1/workspace/directory' ? { root: '/remote/direct-media-default', bindingEpoch: `binding-${sessionId}`, entries: [] }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: sessionId === 'work-direct-agent' ? 'fixture-agent' : null,
      metadata: sessionId === 'work-direct-agent' ? { name: '固定 Agent' } : null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'off', effectiveScope: 'off', enabled: false, sessionId }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

async function selectModel(label: string): Promise<void> {
  await page.locator('.work-view .model-picker .select__trigger').click()
  const menu = page.locator('.model-select-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('group', { name: / · 直接生成$/u }).getByRole('menuitem', { name: label, exact: true }).click()
  await expect(menu).toHaveCount(0)
}
async function openHome(): Promise<void> {
  await page.locator('.work-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '任务目标', exact: true })).toBeVisible()
}
async function send(text: string, button: string): Promise<void> {
  const before = chats.length
  await page.getByRole('button', { name: button, exact: true }).click()
  try {
    await expect.poll(() => chats.length).toBe(before + 1)
  } catch (error) {
    throw new Error(`发送未完成：${JSON.stringify(await page.locator('[role="alert"]').allTextContents())}`, { cause: error })
  }
  await expect(page.locator('.work-view')).toContainText(text)
}
function requestAt(index: number): Record<string, unknown> {
  return chats[index]
}

test.describe.serial('音视频模型直接生成', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtures, { recursive: true }); fixture = mkdtempSync(join(fixtures, 'direct-media-ui-profile-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`, source = engineStorageKey({ mode: 'remote', baseUrl: origin })
    storageKey = 'aether.work.state.v1:' + encodeURIComponent(source)
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: '/remote/direct-media-default',
      autoStartEngine: true, lastSessionId: 'work-direct-agent', lastFolder: '', lastModelId: chatModel.id, appearance: 'light', thinkingMode: 'off' }))
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
      'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.stack ?? error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 960); window.show(); window.focus() })
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
    const tasks = [...titles].map(([id, title]) => ({ id, title, status: 'done', draft: '', mentions: [], createdAt: now, updatedAt: now,
      workspacePath: null, modelId: chatModel.id, agentId: id === 'work-direct-agent' ? 'fixture-agent' : undefined, attachments: [], sources: [] }))
    await page.evaluate(({ key, tasks }) => {
      window.dispatchEvent(new Event('blur'))
      localStorage.setItem(key, JSON.stringify({ tasks, activeTaskId: 'work-direct-agent', homeSources: [] }))
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }))
    }, { key: storageKey, tasks })
    await page.reload(); await expect(page.getByRole('textbox', { name: '继续对话', exact: true })).toBeVisible()
  })
  test.beforeEach(() => { chats.length = 0; histories.clear(); runs.clear(); admissions.clear(); failNext = '' })
  test.afterEach(async ({}, info) => {
    if (page && !page.isClosed()) { const path = info.outputPath('direct-media.png'); await page.screenshot({ path }); await info.attach('direct-media', { path, contentType: 'image/png' }) }
    expect(errors).toEqual([])
  })
  test.afterAll(async () => {
    try { await app?.close() } finally {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtures || !basename(target).startsWith('direct-media-ui-profile-')) throw new Error('Unsafe direct-media fixture cleanup')
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('首页三类媒体可单独选中，空参数与本轮参数冻结，失败重试恢复原配置', async ({}, testInfo) => {
    await openHome()
    await selectModel('视频模型 文生视频 文生视频 fal.ai')
    await expect(page.getByRole('combobox', { name: '本轮视频画幅', exact: true })).toHaveAttribute('placeholder', '默认：16:9')
    await expect(page.getByRole('combobox', { name: '本轮视频时长', exact: true })).toHaveAttribute('placeholder', '默认：4s')
    const defaultsScreenshot = testInfo.outputPath('media-default-placeholders.png')
    await page.screenshot({ path: defaultsScreenshot, animations: 'disabled' })
    await testInfo.attach('媒体默认提示完整显示', { path: defaultsScreenshot, contentType: 'image/png' })
    await page.getByRole('textbox', { name: '任务目标', exact: true }).fill('生成一段海浪视频')
    await send('生成一段海浪视频', '生成视频')
    await expect(page.locator('.work-view')).toContainText('DIRECT_MEDIA_OK：video')
    expect(requestAt(0)).toMatchObject({ model: 'video-model', directMedia: { version: 1, slot: 'video', connectionId: 'video-model', operation: 'text-to-video', params: {} } })
    expect(requestAt(0).agentId).toBeUndefined(); expect(requestAt(0).attachments ?? []).toEqual([])

    await openHome()
    await selectModel('音频模型 配音模型 文本配音 ElevenLabs')
    const voice = page.getByRole('group', { name: '本轮配音参数', exact: true })
    await expect(voice.getByRole('textbox', { name: '本轮配音音色 ID', exact: true })).toHaveAttribute('placeholder', '默认：stored-voice')
    await voice.getByRole('button', { name: '本轮配音更多参数', exact: true }).click()
    await page.getByRole('dialog', { name: '本轮配音更多参数', exact: true }).getByRole('combobox', { name: '本轮配音语速', exact: true }).fill('1.1')
    await page.getByRole('textbox', { name: '任务目标', exact: true }).fill('生成一句欢迎配音')
    await send('生成一句欢迎配音', '生成配音')
    await expect(page.locator('.work-view')).toContainText('DIRECT_MEDIA_OK：audioTts')
    expect(requestAt(1).directMedia).toEqual({ version: 1, slot: 'audioTts', connectionId: 'tts-model', operation: 'text-to-speech', params: { speed: 1.1 } })

    await openHome()
    await selectModel('音频模型 音乐模型 文生音乐 fal.ai')
    const music = page.getByRole('group', { name: '本轮音乐参数', exact: true })
    await music.getByRole('combobox', { name: '本轮音乐时长', exact: true }).fill('30s')
    await music.getByRole('button', { name: '本轮音乐更多参数', exact: true }).click()
    await page.getByRole('dialog', { name: '本轮音乐更多参数', exact: true }).getByRole('combobox', { name: '本轮音乐输出格式', exact: true }).fill('mp3')
    failNext = '生成一段轻快配乐'
    await page.getByRole('textbox', { name: '任务目标', exact: true }).fill(failNext)
    await send(failNext, '生成音乐')
    const notice = page.locator('.work-error-notice--compact')
    await expect(notice).toContainText('本地媒体任务失败，请重试')
    await expect(page.getByRole('textbox', { name: '继续对话', exact: true })).toBeEmpty()
    await page.reload()
    await expect(notice).toContainText('本地媒体任务失败，请重试')
    await notice.getByRole('button', { name: '任务恢复更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '编辑后重试', exact: true }).click()
    await expect(page.getByRole('textbox', { name: '继续对话', exact: true })).toContainText(failNext)
    await expect(music.getByRole('combobox', { name: '本轮音乐时长', exact: true })).toHaveValue('30s')
    await send(failNext, '生成音乐')
    await expect(page.locator('.work-view')).toContainText('DIRECT_MEDIA_OK：audioMusic')
    expect(requestAt(3).directMedia).toEqual(requestAt(2).directMedia)
    expect(requestAt(3).directMedia).toEqual({ version: 1, slot: 'audioMusic', connectionId: 'music-model', operation: 'text-to-music', params: { duration: '30s', outputFormat: 'mp3' } })
  })

  test('已绑定 Agent 的会话可显式直发且请求不携带 Agent，附件仍被拦截', async () => {
    await page.locator('.work-sidebar__task-row[data-task-id="work-direct-agent"] .work-sidebar__task').click()
    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    await expect(input).toBeVisible()
    await input.fill('附件不能混入直发')
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles({
      name: 'not-allowed.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment')
    })
    const reference = input.locator('[data-mention-key][data-attachment-id]').filter({ hasText: 'not-allowed.txt' })
    await expect(reference).toBeVisible()
    await selectModel('音频模型 音乐模型 文生音乐 fal.ai')
    await expect(page.getByRole('button', { name: '生成音乐', exact: true })).toBeDisabled()
    await expect.poll(() => chats.length).toBe(0)
    await reference.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '移除引用 Delete', exact: true }).click()
    await expect(page.getByRole('button', { name: '生成音乐', exact: true })).toBeEnabled()
    await input.fill('保留 Agent 绑定，直接生成配乐')
    await expect(input).toContainText('保留 Agent 绑定，直接生成配乐')
    await send('保留 Agent 绑定，直接生成配乐', '生成音乐')
    await expect(page.locator('.work-view')).toContainText('DIRECT_MEDIA_OK：audioMusic')
    expect(requestAt(0)).toMatchObject({ message: '保留 Agent 绑定，直接生成配乐', model: 'music-model', directMedia: { slot: 'audioMusic', params: {} } })
    expect(requestAt(0).attachments).toBeUndefined()
    expect(requestAt(0).agentId).toBeUndefined()
    const task = await page.evaluate(key => {
      const state = JSON.parse(localStorage.getItem(key) ?? '{}') as { tasks: Array<{ id: string; agentId?: string }> }
      return state.tasks.find(item => item.id === 'work-direct-agent')
    }, storageKey)
    expect(task?.agentId).toBe('fixture-agent')
  })
})
