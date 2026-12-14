/** Fresh real Work acceptance: one-message image batches, per-frame wait and lineage, prompt and original-image navigation. */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  rmdirSync,
  readdirSync,
  lstatSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { engine, entry, isolatedEnv, root } from './fixtures/embedded-gateway'
import {
  batchChat,
  batchModel,
  requests,
  scenes,
  sha,
  storyboardProvider,
  type Scenario
} from './fixtures/image-batch-provider'
import {
  api,
  decoded,
  imageCard,
  initializeImageProfile,
  inside,
  input,
  picker,
  removeFixture,
  send,
  work,
  type Snapshot
} from './fixtures/work-image-session'
import { board, nodeId, showCanvas, tile, tiles, viewport } from './fixtures/work-ai-canvas'
import { isGeneratedImageOutput, type FinalResult, type FinalResultItem } from '../src/shared/final-result'

const dir = join(root, '.e2e-tmp', 'image-batch')
const active = (w: Page): Locator =>
  work(w).locator('.work-sidebar__task-row[data-selected="true"]')
const snap = (p: Page, id: string): Promise<Snapshot> =>
  api<Snapshot>(p, '/chat/snapshot?sessionId=' + encodeURIComponent(id))
const frames = (p: Page): Locator => board(p).locator('[data-canvas-node="image-frame"]')
const unfinished = (p: Page): Locator =>
  frames(p).and(board(p).locator('[data-frame-status="queued"],[data-frame-status="running"]'))
const place = (p: Page, i: number, status?: string): Locator =>
  frames(p).and(
    board(p).locator(
      '[data-frame-index="' + i + '"]' + (status ? '[data-frame-status="' + status + '"]' : '')
    )
  )
const promptBubble = (p: Page): Locator =>
  p.getByRole('region', { name: '出图提示词', exact: true })
const progress = (p: Page): Locator =>
  work(p).getByRole('status', { name: '图片生成进度', exact: true })
const arrows = (p: Page): Locator => board(p).locator('[data-canvas-edge]')
const originalNode = (p: Page, item: FinalResultItem): Locator =>
  board(p).getByRole('group', { name: '图片：' + item.name, exact: true })
const publications = (s: Snapshot): FinalResult[] =>
  s.history.flatMap((m) =>
    m.metadata?.finalResult?.items.some((i) => i.kind === 'image') ? [m.metadata.finalResult] : []
  )
const gallery = (p: Page, result: Pick<FinalResult, 'sessionId' | 'runId'>): Locator =>
  work(p).getByRole('region', { name: '最终交付物', exact: true })
    .and(p.locator(`[data-final-result-session=${JSON.stringify(result.sessionId)}][data-final-result-run=${JSON.stringify(result.runId)}]`))
const galleryRail = (group: Locator): Locator =>
  group.getByRole('group', { name: '批量图片缩略图', exact: true })
const galleryMain = (group: Locator): Locator => group.locator('figure[data-final-result-kind="image"]')
const detailRow = (panel: Locator, label: string): Locator =>
  panel.locator(`dl[aria-label="图片详情"] dt:text-is(${JSON.stringify(label)}) + dd`)
