/** Pure spatial/identity/windowing tests. No engine, Electron, account data or real media. */
import { test, expect } from '@playwright/test'
import { CanvasBoard, CanvasPublicationHistory, MAX_CANVAS_NODES, canvasImageLinks, canvasLinksAfterMove, type CanvasNode } from '../src/renderer/src/features/canvas/canvas-board'
import { placeCanvasGeneration } from '../src/renderer/src/features/canvas/canvas-generation-placement'
import { CanvasNodeIndex, CanvasSpatialIndex, boxesOverlap, placeSpatialCanvasBox, shouldRetainCanvasCard, windowCanvasNodes, type SpatialCanvasBox } from '../src/renderer/src/features/canvas/canvas-spatial-index'
import { canvasCardViews } from '../src/renderer/src/features/canvas/canvas-viewport'
import { shouldUseCanvasOverview } from '../src/renderer/src/features/canvas/canvas-overview'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'

type Box = SpatialCanvasBox & { turnId?: string }
const box = (id: string, x: number, y: number, width = 100, height = 80, turnId?: string): Box => ({ id, x, y, width, height, turnId })
const ids = (items: readonly { id: string }[]): string[] => items.map(item => item.id)

test('2000 个节点可按身份常数时间定位，窗口与全选仍作用于完整快照', () => {
  const nodes = Array.from({ length: 2000 }, (_, i) => box(`node-${i}`, i * 600, (i % 7) * 500))
  const identity = new CanvasNodeIndex<Box>().setNodes(nodes)
  expect(identity.get('node-1999')).toBe(nodes[1999]); expect(identity.get(null)).toBeUndefined()
  const views = new Map(nodes.map(node => [node.id, { visibility: 0 }]))
  views.set('node-0', { visibility: 1 }); views.set('node-1', { visibility: 2 })
  // Multi-select keeps the full data selection but requests no offscreen detail cards.
  expect(ids(windowCanvasNodes(nodes, views, () => ({})))).toEqual(['node-0', 'node-1'])
  expect(ids(windowCanvasNodes(nodes, views, node => ({ focused: node.id === 'node-1999' })))).toEqual(['node-0', 'node-1', 'node-1999'])
  expect(ids(windowCanvasNodes(nodes, views, node => ({ dragging: node.id === 'node-1999', focused: node.id === 'node-1999' })))).toEqual(['node-0', 'node-1', 'node-1999'])
  expect(ids(windowCanvasNodes(nodes, views, node => ({ expanded: node.id === 'node-1999' })))).toEqual(['node-0', 'node-1', 'node-1999'])
  expect(ids(windowCanvasNodes(nodes, views, node => ({ selected: node.id === 'node-1999' })))).toEqual(['node-0', 'node-1', 'node-1999'])
  expect(windowCanvasNodes(nodes.slice(0, 200), new Map(), () => ({}))).toHaveLength(200)
  expect(windowCanvasNodes(nodes, views, () => ({}), 200, true)).toHaveLength(2)
  expect(windowCanvasNodes(nodes, views, () => ({}), 200, false)).toHaveLength(2000)
  for (const interaction of [{ focused: true }, { dragging: true }, { expanded: true }]) {
    expect(shouldRetainCanvasCard({ visibility: 0 }, interaction)).toBe(true)
  }
  expect(shouldRetainCanvasCard({ visibility: 0 }, { selected: true })).toBe(true)
  expect(shouldRetainCanvasCard({ visibility: 0 }, {})).toBe(false)
})

test('空间查询和线性过滤完全等价，保持快照顺序，支持增量移动、替换和删除', () => {
  const nodes = Array.from({ length: 600 }, (_, i) => box(`node-${i}`, (i % 30) * 270 - 1200, Math.floor(i / 30) * 210 - 900))
  const index = new CanvasSpatialIndex<Box>(); index.setNodes(nodes)
  const query = { x: -700, y: -400, width: 1800, height: 1300 }
  const same = (): void => expect(index.query(query, 20)).toEqual(index.all().filter(node => boxesOverlap(query, node, 20)))
  same()
  index.updatePosition('node-1', { x: 2000, y: 2000 }); same()
  index.upsert(box('node-2', 100, 100, 200, 180)); same()
  index.upsert(box('added', -50, -20)); same()
  index.remove('node-3'); same()
  expect(index.get('missing')).toBeUndefined(); expect(index.query({ x: 0, y: 0, width: NaN, height: 1 })).toEqual([])
  expect(ids(index.clone().query(query, 20))).toEqual(ids(index.query(query, 20)))
})

