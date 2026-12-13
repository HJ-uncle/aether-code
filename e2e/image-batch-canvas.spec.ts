// Batch projection and origin identity. Pixel equality is deliberately useless in this fixture.
import { test, expect } from '@playwright/test'
import {
  normalizeFinalResult,
  type FinalResult,
  type FinalResultItem
} from '../src/shared/final-result'
import { normalizeImageBatch } from '../src/shared/root-run'
import {
  CanvasBoard,
  CanvasPublicationHistory,
  MAX_CANVAS_NODES,
  canvasStorageKey,
  imagePreviewReference,
  canvasImageLinks,
  imagePreviewTrail,
  type CanvasImage
} from '../src/renderer/src/features/canvas/canvas-board'
const asset = (key: string): FinalResultItem => ({
  id: key,
  assetId: key,
  name: key + '.png',
  path: 'images/' + key + '.png',
  kind: 'image',
  mimeType: 'image/png',
  size: 16,
  sha256: 'a'.repeat(64)
})
const items = ['one', 'two', 'three'].map((id, i) => ({
  ...asset(id),
  imageFrame: { index: i + 1, prompt: 'frame ' + (i + 1), inputAssetIds: i ? ['ref' + i] : [] }
}))
const inputs = items
  .slice(0, 2)
  .map((p, i) => ({ ...asset('ref' + (i + 1)), sourceImage: { runId: 'r', assetId: p.assetId } }))
