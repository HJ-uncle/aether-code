import { expect, type Locator, type Page } from '@playwright/test'

type Point = { x: number; y: number }
type Camera = Point & { width: number }
type Bounds = Camera & { height: number }

// Read the real board via accessible controls, hit testing and screen geometry. Reading the saved
// document directly would miss broken pointer events or cards that never painted.
export const board = (p: Page): Locator => p.getByRole('region', { name: 'AI 画布', exact: true })
export const viewport = (p: Page): Locator => board(p).getByTestId('ai-canvas-viewport')
export const tiles = (p: Page, kind: 'image' | 'note'): Locator =>
  viewport(p).locator('[data-canvas-node="' + kind + '"]')
export const tile = (p: Page, id: string): Locator =>
  viewport(p).locator('[data-node-id=' + JSON.stringify(id) + ']')
const canvasTab = (p: Page): Locator =>
  p
    .getByRole('tablist', { name: '已打开的工作区', exact: true })
    .getByRole('tab', { name: 'AI 画布', exact: true })
const button = (p: Page, name: string): Locator => board(p).getByRole('button', { name, exact: true })
export async function activeCanvas(p: Page): Promise<void> {
  await expect(canvasTab(p)).toHaveAttribute('aria-selected', 'true')
  await expect(viewport(p)).toBeVisible()
}
export async function showCanvas(p: Page): Promise<void> {
  if (await canvasTab(p).isVisible()) await canvasTab(p).click()
  else {
    await p.getByRole('button', { name: '更多工作区', exact: true }).click()
    const menu = p.getByRole('menu', { name: '更多工作区', exact: true })
    const item = menu.getByRole('menuitem', { name: /^AI 画布(?:\s|$)/ })
    if (await item.count()) {
      await item.click()
    } else {
      await p.keyboard.press('Escape')
      await p.locator('.menu-bar__menus').getByRole('button', { name: '查看', exact: true }).click()
      await p.getByRole('menu', { name: '查看', exact: true }).getByRole('menuitem', { name: '工作区', exact: true }).hover()
      await p.getByRole('menu', { name: '工作区', exact: true }).getByRole('menuitem', { name: 'AI 画布', exact: true }).click()
    }
  }
  await activeCanvas(p)
}
export async function nodeId(node: Locator): Promise<string> {
  const id = await node.getAttribute('data-node-id')
  if (!id) throw Error('A visible canvas node is missing its identity.')
  return id
}
const box = async (element: Locator): Promise<Bounds> => {
  const rect = await element.boundingBox()
  if (!rect) throw Error('Canvas surface is not visible.')
  return rect
}
export async function canvasLayout(p: Page, ids: string[]): Promise<Point[]> {
  const rectangles = await Promise.all(ids.map((id) => box(tile(p, id)))),
    first = rectangles[0]
  // Image cards settle to their decoded aspect ratio after reopening. Camera stability is
  // checked separately; normalizing by the first card width would report that size change as motion.
  return rectangles.map((rect) => ({
    x: rect.x - first.x,
    y: rect.y - first.y
  }))
}
export async function compareLayout(p: Page, ids: string[], saved: Point[]): Promise<void> {
  await expect
    .poll(async () => {
      const current = await canvasLayout(p, ids)
      return Math.max(
        ...current.flatMap((point, i) => [
          Math.abs(point.x - saved[i].x),
          Math.abs(point.y - saved[i].y)
        ])
      )
    })
    .toBeLessThan(0.05)
}
async function blankPoint(surface: Locator): Promise<Point> {
  return surface.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    for (const fy of [0.76, 0.62, 0.26, 0.45, 0.84, 0.15])
      for (const fx of [0.25, 0.6, 0.43, 0.76, 0.12, 0.88]) {
        const x = rect.left + rect.width * fx,
          y = rect.top + rect.height * fy,
          hit = document.elementFromPoint(x, y)
        if (
          hit &&
          el.contains(hit) &&
          !hit.closest('[data-canvas-node], button, textarea, input, [role="toolbar"]') &&
          x + 33 < rect.right &&
          y + 26 < rect.bottom
        )
          return { x, y }
      }
    throw Error('No unoccupied area of the board is available for dragging the canvas.')
  })
}
async function mouseDrag(p: Page, start: Point, dx: number, dy: number): Promise<void> {
  await p.mouse.move(start.x, start.y)
  await p.mouse.down()
  try {
    await p.mouse.move(start.x + dx, start.y + dy, { steps: 8 })
  } finally {
    await p.mouse.up()
  }
}
export async function tryBoardGestures(p: Page, first: string, second: string): Promise<void> {
  const a = tile(p, first),
    b = tile(p, second),
    surface = viewport(p)
  await button(p, '适应全部').click()
  const pa = await box(a),
    pb = await box(b)
  // Two new cards share a row and do not cover each other, even when they have identical pixels.
  expect(Math.min(pa.y + pa.height, pb.y + pb.height) - Math.max(pa.y, pb.y)).toBeGreaterThan(4)
  expect(pa.x + pa.width <= pb.x + 2 || pb.x + pb.width <= pa.x + 2).toBe(true)
  const dragPoint = await a.evaluate((el) => {
    const r = el.getBoundingClientRect()
    for (const [fx, fy] of [
      [0.42, 0.09],
      [0.55, 0.48],
      [0.12, 0.12],
      [0.22, 0.84]
    ]) {
      const x = r.left + r.width * fx,
        y = r.top + r.height * fy,
        hit = document.elementFromPoint(x, y)
      if (hit && el.contains(hit) && !hit.closest('button,textarea,input,a')) return { x, y }
    }
    throw Error('The image card has no draggable surface.')
  })
  await p.mouse.move(dragPoint.x, dragPoint.y)
  await p.mouse.down()
  await p.mouse.move(dragPoint.x + 34, dragPoint.y + 28, { steps: 8 })
  const world = surface.locator('.session-canvas__world')
  await expect(surface).toHaveClass(/is-dragging/)
  await expect(surface).not.toHaveClass(/is-camera-moving/)
  await expect(world).toHaveCSS('will-change', 'auto')
  await p.mouse.up()
  await expect(surface).not.toHaveClass(/is-dragging/)
  await expect.poll(async () => (await box(a)).x - pa.x).toBeGreaterThan(18)
  await expect.poll(async () => (await box(a)).y - pa.y).toBeGreaterThan(12)
  expect(Math.abs((await box(b)).x - pb.x)).toBeLessThan(3)
  const beforePan = [await box(a), await box(b)],
    empty = await blankPoint(surface)
  await p.mouse.move(empty.x, empty.y)
  await p.mouse.down()
  await p.mouse.move(empty.x + 32, empty.y + 24, { steps: 8 })
  await expect(surface).toHaveClass(/is-dragging/)
  await expect(surface).toHaveClass(/is-camera-moving/)
  await expect(world).toHaveCSS('will-change', 'transform')
  await p.mouse.up()
  await expect(surface).not.toHaveClass(/is-dragging/)
  await expect(surface).not.toHaveClass(/is-camera-moving/)
  await expect(world).toHaveCSS('will-change', 'auto')
  for (const [i, node] of [a, b].entries()) {
    await expect.poll(async () => (await box(node)).x - beforePan[i].x).toBeGreaterThan(15)
    await expect.poll(async () => (await box(node)).y - beforePan[i].y).toBeGreaterThan(10)
  }
  const beforeWheel = (await box(a)).width,
    wheel = await blankPoint(surface)
  await p.mouse.move(wheel.x, wheel.y)
  await p.mouse.wheel(0, -120)
  await expect.poll(async () => (await box(a)).width).toBeGreaterThan(beforeWheel + 2)
  const afterWheel = (await box(a)).width
  await button(p, '放大').click()
  await expect.poll(async () => (await box(a)).width).toBeGreaterThan(afterWheel + 1)
  const larger = (await box(a)).width
  await button(p, '缩小').click()
  await expect.poll(async () => (await box(a)).width).toBeLessThan(larger - 1)
  await button(p, '适应全部').click()
  const frame = await box(surface)
  for (const node of [a, b]) {
    const r = await box(node)
    expect(r.x).toBeGreaterThanOrEqual(frame.x - 2)
    expect(r.y).toBeGreaterThanOrEqual(frame.y - 2)
    expect(r.x + r.width).toBeLessThanOrEqual(frame.x + frame.width + 2)
    expect(r.y + r.height).toBeLessThanOrEqual(frame.y + frame.height + 2)
  }
}

