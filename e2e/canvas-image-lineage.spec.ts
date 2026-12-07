// Newly published edits must keep their actual source(s), including when pinned newest-first or restored after restart.
import { expect, test } from '@playwright/test'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import { CanvasBoard, CanvasPublicationHistory, canvasImageLinks, MAX_CANVAS_NODES, type CanvasImage } from '../src/renderer/src/features/canvas/canvas-board'

class BoardStorage implements Storage {
  writes = 0
  private readonly values = new Map<string, string>()
  get length(): number { return this.values.size }
  clear(): void { this.values.clear() }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
  removeItem(key: string): void { this.values.delete(key) }
  setItem(key: string, value: string): void { this.writes++; this.values.set(key, value) }
}
function asset(name: string, color: string, source?: FinalResult): FinalResultItem {
  return { id: `entry-${name}`, name: `${name}.png`, assetId: `asset-${name}`, path: `images/${name}.png`, mimeType: 'image/png',
    size: 1024, sha256: color.repeat(64), kind: 'image', ...(source ? { sourceImage: { runId: source.runId, assetId: source.items[0].assetId } } : {}) }
}
function publish(time: number, name: string, digest: string, imageInputs?: FinalResultItem[]): FinalResult {
  return { schemaVersion: 1, presentation: 'generated-image', sessionId: 'room', turnId: `t${time}`, runId: `r${time}`,
    publishedAt: time, assistantMessageId: `assistant-${time}`, text: name, items: [asset(name, digest)], imageInputs }
}
function images(board: CanvasBoard): CanvasImage[] { return board.snapshot().nodes.filter((n): n is CanvasImage => n.kind === 'image') }
function edges(board: CanvasBoard): string[] {
  return canvasImageLinks(board.snapshot().nodes).map(({ from, to }) => `${from.result.items[0].name}→${to.result.items[0].name}`).sort()
}

test('画布：先加入混图，再加入历史图，上传来源保留为可读卡片，原图沿用已有位置和连线', () => {
  const disk = new BoardStorage(), initial = new CanvasBoard(disk, '', 'room')
  const a = publish(10, '蓝猫', 'a'), b = publish(20, '蓝猫修改', 'b', [asset('第一轮输入', 'a', a)])
  const c = publish(30, '混图', 'c', [asset('第二轮输入', 'b', b), asset('用户上传', 'd')])
  initial.addImage(c, c.items[0])
  expect(images(initial)).toHaveLength(3)
  expect(edges(initial)).toEqual(['用户上传.png→混图.png', '第二轮输入.png→混图.png'].sort())
  const bProxy = images(initial).find(n => n.upstream?.runId === b.runId)!
  initial.move(bProxy.id, { x: -30, y: 610 })
  initial.addImage(b, b.items[0]); initial.addImage(a, a.items[0]); initial.addImage(c, c.items[0])
  const wanted = ['蓝猫.png→蓝猫修改.png', '蓝猫修改.png→混图.png', '用户上传.png→混图.png'].sort()
  expect(images(initial)).toHaveLength(4)
  const original = images(initial).find(n => n.result.runId === a.runId)!, edited = images(initial).find(n => n.id === bProxy.id)!
  expect(original.x + original.width).toBeLessThan(edited.x)
  expect(original.y + original.height / 2).toBe(edited.y + edited.height / 2)
  expect(edges(initial)).toEqual(wanted)
  expect(images(initial).find(n => n.id === bProxy.id)).toMatchObject({ x: -30, y: 610, result: { runId: b.runId } })
  const fromDisk = new CanvasBoard(disk, '', 'room'), upload = images(fromDisk).find(n => n.input)!
  expect(upload.result.items[0]).toEqual(c.imageInputs![1]); expect(upload.result.imageInputs).toBeUndefined()
  expect(edges(fromDisk)).toEqual(wanted)
  fromDisk.remove(bProxy.id); expect(edges(fromDisk)).toEqual(['用户上传.png→混图.png'])
  fromDisk.undoRemove(); expect(edges(fromDisk)).toEqual(wanted)
  expect(new CanvasBoard(disk, 'other-account', 'room').snapshot().nodes).toHaveLength(0)
})

