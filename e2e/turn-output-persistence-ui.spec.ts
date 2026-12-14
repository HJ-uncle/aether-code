/** Real Electron + authenticated HTTP/SSE: scalar measurements synchronize to
 * engine runs, restore without local cache, and follow regeneration/deletion.
 * Build first; runs with workers: 1 because Electron holds a single-instance lock. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { SESSION_TITLE_SYSTEM_PROMPT } from '../src/renderer/src/features/sessions/task-title'
import { canonicalAdmissionJson } from '../src/main/next-turn-admission-protocol'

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
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const chatPosts: Record<string, unknown>[] = []
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
const continuations = new Map<string, { receipt: Record<string, unknown>; run: RootRun }>()
let activeRun: RootRun | undefined, activeStream: ServerResponse | undefined, activeSequence = 0
let liveFrames: ChatSsePayload[] = [], queueCase = false, recoveryCase = false
let queueInitialGate: Promise<void> | undefined, queueContentStarted = Promise.resolve()
let queueContentAttached = Promise.resolve(), queueContentStreamStarted = false
let releaseQueueContent = (): void => {}, releaseQueueContentAttached = (): void => {}
const recoverySnapshots: string[] = [], recoveryStreams: string[] = [], queueReceiptReads: string[] = []
queueContentStarted = new Promise<void>(resolve => { releaseQueueContent = resolve })
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const eventCursor = (): string | null => activeRun && activeSequence ? `${activeRun.attemptId}:${activeSequence}` : null
function updateActiveRun(patch: Partial<RootRun>): RootRun {
  if (!activeRun) throw new Error('Missing active run')
  activeRun = { ...activeRun, ...patch, version: activeRun.version + 1, updatedAt: Date.now() }
  session.roots[session.roots.findIndex(run => run.runId === activeRun!.runId)] = activeRun
  for (const accepted of admissions.values()) if (accepted.run.runId === activeRun.runId) accepted.run = activeRun
  for (const accepted of continuations.values()) if (accepted.run.runId === activeRun.runId) accepted.run = activeRun
  return activeRun
}
function project(payload: ChatSsePayload, emit = true): void {
  activeSequence++
  if (payload.run) {
    const index = liveFrames.findIndex(frame => frame.run)
    if (index >= 0) liveFrames[index] = payload
    else liveFrames.unshift(payload)
  } else liveFrames.push(payload)
  if (emit && activeStream && !activeStream.destroyed && !activeStream.writableEnded)
    activeStream.write(`id: ${eventCursor()}\ndata: ${JSON.stringify(payload)}\n\n`)
}
function appendLiveContent(text: string, emit = true): void {
  if (!activeRun) throw new Error('Missing live content owner')
  const row = session.history.find(message => message.id === activeRun!.assistantMessageId)
  if (!row || typeof row.content !== 'string') throw new Error('Missing live assistant transcript')
  row.content += text
  project({ content: text }, emit)
}
async function streamLiveContent(chunks: readonly string[], gate?: Promise<void>): Promise<void> {
  await gate
  for (const chunk of chunks) {
    appendLiveContent(chunk)
    await sleep(180)
  }
}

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
    const latest = latestRun ? { ...latestRun, attemptId: latestRun.attemptId ?? `attempt-${latestRun.runId}` } : null
    response.end(envelope({
      protocolVersion: 1, tenantId: 'turn-output-tenant', sessionId,
      namespace: { id: 'turn-output-db', generation: 'one' },
      transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: latest,
      predecessor: latest ? { runId: latest.runId, attemptId: latest.attemptId!, version: latest.version } : null
    }))
    return
  }
  if (path === '/api/v1/chat/admission/receipt' && request.method === 'POST') {
    const accepted = admissions.get(String(input.requestKey))
    if (accepted) queueReceiptReads.push(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission,
      sessionId: accepted.run.sessionId, rootRunId: accepted.run.runId, turnId: accepted.run.turnId,
      userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId },
      run: accepted.run, projection: { rootVersion: accepted.run.version, rootAttemptId: accepted.run.attemptId,
        user: { messageId: accepted.run.userMessageId, state: 'projected' },
        assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey }))
    return
  }
  if (path === '/api/v1/chat/continuation/receipt' && request.method === 'POST') {
    const accepted = continuations.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', ...accepted }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey }))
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
    chatPosts.push(input)
    const sessionId = String(input.sessionId ?? '')
    if ((queueCase || recoveryCase) && record(input.continuation)) {
      if (!activeRun) throw new Error('Continuation has no previous run')
      const selector = Object.fromEntries(Object.entries(input.continuation).filter(([key]) => key !== 'requestKey' && key !== 'bodyDigest'))
      const digest = createHash('sha256').update(canonicalAdmissionJson({ selector,
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 }, body: { sessionId } })).digest('hex')
      if (input.continuation.bodyDigest !== digest) throw new Error('Continuation digest mismatch')
      const previous = activeRun, previousAttemptId = previous.attemptId!, now = Date.now()
      liveFrames = []
      activeSequence = 0
      const receipt = { ...input.continuation, sessionId, rootRunId: previous.runId, turnId: previous.turnId,
        userMessageId: previous.userMessageId, assistantMessageId: `${previous.assistantMessageId}-continued`,
        assistantIdentityKind: 'continuation-segment', assistantAnchorId: previous.assistantMessageId,
        attemptId: `${previousAttemptId}-continued`, previousAttemptId, rootVersion: previous.version + 1,
        rootSequence: previous.seq, acceptedAt: now }
      activeRun = { ...previous, assistantMessageId: receipt.assistantMessageId, attemptId: receipt.attemptId,
        status: 'running', startedAt: now, finishedAt: undefined, version: previous.version + 1,
        continuationReceipt: receipt as RootRun['continuationReceipt'] }
      session.roots[session.roots.length - 1] = activeRun
      continuations.set(String(input.continuation.requestKey), { receipt, run: activeRun })
      session.history.push({ id: activeRun.assistantMessageId, role: 'assistant', content: '', createdAt: now,
        conversationId: activeRun.turnId, modelId, metadata: { rootRunId: activeRun.runId, turnId: activeRun.turnId,
          attemptId: activeRun.attemptId, assistantSegmentId: activeRun.assistantMessageId } })
      project({ run: activeRun })
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify({ run: activeRun })}\n\ndata: [DONE]\n\n`)
      return
    }
    if (queueCase || recoveryCase) {
      const admission = record(input.admission) ? input.admission : undefined
      const queued = Boolean(admission)
      const ordinal = ++nextRun, now = Date.now()
      activeRun = { schemaVersion: 1, runId: `output-run-${ordinal}`, attemptId: `attempt-output-run-${ordinal}`, sessionId,
        turnId: `output-turn-${ordinal}`, userMessageId: `output-user-${ordinal}`, assistantMessageId: `output-assistant-${ordinal}`,
        seq: session.roots.length + 1, version: 1, status: 'running', modelId, requestConfig: { thinkingMode: false }, pending: [], workspacePaths: [workspaceRoot],
        createdAt: now, updatedAt: now, startedAt: now }
      session.roots.push(activeRun)
      const user: EngineHistoryRow = { id: activeRun.userMessageId, role: 'user', content: String(input.message ?? ''),
        createdAt: now, conversationId: activeRun.turnId, metadata: { rootRunId: activeRun.runId, turnId: activeRun.turnId } }
      session.history.push(user, { id: activeRun.assistantMessageId, role: 'assistant', content: '', createdAt: now + 1,
        conversationId: activeRun.turnId, modelId, metadata: { rootRunId: activeRun.runId, turnId: activeRun.turnId } })
      if (admission) admissions.set(String(admission.requestKey), { admission, run: activeRun })
      liveFrames = []
      activeSequence = 0
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (!queued) activeStream = response
      project({ run: activeRun })
      project({ userMessage: user })
      if (queued) {
        // The gateway only accepts headers here. The renderer must recover this run
        // from the exact receipt, not mistake a renderer-owned POST for its stream.
        response.end('data: [DONE]\n\n')
      } else {
        activeStream = response
        if (recoveryCase) {
          appendLiveContent('断流前已有的正文。', false)
          response.destroy()
          activeStream = undefined
        } else {
          void streamLiveContent(['手动运行第一段。', '手动运行第二段。'], queueInitialGate).then(() => {
            project({ run: updateActiveRun({ status: 'succeeded', finishedAt: Date.now() }) })
            activeStream?.end('data: [DONE]\n\n')
            activeStream = undefined
            // The queued run shares this fixture's stream owner. Let the first
            // response finish before its recovered GET can publish new content.
            releaseQueueContent()
          })
        }
      }
      return
    }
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
    if ((queueCase || recoveryCase) && activeRun?.status === 'running') {
      const cursor = url.searchParams.get('lastEventId') ?? ''
      recoveryStreams.push(cursor)
      if (cursor !== eventCursor()) throw new Error(`Recovery cursor ${cursor} does not match ${String(eventCursor())}`)
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      activeStream = response
      response.write(': attached\n\n')
      if (activeRun.continuationReceipt) {
        void streamLiveContent(['续跑第一段。', '续跑第二段。', '续跑第三段。']).then(() => {
          project({ run: updateActiveRun({ status: 'succeeded', finishedAt: Date.now() }) })
          activeStream?.end('data: [DONE]\n\n')
          activeStream = undefined
        })
      } else if (recoveryCase) {
        void streamLiveContent(['恢复后第一段。', '恢复后第二段。', '恢复后第三段。'])
      } else if (!queueContentStreamStarted) {
        // A reload may open a second recovery GET while the first content task
        // is still pending. The fixture owns one run, not one producer per GET.
        queueContentStreamStarted = true
        void queueContentStarted.then(() => queueContentAttached).then(() =>
          streamLiveContent(['队列第一段。', '队列第二段。', '队列第三段。'])
        )
      }
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n')
    return
  }
  if (path === '/api/v1/chat/cancel' && request.method === 'POST' && activeRun) {
    project({ run: updateActiveRun({ status: 'cancelled', finishedAt: Date.now(), stopReason: 'User stopped' }) })
    activeStream?.end('data: [DONE]\n\n')
    activeStream = undefined
    const cancelledRunId = activeRun.runId
    response.end(envelope({ sessionId: activeRun.sessionId, runId: cancelledRunId, cancelled: true, settled: true }))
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
    : path === '/api/v1/chat/snapshot' ? (() => {
      const live = Boolean((queueCase || recoveryCase) && latestRun?.status === 'running')
      const cursor = live ? eventCursor() : null
      if (recoveryCase) recoverySnapshots.push(String(cursor))
      return { schemaVersion: 1, sessionId, source: live ? 'live' : 'persisted', eventId: cursor,
        finished: !live, projection: live ? liveFrames : [], history: session.history, run: latestRun, runs: session.roots,
        subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    })()
    : path === '/api/v1/chat/status' ? { running: latestRun?.status === 'running', finished: latestRun?.status !== 'running',
      run: latestRun, lastEventId: latestRun?.status === 'running' ? eventCursor() : null }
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
  app = await electron.launch({ args: [resolve(root, process.env.AETHER_E2E_APP_ENTRY || 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env: launchEnvironment })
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

test.beforeEach(async () => {
  await page.keyboard.press('Escape')
  await work().getByRole('button', { name: '新任务', exact: true }).click()
  queueCase = false
  recoveryCase = false
  activeRun = undefined
  activeStream = undefined
  activeSequence = 0
  liveFrames = []
  queueInitialGate = undefined
  queueContentStreamStarted = false
  queueContentStarted = new Promise<void>(resolve => { releaseQueueContent = resolve })
  queueContentAttached = new Promise<void>(resolve => { releaseQueueContentAttached = resolve })
})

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
  const target = resolve(fixture)
  const unsafe = fixture && (dirname(target) !== fixtureRoot || !basename(target).startsWith('turn-output-profile-'))
  const close = async (): Promise<void> => {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    if (fixture && !unsafe) rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  try { await app?.close() } finally { await close() }
  if (unsafe) throw new Error(`Unsafe fixture cleanup: ${target}`)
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
    await expect(trigger()).toBeVisible()
    await expect(speed()).toHaveCount(0)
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
    await expect(trigger().locator('.turn-usage__time')).toBeVisible()
    await expect(speed()).toHaveCount(0)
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

test('queued automatic admission binds first wait and samples its own run', async () => {
  queueCase = true
  const initialPostCount = chatPosts.length
  let releaseInitial = (): void => {}
  queueInitialGate = new Promise<void>(resolve => { releaseInitial = resolve })
  await work().getByRole('textbox', { name: '任务目标', exact: true }).fill('先手动运行再自动排队')
  await work().getByRole('button', { name: '开始任务', exact: true }).click()
  await expect.poll(() => chatPosts.length).toBe(initialPostCount + 1)
  await work().getByRole('button', { name: '发送方式', exact: true }).click()
  await page.getByRole('menuitem', { name: /^排到下一轮/ }).click()
  const composer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await composer.fill('由主进程队列自动发送')
  await composer.press('Enter')
  await expect(conversation().getByRole('region', { name: '下一轮消息队列', exact: true })).toContainText('由主进程队列自动发送')
  releaseInitial()
  await expect.poll(() => admissions.size).toBe(1)
  await expect.poll(() => queueReceiptReads.length).toBeGreaterThan(0)
  const [requestKey, accepted] = [...admissions.entries()][0]
  const queuedRunId = accepted.run.runId
  const manualRunId = session.roots.at(-2)?.runId
  expect(manualRunId).toBeTruthy()
  const queuePanel = conversation().getByRole('region', { name: '下一轮消息队列', exact: true })
  const queueSummary = queuePanel.locator('.work-next-turn__summary')
  if (await queueSummary.getAttribute('aria-expanded') !== 'true') await queueSummary.click()
  await expect(queuePanel).toContainText('已接纳，正在执行')
  await expect.poll(() => submissions.filter(item => item.runId === manualRunId).length).toBe(2)
  expect(chatPosts).toHaveLength(initialPostCount + 2)
  expect(chatPosts[initialPostCount].admission).toBeUndefined()
  expect(chatPosts[initialPostCount + 1]).toMatchObject({ admission: { requestKey } })
  expect(chatPosts[initialPostCount + 1].message).toMatch(/^由主进程队列自动发送\n\n<!--aether-delivery:v1-->/)
  // This is a real renderer reload: the queue receipt, not the direct-send clock,
  // must bind the accepted run before recovery attaches its GET stream.
  await page.reload()
  await expect.poll(() => recoveryStreams).toContain(`${accepted.run.attemptId}:2`)
  releaseQueueContentAttached()
  await expect(conversation()).toContainText('队列第三段。')
  expect(session.history.find(row => row.id === accepted.run.assistantMessageId)?.content)
    .toBe('队列第一段。队列第二段。队列第三段。')
  await expect.poll(() => submissions.filter(item => item.runId === queuedRunId).length).toBe(1)
  expect(submissions.find(item => item.runId === queuedRunId)?.metrics).toMatchObject({ firstOutputMs: expect.any(Number) })
  expect(submissions.filter(item => item.runId === manualRunId).at(-1)?.metrics).toHaveProperty('sampleTokens')
  expect(session.roots.slice(-2).map(run => run.runId)).toEqual([manualRunId, queuedRunId])
  await expect.poll(() => recoveryStreams).toContain(`${accepted.run.attemptId}:2`)

  // Reload preserves an accepted draft until its send outcome is reconciled.
  // Clearing it exposes the independent stop action without changing the run.
  await composer.fill('')
  await expect(conversation().getByRole('button', { name: '停止任务', exact: true })).toBeVisible()
  await conversation().getByRole('button', { name: '停止任务', exact: true }).click()
  await expect(conversation().locator('.input-composer .input-composer__continue')).toBeVisible()
  await expect.poll(() => submissions.filter(item => item.runId === queuedRunId).length).toBe(2)
  const queued = session.roots.find(run => run.runId === queuedRunId)?.outputMetrics
  expect(queued).toMatchObject({ firstOutputMs: expect.any(Number), sampleTokens: expect.any(Number), sampleDurationMs: expect.any(Number) })
  expect(queued!.firstOutputMs).toBeGreaterThanOrEqual(0)
  expect(queued!.sampleTokens).toBeGreaterThan(0)
  await conversation().locator('.input-composer .input-composer__continue').click()
  await expect.poll(() => [...continuations.values()].some(item => item.run.runId === queuedRunId)).toBe(true)
  const continuedAdmission = [...continuations.values()].find(item => item.run.runId === queuedRunId)!
  expect(continuedAdmission.receipt).toMatchObject({ rootRunId: queuedRunId,
    previousAttemptId: accepted.run.attemptId, attemptId: `${accepted.run.attemptId}-continued` })
  await expect(conversation()).toContainText('续跑第三段。')
  await expect.poll(() => submissions.filter(item => item.runId === queuedRunId).length).toBe(3)
  const continued = session.roots.find(run => run.runId === queuedRunId)?.outputMetrics
  expect(continued?.firstOutputMs).toBe(queued!.firstOutputMs)
  expect(continued!.sampleTokens).toBeGreaterThan(queued!.sampleTokens!)
  expect(continued!.sampleDurationMs).toBeGreaterThan(queued!.sampleDurationMs!)
  await expect.poll(() => recoveryStreams).toContain(`${continuedAdmission.run.attemptId}:1`)
})

test('recovered streaming does not backfill first wait and continuation keeps accumulating', async () => {
  recoveryCase = true
  await work().getByRole('textbox', { name: '任务目标', exact: true }).fill('断流恢复后测量续跑')
  await work().getByRole('button', { name: '开始任务', exact: true }).click()
  await expect.poll(() => activeRun?.status).toBe('running')
  const run = activeRun!, runId = run.runId, attemptId = run.attemptId!, initialSubmissions = submissions.length
  await expect.poll(() => recoverySnapshots).toContain(`${attemptId}:3`)
  await expect(conversation()).toContainText('恢复后第三段。')
  await expect.poll(() => submissions.filter(item => item.runId === runId).length).toBe(0)
  expect(recoverySnapshots).toContain(`${attemptId}:3`)
  await expect.poll(() => recoveryStreams).toContain(`${attemptId}:3`)

  // Recovery preserves the unconfirmed prompt; stop is shown again for an empty draft.
  const recoveredComposer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await recoveredComposer.fill('')
  await expect(conversation().getByRole('button', { name: '停止任务', exact: true })).toBeVisible()
  await conversation().getByRole('button', { name: '停止任务', exact: true }).click()
  await expect(conversation().locator('.input-composer .input-composer__continue')).toBeVisible()
  await expect.poll(() => submissions.filter(item => item.runId === runId).length).toBe(1)
  const recovered = session.roots.find(candidate => candidate.runId === runId)?.outputMetrics
  expect(recovered?.firstOutputMs).toBeUndefined()
  expect(recovered?.sampleTokens).toBeGreaterThan(0)
  expect(recovered?.sampleDurationMs).toBeGreaterThan(0)
  await conversation().locator('.input-composer .input-composer__continue').click()
  await expect.poll(() => [...continuations.values()].some(item => item.run.runId === runId)).toBe(true)
  const accepted = [...continuations.values()].find(item => item.run.runId === runId)!
  expect(accepted.receipt).toMatchObject({ rootRunId: runId, previousAttemptId: attemptId,
    attemptId: `${attemptId}-continued` })
  await expect(conversation()).toContainText('续跑第三段。')
  await expect.poll(() => submissions.filter(item => item.runId === runId).length).toBe(2)
  const continued = session.roots.find(candidate => candidate.runId === runId)?.outputMetrics
  expect(continued?.firstOutputMs).toBeUndefined()
  expect(continued!.sampleTokens).toBeGreaterThan(recovered!.sampleTokens!)
  expect(continued!.sampleDurationMs).toBeGreaterThan(recovered!.sampleDurationMs!)
  expect(chatPosts.at(-1)).toMatchObject({ continuation: { turnId: run.turnId } })
  expect(submissions.filter(item => item.runId === runId)).toHaveLength(2)
  expect(submissions.slice(initialSubmissions).every(item => item.runId === runId)).toBe(true)
  expect(session.history.filter(row => row.role === 'user' && row.conversationId === run.turnId)).toHaveLength(1)
  await expect.poll(() => recoveryStreams).toContain(`${attemptId}-continued:1`)
})
