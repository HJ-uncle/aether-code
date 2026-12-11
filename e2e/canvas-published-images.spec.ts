// Published images and media: canvas projection, image lineage, pagination, rollback, camera and manual hides.
import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import type { RootRun } from '../src/shared/root-run'
import {
  CanvasBoard,
  CanvasPublicationHistory,
  canvasImageLinks,
  MAX_CANVAS_NODES,
  type CanvasImage,
  type CanvasMedia
} from '../src/renderer/src/features/canvas/canvas-board'
import { canvasMediaSyncMeta } from '../src/renderer/src/features/canvas/legacy-image-prompts'
import type { ChatMessage } from '../src/renderer/src/core/engine/useChat'

class Disk implements Storage {
  writes = 0
  data = new Map<string, string>()
  get length(): number {
    return this.data.size
  }
  clear(): void {
    this.data.clear()
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }
  key(i: number): string | null {
    return [...this.data.keys()][i] ?? null
  }
  removeItem(key: string): void {
    this.data.delete(key)
  }
  setItem(key: string, value: string): void {
    this.writes++
    this.data.set(key, value)
  }
}
const room = 'canvas-session'
function asset(name: string, digest: string, from?: FinalResult): FinalResultItem {
  return {
    id: name,
    name: name + '.png',
    path: 'images/' + name,
    mimeType: 'image/png',
    size: 100,
    assetId: name,
    kind: 'image',
    sha256: digest.repeat(64),
    ...(from ? { sourceImage: { runId: from.runId, assetId: from.items[0].assetId } } : {})
  }
}
function image(id: string, time: number, digest: string, refs?: FinalResultItem[]): FinalResult {
  return {
    schemaVersion: 1,
    presentation: 'generated-image',
    runId: id,
    assistantMessageId: 'm-' + id,
    turnId: 't-' + id,
    sessionId: room,
    publishedAt: time,
    text: 'done',
    items: [asset(id, digest)],
    ...(refs ? { imageInputs: refs } : {})
  }
}
const draw = image('cat', 1, 'a'),
  edit = image('turtle', 2, 'b', [asset('cat-snapshot', 'a', draw)]),
  mix = image('mix', 3, 'c', [asset('turtle-snapshot', 'b', edit), asset('bottle', 'd')])
type PublicationMessage = { id: string; finalResult?: FinalResult; run?: Pick<RootRun, 'sessionId' | 'runId' | 'turnId' | 'seq'> }
const message = (finalResult: FinalResult): PublicationMessage => ({ id: finalResult.assistantMessageId, finalResult })
const orderedMessage = (finalResult: FinalResult, seq: number): PublicationMessage => ({
  ...message(finalResult), run: { sessionId: finalResult.sessionId, runId: finalResult.runId, turnId: finalResult.turnId, seq }
})
const images = (board: CanvasBoard): CanvasImage[] =>
  board.snapshot().nodes.filter((n): n is CanvasImage => n.kind === 'image')
const edges = (board: CanvasBoard): string[] =>
  canvasImageLinks(board.snapshot().nodes)
    .map(({ from, to }) => from.result.items[0].id + '>' + to.result.items[0].id)
    .sort()
const find = (board: CanvasBoard, id: string): CanvasImage =>
  images(board).find((n) => n.result.items[0].id === id)!
const create = (
  disk = new Disk()
): { board: CanvasBoard; history: CanvasPublicationHistory; disk: Disk } => ({
  board: new CanvasBoard(disk, 'owner', room),
  history: new CanvasPublicationHistory(room),
  disk
})
function show(
  board: CanvasBoard,
  history: CanvasPublicationHistory,
  ...messages: PublicationMessage[]
): boolean {
  if (!history.observe(messages)) return false
  board.syncPublications(history)
  return true
}

const mediaNodes = (board: CanvasBoard): CanvasMedia[] =>
  board.snapshot().nodes.filter((node): node is CanvasMedia => node.kind === 'media')

