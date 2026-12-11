/** The Work canvas stores references to published originals and belongs to exactly one account/session.
 * Run only this spec: no real accounts, engine process, Electron, export UI or working-directory files. */
import { test, expect } from '@playwright/test'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import { CanvasBoard, CanvasPublicationHistory, sessionCanvasBoard, forgetCanvasBoard, canvasStorageKey, fitCamera, centerCamera, zoomCamera, summarizeCanvasNodes, MIN_ZOOM, MAX_ZOOM, MAX_CANVAS_NODES, type CanvasNode } from '../src/renderer/src/features/canvas/canvas-board'
import { canvasCardView, canvasCardViews, canvasEdgeVisible, canvasLod, canvasVisibleLinks } from '../src/renderer/src/features/canvas/canvas-viewport'
import { canvasInspectorPosition } from '../src/renderer/src/features/canvas/CanvasPromptInspector'

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>()
  get length(): number { return this.values.size }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
}

const source = 'fixture:server/A', session = 'task-42', hash = '9'.repeat(64)
const text = 'PRIVATE FINAL RESULT MESSAGE — never keep this in the board'
const pixels = 'data:image/png;base64,aVZCT1J3MEtHZ28=' // a trap field on an untrusted, extended item
function publication(run: string, sessionId = session): { item: FinalResultItem & { kind: 'image'; previewUrl: string }; result: FinalResult } {
  const item = { id: 'item-original-' + run, assetId: 'original-asset-' + run, name: '完成图.png', path: '生成图片/' + run + '.png',
    mimeType: 'image/png', kind: 'image' as const, size: 128, sha256: hash, previewUrl: pixels }
  const other: FinalResultItem = { id: 'unselected-item', assetId: 'unselected-asset', name: 'private-unselected.pdf', path: 'reports/private-unselected.pdf', kind: 'file', size: 54, sha256: '0'.repeat(64), mimeType: 'application/pdf' }
  const result: FinalResult = { schemaVersion: 1, sessionId, runId: run, turnId: 'turn-' + run, assistantMessageId: 'reply-' + run, publishedAt: 17, text, items: [item, other] }
  return { item, result }
}
const view = { width: 810, height: 510 }

test('重复加入只保留一个原图引用；相同像素的另一轮成果可以同时存在并在重启后恢复', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session)
  const first = publication('run-A'), second = publication('run-B')
  // A content-addressed asset ID (and even the same path) can legitimately recur in a new publication.
  second.item.id = first.item.id; second.item.assetId = first.item.assetId; second.item.path = first.item.path
  board.addImage(first.result, first.item, { width: 900, height: 300 }); board.addImage(structuredClone(first.result), structuredClone(first.item))
  expect(board.snapshot().nodes).toHaveLength(1)
  board.addImage(second.result, second.item); expect(board.snapshot().nodes).toHaveLength(2)
  const key = canvasStorageKey(source, session), raw = storage.getItem(key)
  expect(raw).not.toBeNull()
  for (const privateValue of [text, pixels, 'unselected-item', 'unselected-asset', 'private-unselected.pdf']) expect(raw).not.toContain(privateValue)
  for (const { item, result } of [first, second]) for (const field of [item.id, item.assetId, item.mimeType, item.sha256, result.runId, item.path]) expect(raw).toContain(field)
  const restored = new CanvasBoard(storage, source, session)
  expect(restored.snapshot().nodes).toEqual(board.snapshot().nodes)
  restored.addImage(first.result, first.item); expect(restored.snapshot().nodes).toHaveLength(2)
})

test('账号和会话同时参与画布范围；空标识、分隔符和转义字符不能共享节点', () => {
  const storage = new MemoryStorage()
  const identities = [['', ''], ['', 'default'], ['default', ''], ['a:b', 'c'], ['a', 'b:c'], ['a/b', 'c'], ['a', 'b/c'], ['a%2Fb', 'c'], ['服务🧭', '会话/%:']]
  const keys = identities.map(([origin, task]) => canvasStorageKey(origin, task))
  expect(new Set(keys).size).toBe(identities.length)
  for (const [i, [origin, task]] of identities.entries()) {
    const board = new CanvasBoard(storage, origin, task); expect(board.snapshot().nodes).toHaveLength(0)
    board.addNote({ x: i * 11, y: i * 13 }); const node = board.snapshot().nodes[0]; board.editNote(node.id, 'scope marker ' + i)
  }
  for (const [i, [origin, task]] of identities.entries()) {
    const nodes = new CanvasBoard(storage, origin, task).snapshot().nodes
    expect(nodes).toHaveLength(1); expect(JSON.stringify(nodes)).toContain('scope marker ' + i)
  }
})