const result: FinalResult = {
  schemaVersion: 1,
  sessionId: 's',
  turnId: 't',
  assistantMessageId: 'm',
  runId: 'r',
  publishedAt: 4,
  presentation: 'generated-image',
  text: '',
  items,
  imageInputs: inputs
}
function setup(): { board: CanvasBoard; show: (...rs: FinalResult[]) => void; storage: Storage } {
  const data = new Map<string, string>(),
    storage: Storage = {
      get length() {
        return data.size
      },
      key: (i) => [...data.keys()][i] ?? null,
      getItem: (key) => data.get(key) ?? null,
      setItem: (k, v) => {
        data.set(k, v)
      },
      removeItem: (k) => {
        data.delete(k)
      },
      clear: () => data.clear()
    }
  const board = new CanvasBoard(storage, 'local', 's'),
    history = new CanvasPublicationHistory('s')
  const show = (...rs: FinalResult[]): void => {
    history.observe(rs.map((r) => ({ id: r.assistantMessageId, finalResult: r })))
    board.syncPublications(history)
  }
  return { board, show, storage }
}
test('三帧同轮用各自的已验证输入连线；同字节独立图不加入预览', () => {
  const { board, show } = setup()
  const independent = {
    ...result,
    runId: 'independent',
    assistantMessageId: 'unrelated',
    items: [{ ...asset('off'), imageFrame: { index: 1, prompt: '独立图', inputAssetIds: [] } }],
    imageInputs: []
  }
  show(independent, result)
  const nodes = board.snapshot().nodes
  expect(nodes).toHaveLength(4)
  expect(
    canvasImageLinks(nodes).map((e) => [e.from.result.items[0].id, e.to.result.items[0].id])
  ).toEqual([
    ['one', 'two'],
    ['two', 'three']
  ])
  const second = nodes.find(
    (n): n is CanvasImage => n.kind === 'image' && n.result.items[0].id === 'two'
  )!
  expect(imagePreviewTrail(nodes, second.id).map((n) => n.result.items[0].id)).toEqual([
    'one',
    'two',
    'three'
  ])
  expect(second.result.items[0].imageFrame?.prompt).toBe('frame 2')
})
test('旧会话：两轮已连线的原图即使没有帧号，重开后从画布和会话都能看到同一对前后图', () => {
  const { board, show, storage } = setup()
  const original: FinalResult = {
    ...result,
    runId: 'first',
    turnId: 't1',
    assistantMessageId: 'msg-1',
    publishedAt: 1,
    items: [asset('original')],
    imageInputs: undefined
  }
  const edit: FinalResult = {
    ...result,
    runId: 'edit',
    turnId: 't3',
    assistantMessageId: 'msg-3',
    publishedAt: 3,
    items: [asset('edited')],
    imageInputs: [{ ...asset('ref'), sourceImage: { runId: 'first', assetId: 'original' } }]
  }
  // The unrelated turn in between even published the very same bytes and filename.
  const unrelated: FinalResult = {
    ...original,
    runId: 'other',
    turnId: 't2',
    assistantMessageId: 'msg-2',
    publishedAt: 2
  }
  show(original, unrelated, edit)
  board.flush()
  const reopened = new CanvasBoard(storage, 'local', 's')
  const images = reopened.previewImages('s')
  const edges = canvasImageLinks(reopened.snapshot().nodes)
  expect(edges.map(({ from, to }) => [from.result.runId, to.result.runId])).toEqual([
    ['first', 'edit']
  ])
  const fromChat = imagePreviewReference(images, { runId: 'edit', assetId: 'edited' })!
  for (const id of [edges[0].from.id, fromChat.id]) {
    expect(imagePreviewTrail(images, id).map((node) => node.result.runId)).toEqual([
      'first',
      'edit'
    ])
  }
  const separate = imagePreviewReference(images, { runId: 'other', assetId: 'original' })!
  expect(imagePreviewTrail(images, separate.id).map((node) => node.result.runId)).toEqual(['other'])
})
test('205 帧可保留完整进度和交付，末帧仍匹配自己的参考图', () => {
  const count = 205
  const refs = Array.from({ length: count }, (_, i) => asset(`ref-${i + 1}`))
  const batchItems = refs.map((ref, i) => ({
    ...asset(`frame-${i + 1}`),
    imageFrame: { index: i + 1, prompt: `frame ${i + 1}`, inputAssetIds: [ref.assetId] }
  }))
  const frames = batchItems.map(({ imageFrame }, i) => ({
    index: imageFrame.index,
    prompt: imageFrame.prompt,
    state: i < 3 ? 'succeeded' : i === 3 ? 'running' : 'queued'
  }))
  const progress = normalizeImageBatch({ frames }, 'running')
  expect(progress?.frames).toHaveLength(count)
  expect(progress?.frames[3]).toMatchObject({ index: 4, state: 'running' })
  expect(progress?.frames.at(-1)).toMatchObject({ index: count, state: 'queued' })
  const stopped = normalizeImageBatch({ frames }, 'cancelled')
  expect(stopped?.frames[2]).toMatchObject({ index: 3, state: 'succeeded' })
  expect(stopped?.frames[3]).toMatchObject({ index: 4, state: 'cancelled' })
  expect(stopped?.frames.at(-1)).toMatchObject({ index: count, state: 'skipped' })

  const delivery = normalizeFinalResult({ ...result, items: batchItems, imageInputs: refs })
  expect(delivery?.items).toEqual(batchItems)
  expect(delivery?.imageInputs).toEqual(refs)
  const { board, show } = setup()
  show(delivery!)
  expect(board.snapshot().nodes).toHaveLength(count * 2)
  expect(board.snapshot().nodes).toHaveLength(Math.min(count * 2, MAX_CANVAS_NODES))
  const last = imagePreviewReference(board.previewImages(), { runId: result.runId, assetId: `frame-${count}` })
  expect(last?.result.items[0].imageFrame).toEqual(batchItems.at(-1)?.imageFrame)
  expect(last?.result.imageInputs).toEqual([refs.at(-1)])
})

test('普通交付物仍受原有数量限制', () => {
  const attachments = Array.from({ length: 65 }, (_, i) => asset(`attachment-${i + 1}`))
  const delivery = { ...result, presentation: undefined, imageInputs: undefined }
  expect(normalizeFinalResult({ ...delivery, items: attachments.slice(0, 64) })?.items).toHaveLength(64)
  expect(normalizeFinalResult({ ...delivery, items: attachments })).toBeUndefined()
})