// A custom pan and zoom must survive remount/restart; auto-fitting the same nodes is not equivalent.
// Notes retain their authored dimensions, unlike image cards measured from decoded thumbnails.
async function observedCamera(p: Page, id: string): Promise<Camera> {
  const [r, frame] = await Promise.all([box(tile(p, id)), box(viewport(p))])
  const transform = await viewport(p).locator('.session-canvas__world').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a)
  return { x: r.x - frame.x, y: r.y - frame.y, width: 240 * transform }
}
export async function chooseCameraToRestore(p: Page, id: string): Promise<Camera> {
  const before = await observedCamera(p, id)
  await button(p, '缩小').click()
  await expect.poll(async () => (await observedCamera(p, id)).width).toBeLessThan(before.width - 1)
  const from = await observedCamera(p, id),
    start = await blankPoint(viewport(p))
  await mouseDrag(p, start, 25, 20)
  await expect.poll(async () => (await observedCamera(p, id)).x - from.x).toBeGreaterThan(12)
  return observedCamera(p, id)
}
export async function compareCamera(
  p: Page,
  id: string,
  camera: Camera
): Promise<void> {
  await expect
    .poll(async () => {
      const r = await observedCamera(p, id)
      return Math.max(
        Math.abs(r.x - camera.x),
        Math.abs(r.y - camera.y),
        Math.abs(r.width - camera.width)
      )
    })
    .toBeLessThan(4)
}
