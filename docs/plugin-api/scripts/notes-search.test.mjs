// After docs:build: node --test docs/plugin-api/scripts/notes-search.test.mjs
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, expect } from '@playwright/test'

test('站内搜索备忘录、插入操作或润色提示，直达备忘录说明', async t => {
  const channel = process.env.AETHER_DOCS_BROWSER_CHANNEL ??
    (process.platform === 'win32' && existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ? 'msedge' : undefined)
  const browser = await chromium.launch({ channel })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(new URL('../dist/index.html', import.meta.url).href)
  await page.locator('#search-open').click()
  const dialog = page.getByRole('dialog', { name: /搜索/ })
  const input = dialog.getByRole('combobox').or(dialog.getByRole('searchbox'))
  const result = dialog.locator('a[href="workflow.html#notes"]')
  for (const query of ['备忘录', '插入到输入框', '快捷插入', 'AI 未改动原文']) {
    await input.clear()
    await expect(result).toBeHidden()
    await input.fill(query)
    await expect(result).toBeVisible()
  }
  await result.click()
  await expect(page).toHaveURL(/workflow\.html#notes$/)
  await expect(page.locator('#notes')).toBeInViewport()
  const actions = page.locator('#notes + p + p + ul')
  await expect(actions).toContainText(/「插入」.*Ctrl\+Enter.*Cmd\+Enter.*选区或全文/)
  await expect(actions).toContainText(/悬停.*键盘聚焦.*图标.*追加该条全文/)
  await expect(actions).toContainText(/忽略首尾空白.*AI 未改动原文.*不显示预览/)
})