test('无效的帧号、重复来源或跨池来源不能授权图片', () => {
  expect(normalizeFinalResult(result)?.items[2].imageFrame).toEqual(items[2].imageFrame)
  expect(normalizeFinalResult(result)?.imageModel).toBeUndefined()
  expect(
    normalizeFinalResult({
      ...result,
      imageModel: { modelId: 'gpt-image-1', displayName: '海报出图', imageHostModel: 'gpt-4.1' }
    })?.imageModel
  ).toEqual({ modelId: 'gpt-image-1', displayName: '海报出图', imageHostModel: 'gpt-4.1' })
  expect(normalizeFinalResult({ ...result, imageModel: { modelId: '   ' } })).toBeUndefined()
  expect(
    normalizeFinalResult({ ...result, presentation: undefined, items: [{ ...items[0], imageFrame: undefined }], imageInputs: undefined, imageModel: { modelId: 'gpt-image-1' } })
  ).toBeUndefined()
  for (const frame of [
    { ...items[1].imageFrame, index: 1 },
    { ...items[1].imageFrame, inputAssetIds: ['missing'] },
    { ...items[1].imageFrame, inputAssetIds: ['ref1', 'ref1'] }
  ])
    expect(
      normalizeFinalResult({ ...result, items: [items[0], { ...items[1], imageFrame: frame }] })
    ).toBeUndefined()
})
test('占位原位换图、保留选区，终止后的其他帧不再显示生成中', () => {
  const { board, show, storage } = setup()
  const plan = {
    frames: items.map((item, i) => ({
      index: i + 1,
      prompt: item.imageFrame.prompt,
      state: i ? 'queued' : 'running',
      useLastImage: i > 0
    }))
  }
  board.syncFrames('r', normalizeImageBatch(plan, 'running')!)
  const first = board.snapshot().nodes[0]
  board.select(first.id)
  board.move(first.id, { x: 77, y: 88 })
  show({ ...result, items: items.slice(0, 1), imageInputs: [] })
  board.syncFrames(
    'r',
    normalizeImageBatch(
      {
        frames: [
          { ...plan.frames[0], state: 'succeeded', assetId: 'one' },
          { ...plan.frames[1], state: 'failed' },
          plan.frames[2]
        ]
      },
      'failed'
    )!
  )
  expect(board.snapshot().selection).toBe(first.id)
  expect(board.snapshot().nodes[0]).toMatchObject({ id: first.id, kind: 'image', x: 77, y: 88 })
  expect(board.snapshot().nodes.slice(1)).toMatchObject([
    { kind: 'image-frame', state: 'failed' },
    { kind: 'image-frame', state: 'skipped' }
  ])
  const restored = new CanvasBoard(storage, 'local', 's')
  expect(restored.snapshot().nodes.map((n) => n.kind)).toEqual(['image'])
})

