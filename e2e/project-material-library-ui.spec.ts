/** Real Electron: two bound workspaces exchange image references without sharing
 * drafts, then a temporary session reuses those materials. The remote HTTP engine
 * is substituted; only the upgrade case seeds a card in the old IndexedDB format. */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root } from './fixtures/embedded-gateway'
import { initializeImageProfile, removeFixture } from './fixtures/work-image-session'
import { resourceModel } from './fixtures/resource-settings'
import { materialEngine, projectA, projectB, replyText } from './fixtures/project-material-library'
import { board, showCanvas } from './fixtures/work-ai-canvas'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { materialNameKey, materialScopeKey, type MaterialCard } from '../src/shared/project-material-contract'

const area = join(root, '.e2e-tmp', 'project-material-library')
const building = '建筑', hero = '主角', oldName = '旧建筑', copiedName = '共享街景'
const original = 'pose-front.png', prompt = '请核对本轮参考图的造型。'
const library = (p: Page): Locator => p.getByRole('dialog', { name: '共享素材库', exact: true })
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
  await expect(composer(page).getByRole('button', { name: '共享素材库', exact: true })).toHaveCount(0)
  const button = board(page).getByTestId('open-canvas-materials')
  if (!(await button.isVisible())) await showCanvas(page)
  await expect(button).toBeVisible()
  await button.click()
  const dialog = library(page)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: '新建素材', exact: true })).toBeVisible()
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

async function saveImage(dialog: Locator, name: string, imagePaths: string | string[], labels: readonly string[] = []): Promise<void> {
  await dialog.getByLabel(/^素材名称/).fill(name)
  const tagInput = dialog.getByLabel(/^自定义标签/)
  for (const label of labels) {
    await tagInput.fill(label)
    const suggestion = dialog.getByRole('group', { name: '已有标签建议', exact: true })
      .getByRole('button', { name: label, exact: true })
    if (await suggestion.count()) await suggestion.click()
    else await dialog.getByRole('button', { name: '添加标签', exact: true }).click()
  }
  await expect(dialog.getByRole('group', { name: '已选标签' })).toHaveCount(labels.length ? 1 : 0)
  await dialog.getByLabel('参考图', { exact: true }).setInputFiles(imagePaths)
  await expect(dialog.locator('[data-material-primary="true"]')).toBeVisible()
  await dialog.getByRole('button', { name: '保存素材', exact: true }).click()
  await expect(dialog.getByRole('heading', { name, exact: true })).toBeVisible()
}

async function createCard(dialog: Locator, name: string, kind: '角色' | '场景' | '道具' | '产品' | '风格' | '其他', imagePaths: string | string[], labels: readonly string[] = []): Promise<void> {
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
  await saveImage(dialog, name, imagePaths, labels)
}

async function seedLegacyCard(page: Page, project: string, bytes: Buffer): Promise<void> {
  const key = materialScopeKey(engineStorageKey(await page.evaluate(() => window.aether.engine.getSnapshot())), project)
  const image = { id: randomUUID(), name: 'old-building.png', mime: 'image/png', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), label: '旧版正面' }
  const card: MaterialCard = { id: randomUUID(), version: 1, kind: 'scene', name: oldName, aliases: ['古城'],
    description: '旧项目保存的街景。', details: '', images: [image], defaultImageId: image.id, archived: false }
  await page.evaluate(({ key, card, nameKeys, base64 }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('aether-project-materials', 1)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result, media = card.images[0]
      const tx = db.transaction(['heads', 'versions', 'names', 'media', 'bytes'], 'readwrite')
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
      const row = { project: key, card }
      tx.objectStore('heads').add(row)
      tx.objectStore('versions').add(row)
      for (const name of nameKeys) tx.objectStore('names').add({ project: key, name, owner: card.id })
      tx.objectStore('media').add({ project: key, media })
      const blob = new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], { type: media.mime })
      tx.objectStore('bytes').add(blob, [key, media.sha256])
    }
  }), { key, card, nameKeys: [card.name, ...card.aliases].map(materialNameKey), base64: bytes.toString('base64') })
}

const materialOption = (page: Page, name: string): Locator => page.getByRole('group', { name: '素材库', exact: true })
  .getByRole('option').filter({ has: page.getByText(name, { exact: true }) })

async function selectLibraryCard(dialog: Locator, name: string): Promise<void> {
  await dialog.getByRole('complementary', { name: '素材列表', exact: true }).getByRole('button')
    .filter({ has: dialog.page().getByText(name, { exact: true }) }).click()
}

