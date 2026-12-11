/** Real Electron: project isolation, reuse across distinct bound sessions, and a sent
 * image which must survive edits to the library card. Only the remote HTTP engine is
 * substituted. No session, material or receipt is seeded. */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root } from './fixtures/embedded-gateway'
import { initializeImageProfile, removeFixture } from './fixtures/work-image-session'
import { resourceModel } from './fixtures/resource-settings'
import { materialEngine, projectA, projectB, replyText } from './fixtures/project-material-library'
import { board, showCanvas } from './fixtures/work-ai-canvas'

const area = join(root, '.e2e-tmp', 'project-material-library')
const hero = '主角', defaultHero = '临时角色', original = 'pose-front.png', prompt = '请核对本轮参考图的造型。'
const library = (p: Page): Locator => p.getByRole('dialog', { name: '项目素材库', exact: true })
const composer = (p: Page): Locator => p.locator('.work-composer-wrap').filter({ has: p.getByRole('textbox', { name: '继续对话', exact: true }) })
const homeComposer = (p: Page): Locator => p.locator('.work-composer-wrap').filter({ has: p.getByRole('textbox', { name: '任务目标', exact: true }) })

async function startProjectSession(page: Page, path: string, register: boolean): Promise<void> {
  await page.getByRole('complementary', { name: '应用导航' }).getByTitle('项目', { exact: true }).click()
  const projects = page.getByRole('region', { name: '项目', exact: true })
  if (register) {
    await projects.getByRole('button', { name: '添加工作区', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '添加工作区', exact: true })
    await dialog.getByRole('textbox', { name: '远端工作区路径', exact: true }).fill(path)
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  await projects.getByRole('listbox', { name: '项目列表' }).getByTitle(path, { exact: true }).click()
  await projects.getByRole('button', { name: '新建会话', exact: true }).click()
  await expect(composer(page).getByRole('button', { name: `当前工作区：${path}`, exact: true })).toBeVisible()
}

async function startScratchSession(page: Page, intro: string): Promise<void> {
  await page.getByRole('complementary', { name: '应用导航' }).locator('.work-new-task').click()
  const box = homeComposer(page)
  const input = box.getByRole('textbox', { name: '任务目标', exact: true })
  await expect(input).toBeVisible()
  await input.fill(intro)
  await box.getByRole('button', { name: '开始任务', exact: true }).click()
  await expect(composer(page).getByRole('textbox', { name: '继续对话', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '协作对话', exact: true })).toContainText(replyText)
}

async function openLibrary(page: Page): Promise<Locator> {
  await expect(composer(page).getByRole('button', { name: '项目素材库', exact: true })).toHaveCount(0)
  const button = board(page).getByTestId('open-canvas-materials')
  if (!(await button.isVisible())) await showCanvas(page)
  await expect(button).toBeVisible()
  await button.click()
  const dialog = library(page)
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('select')).toHaveCount(0)
  return dialog
}

// This is deliberately an opaque, two-colour swatch, not a transparent pixel/dummy URI.
// Probe both halves of the displayed image; allow lossy thumbnail encoding, not a placeholder.
async function expectSwatch(surface: Locator, reversed = false): Promise<void> {
  await expect.poll(() => surface.locator('img:visible').evaluateAll((nodes, reversed) => nodes.some(node => {
    if (!(node instanceof HTMLImageElement) || !node.complete || !node.naturalWidth) return false
    const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 1
    const ctx = canvas.getContext('2d'); if (!ctx) return false
    ctx.drawImage(node, 0, 0, 2, 1)
    const d = ctx.getImageData(0, 0, 2, 1).data, blue = reversed ? 4 : 0, orange = 4 - blue
    return d[blue + 2] - d[blue] > 95 && d[orange] - d[orange + 2] > 95 && d[3] === 255 && d[7] === 255
  }), reversed), { message: 'The selected reference must render the pixels of the chosen local PNG' }).toBe(true)
}