test('参考确认后立即连接生成中占位；成品原位接管且终态撤掉临时连线', () => {
  const { board, show, storage } = setup()
  show({ ...result, items: items.slice(0, 1), imageInputs: [] })
  const parent = board.snapshot().nodes[0]
  const frames = [
    { index: 1, prompt: '已完成', state: 'succeeded', assetId: 'one' },
    { index: 2, prompt: '生成中', state: 'running', useLastImage: true, confirmedInputs: [{ sourceImage: { runId: 'r', assetId: 'one' } }] },
    { index: 3, prompt: '排队中', state: 'queued', useLastImage: true, confirmedInputs: [{ sourceImage: { runId: 'r', assetId: 'missing' } }] }
  ]
  board.syncFrames('r', normalizeImageBatch({ frames }, 'running')!, false, 't')
  const pending = board.snapshot().nodes.find(node => node.kind === 'image-frame' && node.index === 2)!
  board.move(pending.id, { x: 515, y: 315 })
  expect(canvasImageLinks(board.snapshot().nodes)).toMatchObject([{ from: { id: parent.id }, to: { id: pending.id, kind: 'image-frame' } }])

  // This is the same versioned progress record used after reconnecting; absent or queued references do not draw.
  expect(canvasImageLinks(board.snapshot().nodes).filter(link => link.to.kind === 'image-frame' && link.to.index === 3)).toEqual([])
  board.syncFrames('r', normalizeImageBatch({ frames }, 'running')!, false, 't')
  expect(canvasImageLinks(board.snapshot().nodes)).toHaveLength(1)

  show({ ...result, items: items.slice(0, 2), imageInputs: inputs.slice(0, 1) })
  const finished = board.snapshot().nodes.find(node => node.id === pending.id)!
  expect(finished).toMatchObject({ kind: 'image', x: 515, y: 315 })
  expect(canvasImageLinks(board.snapshot().nodes)).toMatchObject([{ from: { id: parent.id }, to: { id: pending.id, kind: 'image' } }])
  expect(board.snapshot().nodes.some(node => node.kind === 'image-frame' && node.index === 2)).toBe(false)

  const retry = { index: 4, prompt: '失败后', state: 'running', confirmedInputs: [{ sourceImage: { runId: 'r', assetId: 'one' } }] }
  board.syncFrames('r', normalizeImageBatch({ frames: [...frames, retry] }, 'running')!, false, 't')
  expect(canvasImageLinks(board.snapshot().nodes).filter(link => link.to.kind === 'image-frame' && link.to.index === 4)).toHaveLength(1)
  for (const state of ['failed', 'cancelled'] as const) {
    board.syncFrames('r', normalizeImageBatch({ frames: [...frames, { ...retry, state }] }, state)!, true, 't')
    expect(canvasImageLinks(board.snapshot().nodes).filter(link => link.to.kind === 'image-frame')).toEqual([])
    board.syncFrames('r', normalizeImageBatch({ frames: [...frames, retry] }, 'running')!, false, 't')
  }
  board.syncFrames('r', normalizeImageBatch({ frames: [...frames, retry] }, 'cancelled')!, true, 't')
  expect(canvasImageLinks(board.snapshot().nodes).filter(link => link.to.kind === 'image-frame')).toEqual([])
  board.flush()
  const restored = new CanvasBoard(storage, 'local', 's')
  restored.syncFrames('r', normalizeImageBatch({ frames: [...frames, retry] }, 'cancelled')!, true, 't')
  expect(canvasImageLinks(restored.snapshot().nodes).filter(link => link.to.kind === 'image-frame')).toEqual([])
})

test('成功图片占位先消失时，晚到发布仍接回手动坐标且重复同步不挪位', () => {
  const { board, show } = setup()
  board.syncFrames('r', normalizeImageBatch({ frames: [{ index: 1, prompt: 'frame 1', state: 'running' }] }, 'running')!, false, result.turnId)
  const placeholder = board.snapshot().nodes[0]
  board.move(placeholder.id, { x: 731, y: 411 })
  board.syncFrames('r', normalizeImageBatch({ frames: [{ index: 1, prompt: 'frame 1', state: 'succeeded', assetId: 'one' }] }, 'succeeded')!, true, result.turnId)
  expect(board.snapshot().nodes).toHaveLength(0)
  show({ ...result, items: items.slice(0, 1), imageInputs: [] })
  expect(board.snapshot().nodes).toMatchObject([{ id: placeholder.id, kind: 'image', x: 731, y: 411, width: 272, height: 215 }])
  const before = board.snapshot().nodes
  show({ ...result, items: items.slice(0, 1), imageInputs: [] })
  expect(board.snapshot().nodes).toEqual(before)
})

