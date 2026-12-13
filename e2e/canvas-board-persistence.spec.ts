/** Real filesystem persistence and renderer async-state tests. No engine or user data. */
import { test, expect } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CanvasBoardStore } from '../src/main/canvas-board-store'
import { CanvasBoard, CanvasPublicationHistory, type CanvasNode } from '../src/renderer/src/features/canvas/canvas-board'
import type { CanvasBoardPersistence } from '../src/renderer/src/features/canvas/canvas-board-persistence'
import type { FinalResult } from '../src/shared/final-result'

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>()
  get length(): number { return this.values.size }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
}

const directory = join('.e2e-tmp', 'canvas-board-persistence', `${process.pid}-${randomUUID()}`)
const file = (key: string): string => join(directory, `${createHash('sha256').update(key).digest('hex')}.json`)
const note = (id: string, text = id): CanvasNode => ({ kind: 'note', id, x: 0, y: 0, width: 240, height: 184, text })
const serialized = (...nodes: CanvasNode[]): string => JSON.stringify({ v: 1, nodes, camera: { x: 0, y: 0, zoom: 1 }, manualCamera: false, hiddenImages: [] })
const settle = async (): Promise<void> => { await new Promise(resolve => setImmediate(resolve)) }
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test.afterAll(async () => { await rm(directory, { recursive: true, force: true }) })

test('真实文件迁移成功后才允许移除旧值；删除后的合法重建可保存', async () => {
  const store = new CanvasBoardStore(directory), storage = new MemoryStorage(), key = 'fixture:one'
  const original = serialized(note('kept', 'legacy'))
  storage.setItem(key, original)
  expect(await store.read(key, storage.getItem(key))).toEqual({ serialized: original, migrated: true, removedLegacy: true, error: null })
  expect(await readFile(file(key), 'utf8')).toBe(original)
  const restored = await store.read(key, storage.getItem(key))
  expect(restored).toMatchObject({ serialized: original, migrated: false, removedLegacy: false })
  await store.remove(key)
  expect(await store.read(key, null)).toMatchObject({ serialized: null, migrated: false })
  await store.write(key, { v: 1, nodes: [note('recreated')] })
  expect((await store.read(key, null)).serialized).toContain('recreated')
})

test('已有文件读取失败时不以旧 localStorage 或空画布替换', async () => {
  const store = new CanvasBoardStore(directory), key = 'fixture:unreadable'
  await mkdir(file(key), { recursive: true })
  expect(await store.read(key, serialized(note('legacy')))).toEqual({
    serialized: null, migrated: false, removedLegacy: false, error: '未能读取这份画布。会话中的原件仍可查看。'
  })
})

test('迁移写盘失败时保留旧值并报告错误，不发布空画布', async () => {
  const store = new CanvasBoardStore(directory), storage = new MemoryStorage(), key = 'fixture:migration-write-fails'
  const original = serialized(note('legacy', 'keep-local-copy'))
  storage.setItem(key, original)
  // The destination is absent, but a directory at the temporary path makes
  // the migration's atomic write fail before a new board file is created.
  await mkdir(`${file(key)}.${process.pid}.tmp`, { recursive: true })
  const result = await store.read(key, storage.getItem(key))
  expect(result).toEqual({
    serialized: null,
    migrated: false,
    removedLegacy: false,
    error: '本机未能保存画布。请保留当前窗口，释放存储空间后重试。'
  })
  expect(storage.getItem(key)).toBe(original)
})

test('同一 key 最终快照顺序正确，flush 等待所有真实写入', async () => {
  const store = new CanvasBoardStore(directory), key = 'fixture:ordered'
  const first = store.write(key, { v: 1, nodes: [note('first')] })
  const second = store.write(key, { v: 1, nodes: [note('second')] })
  await store.flush()
  await Promise.all([first, second])
  expect(JSON.parse(await readFile(file(key), 'utf8')).nodes[0].id).toBe('second')
})

test('文本快照跨进程写入不重复序列化，非法内容不破坏已有文件', async () => {
  const store = new CanvasBoardStore(directory), key = 'fixture:serialized'
  const original = serialized(note('saved', 'latest'))
  await store.write(key, original)
  expect(await readFile(file(key), 'utf8')).toBe(original)
  await expect(store.write(key, '{"v":1,"nodes":')).rejects.toThrow()
  await expect(store.write(key, JSON.stringify({ v: 1 }))).rejects.toThrow('画布格式无效')
  expect(await readFile(file(key), 'utf8')).toBe(original)
})