async function makeSwatches(page: Page): Promise<Buffer[]> {
  const pngs = await page.evaluate(() => [false, true].map(reverse => {
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 20
    const ctx = canvas.getContext('2d'); if (!ctx) throw Error('No raster context for PNG fixture')
    const colors = ['#196bbd', '#ec642a']; if (reverse) colors.reverse()
    colors.forEach((color, i) => { ctx.fillStyle = color; ctx.fillRect(i * 16, 0, 16, 20) })
    return canvas.toDataURL('image/png').split(',')[1]
  }))
  return pngs.map(png => Buffer.from(png, 'base64'))
}

async function saveImage(dialog: Locator, name: string, imagePaths: string | string[]): Promise<void> {
  await dialog.getByLabel(/^素材名称/).fill(name)
  await dialog.getByLabel('参考图', { exact: true }).setInputFiles(imagePaths)
  await expect(dialog.locator('[data-material-primary="true"]')).toBeVisible()
  await dialog.getByRole('button', { name: '保存素材', exact: true }).click()
  await expect(dialog.getByRole('heading', { name, exact: true })).toBeVisible()
}

async function createCard(dialog: Locator, name: string, kind: '角色' | '场景' | '道具' | '产品' | '风格' | '其他', imagePaths: string | string[]): Promise<void> {
  await dialog.getByRole('button', { name: '新建素材', exact: true }).click()
  await expect(dialog.locator('select')).toHaveCount(0)
  const type = dialog.getByRole('button', { name: '素材类型', exact: true })
  await type.click()
  await expect(type).toHaveAttribute('aria-expanded', 'true')
  const menuId = await type.getAttribute('aria-controls')
  expect(menuId).toBeTruthy()
  const menu = dialog.page().locator(`[id="${menuId}"]`)
  await expect(menu.getByRole('menuitem')).toHaveText(['角色', '场景', '道具', '产品', '风格', '其他'])
  await menu.getByRole('menuitem').filter({ has: dialog.page().getByText(kind, { exact: true }) }).click()
  await expect(type).toHaveText(kind)
  await saveImage(dialog, name, imagePaths)
}