test('进行中的帧占位不能误删；失败、取消、未执行帧可移除并可撤销，重放不复活', () => {
  const { board, storage } = setup()
  const runningBatch = normalizeImageBatch(
    {
      frames: [
        { index: 1, prompt: 'frame 1', state: 'running', useLastImage: false },
        { index: 2, prompt: 'frame 2', state: 'queued', useLastImage: true },
        { index: 3, prompt: 'frame 3', state: 'queued', useLastImage: true }
      ]
    },
    'running'
  )!
  board.syncFrames('run-fail', runningBatch)
  const [f1, f2] = board.snapshot().nodes
  board.remove(f1.id)
  board.remove(f2.id)
  expect(board.snapshot().nodes).toHaveLength(3)

  const terminalBatch = normalizeImageBatch(
    {
      frames: [
        { index: 1, prompt: 'frame 1', state: 'failed', error: '上游超时', useLastImage: false },
        { index: 2, prompt: 'frame 2', state: 'skipped', useLastImage: true },
        { index: 3, prompt: 'frame 3', state: 'cancelled', useLastImage: true }
      ]
    },
    'failed'
  )!
  board.syncFrames('run-fail', terminalBatch, true)
  const failed = board.snapshot().nodes.find((n) => n.kind === 'image-frame' && n.index === 1)!
  const skipped = board.snapshot().nodes.find((n) => n.kind === 'image-frame' && n.index === 2)!
  const cancelled = board.snapshot().nodes.find((n) => n.kind === 'image-frame' && n.index === 3)!

  board.remove(failed.id)
  expect(board.snapshot().nodes.map((n) => n.id)).toEqual([skipped.id, cancelled.id])
  board.undoRemove()
  expect(board.snapshot().nodes.map((n) => n.id)).toEqual([failed.id, skipped.id, cancelled.id])

  board.remove(failed.id)
  board.remove(skipped.id)
  board.remove(cancelled.id)
  expect(board.snapshot().nodes).toHaveLength(0)

  // Re-syncing the same run or reopening the board must not resurrect removed terminal frames.
  board.syncFrames('run-fail', terminalBatch, true)
  expect(board.snapshot().nodes).toHaveLength(0)
  board.flush()
  const reopened = new CanvasBoard(storage, 'local', 's')
  reopened.syncFrames('run-fail', terminalBatch, true)
  expect(reopened.snapshot().nodes).toHaveLength(0)
})

test('拖动或整理后的终态帧占位重启重建时保持原坐标，且自动整理按同批帧顺序从左到右排列', () => {
  const { board, storage } = setup()
  const terminalBatch = normalizeImageBatch(
    {
      frames: [
        { index: 1, prompt: 'frame 1', state: 'failed', error: '失败', useLastImage: false },
        { index: 2, prompt: 'frame 2', state: 'skipped', useLastImage: true },
        { index: 3, prompt: 'frame 3', state: 'cancelled', useLastImage: true }
      ]
    },
    'failed'
  )!
  board.syncFrames('run-pos', terminalBatch, true)
  const [f1, f2, f3] = board.snapshot().nodes
  // Scramble order then arrange: batch order must still be f1 -> f2 -> f3 left-to-right.
  board.move(f1.id, { x: 900, y: 400 })
  board.move(f2.id, { x: 10, y: 10 })
  board.move(f3.id, { x: 400, y: 10 })
  board.arrange()
  const arranged = board.snapshot().nodes
  const af1 = arranged.find((n) => n.id === f1.id)!
  const af2 = arranged.find((n) => n.id === f2.id)!
  const af3 = arranged.find((n) => n.id === f3.id)!
  expect(af1.x + af1.width + 72).toBeLessThanOrEqual(af2.x)
  expect(af2.x + af2.width + 72).toBeLessThanOrEqual(af3.x)

  // Manual move of a frame persists in framePositions and restores upon reopen + syncFrames.
  board.move(f2.id, { x: 555, y: 333 })
  board.flush()
  const reopened = new CanvasBoard(storage, 'local', 's')
  expect(reopened.snapshot().nodes).toHaveLength(0)
  expect(reopened.snapshot().manualCamera).toBe(true)
  reopened.syncFrames('run-pos', terminalBatch, true)
  const restoredF1 = reopened.snapshot().nodes.find((n) => n.id === f1.id)!
  const restoredF2 = reopened.snapshot().nodes.find((n) => n.id === f2.id)!
  const restoredF3 = reopened.snapshot().nodes.find((n) => n.id === f3.id)!
  expect({ x: restoredF1.x, y: restoredF1.y }).toEqual({ x: af1.x, y: af1.y })
  expect({ x: restoredF2.x, y: restoredF2.y }).toEqual({ x: 555, y: 333 })
  expect({ x: restoredF3.x, y: restoredF3.y }).toEqual({ x: af3.x, y: af3.y })
})