function mediaFile(id: string, mimeType: string): FinalResultItem {
  return { id, assetId: id, kind: 'file', name: '同名交付.mp4', path: 'delivery/asset.mp4', mimeType,
    size: 32, sha256: 'e'.repeat(64) }
}

test('媒体按发布轮次和资产区分，同名同字节也不合并，不参与图片来源连线', () => {
  const { board, history, disk } = create()
  const clip = mediaFile('clip', 'video/mp4'), voice = mediaFile('voice', 'audio/x-wav')
  const first = { ...draw, items: [...draw.items, clip] }
  const second = { ...edit, items: [...edit.items, clip, voice, mediaFile('not-a-clip', 'application/octet-stream')] }
  const foreign = { ...second, sessionId: 'foreign', runId: 'foreign-run', assistantMessageId: 'foreign-answer' }
  show(board, history, message(first), message(second), message(foreign))
  expect(mediaNodes(board).map(node => [node.result.runId, node.result.items[0].assetId, node.format])).toEqual([
    [first.runId, 'clip', 'mp4'], [second.runId, 'clip', 'mp4'], [second.runId, 'voice', 'wav']
  ])
  expect(edges(board)).toEqual(['cat>turtle'])
  board.revealMedia(second, clip)
  const selected = mediaNodes(board)[1]
  expect(board.snapshot().selection).toBe(selected.id)
  board.move(selected.id, { x: 321, y: -50 })
  board.setCamera({ x: 19, y: 42, zoom: 1.4 })
  const saved = board.snapshot(), writes = disk.writes
  show(board, history, message(structuredClone(second)))
  expect(board.snapshot()).toMatchObject({ selection: selected.id, nodes: saved.nodes, camera: saved.camera })
  expect(disk.writes).toBe(writes)
  const reopened = create(disk)
  show(reopened.board, reopened.history, message(second))
  expect(mediaNodes(reopened.board)).toEqual(mediaNodes(board))
  expect(edges(reopened.board)).toEqual(['cat>turtle'])
  expect(new CanvasBoard(disk, 'other-account', room).snapshot().nodes).toEqual([])
})

test('移除媒体可撤销和重新定位；失效的发布记录不能被定位或撤销带回', () => {
  const { board, history, disk } = create()
  const clip = mediaFile('clip', 'video/mp4')
  const publication = { ...draw, presentation: undefined, items: [clip] }
  show(board, history, message(publication))
  const [tile] = mediaNodes(board)
  board.remove(tile.id)
  board.undoRemove()
  expect(mediaNodes(board)).toEqual([tile])
  board.remove(tile.id)
  const reopened = create(disk)
  show(reopened.board, reopened.history, message(publication))
  expect(mediaNodes(reopened.board)).toEqual([])
  reopened.board.revealMedia(publication, clip)
  const [restored] = mediaNodes(reopened.board)
  expect(restored.result.items).toEqual([clip])
  reopened.board.remove(restored.id)
  show(reopened.board, reopened.history, message({ ...publication, items: [] }))
  expect(() => reopened.board.revealMedia(publication, clip)).toThrow(/不在本轮交付物/)
  show(reopened.board, reopened.history, message(edit))
  reopened.board.undoRemove()
  expect(mediaNodes(reopened.board)).toEqual([])
})

test('画布已满时媒体不挤掉已有卡片，腾出空间后可补入', () => {
  const { board, history } = create()
  for (let index = 0; index < MAX_CANVAS_NODES; index++) board.addNote({ x: index * 300, y: 100 })
  const previous = board.snapshot().nodes
  const clip = mediaFile('clip', 'video/mp4'), publication = { ...draw, presentation: undefined, items: [clip] }
  show(board, history, message(publication))
  expect(board.snapshot()).toMatchObject({ nodes: previous, omittedMedia: 1 })
  expect(() => board.revealMedia(publication, clip)).toThrow(/已放满/)
  expect(board.snapshot().nodes).toBe(previous)
  board.remove(previous[0].id)
  board.retryProjection()
  expect(board.snapshot().omittedMedia).toBe(0)
  expect(mediaNodes(board).map(node => node.result.items[0])).toEqual([clip])
})

