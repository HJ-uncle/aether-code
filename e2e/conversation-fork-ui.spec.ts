/** Real Electron + authenticated HTTP/SSE: verifies "分支到新会话" from an assistant reply's
 * overflow menu in both active multi-turn sessions (mid-conversation cutoff + independent
 * follow-up without mutating source) and archived read-only sessions. Build first; runs with
 * workers: 1 because Electron holds a single-instance lock. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { SESSION_TITLE_SYSTEM_PROMPT } from '../src/renderer/src/features/sessions/task-title'

interface SessionStore {
  history: EngineHistoryRow[]
  roots: RootRun[]
  projection: ChatSsePayload[]
  workspaceRoot: string
  title: string
  forkOrigin?: {
    sourceSessionId: string
    sourceTitle?: string | null
    sourceTurnId?: string | null
    sourceRunId?: string | null
    sourceAssistantMessageId?: string | null
    mappedTurnId?: string | null
    mappedRunId?: string | null
    mappedAssistantMessageId?: string | null
    forkedAt: number
  }
}

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const token = 'conversation-fork-token', modelId = 'fork-test-model', workspaceRoot = '/remote/fork-workspace'
const errors: string[] = []
const forkCalls: Array<Record<string, unknown>> = []
const titleRequests: Array<Record<string, unknown>> = []
const sessions = new Map<string, SessionStore>()
let nextRun = 0
let app: ElectronApplication | undefined, page: Page, fixture = ''

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })

function ensureSession(sessionId: string): SessionStore {
  let store = sessions.get(sessionId)
  if (!store) {
    store = { history: [], roots: [], projection: [], workspaceRoot, title: '分支测试会话' }
    sessions.set(sessionId, store)
  }
  return store
}

function sendSse(response: ServerResponse, runId: string, payloads: ChatSsePayload[]): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  payloads.forEach((payload, index) => {
    response.write(`id: ${runId}:${index + 1}\ndata: ${JSON.stringify(payload)}\n\n`)
  })
  response.end('data: [DONE]\n\n')
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  const sessionId = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) {
    throw new Error(`Unauthenticated ${path}`)
  }
  let raw = ''
  for await (const chunk of request) raw += chunk.toString()
  const parsed: unknown = raw ? JSON.parse(raw) : {}
  const input = record(parsed) ? parsed : {}

  if (path === '/api/v1/utility/chat' && request.method === 'POST') {
    if (input.systemPrompt === SESSION_TITLE_SYSTEM_PROMPT) {
      titleRequests.push(input)
      response.end(envelope({ text: '第一轮问题' }))
    } else response.end(envelope({ text: '[]' }))
    return
  }

  if (path === '/api/v1/conversation/fork' && request.method === 'POST') {
    forkCalls.push(input)
    const sourceSessionId = String(input.sourceSessionId ?? '')
    const targetSessionId = String(input.targetSessionId ?? '')
    const anchorMessageId = typeof input.anchorMessageId === 'string' ? input.anchorMessageId : undefined
    const anchorTurnId = typeof input.anchorTurnId === 'string' ? input.anchorTurnId : undefined
    const source = sessions.get(sourceSessionId)
    if (!source) {
      response.writeHead(404).end(JSON.stringify({ code: 40400, message: '未找到源会话' }))
      return
    }
    let cutoff = -1
    if (anchorMessageId) cutoff = source.history.findIndex(row => row.id === anchorMessageId)
    if (cutoff < 0 && anchorTurnId) {
      for (let i = source.history.length - 1; i >= 0; i--) {
        if (source.history[i].role === 'assistant' && source.history[i].conversationId === anchorTurnId) {
          cutoff = i
          break
        }
      }
    }
    if (cutoff < 0) {
      response.writeHead(404).end(JSON.stringify({ code: 40400, message: '未找到目标回复' }))
      return
    }
    const anchorRow = source.history[cutoff]
    const anchorRun = source.roots.find(run => run.assistantMessageId === anchorRow.id || run.turnId === anchorRow.conversationId)
    const idMap = new Map<string, string>()
    const turnMap = new Map<string, string>()
    const runMap = new Map<string, string>()
    const mapId = (oldId: string): string => {
      if (!idMap.has(oldId)) idMap.set(oldId, `${oldId}-fork-${forkCalls.length}`)
      return idMap.get(oldId)!
    }
    const mapTurn = (oldId: string): string => {
      if (!turnMap.has(oldId)) turnMap.set(oldId, `${oldId}-fork-${forkCalls.length}`)
      return turnMap.get(oldId)!
    }
    const mapRun = (oldId: string): string => {
      if (!runMap.has(oldId)) runMap.set(oldId, `${oldId}-fork-${forkCalls.length}`)
      return runMap.get(oldId)!
    }
    const clonedHistory: EngineHistoryRow[] = source.history.slice(0, cutoff + 1).map(row => {
      const nextId = row.id ? mapId(row.id) : undefined
      const nextTurn = row.conversationId ? mapTurn(row.conversationId) : undefined
      const meta = row.metadata ? { ...row.metadata } : undefined
      if (meta && typeof meta.rootRunId === 'string') meta.rootRunId = mapRun(meta.rootRunId)
      if (meta && typeof meta.turnId === 'string') meta.turnId = mapTurn(meta.turnId)
      if (meta && record(meta.finalResult)) {
        meta.finalResult = {
          ...meta.finalResult,
          sessionId: targetSessionId,
          turnId: nextTurn ?? meta.finalResult.turnId,
          runId: typeof meta.finalResult.runId === 'string' ? mapRun(meta.finalResult.runId) : meta.finalResult.runId,
          assistantMessageId: nextId ?? meta.finalResult.assistantMessageId
        }
      }
      return { ...row, ...(nextId ? { id: nextId } : {}), ...(nextTurn ? { conversationId: nextTurn } : {}), ...(meta ? { metadata: meta } : {}) }
    })
    const includedTurns = new Set(clonedHistory.map(row => row.conversationId).filter(Boolean))
    const clonedRuns: RootRun[] = source.roots
      .filter(run => includedTurns.has(mapTurn(run.turnId)))
      .map(run => ({
        ...run,
        sessionId: targetSessionId,
        runId: mapRun(run.runId),
        turnId: mapTurn(run.turnId),
        userMessageId: mapId(run.userMessageId),
        assistantMessageId: mapId(run.assistantMessageId)
      }))
    const forkedAt = Date.now()
    const sourceTitle = typeof input.sourceTitle === 'string' && input.sourceTitle.trim() ? input.sourceTitle.trim() : source.title
    const forkOrigin = {
      sourceSessionId,
      sourceTitle,
      sourceTurnId: anchorRow.conversationId ?? null,
      sourceRunId: anchorRun?.runId ?? null,
      sourceAssistantMessageId: anchorRow.id ?? null,
      mappedTurnId: anchorRow.conversationId ? mapTurn(anchorRow.conversationId) : null,
      mappedRunId: anchorRun ? mapRun(anchorRun.runId) : null,
      mappedAssistantMessageId: anchorRow.id ? mapId(anchorRow.id) : null,
      forkedAt
    }
    sessions.set(targetSessionId, {
      history: clonedHistory,
      roots: clonedRuns,
      projection: [],
      workspaceRoot: source.workspaceRoot,
      title: `${sourceTitle} (分支)`,
      forkOrigin
    })
    response.writeHead(201).end(envelope({
      sessionId: targetSessionId,
      sourceSessionId,
      anchor: {
        turnId: forkOrigin.sourceTurnId,
        ...(forkOrigin.sourceRunId ? { runId: forkOrigin.sourceRunId } : {}),
        assistantMessageId: forkOrigin.sourceAssistantMessageId ?? '',
        mappedTurnId: forkOrigin.mappedTurnId,
        ...(forkOrigin.mappedRunId ? { mappedRunId: forkOrigin.mappedRunId } : {}),
        mappedAssistantMessageId: forkOrigin.mappedAssistantMessageId ?? ''
      },
      copiedMessages: clonedHistory.length,
      copiedRuns: clonedRuns.length,
      compacted: false,
      workspaceRoot: source.workspaceRoot,
      modelId,
      forkedAt
    }))
    return
  }

  if (/^\/api\/v1\/sessions\/[^/]+$/.test(path) && request.method === 'DELETE') {
    const deleteId = decodeURIComponent(path.split('/').at(-1) ?? '')
    sessions.delete(deleteId)
    response.end(envelope({ deleted: true, sessionId: deleteId }))
    return
  }

  if (path === '/api/v1/chat/admission/context') {
    const store = sessions.get(sessionId)
    const latest = store?.roots.at(-1) ?? null
    response.end(envelope({
      protocolVersion: 1,
      tenantId: 'fork-tenant',
      sessionId,
      namespace: { id: 'fork-db', generation: 'one' },
      transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: latest,
      predecessor: latest ? { runId: latest.runId, attemptId: `attempt-${latest.runId}`, version: latest.version } : null
    }))
    return
  }

  if (path === '/api/v1/chat' && request.method === 'POST') {
    const targetId = String(input.sessionId ?? '')
    const prompt = String(input.message ?? '')
    const store = ensureSession(targetId)
    if (!store.history.length) store.title = prompt
    const ordinal = ++nextRun
    const now = Date.now()
    const run: RootRun = {
      schemaVersion: 1,
      runId: `fork-run-${ordinal}`,
      sessionId: targetId,
      turnId: `fork-turn-${ordinal}`,
      userMessageId: `fork-user-${ordinal}`,
      assistantMessageId: `fork-assistant-${ordinal}`,
      seq: store.roots.length + 1,
      version: 2,
      status: 'succeeded',
      modelId,
      pending: [],
      workspacePaths: [store.workspaceRoot],
      createdAt: now,
      updatedAt: now + 10,
      startedAt: now,
      finishedAt: now + 10
    }
    const answerText = `REPLY_FOR_${prompt}`
    const finalResult = {
      schemaVersion: 1 as const,
      sessionId: targetId,
      turnId: run.turnId,
      runId: run.runId,
      assistantMessageId: run.assistantMessageId,
      text: answerText,
      publishedAt: now + 10,
      items: []
    }
    const usage = { promptTokens: 120, completionTokens: 40, totalTokens: 160, modelId }
    const userRow: EngineHistoryRow = {
      id: run.userMessageId,
      role: 'user',
      content: prompt,
      createdAt: now,
      conversationId: run.turnId,
      metadata: { rootRunId: run.runId, turnId: run.turnId }
    }
    const assistantRow: EngineHistoryRow = {
      id: run.assistantMessageId,
      role: 'assistant',
      content: answerText,
      createdAt: now + 10,
      conversationId: run.turnId,
      modelId,
      usage,
      metadata: { rootRunId: run.runId, turnId: run.turnId, finalResult }
    }
    store.history.push(userRow, assistantRow)
    store.roots.push(run)
    store.projection = []
    sendSse(response, run.runId, [
      { run: { ...run, status: 'running', version: 1, finishedAt: undefined } },
      { userMessage: userRow },
      { content: answerText },
      { usage },
      { finalResult },
      { run }
    ])
    return
  }

  if (path === '/api/v1/chat/stream') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    response.end('data: [DONE]\n\n')
    return
  }

  const store = sessions.get(sessionId)
  const rows = store?.history ?? []
  const latestRun = store?.roots.at(-1)
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({
      schemaVersion: 1,
      grouping: 'root',
      turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: rows,
      loadedTurnIds: users.map(row => row.id),
      revision: `fork-${sessionId}-${rows.length}`,
      mutationRevision: `fork-mutation-${rows.length}`,
      backend: 'jsonl',
      completeness: 'complete'
    }))
    return
  }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null))
    return
  }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? {
      version: '2.0.0', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'fork-fixture'
    }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '分支测试模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }]
    : path === '/api/v1/chat/snapshot' ? {
      schemaVersion: 1, sessionId, source: 'persisted', eventId: null, finished: true,
      projection: [], history: rows, run: latestRun, runs: store?.roots ?? [], subagentRuns: [], todos: [], changes: [], commandJobs: [],
      ...(store?.forkOrigin ? { forkOrigin: { ...store.forkOrigin, sourceExists: sessions.has(store.forkOrigin.sourceSessionId) } } : {})
    }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run: latestRun, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: store?.roots ?? [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...sessions.entries()].map(([id, item]) => ({
      sessionId: id, title: item.title, lastAt: item.roots.at(-1)?.updatedAt ?? Date.now(), messageCount: item.history.length
    }))
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(store?.roots.length), agentId: null, metadata: null, agent: null }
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

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'conversation-fork-profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({
    engineMode: 'remote',
    remoteBaseUrl: `http://127.0.0.1:${address.port}`,
    remoteWorkspaceRoot: workspaceRoot,
    autoStartEngine: true,
    lastSessionId: '',
    lastFolder: '',
    lastModelId: modelId,
    thinkingMode: 'off',
    appearance: 'light'
  }))
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]])
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
      'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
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

test.afterEach(() => {
  expect(errors).toEqual([])
})

test.afterAll(async () => {
  try {
    await app?.close()
  } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    if (fixture) {
      const target = resolve(fixture)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('conversation-fork-profile-')) {
        throw new Error(`Unsafe fixture cleanup: ${target}`)
      }
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('forks from an earlier assistant reply without mutating source, and allows branching from an archived session', async () => {
  // 1. Start a 2-turn conversation
  await work().getByRole('button', { name: '新任务', exact: true }).click()
  await work().getByRole('textbox', { name: '任务目标', exact: true }).fill('第一轮问题')
  await work().getByRole('button', { name: '开始任务', exact: true }).click()
  await expect(conversation()).toContainText('REPLY_FOR_第一轮问题', { timeout: 20_000 })
  await expect.poll(() => titleRequests.map(request => request.userPrompt)).toEqual(['第一轮问题'])

  const composer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await composer.fill('第二轮问题')
  await composer.press('Enter')
  await expect(conversation()).toContainText('REPLY_FOR_第二轮问题', { timeout: 20_000 })

  // 2. Open the overflow menu on Turn 1's assistant reply and fork
  const firstReply = conversation().locator('.work-message--assistant').filter({ hasText: 'REPLY_FOR_第一轮问题' })
  await firstReply.hover()
  await firstReply.getByRole('button', { name: '更多回复操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '分支到新会话', exact: true }).click()

  await expect.poll(() => forkCalls.length).toBe(1)
  expect(forkCalls[0]).toMatchObject({
    anchorMessageId: 'fork-assistant-1',
    anchorTurnId: 'fork-turn-1',
    anchorRunId: 'fork-run-1',
    sourceTitle: '第一轮问题'
  })
  expect(String(forkCalls[0].targetSessionId)).toMatch(/^work-/)

  // Forked session is now active with only Turn 1 (no Turn 2), shows header provenance & divider, and can continue independently
  await expect(conversation()).toContainText('REPLY_FOR_第一轮问题', { timeout: 15_000 })
  await expect(conversation()).not.toContainText('REPLY_FOR_第二轮问题')
  const headerOriginChip = work().locator('.work-task-heading__lineage')
  await expect(headerOriginChip).toContainText('来自：第一轮问题')
  const forkDivider = conversation().locator('.work-fork-divider')
  await expect(forkDivider).toContainText('以上继承自「第一轮问题」，以下为本分支对话')

  const forkedComposer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await forkedComposer.fill('分支后续问题')
  await forkedComposer.press('Enter')
  await expect(conversation()).toContainText('REPLY_FOR_分支后续问题', { timeout: 20_000 })

  // 3. Click header provenance chip to jump back to the source session and highlight Turn 1's reply
  const historyRegion = page.getByRole('region', { name: '会话历史', exact: true })
  await expect(historyRegion.getByRole('button', { name: '第一轮问题 (分支)', exact: true })).toBeVisible()
  await expect(historyRegion.locator('.work-sidebar__task-row[data-fork-origin]')).toHaveCount(1)
  await expect(historyRegion.locator('.work-sidebar__task-row[data-fork-count="1"]')).toHaveCount(1)

  await headerOriginChip.click()
  await expect(conversation()).toContainText('REPLY_FOR_第一轮问题', { timeout: 15_000 })
  await expect(conversation()).toContainText('REPLY_FOR_第二轮问题')
  await expect(conversation()).not.toContainText('REPLY_FOR_分支后续问题')

  // Source session shows header branch count chip and per-reply branch badge on Turn 1 (not Turn 2)
  await expect(work().locator('.work-task-heading__branches')).toContainText('1 个分支')
  const turn1Reply = conversation().locator('.work-message--assistant').filter({ hasText: 'REPLY_FOR_第一轮问题' })
  const turn2Reply = conversation().locator('.work-message--assistant').filter({ hasText: 'REPLY_FOR_第二轮问题' })
  await expect(turn1Reply.locator('.work-message__branch-chip')).toContainText('分支：第一轮问题 (分支)')
  await expect(turn2Reply.locator('.work-message__branch-chip')).toHaveCount(0)

  // Jump from source reply's branch badge directly back to the branch session
  await turn1Reply.locator('.work-message__branch-chip').click()
  await expect(conversation()).toContainText('REPLY_FOR_分支后续问题', { timeout: 15_000 })
  await expect(work().locator('.work-task-heading__lineage')).toContainText('来自：第一轮问题')

  // Jump back via the in-conversation fork divider button
  await conversation().locator('.work-fork-divider__link').click()
  await expect(conversation()).toContainText('REPLY_FOR_第二轮问题', { timeout: 15_000 })

  // 4. Archive the original session and verify branching is still available from the archived read-only transcript
  await work().getByRole('button', { name: '任务更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '归档任务', exact: true }).click()
  await expect(conversation()).toContainText('此会话已归档，恢复后可继续对话。')

  const archivedSecondReply = conversation().locator('.work-message--assistant').filter({ hasText: 'REPLY_FOR_第二轮问题' })
  await archivedSecondReply.hover()
  await expect(archivedSecondReply.getByRole('button', { name: '重新生成', exact: true })).toHaveCount(0)
  await archivedSecondReply.getByRole('button', { name: '更多回复操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '分支到新会话', exact: true }).click()

  await expect.poll(() => forkCalls.length).toBe(2)
  expect(forkCalls[1]).toMatchObject({
    anchorMessageId: 'fork-assistant-2',
    anchorTurnId: 'fork-turn-2',
    anchorRunId: 'fork-run-2'
  })

  // The branch created from an archived session is active, unarchived, editable, and keeps provenance
  await expect(conversation()).toContainText('REPLY_FOR_第二轮问题', { timeout: 15_000 })
  await expect(conversation()).not.toContainText('此会话已归档，恢复后可继续对话。')
  await expect(conversation().getByRole('textbox', { name: '继续对话', exact: true })).toBeVisible()
  await expect(work().locator('.work-task-heading__lineage')).toContainText('来自：第一轮问题')

  // 5. Jump back to archived source session, confirm 2 branches dropdown works, then delete source session to verify degraded state
  await work().locator('.work-task-heading__lineage').click()
  await expect(conversation()).toContainText('此会话已归档，恢复后可继续对话。', { timeout: 15_000 })
  await expect(work().locator('.work-task-heading__branches')).toContainText('2 个分支')
  await work().locator('.work-task-heading__branches').click()
  await expect(page.getByRole('menu', { name: '分支会话列表' })).toBeVisible()
  await page.keyboard.press('Escape')

  await work().getByRole('button', { name: '任务更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '删除任务', exact: true }).click()
  await page.getByRole('button', { name: '删除', exact: true }).click()

  // Open one of the surviving branches (on the "最近" tab) and confirm degraded "(已删除)" provenance
  await historyRegion.getByRole('tab', { name: '最近', exact: true }).click()
  const survivingBranchRow = historyRegion.locator('.work-sidebar__task-row[data-fork-origin]').first().locator('button.work-sidebar__task')
  await survivingBranchRow.click()
  const missingOriginChip = work().locator('.work-task-heading__lineage')
  await expect(missingOriginChip).toContainText('来自：第一轮问题（已删除）', { timeout: 15_000 })
  await expect(missingOriginChip).toBeDisabled()
  await expect(conversation().locator('.work-fork-divider')).toContainText('以上继承自「第一轮问题」（已删除），以下为本分支对话')
  await expect(conversation().locator('.work-fork-divider__link')).toHaveCount(0)
  expect(titleRequests.map(request => request.userPrompt)).toEqual(['第一轮问题'])
})
