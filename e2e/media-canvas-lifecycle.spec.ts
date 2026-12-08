/** Ordinary-chat video/audio lifecycle: exact attribution, terminal states, cumulative increments and in-place publication. */
import { expect, test } from '@playwright/test'
import { applyFinalResult } from '../src/renderer/src/core/engine/final-result'
import { normalizeFinalResult, type FinalResult, type FinalResultItem } from '../src/shared/final-result'
import type { RootRun } from '../src/shared/root-run'
import type { ChatMessage, ToolActivity } from '../src/renderer/src/core/engine/useChat'
import { CanvasBoard, CanvasPublicationHistory, MAX_CANVAS_NODES } from '../src/renderer/src/features/canvas/canvas-board'
import { canvasMediaTools, mediaPublicationToolCallId } from '../src/renderer/src/features/canvas/legacy-image-prompts'

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>()
  get length(): number { return this.values.size }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
  clear(): void { this.values.clear() }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
}

const run: RootRun = { schemaVersion: 1, runId: 'run', sessionId: 'room', turnId: 'turn', userMessageId: 'user',
  assistantMessageId: 'answer', status: 'running', version: 1, seq: 1, createdAt: 1, updatedAt: 2, pending: [] }
const tool = (id: string, name: string): ToolActivity => ({ id, name, args: JSON.stringify({ prompt: '生成一段媒体' }), state: 'running', result: '' })
const media = (id: string, toolCallId?: string): FinalResultItem => ({ id, assetId: id, name: `${id}.wav`, path: `媒体/${id}.wav`,
  mimeType: 'audio/wav', size: 44, sha256: 'a'.repeat(64), kind: 'file', mediaAssetId: `${id}-asset`, ...(toolCallId ? { toolCallId } : {}) })
const result = (items: FinalResultItem[], publishedAt: number): FinalResult => ({ schemaVersion: 1, incremental: 'generated-media',
  sessionId: 'room', runId: 'run', turnId: 'turn', assistantMessageId: 'answer', text: '', items, publishedAt })
const message = (tools: ToolActivity[], finalResult?: FinalResult): ChatMessage => ({ id: 'answer', role: 'assistant', status: 'streaming',
  content: '', thinking: '', tools, items: [], createdAt: 1, run, runId: 'run', conversationId: 'turn', ...(finalResult ? { finalResult } : {}) })

test('普通对话音视频区分真实终态，排除子代理；旧回执只在唯一匹配时归属', () => {
  const audio = tool('audio', 'text_to_speech'), video = tool('video', 'generate_video')
  const child = { ...tool('child', 'generate_music'), subagent: true }
  const tools = canvasMediaTools([message([audio, video, child])], 'room')
  expect(tools.map(item => [item.toolCallId, item.mediaKind, item.state])).toEqual([['audio', 'audio', 'running'], ['video', 'video', 'running']])
  expect(canvasMediaTools([message([{ ...audio, state: 'done' }], undefined)], 'room')[0].state).toBe('succeeded')
  const finished = { ...run, status: 'succeeded' as const }
  expect(canvasMediaTools([{ ...message([{ ...audio, state: 'done' }]), run: finished }], 'room')[0]).toMatchObject({ state: 'failed', error: '工具已结束，未收到已发布媒体。' })
  expect(canvasMediaTools([{ ...message([audio]), run: { ...run, status: 'cancelled' } }], 'room')[0].state).toBe('cancelled')
  expect(mediaPublicationToolCallId(tools, result([media('first', 'audio')], 2), media('first', 'audio'))).toBe('audio')
  const legacy = { ...audio, state: 'done' as const, result: JSON.stringify({ assetId: 'legacy-asset' }) }
  expect(mediaPublicationToolCallId(canvasMediaTools([message([legacy])], 'room'), result([media('legacy')], 2), media('legacy'))).toBe('audio')
  const secondAudio = tool('other-audio', 'generate_music')
  expect(mediaPublicationToolCallId(canvasMediaTools([message([audio, secondAudio])], 'room'), result([media('unknown')], 2), media('unknown'))).toBeUndefined()
  expect(normalizeFinalResult(result([media('first', 'audio')], 2))?.items[0].toolCallId).toBe('audio')
})

test('同毫秒只接受保留旧资产的媒体累计增量，普通最终交付仍按重复处理', () => {
  const first = result([media('first')], 2), second = result([media('first'), media('second')], 2)
  const updated = applyFinalResult(message([], first), second)
  expect(updated.finalResult?.items.map(item => item.assetId)).toEqual(['first', 'second'])
  const dropped = applyFinalResult(updated, { ...first, items: [] })
  expect(dropped.finalResult).toEqual(second)
  const final = { ...first, incremental: undefined }
  expect(applyFinalResult(message([], final), { ...final, text: '重复时间戳' }).finalResult).toBe(final)
})

test('占位原位发布不占新槽，重复同步和刷新不恢复生成卡', () => {
  const storage = new MemoryStorage(), board = new CanvasBoard(storage, 'engine', 'room'), history = new CanvasPublicationHistory('room')
  const audio = tool('audio', 'generate_audio')
  board.syncMediaTools(canvasMediaTools([message([audio])], 'room'))
  const placeholder = board.snapshot().nodes[0]
  board.select(placeholder.id)
  const publication = result([media('first', 'audio')], 2)
  history.observe([message([audio], publication)])
  board.syncPublications(history); board.syncPublications(history)
  const published = board.snapshot().nodes[0]
  expect(published).toMatchObject({ kind: 'media', id: placeholder.id, x: placeholder.x, y: placeholder.y })
  expect(board.snapshot().selectedIds).toEqual([placeholder.id])
  board.syncMediaTools(canvasMediaTools([message([audio], publication)], 'room'))
  expect(board.snapshot().nodes).toHaveLength(1)
  expect(storage.getItem('aether.work.canvas.v1:["engine","room"]')).not.toContain('"kind":"media-frame"')

  const full = new CanvasBoard(new MemoryStorage(), 'engine', 'room'), fullHistory = new CanvasPublicationHistory('room')
  full.syncMediaTools(canvasMediaTools([message([audio])], 'room'))
  for (let i = 1; i < MAX_CANVAS_NODES; i++) full.addNote()
  fullHistory.observe([message([audio], publication)])
  full.syncPublications(fullHistory)
  expect(full.snapshot().nodes).toHaveLength(MAX_CANVAS_NODES)
  expect(full.snapshot().nodes.some(node => node.kind === 'media')).toBe(true)

  const restored = new CanvasBoard(storage, 'engine', 'room'), restoredHistory = new CanvasPublicationHistory('room')
  restoredHistory.observe([message([{ ...audio, state: 'done' }], publication)])
  restored.syncMediaTools(canvasMediaTools([message([{ ...audio, state: 'done' }], publication)], 'room'))
  restored.syncPublications(restoredHistory)
  expect(restored.snapshot().nodes).toEqual([published])
})