async function pickGalleryImage(p: Page, result: FinalResult, item: FinalResultItem, evidence?: string): Promise<Locator> {
  const group = gallery(p, result)
  const images = result.items.filter(candidate => isGeneratedImageOutput(result, candidate))
  const n = images.findIndex(candidate => candidate.assetId === item.assetId) + 1
  expect(n).toBeGreaterThan(0)
  if (images.length > 1) {
    const thumbnail = galleryRail(group).getByRole('button', { name: `查看第 ${n} 张：${item.name}`, exact: true })
    if (await thumbnail.getAttribute('aria-pressed') !== 'true') {
      if (evidence) await clickChatButton(p, thumbnail, evidence)
      else await thumbnail.click()
    }
    await expect(thumbnail).toHaveAttribute('aria-pressed', 'true')
  }
  const figure = galleryMain(group)
  await expect(figure).toHaveCount(1)
  await expect(figure).toHaveAttribute('data-final-result-item', item.id)
  return figure
}
async function checkGalleryLayout(group: Locator, result: FinalResult): Promise<void> {
  const rail = galleryRail(group), main = galleryMain(group)
  const buttons = rail.getByRole('button')
  await expect(rail).toHaveCSS('flex-direction', 'column')
  const [wideRail, wideMain] = await Promise.all([rail.boundingBox(), main.boundingBox()])
  if (!wideRail || !wideMain) throw Error('Missing wide gallery layout')
  expect(wideRail.x).toBeGreaterThanOrEqual(wideMain.x + wideMain.width - 1)
  const oldWidth = await group.evaluate(el => {
    const { style } = el as HTMLElement
    const width = style.width
    style.width = '190px'
    return width
  })
  try {
    await expect(rail).toHaveCSS('flex-direction', 'row')
    const [narrowRail, narrowMain] = await Promise.all([rail.boundingBox(), main.boundingBox()])
    if (!narrowRail || !narrowMain) throw Error('Missing narrow gallery layout')
    expect(narrowRail.y).toBeGreaterThanOrEqual(narrowMain.y + narrowMain.height - 1)
    expect(await rail.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
    await buttons.first().focus()
    await buttons.first().press('End')
    await expect(buttons.last()).toBeFocused()
    await expect(buttons.last()).toHaveAttribute('aria-pressed', 'true')
    await expect(main).toHaveAttribute('data-final-result-item', result.items.at(-1)!.id)
    await expect.poll(() => rail.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
    await buttons.last().press('Home')
    await expect(buttons.first()).toBeFocused()
    await expect(main).toHaveAttribute('data-final-result-item', result.items[0].id)
  } finally {
    await group.evaluate((el, width) => { (el as HTMLElement).style.width = width }, oldWidth)
  }
}
async function position(card: Locator): Promise<{ x: number; y: number }> {
  return card.evaluate((el) => {
    const s = getComputedStyle(el)
    return { x: parseFloat(s.left), y: parseFloat(s.top) }
  })
}
async function blank(p: Page): Promise<void> {
  const pt = await viewport(p).evaluate((el) => {
    const r = el.getBoundingClientRect()
    const isExposed = (dx: number, dy: number): { x: number; y: number } | null => {
      const x = r.x + r.width * dx,
        y = r.y + r.height * dy,
        h = document.elementFromPoint(x, y)
      return h &&
        el.contains(h) &&
        !h.closest('[data-canvas-node],button,textarea,input,[aria-label="出图提示词"],[aria-label="图片详情"]')
        ? { x, y }
        : null
    }
    for (const dy of [0.21, 0.72, 0.6, 0.36, 0.85])
      for (const dx of [0.33, 0.75, 0.15, 0.8, 0.62]) {
        const hit = isExposed(dx, dy)
        if (hit) return hit
      }
    for (let dy = 0.05; dy <= 0.95; dy += 0.06)
      for (let dx = 0.05; dx <= 0.95; dx += 0.06) {
        const hit = isExposed(dx, dy)
        if (hit) return hit
      }
    throw Error('No exposed canvas background')
  })
  await p.mouse.click(pt.x, pt.y)
  await expect(promptBubble(p)).toHaveCount(0)
}
async function selectFrame(p: Page, card: Locator, expected: string): Promise<void> {
  await card.click({ position: { x: 12, y: 16 } })
  await expect(promptBubble(p)).toBeVisible()
  await expect(promptBubble(p).getByText(expected, { exact: true })).toBeVisible()
  const metrics = await Promise.all([
    card.boundingBox(),
    promptBubble(p).boundingBox(),
    viewport(p).boundingBox()
  ])
  const [c, b, v] = metrics
  if (!c || !b || !v) throw Error('Missing prompt bounds')
  const frameBottom = c.y + c.height
  const spaceBelow = v.y + v.height - frameBottom
  if (spaceBelow >= 484) {
    expect(b.y, 'full-height prompt should fit below the frame').toBeGreaterThanOrEqual(frameBottom - 2)
  } else if (spaceBelow >= 169) {
    const clearance = Math.max(b.y - frameBottom, c.y - (b.y + b.height))
    expect(clearance, 'prompt can flip above the frame, but should not cover it').toBeGreaterThanOrEqual(-2)
  }
  expect(b.x).toBeGreaterThanOrEqual(v.x - 2)
  expect(b.x + b.width).toBeLessThanOrEqual(v.x + v.width + 2)
  expect(b.y).toBeGreaterThanOrEqual(v.y - 2)
  expect(b.y + b.height).toBeLessThanOrEqual(v.y + v.height + 2)
}
async function sameSlot(
  card: Locator,
  prev: { id: string; xy: { x: number; y: number } }
): Promise<void> {
  await expect(card).toHaveAttribute('data-node-id', prev.id)
  const now = await position(card)
  expect(Math.abs(now.x - prev.xy.x)).toBeLessThan(1.1)
  expect(Math.abs(now.y - prev.xy.y)).toBeLessThan(1.1)
}
async function fetchFile(
  p: Page,
  session: string,
  fixture: string,
  result: FinalResult,
  item: FinalResultItem,
  expected: Buffer
): Promise<void> {
  const path = (
    await api<{ workspaceRoot: string }>(
      p,
      '/workspace/current?sessionId=' + encodeURIComponent(session)
    )
  ).workspaceRoot
  const project = realpathSync(path),
    orig = realpathSync(resolve(project, item.path))
  expect(inside(realpathSync(fixture), project) && inside(project, orig)).toBe(true)
  expect(readFileSync(orig).equals(expected)).toBe(true)
  expect(item.sha256.replace(/^sha256:/, '')).toBe(sha(expected))
  const figure = await pickGalleryImage(p, result, item)
  await figure.scrollIntoViewIfNeeded()
  await expect.poll(() => decoded(figure.getByRole('img'))).toMatchObject({ size: [240, 160] })
}
async function arrowLinks(p: Page): Promise<string[]> {
  return arrows(p).evaluateAll((links) =>
    links.map((l) => l.getAttribute('data-from') + '>' + l.getAttribute('data-to')).sort()
  )
}
/** Verify the displayed, decoded resource itself and real hit testing, not just the title swapping. */
const originalPixelHashes = new Map<string, string>()
async function registerPixels(bytes: Buffer): Promise<void> {
  const image = await loadImage(bytes),
    canvas = createCanvas(image.width, image.height),
    ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  originalPixelHashes.set(
    sha(bytes),
    sha(Buffer.from(ctx.getImageData(0, 0, image.width, image.height).data))
  )
}
async function originalPixels(viewer: Locator, expected: FinalResultItem): Promise<void> {
  const pixelHash = originalPixelHashes.get(expected.sha256.replace(/^sha256:/, ''))
  if (!pixelHash)
    throw Error('The viewer expected a frame for which the provider never returned pixels')
  await expect(viewer).toBeVisible()
  await expect
    .poll(
      async () =>
        viewer.evaluate(async (panel) => {
          const overlay = panel.closest('.modal-overlay'),
            image = panel.querySelector('.image-editor__surface > img')
          if (
            !(image instanceof HTMLImageElement) ||
            !overlay ||
            overlay.getAttribute('data-motion-state') !== 'open' ||
            Number(getComputedStyle(overlay).opacity) < 0.99
          )
            return 'not-painted'
          await image.decode()
          const r = image.getBoundingClientRect(),
            hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          if (!hit || !panel.contains(hit) || !image.naturalWidth || !image.naturalHeight)
            return 'not-frontmost'
          const surface = document.createElement('canvas')
          surface.width = image.naturalWidth
          surface.height = image.naturalHeight
          const ctx = surface.getContext('2d')!
          ctx.drawImage(image, 0, 0)
          const raw = Uint8Array.from(ctx.getImageData(0, 0, surface.width, surface.height).data)
          return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)), (n) =>
            n.toString(16).padStart(2, '0')
          ).join('')
        }),
      { timeout: 20000, intervals: [80, 180, 300] }
    )
    .toBe(pixelHash)
}
/** Use the turn navigator to leave follow-latest just as a reader would before opening an earlier picture. */
async function clickChatButton(p: Page, button: Locator, evidence: string): Promise<void> {
  await expect(button).toHaveCount(1)
  const inspect = (): Promise<{
    onScreen: boolean
    x: number
    y: number
    top: number
  }> =>
    button.evaluate((el) => {
      const scroller = el.closest('.work-conversation__scroll')
      if (!scroller) throw Error('Expected a conversation history control')
      const r = el.getBoundingClientRect(),
        frame = scroller.getBoundingClientRect()
      const x = r.x + r.width / 2,
        y = r.y + r.height / 2
      const inside = y > frame.top + 4 && y < frame.bottom - 4 && x >= frame.left && x < frame.right
      return {
        onScreen: inside && el.contains(document.elementFromPoint(x, y)),
        x,
        y,
        top: scroller.scrollTop
      }
    })
  const turnId = await button.evaluate((el) =>
    el.closest('.work-conversation-turn')?.getAttribute('data-turn-id')
  )
  if (!turnId) throw Error('Expected the original image in a real conversation turn')
  const navigation = work(p).locator(
    'button[data-nav-index][data-turn-id=' + JSON.stringify(turnId) + ']'
  )
  await navigation.click()
  await expect(navigation).toHaveAttribute('aria-current', 'true')
  await button.scrollIntoViewIfNeeded()
  await expect.poll(() => inspect().then((v) => v.onScreen)).toBe(true)
  await expect(button).toBeEnabled()
  const before = await inspect()
  expect(before.onScreen).toBe(true)
  const observation = await button.evaluateHandle((el) => {
    const events: Array<{
      type: string
      hit: string | null
      targetMatched: boolean
      top: number
      open: string[]
      point: number[]
      at: number
    }> = []
    const kinds = [
      'pointerdown',
      'pointerup',
      'pointercancel',
      'mousedown',
      'mouseup',
      'dragstart',
      'dragend',
      'click'
    ]
    const scroller = el.closest('.work-conversation__scroll')!
    const names = (): string[] =>
      Array.from(
        document.querySelectorAll('[role="dialog"]'),
        (n) => n.getAttribute('aria-label') ?? n.getAttribute('aria-labelledby') ?? ''
      )
    const observe = (event: Event): void => {
      const target = event.target
      events.push({
        type: event.type,
        hit:
          target instanceof Element
            ? (target.closest('button')?.getAttribute('aria-label') ?? target.tagName)
            : null,
        targetMatched: target instanceof Node && el.contains(target),
        top: scroller.scrollTop,
        open: names(),
        point: event instanceof MouseEvent ? [event.clientX, event.clientY] : [],
        at: performance.now()
      })
    }
    for (const type of kinds) window.addEventListener(type, observe, true)
    return {
      clicked: () => events.some((ev) => ev.type === 'click'),
      finish() {
        for (const type of kinds) window.removeEventListener(type, observe, true)
        return { events, afterTop: scroller.scrollTop, afterOpen: names() }
      }
    }
  })
  let events: Array<{ type: string; targetMatched: boolean }> = []
  try {
    await p.mouse.move(before.x, before.y)
    await expect
      .poll(() => inspect().then((v) => v.onScreen && Math.abs(v.y - before.y) < 1))
      .toBe(true)
    await p.mouse.down()
    await p.mouse.up()
    await expect.poll(() => observation.evaluate((o) => o.clicked()), { timeout: 4000 }).toBe(true)
  } finally {
    const observed = await observation.evaluate((o) => o.finish())
    await observation.dispose()
    events = observed.events
    appendFileSync(
      join(evidence, 'chat-clicks.jsonl'),
      JSON.stringify({ before, ...observed }) + '\n'
    )
  }
  expect(
    events
      .filter((e) => e.type === 'pointerdown' || e.type === 'click')
      .map(({ type, targetMatched }) => [type, targetMatched])
  ).toEqual([
    ['pointerdown', true],
    ['click', true]
  ])
}
async function darkBackdrop(file: Buffer): Promise<boolean> {
  const png = await loadImage(file),
    mini = createCanvas(72, 48),
    ctx = mini.getContext('2d')
  ctx.drawImage(png, 0, 0, 72, 48)
  return [
    [9, 8],
    [63, 8],
    [11, 30],
    [61, 30]
  ].every(([x, y]) => Math.max(...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)) < 105)
}
async function navigate(
  p: Page,
  sequence: FinalResultItem[],
  totalLast: FinalResultItem
): Promise<void> {
  const node = originalNode(p, sequence[0])
  await node.hover()
  await node.getByRole('button', { name: '查看原图：' + sequence[0].name, exact: true }).click()
  const dialog = (item: FinalResultItem): Locator =>
    p.getByRole('dialog', { name: item.name, exact: true })
  await expect(dialog(sequence[0])).toBeVisible()
  await dialog(sequence[0]).getByRole('button', { name: '下一张', exact: true }).click()
  await originalPixels(dialog(sequence[1]), sequence[1])
  await p.keyboard.press('ArrowRight')
  await originalPixels(dialog(sequence[2]), sequence[2])
  const next = dialog(sequence[2]).getByRole('button', { name: '下一张', exact: true })
  if (await next.count()) await expect(next).toBeDisabled()
  await p.keyboard.press('ArrowRight')
  await expect(dialog(sequence[2])).toBeVisible()
  await expect(dialog(totalLast)).toHaveCount(0)
  await dialog(sequence[2]).getByRole('button', { name: '上一张', exact: true }).click()
  await expect(dialog(sequence[1])).toBeVisible()
  await p.keyboard.press('ArrowLeft')
  await expect(dialog(sequence[0])).toBeVisible()
  await p.keyboard.press('Escape')
  await expect(dialog(sequence[0])).toHaveCount(0)
}