test('第一张图和后续改图自动进入会话画布，混图引用真实原件，不抢选区或反复写盘', () => {
  const { board, history, disk } = create()
  show(board, history, message(draw))
  expect(images(board)).toHaveLength(1)
  expect(disk.writes).toBe(1)
  expect(board.snapshot()).toMatchObject({ selection: null, fitLineageOnReveal: 1, reveal: 1 })
  show(board, history, message(draw), message(edit))
  expect(edges(board)).toEqual(['cat>turtle'])
  show(board, history, message(draw), message(edit), message(mix))
  expect(images(board)).toHaveLength(4)
  expect(edges(board)).toEqual(['bottle>mix', 'cat>turtle', 'turtle>mix'])
  expect(disk.writes).toBe(3)
  for (let i = 0; i < 4; i++)
    expect(show(board, history, message(draw), message(edit), message(mix))).toBe(false)
  show(board, history, ...[draw, edit, mix].map((v) => message(structuredClone(v))))
  expect(disk.writes).toBe(3)
  expect(board.snapshot().selection).toBeNull()
})

test('批次补发刷新发布时间，补到运行顺序后原卡接管已有快照，后续引用不再落快照', () => {
  const { board, history, disk } = create()
  const first = { ...draw.items[0], imageFrame: { index: 1, prompt: '角色设定原图', inputAssetIds: [] } }
  const initial = { ...draw, items: [first] }
  const extended = { ...initial, publishedAt: 30, items: [first,
    { ...asset('late-frame', 'f'), imageFrame: { index: 2, prompt: '追加分镜', inputAssetIds: [] } }] }
  show(board, history, message(initial))
  const original = find(board, 'cat')
  board.move(original.id, { x: 91, y: -20 })
  show(board, history, message(extended), message(edit))
  expect(edges(board)).toEqual(['cat-snapshot>turtle'])
  expect(find(board, 'cat-snapshot')).toBeDefined()

  expect(show(board, history, orderedMessage(extended, 10), orderedMessage(edit, 11))).toBe(true)
  expect(edges(board)).toEqual(['cat>turtle'])
  expect(find(board, 'cat-snapshot')).toBeUndefined()
  expect(find(board, 'cat')).toMatchObject({ id: original.id, x: 91, y: -20, result: { items: [first] } })
  expect(board.snapshot().hiddenImages).toEqual([])

  const repeated = image('second-edit', 3, 'e', [asset('cat-second-snapshot', 'a', draw), asset('separate-upload', 'a')])
  show(board, history, orderedMessage(repeated, 12))
  expect(images(board).filter(n => n.input).map(n => n.result.items[0].assetId)).toEqual(['separate-upload'])
  expect(edges(board)).toEqual(['cat>second-edit', 'cat>turtle', 'separate-upload>second-edit'])
  expect(new CanvasBoard(disk, 'owner', room).snapshot().nodes).toEqual(board.snapshot().nodes)
  expect(edges(new CanvasBoard(disk, 'owner', room))).toEqual(edges(board))
})