test('损坏的存储不会破坏其他会话，新建便笺后仍可重开', () => {
  const storage = new MemoryStorage(), key = canvasStorageKey(source, session)
  const other = new CanvasBoard(storage, source, 'other'); other.addNote(); other.editNote(other.snapshot().nodes[0].id, 'keep-other')
  const trusted = storage.getItem(canvasStorageKey(source,'other'))
  for (const bad of ['{', 'null', JSON.stringify({ version: 999, nodes: 'no collection', camera: [1, 2, 3] })]) {
    storage.setItem(key, bad); const broken = new CanvasBoard(storage, source, session)
    expect(broken.snapshot().nodes).toHaveLength(0); broken.addNote({ x: 311, y: 413 }); const node = broken.snapshot().nodes[0]
    broken.editNote(node.id, 'survives'); expect(JSON.stringify(new CanvasBoard(storage, source, session).snapshot().nodes)).toContain('survives')
    expect(storage.getItem(canvasStorageKey(source,'other'))).toBe(trusted)
  }
})

test('编辑移动、删除与撤销只作用于选中的节点，变更可以被订阅并跨重开保留', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session); let deliveries = 0
  const off = board.subscribe(() => { deliveries++ }); board.addNote({ x: 23, y: 51 }); const note = board.snapshot().nodes[0]
  board.editNote(note.id, 'review original'); board.move(note.id, { x: -220, y: 88 })
  const {item, result} = publication('run-R'); board.addImage(result, item)
  const [before, image] = board.snapshot().nodes; expect(before).toMatchObject({ id: note.id, x: -220, y: 88 })
  board.select(note.id); board.remove(note.id); expect(board.snapshot().nodes.map(n => n.id)).toEqual([image.id]); board.undoRemove()
  expect(board.snapshot().nodes.find(n => n.id === note.id)).toEqual(before); expect(board.snapshot().nodes.find(n => n.id === image.id)).toEqual(image)
  expect(deliveries).toBeGreaterThan(0); off(); const count = deliveries; board.setCamera({ x: -24, y: 71, zoom: 1.25 }); expect(deliveries).toBe(count)
  expect(new CanvasBoard(storage, source, session).snapshot().camera).toEqual({ x: -24, y: 71, zoom: 1.25 })
})

test('指针下的世界坐标在缩放到上限或下限时保持不动；居中和适应视图能找回远处的节点', () => {
  const start = { x: -154, y: 68, zoom: 1.35 }, anchor = { x: 225, y: 156 }
  const world = { x: (anchor.x - start.x) / start.zoom, y: (anchor.y - start.y) / start.zoom }
  for (const [requested, expected] of [[2, 2], [MIN_ZOOM / 3, MIN_ZOOM], [MAX_ZOOM * 3, MAX_ZOOM]]) {
    const actual = zoomCamera(start, anchor, requested)
    expect(actual.zoom).toBeCloseTo(expected); expect(world.x * actual.zoom + actual.x).toBeCloseTo(anchor.x); expect(world.y * actual.zoom + actual.y).toBeCloseTo(anchor.y)
  }
  const board = new CanvasBoard(new MemoryStorage(), source, session); board.addNote({ x: -170, y: -100 }); board.addNote({ x: 350, y: 220 }); const nodes = board.snapshot().nodes
  const camera = fitCamera(nodes, view); expect(camera.zoom).toBeGreaterThanOrEqual(MIN_ZOOM); expect(camera.zoom).toBeLessThanOrEqual(MAX_ZOOM)
  for (const node of nodes) {
    expect(node.x * camera.zoom + camera.x).toBeGreaterThanOrEqual(-1); expect(node.y * camera.zoom + camera.y).toBeGreaterThanOrEqual(-1)
    expect((node.x + node.width) * camera.zoom + camera.x).toBeLessThanOrEqual(view.width + 1); expect((node.y + node.height) * camera.zoom + camera.y).toBeLessThanOrEqual(view.height + 1)
  }
  const node = nodes[0], centered = centerCamera(start, node, view)
  expect((node.x + node.width / 2) * centered.zoom + centered.x).toBeCloseTo(view.width / 2); expect((node.y + node.height / 2) * centered.zoom + centered.y).toBeCloseTo(view.height / 2)
})

