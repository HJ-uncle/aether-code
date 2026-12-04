/** Fresh Electron acceptance: one effective image default, durable tool progress and automatic canvas lineage. */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { engine, entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import {
  chatModel,
  digest,
  imageModel,
  prompts,
  providers
} from './fixtures/delegated-image-provider'
import {
  api,
  checkFile,
  imageCard,
  initializeImageProfile,
  input,
  inside,
  nextRun,
  picker,
  removeFixture,
  send,
  work
} from './fixtures/work-image-session'
import { board, nodeId, showCanvas, tiles } from './fixtures/work-ai-canvas'
import type { FinalResult } from '../src/shared/final-result'

const caseRoot = join(root, '.e2e-tmp', 'default-image-model')
const group = (dialog: Locator): Locator =>
  dialog.getByRole('region', { name: '图像生成模型', exact: true })
const row = (dialog: Locator, name: string): Locator =>
  group(dialog)
    .getByRole('group', { name: `模型 ${imageModel}`, exact: true })
    .filter({ hasText: '/' + name + '/v1' })
const selected = (dialog: Locator): Locator => group(dialog).locator('[aria-pressed="true"]')
const choice = (dialog: Locator, name: string): Locator =>
  row(dialog, name).locator('[aria-pressed]')
const processToggle = (article: Locator): Locator =>
  article.getByRole('button', { name: /^(收起|展开)过程$/ })
const imageStep = (article: Locator): Locator =>
  article.locator('[data-work-tool-id] .compact-tool-row').filter({
    has: article.page().getByText('生成图片', { exact: true })
  })
const edges = (p: Page): Locator => board(p).locator('[data-canvas-edge]')
const currentTask = (p: Page): Locator =>
  work(p).locator('.work-sidebar__task-row[data-selected="true"]')
async function currentSession(p: Page): Promise<string> {
  await expect(currentTask(p)).toHaveCount(1)
  const id = await currentTask(p).getAttribute('data-task-id')
  if (!id) throw new Error('No active Work session')
  return id
}
async function expectDefault(dialog: Locator, key: string): Promise<void> {
  await expect(selected(dialog)).toHaveCount(1)
  await expect(choice(dialog, key)).toHaveAttribute('aria-pressed', 'true')
  await expect(choice(dialog, key)).toContainText(/默认|正在使用/)
}
async function physicallyClickCurrent(p: Page, element: Locator): Promise<void> {
  // Disabled buttons cannot be clicked by Locator.click. Click the rendered control like a user;
  // both native disabled controls and active-looking inert markers must keep their selection.
  await element.scrollIntoViewIfNeeded()
  const box = await element.boundingBox()
  if (!box) throw Error('Current image choice is not visible')
  await p.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}
async function openProcess(article: Locator): Promise<void> {
  const toggle = processToggle(article)
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
}
// Chromium reports an unclipped CSS box as visible even in the first, zero-height frame
// of an expanding grid. Assert what a reader can actually see before saving history evidence.
type ReceiptBounds = { x: number; y: number; width: number; height: number }
type ReceiptVisibility = {
  settled: boolean
  fullyVisible: boolean
  painted: Array<string | null>
  receipt: ReceiptBounds
  disclosure: ReceiptBounds
  viewport: ReceiptBounds
}
async function receiptVisibility(row: Locator): Promise<ReceiptVisibility> {
  return row.evaluate((node) => {
    const viewport = node.closest('[data-process-scroll]')
    const disclosure = viewport?.closest('.work-message__process')
    if (!viewport || !disclosure) throw Error('Missing image tool disclosure')
    const receipt = node.getBoundingClientRect()
    const bounds = (el: Element): ReceiptBounds => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    }
    const visibleIn = (el: Element): boolean => {
      const r = el.getBoundingClientRect()
      return receipt.height > 0 && r.top <= receipt.top + 0.5 && r.bottom >= receipt.bottom - 0.5
    }
    const painted = Array.from(node.querySelectorAll('.logline__name, .logline__status'))
      .filter((label) => {
        const r = label.getBoundingClientRect()
        return (
          r.width > 0 &&
          r.height > 0 &&
          node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        )
      })
      .map((label) => label.textContent)
    return {
      settled:
        disclosure.getAttribute('data-motion-state') === 'open' &&
        [disclosure, ...disclosure.children].every((el) =>
          el
            .getAnimations()
            .every((animation) => !animation.pending && animation.playState !== 'running')
        ),
      fullyVisible: visibleIn(disclosure) && visibleIn(viewport),
      painted,
      receipt: bounds(node),
      disclosure: bounds(disclosure),
      viewport: bounds(viewport)
    }
  })
}
async function assertGraph(
  p: Page,
  graphs: { first: FinalResult; second: FinalResult; third: FinalResult }
): Promise<string[]> {
  const { first, second, third } = graphs
  await expect(tiles(p, 'image')).toHaveCount(4)
  const keys = await Promise.all(
    [first.items[0], second.items[0], third.items[0], third.imageInputs![1]].map((item) =>
      nodeId(board(p).getByRole('group', { name: `图片：${item.name}`, exact: true }))
    )
  )
  expect(new Set(keys).size).toBe(4)
  await expect(edges(p)).toHaveCount(3)
  for (const [from, to] of [
    [0, 1],
    [1, 2],
    [3, 2]
  ]) {
    await expect(
      edges(p).and(board(p).locator(`[data-from="${keys[from]}"][data-to="${keys[to]}"]`))
    ).toHaveCount(1)
  }
  return keys
}
async function chooseChat(p: Page): Promise<void> {
  await picker(p).click()
  await p
    .getByRole('menu', { name: '使用的模型' })
    .getByRole('group', { name: '对话模型', exact: true })
    .getByRole('menuitem', { name: new RegExp(chatModel) })
    .click()
  await expect(picker(p)).toContainText(chatModel)
}

