/** The Work canvas stores references to published originals and belongs to exactly one account/session.
 * Run only this spec: no real accounts, engine process, Electron, export UI or working-directory files. */
import { test, expect } from '@playwright/test'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import { CanvasBoard, sessionCanvasBoard, forgetCanvasBoard, canvasStorageKey, fitCamera, centerCamera, zoomCamera, MIN_ZOOM, MAX_ZOOM, MAX_CANVAS_NODES, type CanvasNode } from '../src/renderer/src/features/canvas/canvas-board'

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