test('原图与快照同在画布时，仅收起实际可以接回原图的卡，仍被明确选用的旧快照保留', () => {
  const { board, history } = create()
  const initial = { ...edit, imageInputs: [asset('cat-snapshot', 'a')] }
  const other = image('other-edit', 3, 'f', [asset('second-snapshot', 'a')])
  show(board, history, message(draw), message(initial), message(other))
  const original = find(board, 'cat'), proxy = find(board, 'cat-snapshot')
  const continued = image('continued-edit', 4, 'e', [{ ...asset('explicit-choice', 'a'),
    sourceImage: { runId: initial.runId, assetId: proxy.result.items[0].assetId } }])
  show(board, history, message(edit), message({ ...other, imageInputs: [asset('second-snapshot', 'a', draw)] }), message(continued))
  expect(find(board, 'cat')).toBe(original)
  expect(find(board, 'cat-snapshot')?.id).toBe(proxy.id)
  expect(find(board, 'second-snapshot')).toBeUndefined()
  expect(edges(board)).toEqual(['cat-snapshot>continued-edit', 'cat>other-edit', 'cat>turtle'])
  expect(board.previewImages().filter(n => n.input).map(n => n.result.items[0].assetId)).toEqual(['cat-snapshot'])
})

test('拖动原图和手调视角后，新成品保留便签、位置、选择和镜头；重开仍显示同一批原图', () => {
  const { board, history, disk } = create()
  show(board, history, message(draw))
  board.addNote()
  const note = board.snapshot().selection!
  board.editNote(note, '我正在整理')
  const initial = find(board, 'cat').id
  board.move(initial, { x: 234, y: -99 })
  board.setCamera({ x: 71, y: 13, zoom: 1.7 })
  const before = board.snapshot()
  show(board, history, message(edit), message(mix))
  expect(board.snapshot()).toMatchObject({
    selection: note,
    manualCamera: true,
    camera: before.camera,
    reveal: before.reveal
  })
  expect(find(board, 'cat')).toMatchObject({ id: initial, x: 234, y: -99 })
  expect(board.snapshot().nodes.find((n) => n.id === note)).toMatchObject({ text: '我正在整理' })
  const reopen = create(disk)
  show(reopen.board, reopen.history, message(mix))
  expect(edges(reopen.board)).toEqual(edges(board))
  expect(reopen.board.snapshot().camera).toEqual(before.camera)
})

test('手动移除的结果和上传图在流更新、后续编辑和重开后不复活；在画布中查看可显式恢复该结果', () => {
  const { board, history, disk } = create()
  show(board, history, ...[draw, edit, mix].map(message))
  board.remove(find(board, 'cat').id)
  board.remove(find(board, 'bottle').id)
  const next = image('fourth', 4, 'e', [asset('first-again', 'a', draw)])
  show(board, history, ...[draw, edit, mix, next].map(message))
  expect(
    images(board)
      .map((n) => n.result.items[0].id)
      .sort()
  ).toEqual(['fourth', 'mix', 'turtle'])
  expect(edges(board)).toEqual(['turtle>mix'])
  const reopen = create(disk)
  show(reopen.board, reopen.history, ...[draw, edit, mix, next].map(message))
  expect(edges(reopen.board)).toEqual(['turtle>mix'])
  reopen.board.addImage(draw, draw.items[0], undefined, reopen.history.values())
  expect(edges(reopen.board)).toEqual(['cat>fourth', 'cat>turtle', 'turtle>mix'])
  expect(find(reopen.board, 'bottle')).toBeUndefined()
  reopen.board.remove(find(reopen.board, 'turtle').id)
  reopen.board.undoRemove()
  expect(edges(reopen.board)).toContain('cat>turtle')
})

