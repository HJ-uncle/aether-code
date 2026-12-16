/**
 * 真机 Electron E2E 测试：正文内联 SVG 与完整 HTML 页面预览 + 性能与流畅度实测
 * 覆盖：
 * 1. SVG 内联渲染、安全清洗（剥离 <script> / on* 属性）、源码切换、全屏缩放/重置/Esc 关闭、复制
 * 2. 完整 HTML 页面沙箱 iframe 渲染、源码切换、全屏查看
 * 3. 普通 HTML 片段保持代码高亮（不误触发预览）
 * 4. 交互耗时、长任务（LongTask）与 CLS（布局偏移）采集
 * 5. 主对话表格、代码、HTML 和 SVG 调整尺寸、取消与复位，内部滚动及预览状态保留
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp', 'inline-code-preview-ui')
const perfOutputDir = join(root, '.e2e-tmp', 'inline-code-preview-perf')
const token = 'inline-preview-e2e-token'
const modelId = 'inline-preview-model'
const taskId = 'work-inline-preview-session'
const taskTitle = 'SVG与HTML内联预览验收'
const workspaceRoot = '/remote/inline-preview-ws'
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
  '以下是内联 SVG、完整 HTML 页面与普通 HTML 代码片段的混合展示：',
  '',
  '```svg',
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120" onload="window.__xss=1">',
  '  <script>window.__xss = 2</script>',
  '  <rect x="8" y="8" width="304" height="104" rx="12" fill="#2563eb" />',
  '  <text x="160" y="68" text-anchor="middle" fill="#ffffff" font-size="20">SVG_PREVIEW_OK</text>',
  '</svg>',
  '```',
  '',
  '```html',
  '<!DOCTYPE html>',
  '<html lang="zh-CN">',
  '<head><meta charset="utf-8"><title>Demo</title><style>body{margin:0;padding:16px;font-family:sans-serif}#demo-root{min-height:168px}</style></head>',
  '<body><main id="demo-root"><h1>HTML_SANDBOX_OK</h1><button id="plan-btn" type="button">方案 A</button><select id="slot-select"></select><p id="status">INIT</p><p id="isolation">CHECKING</p></main>',
  '<script>',
  '  const select = document.getElementById("slot-select");',
  '  ["点阵家族", "流式速度", "极简双态"].forEach((label, idx) => {',
  '    const opt = document.createElement("option");',
  '    opt.value = "opt-" + idx;',
  '    opt.textContent = label;',
  '    select.appendChild(opt);',
  '  });',
  '  const status = document.getElementById("status");',
  '  document.getElementById("plan-btn").addEventListener("click", () => {',
  '    status.textContent = "CLICKED:" + select.value;',
  '  });',
  '  select.addEventListener("change", () => {',
  '    status.textContent = "SELECTED:" + select.value;',
  '  });',
  '  try {',
  '    const leaked = Boolean(window.parent && window.parent.aether);',
  '    document.getElementById("isolation").textContent = leaked ? "LEAKED" : "ISOLATED";',
  '  } catch {',
  '    document.getElementById("isolation").textContent = "ISOLATED";',
  '  }',
  '</script>',
  '</body>',
  '</html>',
  '```',
  '',
  '普通 HTML 片段应保持代码高亮：',
  '',
  '```html',
  '<div class="ordinary-snippet">SNIPPET_ONLY</div>',
  '```',
].join('\n')

const historyRows: EngineHistoryRow[] = [
  { id: `${taskId}-user`, role: 'user', content: '展示 SVG 与 HTML 内联预览', timestamp: now - 2000, turnId: run.turnId, runId: run.runId },
  { id: `${taskId}-answer`, role: 'assistant', content: assistantMarkdown, timestamp: now - 1000, turnId: run.turnId, runId: run.runId },
]

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const errors: string[] = []
let app: ElectronApplication | undefined
let page: Page
let fixture = ''

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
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
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'inline-preview-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: 'Preview Model', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? {
        schemaVersion: 1, sessionId: taskId, source: 'persisted', eventId: null, finished: true,
        history: historyRows, projection: [], run, runs: [run], subagentRuns: [], todos: [], changes: [], commandJobs: [],
      }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: [run] }
    : path === '/api/v1/conversation/history' ? historyRows
    : path === '/api/v1/conversation/sessions' ? [{ sessionId: taskId, title: taskTitle, lastAt: now, messageCount: historyRows.length }]
    : path === '/api/v1/chat/admission/context' ? {
        protocolVersion: 1, tenantId: 'inline-preview', sessionId: taskId,
        namespace: { id: 'inline-preview-db', generation: 'one' },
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
  mkdirSync(perfOutputDir, { recursive: true })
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
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) {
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
  await page.evaluate(({ key, tasks, activeTaskId }) => {
    localStorage.setItem(key, JSON.stringify({ tasks, activeTaskId }))
    localStorage.setItem('aether.app.mode', 'work')
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }))
  }, {
    key: 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin })),
    tasks,
    activeTaskId: taskId,
  })

  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 60_000 })
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    if (fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('SVG/HTML 内联预览全功能、普通片段高亮与流畅度指标验证', async () => {
  // 挂起性能观测器（CLS 与 LongTask）
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>
    w.__perfCls = 0
    w.__perfLongTasks = []
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        new PerformanceObserver(list => {
          for (const entry of list.getEntries() as Array<{ value?: number; hadRecentInput?: boolean }>) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              w.__perfCls = Number(w.__perfCls) + entry.value
            }
          }
        }).observe({ type: 'layout-shift', buffered: true })
      } catch { /* ignore unsupported */ }
      try {
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            ;(w.__perfLongTasks as number[]).push(Math.round(entry.duration))
          }
        }).observe({ type: 'longtask', buffered: true })
      } catch { /* ignore unsupported */ }
    }
  })

  // 1. 验证 SVG 内联预览与安全清洗
  const svgCard = page.locator('[data-inline-preview="svg"]')
  await expect(svgCard).toBeVisible({ timeout: 30_000 })
  await expect(svgCard.locator('.inline-preview__svg svg')).toBeVisible()
  await expect(svgCard.locator('.inline-preview__svg svg text')).toHaveText('SVG_PREVIEW_OK')
  // 安全清洗：script 与 onload 必须被剥离
  await expect(svgCard.locator('.inline-preview__svg script')).toHaveCount(0)
  const hasOnload = await svgCard.locator('.inline-preview__svg svg').evaluate(el => el.hasAttribute('onload'))
  expect(hasOnload).toBe(false)
  const viewBox = await svgCard.locator('.inline-preview__svg svg').getAttribute('viewBox')
  expect(viewBox).toBe('0 0 320 120')

  // 2. 验证 SVG 源码切换耗时与功能
  const tSource0 = Date.now()
  await svgCard.getByRole('button', { name: '查看源码' }).click()
  await expect(svgCard.locator('.inline-preview__source')).toContainText('SVG_PREVIEW_OK')
  await expect(svgCard.getByRole('button', { name: '查看源码' })).toHaveAttribute('aria-pressed', 'true')
  const sourceToggleMs = Date.now() - tSource0
  await svgCard.getByRole('button', { name: '切换到预览' }).click()
  await expect(svgCard.locator('.inline-preview__svg svg')).toBeVisible()

  // 3. 验证 SVG 全屏、缩放、重置与 Esc 关闭
  const tFs0 = Date.now()
  await svgCard.getByRole('button', { name: '全屏查看' }).click()
  const modal = page.locator('.inline-preview-modal')
  await expect(modal).toBeVisible()
  const fullscreenOpenMs = Date.now() - tFs0
  await expect(modal.locator('.inline-preview-modal__bar')).toContainText('100%')
  await modal.locator('.inline-preview-modal__svg-stage').dispatchEvent('wheel', { deltaY: -120 })
  await expect(modal.locator('.inline-preview-modal__bar')).toContainText('115%')
  await modal.getByRole('button', { name: '重置缩放' }).click()
  await expect(modal.locator('.inline-preview-modal__bar')).toContainText('100%')
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)

  await svgCard.getByRole('button', { name: '全屏查看' }).click()
  const stage = modal.locator('.inline-preview-modal__svg-stage')
  const graphic = stage.locator('svg')
  await graphic.click()
  await expect(modal).toBeVisible()
  const bounds = await stage.boundingBox()
  if (!bounds) throw new Error('未找到全屏画布')
  const x = bounds.x + 8
  const y = bounds.y + bounds.height / 2
  const initialLeft = await graphic.evaluate(el => el.getBoundingClientRect().left)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 16, y)
  await expect.poll(() => graphic.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThan(initialLeft + 10)
  await page.mouse.move(x, y)
  await page.mouse.up()
  await expect(modal).toBeVisible()
  await page.mouse.down()
  await expect(modal).toBeVisible()
  await page.mouse.up()
  await expect(modal).toHaveCount(0)

  // 4. 验证完整 HTML 页面沙箱预览：独立协议承载、内联脚本交互、下拉选项填充、自动测高与安全隔离
  const htmlCard = page.locator('[data-inline-preview="html"]')
  await expect(htmlCard).toBeVisible()
  const iframe = htmlCard.locator('iframe.inline-preview__frame')
  await expect(iframe).toBeVisible()
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms')
  await expect(iframe).toHaveAttribute('src', /^aether-inline-preview:\/\/document\/[a-f0-9-]{36}$/)

  // 确认主窗口 CSP 保持严格，未放松 script-src
  const hostCsp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
  expect(hostCsp).toContain("script-src 'self'")
  expect(hostCsp).not.toMatch(/script-src[^;]*'unsafe-inline'/)

  const frame = htmlCard.frameLocator('iframe.inline-preview__frame')
  await expect(frame.locator('#demo-root h1')).toHaveText('HTML_SANDBOX_OK')
  // 内联脚本已动态填充下拉选项并隔离父窗口特权 API
  await expect(frame.locator('#slot-select option')).toHaveCount(3)
  await expect(frame.locator('#isolation')).toHaveText('ISOLATED')
  // 退出全屏后先等内联框完成测高，避免在布局移动时点击。
  await expect.poll(() => iframe.evaluate(el => el.clientHeight)).toBeLessThan(260)
  // 真实点击按钮与切换下拉框均生效
  await frame.locator('#plan-btn').click()
  await expect(frame.locator('#status')).toHaveText('CLICKED:opt-0')
  await frame.locator('#slot-select').selectOption('opt-2')
  await expect(frame.locator('#status')).toHaveText('SELECTED:opt-2')
  // 自动测高脚本应将默认 320px 调整到贴合内容高度（约 200px）
  await expect.poll(async () => {
    const styleHeight = await iframe.evaluate(el => Number.parseInt((el as HTMLIFrameElement).style.height || '0', 10))
    return styleHeight
  }, { timeout: 10_000 }).toBeGreaterThanOrEqual(160)
  await expect.poll(async () => {
    const styleHeight = await iframe.evaluate(el => Number.parseInt((el as HTMLIFrameElement).style.height || '0', 10))
    return styleHeight
  }, { timeout: 10_000 }).toBeLessThan(260)

  // HTML 全屏与源码切换（全屏内脚本同样可交互）
  await htmlCard.getByRole('button', { name: '全屏查看' }).click()
  const modalIframe = page.locator('.inline-preview-modal iframe.inline-preview-modal__frame')
  await expect(modalIframe).toBeVisible()
  await expect(modalIframe).toHaveAttribute('src', /^aether-inline-preview:\/\/document\/[a-f0-9-]{36}$/)
  const modalFrame = page.frameLocator('.inline-preview-modal iframe.inline-preview-modal__frame')
  await modalFrame.locator('#plan-btn').click()
  await expect(modalFrame.locator('#status')).toHaveText('CLICKED:opt-0')
  await page.keyboard.press('Escape')
  await expect(page.locator('.inline-preview-modal')).toHaveCount(0)

  // 5. 验证普通 HTML 片段保持代码高亮（不误触发内联预览）
  await expect(page.locator('[data-inline-preview="html"]')).toHaveCount(1)
  const ordinaryCodeBlock = page.locator('.md-code').filter({ hasText: 'SNIPPET_ONLY' })
  await expect(ordinaryCodeBlock).toBeVisible()
  await expect(ordinaryCodeBlock.locator('.md-code__lang')).toHaveText(/^(html|xml)$/)

  // 采集性能与流畅度指标
  const perf = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>
    return {
      cls: Number((Number(w.__perfCls) || 0).toFixed(4)),
      longTasks: (w.__perfLongTasks as number[]) ?? [],
    }
  })

  writeFileSync(join(perfOutputDir, 'metrics.json'), JSON.stringify({
    timestamp: new Date().toISOString(),
    sourceToggleMs,
    fullscreenOpenMs,
    cls: perf.cls,
    longTasks: perf.longTasks,
    pageErrors: errors,
  }, null, 2))

  expect(errors).toEqual([])
  expect(perf.cls).toBeLessThan(0.1)
})