test('从派生分支打开原图，向前再向后不会跳去兄弟分支；一张独立图永远只有自身', () => {
  const { board, show } = setup()
  const fork: FinalResult = {
    ...result,
    runId: 'fork',
    turnId: 'ft',
    assistantMessageId: 'fm',
    publishedAt: 5,
    items: [
      {
        ...asset('walking-away'),
        imageFrame: { index: 1, prompt: '另一个方向', inputAssetIds: ['from-one'] }
      }
    ],
    imageInputs: [{ ...asset('from-one'), sourceImage: { runId: result.runId, assetId: 'one' } }]
  }
  const solo: FinalResult = {
    ...result,
    runId: 'solo',
    assistantMessageId: 'sm',
    items: [{ ...asset('solo') }],
    imageInputs: undefined
  }
  show(result, fork, solo)
  const nodes = board.snapshot().nodes
  const trailFor = (assetId: string): string[] => {
    const n = nodes.find(
      (v): v is CanvasImage => v.kind === 'image' && v.result.items[0].assetId === assetId
    )!
    return imagePreviewTrail(nodes, n.id).map((v) => v.result.items[0].assetId)
  }
  expect(trailFor('walking-away')).toEqual(['one', 'walking-away'])
  expect(trailFor('three')).toEqual(['one', 'two', 'three'])
  expect(trailFor('solo')).toEqual(['solo'])
})

test('同轮交付的附件不冒充生成帧，不与生成图共用参考池', () => {
  const { board, show } = setup()
  const photo = asset('project-file')
  const report = {
    ...asset('report'),
    kind: 'file' as const,
    mimeType: 'application/pdf',
    name: 'report.pdf'
  }
  const mixed = normalizeFinalResult({ ...result, items: [...items, photo, report] })!
  expect(mixed.items).toHaveLength(5)
  show(mixed)
  expect(board.snapshot().nodes).toHaveLength(3)
  expect(
    board.snapshot().nodes.flatMap((n) => (n.kind === 'image' ? [n.result.items[0].id] : []))
  ).toEqual(['one', 'two', 'three'])
})

test('画布已满时，仍可从会话翻阅所有已发布原图，不修改画布或占用存储', () => {
  const { board, show, storage } = setup()
  const key = canvasStorageKey('local', 's')
  storage.setItem(
    key,
    JSON.stringify({
      v: 1,
      nodes: Array.from({ length: MAX_CANVAS_NODES }, (_, i) => ({
        id: 'note' + i,
        kind: 'note',
        text: String(i),
        x: i,
        y: 0,
        width: 200,
        height: 100
      }))
    })
  )
  show(result)
  const saved = storage.getItem(key),
    snapshot = board.snapshot()
  expect(snapshot.nodes).toHaveLength(MAX_CANVAS_NODES)
  expect(snapshot.omittedImages).toBe(3)
  const images = board.previewImages('s')
  const start = imagePreviewReference(images, { runId: result.runId, assetId: 'two' })!
  expect(imagePreviewTrail(images, start.id).map((n) => n.result.items[0].assetId)).toEqual([
    'one',
    'two',
    'three'
  ])
  expect(board.previewImages('other-session')).toHaveLength(0)
  expect(board.snapshot()).toBe(snapshot)
  expect(storage.getItem(key)).toBe(saved)
  // The publication can change without changing the number of omitted cards.
  const revised = {
    ...result,
    items: items.map((item) => ({ ...item, imageFrame: { ...item.imageFrame, prompt: 'revised' } }))
  }
  let notified = false
  const unsubscribe = board.subscribe(() => {
    notified = true
  })
  show(revised)
  unsubscribe()
  expect(notified).toBe(true)
  expect(board.previewImages().map((n) => n.result.items[0].imageFrame?.prompt)).toEqual([
    'revised',
    'revised',
    'revised'
  ])
  expect(storage.getItem(key)).toBe(saved)
})