test('新会话回看历史可先投影合成图；来源翻页补入原位，撤回已知来源只使用仍有效的实际快照', () => {
  const { board, history } = create()
  show(board, history, message(mix))
  const proxy = find(board, 'turtle-snapshot')
  expect(edges(board)).toEqual(['bottle>mix', 'turtle-snapshot>mix'])
  board.move(proxy.id, { x: 123, y: 35 })
  show(board, history, message(draw), message(edit))
  expect(find(board, 'turtle')).toMatchObject({ id: proxy.id, x: 123, y: 35 })
  expect(edges(board)).toEqual(['bottle>mix', 'cat>turtle', 'turtle>mix'])
  show(board, history, { id: edit.assistantMessageId })
  expect(find(board, 'turtle')).toBeUndefined()
  expect(edges(board)).toEqual(['bottle>mix', 'turtle-snapshot>mix'])
  show(board, history, message({ ...mix, items: [] }))
  expect(images(board).map((n) => n.result.items[0].id)).toEqual(['cat'])
  show(
    board,
    history,
    message({ ...draw, sessionId: 'other' }),
    message({ ...edit, presentation: undefined }),
    message({ ...mix, presentation: undefined, imageInputs: undefined })
  )
  expect(images(board).map((n) => n.result.items[0].id)).toEqual(['cat'])
  const replacement = {
    ...image('next-version', 5, 'f'),
    assistantMessageId: draw.assistantMessageId
  }
  show(board, history, message(replacement))
  expect(images(board).map((n) => n.result.items[0].id)).toEqual(['next-version'])
})

test('空间不足时不覆盖便签或留下半成品，重新打开仍能从会话看到已发布的完整原图', () => {
  const { board, history, disk } = create()
  for (let i = 0; i < MAX_CANVAS_NODES - 1; i++) board.addNote({ x: i * 300, y: 300 })
  const before = board.snapshot(),
    writes = disk.writes
  show(board, history, message(mix))
  expect(images(board)).toHaveLength(0)
  expect(board.snapshot().omittedImages).toBe(1)
  expect(board.snapshot().nodes).toEqual(before.nodes)
  expect(disk.writes).toBe(writes)
  show(board, history, message({ ...mix }))
  expect(disk.writes).toBe(writes)
  board.remove(board.snapshot().nodes[0].id)
  board.remove(board.snapshot().nodes[0].id)
  board.retryProjection()
  expect(board.snapshot().omittedImages).toBe(0)
  expect(edges(board)).toEqual(['bottle>mix', 'turtle-snapshot>mix'])
  const reopened = create(disk)
  show(reopened.board, reopened.history, message(mix))
  expect(reopened.board.snapshot().omittedImages).toBe(0)
  expect(edges(reopened.board)).toEqual(['bottle>mix', 'turtle-snapshot>mix'])
})

test('已撤回的图不能被撤销移除复活；存储读取失败时保留原数据，重试成功后自动补图', () => {
  const disk = new Disk(),
    original = create(disk)
  show(original.board, original.history, message(draw))
  original.board.remove(find(original.board, 'cat').id)
  show(original.board, original.history, { id: draw.assistantMessageId })
  original.board.undoRemove()
  expect(images(original.board)).toHaveLength(0)
  const key = disk.key(0)!,
    saved = disk.getItem(key)!
  disk.setItem(key, 'invalid JSON')
  const recovered = create(disk),
    writes = disk.writes
  show(recovered.board, recovered.history, message(edit))
  expect(disk.writes).toBe(writes)
  expect(recovered.board.snapshot().saveError).toContain('未能读取')
  disk.setItem(key, saved)
  recovered.board.flush()
  expect(recovered.board.snapshot().saveError).toBeNull()
  expect(images(recovered.board).map((n) => n.result.items[0].id)).toEqual(['turtle'])
})