test('画布：相同像素可来自不同的图；有明确来源时按成果身份匹配，无从确定时保留上传原图，不画自环', () => {
  const board = new CanvasBoard(new BoardStorage(), '', 'room')
  const first = publish(1, '原图甲', 'a'), second = publish(2, '原图乙', 'a')
  board.addImage(first, first.items[0]); board.addImage(second, second.items[0])
  const edit = publish(3, '像素没变', 'a', [asset('快照甲', 'a', first), asset('独立上传', 'a')])
  board.addImage(edit, edit.items[0]); expect(images(board)).toHaveLength(4)
  expect(edges(board)).toEqual(['原图甲.png→像素没变.png', '独立上传.png→像素没变.png'].sort())
  expect(canvasImageLinks(board.snapshot().nodes).every(link => link.from.id !== link.to.id)).toBe(true)
  expect(() => board.addImage({ ...edit, sessionId: 'other' }, edit.items[0])).toThrow(/当前会话/)
  expect(images(board)).toHaveLength(4)
})

test('画布：独立上传与唯一一张较早生成的原图字节相同，仍保留上传来源，后来的同字节图片也不补错线', () => {
  const board = new CanvasBoard(new BoardStorage(), '', 'room'), first = publish(1, '原稿', 'a'), later = publish(10, '以后才生成的相同工件', 'b')
  board.addImage(first, first.items[0]); board.addImage(later, later.items[0])
  const edit = publish(2, '编辑', 'c', [asset('快照', 'a'), asset('另一个上传', 'b')])
  board.addImage(edit, edit.items[0])
  expect(edges(board)).toEqual(['快照.png→编辑.png', '另一个上传.png→编辑.png'].sort())
  expect(images(board).filter(n => n.input).map(n => n.result.items[0].name).sort()).toEqual(['快照.png', '另一个上传.png'].sort())
})

test('画布：再次把上传来源加入会话，新的编辑指向当时选中的那一张来源卡，而非同内容的生成图', () => {
  const board = new CanvasBoard(new BoardStorage(), '', 'room')
  const one = publish(1, '最初生成', 'a', [asset('上传来源', 'a')])
  board.addImage(one, one.items[0])
  const snap = images(board).find(n => n.input)!
  const reused = asset('这次的输入', 'a'); reused.sourceImage = { runId: snap.result.runId, assetId: snap.result.items[0].assetId }
  const two = publish(2, '再次编辑', 'b', [reused]); board.addImage(two, two.items[0])
  expect(images(board)).toHaveLength(3)
  expect(edges(board)).toEqual(['上传来源.png→最初生成.png', '上传来源.png→再次编辑.png'].sort())
})

const asMessage = (result: FinalResult): { id: string; finalResult: FinalResult } => ({ id: result.assistantMessageId, finalResult: result })
const chain = (): FinalResult[] => {
  const a = publish(10, '原稿', 'a'), b = publish(20, '第一次编辑', 'b', [asset('编辑时的底图', 'a', a)])
  return [a, b, publish(30, '合成成品', 'c', [asset('合成时的底图', 'b', b), asset('上传的瓶子', 'd')])]
}
test('仅加入合成成品一次：补全已读来源、保留上传、不加载无关同像素图片，只保存和定位一次', () => {
  const [a, b, c] = chain(), disk = new BoardStorage(), board = new CanvasBoard(disk, 'owner', 'room'), history = new CanvasPublicationHistory('room')
  history.observe([a, publish(4, '同像素但独立的图片', 'a'), b].map(asMessage))
  history.observe([asMessage(c)]) // Earlier turns disappeared through pagination, not withdrawal.
  let notified = 0; board.subscribe(() => notified++)
  board.addImage(c, c.items[0], undefined, history.values())
  expect(images(board)).toHaveLength(4)
  expect(edges(board)).toEqual(['原稿.png→第一次编辑.png', '第一次编辑.png→合成成品.png', '上传的瓶子.png→合成成品.png'].sort())
  const root = images(board).find(n => n.result.runId === c.runId && !n.input)!
  expect(board.snapshot()).toMatchObject({ selection: root.id, reveal: 1, fitLineageOnReveal: 1 })
  expect(notified).toBe(1); expect(disk.writes).toBe(1)
  const original = images(board).find(n => n.result.runId === a.runId)!
  board.move(original.id, { x: -90, y: 355 }); board.setCamera({ zoom: 2, x: 150, y: 90 })
  const writes = disk.writes, previous = board.snapshot().nodes
  board.addImage(c, c.items[0], undefined, history.values())
  expect(board.snapshot()).toMatchObject({ nodes: previous, selection: root.id, reveal: 2, fitLineageOnReveal: 1, camera: { zoom: 2, x: 150, y: 90 } })
  expect(disk.writes).toBe(writes)
  const restored = new CanvasBoard(disk, 'owner', 'room')
  expect(restored.snapshot().fitLineageOnReveal).toBeUndefined(); expect(edges(restored)).toEqual(edges(board))
})

