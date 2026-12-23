/** Replays the actual generated-image tool/result format through Work's process UI;
 * checking a file receipt or a final-result thumbnail alone would miss this regression. */
import { chromium, expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const project = resolve(__dirname, '..')
let browser: Browser, ui: string
const wait = { timeout: 3500 }
test.beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: project,
      contents: `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import { AppContext } from './src/renderer/src/core/app-context'
    import { DEFAULT_SETTINGS } from './src/shared/ipc'
    import { replayMessages } from './src/renderer/src/core/engine/chat-history'
    import { MessageContent } from './src/renderer/src/features/conversation/MessageContent'
    const root = createRoot(document.getElementById('steps'))
    const context = { engine: {snapshot:{mode:'embedded'}}, ready:false, settings:DEFAULT_SETTINGS }
    const invocation = { id:'invoke', role:'assistant', content:'', conversationId:'turn', toolCall:{id:'draw', name:'generate_image', args:{prompt:'小猫钓鱼'}} }
    const file = { id:'art', path:'生成图片/cat.png', kind:'write', oldContent:null, newContent:null, truncated:false, status:'pending', createdAt:1000, sessionId:'room' }
    window.renderSteps = (phase) => {
      const done = phase === 'done', pending = phase === 'running'
      const rows = [invocation]
      if (!pending) rows.push({ id:'receipt',role:'tool', content: done ? JSON.stringify({path:file.path,message:'图片已保存。'}) : '供应商未能完成请求',toolCallId:'draw',toolName:'generate_image',conversationId:'turn',metadata:{success:done,status:done?'succeeded':phase, ...(done?{change:file}:{})} })
      const [message] = replayMessages(rows)
      if (pending) { message.tools[0].state = 'running'; message.status = 'streaming' }
      root.render(<AppContext.Provider value={context}><MessageContent message={message} sessionId="room" processKey="turn" fileContext={{sessionId:'room'}} active={false} onOpenChange={c => { window.openedImagePath = c.path }} /></AppContext.Provider>)
    }
  `
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    logOverride: { 'empty-import-meta': 'silent' },
    tsconfig: resolve(project, 'tsconfig.web.json'),
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'unmounted-editor-imports',
        setup(b) {
          b.onResolve({ filter: /\?worker$/ }, (info) => ({
            path: info.path,
            namespace: 'unused-worker'
          }))
          b.onLoad({ filter: /.*/, namespace: 'unused-worker' }, () => ({
            contents: 'export default class {}'
          }))
          b.onResolve({ filter: /\?(?:inline|raw)$/ }, async (info) => ({
            path: (
              await b.resolve(info.path.split('?')[0], {
                resolveDir: info.resolveDir,
                kind: info.kind
              })
            ).path,
            namespace: 'raw'
          }))
          b.onLoad({ filter: /.*/, namespace: 'raw' }, (info) => ({
            contents: readFileSync(info.path, 'utf8'),
            loader: 'text'
          }))
        }
      }
    ]
  })
  ui = result.outputFiles[0].text
  const executablePath = [
    chromium.executablePath(),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe'
  ].find(existsSync)
  browser = await chromium.launch({ headless: true, executablePath })
})
test.afterAll(async () => {
  await browser?.close()
})
const render = (page: Page, phase: string): Promise<void> =>
  page.evaluate(
    (value) => (window as unknown as { renderSteps: (phase: string) => void }).renderSteps(value),
    phase
  )
async function mounted(body: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ reducedMotion: 'reduce' })
  try {
    const page = await context.newPage(),
      errors: string[] = []
    page.setDefaultTimeout(5000)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<main id="steps"></main>' })
    )
    await page.goto('http://image-receipt.test')
    await page.addScriptTag({ content: ui })
    await body(page)
    expect(errors).toEqual([])
  } finally {
    await context.close()
  }
}
const toggle = (p: Page): Locator => p.getByRole('button', { name: /^(收起|展开)过程$/ })
const receipt = (p: Page): Locator => p.locator('.compact-tool-row[data-tool-id="draw"]')

test('出图成功：未操作过程自动折叠，历史回执包含工具、终态，仍能打开实际文件变更', async () =>
  mounted(async (page) => {
    await render(page, 'running')
    await expect(receipt(page)).toBeVisible(wait)
    await expect(toggle(page)).toHaveCount(0, wait)
    await render(page, 'done')
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false', wait)
    await expect(toggle(page)).toContainText('已生成图片', wait)
    await toggle(page).click()
    const step = receipt(page)
    await expect(step).toHaveAttribute('data-tool-state', 'done', wait)
    await expect(step.locator('.logline__name')).toHaveText('生成图片', wait)
    await expect(step.locator('.logline__status')).toHaveText('已完成', wait)
    await step.getByRole('button', { name: /展开 生成图片/ }).click()
    await page.getByRole('button', { name: /查看新建文件.*cat\.png/ }).click()
    expect(
      await page.evaluate(() => (window as unknown as { openedImagePath: string }).openedImagePath)
    ).toBe('生成图片/cat.png')
  }))
test('运行时直接显示图片活动，失败或中断后可展开回看且不显示成功回执', async () =>
  mounted(async (page) => {
    await render(page, 'running')
    const bar = toggle(page)
    await expect(receipt(page).locator('.logline__name')).toHaveText('生成图片', wait)
    await expect(receipt(page).locator('.logline__status')).toHaveText('运行中', wait)
    await expect(bar).toHaveCount(0, wait)
    await render(page, 'failed')
    await expect(bar).toHaveAttribute('aria-expanded', 'false', wait)
    await bar.click()
    await expect(bar).toHaveAttribute('aria-expanded', 'true', wait)
    await expect(receipt(page)).toHaveAttribute('data-tool-state', 'error', wait)
    await bar.click()
    await expect(bar).toContainText('出图失败', wait)
    await render(page, 'interrupted')
    await expect(bar).toContainText('出图已中断', wait)
    await expect(bar).not.toContainText('已生成图片')
  }))