test('独立出图和无来源旧历史不串线；从中间原图改两版时，同字节上传仍是独立输入', () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WTcAAAAASUVORK5CYII=',
    'base64'
  )
  const pixels = (item: FinalResultItem, bytes = png): FinalResultItem => ({
    ...item,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex')
  })
  const independent = (id: string, time: number): FinalResult => {
    const result = image(id, time, 'a')
    return { ...result, items: result.items.map((item) => pixels(item)) }
  }
  const first = independent('first', 1),
    middle = independent('middle', 2)
  // This old manifest has no imageInputs. Neither its text, position, nor identical PNG proves a source.
  const archive = { ...independent('archive', 3), text: '已按前一张图修改。' }
  const { board, history } = create()
  show(board, history, message(first))
  show(board, history, message(middle))
  show(board, history, message(archive))
  expect(images(board)).toHaveLength(3)
  expect(edges(board)).toEqual([])

  const fork = image('fork', 4, 'b', [pixels(asset('selected-middle', 'a', middle))])
  show(board, history, message(fork))
  expect(edges(board)).toEqual(['middle>fork'])
  // The exact same PNG is now both the explicit old canvas source and a separate file upload.
  const upload = pixels(asset('upload', 'a'), Buffer.from(png))
  const blend = image('blend', 5, 'c', [pixels(asset('selected-again', 'a', middle)), upload])
  show(board, history, message(blend))
  const expected = ['middle>blend', 'middle>fork', 'upload>blend']
  expect(images(board)).toHaveLength(6)
  expect(edges(board)).toEqual(expected)
  expect(find(board, 'upload')).toMatchObject({
    input: true,
    result: { runId: blend.runId, items: [upload] }
  })
  expect(find(board, 'middle').id).not.toBe(find(board, 'upload').id)

  // A fresh board reconstructing old history in reverse order must make the same decisions.
  const replay = create()
  show(replay.board, replay.history, ...[blend, fork, archive, middle, first].map(message))
  expect(images(replay.board)).toHaveLength(6)
  expect(edges(replay.board)).toEqual(expected)
})

test('仅拖动排版或整理后重启，保留卡片坐标与视野，且续接消息换 ID 回放不丢失排版', () => {
  const { board, history, disk } = create()
  show(board, history, message(draw), message(edit), message(mix))
  const cat = find(board, 'cat')
  const turtle = find(board, 'turtle')
  const mixNode = find(board, 'mix')
  const bottle = find(board, 'bottle')
  board.move(cat.id, { x: 40, y: 120 })
  board.move(turtle.id, { x: 410, y: 120 })
  board.move(bottle.id, { x: 410, y: 420 })
  board.move(mixNode.id, { x: 780, y: 260 })
  expect(board.snapshot().manualCamera).toBe(true)

  // Reopen without ever moving the camera away from {0,0,1}: must NOT trigger auto-fit reset.
  const reopened = create(disk)
  expect(reopened.board.snapshot().manualCamera).toBe(true)
  expect(reopened.board.snapshot().fitLineageOnReveal).toBeUndefined()

  // Simulate history replay where continuation renamed rendered message IDs while FinalResult keeps assistantMessageId.
  const renamed = [draw, edit, mix].map((r, idx) => ({ id: `segment-${idx}-${r.runId}`, finalResult: r }))
  reopened.history.observe(renamed)
  reopened.board.syncPublications(reopened.history)
  expect(find(reopened.board, 'cat')).toMatchObject({ id: cat.id, x: 40, y: 120 })
  expect(find(reopened.board, 'turtle')).toMatchObject({ id: turtle.id, x: 410, y: 120 })
  expect(find(reopened.board, 'bottle')).toMatchObject({ id: bottle.id, x: 410, y: 420 })
  expect(find(reopened.board, 'mix')).toMatchObject({ id: mixNode.id, x: 780, y: 260 })

  // Even if the original message id temporarily reappears without finalResult while the same run is re-delivered on another message,
  // the arranged coordinates for matching (runId, assetId) stay intact.
  const shiftedEdit: FinalResult = { ...edit, assistantMessageId: 'msg-edit-v2' }
  reopened.history.observe([
    { id: edit.assistantMessageId },
    { id: draw.assistantMessageId, finalResult: draw },
    { id: shiftedEdit.assistantMessageId, finalResult: shiftedEdit },
    { id: mix.assistantMessageId, finalResult: mix }
  ])
  reopened.board.syncPublications(reopened.history)
  expect(find(reopened.board, 'turtle')).toMatchObject({ id: turtle.id, x: 410, y: 120 })
  expect(find(reopened.board, 'mix')).toMatchObject({ id: mixNode.id, x: 780, y: 260 })
})