test('Work 首次即有默认出图连接、工具完成后可查、生成和编辑的图片自动连入会话画布', async () => {
  const info = test.info()
  test.setTimeout(300_000)
  expect(
    existsSync(engine) && existsSync(entry),
    'build the real paired engine and desktop first'
  ).toBe(true)
  const fixtures = join(caseRoot, 'fixtures')
  mkdirSync(fixtures, { recursive: true })
  const fixture = mkdtempSync(join(fixtures, 'run-'))
  const evidence = inside(caseRoot, resolve(info.outputDir))
    ? info.outputDir
    : join(caseRoot, 'evidence', basename(fixture))
  mkdirSync(evidence, { recursive: true })
  let release = (): void => {},
    firstCall = true
  const inflight = new Promise<void>((done) => {
    release = done
  })
  const upstream = await providers({
    allowAlternate: true,
    beforeImageReply: async () => {
      if (firstCall) {
        firstCall = false
        await inflight
      }
    }
  })
  let app: ElectronApplication | undefined,
    page: Page | undefined,
    stage = '启动隔离客户端'
  let ownedEnginePid: number | undefined
  async function start(): Promise<Page> {
    app = await launchBackgroundDesktop(
      root,
      entry,
      join(fixture, 'profile'),
      isolatedEnv(fixture, 'sqlite')
    )
    const desktop = await app.firstWindow()
    page = desktop
    await desktop.setViewportSize({ width: 1440, height: 930 })
    await expect
      .poll(
        () =>
          desktop.evaluate(async () => {
            const state = await window.aether?.engine.getSnapshot()
            return (
              state?.phase === 'ready' &&
              state.mode === 'embedded' &&
              Boolean(state.pid) &&
              !state.adopted
            )
          }),
        { timeout: 90_000 }
      )
      .toBe(true)
    ownedEnginePid = await desktop.evaluate(
      async () => (await window.aether.engine.getSnapshot()).pid ?? undefined
    )
    return desktop
  }
  const stop = async (): Promise<void> => {
    const main = app?.process(),
      enginePid = ownedEnginePid
    await app?.close()
    if (main)
      await expect
        .poll(() => main.exitCode !== null || main.signalCode !== null, { timeout: 15_000 })
        .toBe(true)
    // Inspect only the PID obtained from the verified, non-adopted embedded fixture. Never signal a running process.
    if (enginePid)
      await expect
        .poll(
          () => {
            try {
              process.kill(enginePid, 0)
              return false
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true
              throw err
            }
          },
          { timeout: 15_000, intervals: [100, 250, 500] }
        )
        .toBe(true)
    ownedEnginePid = undefined
    app = undefined
    page = undefined
  }
  const closeSettings = async (dialog: Locator): Promise<void> => {
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  }
  const latestErrors = (): string[] => upstream.errors
  try {
    await initializeImageProfile(fixture)
    const seed = await start()
    const text = await api<{ id: string }>(seed, '/models', 'POST', {
      provider: 'openai',
      modelId: chatModel,
      apiFormat: 'openai',
      modelKind: 'chat',
      baseUrl: upstream.chat,
      apiKey: upstream.keys.chat,
      capabilityOverrides: { toolCalling: true, vision: false }
    })
    await api(seed, '/models/' + text.id, 'PUT', { isEnabled: true })
    async function addImage(
      key: 'alternate' | 'studio',
      provider: string
    ): Promise<{ id: string; createdAt: number }> {
      return api(seed, '/models', 'POST', {
        provider,
        modelId: imageModel,
        displayName: imageModel,
        apiFormat: 'openai',
        modelKind: 'image',
        baseUrl: upstream.image + '/' + key + '/v1',
        apiKey: upstream.keys[key]
      })
    }
    // Both have the same display name/slug. The earlier record wins; 'custom' also wins the deterministic provider tie if SQLite created them in one second.
    const automatic = await addImage('alternate', 'custom'),
      manual = await addImage('studio', 'openai')
    expect(automatic.id).not.toBe(manual.id)
    expect(automatic.createdAt).toBeLessThanOrEqual(manual.createdAt)
    await stop()
    const savedSettings = JSON.parse(
      readFileSync(join(fixture, 'profile/settings.json'), 'utf8')
    ) as { imageDelegates?: Record<string, string> }
    expect(Object.values(savedSettings.imageDelegates ?? {})).toEqual([])
    const w = await start()
    stage = '新启动的 Work 不打开设置，普通对话模型立即使用自动默认连接'
    await chooseChat(w)
    await send(w, prompts.draw, true)
    const session = await currentSession(w)
    await expect
      .poll(() => upstream.imageCalls, { timeout: 45_000 })
      .toMatchObject([
        { turn: 'draw', route: '/alternate/v1/images/generations', credentialMatched: true }
      ])
    stage = '实际编辑服务已收到请求；用户主动查看过程，放行后检查完成回执和折叠摘要'
    const live = work(w).getByRole('article', { name: 'AI 回复' }).last()
    const toggle = processToggle(live)
    // Express an intentional reading choice even when running work is already expanded by default.
    await expect(toggle).toBeVisible()
    if ((await toggle.getAttribute('aria-expanded')) === 'true') {
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    }
    await toggle.click()
    await expect(imageStep(live)).toBeVisible()
    await expect(imageStep(live)).toHaveAttribute('data-tool-state', 'running')
    await live.screenshot({ path: join(evidence, '01-image-tool-running.png') })
    await expect(imageStep(live)).toContainText('运行中')
    release()
    let state = await nextRun(w, session, undefined, latestErrors)
    const first = await checkFile(w, session, state, 0, upstream.bytes.draw, [], fixture)
    const settled = imageCard(w, first.items[0])
      .locator('xpath=ancestor::section[@data-turn-id][1]')
      .getByRole('article', { name: 'AI 回复', exact: true })
      .last()
    await expect(processToggle(settled)).toHaveAttribute('aria-expanded', 'true')
    await expect(imageStep(settled)).toBeVisible()
    await expect(imageStep(settled)).toHaveAttribute('data-tool-state', 'done')
    await expect(imageStep(settled)).toContainText('已完成')
    await settled.screenshot({ path: join(evidence, '02-image-tool-completed.png') })
    await processToggle(settled).click()
    await expect(processToggle(settled)).toHaveAttribute('aria-expanded', 'false')
    await expect(settled.getByText('已生成图片', { exact: true })).toBeVisible()
    await openProcess(settled)
    await expect(imageStep(settled)).toContainText('已完成')
    expect(state.run?.actualModelId).toBe(chatModel)
    stage = '不点成果按钮，画布自动出现第一张原图；设置恰一默认且无法取消'
    await expect(board(w)).not.toBeVisible()
    await showCanvas(w)
    await expect(tiles(w, 'image')).toHaveCount(1)
    await expect(edges(w)).toHaveCount(0)
    const dialog = await settingsPage(w)
    await expectDefault(dialog, 'alternate')
    await physicallyClickCurrent(w, choice(dialog, 'alternate'))
    await expectDefault(dialog, 'alternate')
    await dialog.screenshot({ path: join(evidence, '03-automatic-default.png') })
    await choice(dialog, 'studio').click()
    await expectDefault(dialog, 'studio')
    await closeSettings(dialog)
    stage = '手选同名另一连接后，在已打开的会话画布观察改图和合图自动带上真实来源'
    await send(w, prompts.edit)
    state = await nextRun(w, session, state.run?.runId, latestErrors)
    const second = await checkFile(
      w,
      session,
      state,
      1,
      upstream.bytes.edit,
      [upstream.bytes.draw],
      fixture
    )
    await expect(tiles(w, 'image')).toHaveCount(2)
    await expect(edges(w)).toHaveCount(1)
    const composer = input(w).locator('xpath=ancestor::*[contains(@class,"input-composer")][1]')
    await composer
      .locator('input[type="file"]')
      .setInputFiles({ name: '瓶子.png', mimeType: 'image/png', buffer: upstream.bytes.bottle })
    await expect(composer.getByRole('img', { name: '瓶子.png', exact: true })).toBeVisible()
    await send(w, prompts.mix)
    state = await nextRun(w, session, state.run?.runId, latestErrors)
    const third = await checkFile(
      w,
      session,
      state,
      2,
      upstream.bytes.mix,
      [upstream.bytes.edit, upstream.bytes.bottle],
      fixture
    )
    const keys = await assertGraph(w, { first, second, third })
    expect(upstream.imageCalls.map((x) => x.route)).toEqual([
      '/alternate/v1/images/generations',
      '/studio/v1/images/edits',
      '/studio/v1/images/edits'
    ])
    expect(upstream.imageCalls.every((x) => x.credentialMatched)).toBe(true)
    await board(w).screenshot({ path: join(evidence, '04a-original-viewport.png') })
    await board(w).getByRole('button', { name: '适应全部', exact: true }).click()
    await board(w).screenshot({ path: join(evidence, '04-automatic-lineage.png') })
    await imageCard(w, third.items[0]).hover()
    await imageCard(w, third.items[0])
      .getByRole('button', { name: '在画布中查看', exact: true })
      .click()
    expect(await assertGraph(w, { first, second, third })).toEqual(keys)
    stage = '重启后设置仍选中手选连接，原会话保留工具成功记录、四张图及三条线'
    await stop()
    const restored = await start()
    await work(restored)
      .locator(
        '.work-sidebar__task-row[data-task-id=' + JSON.stringify(session) + '] .work-sidebar__task'
      )
      .click()
    await showCanvas(restored)
    expect(await assertGraph(restored, { first, second, third })).toEqual(keys)
    await work(restored)
      .getByRole('navigation', { name: '消息导航', exact: true })
      .getByRole('button', { name: '跳转到：' + prompts.draw, exact: true })
      .click()
    const replay = imageCard(restored, first.items[0])
      .locator('xpath=ancestor::section[@data-turn-id][1]')
      .getByRole('article', { name: 'AI 回复', exact: true })
      .last()
    await openProcess(replay)
    const replayedRow = imageStep(replay)
    await expect(replayedRow).toBeVisible()
    await expect(replayedRow).toHaveAttribute('data-tool-state', 'done')
    await expect(replayedRow.getByText('已完成', { exact: true })).toBeInViewport({
      ratio: 0.99,
      timeout: 15_000
    })
    await expect
      .poll(() => receiptVisibility(replayedRow), { timeout: 15_000 })
      .toMatchObject({ settled: true, fullyVisible: true, painted: ['生成图片', '已完成'] })
    writeFileSync(
      join(evidence, 'replay-visibility.json'),
      JSON.stringify(await receiptVisibility(replayedRow), null, 2)
    )
    await restored.screenshot({
      path: join(evidence, '05-replayed-image-tool.png'),
      animations: 'disabled'
    })
    const again = await settingsPage(restored)
    await expectDefault(again, 'studio')
    stage = '停用手选连接自动回退，只剩一个可用时直接使用它'
    await api(restored, '/models/' + manual.id, 'PUT', { isEnabled: false })
    await again.getByRole('button', { name: '刷新', exact: true }).click()
    await expectDefault(again, 'alternate')
    await closeSettings(again)
    await work(restored).getByRole('button', { name: '新任务', exact: true }).click()
    await chooseChat(restored)
    await send(restored, prompts.draw, true)
    await expect(currentTask(restored)).not.toHaveAttribute('data-task-id', session)
    const another = await currentSession(restored)
    expect(another).not.toBe(session)
    const fallback = await nextRun(restored, another, undefined, latestErrors)
    await checkFile(restored, another, fallback, 0, upstream.bytes.draw, [], fixture)
    expect(upstream.imageCalls.map((x) => x.route)).toEqual([
      '/alternate/v1/images/generations',
      '/studio/v1/images/edits',
      '/studio/v1/images/edits',
      '/alternate/v1/images/generations'
    ])
    await showCanvas(restored)
    await expect(tiles(restored, 'image')).toHaveCount(1)
    await expect(edges(restored)).toHaveCount(0)
    stage = '所有配置停用：设置仍保留唯一默认并说明不可用，普通对话不给工具也不出图'
    const disabled = await settingsPage(restored)
    await api(restored, '/models/' + automatic.id, 'PUT', { isEnabled: false })
    await disabled.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(selected(disabled)).toHaveCount(1)
    await expect(group(disabled)).toContainText(/停用|不可用|无法出图/)
    await expect(choice(disabled, 'alternate')).toBeDisabled()
    await expect(choice(disabled, 'studio')).toBeDisabled()
    await disabled.screenshot({ path: join(evidence, '06-unavailable-default.png') })
    await closeSettings(disabled)
    await send(restored, prompts.off)
    await nextRun(restored, another, fallback.run?.runId, latestErrors)
    await expect(work(restored).getByRole('article', { name: 'AI 回复' }).last()).toContainText(
      '没有选用出图模型'
    )
    expect(upstream.textCalls.filter((x) => x.turn === 'off').map((x) => x.advertised)).toEqual([
      false
    ])
    expect(upstream.imageCalls).toHaveLength(4)
    stage = '删除当前配置后仍有默认，删除最后一个才没有图像模型'
    const final = await settingsPage(restored)
    async function deleteRow(key: string): Promise<void> {
      await row(final, key)
        .getByRole('button', { name: '删除模型 ' + imageModel, exact: true })
        .click()
      await restored
        .getByRole('dialog', { name: '删除模型', exact: true })
        .getByRole('button', { name: '删除', exact: true })
        .click()
      await expect(row(final, key)).toHaveCount(0)
    }
    const currentWasManual = (await choice(final, 'studio').getAttribute('aria-pressed')) === 'true'
    await deleteRow(currentWasManual ? 'studio' : 'alternate')
    await expectDefault(final, currentWasManual ? 'alternate' : 'studio')
    await deleteRow(currentWasManual ? 'alternate' : 'studio')
    await expect(group(final)).toHaveCount(0)
    expect(
      (await api<Array<{ modelKind: string }>>(restored, '/models')).filter(
        (x) => x.modelKind === 'image'
      )
    ).toEqual([])
    expect(upstream.errors).toEqual([])
    writeFileSync(
      join(evidence, 'accepted.json'),
      JSON.stringify(
        {
          realElectron: true,
          storage: 'isolated SQLite',
          upstream: 'local HTTP fixtures',
          chatModel,
          automatic: 'alternate',
          manual: 'studio',
          afterDisable: 'alternate',
          beforeSettingsFirstImage: true,
          sameSlug: imageModel,
          imageRequests: upstream.imageCalls,
          pixelsInTextRequests: upstream.textCalls.filter((x) => x.imagePayload).length,
          drawSha256: digest(upstream.bytes.draw),
          tool: {
            visibleWhileRunning: true,
            stayedOpenWhenExplicitlyExpanded: true,
            doneAfterRestart: true
          },
          canvas: {
            userInsertClicks: 0,
            nodeCounts: [1, 2, 4],
            edges: [0, 1, 3],
            persisted: true,
            separateConversationNodes: 1
          },
          disabled: { oneDefault: true, toolAdvertised: false, imageRequests: 0 },
          emptyAfterDeletion: true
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
          upstreamErrors: upstream.errors,
          image: upstream.imageCalls,
          text: upstream.textCalls
        },
        null,
        2
      )
    )
    if (page && !page.isClosed()) {
      const tree = await page
        .locator('body')
        .ariaSnapshot({ timeout: 3000 })
        .catch(() => '')
      writeFileSync(join(evidence, 'failure-ui.txt'), tree.slice(0, 20000))
      await page.screenshot({ path: join(evidence, 'failure.png'), timeout: 5000 }).catch(() => {})
    }
    throw cause
  } finally {
    release()
    try {
      await stop()
    } finally {
      await upstream.close()
      removeFixture(fixture, fixtures)
    }
  }
})