test('极大有限矩形和极端坐标可查询，负尺寸查询与 gap 语义一致', () => {
  const nodes = [box('normal', 0, 0), box('huge', -1e12, -1e12, 2e12, 2e12), box('far', 1e100, -1e100)]
  const index = new CanvasSpatialIndex<Box>(); index.setNodes(nodes)
  for (const query of [{ x: -5, y: -5, width: 20, height: 20 }, { x: 10, y: 10, width: -20, height: -20 }, { x: 1e100, y: -1e100, width: 1, height: 1 }]) {
    expect(index.query(query)).toEqual(nodes.filter(node => boxesOverlap(query, node)))
  }
  expect(ids(index.query({ x: 105, y: 85, width: 10, height: 10 }, 20))).toEqual(['normal', 'huge'])
  index.updatePosition('huge', { x: 3e12, y: 3e12 })
  expect(ids(index.query({ x: -5, y: -5, width: 20, height: 20 }))).toEqual(['normal'])
  index.remove('huge'); index.upsert(box('huge-again', -2e12, -2e12, 4e12, 4e12))
  expect(ids(index.query({ x: 0, y: 0, width: 1, height: 1 }))).toEqual(['normal', 'huge-again'])
})

test('索引落位与旧算法逐项一致，同轮缓存和追加节点不会错位', () => {
  const fixtures: Box[][] = [
    [],
    [box('a', 0, 0, 280, 180), box('b', 400, 0, 280, 180)],
    [box('a', 0, 0, 100, 100, 'turn'), box('b', 220, 0, 120, 180, 'turn'), box('other', 800, 500)]
  ]
  for (const nodes of fixtures) {
    const index = new CanvasSpatialIndex<Box>(); index.setNodes(nodes)
    for (const placement of [{}, { turnId: 'turn' }, { preferred: { x: 30, y: 20, keepColumn: false } }, { preferred: { x: 30, y: 20, keepColumn: true } }, { reference: nodes[0] }]) {
      expect(placeSpatialCanvasBox(index, { width: 140, height: 100 }, { x: 24, y: 66 }, placement)).toEqual(placeCanvasGeneration({ width: 140, height: 100 }, nodes, { x: 24, y: 66 }, placement))
    }
    const next = { ...placeSpatialCanvasBox(index, { width: 140, height: 100 }, { x: 24, y: 66 }, { turnId: 'turn' }), id: 'next', turnId: 'turn' }
    index.upsert(next); nodes.push(next)
    expect(placeSpatialCanvasBox(index, { width: 140, height: 100 }, { x: 24, y: 66 }, { turnId: 'turn' })).toEqual(placeCanvasGeneration({ width: 140, height: 100 }, nodes, { x: 24, y: 66 }, { turnId: 'turn' }))
  }
})

