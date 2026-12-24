/**
 * 真机 Electron E2E 测试：聊天渲染内置 LaTeX (KaTeX) 与 Mermaid 纯 SVG 预览
 * 覆盖：
 * 1. KaTeX 行内/块级公式渲染（$...$、$$...$$、\(...\)、\[...\]）与 MathML/HTML 结构
 * 2. 货币区间、Shell 变量与行内代码防误判（绝不触发 KaTeX）
 * 3. Mermaid 纯 SVG 渲染（flowchart + sequenceDiagram）、无 <script>/<foreignObject> 安全清洗
 * 4. 复用 InlineCodePreview：源码切换与实时编辑重绘、全屏滚轮缩放/重置/Esc 关闭、ResizableBlock
 * 5. Mermaid 语法错误优雅降级（提示错误 + 查看源码），主窗口 CSP 与零运行时报错
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp', 'markdown-math-mermaid-ui')
const token = 'math-mermaid-e2e-token'
const modelId = 'math-mermaid-model'
const taskId = 'work-math-mermaid-session'
const taskTitle = 'KaTeX与Mermaid渲染验收'
const workspaceRoot = '/remote/math-mermaid-ws'
const now = Date.now() - 10_000

const run: RootRun = {
  schemaVersion: 1,
  runId: `${taskId}-run`,
  sessionId: taskId,
  turnId: `${taskId}-turn`,
  userMessageId: `${taskId}-user`,
  assistantMessageId: `${taskId}-answer`,
  seq: 1,
  version: 2,
  status: 'succeeded',
  modelId,
  pending: [],
  workspacePaths: [workspaceRoot],
  createdAt: now,
  updatedAt: now,
  finishedAt: now,
}

const assistantMarkdown = [
  '行内公式：欧拉恒等式 $e^{i\\pi} + 1 = 0$ 与勾股定理 \\(a^2 + b^2 = c^2\\)。',
  '',
  '货币与变量不应误判：预算 $50 到 $100，区间 $50-$100，命令 echo $HOME/$PATH，代码 `$x + y$`。',
  '',
  '$$',
  'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
  '$$',
  '',
  '\\[',
  '\\int_0^1 x^2 dx = \\frac{1}{3}',
  '\\]',
  '',
  '```mermaid',
  'flowchart LR',
  '  Renderer[Renderer UI] --> Main[Main Process] --> Engine[Agent Engine]',
  '```',
  '',
  '```mermaid',
  'sequenceDiagram',
  '  Alice->>Bob: MERMAID_SEQ_OK',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  BROKEN --> --> -->',
  '```',
].join('\n')

const historyRows: EngineHistoryRow[] = [
  { id: `${taskId}-user`, role: 'user', content: '验证 KaTeX 与 Mermaid 渲染', timestamp: now - 2000, turnId: run.turnId, runId: run.runId },
  { id: `${taskId}-answer`, role: 'assistant', content: assistantMarkdown, timestamp: now - 1000, turnId: run.turnId, runId: run.runId },
]

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const errors: string[] = []
const requestLog: string[] = []
let app: ElectronApplication | undefined
let page: Page
let fixture = ''

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  requestLog.push(`${req.method} ${path}`)
  res.setHeader('Content-Type', 'application/json')
  if (path === '/api/v1/conversation/display') {
    const users = historyRows.filter(row => row.role === 'user')
    res.end(envelope({
      schemaVersion: 1,
      grouping: 'root',
      turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: historyRows,
      loadedTurnIds: users.map(row => row.id),
      revision: `${taskId}-history`,
      mutationRevision: 'stable',
      backend: 'jsonl',
      completeness: 'complete',
    }))
    return
  }
  if (path === '/api/v1/chat/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n')
    return
  }
  const data =
    path === '/health' || path === '/api/v1/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'math-mermaid-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: 'Math Model', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? {
        schemaVersion: 1, sessionId: taskId, source: 'persisted', eventId: null, finished: true,
        history: historyRows, projection: [], run, runs: [run], subagentRuns: [], todos: [], changes: [], commandJobs: [],
      }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: [run] }
    : path === '/api/v1/conversation/history' ? historyRows
    : path === '/api/v1/conversation/sessions' ? [{ sessionId: taskId, title: taskTitle, lastAt: now, messageCount: historyRows.length }]
    : path === '/api/v1/chat/admission/context' ? {
        protocolVersion: 1, tenantId: 'math-mermaid', sessionId: taskId,
        namespace: { id: 'math-mermaid-db', generation: 'one' },
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
        root: null, predecessor: null,
      }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: taskId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: taskId }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] }
    : []
  res.end(envelope(data))
})

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing mock server port')
  const origin = `http://127.0.0.1:${address.port}`

  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({
    engineMode: 'remote',
    remoteBaseUrl: origin,
    remoteWorkspaceRoot: workspaceRoot,
    autoStartEngine: true,
    lastSessionId: '',
    lastFolder: '',
    lastModelId: modelId,
    appearance: 'dark',
    thinkingMode: 'off',
  }))

  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
  )
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('AETHER_') || ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL'].includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token
  env.AETHER_GLOBAL_DIR = join(fixture, 'global')

  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`],
    cwd: root,
    env,
  })
  page = await app.firstWindow()
  page.on('pageerror', err => errors.push(err.message))
  page.on('crash', () => errors.push('Renderer crashed'))

  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setContentSize(1440, 960)
    win.show()
    win.focus()
  })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })

  const tasks = [{
    id: taskId,
    title: taskTitle,
    status: 'done',
    draft: '',
    createdAt: now,
    updatedAt: now,
    workspacePath: workspaceRoot,
    modelId,
    attachments: [],
    sources: [],
  }]
  const expectedKey = 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin }))
  await page.evaluate(({ key, tasks, activeTaskId }) => {
    const payload = { tasks, activeTaskId }
    localStorage.setItem(key, JSON.stringify(payload))
    const storage = (window as unknown as { aether?: { storage?: { isAvailable: () => boolean; set: (k: string, v: unknown) => boolean; flush: () => void } } }).aether?.storage
    if (storage?.isAvailable()) {
      storage.set(key, payload)
      storage.flush()
    }
    localStorage.setItem('aether.app.mode', 'work')
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }))
  }, { key: expectedKey, tasks, activeTaskId: taskId })

  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 60_000 })

  // 若刷新后留在工作台首页，则直接从侧边栏点开已注入的历史任务
  const taskButton = page.locator(`.work-sidebar__task-row[data-task-id="${taskId}"]`)
  if (await taskButton.count() > 0 && !(await page.locator('.work-message--assistant').count())) {
    await taskButton.first().click()
  }
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    if (fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('KaTeX 数学公式与 Mermaid 纯 SVG 内联预览全功能验收', async ({}, info) => {
  const storageDebug = await page.evaluate(() => ({
    keys: Object.keys(localStorage),
    hash: location.hash,
    href: location.href,
  }))
  await info.attach('debug-state', {
    body: JSON.stringify({ storageDebug, requests: requestLog.slice(-30) }, null, 2),
    contentType: 'application/json',
  })

  const assistant = page.locator('.work-message--assistant')
  await expect(assistant).toBeVisible({ timeout: 30_000 })

  // 1. 验证 KaTeX 行内与块级数学公式渲染
  const inlineMaths = assistant.locator('.md-math-inline[data-math-display="inline"] .katex')
  const blockMaths = assistant.locator('.md-math-block[data-math-display="block"] .katex-display')
  await expect(inlineMaths).toHaveCount(2, { timeout: 20_000 })
  await expect(blockMaths).toHaveCount(2, { timeout: 20_000 })
  await expect(assistant.locator('.md-math-block math')).toHaveCount(2)

  // 2. 验证货币区间、Shell 变量与行内代码没有被误渲染成 KaTeX
  const plainParagraph = assistant.locator('p').filter({ hasText: '货币与变量不应误判' })
  await expect(plainParagraph).toContainText('预算 $50 到 $100')
  await expect(plainParagraph).toContainText('区间 $50-$100')
  await expect(plainParagraph).toContainText('echo $HOME/$PATH')
  await expect(plainParagraph.locator('code.md-inline-code')).toHaveText('$x + y$')
  await expect(plainParagraph.locator('.katex')).toHaveCount(0)

  // 3. 验证 Mermaid 纯 SVG 渲染并复用 InlineCodePreview + ResizableBlock
  const mermaidCards = assistant.locator('[data-inline-preview="mermaid"]')
  await expect(mermaidCards).toHaveCount(3, { timeout: 20_000 })
  await expect(assistant.locator('.resizable-block[data-kind="mermaid"]')).toHaveCount(3)

  const flowCard = mermaidCards.nth(0)
  await flowCard.scrollIntoViewIfNeeded()
  const flowSvg = flowCard.locator('.inline-preview__svg svg')
  await expect(flowSvg).toBeVisible({ timeout: 20_000 })
  await expect(flowSvg).toContainText('Renderer UI')
  await expect(flowSvg).toContainText('Agent Engine')
  // 安全校验：纯 SVG 无 <script> / <foreignObject>
  await expect(flowCard.locator('.inline-preview__svg script')).toHaveCount(0)
  await expect(flowCard.locator('.inline-preview__svg foreignObject')).toHaveCount(0)

  // 验证源码切换与编辑重绘
  await flowCard.getByRole('button', { name: '查看源码' }).click()
  const editor = flowCard.locator('.inline-preview__source-input')
  await expect(editor).toHaveValue(/Renderer UI/)
  await editor.fill('flowchart LR\n  EditedStart --> EditedEnd')
  await flowCard.getByRole('button', { name: '切换到预览' }).click()
  await expect(flowCard.locator('.inline-preview__svg svg')).toContainText('EditedEnd', { timeout: 15_000 })

  // 验证全屏查看、滚轮缩放、重置与 Esc 关闭
  await flowCard.getByRole('button', { name: '全屏查看' }).click()
  const modal = page.locator('.inline-preview-modal')
  await expect(modal).toBeVisible()
  await expect(modal.locator('.inline-preview-modal__bar')).toContainText('Mermaid 图表 · 100%')
  await modal.locator('.inline-preview-modal__svg-stage').dispatchEvent('wheel', { deltaY: -120 })
  await expect(modal.locator('.inline-preview-modal__bar')).toContainText('115%')
  await modal.getByRole('button', { name: '重置缩放' }).click()
  await expect(modal.locator('.inline-preview-modal__bar')).toContainText('100%')
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)

  // 验证第二个 Mermaid（sequenceDiagram）也正常渲染
  const seqCard = mermaidCards.nth(1)
  await seqCard.scrollIntoViewIfNeeded()
  await expect(seqCard.locator('.inline-preview__svg svg')).toContainText('MERMAID_SEQ_OK', { timeout: 20_000 })

  // 验证第三个语法错误的 Mermaid 优雅降级并可一键查看源码
  const brokenCard = mermaidCards.nth(2)
  await brokenCard.scrollIntoViewIfNeeded()
  await expect(brokenCard.locator('.inline-preview__error')).toBeVisible({ timeout: 20_000 })
  await brokenCard.locator('.inline-preview__error').getByRole('button', { name: '查看源码' }).click()
  await expect(brokenCard.locator('.inline-preview__source-input')).toHaveValue(/BROKEN/)

  // 4. 确认主窗口 CSP 保持严格且零运行时错误
  const hostCsp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
  expect(hostCsp).toContain("script-src 'self'")
  expect(hostCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/)
  expect(errors).toEqual([])
})