test('手动移除中间帧后，会话仍能翻图且不会恢复卡片，撤回发布后旧图也不可再选', () => {
  const { board, show, storage } = setup()
  show(result)
  const middle = imagePreviewReference(board.previewImages(), { runId: 'r', assetId: 'two' })!
  board.remove(middle.id)
  const key = canvasStorageKey('local', 's'),
    saved = storage.getItem(key),
    snapshot = board.snapshot()
  const images = board.previewImages()
  const found = imagePreviewReference(images, { runId: 'r', assetId: 'two' })!
  expect(imagePreviewTrail(images, found.id).map((n) => n.result.items[0].assetId)).toEqual([
    'one',
    'two',
    'three'
  ])
  expect(snapshot.nodes.map((n) => n.id)).not.toContain(middle.id)
  expect(board.snapshot()).toBe(snapshot)
  expect(storage.getItem(key)).toBe(saved)
  show({ ...result, items: [], imageInputs: [] })
  expect(
    imagePreviewReference(board.previewImages(), { runId: 'r', assetId: 'two' })
  ).toBeUndefined()
})

test('混合多选批量删除跳过进行中帧且不覆盖撤销栈，多选占位原位出图保持选区', () => {
  const { board, show, storage } = setup()
  const running = normalizeImageBatch(
    {
      frames: [
        { index: 1, prompt: 'frame 1', state: 'running', useLastImage: false },
        { index: 2, prompt: 'frame 2', state: 'queued', useLastImage: true }
      ]
    },
    'running'
  )!
  board.syncFrames('r', running)
  board.addNote({ x: 800, y: 80 })
  const [f1, f2, note] = board.snapshot().nodes
  board.setSelection([f1.id, f2.id, note.id])

  // Frame 1 completes in place; multi-selection keeps f1 selected.
  show({ ...result, items: items.slice(0, 1), imageInputs: [] })
  expect(board.snapshot().selectedIds).toEqual([f1.id, f2.id, note.id])

  // Batch remove with one queued frame skips the running/queued frame and removes removable items.
  expect(board.removeMany([f1.id, f2.id, note.id])).toEqual({ removed: 2, skipped: 1 })
  expect(board.snapshot().nodes.map((n) => n.id)).toEqual([f2.id])
  expect(board.snapshot().selectedIds).toEqual([f2.id])

  // Attempting to remove only the queued frame must not wipe the previous undo batch.
  expect(board.removeMany([f2.id])).toEqual({ removed: 0, skipped: 1 })
  expect(board.undoRemove()).toBe(2)
  expect(board.snapshot().nodes.map((n) => n.id)).toEqual([f1.id, f2.id, note.id])

  // Moving multiple frames persists framePositions for terminal frames across restarts.
  const failedBatch = normalizeImageBatch(
    {
      frames: [
        { index: 1, prompt: 'f1', state: 'failed', error: 'err', useLastImage: false },
        { index: 2, prompt: 'f2', state: 'skipped', useLastImage: true }
      ]
    },
    'failed'
  )!
  board.syncFrames('run-multi', failedBatch, true)
  const mf1 = board.snapshot().nodes.find((n) => n.kind === 'image-frame' && n.runId === 'run-multi' && n.index === 1)!
  const mf2 = board.snapshot().nodes.find((n) => n.kind === 'image-frame' && n.runId === 'run-multi' && n.index === 2)!
  board.moveMany(new Map([
    [mf1.id, { x: 444, y: 222 }],
    [mf2.id, { x: 777, y: 222 }]
  ]))
  board.flush()
  const reopened = new CanvasBoard(storage, 'local', 's')
  reopened.syncFrames('run-multi', failedBatch, true)
  const rf1 = reopened.snapshot().nodes.find((n) => n.id === mf1.id)!
  const rf2 = reopened.snapshot().nodes.find((n) => n.id === mf2.id)!
  expect({ x: rf1.x, y: rf1.y }).toEqual({ x: 444, y: 222 })
  expect({ x: rf2.x, y: rf2.y }).toEqual({ x: 777, y: 222 })
})