test('2000 节点视口仅计算 near 和交互候选，拖拽预览与离屏清理正确', () => {
  const nodes = Array.from({ length: 2000 }, (_, i): CanvasNode => ({ id: `node-${i}`, kind: 'note', x: i * 400, y: 0, width: 240, height: 184, text: String(i) }))
  const index = new CanvasSpatialIndex<CanvasNode>(); index.setNodes(nodes)
  let calculations = 0
  const position = (node: CanvasNode): { x: number; y: number } => { calculations++; return node }
  const retained = new Set(['node-1999'])
  const views = canvasCardViews(nodes, { x: 0, y: 0, zoom: 1 }, { width: 800, height: 600 }, new Map(), position, index, retained)
  expect(calculations).toBeLessThan(20)
  expect(views.get('node-0')?.visibility).toBe(2); expect(views.get('node-2')?.visibility).toBe(1); expect(views.get('node-3')).toBeUndefined(); expect(views.get('node-1999')?.visibility).toBe(0)
  calculations = 0
  // The committed index still has the old position; retention supplies the live preview candidate.
  const dragged = canvasCardViews(nodes, { x: 0, y: 0, zoom: 1 }, { width: 800, height: 600 }, views, node => { calculations++; return node.id === 'node-1999' ? { x: 900, y: 0 } : node }, index, retained)
  expect(dragged.get('node-1999')?.visibility).toBe(1); expect(calculations).toBeLessThan(20)
  const next = canvasCardViews(nodes, { x: 4000, y: 0, zoom: 1 }, { width: 800, height: 600 }, views, position, index)
  expect(next.get('node-0')?.visibility).toBe(0); expect(next.get('node-1')?.visibility).toBe(0); expect(next.get('node-1999')?.visibility).toBe(0)
})

test('概览只用于全组 LOD0 交互，部分选择、缺失视图和放大均退回真实卡片', () => {
  const nodes = Array.from({ length: 20 }, (_, i): CanvasNode => ({ id: `node-${i}`, kind: 'note', x: i * 20, y: 0, width: 240, height: 184, text: String(i) }))
  const views = new Map(nodes.map(node => [node.id, { lod: 0 as const, visibility: 2 as const }]))
  const origins = new Map(nodes.map(node => [node.id, { x: node.x, y: node.y }]))
  expect(shouldUseCanvasOverview(nodes, views, null)).toBe(false)
  expect(shouldUseCanvasOverview(nodes, views, { kind: 'nodes', origins, delta: { x: 20, y: 10 } })).toBe(true)
  expect(shouldUseCanvasOverview(nodes, views, { kind: 'camera', camera: { x: 20, y: 10, zoom: 0.05 } })).toBe(true)
  expect(shouldUseCanvasOverview(nodes, views, { kind: 'nodes', origins: new Map(origins).set('extra', { x: 0, y: 0 }), delta: { x: 1, y: 0 } })).toBe(false)
  expect(shouldUseCanvasOverview(nodes, views, { kind: 'camera', camera: { x: 0, y: 0, zoom: 1 } })).toBe(false)
  views.set(nodes[0].id, { lod: 1, visibility: 2 })
  expect(shouldUseCanvasOverview(nodes, views, { kind: 'nodes', origins, delta: { x: 20, y: 10 } })).toBe(false)
  expect(shouldUseCanvasOverview([nodes[0]], new Map([[nodes[0].id, { lod: 0, visibility: 2 }]]), { kind: 'nodes', origins: new Map([[nodes[0].id, nodes[0]]]), delta: { x: 1, y: 0 } })).toBe(false)
  // Offscreen cards need no view entry or DOM mount; an entirely empty scene has no overview to show.
  views.set(nodes[0].id, { lod: 0, visibility: 2 }); views.delete(nodes[19].id)
  expect(shouldUseCanvasOverview(nodes, views, { kind: 'nodes', origins, delta: { x: 20, y: 10 } })).toBe(true)
  views.delete(nodes[0].id)
  expect(shouldUseCanvasOverview(nodes, new Map(), { kind: 'nodes', origins, delta: { x: 20, y: 10 } })).toBe(false)
})

class MemoryStorage implements Storage {
  private data = new Map<string, string>()
  get length(): number { return this.data.size }
  clear(): void { this.data.clear() }
  getItem(key: string): string | null { return this.data.get(key) ?? null }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null }
  removeItem(key: string): void { this.data.delete(key) }
  setItem(key: string, value: string): void { this.data.set(key, value) }
}
const session = 'spatial-room'
function publication(index: number, inputs?: FinalResultItem[]): FinalResult {
  const item: FinalResultItem = { id: `asset-${index}`, assetId: `asset-${index}`, kind: 'image', name: `${index}.png`, path: `generated/${index}.png`, mimeType: 'image/png', size: 100, sha256: String(index % 10).repeat(64) }
  return { schemaVersion: 1, presentation: 'generated-image', sessionId: session, runId: `run-${index}`, turnId: `turn-${index}`, assistantMessageId: `message-${index}`, publishedAt: index + 1, text: '', items: [item], ...(inputs ? { imageInputs: inputs } : {}) }
}