test('主对话四类内容块调整尺寸：拖动、键盘、取消、复位与预览状态保留', async () => {
  // 仅本用例追加大表格，避免改变性能用例的初始布局；重新加载也清除先前的 iframe 交互状态。
  // 表格单元格可在任意字符处换行，用大量短列稳定触发横向溢出。
  const row = (cell: string) => `|${Array(52).fill(cell).join('|')}|`
  const original = historyRows[1]
  historyRows[1] = { ...original, content: [
    assistantMarkdown, '', row('列'), row('---'),
    ...Array.from({ length: 9 }, (_, i) => row(String(i))),
  ].join('\n') }
  try {
    await page.reload()
    await expect(page.locator('.resizable-block[data-kind="table"] table')).toBeVisible({ timeout: 30_000 })
    const card = page.locator('[data-inline-preview="html"]')
    await card.scrollIntoViewIfNeeded()
    const iframe = card.locator('iframe.inline-preview__frame')
    const frame = iframe.contentFrame()
    await frame.locator('#slot-select').selectOption('opt-1')
    const status = frame.locator('#status')
    await expect(status).toHaveText('SELECTED:opt-1')

    // 自动测高消息异步到达，不能把默认占位高度当成复位目标。
    await expect.poll(() => iframe.evaluate(el => el.clientHeight)).toBeLessThan(260)

    for (const kind of ['html', 'svg', 'code', 'table']) {
      await test.step(kind, async () => {
        const block = page.locator(`.resizable-block[data-kind="${kind}"]`)
        const handle = block.locator('button.resize-handle')
        const size = () => block.evaluate(el => {
          const { width, height } = el.getBoundingClientRect()
          return { width, height }
        })
        const drag = async (dx: number, dy: number, cancel = false) => {
          // 以手柄而非整个内容块为锚，避免长表格底部或 iframe 截获按下事件。
          await handle.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
          // 取消用例紧接方向键微调，键盘焦点仍应显示手柄。
          if (!cancel) {
            await block.hover()
            await expect(handle).toHaveCSS('opacity', '0')
          }
          await handle.hover()
          await expect(handle).toHaveCSS('opacity', '1')
          const box = await handle.boundingBox()
          if (!box) throw new Error(`${kind} 缺少可见的调整手柄`)
          await page.mouse.down()
          try {
            await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 8 })
            await expect(block).toHaveAttribute('data-dragging', 'true')
            await expect(block).toHaveCSS('outline-style', 'none')
            await expect(handle).toHaveCSS('opacity', '1')
            if (cancel) await page.keyboard.press('Escape')
          } finally {
            await page.mouse.up()
          }
        }
        await expect(handle).toBeVisible()
        const initial = await size()
        const edgeError = () => block.evaluate(el => {
          const column = el.closest('.md')!.getBoundingClientRect()
          const box = el.getBoundingClientRect()
          return Math.max(Math.abs(box.left - column.left), Math.abs(box.right - column.right))
        })
        expect(await edgeError()).toBeLessThanOrEqual(1)
        if (kind === 'table') {
          const layout = () => block.locator('table').evaluate(table => ({
            header: table.querySelector('thead')!.getBoundingClientRect().height,
            rows: Array.from(table.querySelectorAll('tbody tr'), row => row.getBoundingClientRect().height),
            gap: table.parentElement!.clientHeight - table.getBoundingClientRect().height
          }))
          const before = await layout()
          await drag(0, 90)
          const after = await layout()
          expect(Math.abs(after.gap)).toBeLessThanOrEqual(1)
          expect(Math.abs(after.header - before.header)).toBeLessThanOrEqual(1)
          expect(after.rows.every((h, i) => h > before.rows[i] + 2)).toBe(true)
          expect(await edgeError()).toBeLessThanOrEqual(1)
          await handle.dblclick()
          await expect.poll(layout).toEqual(before)
        }
        const dy = kind === 'table' ? -96 : 84
        await drag(-120, dy)
        await expect(block).toHaveAttribute('data-width')
        await expect(block).toHaveAttribute('data-height')
        const resized = await size()
        expect(resized.width).toBeLessThan(initial.width - 60)
        if (kind === 'html' || kind === 'svg') {
          const bar = block.locator('.inline-preview__header')
          await expect(bar.locator('.inline-preview__format')).toHaveText(kind.toUpperCase())
          await expect(bar.getByRole('button', { name: '切换到预览' })).toHaveAttribute('aria-pressed', 'true')
          expect(await bar.evaluate(el => {
            const buttons = Array.from(el.querySelectorAll('button'), b => b.getBoundingClientRect())
            return el.scrollWidth <= el.clientWidth && buttons.length === 5 && buttons.every((b, i) =>
              Math.abs(b.top + b.height / 2 - buttons[0].top - buttons[0].height / 2) < 1 && (!i || b.left >= buttons[i - 1].right))
          })).toBe(true)
        }
        expect((resized.height - initial.height) * Math.sign(dy)).toBeGreaterThan(40)

        if (kind === 'table') {
          const scroller = block.locator('.md-table-wrap')
          await scroller.hover()
          await page.mouse.wheel(180, 160)
          await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
          await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
        }
        if (kind === 'html') {
          await expect(status).toHaveText('SELECTED:opt-1')
          await handle.press('ArrowLeft')
          await expect.poll(async () => (await size()).width).toBeLessThan(resized.width)
          await handle.press('ArrowDown')
          await expect.poll(async () => (await size()).height).toBeGreaterThan(resized.height)
          const keyboardSize = await size()
          await drag(-48, -40, true)
          await expect.poll(size).toEqual(keyboardSize)
        }

        await handle.dblclick()
        await expect(block).not.toHaveAttribute('data-width')
        await expect(block).not.toHaveAttribute('data-height')
        await expect.poll(size).toEqual(initial)
        expect(await edgeError()).toBeLessThanOrEqual(1)
        if (kind === 'html') await expect(status).toHaveText('SELECTED:opt-1')
      })
    }
    expect(errors).toEqual([])
  } finally {
    historyRows[1] = original
  }
})
