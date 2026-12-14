/**
 * Real Electron + owned HTTP/SSE: verifies end-to-end next-step recommendations
 * after a live assistant turn settles — hover preview ("将发送的内容"), edit-to-draft
 * without dismissing, direct send while preserving composer draft, failure retry,
 * and no spurious utility/chat calls on historical replay.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { ChatSsePayload } from '../src/shared/ipc'
import { stripOriginalDeliveryGuidance } from '../src/shared/delivery-fallback-contract'
import type { RootRun } from '../src/shared/root-run'
import { normalizeTurnOutputMetrics, TURN_OUTPUT_METRICS_SCHEMA_VERSION } from '../src/shared/turn-output'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { SESSION_TITLE_SYSTEM_PROMPT } from '../src/renderer/src/features/sessions/task-title'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp')
const sessionId = 'work-next-step-recommendations'
const title = '下一步建议交互核对'
const token = 'next-step-rec-token'
const modelId = 'next-step-chat-model'
const utilityModelId = 'next-step-utility-model'
const workspaceRoot = '/remote/next-step-rec'

const runs: RootRun[] = []
const history: EngineHistoryRow[] = []
const projection: ChatSsePayload[] = []
const errors: string[] = []
const chats: Array<Record<string, unknown>> = []
const utilityRequests: Array<Record<string, unknown>> = []
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()

let current: RootRun
let stream: ServerResponse | undefined
let app: ElectronApplication | undefined
let page: Page
let fixture = ''
let storageKey = ''
let generation = 0
let utilityMode: 'normal' | 'fail-once' | 'empty' = 'normal'
let utilityFailedOnce = false
let statusBusy = false
let transientRunVersion: number | undefined
let holdUtilityResponse: Promise<void> | undefined
let releaseUtilityResponse: (() => void) | undefined
let snapshotDelayMs = 0
let multiSegmentStream = false
let snapshotRequests = 0

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const active = (): boolean => statusBusy || ['running', 'waiting'].includes(current.status)

function appendRun(status: RootRun['status'], prompt: string, reply: string): RootRun {
  const seq = runs.length + 1
  const at = Date.now()
  const id = `next-step-${generation}-${seq}`
  const run: RootRun = {
    schemaVersion: 1,
    runId: `${id}-root`,
    sessionId,
    turnId: `${id}-turn`,
    userMessageId: `${id}-user`,
    assistantMessageId: `${id}-assistant`,
    seq,
    version: 1,
    status,
    modelId,
    pending: [],
    workspacePaths: [workspaceRoot],
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    ...(['running', 'waiting'].includes(status) ? {} : { finishedAt: at })
  }
  const metadata = { rootRunId: run.runId, turnId: run.turnId }
  runs.push(run)
  history.push(
    { id: run.userMessageId, role: 'user', content: prompt, conversationId: run.turnId, createdAt: at, metadata },
    { id: run.assistantMessageId, role: 'assistant', content: reply, conversationId: run.turnId, createdAt: at + 1, metadata }
  )
  return run
}

function closeStream(): void {
  stream?.end('data: [DONE]\n\n')
  stream = undefined
}

function publish(payload: ChatSsePayload): void {
  projection.push(payload)
  if (stream && !stream.destroyed && !stream.writableEnded) {
    stream.write(`id: ${current.runId}:${projection.length}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
}

function finishCurrentRun(): void {
  current = {
    ...current,
    status: 'succeeded',
    version: current.version + 1,
    updatedAt: Date.now(),
    finishedAt: Date.now()
  }
  runs[runs.length - 1] = current
  for (const [key, value] of admissions) {
    if (value.run.runId === current.runId) admissions.set(key, { ...value, run: current })
  }
  publish({ run: current })
  closeStream()
}

function reset(): void {
  closeStream()
  generation += 1
  runs.length = 0
  history.length = 0
  projection.length = 0
  chats.length = 0
  utilityRequests.length = 0
  admissions.clear()
  utilityMode = 'normal'
  utilityFailedOnce = false
  statusBusy = false
  transientRunVersion = undefined
  holdUtilityResponse = undefined
  releaseUtilityResponse = undefined
  snapshotDelayMs = 0
  multiSegmentStream = false
  snapshotRequests = 0
  current = appendRun('succeeded', '帮我调整模型菜单悬停高亮颜色', '悬停高亮已经改为柔和浅灰，你可以切到浅色主题查看效果。')
}
reset()

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const id = url.searchParams.get('sessionId') ?? ''
    response.setHeader('content-type', 'application/json')
    if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) {
      throw new Error(`Unauthenticated ${path}`)
    }
    let raw = ''
    for await (const chunk of request) raw += chunk.toString()
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    const input = record(parsed) ? parsed : {}

    if (path === '/api/v1/utility/chat' && request.method === 'POST') {
      if (input.systemPrompt === SESSION_TITLE_SYSTEM_PROMPT) throw new Error('An existing session requested a new title')
      utilityRequests.push(input)
      if (holdUtilityResponse) await holdUtilityResponse
      if (utilityMode === 'fail-once' && !utilityFailedOnce) {
        utilityFailedOnce = true
        response.end(JSON.stringify({ code: 50201, message: '模拟轻任务模型失败', data: null }))
        return
      }
      const items = [
        {
          id: 'hover-candidates',
          label: '给出悬停底色候选',
          userMessage: '请给出几档模型菜单悬停底色的候选方案，覆盖浅色与深色、不同强调色下的效果和对比度说明，先只出方案不改代码。'
        },
        {
          id: 'dark-contrast',
          label: '评估深色下对比度',
          userMessage: '请评估当前深色主题下模型菜单悬停底色的文字与图标对比度。'
        }
      ]
      response.end(envelope({ text: JSON.stringify(utilityMode === 'empty' ? [] : items) }))
      return
    }

    if (path === '/api/v1/chat/admission/context') {
      const owned = id === sessionId ? { ...current, attemptId: `attempt-${current.runId}` } : null
      response.end(envelope({
        protocolVersion: 1,
        tenantId: 'next-step-tenant',
        sessionId: id,
        namespace: { id: 'next-step-db', generation: 'one' },
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
        root: owned,
        predecessor: owned ? { runId: owned.runId, attemptId: owned.attemptId, version: owned.version } : null
      }))
      return
    }
    if (path === '/api/v1/chat/admission/receipt') {
      const accepted = admissions.get(String(input.requestKey))
      response.end(envelope(accepted
        ? {
            protocolVersion: 1,
            status: 'accepted',
            receipt: {
              ...accepted.admission,
              sessionId,
              rootRunId: accepted.run.runId,
              turnId: accepted.run.turnId,
              userMessageId: accepted.run.userMessageId,
              assistantMessageId: accepted.run.assistantMessageId
            },
            run: accepted.run,
            projection: {
              rootVersion: accepted.run.version,
              rootAttemptId: `attempt-${accepted.run.runId}`,
              user: { messageId: accepted.run.userMessageId, state: 'projected' },
              assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId }
            }
          }
        : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey }))
      return
    }
    if (path === '/api/v1/chat' && request.method === 'POST') {
      if (input.sessionId !== sessionId || typeof input.message !== 'string' || active()) {
        throw new Error('Unexpected chat request')
      }
      chats.push(input)
      const streamedText = multiSegmentStream
        ? `第一段已完成：${stripOriginalDeliveryGuidance(input.message).slice(0, 12)}第二段补充说明。`
        : `已完成处理：${stripOriginalDeliveryGuidance(input.message).slice(0, 20)}`
      const persistedText = multiSegmentStream
        ? `第一段已完成：${stripOriginalDeliveryGuidance(input.message).slice(0, 12)}\n\n第二段补充说明。`
        : streamedText
      current = appendRun('running', input.message, persistedText)
      projection.length = 0
      if (record(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: current })
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      stream = response
      response.once('close', () => { if (stream === response) stream = undefined })
      publish({ run: current })
      publish({ userMessage: history.at(-2)! })
      publish({ content: streamedText })
      response.flushHeaders()
      return
    }
    if (path === '/api/v1/chat/stream') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (id === sessionId && active()) {
        stream = response
        response.once('close', () => { if (stream === response) stream = undefined })
        response.flushHeaders()
      } else {
        response.end('data: [DONE]\n\n')
      }
      return
    }
    if (path === '/api/v1/workspace/bind') {
      response.end(envelope({ workspaceRoot }))
      return
    }
    const matching = id === sessionId
    const rows = matching ? history : []
    if (path === '/api/v1/conversation/display') {
      const users = rows.filter(row => row.role === 'user')
      response.end(envelope({
        schemaVersion: 1,
        grouping: 'root',
        turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
        messages: rows,
        loadedTurnIds: users.map(row => row.id),
        revision: `next-step-${generation}-${rows.length}-${current.version}`,
        mutationRevision: `next-step-${generation}`,
        backend: 'jsonl',
        completeness: 'complete'
      }))
      return
    }
    if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
      response.writeHead(404).end(envelope(null))
      return
    }
    const metricsRoute = /^\/api\/v1\/chat\/runs\/([^/]+)\/output-metrics$/.exec(path)
    if (metricsRoute && request.method === 'PUT') {
      const runId = decodeURIComponent(metricsRoute[1])
      const run = runs.find(candidate => candidate.runId === runId && candidate.sessionId === id)
      const metrics = record(input.metrics) && normalizeTurnOutputMetrics({
        schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION, reporter: 'aether-renderer', ...run?.outputMetrics, ...input.metrics
      })
      if (!run || !metrics) {
        response.writeHead(run ? 400 : 404).end(envelope(null))
        return
      }
      run.outputMetrics = metrics
      run.version++
      run.updatedAt = Date.now()
      response.end(envelope({ run }))
      return
    }
    if (request.method !== 'GET') throw new Error(`Unexpected mutation ${request.method} ${path}`)
    if (path === '/api/v1/chat/snapshot') {
      snapshotRequests += 1
      if (snapshotDelayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, snapshotDelayMs))
    }
    const data = path === '/health' ? { status: 'ok' }
      : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'c'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'next-step-fixture' }
      : path === '/api/v1/models' ? [
          { id: modelId, modelId, provider: 'openai', displayName: '主对话模型', isEnabled: true, capabilities: { toolCalling: true } },
          { id: utilityModelId, modelId: utilityModelId, provider: 'openai', displayName: '轻任务模型', isEnabled: true, capabilities: { toolCalling: false } }
        ]
      : path === '/api/v1/chat/snapshot' ? {
          schemaVersion: 1,
          sessionId: id,
          source: matching && active() ? 'live' : 'persisted',
          eventId: matching && projection.length ? `${current.runId}:${projection.length}` : null,
          finished: !matching || !active(),
          history: rows,
          projection: matching ? projection : [],
          run: matching ? current : undefined,
          runs: matching ? runs : [],
          subagentRuns: [],
          todos: [],
          changes: [],
          commandJobs: []
        }
      : path === '/api/v1/chat/status' ? {
          running: matching && active(), finished: !matching || !active(),
          run: matching ? { ...current, status: statusBusy ? 'running' : current.status,
            attemptId: statusBusy || transientRunVersion !== undefined ? `transient-${generation}` : `attempt-${current.runId}`,
            version: statusBusy ? current.version + 1 : transientRunVersion ?? current.version } : undefined,
          lastEventId: null
        }
      : path === '/api/v1/chat/runs' ? { runs: matching ? runs : [] }
      : path === '/api/v1/conversation/history' ? rows
      : path === '/api/v1/conversation/sessions' ? [{ sessionId, title, lastAt: current.updatedAt, messageCount: history.length }]
      : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, bindingEpoch: 'next-step-binding', entries: [] }
      : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
      : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
      : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
      : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
      : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
      : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
      : path === '/api/v1/changes' ? []
      : path === '/api/v1/command-jobs' ? { jobs: [] } : []
    response.end(envelope(data))
  })().catch(error => {
    errors.push(String(error))
    if (!response.headersSent) response.writeHead(500)
    response.end(String(error))
  })
})

const work = (): Locator => page.locator('.work-view')
const composer = (): Locator => work().getByRole('textbox', { name: '继续对话', exact: true })

async function sendAndFinish(prompt: string): Promise<void> {
  const before = chats.length
  await composer().fill(prompt)
  const sendBtn = work().getByRole('button', { name: '发送', exact: true })
  await expect(sendBtn).toBeEnabled()
  await sendBtn.click()
  await expect.poll(() => chats.length).toBe(before + 1)
  await expect(work()).toContainText(`已完成处理：${prompt.slice(0, 20)}`)
  finishCurrentRun()
}

test.describe.serial('下一步建议：生成、悬停预览、编辑回填、保草稿直发与重试', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtureRoot, { recursive: true })
    fixture = mkdtempSync(join(fixtureRoot, 'next-step-rec-profile-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    storageKey = 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin }))
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({
      engineMode: 'remote',
      remoteBaseUrl: origin,
      remoteWorkspaceRoot: workspaceRoot,
      autoStartEngine: true,
      lastSessionId: '',
      lastFolder: '',
      lastModelId: modelId,
      utilityModelId,
      showNextStepRecommendations: true,
      appearance: 'dark',
      thinkingMode: 'off'
    }))
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) {
      if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) {
        delete env[key]
      }
    }
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token
    env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({
      args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`],
      cwd: root,
      env
    })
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
  })

  test.beforeEach(async () => {
    reset()
    await page.evaluate(({ key, sessionId, title, modelId, workspaceRoot }) => {
      localStorage.setItem(key, JSON.stringify({
        tasks: [{
          id: sessionId,
          title,
          status: 'done',
          draft: '',
          mentions: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          workspacePath: workspaceRoot,
          modelId,
          attachments: [],
          sources: []
        }],
        activeTaskId: sessionId
      }))
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({
        page: 'home',
        collapsed: false,
        workspace: false,
        tab: 'files',
        pane: 'conversation',
        ratio: 50
      }))
    }, { key: storageKey, sessionId, title, modelId, workspaceRoot })
    await page.reload()
    await expect(work().getByRole('heading', { name: title, exact: true })).toBeVisible()
    await expect(work()).toContainText('悬停高亮已经改为柔和浅灰')
  })

  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus && page && !page.isClosed()) {
      const path = info.outputPath('next-step-failure.png')
      await page.screenshot({ path })
      await info.attach('失败页面', { path, contentType: 'image/png' })
    }
    await info.attach('app-errors', {
      body: JSON.stringify({ errors, chats, utilityRequestsCount: utilityRequests.length }, null, 2),
      contentType: 'application/json'
    })
    expect(errors).toEqual([])
  })

  test.afterAll(async () => {
    closeStream()
    try {
      await app?.close()
    } finally {
      server.closeAllConnections()
      if (server.listening) await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtureRoot || !basename(target).startsWith('next-step-rec-profile-')) {
          throw new Error('Unsafe fixture cleanup')
        }
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('历史回放不自动调用轻任务模型；实时完成后展示推荐、悬停预览、铅笔回填与纸飞机保草稿直发', async () => {
    // 历史回放不应自动发起推荐请求
    await page.waitForTimeout(300)
    expect(utilityRequests).toHaveLength(0)
    await expect(page.locator('[data-next-step-recommendations]')).toHaveCount(0)

    // 发送新一轮并在结束后校验推荐出现
    await sendAndFinish('检查一下菜单悬停方案')
    await expect.poll(() => utilityRequests.length).toBe(1)
    expect(utilityRequests[0].model).toBe(utilityModelId)

    const list = page.locator('[data-next-step-recommendations]')
    await expect(list).toBeVisible()
    await expect(list).toContainText('下一步建议')
    const firstRow = page.locator('[data-next-step-item="hover-candidates"]')
    const secondRow = page.locator('[data-next-step-item="dark-contrast"]')
    await expect(firstRow).toContainText('给出悬停底色候选')
    await expect(secondRow).toContainText('评估深色下对比度')

    // 悬停第一条：弹出「将发送的内容」浮层且不遮挡当前行（宽屏右侧，窄屏自动回退上下方）
    await firstRow.hover()
    const tooltip = page.locator('[data-hover-detail="true"]')
    await expect(tooltip).toBeVisible()
    await expect(tooltip).toContainText('将发送的内容')
    await expect(tooltip).toContainText('请给出几档模型菜单悬停底色的候选方案')
    const [rowBox, tipBox] = await Promise.all([firstRow.boundingBox(), tooltip.boundingBox()])
    expect(rowBox && tipBox).toBeTruthy()
    const separatedVertically = tipBox!.y + tipBox!.height <= rowBox!.y - 4 || tipBox!.y >= rowBox!.y + rowBox!.height + 4
    const separatedHorizontally = tipBox!.x >= rowBox!.x + rowBox!.width + 8 || tipBox!.x + tipBox!.width <= rowBox!.x - 8
    expect(separatedVertically || separatedHorizontally).toBe(true)

    // 点击标题文本区域不应误触发发送或改动草稿
    await firstRow.locator('.next-step-row__title').click()
    expect(chats).toHaveLength(1)
    await expect(list).toBeVisible()

    // 点铅笔回填到输入框：保留推荐列表，光标聚焦在输入框内
    await firstRow.locator('[data-next-step-edit="hover-candidates"]').click()
    await expect(composer()).toContainText('请给出几档模型菜单悬停底色的候选方案')
    await expect(list).toBeVisible()

    // 把输入框改成自定义草稿，点第二条的纸飞机直接发送：应保留原草稿并立即隐藏旧推荐
    await composer().fill('我写到一半的草稿')
    await secondRow.hover()
    await secondRow.locator('[data-next-step-send="dark-contrast"]').click()
    await expect.poll(() => chats.length).toBe(2)
    expect(stripOriginalDeliveryGuidance(String(chats[1].message))).toBe('请评估当前深色主题下模型菜单悬停底色的文字与图标对比度。')
    await expect(composer()).toContainText('我写到一半的草稿')
    await expect(list).toHaveCount(0)

    // 结束新轮次后再次生成推荐
    finishCurrentRun()
    await expect.poll(() => utilityRequests.length).toBe(2)
    await expect(page.locator('[data-next-step-recommendations]')).toBeVisible()
  })

  test('完成状态短暂回摆后恢复同一条建议生成', async () => {
    holdUtilityResponse = new Promise<void>(resolve => { releaseUtilityResponse = resolve })
    await sendAndFinish('验证完成状态回摆')
    await expect.poll(() => utilityRequests.length).toBe(1)
    await expect(page.locator('[data-next-step-loading="true"]')).toBeVisible()

    statusBusy = true
    await expect.poll(() => page.evaluate(key => {
      const state = JSON.parse(localStorage.getItem(key) ?? '{}')
      return state.tasks?.[0]?.status
    }, storageKey)).toBe('running')
    await expect(page.locator('[data-next-step-loading="true"]')).toHaveCount(0)

    transientRunVersion = current.version + 2
    statusBusy = false
    await expect.poll(() => page.evaluate(key => {
      const state = JSON.parse(localStorage.getItem(key) ?? '{}')
      return state.tasks?.[0]?.status
    }, storageKey)).toBe('done')
    holdUtilityResponse = undefined
    releaseUtilityResponse?.()
    releaseUtilityResponse = undefined
    await expect.poll(() => utilityRequests.length).toBe(2)
    await expect(page.locator('[data-next-step-recommendations]')).toBeVisible()
    await expect(page.locator('[data-next-step-item="hover-candidates"]')).toContainText('给出悬停底色候选')
    await expect(page.locator('[data-next-step-loading="true"]')).toHaveCount(0)
  })

  test('已生成建议在状态回摆后保持原结果且不会重新请求', async () => {
    const initialUtilityRequests = utilityRequests.length
    await sendAndFinish('验证已生成建议的稳定性')
    await expect.poll(() => utilityRequests.length).toBe(initialUtilityRequests + 1)
    const list = page.locator('[data-next-step-recommendations]')
    await expect(list).toBeVisible()
    await expect(page.locator('[data-next-step-item="hover-candidates"]')).toContainText('给出悬停底色候选')

    statusBusy = true
    await expect.poll(() => page.evaluate(key => {
      const state = JSON.parse(localStorage.getItem(key) ?? '{}')
      return state.tasks?.[0]?.status
    }, storageKey)).toBe('running')
    await expect(list).toBeVisible()
    await expect(page.locator('[data-next-step-loading="true"]')).toHaveCount(0)

    transientRunVersion = current.version + 2
    statusBusy = false
    await expect.poll(() => page.evaluate(key => {
      const state = JSON.parse(localStorage.getItem(key) ?? '{}')
      return state.tasks?.[0]?.status
    }, storageKey)).toBe('done')
    await expect(list).toBeVisible()
    await expect(page.locator('[data-next-step-item="hover-candidates"]')).toContainText('给出悬停底色候选')
    expect(utilityRequests).toHaveLength(initialUtilityRequests + 1)
  })

  test('合法空建议显示明确结果且不提供错误重试', async () => {
    utilityMode = 'empty'
    holdUtilityResponse = new Promise<void>(resolve => { releaseUtilityResponse = resolve })
    await sendAndFinish('当前不需要后续建议')
    await expect.poll(() => utilityRequests.length).toBe(1)
    await expect(page.locator('[data-next-step-loading="true"]')).toBeVisible()

    holdUtilityResponse = undefined
    releaseUtilityResponse?.()
    releaseUtilityResponse = undefined
    const empty = page.locator('[data-next-step-empty="true"]')
    await expect(empty).toBeVisible()
    await expect(empty).toContainText('暂时没有下一步建议')
    await expect(page.locator('[data-next-step-recommendations]')).toHaveCount(0)
    await expect(page.locator('[data-next-step-retry="true"]')).toHaveCount(0)
    await expect(page.locator('[data-next-step-loading="true"]')).toHaveCount(0)
    expect(utilityRequests).toHaveLength(1)
  })

  test('生成失败时显示弱提示并支持手动重试恢复', async () => {
    utilityMode = 'fail-once'
    await sendAndFinish('继续排查对比度问题')
    await expect.poll(() => utilityRequests.length).toBe(1)

    const emptyNotice = page.locator('[data-next-step-empty="true"]')
    await expect(emptyNotice).toBeVisible()
    await expect(emptyNotice).toContainText('下一步建议暂未生成')

    await emptyNotice.locator('[data-next-step-retry="true"]').click()
    await expect.poll(() => utilityRequests.length).toBe(2)
    await expect(page.locator('[data-next-step-recommendations]')).toBeVisible()
    await expect(page.locator('[data-next-step-item="hover-candidates"]')).toContainText('给出悬停底色候选')
  })

  test('关闭「下一步建议」设置后不再自动调用轻任务模型', async () => {
    const setNextStepEnabled = async (enabled: boolean): Promise<void> => {
      await page.getByRole('complementary', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click()
      const settings = page.getByRole('dialog', { name: '设置', exact: true })
      await expect(settings.getByRole('region', { name: '会话显示', exact: true })).toBeVisible()
      const toggle = settings.getByRole('switch', { name: '下一步建议', exact: true })
      if ((await toggle.getAttribute('aria-checked')) !== String(enabled)) await toggle.click()
      await expect(toggle).toHaveAttribute('aria-checked', String(enabled))
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(page.getByRole('dialog', { name: '设置', exact: true, includeHidden: true })).toHaveCount(0)
    }
    await setNextStepEnabled(false)
    try {
      await sendAndFinish('关闭开关后再发一轮')
      await page.waitForTimeout(300)
      expect(utilityRequests).toHaveLength(0)
      await expect(page.locator('[data-next-step-recommendations]')).toHaveCount(0)
      await expect(page.locator('[data-next-step-empty="true"]')).toHaveCount(0)
    } finally {
      await setNextStepEnabled(true)
    }
  })

  test('队列终态历史条目保留后仍正常展示下一步建议，且快速读取会话时不闪烁连接提示', async () => {
    // 1. 发起第一轮（保持运行中），期间排入一条「下一轮」消息
    await composer().fill('先执行第一轮任务')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(1)
    await expect(work()).toContainText('已完成处理：先执行第一轮任务')

    await composer().fill('队列里跟进的第二轮')
    const modeBtn = work().getByRole('button', { name: '发送方式', exact: true })
    await expect(modeBtn).toBeEnabled()
    await modeBtn.click()
    await page.getByRole('menuitem', { name: /^排到下一轮/ }).click()
    await composer().press('Enter')
    const queuePanel = work().getByRole('region', { name: '下一轮消息队列', exact: true })
    await expect(queuePanel).toBeVisible()

    // 2. 第一轮结束后，队列自动派发第二轮；第二轮完成后转为 terminal（保留在 entries 中）
    finishCurrentRun()
    await expect.poll(() => chats.length, { timeout: 15_000 }).toBe(2)
    expect(stripOriginalDeliveryGuidance(String(chats[1].message))).toBe('队列里跟进的第二轮')
    finishCurrentRun()

    // 队列面板因无活跃条目而隐藏，且保留的 terminal 条目不得阻断下一步建议生成与展示
    await expect(queuePanel).toHaveCount(0, { timeout: 15_000 })
    await expect.poll(() => utilityRequests.length, { timeout: 15_000 }).toBe(1)
    await expect(page.locator('[data-next-step-recommendations]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-next-step-item="hover-candidates"]')).toContainText('给出悬停底色候选')

    // 3. 在队列保留 terminal 条目状态下再发普通轮次，同样正常出建议且不闪连接提示
    const noticeSeen = await page.evaluate(() => {
      let seen = false
      const observer = new MutationObserver(() => {
        if (document.querySelector('.session-connection-notice')) seen = true
      })
      observer.observe(document.body, { childList: true, subtree: true })
      ;(window as unknown as { __stopConnWatch?: () => boolean }).__stopConnWatch = () => {
        observer.disconnect()
        return seen
      }
      return false
    })
    expect(noticeSeen).toBe(false)

    await sendAndFinish('队列终态后再发一轮')
    await expect.poll(() => utilityRequests.length, { timeout: 15_000 }).toBe(2)
    await expect(page.locator('[data-next-step-recommendations]')).toBeVisible()
    const flashedDuringFastTurn = await page.evaluate(() => {
      return (window as unknown as { __stopConnWatch?: () => boolean }).__stopConnWatch?.() ?? false
    })
    expect(flashedDuringFastTurn).toBe(false)

    // 4. 当 /chat/snapshot 确实慢于延迟阈值时，连接提示应正常出现并在恢复后消失
    snapshotDelayMs = 1000
    try {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator('.session-connection-notice')).toContainText('正在读取会话…', { timeout: 10_000 })
      await expect(page.locator('.session-connection-notice')).toHaveCount(0, { timeout: 10_000 })
    } finally {
      snapshotDelayMs = 0
    }
  })

  test('流式与落盘换行差异及请求中消息 ID 切换不重复生成也不丢失建议', async () => {
    multiSegmentStream = true
    holdUtilityResponse = new Promise<void>(resolve => { releaseUtilityResponse = resolve })

    const before = chats.length
    await composer().fill('验证分段换行稳定键')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(before + 1)
    await expect(work()).toContainText('第一段已完成：验证分段换行稳定键')
    finishCurrentRun()

    await expect.poll(() => utilityRequests.length).toBe(1)
    await expect(page.locator('[data-next-step-loading="true"]')).toBeVisible()

    // 在建议生成未返回期间触发一次版本推进，促使前端真正走 snapshot 回放（持久化消息 ID + \n\n 分段文本）
    const snapshotsBefore = snapshotRequests
    await page.evaluate(() => {
      let seen = false
      const observer = new MutationObserver(() => {
        if (document.querySelector('.session-connection-notice')) seen = true
      })
      observer.observe(document.body, { childList: true, subtree: true })
      ;(window as unknown as { __stopConnWatch2?: () => boolean }).__stopConnWatch2 = () => {
        observer.disconnect()
        return seen
      }
    })
    transientRunVersion = current.version + 2
    await expect.poll(() => snapshotRequests, { timeout: 10_000 }).toBeGreaterThan(snapshotsBefore)
    // 确认回放确实把分段文本替换成了带段落分隔的持久化内容，且 loading 未闪退
    await expect(work().locator('article[aria-label="AI 回复"]').last().locator('p')).toHaveCount(2, { timeout: 10_000 })
    await expect(page.locator('[data-next-step-loading="true"]')).toBeVisible()

    holdUtilityResponse = undefined
    releaseUtilityResponse?.()
    releaseUtilityResponse = undefined

    await expect(page.locator('[data-next-step-recommendations]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-next-step-item="hover-candidates"]')).toContainText('给出悬停底色候选')
    await expect(page.locator('[data-next-step-loading="true"]')).toHaveCount(0)
    expect(utilityRequests).toHaveLength(1)
    const flashedDuringSnapshot = await page.evaluate(() => {
      return (window as unknown as { __stopConnWatch2?: () => boolean }).__stopConnWatch2?.() ?? false
    })
    expect(flashedDuringSnapshot).toBe(false)
  })
})
