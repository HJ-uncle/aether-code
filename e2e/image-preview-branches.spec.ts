/** Only the chosen provenance path belongs in the original viewer; never flatten a fork or a merge into a carousel. */
import { test, expect } from '@playwright/test'
import {
  canvasImageLinks,
  chooseImagePreviewBranch,
  imagePreviewNeighbors,
  imagePreviewReference,
  imagePreviewTrail,
  type CanvasImage
} from '../src/renderer/src/features/canvas/canvas-board'
import type { FinalResultItem } from '../src/shared/final-result'

function image(id: string, time: number, ...parents: CanvasImage[]): CanvasImage {
  // Deliberately identical bytes, filenames and per-run asset IDs: only recorded source locators distinguish these.
  const item: FinalResultItem = {
    id: 'file',
    name: '图片.png',
    path: 'img.png',
    assetId: 'output',
    mimeType: 'image/png',
    size: 10,
    sha256: 'a'.repeat(64),
    kind: 'image'
  }
  const imageInputs = parents.map((parent, index) => ({
    ...item,
    id: 'input-' + index,
    assetId: 'input-' + index,
    sourceImage: { runId: parent.result.runId, assetId: parent.result.items[0].assetId }
  }))
  return {
    id,
    kind: 'image',
    x: 0,
    y: 0,
    width: 120,
    height: 100,
    result: {
      schemaVersion: 1,
      presentation: 'generated-image',
      sessionId: 'room',
      turnId: 't' + id,
      runId: 'r' + id,
      assistantMessageId: 'msg' + id,
      publishedAt: time,
      text: '',
      imageInputs,
      items: [
        {
          ...item,
          imageFrame: { index: 1, prompt: id, inputAssetIds: imageInputs.map((ref) => ref.assetId) }
        }
      ]
    }
  }
}
const ids = (nodes: readonly CanvasImage[]): string[] => nodes.map((n) => n.id)

test('分叉：选择第二张派生图再向前后翻页，兄弟与同像素独立图不会进入路线', () => {
  const a = image('A', 1),
    b = image('B', 2, a),
    x = image('X', 3),
    c = image('C', 4, a),
    nodes = [a, b, x, c]
  const links = canvasImageLinks(nodes),
    first = imagePreviewTrail(nodes, a.id)
  expect(ids(first)).toEqual(['A', 'B'])
  expect(ids(imagePreviewNeighbors(links, a.id).next)).toEqual(['B', 'C'])
  const selected = chooseImagePreviewBranch(first, a.id, c.id, links)
  expect(ids(imagePreviewTrail(nodes, c.id, selected, links))).toEqual(['A', 'C'])
  expect(ids(imagePreviewTrail(nodes, a.id, selected, links))).toEqual(['A', 'C'])
  expect(ids(imagePreviewTrail(nodes, x.id, selected, links))).toEqual(['X'])
  expect(chooseImagePreviewBranch(first, b.id, c.id, links)).toBeUndefined()
  expect(chooseImagePreviewBranch(first, a.id, x.id, links)).toBeUndefined()
  expect(ids(imagePreviewTrail([a, b, x], a.id, selected))).toEqual(['A', 'B'])
})

test('汇合再分叉：切换第二个来源时保留已经选好的派生路线，也能立即折返', () => {
  const a = image('A', 1),
    b = image('B', 2),
    m = image('M', 3, a, b),
    d = image('D', 4, m),
    e = image('E', 5, m),
    nodes = [a, b, m, d, e]
  const links = canvasImageLinks(nodes),
    both = imagePreviewNeighbors(links, m.id)
  expect(ids(both.previous)).toEqual(['A', 'B'])
  expect(ids(both.next)).toEqual(['D', 'E'])
  const first = imagePreviewTrail(nodes, m.id),
    toE = chooseImagePreviewBranch(first, m.id, e.id, links)
  const selected = imagePreviewTrail(nodes, e.id, toE, links)
  expect(ids(selected)).toEqual(['A', 'M', 'E'])
  const toB = chooseImagePreviewBranch(selected, m.id, b.id, links)
  expect(ids(imagePreviewTrail(nodes, b.id, toB, links))).toEqual(['B', 'M', 'E'])
  expect(ids(imagePreviewTrail(nodes, m.id, toB, links))).toEqual(['B', 'M', 'E'])
  expect(chooseImagePreviewBranch(selected, e.id, b.id, links)).toBeUndefined()
})

test('会话入口：先定位同 run 的原件，没加载的来源才用可信快照，不按同名、assetId 或同像素猜测', () => {
  const a = image('A', 1),
    x = image('X', 2),
    m = image('M', 3, a),
    source = m.result.imageInputs![0]
  const proxy: CanvasImage = {
    ...m,
    id: 'p',
    input: true,
    upstream: source.sourceImage,
    result: { ...m.result, imageInputs: undefined, items: [source] }
  }
  const ref = { runId: a.result.runId, assetId: a.result.items[0].assetId }
  expect(imagePreviewReference([x, proxy, a, m], ref)?.id).toBe('A')
  expect(imagePreviewReference([x, proxy, m], ref)?.id).toBe('p')
  expect(
    imagePreviewReference([x, proxy, m], { runId: m.result.runId, assetId: source.assetId })?.id
  ).toBe('p')
  expect(imagePreviewReference([x, m], ref)).toBeUndefined()
  expect(imagePreviewReference([a, x, m], { runId: x.result.runId, assetId: 'output' })?.id).toBe(
    'X'
  )
  expect(ids(imagePreviewTrail([x, proxy, m], proxy.id))).toEqual(['p', 'M'])
})

test('会话引用子轮输入时回到它的真实来源；上传没有声明来源，即使字节及文件名完全一致也不连线', () => {
  const a = image('A', 1),
    x = image('X', 2),
    m = image('M', 3, a),
    snapshot = m.result.imageInputs![0]
  const inputRef = { runId: m.result.runId, assetId: snapshot.assetId }
  expect(imagePreviewReference([x, m, a], inputRef)?.id).toBe('A')
  const upload = { ...snapshot }
  delete upload.sourceImage
  const uploaded: CanvasImage = { ...m, result: { ...m.result, imageInputs: [upload] } }
  expect(imagePreviewReference([x, uploaded, a], inputRef)).toBeUndefined()
  const changed: CanvasImage = {
    ...m,
    result: { ...m.result, imageInputs: [{ ...snapshot, sha256: 'c'.repeat(64) }] }
  }
  expect(imagePreviewReference([a, changed, x], inputRef)).toBeUndefined()
})