test('纯位置变化复用连线关系，来源、身份或顺序变化必须重新解析', () => {
  const original = publication(0)
  const nodes: CanvasNode[] = [
    { id: 'from', kind: 'image', x: 0, y: 0, width: 100, height: 80, result: original },
    { id: 'to', kind: 'image', x: 200, y: 0, width: 100, height: 80,
      result: { ...publication(1), imageInputs: [{ ...original.items[0], sourceImage: { runId: original.runId, assetId: original.items[0].assetId } }] } }
  ]
  const links = canvasImageLinks(nodes)
  expect(links).toHaveLength(1)
  const moved = nodes.map(node => ({ ...node, x: node.x + 40, y: node.y + 20 }))
  const reused = canvasLinksAfterMove(nodes, moved, links)
  expect(reused).toHaveLength(1)
  expect(reused?.[0].from.x).toBe(40)
  expect(reused?.[0].to.y).toBe(20)
  expect(canvasLinksAfterMove(nodes, [{ ...moved[0], result: publication(2) }, moved[1]], links)).toBeNull()
  expect(canvasLinksAfterMove(nodes, [moved[1], moved[0]], links)).toBeNull()
  expect(canvasLinksAfterMove(nodes, [moved[0]], links)).toBeNull()
  expect(canvasLinksAfterMove(nodes, moved, [])).toBeNull()
})

test('2000 个已发布成果批量恢复后完整快照、全选、来源、重开和幂等同步一致', () => {
  const disk = new MemoryStorage(), board = new CanvasBoard(disk, 'owner', session), history = new CanvasPublicationHistory(session)
  const results = Array.from({ length: 2000 }, (_, i) => publication(i))
  history.observe(results.map(finalResult => ({ id: finalResult.assistantMessageId, finalResult })))
  board.syncPublications(history)
  expect(board.snapshot().nodes).toHaveLength(2000); expect(board.snapshot().omittedImages).toBe(0)
  board.selectAll(); expect(board.snapshot().selectedIds).toHaveLength(2000)
  expect(canvasImageLinks(board.snapshot().nodes)).toEqual([])
  const saved = board.snapshot().nodes
  board.syncPublications(history); expect(board.snapshot().nodes).toEqual(saved)
  expect(new CanvasBoard(disk, 'owner', session).snapshot().nodes).toEqual(saved)
  expect(() => board.addNote()).toThrow(/放满/)
})

test('同轮独立成果不会互相查重，批量来源与空间索引在重复同步后保持稳定', () => {
  const disk = new MemoryStorage(), board = new CanvasBoard(disk, 'owner', session), history = new CanvasPublicationHistory(session)
  const original = publication(0), second = { ...publication(1), turnId: original.turnId }
  const derived = { ...publication(2), turnId: original.turnId,
    imageInputs: [{ ...original.items[0], id: 'shared-snapshot', assetId: 'shared-snapshot', sourceImage: { runId: original.runId, assetId: original.items[0].assetId } }] }
  history.observe([original, second, derived].map(finalResult => ({ id: finalResult.assistantMessageId, finalResult })))
  board.syncPublications(history)
  expect(board.snapshot().nodes.filter(node => node.kind === 'image' && !node.input)).toHaveLength(3)
  expect(canvasImageLinks(board.snapshot().nodes).map(({ from, to }) => [from.result.runId, to.result.runId])).toEqual([[original.runId, derived.runId]])
  const saved = board.snapshot().nodes
  board.syncPublications(history); expect(board.snapshot().nodes).toEqual(saved)
  expect(new CanvasBoard(disk, 'owner', session).snapshot().nodes).toEqual(saved)
  expect(canvasImageLinks(new CanvasBoard(disk, 'owner', session).snapshot().nodes)).toHaveLength(1)
})