test('Work：连贯三帧逐张参照，画布等待原位替换，翻图、提示词和部分失败可追溯', async () => {
  test.setTimeout(420_000)
  expect(existsSync(engine) && existsSync(entry), 'Build both the desktop and paired engine').toBe(
    true
  )
  const expectedEngineBuild = (
    JSON.parse(readFileSync(join(dirname(engine), 'runtime', 'build-manifest.json'), 'utf8')) as {
      buildId: string
    }
  ).buildId
  expect(expectedEngineBuild).toMatch(/^sha256:[0-9a-f]{64}$/)
  const engineLaunches: Array<{ buildId: string | null; pid: number | null }> = []
  const fixtures = join(dir, 'fixtures')
  mkdirSync(fixtures, { recursive: true })
  const fixture = mkdtempSync(join(fixtures, 'run-')),
    target = test.info().outputDir
  const evidence = inside(dir, resolve(target)) ? target : join(dir, 'evidence', basename(fixture))
  mkdirSync(evidence, { recursive: true })
  const upstream = await storyboardProvider()
  let app: ElectronApplication | undefined,
    page: Page | undefined,
    pid: number | undefined,
    stage = '初始化隔离桌面'
  let session = ''
  async function start(): Promise<Page> {
    app = await launchBackgroundDesktop(
      root,
      entry,
      join(fixture, 'profile'),
      isolatedEnv(fixture, 'sqlite')
    )
    const w = await app.firstWindow()
    page = w
    await w.setViewportSize({ width: 1440, height: 930 })
    await expect
      .poll(
        () =>
          w.evaluate(async () => {
            const s = await window.aether.engine.getSnapshot()
            if (s.phase === 'error') throw Error('Isolated Work engine failed to start: ' + s.error)
            return s.phase === 'ready' && s.mode === 'embedded' && !!s.pid && !s.adopted
          }),
        { timeout: 90_000 }
      )
      .toBe(true)
    // Build processes for adjacent work can replace dist between desktop launches. Verify the
    // engine actually attached on both sides of a restart, not just the manifest read by the test.
    const launch = await w.evaluate(async () => {
      const { buildId, pid } = await window.aether.engine.getSnapshot()
      return { buildId: buildId ?? null, pid: pid ?? null }
    })
    expect(launch.buildId, 'desktop connected to the requested engine build').toBe(
      expectedEngineBuild
    )
    engineLaunches.push(launch)
    writeFileSync(join(evidence, 'engine-launches.json'), JSON.stringify(engineLaunches, null, 2))
    pid = launch.pid ?? undefined
    return w
  }
  async function stop(): Promise<void> {
    const main = app?.process()
    await app?.close()
    if (main)
      await expect
        .poll(() => main.exitCode !== null || main.signalCode !== null, { timeout: 15_000 })
        .toBe(true)
    if (pid)
      await expect
        .poll(
          () => {
            try {
              process.kill(pid!, 0)
              return false
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true
              throw e
            }
          },
          { timeout: 15_000 }
        )
        .toBe(true)
    app = page = pid = undefined
  }
  const collect = async (
    p: Page,
    prior: string | undefined,
    partial = false
  ): Promise<FinalResult> => {
    let state: Snapshot | undefined
    await expect
      .poll(
        async () => {
          if (upstream.errors.length) throw Error(upstream.errors.join('; '))
          state = await snap(p, session)
          return (
            !!state.run?.runId &&
            state.run.runId !== prior &&
            (partial
              ? ['succeeded', 'failed', 'cancelled', 'interrupted']
              : ['succeeded']
            ).includes(state.run.status) &&
            publications(state).some((r) => r.runId === state!.run!.runId)
          )
        },
        { timeout: 65_000, intervals: [100, 300, 500] }
      )
      .toBe(true)
    return publications(state!).find((r) => r.runId === state!.run!.runId)!
  }
  const wire = async (scenario: Scenario, i: number, parents: Buffer[]): Promise<void> => {
    await expect
      .poll(
        () => {
          if (upstream.errors.length) throw Error(upstream.errors.join('; '))
          return upstream.wires.filter((r) => r.scenario === scenario && r.frame === i)
        },
        { timeout: 42_000 }
      )
      .toEqual([
        {
          scenario,
          frame: i,
          prompt: scenes[scenario][i - 1],
          refs: parents.map(sha),
          credentialMatched: true,
          route: '/v1/images/' + (parents.length ? 'edits' : 'generations'),
          count: 1
        }
      ])
  }
  const source = (scenario: Scenario, i: number): Buffer =>
    upstream.assets.get(scenes[scenario][i - 1])!
  const shot = async (p: Page, file: string): Promise<Buffer> =>
    p.screenshot({ path: join(evidence, file + '.png'), animations: 'disabled' })
  try {
    await Promise.all([...upstream.assets.values()].map(registerPixels))
    await initializeImageProfile(fixture)
    const seed = await start()
    const chat = await api<{ id: string }>(seed, '/models', 'POST', {
      provider: 'openai',
      modelId: batchChat,
      apiFormat: 'openai',
      modelKind: 'chat',
      baseUrl: upstream.chat,
      apiKey: upstream.chatKey,
      capabilityOverrides: { toolCalling: true, vision: false }
    })
    await api(seed, '/models/' + chat.id, 'PUT', { isEnabled: true })
    await api(seed, '/models', 'POST', {
      provider: 'custom',
      modelId: batchModel,
      modelKind: 'image',
      apiFormat: 'openai',
      baseUrl: upstream.image,
      apiKey: upstream.imageKey
    })
    await stop()
    const w = await start()
    await picker(w).click()
    await w
      .getByRole('menu', { name: '使用的模型' })
      .getByRole('group', { name: '对话模型', exact: true })
      .getByRole('menuitem', { name: new RegExp(batchChat) })
      .click()
    await expect(picker(w)).toContainText(batchChat)
    await send(w, requests.seed, true)
    await expect(active(w)).toHaveCount(1)
    session = (await active(w).getAttribute('data-task-id'))!
    await wire('seed', 1, [])
    const base = await collect(w, undefined)
    await expect(imageCard(w, base.items[0])).toBeVisible()
    await showCanvas(w)
    await expect(tiles(w, 'image')).toHaveCount(1)
    const baseline = await nodeId(originalNode(w, base.items[0]))
    const baselineBox = await originalNode(w, base.items[0]).evaluate(node => ({
      x: parseFloat(getComputedStyle(node).left), y: parseFloat(getComputedStyle(node).top),
      width: parseFloat(getComputedStyle(node).width)
    }))
    stage = '一个用户回合的三帧：画布立即占位、分帧推进并复用刚完成的实际原件'
    await send(w, requests.sequence)
    await wire('sequence', 1, [source('seed', 1)])
    await expect(progress(w)).toBeVisible()
    await expect(progress(w)).toContainText('正在生成第 1 帧')
    await expect(progress(w)).toContainText('已完成 0 / 3')
    await expect(place(w, 1, 'running')).toBeVisible()
    await expect(place(w, 2, 'queued')).toBeVisible()
    await expect(place(w, 3, 'queued')).toBeVisible()
    const labelSize = await place(w, 1, 'running').evaluate((node) => {
      const zoom = node.getBoundingClientRect().width / (node as HTMLElement).offsetWidth
      const actual = (s: string): number =>
        parseFloat(getComputedStyle(node.querySelector(s)!).fontSize) * zoom
      return {
        zoom,
        status: actual('.session-canvas__frame-body > span:last-child'),
        number: actual('.session-canvas__caption > span')
      }
    })
    expect(labelSize.status).toBeGreaterThanOrEqual(10)
    expect(labelSize.number).toBeGreaterThanOrEqual(9)
    const slots = [] as { id: string; xy: { x: number; y: number } }[]
    for (const n of [1, 2, 3])
      slots.push({ id: await nodeId(place(w, n)), xy: await position(place(w, n)) })
    expect(await position(originalNode(w, base.items[0]))).toEqual({ x: baselineBox.x, y: baselineBox.y })
    expect(slots[0].xy.x).toBe(baselineBox.x + baselineBox.width + 72)
    expect(slots[0].xy.y).toBe(baselineBox.y)
    await expect.poll(() => arrowLinks(w)).toEqual([baseline + '>' + slots[0].id])
    await selectFrame(
      w,
      place(w, 1),
      upstream.wires.find((r) => r.scenario === 'sequence' && r.frame === 1)!.prompt
    )
    await shot(w, '01-three-placeholders')
    await blank(w)
    for (const n of [1, 2]) {
      upstream.release(scenes.sequence[n - 1])
      await wire('sequence', n + 1, [source('sequence', n)])
      await expect(progress(w)).toContainText('正在生成第 ' + (n + 1) + ' 帧')
      await expect(progress(w)).toContainText('已完成 ' + n + ' / 3')
      await expect(tile(w, slots[n - 1].id)).toHaveAttribute('data-canvas-node', 'image')
      await sameSlot(tile(w, slots[n - 1].id), slots[n - 1])
      await expect(place(w, n + 1, 'running')).toBeVisible()
      await expect.poll(() => arrowLinks(w)).toEqual([
        baseline + '>' + slots[0].id,
        ...(n === 1 ? [slots[0].id + '>' + slots[1].id] : [slots[0].id + '>' + slots[1].id, slots[1].id + '>' + slots[2].id])
      ].sort())
      await selectFrame(
        w,
        place(w, n + 1),
        upstream.wires.find((r) => r.scenario === 'sequence' && r.frame === n + 1)!.prompt
      )
      if (n === 1) await shot(w, '02-frame-two-running')
      await blank(w)
    }
    const sequenceRunId = (await snap(w, session)).run?.runId
    if (!sequenceRunId || sequenceRunId === base.runId) throw Error('Missing active sequence run')
    const sequenceGallery = gallery(w, { sessionId: session, runId: sequenceRunId })
    const sequenceThumbs = galleryRail(sequenceGallery).getByRole('button')
    const sequenceMain = galleryMain(sequenceGallery)
    await expect(sequenceMain).toHaveCount(1)
    await expect(sequenceThumbs).toHaveCount(2)
    await sequenceThumbs.nth(1).click()
    await expect(sequenceThumbs.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect(sequenceMain.locator('figcaption')).toContainText('2 / 2')
    const selectedWhileRunning = await sequenceMain.getAttribute('data-final-result-item')
    upstream.release(scenes.sequence[2])
    const seq = await collect(w, base.runId)
    expect(seq.items).toHaveLength(3)
    expect(selectedWhileRunning).toBe(seq.items[1].id)
    await expect(sequenceThumbs).toHaveCount(3)
    await expect(galleryRail(sequenceGallery).locator('[aria-pressed="true"]')).toHaveCount(1)
    await expect(sequenceThumbs.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect(sequenceMain).toHaveAttribute('data-final-result-item', seq.items[1].id)
    await expect(sequenceMain.locator('figcaption')).toContainText('2 / 3')
    await w.setViewportSize({ width: 1920, height: 930 })
    try { await checkGalleryLayout(sequenceGallery, seq) }
    finally { await w.setViewportSize({ width: 1440, height: 930 }) }
    await expect(progress(w)).toHaveCount(0)
    await expect(unfinished(w)).toHaveCount(0)
    for (const [i, item] of seq.items.entries()) {
      await fetchFile(w, session, fixture, seq, item, source('sequence', i + 1))
      await sameSlot(originalNode(w, item), slots[i])
    }
    const ids = slots.map((s) => s.id),
      links = [baseline + '>' + ids[0], ids[0] + '>' + ids[1], ids[1] + '>' + ids[2]].sort()
    await expect.poll(() => arrowLinks(w)).toEqual(links)
    await expect(
      work(w).getByRole('article', { name: '用户消息' }).filter({ hasText: requests.sequence })
    ).toHaveCount(1)
    await selectFrame(w, originalNode(w, seq.items[2]), scenes.sequence[2])
    const details = promptBubble(w)
    await expect(detailRow(details, '文件名')).toHaveText(seq.items[2].name)
    await expect(detailRow(details, '格式')).toHaveText('PNG')
    await expect(detailRow(details, '像素尺寸')).toHaveText('240 × 160')
    await expect(detailRow(details, '文件大小').locator('span')).toHaveAttribute('title', `${seq.items[2].size.toLocaleString()} 字节`)
    await expect(detailRow(details, '帧号')).toHaveText('第 3 帧')
    await expect(detailRow(details, '使用模型')).toHaveText(batchModel)
    await expect(detailRow(details, '参考图').getByRole('listitem')).toHaveText([`${seq.items[1].name} · 会话原图`])
    await expect(detailRow(details, '更新时间')).toContainText(/\d{4}-\d{2}-\d{2}/)
    await expect(detailRow(details, '整批耗时')).toContainText(/秒/)
    await expect(detailRow(details, '本帧请求耗时')).toContainText(/秒/)
    await expect(detailRow(details, '本帧请求耗时').locator('span')).toHaveAttribute('title', /收齐原图并完成格式校验/)
    expect(seq.items[2].imageFrame?.durationMs).toBeGreaterThan(0)
    expect(seq.items[2].imageFrame?.durationMs).toBeLessThan(10_000)
    await expect(detailRow(details, '出图耗时')).toHaveCount(0)
    await expect(detailRow(details, '本轮耗时')).toContainText(/秒/)
    const loadCount = upstream.attempts.filter(call => call.scenario === 'sequence' && call.tool === 'load_tools').length
    const expectedTokens = await w.evaluate(total => total.toLocaleString(), 2250 + 110 * loadCount)
    await expect(detailRow(details, 'Token')).toHaveText(expectedTokens)
    await expect(detailRow(details, 'Token').locator('span')).toHaveAttribute('title', /可能包含估算/)
    await shot(w, '03-three-complete')
    await blank(w)
    stage = '四张独立图突破三张限制按顺序连续出图且没有父线；查看器按实际来源翻页'
    await send(w, requests.independent)
    const independent = await collect(w, seq.runId)
    expect(independent.items).toHaveLength(4)
    expect(independent.items.map((item) => item.imageFrame?.index)).toEqual([1, 2, 3, 4])
    for (const n of [1, 2, 3, 4]) await wire('independent', n, [])
    expect(upstream.wires.filter((r) => r.scenario === 'independent')).toHaveLength(4)
    for (const [i, item] of independent.items.entries()) {
      await fetchFile(w, session, fixture, independent, item, source('independent', i + 1))
    }
    await expect.poll(() => arrowLinks(w)).toEqual(links)
    await expect(tiles(w, 'image')).toHaveCount(8)
    await navigate(w, seq.items, independent.items[0])
    // Enter through the conversation itself. The original from the previous turn is also part of this four-picture lineage.
    const dialog = (item: FinalResultItem): Locator =>
      w.getByRole('dialog', { name: item.name, exact: true })
    const fromChat = async (result: FinalResult, item: FinalResultItem): Promise<void> => {
      const figure = await pickGalleryImage(w, result, item, evidence)
      const button = figure.getByRole('button', { name: '查看原图：' + item.name, exact: true })
      await clickChatButton(w, button, evidence)
      await expect(dialog(item)).toBeVisible()
    }
    await fromChat(seq, seq.items[1])
    await originalPixels(dialog(seq.items[1]), seq.items[1])
    await expect(dialog(seq.items[1]).getByLabel('图片位置 2 / 3', { exact: true })).toBeVisible()
    await expect(
      dialog(seq.items[1]).getByRole('button', { name: '上一张', exact: true })
    ).toBeEnabled()
    await expect(
      dialog(seq.items[1]).getByRole('button', { name: '下一张', exact: true })
    ).toBeEnabled()
    // Hidden test windows may update a composited surface a frame after DOM paint. Capture the visible overlay itself.
    await expect
      .poll(async () => darkBackdrop(await shot(w, '03b-chat-original-navigation')), {
        timeout: 10000,
        intervals: [80, 160, 300]
      })
      .toBe(true)
    // Conversation navigation follows this result's ordered delivery list, not the canvas lineage.
    await w.keyboard.press('ArrowRight')
    await originalPixels(dialog(seq.items[2]), seq.items[2])
    await expect(dialog(seq.items[2]).getByLabel('图片位置 3 / 3', { exact: true })).toBeVisible()
    await expect(dialog(seq.items[2]).getByRole('button', { name: '下一张', exact: true })).toBeDisabled()
    await w.keyboard.press('ArrowRight')
    await expect(dialog(seq.items[2])).toBeVisible()
    await dialog(seq.items[2]).getByRole('button', { name: '上一张', exact: true }).click()
    await expect(dialog(seq.items[1])).toBeVisible()
    await w.keyboard.press('ArrowLeft')
    await originalPixels(dialog(seq.items[0]), seq.items[0])
    await expect(dialog(seq.items[0]).getByLabel('图片位置 1 / 3', { exact: true })).toBeVisible()
    await expect(dialog(seq.items[0]).getByRole('button', { name: '上一张', exact: true })).toBeDisabled()
    await w.keyboard.press('Escape')
    await expect(dialog(seq.items[1])).toHaveCount(0)
    await fromChat(independent, independent.items[1])
    await expect(dialog(independent.items[1]).getByLabel('图片位置 2 / 4', { exact: true })).toBeVisible()
    await expect(dialog(independent.items[1]).getByRole('button', { name: '下一张', exact: true })).toBeEnabled()
    await w.keyboard.press('ArrowRight')
    await expect(dialog(independent.items[2]).getByLabel('图片位置 3 / 4', { exact: true })).toBeVisible()
    await w.keyboard.press('ArrowLeft')
    await expect(dialog(independent.items[1])).toBeVisible()
    await w.keyboard.press('ArrowLeft')
    await expect(dialog(independent.items[0]).getByLabel('图片位置 1 / 4', { exact: true })).toBeVisible()
    await expect(dialog(independent.items[0]).getByRole('button', { name: '上一张', exact: true })).toBeDisabled()
    await w.keyboard.press('Escape')
    await expect(dialog(independent.items[1])).toHaveCount(0)
    stage = '第二帧图像服务拒绝：保留第一张原件，后续帧不发送，不伪装成成功'
    await send(w, requests.failure)
    await wire('failure', 1, [])
    await expect(place(w, 1, 'running')).toBeVisible()
    await expect(place(w, 1, 'running').getByRole('button', { name: '从画布移除', exact: true })).toHaveCount(0)
    await expect(place(w, 2, 'queued').getByRole('button', { name: '从画布移除', exact: true })).toHaveCount(0)
    upstream.release(scenes.failure[0])
    await wire('failure', 2, [source('failure', 1)])
    await expect(place(w, 2, 'running')).toBeVisible()
    const failedSecondId = await nodeId(place(w, 2, 'running'))
    const failedFirstId = await nodeId(originalNode(w, (await snap(w, session)).history
      .flatMap(message => message.metadata?.finalResult?.items ?? [])
      .find(item => item.imageFrame?.prompt === scenes.failure[0])!))
    await expect.poll(() => arrowLinks(w)).toContain(failedFirstId + '>' + failedSecondId)
    upstream.release(scenes.failure[1])
    const partial = await collect(w, independent.runId, true)
    expect(partial.items).toHaveLength(1)
    await expect(progress(w)).toContainText('第 2 帧生成失败')
    await expect(progress(w)).toContainText('第 3 帧未执行')
    await expect(progress(w)).not.toContainText('正在生成')
    await expect(work(w).getByText('已生成 1 / 3 张', { exact: true })).toBeVisible()
    await expect(work(w).getByText('出图失败', { exact: true })).toHaveCount(0)
    await fetchFile(w, session, fixture, partial, partial.items[0], source('failure', 1))
    await expect(unfinished(w)).toHaveCount(0)
    await expect(place(w, 2, 'failed')).toBeVisible()
    await expect.poll(() => arrowLinks(w)).not.toContain(failedFirstId + '>' + failedSecondId)
    await expect(place(w, 2, 'failed')).toContainText(/失败|未能/)
    await expect(place(w, 3, 'skipped')).toBeVisible()
    await shot(w, '04-partial-success')
    // Fitting the whole board is an explicit user action; automatic placement never moves the camera
    // away from a selected card just to expose a newly completed result.
    await blank(w)
    await board(w).getByRole('button', { name: '适应全部', exact: true }).click()
    // Terminal failed/skipped frames can be removed via card button or context menu, and undone.
    await place(w, 2, 'failed').click({ position: { x: 12, y: 16 } })
    await place(w, 2, 'failed').getByRole('button', { name: '从画布移除', exact: true }).click()
    await expect(place(w, 2, 'failed')).toHaveCount(0)
    await board(w).getByRole('button', { name: '撤销移除', exact: true }).click()
    await expect(place(w, 2, 'failed')).toBeVisible()
    await place(w, 3, 'skipped').click({ button: 'right', position: { x: 12, y: 16 } })
    await w.getByRole('menuitem', { name: '从画布移除', exact: true }).click()
    await expect(place(w, 3, 'skipped')).toHaveCount(0)
    await blank(w)
    expect(upstream.wires.filter((r) => r.scenario === 'failure').map((r) => r.frame)).toEqual([
      1, 2
    ])
    stage = '重启后同轮三张、部分成果、真实提示和可翻看的原图依然存在'
    const total = upstream.wires.length
    await stop()
    const restored = await start()
    await work(restored)
      .locator(
        '.work-sidebar__task-row[data-task-id=' + JSON.stringify(session) + '] .work-sidebar__task'
      )
      .click()
    await showCanvas(restored)
    await expect(tiles(restored, 'image')).toHaveCount(9)
    await expect(unfinished(restored)).toHaveCount(0)
    await expect(place(restored, 2, 'failed')).toBeVisible()
    await expect(place(restored, 3, 'skipped')).toHaveCount(0)
    await expect.poll(() => arrowLinks(restored)).toEqual(links)
    const history = publications(await snap(restored, session))
    expect(
      history.filter((r) => r.runId === seq.runId).map((r) => r.items.map((it) => it.assetId))
    ).toEqual([seq.items.map((it) => it.assetId)])
    expect(history.find((r) => r.runId === partial.runId)?.items.map((it) => it.assetId)).toEqual([
      partial.items[0].assetId
    ])
    await restored.setViewportSize({ width: 1140, height: 850 })
    await board(restored).getByRole('button', { name: '适应全部', exact: true }).click()
    await selectFrame(restored, originalNode(restored, seq.items[1]), scenes.sequence[1])
    await promptBubble(restored).getByRole('button', { name: '关闭详情', exact: true }).click()
    await expect(promptBubble(restored)).toHaveCount(0)
    await selectFrame(restored, originalNode(restored, seq.items[2]), scenes.sequence[2])
    await shot(restored, '05-reopened-narrow-prompt')
    await blank(restored)
    await navigate(restored, seq.items, independent.items[0])
    expect(upstream.errors).toEqual([])
    expect(upstream.wires).toHaveLength(total)
    stage = '直接选择图像模型，自然语言要求两个画面：预留两处并从真实上一幅图延续'
    await picker(restored).click()
    await restored
      .getByRole('menu', { name: '使用的模型' })
      .getByRole('group', { name: '图像模型', exact: true })
      .getByRole('menuitem', { name: new RegExp(batchModel) })
      .click()
    await expect(picker(restored)).toContainText(batchModel)
    await input(restored).fill(requests.direct)
    await work(restored).getByRole('button', { name: '生成图片', exact: true }).click()
    const directFrame = async (n: number, parent: Buffer): Promise<string> => {
      await expect
        .poll(
          () => {
            if (upstream.errors.length) throw Error(upstream.errors.join('; '))
            return upstream.wires.filter((r) => r.scenario === 'direct' && r.frame === n).length
          },
          { timeout: 40000 }
        )
        .toBe(1)
      const wire = upstream.wires.find((r) => r.scenario === 'direct' && r.frame === n)!
      expect(wire).toMatchObject({
        route: '/v1/images/edits',
        count: 1,
        credentialMatched: true,
        refs: [sha(parent)]
      })
      expect(wire.prompt).toContain(requests.direct)
      return wire.prompt
    }
    const directPrompts = [await directFrame(1, source('failure', 1))]
    await expect(place(restored, 1, 'running')).toBeVisible()
    await expect(place(restored, 2, 'queued')).toBeVisible()
    await expect(progress(restored).filter({ hasText: '正在生成第 1 帧' })).toContainText(
      '已完成 0 / 2'
    )
    const directSlots = [
      {
        id: await nodeId(place(restored, 1, 'running')),
        xy: await position(place(restored, 1, 'running'))
      },
      {
        id: await nodeId(place(restored, 2, 'queued')),
        xy: await position(place(restored, 2, 'queued'))
      }
    ]
    await shot(restored, '06-direct-two-frame-wait')
    upstream.release(scenes.direct[0])
    directPrompts.push(await directFrame(2, source('direct', 1)))
    await sameSlot(tile(restored, directSlots[0].id), directSlots[0])
    await expect(place(restored, 2, 'running')).toBeVisible()
    upstream.release(scenes.direct[1])
    const direct = await collect(restored, partial.runId)
    expect(direct.items).toHaveLength(2)
    expect(direct.items.map((i) => i.imageFrame?.prompt)).toEqual(directPrompts)
    expect(directPrompts[0]).not.toBe(directPrompts[1])
    for (const [i, item] of direct.items.entries()) {
      await fetchFile(restored, session, fixture, direct, item, source('direct', i + 1))
      await sameSlot(originalNode(restored, item), directSlots[i])
    }
    expect(upstream.wires).toHaveLength(total + 2)
    expect(upstream.errors).toEqual([])
    stage = '两张有来源的会话参考图合成：跨分支翻原图，收起或移除板卡不丢原图链'
    await restored.setViewportSize({ width: 1440, height: 930 })
    await board(restored).getByRole('button', { name: '适应全部', exact: true }).click()
    if (await promptBubble(restored).count()) await blank(restored)
    await selectFrame(restored, originalNode(restored, direct.items[0]), directPrompts[0])
    await expect(detailRow(promptBubble(restored), '使用模型')).toHaveText(batchModel)
    await blank(restored)
    const parents = [seq.items[1], independent.items[0]]
    const preview = (item: FinalResultItem): Locator =>
      restored.getByRole('dialog', { name: item.name, exact: true })
    const chip = (item: FinalResultItem): Locator =>
      work(restored)
        .locator('.attachment-strip__item')
        .filter({ has: restored.getByRole('img', { name: item.name, exact: true }) })
    await clickChatButton(
      restored,
      (await pickGalleryImage(restored, seq, parents[0], evidence)).getByRole('button', {
        name: '查看原图：' + parents[0].name,
        exact: true
      }),
      evidence
    )
    await originalPixels(preview(parents[0]), parents[0])
    await preview(parents[0]).getByRole('button', { name: '引用到会话', exact: true }).click()
    await expect(preview(parents[0])).toHaveCount(0)
    await expect(chip(parents[0])).toBeVisible()
    // An uploaded byte-for-byte copy of an old output with the same name has no provenance from that output.
    const [chooser] = await Promise.all([
      restored.waitForEvent('filechooser'),
      work(restored).getByRole('button', { name: '添加参考图', exact: true }).click()
    ])
    await chooser.setFiles({
      name: parents[1].name,
      mimeType: 'image/png',
      buffer: source('independent', 1)
    })
    await expect(chip(parents[1])).toBeVisible()
    await input(restored).fill(requests.branch)
    await work(restored).getByRole('button', { name: '按参考图生成', exact: true }).click()
    await wire('branch', 1, [source('sequence', 2), source('independent', 1)])
    const merged = await collect(restored, direct.runId),
      merge = merged.items[0]
    expect(merged.items).toHaveLength(1)
    expect(merged.imageInputs?.map((ref) => ref.sourceImage)).toEqual([
      { runId: seq.runId, assetId: parents[0].assetId },
      undefined
    ])
    const upload = merged.imageInputs![1]
    expect(upload.sourceAttachment?.messageId).toEqual(expect.any(String))
    expect(upload.sourceAttachment?.attachmentId).toEqual(expect.any(String))
    const outputId = await nodeId(
      originalNode(restored, parents[1]).and(board(restored).locator('[data-image-role="output"]'))
    )
    const mergedId = await nodeId(originalNode(restored, merge))
    const uploadedInput = board(restored)
      .locator('[data-image-role="input"]')
      .and(board(restored).getByRole('group', { name: '图片：' + upload.name, exact: true }))
    const uploadedId = await nodeId(uploadedInput)
    expect(await arrowLinks(restored)).toContain(uploadedId + '>' + mergedId)
    expect(await arrowLinks(restored)).not.toContain(outputId + '>' + mergedId)
    await fetchFile(restored, session, fixture, merged, merge, source('branch', 1))
    await uploadedInput.click({ position: { x: 12, y: 16 } })
    const referenceDetails = board(restored).getByRole('region', { name: '图片详情', exact: true })
    await expect(referenceDetails).toBeVisible()
    await expect(detailRow(referenceDetails, '来源')).toHaveText('参考图快照')
    await expect(detailRow(referenceDetails, '像素尺寸')).toHaveText('240 × 160')
    await expect(promptBubble(restored)).toHaveCount(0)
    for (const label of ['使用模型', '更新时间', '出图耗时', '本帧请求耗时', '本轮耗时', 'Token']) {
      await expect(detailRow(referenceDetails, label)).toHaveCount(0)
    }
    await blank(restored)
    // Context menu opened on a canvas image must close on outside canvas click or canvas wheel.
    const menuSurface = restored.getByRole('menu', { name: '画布图片操作', exact: true })
    await originalNode(restored, parents[0]).click({ button: 'right', position: { x: 18, y: 18 } })
    await expect(menuSurface).toBeVisible()
    await blank(restored)
    await expect(menuSurface).toHaveCount(0)

    await originalNode(restored, parents[0]).click({ button: 'right', position: { x: 18, y: 18 } })
    await expect(menuSurface).toBeVisible()
    const vpBox = await board(restored).locator('.session-canvas__viewport').boundingBox()
    if (!vpBox) throw new Error('Missing canvas viewport bounds')
    await restored.mouse.move(vpBox.x + 24, vpBox.y + 80)
    await restored.mouse.wheel(0, -120)
    await expect(menuSurface).toHaveCount(0)

    // Auto-arrange orders linked frames left-to-right with zero overlap.
    await board(restored).getByRole('button', { name: '整理排列', exact: true }).click()
    const readCanvasRects = () => viewport(restored).evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('[data-node-id]')].map((el) => ({
        id: el.dataset.nodeId ?? '',
        x: parseFloat(el.style.left),
        y: parseFloat(el.style.top),
        w: parseFloat(el.style.width),
        h: parseFloat(el.style.height)
      }))
    )
    const expectDisjoint = (rects: Awaited<ReturnType<typeof readCanvasRects>>) => {
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i], b = rects[j]
          expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y,
            `画布卡片不能重叠：${a.id} / ${b.id}`).toBe(true)
        }
      }
    }
    const arrangedRects = await readCanvasRects()
    expectDisjoint(arrangedRects)
    const seqIds = await Promise.all(seq.items.map((item) => nodeId(originalNode(restored, item))))
    const rectById = new Map(arrangedRects.map((r) => [r.id, r]))
    expect(rectById.get(seqIds[0])!.x + rectById.get(seqIds[0])!.w).toBeLessThan(rectById.get(seqIds[1])!.x)
    expect(rectById.get(seqIds[1])!.x + rectById.get(seqIds[1])!.w).toBeLessThan(rectById.get(seqIds[2])!.x)
    expect(rectById.get(seqIds[1])!.x + rectById.get(seqIds[1])!.w).toBeLessThan(rectById.get(mergedId)!.x)
    expect(rectById.get(uploadedId)!.x + rectById.get(uploadedId)!.w).toBeLessThan(rectById.get(mergedId)!.x)

    // Exercise both toolbar selection and the Shift shortcut in the default pan mode.
    const canvas = board(restored)
    const surface = viewport(restored)
    const fitAll = canvas.getByRole('button', { name: '适应全部', exact: true })
    const selectionBar = canvas.getByTestId('canvas-selection-bar')
    const selectModeBtn = canvas.getByTestId('canvas-mode-select')
    const panModeBtn = canvas.getByTestId('canvas-mode-pan')
    const expectSelection = async (ids: readonly string[]): Promise<void> => {
      await expect.poll(() => surface.locator('[data-node-id].is-selected').evaluateAll(elements =>
        elements.map(el => el.getAttribute('data-node-id')).sort()
      )).toEqual([...ids].sort())
    }
    const firstTwo = seqIds.slice(0, 2)
    const marquee = async (shift: boolean): Promise<void> => {
      const bounds = await Promise.all(firstTwo.map(id => tile(restored, id).boundingBox()))
      if (!bounds[0] || !bounds[1]) throw new Error('Missing bounding boxes for marquee selection')
      const [a, b] = bounds
      const left = Math.min(a.x, b.x) - 8, top = Math.min(a.y, b.y) - 8
      const right = Math.max(a.x + a.width, b.x + b.width) + 8, bottom = Math.max(a.y + a.height, b.y + b.height) + 8
      expect(await surface.evaluate((el, point) => {
        const hit = document.elementFromPoint(point.x, point.y)
        return !!hit && el.contains(hit) && !hit.closest('[data-node-id],button,input,textarea')
      }, { x: left, y: top }), '框选应从空白画布开始').toBe(true)
      if (shift) await restored.keyboard.down('Shift')
      try {
        await restored.mouse.move(left, top)
        await restored.mouse.down()
        try {
          await restored.mouse.move(right, bottom, { steps: 6 })
          await expect(canvas.getByTestId('canvas-marquee')).toBeVisible()
        } finally { await restored.mouse.up() }
      } finally { if (shift) await restored.keyboard.up('Shift') }
      await expectSelection(firstTwo)
      await expect(selectionBar).toBeVisible()
      await expect(promptBubble(restored)).toHaveCount(0)
    }
    await fitAll.click()
    await expect(panModeBtn).toHaveAttribute('aria-pressed', 'true')
    await selectModeBtn.click()
    await expect(selectModeBtn).toHaveAttribute('aria-pressed', 'true')
    await marquee(false)
    await panModeBtn.click()
    await expect(panModeBtn).toHaveAttribute('aria-pressed', 'true')
    await blank(restored)
    await expectSelection([])
    await marquee(true)

    const tip = { x: 18, y: 18 }
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    const third = tile(restored, seqIds[2])
    await third.click({ position: tip, modifiers: [modifier] })
    await expectSelection(seqIds)
    await third.click({ position: tip, modifiers: [modifier] })
    await expectSelection(firstTwo)

    // Drag one selected card -> all selected cards move together by the same world delta.
    const posBeforeBatchDrag = await Promise.all([position(tile(restored, seqIds[0])), position(tile(restored, seqIds[1]))])
    const dragBox = await tile(restored, seqIds[0]).boundingBox()
    if (!dragBox) throw new Error('Missing drag card box')
    await restored.mouse.move(dragBox.x + dragBox.width / 2, dragBox.y + dragBox.height / 2)
    await restored.mouse.down()
    await restored.mouse.move(dragBox.x + dragBox.width / 2 + 48, dragBox.y + dragBox.height / 2 + 32, { steps: 5 })
    await restored.mouse.up()
    await expect(board(restored).getByTestId('canvas-selection-bar')).toBeVisible()
    const posAfterBatchDrag = await Promise.all([position(tile(restored, seqIds[0])), position(tile(restored, seqIds[1]))])
    const d0x = posAfterBatchDrag[0].x - posBeforeBatchDrag[0].x
    const d0y = posAfterBatchDrag[0].y - posBeforeBatchDrag[0].y
    const d1x = posAfterBatchDrag[1].x - posBeforeBatchDrag[1].x
    const d1y = posAfterBatchDrag[1].y - posBeforeBatchDrag[1].y
    expect(Math.abs(d0x)).toBeGreaterThan(5)
    expect(Math.abs(d0x - d1x)).toBeLessThan(2)
    expect(Math.abs(d0y - d1y)).toBeLessThan(2)

    await expectSelection(firstTwo)
    await fitAll.click()
    const first = tile(restored, firstTwo[0]), second = tile(restored, firstTwo[1])
    await second.click({ position: tip })
    await expectSelection([firstTwo[1]])
    await expect(second).toBeFocused()
    await restored.keyboard.press('Shift+ArrowDown')
    await first.click({ position: tip, modifiers: [modifier] })
    await expectSelection(firstTwo)

    const beforeLocalArrange = await readCanvasRects()
    const unselectedBefore = beforeLocalArrange.filter(r => !firstTwo.includes(r.id))
    expect(unselectedBefore.map(r => r.id)).toContain(mergedId)
    const selectedBefore = beforeLocalArrange.filter(r => firstTwo.includes(r.id))
    await canvas.getByTestId('canvas-arrange-selected').click()
    await expect.poll(async () => (await readCanvasRects()).filter(r => firstTwo.includes(r.id))).not.toEqual(selectedBefore)
    const locallyArranged = await readCanvasRects()
    expect(locallyArranged.filter(r => !firstTwo.includes(r.id))).toEqual(unselectedBefore)
    expectDisjoint(locallyArranged)
    const localFirst = locallyArranged.find(r => r.id === firstTwo[0])!
    const localSecond = locallyArranged.find(r => r.id === firstTwo[1])!
    expect(localFirst.x + localFirst.w).toBeLessThan(localSecond.x)
    await expectSelection(firstTwo)

    await fitAll.click()
    await first.click({ button: 'right', position: tip })
    const multiMenu = restored.getByRole('menu', { name: '画布多选操作', exact: true })
    await expect(multiMenu).toBeVisible()
    await restored.keyboard.press('Escape')
    await expect(multiMenu).toHaveCount(0)
    await expectSelection(firstTwo)
    await first.click({ button: 'right', position: tip })
    await multiMenu.getByRole('menuitem', { name: /从画布移除所选/ }).click()
    await expect.poll(async () => (await readCanvasRects()).map(r => r.id)).toEqual(unselectedBefore.map(r => r.id))
    await canvas.getByRole('button', { name: '撤销移除', exact: true }).click()
    const originalIds = locallyArranged.map(r => r.id).sort()
    await expect.poll(async () => (await readCanvasRects()).map(r => r.id).sort()).toEqual(originalIds)
    await expectSelection(firstTwo)

    await blank(restored)
    await expect(surface).toBeFocused()
    await restored.keyboard.press(`${modifier}+a`)
    await expectSelection(originalIds)
    await restored.keyboard.press('Escape')
    await expectSelection([])
    await canvas.getByRole('button', { name: '添加便签', exact: true }).click()
    const noteBox = canvas.locator('[data-canvas-node="note"] textarea').last()
    const noteText = '多选便签测试'
    await noteBox.fill(noteText)
    await restored.keyboard.press(`${modifier}+a`)
    await expect.poll(() => noteBox.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([0, noteText.length])
    await expect(selectionBar).toHaveCount(0)
    await canvas.locator('[data-canvas-node="note"]').last().getByRole('button', { name: '从画布移除', exact: true }).click()
    await blank(restored)
    await fitAll.click()

    const sourceMsg = work(restored)
      .getByRole('article', { name: '用户消息', exact: true })
      .filter({ hasText: requests.branch })
    expect(upload.sourceAttachment?.messageId).toBe(await sourceMsg.getAttribute('data-message-id'))
    // Observe the real key target after menu dismissal; never give the viewer focus from the test.
    const branchKey = async (key: 'ArrowLeft' | 'ArrowRight'): Promise<void> => {
      const probe = await restored.evaluateHandle(() => {
        const describe = (element: EventTarget | null): string | null =>
          element instanceof Element
            ? [element.tagName, element.className, element.getAttribute('aria-label')]
                .filter(Boolean)
                .join(' ')
            : null
        const state = (): {
          focus: string | null
          insideDialog: boolean
          dialogs: (string | null)[]
          overlays: (string | null)[][]
        } => ({
          focus: describe(document.activeElement),
          insideDialog: Boolean(document.activeElement?.closest('[role="dialog"]')),
          dialogs: [...document.querySelectorAll('[role="dialog"]')].map(
            (d) => d.getAttribute('aria-label') ?? d.getAttribute('aria-labelledby')
          ),
          overlays: [...document.querySelectorAll('[data-overlay-id]')].map((e) => [
            e.getAttribute('data-overlay-id'),
            e.getAttribute('data-motion-state')
          ])
        })
        const atStart = state()
        const keydowns: Array<{
          key: string
          target: string | null
          handled: boolean
          focus: ReturnType<typeof state>
        }> = []
        const record = (event: KeyboardEvent): void => {
          keydowns.push({
            key: event.key,
            target: describe(event.target),
            handled: event.defaultPrevented,
            focus: state()
          })
        }
        window.addEventListener('keydown', record, true)
        return {
          finish() {
            window.removeEventListener('keydown', record, true)
            return { atStart, keydowns, after: state() }
          }
        }
      })
      try {
        await restored.keyboard.press(key)
      } finally {
        appendFileSync(
          join(evidence, 'branch-keys.jsonl'),
          JSON.stringify({ key, ...(await probe.evaluate((o) => o.finish())) }) + '\n'
        )
        await probe.dispose()
      }
    }
    const picturedMenus = new Set<'派生' | '来源'>()
    const related = async (
      current: FinalResultItem,
      which: '派生' | '来源',
      item: FinalResultItem
    ): Promise<void> => {
      const btn = preview(current).getByRole('button', { name: '关联图片', exact: true })
      await expect(btn).toBeEnabled()
      await btn.click()
      const menu = restored.getByRole('menu', { name: '关联图片', exact: true })
      await expect(menu).toBeVisible()
      if (!picturedMenus.has(which)) {
        const row = menu.getByRole('menuitem').first()
        await expect
          .poll(() =>
            row.evaluate((el) => {
              const panel = el.closest('[data-motion-state]'),
                r = el.getBoundingClientRect()
              return (
                panel?.getAttribute('data-motion-state') === 'open' &&
                Number(getComputedStyle(panel).opacity) >= 0.99 &&
                el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
              )
            })
          )
          .toBe(true)
        await shot(restored, which === '来源' ? '07b-choose-source' : '07a-choose-derivative')
        picturedMenus.add(which)
      }
      await menu
        .getByRole('menuitem', { name: new RegExp('^' + which + '\\s*\\d') })
        .filter({ hasText: item.name })
        .click()
      await originalPixels(preview(item), item)
    }
    await clickChatButton(
      restored,
      sourceMsg.getByRole('button', { name: '查看 ' + parents[0].name, exact: true }),
      evidence
    )
    await originalPixels(preview(parents[0]), parents[0])
    await related(parents[0], '派生', merge)
    await branchKey('ArrowLeft')
    await originalPixels(preview(parents[0]), parents[0])
    await branchKey('ArrowRight')
    await originalPixels(preview(merge), merge)
    await related(merge, '来源', upload)
    await branchKey('ArrowRight')
    await originalPixels(preview(merge), merge)
    await restored.keyboard.press('Escape')
    await expect(preview(merge)).toHaveCount(0)
    await clickChatButton(
      restored,
      sourceMsg.getByRole('button', { name: '查看 ' + parents[1].name, exact: true }),
      evidence
    )
    await originalPixels(preview(upload), upload)
    await preview(upload).getByRole('button', { name: '下一张', exact: true }).click()
    await originalPixels(preview(merge), merge)
    await restored.keyboard.press('Escape')
    await expect(preview(merge)).toHaveCount(0)
    const independentOriginal = tile(restored, outputId)
    await independentOriginal.hover()
    await independentOriginal.getByRole('button', { name: '查看原图：' + parents[1].name, exact: true }).click()
    const independentViewer = preview(parents[1])
    await originalPixels(independentViewer, parents[1])
    await expect(independentViewer.getByRole('button', { name: /^(上一张|下一张|关联图片)$/ })).toHaveCount(0)
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      await restored.keyboard.press(key)
      await expect(independentViewer).toBeVisible()
    }
    await restored.keyboard.press('Escape')
    await expect(independentViewer).toHaveCount(0)
    await blank(restored)
    await originalNode(restored, parents[0]).click({ button: 'right' })
    await restored.getByRole('menuitem', { name: '从画布移除', exact: true }).click()
    await expect(originalNode(restored, parents[0])).toHaveCount(0)
    await clickChatButton(
      restored,
      sourceMsg.getByRole('button', { name: '查看 ' + parents[0].name, exact: true }),
      evidence
    )
    await originalPixels(preview(parents[0]), parents[0])
    await related(parents[0], '派生', seq.items[2])
    await branchKey('ArrowLeft')
    await originalPixels(preview(parents[0]), parents[0])
    await restored.keyboard.press('Escape')
    await expect(preview(parents[0])).toHaveCount(0)
    await expect(originalNode(restored, parents[0])).toHaveCount(0)
    expect(upstream.wires).toHaveLength(total + 3)
    expect(upstream.errors).toEqual([])
    writeFileSync(
      join(evidence, 'accepted.json'),
      JSON.stringify(
        {
          realElectron: true,
          engineLaunches,
          storage: 'isolated SQLite',
          upstream: 'loopback HTTP',
          userMessagesInSequence: 1,
          uncappedBatchFrames: independent.items.length,
          directTwoFramePrompts: directPrompts,
          perFrameReferences: upstream.wires,
          sequenceSlots: slots,
          actualWaitingFontCssPixels: labelSize,
          sequenceArrows: links,
          independent: independent.items.length,
          partialKept: partial.items.length,
          noFakeWaitingAfterRestart: true,
          promptUnderCardChecked: true,
          originalNavigation:
            'conversation deliveries follow the current batch; canvas and sent references follow lineage without linking independent originals by name or pixels',
          branches:
            'verified viewer reference + independent original upload with matching name/hash; 2 parents/children, removal retains history',
          viewerPixels:
            'decoded original RGBA SHA-256 and center hit for adjacent frames; screenshot backdrop sampled',
          conversationFrameProgress:
            '0/3, 1/3, 2/3; completion removed; partial 1/3 receipt explicit',
          chatModelCalls: upstream.attempts
        },
        null,
        2
      )
    )
  } catch (e) {
    writeFileSync(
      join(evidence, 'failure.json'),
      JSON.stringify(
        {
          stage,
          errors: upstream.errors,
          wires: upstream.wires,
          toolAttempts: upstream.attempts,
          toolResults: upstream.results
        },
        null,
        2
      )
    )
    if (page && !page.isClosed()) {
      const health = await page
        .evaluate(async () => {
          const { phase, mode, error, buildId, version, runtimeSource, adopted } =
            await window.aether.engine.getSnapshot()
          return { phase, mode, error, buildId, version, runtimeSource, adopted }
        })
        .catch(() => null)
      if (health)
        writeFileSync(join(evidence, 'failure-engine.json'), JSON.stringify(health, null, 2))
      await shot(page, 'failure').catch(() => {})
      writeFileSync(
        join(evidence, 'failure-ui.txt'),
        await page
          .locator('body')
          .ariaSnapshot({ timeout: 3000 })
          .catch(() => '')
      )
      if (session)
        writeFileSync(
          join(evidence, 'failure-model.json'),
          JSON.stringify(
            await snap(page, session)
              .then((s) => ({ run: s.run, result: publications(s) }))
              .catch(() => ({})),
            null,
            2
          )
        )
    }
    throw e
  } finally {
    upstream.releaseAll()
    try {
      await stop()
    } finally {
      await upstream.close()
      removeFixture(fixture, fixtures)
      if (
        dirname(realpathSync(fixtures)) === realpathSync(dir) &&
        !lstatSync(fixtures).isSymbolicLink() &&
        !readdirSync(fixtures).length
      )
        rmdirSync(fixtures)
    }
  }
})