test('画布按卡片的屏幕宽度切换轮廓、缩略图和原图，边界有滞回', () => {
  expect([39, 40, 359, 360].map(width => canvasLod(width))).toEqual([0, 1, 1, 2])
  expect([40, 52, 53].map(width => canvasLod(width, 0))).toEqual([0, 0, 1])
  expect([319, 320, 321, 359].map(width => canvasLod(width, 2))).toEqual([1, 1, 2, 2])
  expect(canvasLod(410, 0)).toBe(2)
  expect(canvasLod(20, 2)).toBe(0)
})

test('画布仅在视口边界或显示档位变化时更新卡片；视口外只预热 300 屏幕像素', () => {
  const board = new CanvasBoard(new MemoryStorage(), source, session)
  board.addNote()
  const node = { ...board.snapshot().nodes[0], x: 0, y: 0, width: 240, height: 160 }
  const camera = { x: 0, y: 0, zoom: 0.5 }
  const at = (x: number, y: number) => canvasCardView(node, { x, y }, camera, view)
  expect(at(-238, 0)).toEqual({ lod: 1, visibility: 2 })
  expect(at(-240, 0).visibility).toBe(1)
  expect(at(-838, 0).visibility).toBe(1)
  expect(at(-840, 0).visibility).toBe(0)
  expect(at(0, (view.height + 299) * 2).visibility).toBe(1)
  expect(at(0, (view.height + 300) * 2).visibility).toBe(0)
  expect(canvasCardView(node, node, camera, { width: 0, height: view.height }).visibility).toBe(0)
  expect(canvasCardView(node, node, { ...camera, zoom: 0.1 }, view).lod).toBe(0)
  expect(canvasCardView(node, node, { ...camera, zoom: 2 }, view).lod).toBe(2)

  const views = canvasCardViews([node], camera, view, new Map(), value => value)
  expect(canvasCardViews([node], { ...camera, x: 1 }, view, views, value => value)).toBe(views)
  const prewarmed = canvasCardViews([node], camera, view, views, () => ({ x: -240, y: 0 }))
  expect(prewarmed).not.toBe(views)
  expect(views.get(node.id)?.visibility).toBe(2)
  expect(prewarmed.get(node.id)?.visibility).toBe(1)
  expect(canvasCardViews([], camera, view, prewarmed, value => value).size).toBe(0)
})

test('节点上限明确拒绝新增，不丢旧图，仍可定位已有图片或腾出一格', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session), { result, item } = publication('run-full')
  board.addImage(result, item)
  for (let i = 1; i < MAX_CANVAS_NODES; i++) board.addNote()
  const ids = board.snapshot().nodes.map(n => n.id); expect(ids).toHaveLength(MAX_CANVAS_NODES); expect(new Set(ids).size).toBe(MAX_CANVAS_NODES)
  expect(() => board.addNote()).toThrow(/放满|上限/); board.addImage(result, item)
  expect(board.snapshot().selection).toBe(ids[0]); expect(new CanvasBoard(storage, source, session).snapshot().nodes.map(n => n.id)).toEqual(ids)
  board.remove(ids[1]); board.addNote(); const after = board.snapshot().nodes.map(n => n.id)
  expect(after).toHaveLength(MAX_CANVAS_NODES); expect(after).not.toContain(ids[1]); expect(after.slice(0,-1)).toEqual([ids[0], ...ids.slice(2)])
})

test('只能添加当前会话清单拥有的图片；陌生引用和伪造路径都不能替换原图', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session), { result, item } = publication('run-owned'), foreign = publication('other-run', 'other:same-account')
  for (const [manifest, candidate] of [[foreign.result, foreign.item], [result, { ...item, id: 'not-this-item' }], [result, { ...item, assetId: 'not-this-publication' }], [result, { ...item, sha256: '8'.repeat(64) }], [result, result.items[1]]] as const) {
    expect(() => board.addImage(manifest, candidate)).toThrow(/当前会话已发布的图片/); expect(board.snapshot().nodes).toHaveLength(0)
  }
  board.addImage(result, { ...item, path: '/forged/preview.png', name: 'forged.png' })
  const node = board.snapshot().nodes[0]; if (node.kind !== 'image') throw Error('Expected a published image node')
  expect(node.result).toMatchObject({ sessionId: session, runId: result.runId, turnId: result.turnId, assistantMessageId: result.assistantMessageId, text: '', items: [{ assetId: item.assetId, id: item.id, sha256: item.sha256, path: item.path, name: item.name }] })
  expect(node.result.items).toHaveLength(1); expect(node.result.items[0]).not.toHaveProperty('previewUrl')
  const stored = storage.getItem(canvasStorageKey(source,session)); expect(stored).not.toContain('forged'); expect(stored).not.toContain(pixels)
  storage.setItem(canvasStorageKey(source, 'other'), stored!); expect(new CanvasBoard(storage, source, 'other').snapshot().nodes).toHaveLength(0)
})

