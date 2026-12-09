// Pure generation placement: turn grouping, verified references and collision avoidance without moving existing cards.
import { expect, test } from '@playwright/test'
import { placeCanvasGeneration } from '../src/renderer/src/features/canvas/canvas-generation-placement'

const box = (x: number, y: number, width = 100, height = 100, turnId?: string) => ({ x, y, width, height, turnId })

test('同轮图片、视频、音频补到批次附近，不借邻近关系建立其他语义', () => {
  const occupied = [box(24, 66, 272, 215, 'turn'), box(316, 66, 288, 162, 'turn'), box(0, 500, 200, 200, 'other')]
  const before = structuredClone(occupied)
  const next = placeCanvasGeneration({ width: 320, height: 84 }, occupied, { x: 1000, y: 1000 }, { turnId: 'turn' })
  expect(next).toEqual({ x: 624, y: 66, width: 320, height: 84 })
  expect(occupied).toEqual(before)
})

test('已核实参考卡优先，被占用时依次尝试下、左、上', () => {
  const reference = box(300, 300, 200, 200, 'source')
  const occupied = [reference, box(572, 300, 100, 200), box(300, 520, 100, 200)]
  expect(placeCanvasGeneration({ width: 100, height: 100 }, occupied, { x: 2000, y: 2000 }, { turnId: 'new', reference }))
    .toEqual({ x: 128, y: 300, width: 100, height: 100 })
  expect(placeCanvasGeneration({ width: 100, height: 100 }, [...occupied, box(128, 300, 100, 200)], { x: 2000, y: 2000 }, { turnId: 'new', reference }))
    .toEqual({ x: 300, y: 180, width: 100, height: 100 })
})

test('障碍不移动；邻近位置占满后使用确定性的全局空位', () => {
  const occupied = [box(0, 0, 272, 215, 'turn'), box(292, 0, 100, 300), box(0, 235, 400, 200), box(-120, 0, 100, 300), box(0, -120, 400, 100)]
  const before = structuredClone(occupied)
  const next = placeCanvasGeneration({ width: 100, height: 100 }, occupied, { x: 1000, y: 1000 }, { turnId: 'turn' })
  expect(next.x).toBe(292)
  expect(next.y).toBe(455)
  expect(occupied).toEqual(before)
})

test('缺失轮次的结果独立落位，不误入其他批次', () => {
  expect(placeCanvasGeneration({ width: 100, height: 100 }, [box(24, 66, 200, 200, 'turn')], { x: 24, y: 66 }))
    .toEqual({ x: 244, y: 66, width: 100, height: 100 })
})