test('项目素材库：6类分类器、精简表单、单主图与备用图切换、默认临时工作区共享与项目隔离、改版不替换已发送的图', async () => {
  test.setTimeout(240_000)
  mkdirSync(area, { recursive: true })
  const dir = mkdtempSync(join(area, 'run-')), profile = join(dir, 'profile')
  const engine = materialEngine(), problems: string[] = []
  let app: ElectronApplication | undefined
  try {
    await initializeImageProfile(dir)
    const { origin, env } = await engine.start()
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin,
      remoteWorkspaceRoot: '', autoStartEngine: true, lastModelId: resourceModel, lastSessionId: '', lastFolder: '', thinkingMode: 'off' }))
    app = await launchBackgroundDesktop(root, entry, profile, { ...isolatedEnv(dir, 'file'), ...env })
    const page = await app.firstWindow()
    page.on('pageerror', error => problems.push(error.message)); page.on('crash', () => problems.push('Renderer crashed'))
    await page.setViewportSize({ width: 1360, height: 920 })
    await expect.poll(() => page.evaluate(() => window.aether.engine.getSnapshot()), { timeout: 90_000 })
      .toMatchObject({ phase: 'ready', mode: 'remote', baseUrl: origin, accountId: expect.any(String) })
    const [blueLeft, orangeLeft] = await makeSwatches(page)
    const imagePath = join(dir, original), otherImage = join(dir, 'other.png')
    writeFileSync(imagePath, blueLeft); writeFileSync(otherImage, orangeLeft)

    // Home composer must not expose the material library button or @ material picker before entering a session.
    const homeInput = homeComposer(page).getByRole('textbox', { name: '任务目标', exact: true })
    await expect(homeInput).toBeVisible()
    await expect(homeComposer(page).getByRole('button', { name: '项目素材库', exact: true })).toHaveCount(0)
    await homeInput.click()
    await page.keyboard.type('@')
    await expect(page.getByRole('group', { name: '项目素材', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await homeInput.fill('')

    const newSession = async (path: string, register: boolean): Promise<string> => {
      const before = new Set(engine.bindings.keys())
      await startProjectSession(page, path, register)
      const created = [...engine.bindings].filter(([id, bound]) => !before.has(id) && bound === path).map(([id]) => id)
      expect(created, 'The picker must establish exactly one new engine-owned session in the chosen root').toHaveLength(1)
      return created[0]
    }
    const author = await newSession(projectA, true)
    let dialog = await openLibrary(page)
    // Verify swapped columns (main area on left, list sidebar on right) and fixed dialog height across states.
    const emptyBox = await dialog.boundingBox()
    const mainBox = await dialog.locator('.material-main').boundingBox()
    const listBox = await dialog.getByRole('complementary', { name: '项目素材列表' }).boundingBox()
    expect(emptyBox && mainBox && listBox).toBeTruthy()
    expect(mainBox!.x).toBeLessThan(listBox!.x)
    await dialog.getByRole('button', { name: '新建素材', exact: true }).click()
    const editorBox = await dialog.boundingBox()
    expect(editorBox).toBeTruthy()
    expect(Math.abs(editorBox!.height - emptyBox!.height)).toBeLessThanOrEqual(2)
    await dialog.getByRole('button', { name: '取消编辑', exact: true }).click()
    // Create hero with primary image (blueLeft) + alternate image (orangeLeft).
    await createCard(dialog, hero, '角色', [imagePath, otherImage])
    const detailBox = await dialog.boundingBox()
    expect(detailBox).toBeTruthy()
    expect(Math.abs(detailBox!.height - emptyBox!.height)).toBeLessThanOrEqual(2)
    await expectSwatch(dialog.locator('[data-material-primary="true"]'))
    // Verify 6-kind classifier tabs in the sidebar.
    const classifier = dialog.getByRole('group', { name: '素材类型分类器', exact: true })
    await expect(classifier.getByRole('button')).toHaveCount(7)
    await classifier.locator('[data-material-kind="object"]').click()
    await expect(dialog).toContainText('「道具」分类暂无素材')
    await classifier.locator('[data-material-kind="character"]').click()
    await expect(dialog).toContainText(hero)
    await classifier.getByRole('button', { name: /^全部/ }).click()
    expect(engine.chats).toHaveLength(0)

    // A fresh renderer has no catalogue, thumbnail or File object left in memory.
    await page.reload()
    dialog = await openLibrary(page)
    await expect(dialog).toContainText(hero)
    await expectSwatch(dialog.locator('[data-material-primary="true"]'))
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden()

    const foreign = await newSession(projectB, true)
    dialog = await openLibrary(page)
    // A positive control in B prevents an unfinished or unauthorized blank dialog from
    // satisfying the negative assertion. A and B even have the same displayed folder name.
    await createCard(dialog, '法杖', '道具', otherImage)
    await expect(dialog).not.toContainText(hero)
    await expectSwatch(dialog.locator('[data-material-primary="true"]'), true)
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden()

    // Default temporary workspace sessions share an isolated default library.
    await startScratchSession(page, '默认临时会话一')
    dialog = await openLibrary(page)
    await expect(dialog).toContainText('默认素材库（临时工作区共享）')
    await expect(dialog).not.toContainText(hero)
    await expect(dialog).not.toContainText('法杖')
    await createCard(dialog, defaultHero, '产品', imagePath)
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden()

    await startScratchSession(page, '默认临时会话二')
    dialog = await openLibrary(page)
    await expect(dialog).toContainText('默认素材库（临时工作区共享）')
    await expect(dialog).toContainText(defaultHero)
    await expect(dialog).not.toContainText(hero)
    await dialog.getByRole('complementary', { name: '项目素材列表' }).getByRole('button', { name: new RegExp(defaultHero) }).click()
    await dialog.getByRole('button', { name: '加入本轮', exact: true }).click()
    await expect(dialog).toBeHidden()
    const scratchBox = composer(page)
    await scratchBox.getByRole('textbox', { name: '继续对话', exact: true }).fill('使用默认素材库参考图。')
    const chatsBeforeScratch = engine.chats.length
    await scratchBox.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => engine.chats.length).toBe(chatsBeforeScratch + 1)
    const scratchChat = engine.chats[engine.chats.length - 1]
    expect(String(scratchChat.message)).toContain(`图1=${defaultHero}`)
    expect(engine.uploads.some(file => file.sessionId === scratchChat.sessionId && file.bytes.equals(blueLeft))).toBe(true)

    const reader = await newSession(projectA, false)
    expect(new Set([author, reader, foreign]).size).toBe(3)
    const box = composer(page)
    await box.getByRole('textbox', { name: '继续对话', exact: true }).fill(prompt)
    dialog = await openLibrary(page)
    await expect(dialog).toContainText(hero); await expect(dialog).not.toContainText('法杖'); await expect(dialog).not.toContainText(defaultHero)
    await dialog.getByRole('complementary', { name: '项目素材列表' }).getByRole('button', { name: /主角/ }).click()
    await dialog.getByRole('button', { name: '加入本轮', exact: true }).click()
    await expect(dialog).toBeHidden()
    const selection = box.getByLabel('本轮项目素材', { exact: true })
    await expect(selection).toContainText(hero)
    await expect(selection).toContainText('v1')
    await expect(selection).toContainText('图1')
    await expectSwatch(box)
    const chatsBeforeProject = engine.chats.length
    await box.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => engine.chats.length).toBe(chatsBeforeProject + 1)
    const uploaded = engine.uploads.filter(file => file.sessionId === reader)
    expect(uploaded).toHaveLength(1)
    expect(uploaded[0].root).toBe(projectA); expect(uploaded[0].bytes.equals(blueLeft)).toBe(true)
    const projectChat = engine.chats[engine.chats.length - 1]
    expect(projectChat).toMatchObject({ sessionId: reader, message: expect.stringContaining(prompt), attachments: [
      { name: uploaded[0].path, type: 'image/png', referenceLabel: '图1', size: blueLeft.length }
    ] })
    const bindingLines = String(projectChat.message).split(/\r?\n/u).filter(line => line.includes(hero))
    expect(bindingLines, 'The model-facing material binding must name the image number actually submitted')
      .toContainEqual(expect.stringContaining('图1'))
    const conversation = page.getByRole('region', { name: '协作对话', exact: true })
    await expect(conversation).toContainText(replyText)

    // Switch the alternate image (orangeLeft) to primary right from details, creating v2.
    dialog = await openLibrary(page)
    const details = dialog.getByRole('article')
    await details.getByRole('button', { name: /将备用图 1 设为主图/ }).click()
    await expect(details).toContainText('v2')
    await expectSwatch(details.locator('[data-material-primary="true"]'), true)

    // Also verify editing & renaming produces v3 without altering the sent historical turn.
    const revised = '改版角色'
    await dialog.getByRole('button', { name: '编辑素材', exact: true }).click()
    await dialog.getByLabel(/^素材名称/).fill(revised)
    await dialog.getByRole('button', { name: '保存素材', exact: true }).click()
    await expect(details).toContainText('v3')
    await expect(dialog.getByRole('heading', { name: revised, exact: true })).toBeVisible()
    await expectSwatch(details.locator('[data-material-primary="true"]'), true)
    await page.keyboard.press('Escape'); await expect(dialog).toBeHidden()

    await page.reload()
    const sent = conversation.getByRole('article', { name: '用户消息', exact: true }).filter({ hasText: prompt })
    await expect(sent).toBeVisible()
    await expectSwatch(sent)
    await expect(sent).not.toContainText(revised)
    expect(engine.chats).toHaveLength(chatsBeforeProject + 1)
    expect(engine.uploads.filter(file => file.sessionId === reader)).toHaveLength(1)
    expect(engine.errors).toEqual([]); expect(problems).toEqual([])
  } finally {
    try { await app?.close() } finally {
      try { await engine.close() } finally { removeFixture(dir, area) }
    }
  }
})