test('未加载、来源错配、时间倒置、跨会话或同名资产内容冲突时只保留可读取的直接输入', () => {
  const [a, b, c] = chain(), sameIdWrongBytes = { ...b, items: [{ ...b.items[0], sha256: 'd'.repeat(64) }] }
  for (const loaded of [[a], [a, { ...b, sessionId: 'other' }], [a, sameIdWrongBytes], [a, { ...b, publishedAt: 100 }], [a, b, sameIdWrongBytes]]) {
    const board = new CanvasBoard(new BoardStorage(), '', 'room')
    board.addImage(c, c.items[0], undefined, loaded)
    expect(edges(board)).toEqual(['合成时的底图.png→合成成品.png', '上传的瓶子.png→合成成品.png'].sort())
    const fallback = images(board).find(n => n.upstream?.runId === b.runId)!
    expect(fallback.result.runId).toBe(c.runId); expect(fallback.result.items[0].assetId).toBe(c.imageInputs![0].assetId)
  }
})

test('已加载的回滚或部分撤回会替换原清单；翻页不会恢复旧来源，仍能使用直接快照', () => {
  const [a, b, c] = chain(), another = asset('同一次发布的其它图片', 'd')
  for (const change of [[asMessage({ ...b, items: [] })], [asMessage({ ...b, items: [another] })], [{ id: b.assistantMessageId }]]) {
    const history = new CanvasPublicationHistory('room'), board = new CanvasBoard(new BoardStorage(), '', 'room')
    history.observe([asMessage(a), asMessage(b)]); history.observe(change); history.observe([asMessage(c)])
    board.addImage(c, c.items[0], undefined, history.values())
    expect(images(board)).toHaveLength(3)
    expect(edges(board)).toContain('合成时的底图.png→合成成品.png')
  }
})

test('容量紧张时先保留成品和直接参考；连直接参考也放不下则不改现有卡、选中项或存储', () => {
  const [a, b, c] = chain()
  for (const space of [2, 3]) {
    const disk = new BoardStorage(), board = new CanvasBoard(disk, 'owner', 'room')
    for (let i = 0; i < MAX_CANVAS_NODES - space; i++) board.addNote({ x: 1000 + i * 320, y: 300 })
    const old = board.snapshot(), writes = disk.writes
    const pin = (): void => board.addImage(c, c.items[0], undefined, [a,b])
    if (space === 2) {
      expect(pin).toThrow(/剩余位置/); expect(board.snapshot()).toBe(old); expect(disk.writes).toBe(writes)
    } else {
      pin(); expect(disk.writes).toBe(writes + 1)
      expect(board.snapshot().fitLineageOnReveal).toBeUndefined()
      expect(board.snapshot().nodes.slice(0, old.nodes.length)).toEqual(old.nodes)
      expect(board.snapshot().nodes).toHaveLength(MAX_CANVAS_NODES); expect(images(board)).toHaveLength(3)
      expect(edges(board)).toEqual(['合成时的底图.png→合成成品.png', '上传的瓶子.png→合成成品.png'].sort())
      expect(edges(new CanvasBoard(disk, 'owner', 'room'))).toEqual(edges(board))
    }
  }
})