test('存储满时保留内存变更并告知保存失败；恢复后能一次保存所有待保存笔记', () => {
  class Quota extends MemoryStorage { full = false; setItem(key: string, value: string): void { if (this.full) throw new Error('QuotaExceededError'); super.setItem(key, value) } }
  const storage = new Quota(), board = new CanvasBoard(storage, source, session); board.addNote(); const id = board.snapshot().nodes[0].id
  storage.full = true; board.editNote(id, 'while full'); expect(board.snapshot().saveError).toMatch(/未能保存/); expect(board.snapshot().nodes[0]).toMatchObject({ id, text: 'while full' })
  expect(new CanvasBoard(storage, source, session).snapshot().nodes[0]).toMatchObject({ id, text: '' })
  storage.full = false; board.addNote(); expect(board.snapshot().saveError).toBeNull(); const restored = new CanvasBoard(storage, source, session).snapshot().nodes
  expect(restored).toHaveLength(2); expect(restored[0]).toMatchObject({ id, text: 'while full' })
})

test('整齐排列仅改变画布位置，保留原图、便笺和每个节点的大小', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session), {result, item} = publication('arranged')
  board.addImage(result,item,{width:256,height:512}); board.addNote(); board.addNote(); for (const node of board.snapshot().nodes) board.move(node.id, { x: -55, y: -55 })
  const content = (): CanvasNode[] => board.snapshot().nodes.map(node => ({ ...node, x: 0, y: 0 }))
  const before = content(); board.arrange(); const nodes = board.snapshot().nodes; expect(content()).toEqual(before); expect(new CanvasBoard(storage, source, session).snapshot().nodes).toEqual(nodes)
  for (let i = 0; i < nodes.length; i++) for (let j = i+1; j < nodes.length; j++) {
    const a = nodes[i], b = nodes[j]; expect(a.x+a.width <= b.x || b.x+b.width <= a.x || a.y+a.height <= b.y || b.y+b.height <= a.y).toBe(true)
  }
})


test('连续输入在失焦或离开时一次保存；配额满时引擎重连、切走再回来都不会丢字', () => {
  class LimitedStorage extends MemoryStorage {
    writes = 0; full = false
    override setItem(key: string, value: string): void { this.writes++; if (this.full) throw Error('quota'); super.setItem(key,value) }
  }
  const storage = new LimitedStorage(), original = sessionCanvasBoard(storage, source, session)
  original.addNote(); const id = original.snapshot().nodes[0].id, beforeTyping = storage.writes
  for (let i=1; i<=12; i++) original.typeNote(id,'字'.repeat(i))
  expect(storage.writes).toBe(beforeTyping); expect(original.snapshot().nodes[0]).toMatchObject({text:'字'.repeat(12)})
  original.flush(); expect(storage.writes).toBe(beforeTyping+1)
  expect(new CanvasBoard(storage,source,session).snapshot().nodes[0]).toMatchObject({text:'字'.repeat(12)})
  storage.full = true; original.typeNote(id,'断线前未保存的文字'); original.flush(); expect(original.snapshot().saveError).toContain('未能保存')
  for (let i=0; i<12; i++) expect(sessionCanvasBoard(storage,source,'other-'+i).snapshot().nodes).toHaveLength(0)
  expect(sessionCanvasBoard(storage,'another account',session).snapshot().nodes).toHaveLength(0)
  const reconnected = sessionCanvasBoard(storage,source,session); expect(reconnected.snapshot().nodes[0]).toMatchObject({text:'断线前未保存的文字'})
  storage.full = false; reconnected.flush(); expect(reconnected.snapshot().saveError).toBeNull()
  expect(new CanvasBoard(storage,source,session).snapshot().nodes[0]).toMatchObject({text:'断线前未保存的文字'})
  reconnected.typeNote(id,'尚未刷盘'); forgetCanvasBoard(storage,source,session); reconnected.flush(); reconnected.setCamera({x:3,y:7,zoom:.75})
  expect(storage.getItem(canvasStorageKey(source,session))).toBeNull(); expect(sessionCanvasBoard(storage,source,session).snapshot().nodes).toEqual([])
})

