import { test, expect, type ElectronApplication } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import {
  api,
  initializeImageProfile,
  nextRun,
  picker,
  removeFixture,
  send,
  work
} from './fixtures/work-image-session'

test('聊天 HTML 文件直接在内置浏览器渲染并复用标签', async () => {
  test.setTimeout(120000)
  const fixturesDir = join(root, '.e2e-tmp', 'chat-html')
  mkdirSync(fixturesDir, { recursive: true })
  const fixtureDir = mkdtempSync(join(fixturesDir, 'run-'))
  let app: ElectronApplication | undefined
  const mockServer = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/openai/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-ff-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'html-test-chat',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '查看 [聊天预览.html](outputs/聊天预览.html)' },
              finish_reason: null
            }
          ]
        })}\n\n`
      )
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-ff-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'html-test-chat',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
        })}\n\n`
      )
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  try {
    await initializeImageProfile(fixtureDir)
    await new Promise<void>((resolve) => mockServer!.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockServer.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock server')
    const mockOrigin = `http://127.0.0.1:${addr.port}`
    app = await launchBackgroundDesktop(
      root,
      entry,
      join(fixtureDir, 'profile'),
      isolatedEnv(fixtureDir, 'sqlite')
    )
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 930 })
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const s = await window.aether?.engine.getSnapshot()
            return s?.phase === 'ready' && s.mode === 'embedded' && !!s.pid && !s.adopted
          }),
        { timeout: 90_000 }
      )
      .toBe(true)
    const settings = await settingsPage(page)
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const chatDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await chatDialog
      .getByRole('radiogroup', { name: '模型类型' })
      .getByRole('radio', { name: '对话', exact: true })
      .click()
    await chatDialog.getByRole('button', { name: '供应商', exact: true }).click()
    await page
      .getByRole('menu', { name: '供应商', exact: true })
      .getByRole('menuitem', { name: 'OpenAI 兼容', exact: true })
      .click()
    await chatDialog.getByLabel('显示名称').fill('HTML 测试对话')
    await chatDialog.getByLabel('模型 ID').fill('html-test-chat')
    await chatDialog.getByLabel('接口地址').fill(`${mockOrigin}/openai/v1`)
    await chatDialog.getByLabel('API Key').fill('sk-html-test-key-123456')
    await chatDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(chatDialog).toBeHidden({ timeout: 15_000 })

    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(settings).toBeHidden()
    await picker(page).click()
    await page
      .getByRole('menu', { name: '使用的模型', exact: true })
      .getByRole('menuitem', { name: /HTML 测试对话|html-test-chat/ })
      .click()

    await send(page, '打开网页', true)
    const activeTask = work(page).locator('.work-sidebar__task-row[data-selected="true"]')
    await expect(activeTask).toHaveCount(1, { timeout: 15_000 })
    const sessionId = (await activeTask.getAttribute('data-task-id'))!
    await nextRun(page, sessionId, undefined, () => [])
    const { workspaceRoot } = await api<{ workspaceRoot: string }>(
      page,
      '/workspace/current?sessionId=' + encodeURIComponent(sessionId)
    )
    mkdirSync(join(workspaceRoot, 'outputs'), { recursive: true })
    writeFileSync(
      join(workspaceRoot, 'outputs', '聊天预览.html'),
      '<title>CHAT_HTML_RENDERED</title><h1>Preview</h1>'
    )
    const link = work(page).getByRole('link', { name: '聊天预览.html' }).first()
    const views = () =>
      app!.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((v) => v.getTitle() === 'CHAT_HTML_RENDERED')
          .map((v) => v.id)
      )
    await link.click()
    await expect(work(page).locator('#work-panel-browser .browser-view')).toBeVisible()
    await expect.poll(views).toHaveLength(1)
    const initial = await views()
    await work(page).getByRole('button', { name: '新建首页标签' }).click()
    await expect(work(page).locator('#work-panel-browser .browser-view')).toBeHidden()
    await link.click()
    await expect(work(page).locator('#work-panel-browser .browser-view')).toBeVisible()
    await expect(work(page).getByRole('tab', { name: 'CHAT_HTML_RENDERED' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await expect.poll(views).toEqual(initial)
  } finally {
    await app?.close()
    mockServer.closeAllConnections()
    mockServer.close()
    removeFixture(fixtureDir, fixturesDir)
  }
})