test('读取完成前不发布空画布或写入；读取失败不会清空旧快照', async () => {
  const pending = deferred<{ serialized: string | null; migrated: boolean; removedLegacy: boolean; error: string | null }>()
  const writes: Record<string, unknown>[] = []
  const storage = new MemoryStorage()
  const persistence: CanvasBoardPersistence = {
    read: () => pending.promise,
    write: async (_key, payload) => { writes.push(payload) },
    remove: async () => {}
  }
  const board = new CanvasBoard(storage, 'owner', 'room', persistence)
  expect(board.ready).toBe(false)
  board.addNote()
  expect(board.snapshot().nodes).toEqual([])
  expect(writes).toEqual([])
  pending.resolve({ serialized: serialized(note('saved')), migrated: false, removedLegacy: false, error: null })
  await expect.poll(() => board.ready).toBe(true)
  expect(board.snapshot().nodes).toEqual([note('saved')])
  expect(writes).toEqual([])
})

test('连续编辑合并等待中的写入，最后一次保存失败可见，重试成功后清除', async () => {
  const writes: { payload: Record<string, unknown>; completion: ReturnType<typeof deferred<void>> }[] = []
  const persistence: CanvasBoardPersistence = {
    read: async () => ({ serialized: serialized(note('saved')), migrated: false, removedLegacy: false, error: null }),
    write: (_key, payload) => {
      const completion = deferred<void>()
      writes.push({ payload, completion })
      return completion.promise
    },
    remove: async () => {}
  }
  const board = new CanvasBoard(new MemoryStorage(), 'owner', 'room', persistence)
  await expect.poll(() => board.ready).toBe(true)
  board.editNote('saved', 'first')
  const first = board.snapshot().nodes[0].id
  await expect.poll(() => writes.length).toBe(1)
  board.editNote(first, 'second')
  board.addNote()
  board.flush()
  expect(writes).toHaveLength(1)
  expect(board.unsaved).toBe(true)
  writes[0].completion.resolve()
  await expect.poll(() => writes.length).toBe(2)
  expect((writes[1].payload.nodes as CanvasNode[]).map(node => node.id)).toEqual(board.snapshot().nodes.map(node => node.id))
  writes[1].completion.reject(new Error('disk full'))
  await expect.poll(() => board.snapshot().saveError).toMatch(/未能保存/)
  expect(board.unsaved).toBe(true)
  board.flush()
  await expect.poll(() => writes.length).toBe(3)
  writes[2].completion.resolve()
  await expect.poll(() => board.unsaved).toBe(false)
  expect(board.snapshot().saveError).toBeNull()
  await settle()
  expect(writes).toHaveLength(3)
})

test('异步写盘让出当前界面通知，flush 立即启动并保持串行合并', async () => {
  const completions: ReturnType<typeof deferred<void>>[] = []
  const persistence: CanvasBoardPersistence = {
    read: async () => ({ serialized: serialized(note('saved')), migrated: false, removedLegacy: false, error: null }),
    write: () => { const completion = deferred<void>(); completions.push(completion); return completion.promise },
    remove: async () => {}
  }
  const board = new CanvasBoard(new MemoryStorage(), 'owner', 'room', persistence)
  await expect.poll(() => board.ready).toBe(true)
  let notified = false
  const unsubscribe = board.subscribe(() => {
    if (completions.length) throw new Error('自动写入启动不应嵌套在界面通知中')
    notified = true
  })
  board.editNote('saved', 'first')
  unsubscribe()
  expect(notified).toBe(true)
  expect(completions).toHaveLength(0)
  board.flush()
  expect(completions).toHaveLength(1)
  board.editNote('saved', 'latest')
  completions[0].resolve()
  await expect.poll(() => completions.length).toBe(2)
  expect(board.snapshot().nodes[0]).toEqual(note('saved', 'latest'))
  completions[1].resolve()
  await expect.poll(() => board.unsaved).toBe(false)
})

