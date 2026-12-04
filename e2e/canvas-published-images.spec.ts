// Fresh acceptance of zero-click canvas projection: actual references, pagination, rollback, camera and manual hides.
import { createHash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import {
  CanvasBoard,
  CanvasImageHistory,
  canvasImageLinks,
  MAX_CANVAS_NODES,
  type CanvasImage
} from '../src/renderer/src/features/canvas/canvas-board'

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
const message = (finalResult: FinalResult): { id: string; finalResult: FinalResult } => ({
  id: finalResult.assistantMessageId,
  finalResult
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
): { board: CanvasBoard; history: CanvasImageHistory; disk: Disk } => ({
  board: new CanvasBoard(disk, 'owner', room),
  history: new CanvasImageHistory(room),
  disk
})
function show(
  board: CanvasBoard,
  history: CanvasImageHistory,
  ...messages: { id: string; finalResult?: FinalResult }[]
): boolean {
  if (!history.observe(messages)) return false
  board.syncImages(history)
  return true
}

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
