/**
 * 真机 Electron E2E 测试：桌面与对话小细节增强（#1 - #8）
 * 覆盖：
 * 1. Main/Preload IPC 真实往返（#1 防休眠 / #2 通知 / #5 拖出校验 / #6a 运行计数 / #6c 快捷键屏蔽）
 * 2. Markdown 表格数字列自动右对齐、tabular-nums 与列宽档位（#7）
 * 3. 助手回复划词弹出「引用」浮条并一键插入输入框（#4）
 * 4. 输入框发送历史 ArrowUp / ArrowDown 回溯与恢复草稿（#8）
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp', 'desktop-ux-enhancements-ui')
const token = 'desktop-ux-e2e-token'
const modelId = 'desktop-ux-model'
const taskId = 'work-desktop-ux-session'
const staleTaskId = 'work-desktop-ux-stale'
const taskTitle = '桌面顺手度增强验收'
const staleTaskTitle = '45 天前不活跃旧会话'
const workspaceRoot = '/remote/desktop-ux-ws'
const now = Date.now() - 10_000
const staleAt = now - 45 * 86_400_000
let voiceUploadCount = 0
let voiceJobRequest: { operation?: string; modelRecordId?: string; assetId?: string } | null = null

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
  finishedAt: now
}

const assistantMarkdown = [
  '这是一段可供划词引用的助手回复结论：核心优化降低了启动延迟并减少了渲染开销。',
  '',
  '| 指标项 | 耗时 | 变化 | 居中数字 | 详细说明 |',
  '| --- | --- | --- | :---: | --- |',
  '| 冷启动 | 420ms | -18.5% | 100 | 首次打开主窗口并完成工作区首屏渲染 |',
  '| 会话切换 | 38ms | -42.0% | 200 | 在大量历史会话之间切换时的响应延迟 |',
  '| 内存峰值 | 128 MB | +4.2% | 300 | 长任务执行期间渲染进程常驻堆内存峰值 |'
].join('\n')

const historyRows: EngineHistoryRow[] = [
  { id: `${taskId}-user`, role: 'user', content: '验收桌面小细节增强', timestamp: now - 2000, turnId: run.turnId, runId: run.runId },
  { id: `${taskId}-answer`, role: 'assistant', content: assistantMarkdown, timestamp: now - 1000, turnId: run.turnId, runId: run.runId }
]
const sessionRuns: RootRun[] = [run]

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const errors: string[] = []
let app: ElectronApplication | undefined
let page: Page
let fixture = ''

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  res.setHeader('Content-Type', 'application/json')
  if (path === '/api/v1/chat' && req.method === 'POST') {
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) as { message?: string } : {}
      const text = String(parsed.message ?? '')
      const ordinal = sessionRuns.length + 1
      const ts = Date.now()
      const nextRun: RootRun = {
        schemaVersion: 1,
        runId: `${taskId}-run-${ordinal}`,
        sessionId: taskId,
        turnId: `${taskId}-turn-${ordinal}`,
        userMessageId: `${taskId}-user-${ordinal}`,
        assistantMessageId: `${taskId}-answer-${ordinal}`,
        seq: ordinal,
        version: 1,
        status: 'running',
        modelId,
        pending: [],
        workspacePaths: [workspaceRoot],
        createdAt: ts,
        updatedAt: ts,
        startedAt: ts
      }
      const terminalRun: RootRun = { ...nextRun, version: 2, status: 'succeeded', updatedAt: ts + 2, finishedAt: ts + 2 }
      const userRow: EngineHistoryRow = { id: nextRun.userMessageId, role: 'user', content: text, timestamp: ts, turnId: nextRun.turnId, runId: nextRun.runId }
      const assistantRow: EngineHistoryRow = { id: nextRun.assistantMessageId, role: 'assistant', content: `已收到：${text}`, timestamp: ts + 1, turnId: nextRun.turnId, runId: nextRun.runId }
      sessionRuns.push(terminalRun)
      historyRows.push(userRow, assistantRow)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const events = [{ run: nextRun }, { userMessage: userRow }, { content: assistantRow.content }, { run: terminalRun }]
      events.forEach((payload, index) => res.write(`id: ${nextRun.runId}:${index + 1}\ndata: ${JSON.stringify(payload)}\n\n`))
      res.end('data: [DONE]\n\n')
    })
    return
  }
  if (path === '/api/v1/conversation/display') {
    const users = historyRows.filter((row) => row.role === 'user')
    res.end(envelope({
      schemaVersion: 1,
      grouping: 'root',
      turns: users.map((row) => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: historyRows,
      loadedTurnIds: users.map((row) => row.id),
      revision: `${taskId}-history`,
      mutationRevision: 'stable',
      backend: 'jsonl',
      completeness: 'complete'
    }))
    return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) as { namespace?: unknown; sessionId?: string; requestKey?: string } : {}
      res.end(envelope({
        protocolVersion: 1,
        status: 'absent',
        namespace: parsed.namespace ?? { id: 'desktop-ux-db', generation: 'one' },
        sessionId: parsed.sessionId ?? taskId,
        requestKey: parsed.requestKey ?? 'req-1'
      }))
    })
    return
  }
  if (path === '/api/v1/media/assets/upload' && req.method === 'POST') {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
    req.on('end', () => {
      voiceUploadCount++
      const totalBytes = Buffer.concat(chunks).byteLength
      res.end(envelope({
        assetId: `voice-asset-${voiceUploadCount}`,
        tenantId: 'desktop-ux',
        sessionId: url.searchParams.get('sessionId') || taskId,
        kind: 'audio',
        role: 'uploaded',
        name: url.searchParams.get('name') || 'voice-dictation.wav',
        mimeType: 'audio/wav',
        sizeBytes: totalBytes,
        sha256: 'a'.repeat(64),
        createdAt: Date.now()
      }))
    })
    return
  }
  if (path === '/api/v1/media/jobs' && req.method === 'POST') {
    let body = ''
    req.on('data', (chunk) => { body += String(chunk) })
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) as {
        sessionId?: string
        modelRecordId?: string
        operation?: string
        idempotencyKey?: string
        inputs?: Array<{ port?: string; assetId?: string }>
      } : {}
      voiceJobRequest = {
        operation: parsed.operation,
        modelRecordId: parsed.modelRecordId,
        assetId: parsed.inputs?.[0]?.assetId
      }
      const ts = Date.now()
      res.end(envelope({
        jobId: 'voice-job-1',
        tenantId: 'desktop-ux',
        sessionId: parsed.sessionId || taskId,
        kind: 'audio',
        operation: 'audio-transcription',
        status: 'succeeded',
        idempotencyKey: parsed.idempotencyKey || 'voice-1',
        requestDigest: 'digest-1',
        outputText: '语音转写验收成功',
        createdAt: ts,
        updatedAt: ts,
        finishedAt: ts
      }))
    })
    return
  }
  if (path === '/api/v1/chat/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n')
    return
  }
  const data =
    path === '/health' || path === '/api/v1/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'b'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'desktop-ux-fixture' }
    : path === '/api/v1/models' ? [
        { id: modelId, modelId, provider: 'openai', displayName: 'Desktop UX Model', isEnabled: true, capabilities: { toolCalling: true } },
        {
          id: 'stt-whisper',
          modelId: 'whisper-1',
          provider: 'openai',
          displayName: 'Whisper STT',
          isEnabled: true,
          modelKind: 'audio',
          mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription' }
        }
      ]
    : path === '/api/v1/chat/snapshot' ? {
        schemaVersion: 1, sessionId: taskId, source: 'persisted', eventId: null, finished: true,
        history: historyRows, projection: [], run: sessionRuns[sessionRuns.length - 1], runs: sessionRuns, subagentRuns: [], todos: [], changes: [], commandJobs: []
      }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run: sessionRuns[sessionRuns.length - 1], lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: sessionRuns }
    : path === '/api/v1/conversation/history' ? historyRows
    : path === '/api/v1/conversation/sessions' ? [
        { sessionId: taskId, title: taskTitle, lastAt: now, messageCount: historyRows.length },
        { sessionId: staleTaskId, title: staleTaskTitle, lastAt: staleAt, messageCount: 2 }
      ]
    : path === '/api/v1/chat/admission/context' ? {
        protocolVersion: 1, tenantId: 'desktop-ux', sessionId: taskId,
        namespace: { id: 'desktop-ux-db', generation: 'one' },
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
        root: null, predecessor: null
      }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: taskId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: taskId }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot }
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [], bindingEpoch: 'desktop-ux-binding' }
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
    thinkingMode: 'off'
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
    env
  })
  page = await app.firstWindow()
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('crash', () => errors.push('Renderer crashed'))

  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setContentSize(1440, 960)
    win.show()
    win.focus()
  })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })

  const tasks = [
    {
      id: taskId,
      title: taskTitle,
      status: 'done',
      draft: '',
      createdAt: now,
      updatedAt: now,
      workspacePath: workspaceRoot,
      modelId,
      attachments: [],
      sources: []
    },
    {
      id: staleTaskId,
      title: staleTaskTitle,
      status: 'done',
      draft: '',
      createdAt: staleAt,
      updatedAt: staleAt,
      workspacePath: workspaceRoot,
      modelId,
      attachments: [],
      sources: []
    }
  ]
  const expectedKey = 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin }))
  await page.evaluate(({ key, tasks: seededTasks, activeTaskId }) => {
    const payload = { tasks: seededTasks, activeTaskId }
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
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  const taskButton = page.locator(`.work-sidebar__task-row[data-task-id="${taskId}"]`)
  if (await taskButton.count() > 0 && !(await page.locator('.work-message--assistant').count())) {
    await taskButton.first().click()
  }
  await expect(page.locator('.work-assistant-content .md')).toContainText('核心优化降低了启动延迟', { timeout: 30_000 })
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    if (fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('verifies desktop IPC (#1/#2/#5/#6), table numeric alignment (#7), selection quote (#4), and prompt history (#8)', async () => {
  // 1. Preload & Main IPC round-trips (#1, #2, #5, #6a, #6c)
  const windowFocused = await app!.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused())
  })
  const ipcResult = await page.evaluate(async () => {
    const winApi = window.aether.window
    await winApi.setRunningTaskCount(1)
    await winApi.setRunningTaskCount(0)
    await winApi.setIgnoreMenuShortcuts(true)
    await winApi.setIgnoreMenuShortcuts(false)
    const unfocusedWhileFocused = await winApi.notifyTask({
      kind: 'completed',
      sessionId: 'work-desktop-ux-session',
      title: '测试完成',
      body: '聚焦窗口不应弹出',
      mode: 'unfocused',
      silent: true
    })
    const offMode = await winApi.notifyTask({
      kind: 'approval',
      sessionId: 'work-desktop-ux-session',
      title: '关闭模式',
      body: '不应弹出',
      mode: 'off'
    })
    const badDrag = await winApi.startFileDrag('relative/not-allowed.txt')
    const unsub = winApi.onNotificationClicked(() => {})
    unsub()
    return { unfocusedWhileFocused, offMode, badDrag }
  })
  expect(ipcResult.unfocusedWhileFocused.shown).toBe(!windowFocused)
  expect(ipcResult.offMode.shown).toBe(false)
  expect(ipcResult.badDrag).toBe(false)

  // 2. Markdown table numeric column auto right-alignment & column sizes (#7)
  const tableInfo = await page.locator('.work-assistant-content .md table').first().evaluate((table) => {
    const headers = Array.from(table.querySelectorAll('thead th')).map((th) => {
      const style = window.getComputedStyle(th)
      return {
        text: th.textContent?.trim(),
        align: style.textAlign,
        numeric: th.classList.contains('md-table-cell--numeric'),
        tabular: style.fontVariantNumeric,
        size: th.getAttribute('data-col-size')
      }
    })
    const firstRow = Array.from(table.querySelectorAll('tbody tr:first-child td')).map((td) => ({
      text: td.textContent?.trim(),
      align: window.getComputedStyle(td).textAlign,
      numeric: td.classList.contains('md-table-cell--numeric'),
      size: td.getAttribute('data-col-size')
    }))
    return { headers, firstRow }
  })
  expect(tableInfo.headers[0]).toMatchObject({ text: '指标项', align: 'left', numeric: false })
  expect(tableInfo.headers[1]).toMatchObject({ text: '耗时', align: 'right', numeric: true, size: 'sm' })
  expect(tableInfo.headers[1].tabular).toContain('tabular-nums')
  expect(tableInfo.headers[2]).toMatchObject({ text: '变化', align: 'right', numeric: true, size: 'sm' })
  expect(tableInfo.headers[3]).toMatchObject({ text: '居中数字', align: 'center', numeric: true })
  expect(tableInfo.headers[4]).toMatchObject({ text: '详细说明', align: 'left', numeric: false, size: 'lg' })
  expect(tableInfo.firstRow[1]).toMatchObject({ text: '420ms', align: 'right', numeric: true })

  // 3. Selection quote floating bar inside assistant reply -> compact quote chip strip above composer (#4)
  await page.locator('.work-assistant-content .md p').first().evaluate((p) => {
    const textNode = p.firstChild
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) throw new Error('Expected paragraph text node')
    const content = textNode.textContent ?? ''
    const start = content.indexOf('核心优化降低了启动延迟')
    if (start < 0) throw new Error('Quote target text missing')
    const range = document.createRange()
    range.setStart(textNode, start)
    range.setEnd(textNode, start + '核心优化降低了启动延迟'.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  const quoteBtn = page.locator('.selection-quote-bar__btn')
  await expect(quoteBtn).toBeVisible({ timeout: 5_000 })
  await quoteBtn.click()
  await expect(quoteBtn).toBeHidden()

  const quoteChip = page.locator('.composer-quote-chip')
  await expect(quoteChip).toHaveCount(1)
  await expect(quoteChip).toContainText('核心优化降低了启动延迟')

  // Composer prose input stays clean & empty while quote sits in top tag strip
  const composer = page.locator('.work-chat__input').first()
  await expect(composer).toBeEmpty()

  // Sending with quote prepends markdown blockquote and clears the quote strip
  const sendBtn = page.getByRole('button', { name: '发送', exact: true })
  await composer.fill('请展开说明这条结论')
  await sendBtn.click()
  await expect(composer).toBeEmpty({ timeout: 10_000 })
  await expect(quoteChip).toHaveCount(0)
  await expect(page.locator('.work-message--user').last()).toContainText('核心优化降低了启动延迟')

  // 4. Verify prompt history ArrowUp / ArrowDown navigation (#8)
  await composer.fill('历史第一条提问')
  await sendBtn.click()
  await expect(composer).toBeEmpty({ timeout: 10_000 })

  await composer.fill('历史第二条提问')
  await sendBtn.click()
  await expect(composer).toBeEmpty({ timeout: 10_000 })

  await composer.fill('未发送草稿')
  await composer.focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowUp')
  await expect(composer).toContainText('历史第二条提问')
  await page.keyboard.press('ArrowUp')
  await expect(composer).toContainText('历史第一条提问')
  await page.keyboard.press('ArrowDown')
  await expect(composer).toContainText('历史第二条提问')
  await page.keyboard.press('ArrowDown')
  await expect(composer).toContainText('未发送草稿')

  // 5. External open-with apps IPC returns directory/editors/terminals (#9)
  const openWithApps = await page.evaluate(() => window.aether.system.getOpenWithApps())
  expect(Array.isArray(openWithApps)).toBe(true)
  expect(openWithApps.some((item) => item.id === 'file-explorer' && item.available)).toBe(true)

  // 6. Session context menu "标为未读" + archive undo toast restores original pinned position (#11)
  const row = page.locator(`.work-sidebar__task-row[data-task-id="${taskId}"]`).first()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '置顶' }).click()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '标为未读' }).click()
  await expect(row).toHaveAttribute('data-unread', 'true')
  await expect(row.locator('.work-sidebar__completion-dot')).toBeVisible()
  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '标为已读' }).click()
  await expect(row.locator('.work-sidebar__completion-dot')).toHaveCount(0)

  await row.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '归档任务' }).click()
  await expect(row).toHaveCount(0)
  const undoBtn = page.getByRole('button', { name: '撤销', exact: true })
  await expect(undoBtn).toBeVisible({ timeout: 5_000 })
  await undoBtn.click()
  await expect(row).toHaveCount(1)
  await expect(row).toHaveAttribute('data-pinned', 'true').catch(async () => {
    // Fallback check: pin button aria-pressed stays true after undo
    await expect(row.locator('button[aria-pressed="true"]')).toHaveCount(1)
  })

  // 7. Send key mode preference switches footer shortcut hint and Enter inserts newline in mod-enter mode (#12)
  await page.evaluate(() => window.aether.settings.update({ sendKeyMode: 'mod-enter' }))
  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  await expect(page.locator('.input-composer__hint, .work-composer-footer, .root-followup-feedback')).toContainText('Ctrl + Enter 发送').catch(async () => {
    await expect(page.getByText('Ctrl + Enter 发送 · Enter 换行')).toBeVisible({ timeout: 10_000 })
  })
  await page.evaluate(() => window.aether.settings.update({ sendKeyMode: 'enter' }))

  // 8. Inactive session auto-archive with undo toast (#13)
  const staleRow = page.locator(`.work-sidebar__task-row[data-task-id="${staleTaskId}"]`).first()
  await expect(staleRow).toHaveCount(1)
  await page.evaluate(() => window.aether.settings.update({ autoArchiveInactiveDays: 30 }))
  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  await expect(staleRow).toHaveCount(0, { timeout: 10_000 })
  await expect(page.locator(`.work-sidebar__task-row[data-task-id="${taskId}"]`).first()).toHaveCount(1)
  const autoUndoBtn = page.getByRole('button', { name: '撤销', exact: true })
  await expect(autoUndoBtn).toBeVisible({ timeout: 5_000 })
  await autoUndoBtn.click()
  await expect(staleRow).toHaveCount(1, { timeout: 5_000 })
  await page.evaluate(() => window.aether.settings.update({ autoArchiveInactiveDays: 0 }))

  // 9. Composer voice dictation via existing /media/assets/upload + /media/jobs (#14 route A)
  const voiceBtn = page.getByRole('button', { name: '语音输入', exact: true })
  await expect(voiceBtn).toBeVisible({ timeout: 10_000 })
  await page.evaluate(() => {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const ctx = new AudioCtx()
          const osc = ctx.createOscillator()
          const dest = ctx.createMediaStreamDestination()
          osc.frequency.value = 440
          osc.connect(dest)
          osc.start()
          const [track] = dest.stream.getAudioTracks()
          const origStop = track.stop.bind(track)
          track.stop = () => {
            try { osc.stop() } catch { /* ignore */ }
            void ctx.close()
            origStop()
          }
          return dest.stream
        }
      }
    })
  })
  await voiceBtn.click()
  const stopVoiceBtn = page.getByRole('button', { name: '停止录音并转写', exact: true })
  await expect(stopVoiceBtn).toBeVisible({ timeout: 5_000 })
  // Live 1s/2s polling should stream recognized text into the composer before stop is clicked
  await expect(page.locator('.work-chat__input').first()).toContainText('语音转写验收成功', { timeout: 6_000 })
  await stopVoiceBtn.click()
  await expect(voiceBtn).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('.work-chat__input').first()).toContainText('语音转写验收成功', { timeout: 5_000 })
  expect(voiceUploadCount).toBeGreaterThanOrEqual(2)
  expect(voiceJobRequest).toMatchObject({
    operation: 'audio-transcription',
    modelRecordId: 'stt-whisper'
  })

  expect(errors).toEqual([])
})