async function sendAndExpect(page: Page, engine: ReturnType<typeof materialEngine>, sessionId: string, workspace: string,
  text: string, materials: readonly { name: string; bytes: Buffer }[]): Promise<void> {
  const before = engine.chats.length
  await composer(page).getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => engine.chats.length).toBe(before + 1)
  const uploads = engine.uploads.filter(upload => upload.sessionId === sessionId)
  expect(uploads).toHaveLength(materials.length)
  const attachments = materials.map(({ bytes }, index) => {
    const upload = uploads[index]
    expect(upload.root).toBe(workspace)
    expect(upload.bytes).toEqual(bytes)
    return { name: upload.path, type: 'image/png', referenceLabel: `图${index + 1}`, size: bytes.length }
  })
  const chat = engine.chats[before]
  expect(chat).toMatchObject({ sessionId, message: expect.stringContaining(text), attachments })
  materials.forEach(({ name }, index) => expect(String(chat.message)).toContain(`图${index + 1}=${name}`))
  await expect(page.getByRole('region', { name: '协作对话', exact: true })).toContainText(replyText)
}

test('共享素材库：不同工作区双向引用，草稿隔离，旧卡手动复制，临时会话可用且历史不随改版', async () => {
  test.setTimeout(300_000)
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
    app.process().once('exit', (code, signal) => console.error(`[material-library] Electron exited: code=${code} signal=${signal}`))
    app.process().once('error', error => console.error(`[material-library] Electron process error: ${error.message}`))
    const page = await app.firstWindow()
    page.on('pageerror', error => problems.push(error.message)); page.on('crash', () => problems.push('Renderer crashed'))
    await page.setViewportSize({ width: 1360, height: 920 })
    await expect.poll(() => page.evaluate(() => window.aether.engine.getSnapshot()), { timeout: 90_000 })
      .toMatchObject({ phase: 'ready', mode: 'remote', baseUrl: origin, accountId: expect.any(String) })
    const [blueLeft, orangeLeft] = await makeSwatches(page)
    const imagePath = join(dir, original), otherImage = join(dir, 'other.png')
    writeFileSync(imagePath, blueLeft); writeFileSync(otherImage, orangeLeft)

    const homeInput = homeComposer(page).getByRole('textbox', { name: '任务目标', exact: true })
    await expect(homeInput).toBeVisible()
    await expect(homeComposer(page).getByRole('button', { name: '共享素材库', exact: true })).toHaveCount(0)
    await homeInput.click()
    await page.keyboard.type('@')
    await expect(page.getByRole('group', { name: '素材库', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await homeInput.fill('')

    const newSession = async (path: string): Promise<string> => {
      const before = new Set(engine.bindings.keys())
      await startProjectSession(page, path, true)
      const created = [...engine.bindings].filter(([id, bound]) => !before.has(id) && bound === path).map(([id]) => id)
      expect(created, 'The picker must establish exactly one new engine-owned session in the chosen root').toHaveLength(1)
      return created[0]
    }
    const author = await newSession(projectA)
    const box = composer(page)
    const input = box.getByRole('textbox', { name: '继续对话', exact: true })
    const selection = box.getByLabel('本轮素材', { exact: true })
    const close = async (dialog: Locator): Promise<void> => {
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    }
    const typeMention = async (text: string, keyword: string): Promise<void> => {
      await input.fill(text)
      await input.focus()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText(`${text ? ' ' : ''}@${keyword}`)
    }
    let dialog = await openLibrary(page)
    const emptyBox = await dialog.boundingBox()
    const mainBox = await dialog.locator('.material-main').boundingBox()
    const listBox = await dialog.getByRole('complementary', { name: '素材列表', exact: true }).boundingBox()
    expect(emptyBox && mainBox && listBox).toBeTruthy()
    expect(mainBox!.x).toBeLessThan(listBox!.x)
    await dialog.getByRole('button', { name: '新建素材', exact: true }).click()
    const editorBox = await dialog.boundingBox()
    expect(editorBox).toBeTruthy()
    expect(Math.abs(editorBox!.height - emptyBox!.height)).toBeLessThanOrEqual(2)
    await dialog.getByRole('button', { name: '取消编辑', exact: true }).click()
    await createCard(dialog, building, '场景', [imagePath, otherImage], ['夜景', '中式'])
    const detailBox = await dialog.boundingBox()
    expect(detailBox).toBeTruthy()
    expect(Math.abs(detailBox!.height - emptyBox!.height)).toBeLessThanOrEqual(2)
    await expectSwatch(dialog.locator('[data-material-primary="true"]'))
    const classifier = dialog.getByRole('group', { name: '素材类型分类器', exact: true })
    await expect(classifier.getByRole('button')).toHaveCount(7)
    await classifier.locator('[data-material-kind="object"]').click()
    await expect(dialog).toContainText('「道具」分类暂无素材')
    await classifier.locator('[data-material-kind="scene"]').click()
    await expect(dialog).toContainText(building)
    const tagFilter = dialog.getByRole('group', { name: '素材标签筛选', exact: true })
    await tagFilter.getByRole('button', { name: '中式', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: building, exact: true })).toBeVisible()
    await tagFilter.getByRole('button', { name: '夜景', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: building, exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '未打标签', exact: true }).click()
    await expect(dialog.getByText('没有匹配的素材', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '清除标签筛选', exact: true }).click()
    await dialog.getByRole('searchbox', { name: '搜索素材', exact: true }).fill('不存在的建筑')
    await expect(dialog.getByText('没有匹配的素材', { exact: true })).toBeVisible()
    await dialog.getByRole('searchbox', { name: '搜索素材', exact: true }).fill('')
    await typeMention('', '中式')
    await expect(materialOption(page, building)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await typeMention('', building)
    await expect(materialOption(page, building)).toHaveAttribute('data-material-library', 'shared')
    await page.keyboard.press('Escape')
    expect(engine.chats).toHaveLength(0)

    // Reopen after reload, so the shared card must come from persisted bytes.
    await page.reload()
    dialog = await openLibrary(page)
    await expect(dialog).toContainText(building)
    await expectSwatch(dialog.locator('[data-material-primary="true"]'))
    await close(dialog)
    await seedLegacyCard(page, projectA, orangeLeft)
    await typeMention('', '古城')
    await expect(materialOption(page, oldName)).toHaveAttribute('data-material-library', 'legacy')
    await page.keyboard.press('Escape')
    await input.fill(prompt)
    dialog = await openLibrary(page)
    await dialog.getByRole('button', { name: '加入本轮', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(selection).toContainText(`${building} · v1 · 预计图1`)
    await expectSwatch(box)

    const foreign = await newSession(projectB)
    expect(foreign).not.toBe(author)
    await expect(input).toBeEmpty()
    await expect(selection).toHaveCount(0)
    expect(engine.uploads.map(upload => upload.sessionId)).toEqual([author])
    dialog = await openLibrary(page)
    await expect(dialog.getByRole('heading', { name: building, exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '旧素材（当前工作区）', exact: true }).click()
    await expect(dialog.getByText('还没有素材', { exact: true })).toBeVisible()
    await createCard(dialog, hero, '角色', otherImage, ['中式'])
    await expect(dialog.getByLabel('素材标签', { exact: true })).toContainText('中式')
    await expect(dialog.getByRole('button', { name: '旧素材（当前工作区）', exact: true })).toHaveAttribute('aria-pressed', 'false')
    await expect(dialog.getByRole('button', { name: '共享素材', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expectSwatch(dialog.locator('[data-material-primary="true"]'), true)
    await close(dialog)

    const foreignPrompt = '请根据建筑参考图设计这个场景。'
    await typeMention(foreignPrompt, building)
    await expect(materialOption(page, building)).toHaveAttribute('data-material-library', 'shared')
    await expect(materialOption(page, oldName)).toHaveCount(0)
    await materialOption(page, building).click()
    await expect(selection).toContainText(`${building} · v1 · 预计图1`)
    await sendAndExpect(page, engine, foreign, projectB, foreignPrompt, [{ name: building, bytes: blueLeft }])

    const history = page.getByRole('region', { name: '会话历史', exact: true })
    await history.getByRole('tab', { name: '最近', exact: true }).click()
    await history.locator(`.work-sidebar__task-row[data-task-id="${author}"] .work-sidebar__task`).click()
    await expect(box.getByRole('button', { name: `当前工作区：${projectA}`, exact: true })).toBeVisible()
    await expect(input).toHaveText(prompt)
    await expect(selection).toContainText(`${building} · v1 · 预计图1`)
    await expectSwatch(box)

    dialog = await openLibrary(page)
    await dialog.getByRole('button', { name: '旧素材（当前工作区）', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: oldName, exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '复制到共享库', exact: true }).click()
    const copy = page.getByRole('dialog', { name: '复制到共享库', exact: true })
    await copy.getByRole('textbox', { name: '副本名称', exact: true }).fill(copiedName)
    await copy.getByRole('button', { name: '确认复制', exact: true }).click()
    await expect(copy).toBeHidden()
    await expect(dialog.getByRole('heading', { name: copiedName, exact: true })).toBeVisible()
    await expectSwatch(dialog.locator('[data-material-primary="true"]'), true)
    await dialog.getByRole('button', { name: '旧素材（当前工作区）', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: oldName, exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '共享素材', exact: true }).click()
    const copiedTags = dialog.getByRole('group', { name: '素材标签筛选', exact: true })
    await copiedTags.getByRole('button', { name: '中式', exact: true }).click()
    await copiedTags.getByRole('button', { name: '夜景', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: copiedName, exact: true })).toHaveCount(0)
    await copiedTags.getByRole('button', { name: '中式', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: copiedName, exact: true })).toHaveCount(0)
    await copiedTags.getByRole('button', { name: '清除标签筛选', exact: true }).click()
    await copiedTags.getByRole('button', { name: '未打标签', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: copiedName, exact: true })).toBeVisible()
    await copiedTags.getByRole('button', { name: '清除标签筛选', exact: true }).click()
    await selectLibraryCard(dialog, hero)
    await dialog.getByRole('button', { name: '加入本轮', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(selection).toContainText(`${hero} · v1 · 预计图2`)
    await sendAndExpect(page, engine, author, projectA, prompt, [{ name: building, bytes: blueLeft }, { name: hero, bytes: orangeLeft }])

    dialog = await openLibrary(page)
    await selectLibraryCard(dialog, building)
    const details = dialog.getByRole('article')
    await details.getByRole('button', { name: /将备用图 1 设为主图/ }).click()
    await expect(details).toContainText('v2')
    await expectSwatch(details.locator('[data-material-primary="true"]'), true)
    const revised = '改版建筑'
    await dialog.getByRole('button', { name: '编辑素材', exact: true }).click()
    await dialog.getByLabel(/^素材名称/).fill(revised)
    await dialog.getByRole('button', { name: '保存素材', exact: true }).click()
    await expect(details).toContainText('v3')
    await expect(dialog.getByRole('heading', { name: revised, exact: true })).toBeVisible()
    await close(dialog)
    await page.reload()
    const sent = page.getByRole('region', { name: '协作对话', exact: true })
      .getByRole('article', { name: '用户消息', exact: true }).filter({ hasText: prompt })
    await expect(sent).toBeVisible()
    await expectSwatch(sent)
    await expect(sent).not.toContainText(revised)

    await startScratchSession(page, '临时会话：测试共享素材')
    const scratch = engine.chats.at(-1)?.sessionId
    expect(typeof scratch).toBe('string')
    dialog = await openLibrary(page)
    await expect(dialog).toContainText(hero)
    await expect(dialog).toContainText(copiedName)
    await expect(dialog.getByRole('button', { name: '旧素材（临时工作区）', exact: true })).toBeVisible()
    await close(dialog)
    const scratchPrompt = '使用共享库里的旧街景副本。'
    await typeMention(scratchPrompt, '古城')
    await expect(materialOption(page, copiedName)).toHaveAttribute('data-material-library', 'shared')
    await materialOption(page, copiedName).click()
    await expect(selection).toContainText(`${copiedName} · v1 · 预计图1`)
    await sendAndExpect(page, engine, String(scratch), `/fixture/scratch/${scratch}`, scratchPrompt, [{ name: copiedName, bytes: orangeLeft }])
    expect(engine.chats).toHaveLength(4)
    expect(engine.errors).toEqual([]); expect(problems).toEqual([])
  } finally {
    const diagnostics = test.info().outputPath('native-diagnostics')
    mkdirSync(diagnostics, { recursive: true })
    const journal = join(profile, 'logs', 'native-processes.jsonl')
    if (existsSync(journal)) copyFileSync(journal, join(diagnostics, 'native-processes.jsonl'))
    const crashes = join(profile, 'Crashpad', 'reports')
    if (existsSync(crashes)) for (const file of readdirSync(crashes)) copyFileSync(join(crashes, file), join(diagnostics, file))
    try { await app?.close() } finally {
      try { await engine.close() } finally { removeFixture(dir, area) }
    }
  }
})
