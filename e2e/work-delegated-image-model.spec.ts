/** Work acceptance with an isolated real desktop/engine. The only simulated components are the two network providers. */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { engine, entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import {
  api,
  inside,
  removeFixture,
  work,
  picker,
  input,
  imageCard,
  initializeImageProfile,
  send,
  nextRun,
  decoded,
  checkFile,
  imageResults
} from './fixtures/work-image-session'

import { board, nodeId, showCanvas, tiles } from './fixtures/work-ai-canvas'
import { chatModel, digest, imageModel, prompts, providers } from './fixtures/delegated-image-provider'
import type { FinalResult } from '../src/shared/final-result'
const caseRoot = join(root, '.e2e-tmp', 'active-image-model')

const choice = (row: Locator): Locator => row.getByRole('button', { name: /默认.*模型/ })
const gatewayRow = (settings: Locator, key: string): Locator =>
  settings.getByRole('group', { name: `网关模型 ${imageModel}（${key}）`, exact: true })
async function seed(
  page: Page,
  chat: string,
  images: string,
  keys: { chat: string; studio: string; alternate: string }
): Promise<void> {
  const saved = await api<{ id: string }>(page, '/models', 'POST', {
    provider: 'openai',
    modelId: chatModel,
    apiFormat: 'openai',
    modelKind: 'chat',
    baseUrl: chat,
    apiKey: keys.chat,
    capabilityOverrides: { toolCalling: true, vision: false }
  })
  await api(page, '/models/' + saved.id, 'PUT', { isEnabled: true })
  await api(page, '/model-gateways/import', 'POST', {
    document: {
      kind: 'aether-model-gateways',
      schemaVersion: 1,
      gateways: ['alternate', 'studio'].map((key) => ({
        key,
        name: key,
        baseUrl: images + '/' + key + '/v1',
        apiFormat: 'openai-responses',
        allowInsecureHttp: true,
        auth: { type: 'bearer' },
        models: [{ modelId: imageModel, modelKind: 'image' }]
      }))
    },
    credentials: { alternate: { apiKey: keys.alternate }, studio: { apiKey: keys.studio } }
  })
}
async function dragBlankCanvas(p: Page): Promise<void> {
  const surface = board(p).getByTestId('ai-canvas-viewport'),
    world = surface.locator('.session-canvas__world')
  const camera = (): Promise<{ x: number; y: number; scale: number }> =>
    world.evaluate((el) => {
      const t = new DOMMatrixReadOnly(getComputedStyle(el).transform)
      return { x: t.e, y: t.f, scale: t.a }
    })
  const layout = (): Promise<number[][]> =>
    world.locator('[data-canvas-node], [data-canvas-edge]').evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect()
        return [r.left, r.top, r.width, r.height]
      })
    )
  const from = await surface.evaluate((el) => {
    const r = el.getBoundingClientRect(),
      boxes = Array.from(
        el
          .closest('[aria-label="AI 画布"]')!
          .querySelectorAll('[data-canvas-node], button, [role="toolbar"],output')
      ).map((item) => item.getBoundingClientRect())
    for (let row = 1; row < 12; ++row)
      for (let col = 1; col < 12; ++col) {
        const x = r.left + (r.width * col) / 12,
          y = r.top + (r.height * row) / 12
        if (
          x + 31 < r.right &&
          y + 25 < r.bottom &&
          !boxes.some(
            (b) => x >= b.left - 4 && x <= b.right + 4 && y >= b.top - 4 && y <= b.bottom + 4
          )
        )
          return { x, y }
      }
    throw Error('No unoccupied point on the visible board')
  })
  const prev = await camera(),
    before = await layout()
  expect(before).toHaveLength(7)
  await p.mouse.move(from.x, from.y)
  await p.mouse.down()
  try {
    await p.mouse.move(from.x + 30, from.y + 24, { steps: 7 })
  } finally {
    await p.mouse.up()
  }
  await expect.poll(async () => Math.round((await camera()).x - prev.x)).toBe(30)
  await expect.poll(async () => Math.round((await camera()).y - prev.y)).toBe(24)
  expect((await camera()).scale).toBe(prev.scale)
  const after = await layout()
  expect(after).toHaveLength(7)
  for (const [i, r] of after.entries()) {
    expect(Math.round(r[0] - before[i][0])).toBe(30)
    expect(Math.round(r[1] - before[i][1])).toBe(24)
    expect(Math.abs(r[2] - before[i][2])).toBeLessThan(1)
  }
  await board(p).getByRole('button', { name: '适应全部', exact: true }).click()
}
test('Work：纯文字模型委托出图、编辑和混图，画布与历史保留原图，文字连接不接收像素', async () => {
  const info = test.info()
  const explicitBase = process.env.AETHER_E2E_CANVAS_BASE_CONFLICT === '1'
  test.setTimeout(240_000)

  expect(
    existsSync(engine) && existsSync(entry),
    'build both repositories before this real Electron test'
  ).toBe(true)
  const fixtures = join(caseRoot, 'fixtures')
  mkdirSync(fixtures, { recursive: true })
  const fixture = mkdtempSync(join(fixtures, 'run-'))
  const evidence = inside(caseRoot, resolve(info.outputDir))
    ? info.outputDir
    : join(caseRoot, 'evidence', basename(fixture))
  mkdirSync(evidence, { recursive: true })
  const upstream = await providers({ reuseUsesLastImage: explicitBase })
  let app: ElectronApplication | undefined,
    page: Page | undefined,
    stage = '隔离引擎启动'
  const start = async (): Promise<Page> => {
    app = await launchBackgroundDesktop(
      root,
      entry,
      join(fixture, 'profile'),
      isolatedEnv(fixture, 'sqlite')
    )
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 930 })
    await expect
      .poll(
        () =>
          page!.evaluate(async () => {
            const s = await window.aether?.engine.getSnapshot()
            return s?.phase === 'ready' && s.mode === 'embedded' && !!s.pid && !s.adopted
          }),
        { timeout: 90_000 }
      )
      .toBe(true)
    return page
  }
  try {
    await initializeImageProfile(fixture)
    const p = await start()
    if (explicitBase) {
      const capabilities = await api<{ imageEditBase?: boolean }>(p, '/model-gateways/capabilities')
      test.skip(capabilities.imageEditBase !== true, '此冲突用例需要配对引擎实现明确底图契约。')
    }
    const settings = await settingsPage(p)
    await seed(p, upstream.chat, upstream.image, upstream.keys)
    const models = await api<
      Array<{ modelId: string; capabilities: { vision: boolean; toolCalling: boolean } }>
    >(p, '/models')
    const textCaps = models.find((model) => model.modelId === chatModel)?.capabilities
    expect(textCaps).toMatchObject({ toolCalling: true, vision: false })
    await settings.getByRole('button', { name: '刷新', exact: true }).click()
    const active = choice(gatewayRow(settings, 'studio')),
      other = choice(gatewayRow(settings, 'alternate'))
    await expect(gatewayRow(settings, 'studio')).toContainText('Images API')
    stage = '已有两条连接时恰一条为默认；手动切换到指定的同名连接'
    await expect(
      settings
        .getByRole('region', { name: '图像生成模型', exact: true })
        .locator('[aria-pressed="true"]')
    ).toHaveCount(1)
    if ((await active.getAttribute('aria-pressed')) !== 'true') await active.click()
    await expect(active).toHaveAttribute('aria-pressed', 'true')
    await expect(other).toHaveAttribute('aria-pressed', 'false')
    await settings.screenshot({ path: join(evidence, '01-active-image-connection.png') })
    expect(upstream.imageCalls).toEqual([])
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    stage = '重启保留所选图像连接；Work 输入框独立选择文字模型'
    await app!.close()
    app = undefined
    const w = await start(),
      reopened = await settingsPage(w)
    await expect(choice(gatewayRow(reopened, 'studio'))).toHaveAttribute('aria-pressed', 'true')
    await expect(choice(gatewayRow(reopened, 'alternate'))).toHaveAttribute('aria-pressed', 'false')
    await reopened.getByRole('button', { name: '关闭', exact: true }).click()
    await picker(w).click()
    const menu = w.getByRole('menu', { name: '使用的模型', exact: true })
    await menu
      .getByRole('group', { name: '对话模型', exact: true })
      .getByRole('menuitem', { name: new RegExp(chatModel) })
      .click()
    await expect(picker(w)).toContainText(chatModel)
    stage = '普通对话模型实际调用所选连接，拿到可打开的原图'
    await send(w, prompts.draw, true)
    const task = work(w).locator('.work-sidebar__task-row[data-selected="true"]')
    await expect(task).toHaveCount(1)
    const session = await task.getAttribute('data-task-id')
    if (!session) throw Error('No new Work session')
    const issues = (): string[] => upstream.errors
    let state = await nextRun(w, session, undefined, issues)
    expect(state.run?.actualModelId).toBe(chatModel)
    const first = await checkFile(w, session, state, 0, upstream.bytes.draw, [], fixture),
      firstItem = first.items[0]
    expect(
      upstream.textCalls.filter((x) => x.action === 'generate_image').map((x) => x.turn)
    ).toEqual(['draw'])
    expect(upstream.imageCalls.map((x) => x.turn)).toEqual(['draw'])
    await expect(picker(w)).toContainText(chatModel)
    await w.screenshot({ path: join(evidence, '02-chat-model-generated-image.png') })
    await imageCard(w, firstItem)
      .getByRole('button', { name: /^查看原图/ })
      .click()
    const viewer = w.getByRole('dialog').filter({ has: w.getByRole('img') })
    await expect(viewer).toBeVisible()
    await expect
      .poll(() => decoded(viewer.getByRole('img').first()))
      .toEqual({ size: [240, 160], pixel: [207, 233, 236, 255] })
    await viewer.screenshot({ path: join(evidence, '03-open-original.png') })
    await viewer.getByRole('button', { name: '关闭', exact: true }).click()
    stage = '同一文字会话继续编辑：上游收到第一张原图的字节'
    await send(w, prompts.edit)
    state = await nextRun(w, session, state.run?.runId, issues)
    const second = await checkFile(
      w,
      session,
      state,
      1,
      upstream.bytes.edit,
      [upstream.bytes.draw],
      fixture
    )
    expect(second.imageInputs?.[0].sourceImage).toEqual({
      runId: first.runId,
      assetId: firstItem.assetId
    })
    stage = '上传瓶子照片并融合：上游收到上一张改图及本轮参考图，提交一次'
    const composer = input(w).locator('xpath=ancestor::*[contains(@class,"input-composer")][1]')
    await composer
      .locator('input[type="file"]')
      .setInputFiles({ name: '瓶子.png', mimeType: 'image/png', buffer: upstream.bytes.bottle })
    await expect(composer.getByRole('img', { name: '瓶子.png', exact: true })).toBeVisible()
    await send(w, prompts.mix)
    state = await nextRun(w, session, state.run?.runId, issues)
    const third = await checkFile(
      w,
      session,
      state,
      2,
      upstream.bytes.mix,
      [upstream.bytes.edit, upstream.bytes.bottle],
      fixture
    )
    expect(third.imageInputs?.[0].sourceImage).toEqual({
      runId: second.runId,
      assetId: second.items[0].assetId
    })
    expect(upstream.imageCalls.map((x) => x.turn)).toEqual(['draw', 'edit', 'mix'])
    expect(
      upstream.textCalls.filter((x) => x.action === 'generate_image').map((x) => x.turn)
    ).toEqual(['draw', 'edit', 'mix'])
    await expect(picker(w)).toContainText(chatModel)
    stage = '画布保留两代父子关系，右键送入草稿不会发出请求或改变主模型'
    const locateOnCanvas = async (result: FinalResult, prompt: string): Promise<void> => {
      // Signal reading intent before revisiting an older turn; live follow otherwise recenters when a thumbnail loads.
      const marker = work(w)
        .getByRole('navigation', { name: '消息导航', exact: true })
        .getByRole('button', { name: `跳转到：${prompt}`, exact: true })
      await marker.click()
      await expect(marker).toHaveAttribute('aria-current', 'true')
      const card = imageCard(w, result.items[0])
      await card.scrollIntoViewIfNeeded()
      await card.hover()
      await card.getByRole('button', { name: '在画布中查看', exact: true }).click()
      await showCanvas(w)
    }
    // Completed turns are already on the board. Opening the tab is sufficient; no manual pins.
    await showCanvas(w)
    await expect(tiles(w, 'image')).toHaveCount(4)
    const graph = board(w).locator('[data-canvas-edge]')
    await expect(graph).toHaveCount(3)
    const ids = await Promise.all(
      [first.items[0], second.items[0], third.items[0], third.imageInputs![1]].map(
        async (value) => {
          const n = board(w).getByRole('group', { name: `图片：${value.name}`, exact: true })
          await expect(n).toBeVisible()
          return n.getAttribute('data-node-id')
        }
      )
    )
    for (const [from, to] of [
      [0, 1],
      [1, 2],
      [3, 2]
    ])
      await expect(
        graph.and(board(w).locator(`[data-from="${ids[from]}"][data-to="${ids[to]}"]`))
      ).toHaveCount(1)
    // Locating either original is navigation only and must not create additional nodes or edges.
    for (const [result, prompt] of [
      [second, prompts.edit],
      [first, prompts.draw]
    ] as const)
      await locateOnCanvas(result, prompt)
    await expect(tiles(w, 'image')).toHaveCount(4)
    await expect(graph).toHaveCount(3)
    for (const id of ids) await expect(board(w).locator(`[data-node-id="${id}"]`)).toHaveCount(1)
    await board(w).getByRole('button', { name: '适应全部', exact: true }).click()
    stage = '画布空白处真实拖动：4 个节点和 3 条线一起平移，缩放不变'
    await dragBlankCanvas(w)
    await board(w).screenshot({ path: join(evidence, '04-image-lineage.png') })
    const draft = '请保留这段未发送的文字。'
    await input(w).fill(draft)
    const callsBefore = upstream.imageCalls.length,
      chatsBefore = upstream.textCalls.filter((x) => x.turn).length
    await board(w)
      .getByRole('group', { name: `图片：${firstItem.name}`, exact: true })
      .click({ button: 'right' })
    await w.getByRole('menuitem', { name: explicitBase ? '设为本轮底图' : '加入会话', exact: true }).click()
    if (explicitBase) await expect(composer.getByText('本轮底图：', { exact: false })).toContainText(firstItem.name)
    await expect(input(w)).toContainText(draft)
    await expect(picker(w)).toContainText(chatModel)
    const attached = composer
      .locator('.attachment-strip__item')
      .filter({ has: w.getByRole('img', { name: firstItem.name, exact: true }) })
    await expect(attached).toBeVisible()
    await w.screenshot({ path: join(evidence, '05-from-canvas-to-draft.png') })
    expect(upstream.imageCalls).toHaveLength(callsBefore)
    expect(upstream.textCalls.filter((x) => x.turn)).toHaveLength(chatsBefore)
    stage = '从画布选中第一张原图，再用行内引用添加上一轮上传的素材'
    await input(w).fill(prompts.reuse + ' 参考 ')
    await input(w).press('End')
    await w.keyboard.type('@')
    const historyImages = w.getByRole('group', { name: '历史图片', exact: true })
    const historyBottle = historyImages.getByRole('option', { name: /瓶子\.png/ })
    await expect(historyBottle).toHaveCount(1)
    await historyBottle.click()
    await expect(historyImages).toHaveCount(0)
    await expect(input(w)).toContainText('图2')
    await work(w).getByRole('button', { name: '发送', exact: true }).click()
    const reuseCalls = (): typeof upstream.imageCalls => upstream.imageCalls.filter(call => call.turn === 'reuse')
    await expect.poll(() => reuseCalls().length, { timeout: 60_000 }).toBe(1)
    expect(reuseCalls()[0], '出图接口应只收到选中的旧原图和历史素材，且顺序不变').toMatchObject({
      inputs: [digest(upstream.bytes.draw), digest(upstream.bytes.bottle)],
      fields: ['image[]', 'image[]']
    })
    state = await nextRun(w, session, state.run?.runId, issues)
    const recalled = await checkFile(
      w,
      session,
      state,
      3,
      upstream.bytes.reuse,
      [upstream.bytes.draw, upstream.bytes.bottle],
      fixture
    )
    expect(recalled.imageInputs?.[0].sourceImage).toEqual({
      runId: first.runId,
      assetId: firstItem.assetId
    })
    expect(recalled.imageInputs?.[1].sourceAttachment?.attachmentId).toBe(
      third.imageInputs?.[1].sourceAttachment?.attachmentId
    )
    expect(recalled.imageInputs?.[1].sourceImage).toBeUndefined()
    expect(
      upstream.textCalls.filter((x) => x.turn === 'reuse' && x.action === 'generate_image')
    ).toHaveLength(1)
    stage = '请求普通文本；即便提到生成图片，也不向出图连接发送请求'
    await send(w, prompts.plain)
    state = await nextRun(w, session, state.run?.runId, issues)
    await expect(work(w).getByRole('article', { name: 'AI 回复' }).last()).toContainText(
      '安静的水边'
    )
    expect(imageResults(state)).toHaveLength(4)
    expect(upstream.imageCalls.map((x) => x.turn)).toEqual(['draw', 'edit', 'mix', 'reuse'])
    await expect(picker(w)).toContainText(chatModel)
    expect(issues()).toEqual([])
    stage = '完整重启后打开原会话：旧底图和两次使用的素材快照保持独立来源，不重发出图'
    await app!.close()
    app = undefined
    const restored = await start()
    const savedRow = work(restored).locator(
      '.work-sidebar__task-row[data-task-id="' + session + '"]'
    )
    await savedRow.locator('.work-sidebar__task').click()
    await showCanvas(restored)
    await board(restored).getByRole('button', { name: '适应全部', exact: true }).click()
    await expect(tiles(restored, 'image')).toHaveCount(6)
    const restoredBoard = board(restored)
    const reuseId = await nodeId(restoredBoard.getByRole('group', {
      name: `图片：${recalled.items[0].name}`, exact: true
    }))
    const bottles = restoredBoard.getByRole('group', { name: '图片：瓶子.png', exact: true })
      .and(restoredBoard.locator('[data-image-role="input"]'))
    await expect(bottles).toHaveCount(2)
    const bottleIds = await bottles.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-node-id')))
    expect(bottleIds).toContain(ids[3])
    const reuseBottleId = bottleIds.find(id => id !== ids[3])
    const expectedEdges = [
      `${ids[0]}>${ids[1]}`, `${ids[1]}>${ids[2]}`, `${ids[3]}>${ids[2]}`,
      `${ids[0]}>${reuseId}`, `${reuseBottleId}>${reuseId}`
    ].sort()
    await expect.poll(() => restoredBoard.locator('[data-canvas-edge]').evaluateAll(links =>
      links.map(edge => `${edge.getAttribute('data-from')}>${edge.getAttribute('data-to')}`).sort()
    )).toEqual(expectedEdges)
    const restoredImages = await Promise.all(
      (await tiles(restored, 'image').all()).map((node) => decoded(node.getByRole('img').first()))
    )
    expect(restoredImages.map((image) => image.pixel.join(',')).sort()).toEqual(
      [
        '207,233,236,255',
        '200,229,197,255',
        '220,207,232,255',
        '248,230,186,255',
        '248,230,186,255',
        '232,207,207,255'
      ].sort()
    )
    await board(restored).screenshot({ path: join(evidence, '06-restored-lineage.png') })
    expect(upstream.imageCalls).toHaveLength(4)
    stage = '手选图像模型时，添加参考图按钮打开文件选择器，一张原图走独立编辑接口'
    await work(restored).getByRole('button', { name: '新任务', exact: true }).click()
    await picker(restored).click()
    await restored
      .getByRole('menu', { name: '使用的模型' })
      .getByRole('group', { name: '图像生成模型', exact: true })
      .getByRole('menuitem', { name: /gateway:studio/ })
      .click()
    const [chooser] = await Promise.all([
      restored.waitForEvent('filechooser'),
      work(restored).getByRole('button', { name: '添加参考图', exact: true }).click()
    ])
    await chooser.setFiles({
      name: '单张瓶子参考.png',
      mimeType: 'image/png',
      buffer: upstream.bytes.bottle
    })
    await expect(
      work(restored).getByRole('img', { name: '单张瓶子参考.png', exact: true })
    ).toBeVisible()
    await input(restored).fill(prompts.direct)
    const directSend = work(restored).getByRole('button', { name: '按参考图生成', exact: true })
    await expect(directSend).toBeEnabled()
    await directSend.click()
    const newTask = work(restored).locator('.work-sidebar__task-row[data-selected="true"]')
    await expect(newTask).toHaveCount(1)
    await expect(newTask).not.toHaveAttribute('data-task-id', session)
    const directSession = await newTask.getAttribute('data-task-id')
    if (!directSession) throw Error('No new direct image session')
    const directState = await nextRun(restored, directSession, undefined, issues)
    await checkFile(
      restored,
      directSession,
      directState,
      0,
      upstream.bytes.mix,
      [upstream.bytes.bottle],
      fixture
    )
    expect(upstream.textCalls.filter((x) => x.turn === 'direct')).toHaveLength(0)
    expect(upstream.imageCalls.map((x) => x.turn)).toEqual([
      'draw',
      'edit',
      'mix',
      'reuse',
      'direct'
    ])
    expect(issues()).toEqual([])
    await restored.screenshot({ path: join(evidence, '07-direct-image-reference.png') })
    stage = '同一会话从带图的回合切回纯文字模型：历史提问保留，文字上游不能收到图片'
    await picker(restored).click()
    await restored
      .getByRole('menu', { name: '使用的模型' })
      .getByRole('group', { name: '对话模型', exact: true })
      .getByRole('menuitem', { name: new RegExp(chatModel) })
      .click()
    await expect(picker(restored)).toContainText(chatModel)
    await send(restored, prompts.afterSwitch)
    const switched = await nextRun(restored, directSession, directState.run?.runId, issues)
    expect(switched.run?.actualModelId).toBe(chatModel)
    await expect(work(restored).getByRole('article', { name: 'AI 回复' }).last()).toContainText(
      '可以继续'
    )
    const replays = upstream.textCalls.filter((request) => request.turn === 'afterSwitch')
    expect(replays.length).toBeGreaterThan(0)
    expect(
      replays.every((request) => request.includesDirectHistory && request.imagePayload === null)
    ).toBe(true)
    expect(upstream.imageCalls).toHaveLength(5)
    const withPixels = upstream.textCalls.filter((request) => request.imagePayload !== null)
    expect(withPixels).toEqual([])
    expect(issues()).toEqual([])
    await restored.screenshot({ path: join(evidence, '08-text-only-after-image-turn.png') })

    stage = '图像模型直出：从画布选旧原图，从历史选素材，按顺序传原始文件'
    await savedRow.locator('.work-sidebar__task').click()
    if (!(await board(restored).isVisible())) await showCanvas(restored)
    await board(restored).getByRole('button', { name: '适应全部', exact: true }).click()
    await picker(restored).click()
    await restored
      .getByRole('menu', { name: '使用的模型' })
      .getByRole('group', { name: '图像生成模型', exact: true })
      .getByRole('menuitem', { name: /gateway:studio/ })
      .click()
    await board(restored).locator(`[data-node-id="${ids[0]}"]`).click({ button: 'right' })
    await restored.getByRole('menuitem', { name: '加入会话', exact: true }).click()
    const attachedBase = work(restored).locator('.attachment-strip__item')
    await expect(attachedBase).toHaveCount(1)
    await expect(attachedBase.getByRole('img')).toHaveAttribute('alt', firstItem.name)
    await input(restored).fill(prompts.directReuse + ' 参考 ')
    await input(restored).press('End')
    await restored.keyboard.type('@')
    await restored.getByRole('listbox', { name: '选择当前附件', exact: true })
      .getByRole('option', { name: /瓶子\.png/ }).click()
    await expect(input(restored)).toContainText('图2')
    await directSend.click()
    const directReuseCalls = (): typeof upstream.imageCalls => upstream.imageCalls.slice(5)
    await expect.poll(() => directReuseCalls().length, { timeout: 60_000 }).toBe(1)
    expect(directReuseCalls()[0]).toMatchObject({
      turn: 'directReuse', route: '/studio/v1/images/edits', fields: ['image[]', 'image[]'],
      inputs: [digest(upstream.bytes.draw), digest(upstream.bytes.bottle)]
    })
    const reusedDirectState = await nextRun(restored, session, state.run?.runId, issues)
    expect(imageResults(reusedDirectState)).toHaveLength(5)
    const reusedDirect = await checkFile(restored, session, reusedDirectState, 5, upstream.bytes.reuse,
      [upstream.bytes.draw, upstream.bytes.bottle], fixture)
    expect(reusedDirect.imageInputs?.[0].sourceImage).toEqual({ runId: first.runId, assetId: firstItem.assetId })
    expect(reusedDirect.imageInputs?.[1].sourceAttachment?.attachmentId).toBe(recalled.imageInputs?.[1].sourceAttachment?.attachmentId)
    expect(upstream.textCalls.filter(call => call.turn === 'directReuse')).toHaveLength(0)
    expect(directReuseCalls()).toHaveLength(1)
    expect(issues()).toEqual([])

    stage = '模型设置区分推断与连接测试；编辑不改写已有工具能力'
    const modelSettings = await settingsPage(restored)
    const editModel = (name: string): Promise<void> => modelSettings.getByRole('group', { name: `模型 ${name}`, exact: true })
      .getByRole('button', { name: '编辑', exact: true }).click()
    await editModel(chatModel)
    const editForm = restored.getByRole('dialog', { name: '编辑模型', exact: true })
    const toolRow = editForm.locator('.sg__row').filter({ hasText: '这是引擎报告的模型能力' })
    await expect(toolRow).toContainText('引擎报告支持')
    await expect(toolRow.locator('button, input, [role="radio"], [role="switch"]')).toHaveCount(0)
    await expect(editForm.getByRole('button', { name: '测试连接', exact: true })).toHaveAttribute('title', /可能产生费用/)
    const beforeDetection = upstream.textCalls.length
    const detect = editForm.getByRole('button', { name: '检测能力', exact: true })
    await detect.click()
    await expect(editForm.getByText('推断能力', { exact: true })).toBeVisible()
    const baseUrl = editForm.getByRole('textbox', { name: '接口地址', exact: true })
    await baseUrl.fill(upstream.chat + '/changed')
    await expect(editForm.getByText('推断能力', { exact: true })).toHaveCount(0)
    await baseUrl.fill(upstream.chat)
    await detect.click()
    await expect(editForm.getByText('推断能力', { exact: true })).toBeVisible()
    expect(upstream.textCalls).toHaveLength(beforeDetection)
    expect(upstream.imageCalls).toHaveLength(6)
    const name = 'Fixture text connection'
    await editForm.getByRole('textbox', { name: '显示名称', exact: true }).fill(name)
    await editForm.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editForm).toHaveCount(0)
    const savedModels = await api<Array<{ modelId: string; displayName?: string; capabilityOverrides?: { toolCalling?: boolean; vision?: boolean } }>>(restored, '/models')
    expect(savedModels.find(model => model.modelId === chatModel)).toMatchObject({
      displayName: name, capabilityOverrides: { toolCalling: true, vision: false }
    })
    await editModel(name)
    await expect(toolRow).toContainText('引擎报告支持')
    await expect(editForm.getByRole('textbox', { name: '显示名称', exact: true })).toHaveValue(name)
    await editForm.getByRole('button', { name: '取消', exact: true }).click()
    await modelSettings.getByRole('button', { name: '关闭', exact: true }).click()
    expect(issues()).toEqual([])
    writeFileSync(
      join(evidence, 'accepted.json'),
      JSON.stringify(
        {
          backend: 'isolated SQLite / real embedded engine',
          providers: 'two local HTTP fixtures',
          selectedConnection: 'studio',
          unselectedSameModel: 'alternate',
          mainModel: chatModel,
          mainModelCapabilities: { vision: textCaps?.vision, toolCalling: textCaps?.toolCalling },
          textOnlyWire: {
            totalRequestsChecked: upstream.textCalls.length,
            requestsContainingImages: withPixels.length,
            replayedImageTurnAsText: replays.length,
            imageInputRejectedByGateway: [
              'image_url',
              'input_image',
              'image-data-url',
              'image-base64'
            ]
          },
          restoredAfterRestart: true,
          text: upstream.textCalls,
          image: upstream.imageCalls,
          publications: imageResults(reusedDirectState).map((r) => ({
            turn: r.turnId,
            image: r.items[0].sha256,
            inputs: r.imageInputs?.map((x) => x.sha256) ?? []
          })),
          canvas: {
            nodes: 4,
            edges: 3,
            clicksToIncludeLoadedAncestry: 0,
            restartPreservedPixelsAndEdges: true,
            blankDragPannedNodesAndEdges: true,
            rightClickDraftOnly: true,
            explicitlySentOriginalMatched: true
          },
          defaultPreserved: true
        },
        null,
        2
      )
    )
  } catch (cause) {
    writeFileSync(
      join(evidence, 'failure.json'),
      JSON.stringify(
        {
          stage,
          text: upstream.textCalls,
          image: upstream.imageCalls,
          upstreamErrors: upstream.errors
        },
        null,
        2
      )
    )
    if (page && !page.isClosed())
      await page
        .screenshot({ path: join(evidence, 'failure.png'), timeout: 5_000 })
        .catch(() => undefined)
    throw cause
  } finally {
    try {
      await app?.close()
    } finally {
      await upstream.close()
      removeFixture(fixture, fixtures)
    }
  }
})