test('多选批量移动、删除撤销（含整批容量保护）及重启恢复', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session)
  board.addNote({ x: 10, y: 20 })
  board.addNote({ x: 300, y: 20 })
  board.addNote({ x: 600, y: 20 })
  const [n1, n2, n3] = board.snapshot().nodes
  board.selectAll()
  expect(board.snapshot().selectedIds).toEqual([n1.id, n2.id, n3.id])
  board.toggleSelection(n2.id)
  expect(board.snapshot().selectedIds).toEqual([n1.id, n3.id])
  expect(board.snapshot().selection).toBe(n3.id)

  board.moveMany(new Map([
    [n1.id, { x: 110, y: 120 }],
    [n3.id, { x: 700, y: 120 }]
  ]))
  expect(board.snapshot().manualCamera).toBe(true)
  const afterMove = board.snapshot().nodes
  expect({ x: afterMove[0].x, y: afterMove[0].y }).toEqual({ x: 110, y: 120 })
  expect({ x: afterMove[1].x, y: afterMove[1].y }).toEqual({ x: n2.x, y: n2.y })
  expect({ x: afterMove[2].x, y: afterMove[2].y }).toEqual({ x: 700, y: 120 })

  // Selection is transient; coordinates and manualCamera persist across restarts.
  const reopened = new CanvasBoard(storage, source, session)
  expect(reopened.snapshot().selectedIds).toEqual([])
  expect(reopened.snapshot().selection).toBeNull()
  expect(reopened.snapshot().manualCamera).toBe(true)
  expect(reopened.snapshot().nodes.map(n => ({ id: n.id, x: n.x, y: n.y }))).toEqual([
    { id: n1.id, x: 110, y: 120 },
    { id: n2.id, x: n2.x, y: n2.y },
    { id: n3.id, x: 700, y: 120 }
  ])

  // Batch remove and single-step undo restore original relative indices and select restored nodes.
  expect(board.removeMany([n1.id, n3.id])).toEqual({ removed: 2, skipped: 0 })
  expect(board.snapshot().nodes.map(n => n.id)).toEqual([n2.id])
  expect(board.snapshot().selectedIds).toEqual([])
  expect(board.undoRemove()).toBe(2)
  expect(board.snapshot().nodes.map(n => n.id)).toEqual([n1.id, n2.id, n3.id])
  expect(board.snapshot().selectedIds).toEqual([n1.id, n3.id])

  // Capacity check rejects partial restore and keeps the batch undoable once space is freed.
  board.removeMany([n1.id, n3.id])
  while (board.snapshot().nodes.length < MAX_CANVAS_NODES - 1) board.addNote()
  expect(() => board.undoRemove()).toThrow(/最多容纳/)
  expect(board.snapshot().nodes).toHaveLength(MAX_CANVAS_NODES - 1)
  const filler = board.snapshot().nodes[board.snapshot().nodes.length - 1]
  // Remove one filler without overwriting saved batch? Removing overwrites removed, so test directly on a fresh board at MAX_CANVAS_NODES - 1.
  const capBoard = new CanvasBoard(new MemoryStorage(), source, 'cap')
  for (let i = 0; i < MAX_CANVAS_NODES; i++) capBoard.addNote()
  const [c1, c2] = capBoard.snapshot().nodes
  capBoard.removeMany([c1.id, c2.id])
  capBoard.addNote()
  expect(() => capBoard.undoRemove()).toThrow(/最多容纳/)
  expect(capBoard.snapshot().nodes).toHaveLength(MAX_CANVAS_NODES - 1)
  void filler
})

