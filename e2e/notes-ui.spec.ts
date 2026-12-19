import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ResourceSettingsFixture, resourceModel, resourceToken, resourceWorkspace } from './fixtures/resource-settings'

test('全局备忘录：调整窗口、持久化、选区润色与追加到草稿', async () => {
  const root = resolve(__dirname, '..')
  const temp = join(root, '.e2e-tmp/notes')
  mkdirSync(temp, { recursive: true })
  const profile = mkdtempSync(join(temp, 'profile-'))
  const prompts: unknown[] = []
  const fixture = new ResourceSettingsFixture({ handleRequest({ path, body }, response) {
    if (path !== '/api/v1/utility/chat') return false
    prompts.push(body.userPrompt)
    response.end(JSON.stringify({ code: 0, message: 'ok', data: { text: '请保留原有样式。' } }))
    return true
  } })
  let app: ElectronApplication | undefined
  try {
    await fixture.start()
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: fixture.origin,
      remoteWorkspaceRoot: resourceWorkspace, autoStartEngine: true, lastFolder: '', lastSessionId: '',
      lastModelId: resourceModel, appearance: 'light', thinkingMode: 'off' }))
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([k,v]) => v === undefined || /^(ELECTRON_RUN_AS_NODE|ELECTRON_RENDERER_URL|AETHER_IDE_REMOTE_)/i.test(k) ? [] : [[k,v]]))
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = resourceToken
    env.AETHER_GLOBAL_DIR = join(profile, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`], cwd: root, env })
    const page = await app.firstWindow()
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
    const input = page.locator('.work-chat__input[contenteditable="true"]')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const editor = page.getByLabel('备忘录正文')
    const dialog = page.getByRole('dialog', { name: '备忘录' })
    await input.fill('已有草稿')
    await button('备忘录').click()
    await editor.fill('页面调整\n保留样式')
    await button('置顶').click()
    const before = (await dialog.boundingBox())!
    await dialog.locator('.edge-e').hover()
    await page.mouse.down()
    await page.mouse.move(before.x + before.width - 50, before.y + 180)
    await page.mouse.up()
    const resized = (await dialog.boundingBox())!
    expect(resized.width).toBeLessThan(before.width)
    await button('新建备忘录').click()
    await editor.fill('另一份模板')
    await page.getByLabel('搜索备忘录').fill('保留')
    await dialog.getByText('页面调整', { exact: true }).click()
    await button('关闭备忘录').click()
    await button('备忘录').click()
    await expect(editor).toHaveValue('页面调整\n保留样式')
    expect((await dialog.boundingBox())!.width).toEqual(resized.width)
    await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 9))
    await button('AI 润色').click()
    await expect(dialog.getByText('请保留原有样式。')).toBeVisible()
    expect(prompts).toEqual(['保留样式'])
    await button('取消').click()
    await expect(editor).toHaveValue('页面调整\n保留样式')
    await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 9))
    await button('AI 润色').click()
    await button('替换原文').click()
    await expect(editor).toHaveValue('页面调整\n请保留原有样式。')
    await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, el.value.length))
    await button('AI 润色').click()
    await expect(dialog.getByRole('status')).toHaveText('AI 未改动原文')
    expect(prompts.at(-1)).toBe('\n请保留原有样式。')
    await expect(button('替换原文')).toHaveCount(0)
    await expect(editor).toHaveValue('页面调整\n请保留原有样式。')
    await editor.press('End')
    await dialog.screenshot({ path: join(temp, 'notes.png') })
    await button('插入到输入框').click()
    await expect(dialog).not.toBeVisible()
    await expect(input).toBeFocused()
    await expect(input).toContainText('已有草稿')
    await expect(input).toContainText('请保留原有样式。')
    await button('备忘录').click()
    const title = (await dialog.locator('header').boundingBox())!
    await page.mouse.move(title.x + 220, title.y + 20)
    await page.mouse.down()
    await page.mouse.move(title.x + 260, title.y + 20)
    await page.mouse.up()
    expect((await dialog.boundingBox())!.x).toBeGreaterThan(title.x)
    await page.evaluate(() => {
      const save = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith('aether.notes.item.')) throw new DOMException('full', 'QuotaExceededError')
        save.call(this, key, value)
      }
      Object.assign(window, { restoreStorage: () => { Storage.prototype.setItem = save } })
    })
    const longText = '常用需求\n' + '不要覆盖现有修改。\n'.repeat(1200)
    await editor.fill(longText)
    await button('关闭备忘录').click()
    await expect(dialog.getByRole('alert')).toContainText('保存失败')
    await expect(editor).toHaveValue(longText)
    await page.evaluate(() => (window as Window & { restoreStorage(): void }).restoreStorage())
    await button('重试').click()
    await button('关闭备忘录').click()
    await button('备忘录').click()
    await expect(editor).toHaveValue(longText)
    await expect(dialog.locator('.notes-actions')).toHaveCount(0)
    expect((await dialog.locator('header').boundingBox())!.height).toBeLessThanOrEqual(40)
    await dialog.getByText('另一份模板', { exact: true }).hover()
    const quick = button('插入全文：另一份模板')
    await expect(quick.locator('svg')).toBeVisible()
    await expect(quick).toHaveText('')
    await quick.click()
    await expect(input).toContainText('另一份模板')
    await expect(dialog).toBeHidden()
    await button('备忘录').click()
    const box = (await dialog.boundingBox())!
    await dialog.locator('.edge-e').hover()
    await page.mouse.down()
    await page.mouse.move(box.x + 355, box.y + 100)
    await page.mouse.up()
    await expect(dialog.locator('aside')).toBeHidden()
    expect(await dialog.locator('header').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await editor.focus()
    await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 4))
    await editor.press('ControlOrMeta+Enter')
    await expect(dialog).toBeHidden()
    await expect(input).toContainText('常用需求')
    await expect(input).not.toContainText('不要覆盖现有修改')
  } finally {
    await app?.close()
    await fixture.close()
  }
})
