// The visible arrow is allowed only in a corridor between card faces; drag positions are in the same canvas coordinates.
import { test, expect } from '@playwright/test'
import { canvasEdgePath } from '../src/renderer/src/features/canvas/canvas-edge'

type Box = Parameters<typeof canvasEdgePath>[0]
function curve(from: Box, to: Box): { x: number; y: number }[] {
  const d = canvasEdgePath(from, to)
  const n = d.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)?.map(Number)
  if (!n || n.length !== 8)
    throw Error('Expected a cubic edge with a source, two control points and a destination')
  return [0, 2, 4, 6].map((i) => ({ x: n[i], y: n[i + 1] }))
}

const reference = { x: 0, y: 0, width: 200, height: 120 }

test('画布连线：同列卡片沿底边和顶边相连，两种方向都不穿过卡面', () => {
  const below = { ...reference, y: 170 }
  for (const [from, to, direction] of [
    [reference, below, 1],
    [below, reference, -1]
  ] as const) {
    const p = curve(from, to)
    expect(p.map((point) => point.x)).toEqual([100, 100, 100, 100])
    expect(p[0].y).toBe(direction > 0 ? 120 : 170)
    expect(p[3].y).toBeGreaterThan(120)
    expect(p[3].y).toBeLessThan(170)
    expect(Math.abs(p[3].y - (direction > 0 ? 170 : 120))).toBeLessThanOrEqual(5)
    for (let i = 1; i < p.length; i++)
      expect(direction * (p[i].y - p[i - 1].y)).toBeGreaterThanOrEqual(0)
  }
})

test('画布连线：同排左右都使用相对侧边；两个来源进入同一侧时箭头有各自的落点', () => {
  const right = { ...reference, x: 285 }
  for (const [from, to, direction] of [
    [reference, right, 1],
    [right, reference, -1]
  ] as const) {
    const p = curve(from, to)
    expect(p.map((point) => point.y)).toEqual([60, 60, 60, 60])
    expect(p[0].x).toBe(direction > 0 ? 200 : 285)
    expect(Math.abs(p[3].x - (direction > 0 ? 285 : 200))).toBeLessThanOrEqual(5)
    for (let i = 1; i < p.length; i++)
      expect(direction * (p[i].x - p[i - 1].x)).toBeGreaterThanOrEqual(0)
  }
  const upper = curve({ ...reference, y: -90 }, right),
    lower = curve({ ...reference, y: 90 }, right)
  expect(upper[3].x).toBe(lower[3].x)
  expect(upper[3].y).toBeGreaterThan(right.y)
  expect(lower[3].y).toBeLessThan(right.y + right.height)
  expect(lower[3].y - upper[3].y).toBeGreaterThan(10)
  expect(upper[2].y).toBe(upper[3].y)
  expect(lower[2].y).toBe(lower[3].y)
})

test('画布连线：拖动换边后按新位置选边，重叠时不画回弯，窄缝也不反向', () => {
  const moving = { x: 40, y: 200, width: 120, height: 160 }
  expect(curve(reference, moving)[0].y).toBe(120)
  expect(canvasEdgePath(reference, { ...moving, x: 40, y: 0 })).toBe('')
  const tiny = curve(reference, { ...moving, x: 201, y: 0 })
  expect(tiny[0].x).toBe(200)
  expect(tiny.every((point) => point.x >= 200 && point.x < 201)).toBe(true)
  expect(tiny[3].x).toBeGreaterThan(tiny[2].x)
  expect(curve(reference, { ...moving, x: -240, y: 0 })[0].x).toBe(0)
})