test('局部整理只重排所选子集、保持连线左右分层，并与未选中卡片保持零重叠', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, source, session)
  const first = publication('part-root')
  first.result = { ...first.result, presentation: 'generated-image', publishedAt: 100, items: [first.item] }
  const child = publication('part-child')
  child.result = {
    ...child.result,
    presentation: 'generated-image',
    publishedAt: 200,
    items: [child.item],
    imageInputs: [{ ...first.item, assetId: 'ref-root', id: 'ref-root', sourceImage: { runId: first.result.runId, assetId: first.item.assetId } }]
  }
  board.addImage(first.result, first.item)
  board.addImage(child.result, child.item)
  board.addNote({ x: 300, y: 100 })
  const [rootNode, childNode, blockerNote] = board.snapshot().nodes
  // Place child to the left of root and put an unselected note right where the arranged subset would expand.
  board.moveMany(new Map([
    [childNode.id, { x: 100, y: 100 }],
    [rootNode.id, { x: 260, y: 120 }],
    [blockerNote.id, { x: 420, y: 100 }]
  ]))
  const beforeOrder = board.snapshot().nodes.map(n => n.id)

  board.arrange([rootNode.id, childNode.id])
  const after = board.snapshot().nodes
  expect(after.map(n => n.id)).toEqual(beforeOrder)
  const aRoot = after.find(n => n.id === rootNode.id)!
  const aChild = after.find(n => n.id === childNode.id)!
  const aBlocker = after.find(n => n.id === blockerNote.id)!
  // Unselected note stays untouched.
  expect({ x: aBlocker.x, y: aBlocker.y }).toEqual({ x: 420, y: 100 })
  // Selected linked pair is ordered left-to-right (root -> child).
  expect(aRoot.x + aRoot.width + 72).toBeLessThanOrEqual(aChild.x)
  // Zero overlap across all cards including unselected blocker.
  for (let i = 0; i < after.length; i++) for (let j = i + 1; j < after.length; j++) {
    const a = after[i], b = after[j]
    expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true)
  }
})

test('画布内容摘要按空态、生成中、单一类型与混合内容生成紧凑文案', () => {
  expect(summarizeCanvasNodes([])).toEqual({ total: 0, generating: 0, images: 0, videos: 0, audios: 0, notes: 0, label: '' })
  const img = publication('sum-img')
  const imageNode: CanvasNode = { kind: 'image', id: 'img-1', x: 0, y: 0, width: 100, height: 100, result: img.result }
  const videoNode: CanvasNode = { kind: 'media', id: 'vid-1', x: 0, y: 0, width: 100, height: 100, result: img.result, format: 'mp4', mediaKind: 'video' }
  const audioNode: CanvasNode = { kind: 'media', id: 'aud-1', x: 0, y: 0, width: 100, height: 100, result: img.result, format: 'mp3', mediaKind: 'audio' }
  const noteNode: CanvasNode = { kind: 'note', id: 'note-1', x: 0, y: 0, width: 100, height: 100, text: '草稿' }
  const runningImageFrame: CanvasNode = { kind: 'image-frame', id: 'frame-1', x: 0, y: 0, width: 100, height: 100, runId: 'r1', index: 0, state: 'running', prompt: 'p' }
  const runningMediaFrame: CanvasNode = { kind: 'media-frame', id: 'mframe-1', x: 0, y: 0, width: 100, height: 100, runId: 'r2', toolCallId: 'tc-1', mediaKind: 'video', state: 'running' }

  expect(summarizeCanvasNodes([imageNode, { ...imageNode, id: 'img-2' }]).label).toBe('2 张图')
  expect(summarizeCanvasNodes([videoNode]).label).toBe('1 个视频')
  expect(summarizeCanvasNodes([audioNode, { ...audioNode, id: 'aud-2' }]).label).toBe('2 段音频')
  expect(summarizeCanvasNodes([noteNode]).label).toBe('1 条便签')
  expect(summarizeCanvasNodes([imageNode, noteNode]).label).toBe('2 项内容')
  expect(summarizeCanvasNodes([runningImageFrame]).label).toBe('1 生成中')
  expect(summarizeCanvasNodes([runningImageFrame, runningMediaFrame, imageNode]).label).toBe('2 生成中 · 1 项')
})