test('自动整理按连线上下文从左到右分层排布，分支不重叠且孤立图/媒体/便签分区置于下方', () => {
  const { board, history, disk } = create()
  const branch = image('branch', 4, 'e', [asset('from-turtle', 'b', edit)])
  const standalone = image('standalone', 5, 'f')
  const clip = mediaFile('clip', 'video/mp4')
  const mediaPub: FinalResult = { ...draw, runId: 'run-media', turnId: 'turn-media', assistantMessageId: 'msg-media', publishedAt: 6, presentation: undefined, items: [clip], imageInputs: undefined }
  show(board, history, ...[draw, edit, mix, branch, standalone, mediaPub].map(message))
  board.addNote()
  const noteId = board.snapshot().selection!
  board.editNote(noteId, '分镜备注')

  // Scramble every node onto the exact same spot before arranging.
  for (const node of board.snapshot().nodes) board.move(node.id, { x: -300, y: -200 })
  const orderBefore = board.snapshot().nodes.map((n) => n.id)

  board.arrange()
  const nodes = board.snapshot().nodes
  expect(nodes.map((n) => n.id)).toEqual(orderBefore)

  const cat = find(board, 'cat')
  const turtle = find(board, 'turtle')
  const bottle = find(board, 'bottle')
  const mixNode = find(board, 'mix')
  const branchNode = find(board, 'branch')
  const soloNode = find(board, 'standalone')
  const mediaNode = mediaNodes(board)[0]
  const noteNode = nodes.find((n) => n.id === noteId)!

  // Lineage flows left-to-right with enough room for arrows (LINE_GAP = 72).
  expect(cat.x + cat.width + 72).toBeLessThanOrEqual(turtle.x)
  expect(turtle.x + turtle.width + 72).toBeLessThanOrEqual(mixNode.x)
  expect(turtle.x + turtle.width + 72).toBeLessThanOrEqual(branchNode.x)
  expect(bottle.x + bottle.width + 72).toBeLessThanOrEqual(mixNode.x)
  // Secondary upload feeding mix is pulled to the layer right before mix (same column as turtle).
  expect(bottle.x).toBeGreaterThanOrEqual(cat.x + cat.width + 72)
  // Standalone image, media, and note sit cleanly below the linked workflow band.
  const workflowBottom = Math.max(
    cat.y + cat.height,
    turtle.y + turtle.height,
    bottle.y + bottle.height,
    mixNode.y + mixNode.height,
    branchNode.y + branchNode.height
  )
  expect(soloNode.y).toBeGreaterThan(workflowBottom)
  expect(mediaNode.y).toBeGreaterThan(soloNode.y + soloNode.height)
  expect(noteNode.y).toBeGreaterThan(mediaNode.y + mediaNode.height)

  // Zero bounding-box overlap between any pair of nodes.
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true)
    }
  }

  // Arranged positions persist across restart without auto-fit overriding them.
  const reopened = create(disk)
  expect(reopened.board.snapshot().manualCamera).toBe(true)
  expect(reopened.board.snapshot().fitLineageOnReveal).toBeUndefined()
  expect(reopened.board.snapshot().nodes).toEqual(nodes)
})