test('普通编辑在浏览器空闲时保存，显式保存取消空闲任务并立即启动', async () => {
  const originalRequest = globalThis.requestIdleCallback, originalCancel = globalThis.cancelIdleCallback
  let idle: (() => void) | undefined, cancelled = 0
  globalThis.requestIdleCallback = callback => { idle = () => callback({ didTimeout: false, timeRemaining: () => 50 }); return 1 }
  globalThis.cancelIdleCallback = () => { cancelled++; idle = undefined }
  const writes: { payload: Record<string, unknown>; completion: ReturnType<typeof deferred<void>> }[] = []
  const persistence: CanvasBoardPersistence = {
    read: async () => ({ serialized: null, migrated: false, removedLegacy: false, error: null }),
    write: (_key, payload) => { const completion = deferred<void>(); writes.push({ payload, completion }); return completion.promise }, remove: async () => {}
  }
  try {
    const board = new CanvasBoard(new MemoryStorage(), 'owner', 'room', persistence)
    await expect.poll(() => board.ready).toBe(true)
    board.addNote()
    expect(writes).toHaveLength(0)
    idle?.()
    expect(writes).toHaveLength(1)
    writes[0].completion.resolve()
    await expect.poll(() => board.unsaved).toBe(false)
    board.addNote()
    board.flush()
    expect(cancelled).toBe(1)
    expect(writes).toHaveLength(2)
    idle?.()
    expect(writes).toHaveLength(2)
    writes[1].completion.resolve()
    await expect.poll(() => board.unsaved).toBe(false)
  } finally {
    globalThis.requestIdleCallback = originalRequest
    globalThis.cancelIdleCallback = originalCancel
  }
})

test('后台成果连续恢复合并自动保存，flush 写出最终完整快照', async () => {
  const writes: Record<string, unknown>[] = []
  const persistence: CanvasBoardPersistence = {
    read: async () => ({ serialized: null, migrated: false, removedLegacy: false, error: null }),
    write: async (_key, payload) => { writes.push(payload) },
    remove: async () => {}
  }
  const board = new CanvasBoard(new MemoryStorage(), 'owner', 'room', persistence)
  await expect.poll(() => board.ready).toBe(true)
  const history = new CanvasPublicationHistory('room')
  for (let index = 0; index < 3; index++) {
    const result: FinalResult = {
      schemaVersion: 1, presentation: 'generated-image', sessionId: 'room',
      runId: `run-${index}`, turnId: `turn-${index}`, assistantMessageId: `message-${index}`,
      text: '', publishedAt: index + 1,
      items: [{ id: `asset-${index}`, assetId: `asset-${index}`, kind: 'image', name: `${index}.png`, path: `generated/${index}.png`, mimeType: 'image/png', size: 100, sha256: 'a'.repeat(64) }]
    }
    history.observe([{ id: result.assistantMessageId, finalResult: result }])
    board.syncPublications(history)
  }
  expect(writes).toHaveLength(0)
  board.flush()
  expect(writes).toHaveLength(1)
  expect(writes[0].nodes).toHaveLength(3)
  await expect.poll(() => board.unsaved).toBe(false)
})

test('卸载保存让出界面提交但最终写出最新快照', async () => {
  const writes: Record<string, unknown>[] = []
  const persistence: CanvasBoardPersistence = {
    read: async () => ({ serialized: serialized(note('saved')), migrated: false, removedLegacy: false, error: null }),
    write: async (_key, payload) => { writes.push(payload) },
    remove: async () => {}
  }
  const board = new CanvasBoard(new MemoryStorage(), 'owner', 'room', persistence)
  await expect.poll(() => board.ready).toBe(true)
  board.editNote('saved', 'latest')
  board.flush(false)
  expect(writes).toHaveLength(0)
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].nodes).toEqual([note('saved', 'latest')])
  await expect.poll(() => board.unsaved).toBe(false)
})

test('较晚完成的旧读取不会覆盖重新读取到的画板', async () => {
  const reads: ReturnType<typeof deferred<{ serialized: string | null; migrated: boolean; removedLegacy: boolean; error: string | null }>>[] = []
  const persistence: CanvasBoardPersistence = {
    read: () => { const result = deferred<{ serialized: string | null; migrated: boolean; removedLegacy: boolean; error: string | null }>(); reads.push(result); return result.promise },
    write: async () => {}, remove: async () => {}
  }
  const board = new CanvasBoard(new MemoryStorage(), 'owner', 'room', persistence)
  reads[0].reject(new Error('unavailable'))
  await expect.poll(() => board.ready).toBe(true)
  board.flush()
  await expect.poll(() => reads.length).toBe(2)
  reads[1].resolve({ serialized: serialized(note('latest')), migrated: false, removedLegacy: false, error: null })
  await expect.poll(() => board.snapshot().nodes[0]?.id).toBe('latest')
  expect(board.snapshot().saveError).toBeNull()
})