test('明确选择旧的上传快照时，补入该快照本身而不是那次生成的其它输出', () => {
  const [a, b, c] = chain(), previousUpload = c.imageInputs![1], reused = asset('新一轮使用的上传图', 'd')
  reused.sourceImage = { runId: c.runId, assetId: previousUpload.assetId }
  const target = publish(42, '新的编辑', 'e', [reused]); const board = new CanvasBoard(new BoardStorage(), '', 'room')
  board.addImage(target, target.items[0], undefined, [a, b, c])
  expect(images(board)).toHaveLength(2); expect(edges(board)).toEqual(['上传的瓶子.png→新的编辑.png'])
  expect(images(board).find(n => n.input)?.result.items[0]).toMatchObject({ assetId: previousUpload.assetId, sha256: previousUpload.sha256 })
})

test('同一 sourceAttachment 跨轮复用只保留一张参考卡并连向各自输出；无来源旧记录与独立上传不误合并', () => {
  const canonical = { messageId: 'msg-1', attachmentId: 'att-bottle' }
  const input1: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-1', id: 'in-1', sourceAttachment: canonical }
  const input2: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-2', id: 'in-2', sourceAttachment: canonical }
  const legacyNoOrigin: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-legacy', id: 'in-legacy' }
  const independentUpload: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-ind', id: 'in-ind', sourceAttachment: { messageId: 'msg-4', attachmentId: 'att-other' } }
  const r1 = publish(1, '成图一', '1', [input1])
  const r2 = publish(2, '成图二', '2', [input2])
  const r3 = publish(3, '旧记录成图', '3', [legacyNoOrigin])
  const r4 = publish(4, '独立上传成图', '4', [independentUpload])

  const disk = new BoardStorage(), history = new CanvasPublicationHistory('room'), board = new CanvasBoard(disk, 'owner', 'room')
  history.observe([{ id: r1.assistantMessageId, finalResult: r1 }, { id: r2.assistantMessageId, finalResult: r2 }])
  board.syncPublications(history)
  expect(images(board).filter(n => n.input)).toHaveLength(1)
  const sharedCard = images(board).find(n => n.input)!
  board.move(sharedCard.id, { x: 88, y: 144 })
  expect(edges(board)).toEqual(['瓶子.png→成图一.png', '瓶子.png→成图二.png'].sort())

  // Old records without sourceAttachment and independent uploads with distinct sourceAttachment stay separate.
  history.observe([{ id: r3.assistantMessageId, finalResult: r3 }, { id: r4.assistantMessageId, finalResult: r4 }])
  board.syncPublications(history)
  expect(images(board).filter(n => n.input)).toHaveLength(3)
  expect(images(board).find(n => n.id === sharedCard.id)).toMatchObject({ x: 88, y: 144 })

  // Removing the shared attachment card keeps it hidden when a third turn reuses the same sourceAttachment.
  board.removeMany([sharedCard.id])
  const input5: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-5', id: 'in-5', sourceAttachment: canonical }
  const r5 = publish(5, '成图三', '5', [input5])
  history.observe([{ id: r5.assistantMessageId, finalResult: r5 }])
  board.syncPublications(history)
  expect(images(board).filter(n => n.input)).toHaveLength(2)

  // If the original carrier r1 is withdrawn, undoRemove rebinds the shared card to surviving publication r2.
  history.observe([{ id: r1.assistantMessageId, finalResult: null }])
  board.syncPublications(history)
  board.undoRemove()
  const restored = images(board).find(n => n.input && n.sourceAttachment?.attachmentId === canonical.attachmentId)
  expect(restored?.result.runId).toBe(r2.runId)
  expect(edges(board)).toContain('瓶子.png→成图二.png')
  expect(edges(board)).toContain('瓶子.png→成图三.png')
})