test('扩展视频/音频格式自动入画布，fitVisualAspect 按比例自适应并保留音频卡片尺寸', () => {
  const { board, history } = create()
  const extMedia = (id: string, name: string, mimeType: string): FinalResultItem => ({
    id, assetId: id, kind: 'file', name, path: 'delivery/' + name, mimeType, size: 1024, sha256: 'f'.repeat(64)
  })
  const pub: FinalResult = {
    ...draw,
    items: [
      draw.items[0],
      extMedia('v-webm', 'shot.webm', 'video/webm'),
      extMedia('v-mov', 'clip.mov', 'video/quicktime'),
      extMedia('a-mp3', 'voice.mp3', 'audio/mpeg'),
      extMedia('a-m4a', 'bgm.m4a', 'audio/mp4'),
      extMedia('a-ogg', 'sfx.ogg', 'audio/ogg'),
      extMedia('a-flac', 'master.flac', 'audio/flac'),
      extMedia('doc-txt', 'readme.txt', 'text/plain')
    ]
  }
  show(board, history, message(pub))
  const nodes = mediaNodes(board)
  expect(nodes.map(n => [n.mediaKind, n.format])).toEqual([
    ['video', 'webm'],
    ['video', 'mov'],
    ['audio', 'mp3'],
    ['audio', 'm4a'],
    ['audio', 'ogg'],
    ['audio', 'flac']
  ])
  const webmNode = nodes[0]
  const movNode = nodes[1]
  const mp3Node = nodes[2]
  expect({ width: mp3Node.width, height: mp3Node.height }).toEqual({ width: 320, height: 84 })

  // Portrait video adapts aspect ratio while preserving minimum width >= 156 for HUD usability
  board.fitVisualAspect(movNode.id, 720, 1280)
  const resizedMov = mediaNodes(board).find(n => n.id === movNode.id)!
  expect(resizedMov.height).toBeGreaterThan(resizedMov.width)
  expect(resizedMov.width).toBeGreaterThanOrEqual(156)

  // Landscape video adapts aspect ratio
  board.fitVisualAspect(webmNode.id, 1920, 1080)
  const resizedWebm = mediaNodes(board).find(n => n.id === webmNode.id)!
  expect(resizedWebm.width).toBeGreaterThan(resizedWebm.height)

  // Audio node ignores fitVisualAspect
  board.fitVisualAspect(mp3Node.id, 400, 400)
  const afterAudio = mediaNodes(board).find(n => n.id === mp3Node.id)!
  expect({ width: afterAudio.width, height: afterAudio.height }).toEqual({ width: 320, height: 84 })
})

test('canvasMediaSyncMeta 在纯文本流式帧中保持稳定，仅在媒体工具或任务状态变化时刷新', () => {
  const baseMessage = (content: string, tools: ChatMessage['tools'] = []): ChatMessage => ({
    id: 'm-1',
    role: 'assistant',
    content,
    thinking: '',
    tools,
    items: [],
    status: 'streaming',
    createdAt: 1,
    conversationId: 'turn-1',
    runId: 'run-1'
  })
  const plain1 = canvasMediaSyncMeta([baseMessage('正在思考')], room)
  const plain2 = canvasMediaSyncMeta([baseMessage('正在思考并输出更多正文内容')], room)
  expect(plain1).toEqual({ videoReferenceKey: '', mediaToolsKey: '', hasMediaTools: false })
  expect(plain2).toEqual(plain1)

  const runningVideo: ChatMessage['tools'] = [{
    id: 'tool-v1',
    name: 'generate_video',
    args: '{"prompt":"sunrise"}',
    result: '{"jobId":"job-1"}',
    state: 'running',
    metadata: { jobId: 'job-1' }
  }]
  const withRunningVideo = canvasMediaSyncMeta([baseMessage('生成中', runningVideo)], room)
  const withMoreText = canvasMediaSyncMeta([baseMessage('生成中，附加说明', runningVideo)], room)
  expect(withRunningVideo.hasMediaTools).toBe(true)
  expect(withRunningVideo.videoReferenceKey).toContain('job-1')
  expect(withMoreText).toEqual(withRunningVideo)

  const doneVideo: ChatMessage['tools'] = [{ ...runningVideo[0], state: 'done' }]
  const withDoneVideo = canvasMediaSyncMeta([baseMessage('生成完成', doneVideo)], room)
  expect(withDoneVideo.mediaToolsKey).not.toBe(withRunningVideo.mediaToolsKey)
})