test('视口连线裁剪只保留与视口及 overscan 相交的连线，并正确保留跨视口长连线', () => {
  const camera = { x: 0, y: 0, zoom: 1 }
  const viewport = { width: 1000, height: 800 }
  const inView = { from: { x: 100, y: 100, width: 200, height: 200 }, to: { x: 400, y: 100, width: 200, height: 200 }, id: 'in' }
  // Both endpoints lie outside the viewport + overscan on opposite sides, so the bounding box crosses the viewport.
  const spanning = { from: { x: -800, y: 200, width: 100, height: 100 }, to: { x: 1800, y: 200, width: 100, height: 100 }, id: 'span' }
  const farRight = { from: { x: 2000, y: 100, width: 200, height: 200 }, to: { x: 2400, y: 100, width: 200, height: 200 }, id: 'far-right' }
  const farBelow = { from: { x: 100, y: 2000, width: 200, height: 200 }, to: { x: 400, y: 2200, width: 200, height: 200 }, id: 'far-below' }

  expect(canvasEdgeVisible(inView.from, inView.to, camera, viewport, 200)).toBe(true)
  expect(canvasEdgeVisible(spanning.from, spanning.to, camera, viewport, 200)).toBe(true)
  expect(canvasEdgeVisible(farRight.from, farRight.to, camera, viewport, 200)).toBe(false)
  expect(canvasEdgeVisible(farBelow.from, farBelow.to, camera, viewport, 200)).toBe(false)
  expect(canvasVisibleLinks([inView, spanning, farRight, farBelow], camera, viewport, 200).map(l => l.id)).toEqual(['in', 'span'])
  // Zero-sized viewport falls back to keeping all links.
  expect(canvasVisibleLinks([inView, farRight], camera, { width: 0, height: 0 }, 200)).toHaveLength(2)
})

test('详情面板采用下方或覆盖布局时都给缩放工具留出空间', () => {
  const size = { width: 600, height: 840 }, toolbarTop = size.height - 14 - 38
  for (const anchor of [
    { x: 30, y: 110, width: 272, height: 215 },
    { x: -40, y: 100, width: 680, height: 760 }
  ]) {
    const position = canvasInspectorPosition(anchor, size.width, size.height)
    expect(position).toBeDefined()
    const top = position!.top ?? size.height - position!.bottom! - position!.maxHeight
    expect(top + position!.maxHeight).toBeLessThanOrEqual(toolbarTop)
    expect(position!.maxHeight).toBeGreaterThanOrEqual(64)
  }
})

test('图片提示词在下方不足时切换到更宽裕的上方，并避开画布工具', () => {
  const anchor = { x: 200, y: 360, width: 300, height: 210 }
  expect(canvasInspectorPosition(anchor, 900, 840, 0, undefined, true)).toMatchObject({ bottom: 490, maxHeight: 284 })
  expect(canvasInspectorPosition(anchor, 900, 1050, 0, undefined, true)).toMatchObject({ top: 580, maxHeight: 416 })
  const overlapped = canvasInspectorPosition({ x: 0, y: 40, width: 250, height: 140 }, 900, 840, 0, undefined, true)
  const top = overlapped!.top ?? 840 - overlapped!.bottom! - overlapped!.maxHeight
  expect(top).toBeGreaterThanOrEqual(66)
})

test('syncPublications 对等价成果不触发重复发布与落盘，自动镜头调整防抖落盘', () => {
  class CountingStorage extends MemoryStorage {
    writes = 0
    override setItem(key: string, value: string): void { this.writes++; super.setItem(key, value) }
  }
  const storage = new CountingStorage(), board = new CanvasBoard(storage, source, session)
  const history = new CanvasPublicationHistory(session)
  const first = publication('sync-a')
  first.result = { ...first.result, presentation: 'generated-image', publishedAt: 100, items: [first.item] }
  let notifications = 0
  const unsubscribe = board.subscribe(() => { notifications++ })

  history.observe([{ id: first.result.assistantMessageId, finalResult: first.result }])
  board.syncPublications(history)
  const afterFirstWrites = storage.writes
  const afterFirstNotifications = notifications
  expect(board.snapshot().nodes).toHaveLength(1)

  // Equivalent cloned publication must not emit or rewrite storage.
  history.observe([{ id: first.result.assistantMessageId, finalResult: structuredClone(first.result) }])
  board.syncPublications(history)
  expect(notifications).toBe(afterFirstNotifications)
  expect(storage.writes).toBe(afterFirstWrites)

  // Automatic camera update (manual = true) defers storage write until flush().
  const beforeAutoCamera = storage.writes
  board.setCamera({ x: 120, y: 80, zoom: 0.9 }, true)
  expect(storage.writes).toBe(beforeAutoCamera)
  expect(board.snapshot().camera).toEqual({ x: 120, y: 80, zoom: 0.9 })
  board.flush()
  expect(storage.writes).toBe(beforeAutoCamera + 1)

  unsubscribe()
})