test('同轮 205 帧及各自独立来源完整恢复，不混淆同轮身份或末帧来源', () => {
  const disk = new MemoryStorage(), board = new CanvasBoard(disk, 'owner', session), history = new CanvasPublicationHistory(session)
  const count = 205
  const inputs = Array.from({ length: count }, (_, i) => ({ ...publication(i + 1).items[0], assetId: `ref-${i + 1}`, id: `ref-${i + 1}` }))
  const items = inputs.map((input, i): FinalResultItem => ({ ...publication(i + count + 1).items[0], assetId: `frame-${i + 1}`, id: `frame-${i + 1}`,
    imageFrame: { index: i + 1, prompt: `frame ${i + 1}`, inputAssetIds: [input.assetId] } }))
  const delivery: FinalResult = { ...publication(1), items, imageInputs: inputs }
  history.observe([{ id: delivery.assistantMessageId, finalResult: delivery }])
  board.syncPublications(history)
  expect(board.snapshot().nodes).toHaveLength(count * 2)
  const last = board.previewImages().find(node => !node.input && node.result.items[0].assetId === `frame-${count}`)
  expect(last?.result.items[0].imageFrame).toEqual(items.at(-1)?.imageFrame)
  expect(last?.result.imageInputs).toEqual([inputs.at(-1)])
  expect(canvasImageLinks(board.snapshot().nodes)).toHaveLength(count)
  expect(new CanvasBoard(disk, 'owner', session).snapshot().nodes).toEqual(board.snapshot().nodes)
})

test('后台重放遇到同身份内容冲突时保留已验证卡片并继续恢复，交互添加仍拒绝', () => {
  for (const conflict of ['sha256', 'size', 'mimeType'] as const) {
    const disk = new MemoryStorage(), original = publication(0), next = publication(1)
    const initial = new CanvasBoard(disk, 'owner', session), initialHistory = new CanvasPublicationHistory(session)
    initialHistory.observe([{ id: original.assistantMessageId, finalResult: original }])
    initial.syncPublications(initialHistory)
    const savedCard = initial.snapshot().nodes[0]
    const conflicting: FinalResult = {
      ...original,
      items: [{
        ...original.items[0],
        ...(conflict === 'sha256' ? { sha256: 'f'.repeat(64) }
          : conflict === 'size' ? { size: original.items[0].size + 1 }
            : { mimeType: 'image/jpeg' })
      }]
    }
    const reopened = new CanvasBoard(disk, 'owner', session), history = new CanvasPublicationHistory(session)
    history.observe([conflicting, next].map(finalResult => ({ id: finalResult.assistantMessageId, finalResult })))
    expect(() => reopened.syncPublications(history)).not.toThrow()
    expect(reopened.snapshot().nodes).toHaveLength(2)
    expect(reopened.snapshot().nodes[0]).toStrictEqual(savedCard)
    expect(reopened.snapshot().nodes[1].kind).toBe('image')
    expect(reopened.snapshot().nodes[1].kind === 'image' && reopened.snapshot().nodes[1].result.runId).toBe(next.runId)
    expect(new CanvasBoard(disk, 'owner', session).snapshot().nodes).toEqual(reopened.snapshot().nodes)
    expect(() => initial.addImage(conflicting, conflicting.items[0])).toThrow(/来源记录不一致/)
  }
})

test('容量拒绝不会提交候选图片及其来源，已有卡片与重开内容不变', () => {
  const disk = new MemoryStorage(), board = new CanvasBoard(disk, 'owner', session), history = new CanvasPublicationHistory(session)
  for (let i = 0; i < MAX_CANVAS_NODES; i++) board.addNote({ x: i * 300, y: 0 })
  const before = board.snapshot().nodes, original = publication(0), derived = publication(1, [{ ...original.items[0], id: 'snapshot', assetId: 'snapshot', sourceImage: { runId: original.runId, assetId: original.items[0].assetId } }])
  history.observe([original, derived].map(finalResult => ({ id: finalResult.assistantMessageId, finalResult })))
  board.syncPublications(history)
  expect(board.snapshot().nodes).toEqual(before); expect(board.snapshot().omittedImages).toBe(2)
  expect(new CanvasBoard(disk, 'owner', session).snapshot().nodes).toEqual(before)
})
