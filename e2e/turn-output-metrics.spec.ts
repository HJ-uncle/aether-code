/** Local turn-output sampling and storage lifecycle. Pure TypeScript only: no Electron, engine or IndexedDB. */
import { expect, test } from '@playwright/test'
import { remoteRequestError } from '../src/main/engine/protocol'
import type { ChatMessage } from '../src/renderer/src/core/engine/useChat'
import type { RootRun } from '../src/shared/root-run'
import { TurnOutputMetricsRecorder, type TurnOutputIdentity, type TurnOutputStorage } from '../src/renderer/src/features/conversation/turn-output-metrics'
import { estimateVisibleTokens, type TurnOutputMetrics } from '../src/renderer/src/features/conversation/turn-output-contract'

class MemoryTurnOutputStorage implements TurnOutputStorage {
  readonly values = new Map<string, TurnOutputMetrics>()
  readonly operations: string[] = []
  readonly puts: TurnOutputMetrics[] = []
  private readonly pendingPuts: Array<{ value: TurnOutputMetrics; complete: () => void }> = []
  pauseWrites = false

  async load(identity: TurnOutputIdentity): Promise<TurnOutputMetrics | undefined> {
    this.operations.push(`load:${identity.turnId}`)
    return this.values.get(key(identity))
  }

  put(value: TurnOutputMetrics): Promise<TurnOutputMetrics> {
    this.operations.push(`put:${value.turnId}`)
    this.puts.push(structuredClone(value))
    return new Promise(resolve => {
      const complete = (): void => {
        this.values.set(key(value), structuredClone(value))
        this.operations.push(`stored:${value.turnId}`)
        resolve(value)
      }
      if (this.pauseWrites) this.pendingPuts.push({ value, complete })
      else complete()
    })
  }

  async delete(identity: TurnOutputIdentity): Promise<void> {
    this.operations.push(`delete:${identity.turnId}`)
    this.values.delete(key(identity))
  }

  async deleteSession(source: string, sessionId: string): Promise<void> {
    this.operations.push(`delete-session:${sessionId}`)
    for (const [id, value] of this.values) if (value.source === source && value.sessionId === sessionId) this.values.delete(id)
  }

  releaseNextWrite(): Promise<void> {
    const pending = this.pendingPuts.shift()
    if (!pending) throw new Error('没有等待释放的测量写入')
    pending.complete()
    return Promise.resolve()
  }
}

function key(identity: TurnOutputIdentity): string {
  return JSON.stringify([identity.source, identity.sessionId, identity.turnId])
}

function run(turnId: string, runId = `run-${turnId}`, sessionId = 'session'): RootRun {
  return {
    schemaVersion: 1, runId, sessionId, turnId, userMessageId: `user-${turnId}`,
    assistantMessageId: `assistant-${turnId}`, version: 1, seq: 1, status: 'running',
    createdAt: 0, updatedAt: 0, pending: []
  }
}

function identity(turnId: string, runId = `run-${turnId}`, sessionId = 'session'): TurnOutputIdentity & { runId: string } {
  return { source: 'source', sessionId, turnId, runId }
}

function message(content: string, thinking = '', turnId = 'turn'): ChatMessage {
  return { id: 'assistant', role: 'assistant', content, thinking, tools: [], items: [], status: 'streaming', createdAt: 0,
    runId: `run-${turnId}`, conversationId: turnId }
}

test('live throughput only notifies the matching turn in the matching session', async () => {
  const recorder = new TurnOutputMetricsRecorder(new MemoryTurnOutputStorage())
  const current = identity('active')
  recorder.request(current.source, current.sessionId, 0)
  recorder.bind(current.source, run(current.turnId))
  recorder.update(current, [message('ab')], 20)
  await recorder.read(current)

  const otherSession = identity(current.turnId, current.runId, 'other')
  const history = identity('history')
  const updates: string[] = []
  const unsubscribe = recorder.subscribe(current, () => updates.push('active'))
  const unsubscribeHistory = recorder.subscribe(history, () => updates.push('history'))
  const unsubscribeOther = recorder.subscribe(otherSession, () => updates.push('other'))
  const before = recorder.snapshot(current)
  recorder.update(current, [message('abcdefgh')], 120)
  recorder.update(current, [message('abcdefghijkl')], 220)
  expect(updates).toEqual([])
  expect(recorder.presentation(current, undefined)).toEqual({ firstOutputMs: 20 })
  recorder.sampleAll(1000)
  expect(recorder.presentation(current, undefined)).toEqual({ firstOutputMs: 20, liveTokensPerSecond: 12.5, averageTokensPerSecond: 12.5 })
  recorder.update(current, [message('abcdefghijklmnopqrstuvwx')], 1050)
  expect(updates).toEqual(['active'])
  expect(recorder.presentation(current, undefined).liveTokensPerSecond).toBe(12.5)
  expect(recorder.snapshot(current)).toBeGreaterThan(before)
  expect(recorder.snapshot(history)).toBe(0)
  expect(recorder.snapshot(otherSession)).toBe(0)

  recorder.sampleAll(2000)
  expect(updates).toEqual(['active', 'active'])
  expect(recorder.presentation(current, undefined).liveTokensPerSecond).toBeCloseTo(3000 / 830)
  recorder.invalidate()
  expect(updates).toEqual(['active', 'active', 'active'])
  expect(recorder.presentation(current, undefined).liveTokensPerSecond).toBeUndefined()
  unsubscribe()
  unsubscribeHistory()
  unsubscribeOther()
  await recorder.delete(current)
  expect(updates).toEqual(['active', 'active', 'active'])
})

test('writes only first output and finish, in order even when the first write is blocked', async () => {
  test.setTimeout(10_000)
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('source', 'session', 100)
  expect(recorder.bind('source', run('turn'))).toBe(true)
  storage.pauseWrites = true

  recorder.update(identity('turn'), [message('ab')], 150)
  await expect.poll(() => storage.puts.length).toBe(1)
  expect(storage.puts[0]?.firstOutputMs).toBe(50)
  expect(storage.puts[0]?.sampleTokens).toBeUndefined()

  recorder.update(identity('turn'), [message('abcd')], 200)
  recorder.finish(identity('turn'))
  await expect.poll(() => storage.operations).toEqual(['put:turn'])
  expect(storage.puts).toHaveLength(1)
  await storage.releaseNextWrite()
  await expect.poll(() => storage.operations).toEqual(['put:turn', 'stored:turn', 'put:turn'])
  await storage.releaseNextWrite()
  await recorder.read(identity('turn'))
  expect(storage.puts).toHaveLength(2)
  expect(storage.puts[1]).toMatchObject({ firstOutputMs: 50, sampleTokens: 1, sampleDurationMs: 50 })
  expect(storage.operations).toEqual(['put:turn', 'stored:turn', 'put:turn', 'stored:turn'])
  expect(await recorder.read(identity('turn'))).toEqual(storage.puts[1])
})

test('a fresh recorder loads persisted metrics and presents their weighted average', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('source', 'session', 0)
  recorder.bind('source', run('turn'))
  recorder.update(identity('turn'), [message('a😀')], 20)
  recorder.update(identity('turn'), [message('a😀bc')], 120)
  recorder.update(identity('turn'), [message('a😀bcdef')], 420)
  recorder.finish(identity('turn'))
  expect(await recorder.read(identity('turn'))).toMatchObject({ sampleTokens: 2, sampleDurationMs: 400 })

  const reopened = new TurnOutputMetricsRecorder(storage)
  const stored = await reopened.read(identity('turn'))
  expect(stored).toEqual(storage.values.get(key(identity('turn'))))
  expect(reopened.presentation(identity('turn'), stored)).toEqual({ firstOutputMs: 20, averageTokensPerSecond: 5 })
  expect(storage.operations.filter(operation => operation.startsWith('load:'))).toEqual(['load:turn'])
})

test('per-turn and session deletion clear persisted rows without touching another session', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  for (const sessionId of ['session', 'other']) {
    const current = run('turn', `run-${sessionId}`, sessionId)
    recorder.request('source', sessionId, 0)
    recorder.bind('source', current)
    const id = identity('turn', current.runId, sessionId)
    recorder.update(id, [message('answer')], 10)
    recorder.finish(id)
    await recorder.read(id)
  }
  await recorder.delete(identity('turn', 'run-session'))
  expect(storage.values.has(key(identity('turn', 'run-session')))).toBe(false)
  expect(storage.values.has(key(identity('turn', 'run-other', 'other')))).toBe(true)

  await recorder.deleteSession('source', 'other')
  expect(storage.values.size).toBe(0)
  expect(await new TurnOutputMetricsRecorder(storage).read(identity('turn', 'run-other', 'other'))).toBeUndefined()
})

test('session deletion waits for all turn writes, including writes queued behind the first output', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('source', 'session', 100)
  recorder.bind('source', run('turn'))
  storage.pauseWrites = true
  recorder.update(identity('turn'), [message('ab')], 150)
  recorder.update(identity('turn'), [message('abcd')], 200)
  recorder.finish(identity('turn'))
  const deletion = recorder.deleteSession('source', 'session')
  await expect.poll(() => storage.puts).toHaveLength(1)
  expect(storage.operations).toEqual(['put:turn'])
  await storage.releaseNextWrite()
  await expect.poll(() => storage.puts).toHaveLength(2)
  expect(storage.operations).not.toContain('delete-session:session')
  await storage.releaseNextWrite()
  await deletion
  expect(storage.operations).toEqual([
    'put:turn', 'stored:turn', 'put:turn', 'stored:turn', 'delete-session:session'
  ])
  expect(storage.values.size).toBe(0)
})

test('regeneration starts an independent measurement instead of inheriting the previous turn', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('source', 'session', 100)
  recorder.bind('source', run('first', 'first-run'))
  recorder.update(identity('first', 'first-run'), [message('original')], 140)
  recorder.update(identity('first', 'first-run'), [message('original answer')], 240)
  recorder.finish(identity('first', 'first-run'))
  await recorder.read(identity('first', 'first-run'))

  expect(recorder.bind('source', run('second', 'second-run'))).toBe(false)
  recorder.request('source', 'session', 500)
  expect(recorder.bind('source', run('second', 'second-run'))).toBe(true)
  expect(recorder.presentation(identity('second', 'second-run'), await storage.load(identity('first', 'first-run')))).toEqual({})
  recorder.update(identity('first', 'first-run'), [message('stale old output')], 510)
  expect(storage.puts).toHaveLength(2)

  recorder.update(identity('second', 'second-run'), [message('new')], 530)
  await recorder.read(identity('second', 'second-run'))
  expect(storage.puts).toHaveLength(3)
  expect(storage.puts[2]).toMatchObject({ turnId: 'second', firstOutputMs: 30 })
  expect(storage.puts[2]?.sampleTokens).toBeUndefined()
})

test('estimates answer tokens, excludes reasoning, and averages total tokens over total generation time', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('source', 'session', 0)
  recorder.bind('source', run('turn'))
  recorder.update(identity('turn'), [message('abcdefghij', 'not visible output')], 10)
  recorder.update(identity('turn'), [message('abcdefghijabcdefghij')], 110)
  recorder.update(identity('turn'), [message('abcdefghijabcdefghijabcdefghijabcdefghij')], 410)
  recorder.sampleAll(1000)
  expect(recorder.presentation(identity('turn'), undefined)).toEqual({
    firstOutputMs: 10, liveTokensPerSecond: 18.75, averageTokensPerSecond: 18.75
  })
  recorder.pause(identity('turn'))
  recorder.update(identity('turn'), [message('abcdefghijabcdefghijabcdefghijabcdefghijabcdefghij')], 2000)
  recorder.update(identity('turn'), [message('abcdefghijabcdefghijabcdefghijabcdefghijabcdefghijabcdefghij')], 2100)
  recorder.sampleAll(2100)
  expect(recorder.presentation(identity('turn'), undefined)).toEqual({
    firstOutputMs: 10, liveTokensPerSecond: 25, averageTokensPerSecond: 20
  })
  recorder.sampleAll(3101)
  expect(recorder.presentation(identity('turn'), undefined).liveTokensPerSecond).toBeUndefined()

  recorder.finish(identity('turn'))
  const stored = await recorder.read(identity('turn'))
  expect(stored).toMatchObject({ sampleTokens: 10, sampleDurationMs: 500 })
  expect(recorder.presentation(identity('turn'), stored)).toEqual({ firstOutputMs: 10, averageTokensPerSecond: 20 })
})

test('measures visible process prose before tools without counting reasoning or tool results', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  recorder.request('source', 'session', 0)
  recorder.bind('source', root)
  const progress = {
    ...message('先检查现有文件。'), id: 'assistant-progress', runId: root.runId, conversationId: root.turnId,
    items: [{ kind: 'content', text: '先检查现有文件。' } as const]
  }
  recorder.update(identity('turn'), [progress], 10)
  expect(recorder.presentation(identity('turn'), undefined)).toEqual({ firstOutputMs: 10 })

  const reading = {
    ...progress, items: [...progress.items, { kind: 'tool', id: 'read' } as const],
    tools: [{ id: 'read', name: 'read_file', args: { path: 'input.txt' }, state: 'running' as const }]
  }
  recorder.update(identity('turn'), [reading], 50)
  const finishedTool = {
    ...reading,
    tools: [{ ...reading.tools[0], state: 'done' as const, result: '工具结果不计入正文' }],
    thinking: '思考不计入正文'
  }
  recorder.pause(identity('turn'))
  recorder.update(identity('turn'), [finishedTool], 500)
  const answer = {
    ...finishedTool, content: `${finishedTool.content}检查完成，开始修改。`,
    items: [...finishedTool.items, { kind: 'content', text: '检查完成，开始修改。' } as const]
  }
  recorder.update(identity('turn'), [answer], 600)
  recorder.sampleAll(600)
  expect(recorder.presentation(identity('turn'), undefined)).toEqual({ firstOutputMs: 10 })
  recorder.update(identity('turn'), [{
    ...answer, content: `${answer.content}再确认。`,
    items: [...answer.items, { kind: 'content', text: '再确认。' } as const]
  }], 700)
  recorder.sampleAll(1000)
  expect(recorder.presentation(identity('turn'), undefined)).toEqual({
    firstOutputMs: 10, liveTokensPerSecond: 47.5, averageTokensPerSecond: 47.5
  })

  recorder.finish(identity('turn'))
  const stored = await recorder.read(identity('turn'))
  expect(stored).toMatchObject({ firstOutputMs: 10, sampleTokens: 5, sampleDurationMs: 100 })
  expect(storage.puts).toHaveLength(2)
  expect(storage.puts.every(value => !JSON.stringify(value).includes('工具结果不计入正文'))).toBe(true)
  expect(storage.puts.every(value => !JSON.stringify(value).includes('思考不计入正文'))).toBe(true)
})

test('keeps a stable append-only text stream across assistant segment identities', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('source', 'session', 0)
  recorder.bind('source', run('turn'))
  const first = {
    ...message('第一段过程说明。'), id: 'assistant-step-1', runId: 'run-turn', conversationId: 'turn',
    status: 'done' as const, items: [{ kind: 'content', text: '第一段过程说明。' } as const]
  }
  recorder.update(identity('turn'), [first], 10)
  const second = {
    ...message('第二段过程说明。'), id: 'assistant-turn', runId: 'run-turn', conversationId: 'turn',
    items: [{ kind: 'content', text: '第二段过程说明。' } as const]
  }
  recorder.update(identity('turn'), [first, second], 110)
  recorder.update(identity('turn'), [first, {
    ...second, content: `${second.content}继续输出。`,
    items: [...second.items, { kind: 'content', text: '继续输出。' } as const]
  }], 210)
  recorder.sampleAll(1000)
  expect(recorder.presentation(identity('turn'), undefined).liveTokensPerSecond).toBe(85)
  recorder.finish(identity('turn'))
  await recorder.read(identity('turn'))
  expect(storage.puts).toHaveLength(2)
  expect(storage.puts[1]).toMatchObject({ sampleTokens: 17, sampleDurationMs: 200 })
})

test('resumes throughput sampling after reconnect without counting the interruption', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  recorder.request('source', 'session', 0)
  recorder.bind('source', root)
  const initial = message('正在输出。')
  recorder.update(identity('turn'), [initial], 10)
  const streaming = message('正在输出。继续')
  recorder.update(identity('turn'), [streaming], 60)
  recorder.sampleAll(1000)
  expect(recorder.presentation(identity('turn'), undefined).liveTokensPerSecond).toBe(60)

  recorder.invalidate()
  expect(recorder.presentation(identity('turn'), undefined).liveTokensPerSecond).toBeUndefined()
  const reconnected = message('正在输出。继续恢复')
  recorder.update(identity('turn'), [reconnected], 1010)
  expect(recorder.presentation(identity('turn'), undefined).liveTokensPerSecond).toBeUndefined()
  recorder.update(identity('turn'), [message('正在输出。继续恢复完成')], 1110)
  recorder.sampleAll(2000)
  expect(recorder.presentation(identity('turn'), undefined).liveTokensPerSecond).toBe(30)

  recorder.finish(identity('turn'))
  await recorder.read(identity('turn'))
  expect(storage.puts).toHaveLength(2)
  expect(storage.puts[1]).toMatchObject({ sampleTokens: 6, sampleDurationMs: 150 })
})

test('terminal recovery finishes the previous active run without reviving it after a new root takes over', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  recorder.request('source', 'session', 0)
  recorder.bind('source', root)
  recorder.update(current, [received('第一帧')], 10)
  recorder.update(current, [received('第一帧后续')], 110)
  recorder.restoreProjection('source', [{ ...root, status: 'cancelled', version: 2 }], [received('第一帧后续')], undefined, root.runId)
  expect(await recorder.read(current)).toMatchObject({ firstOutputMs: 10, sampleTokens: estimateVisibleTokens('后续'), sampleDurationMs: 100 })

  const next = run('next')
  recorder.restoreProjection('source', [{ ...root, status: 'cancelled', version: 2 }, next], [received('第一帧后续')], next.runId, root.runId)
  recorder.update(current, [received('第一帧后续，不应属于已结束运行')], 210)
  expect(storage.puts).toHaveLength(2)
  expect(recorder.presentation(identity(next.turnId), undefined)).toEqual({})
})

test('a recovered snapshot is a baseline, not a timed first frame or a throughput sample', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const current = identity('turn')
  const root = run(current.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  recorder.request(current.source, current.sessionId, 0)
  recorder.bind(current.source, root)
  recorder.restoreProjection(current.source, [root], [received('已存在的正文')], root.runId)

  recorder.observeFrame(current, [received('已存在的正文恢复')], 1010)
  recorder.sampleAll(1010)
  expect(recorder.presentation(current, undefined)).toEqual({})
  recorder.observeFrame(current, [received('已存在的正文恢复完成')], 1110)
  recorder.sampleAll(2000)
  expect(recorder.presentation(current, undefined)).toEqual({ liveTokensPerSecond: 30, averageTokensPerSecond: 30 })
  expect(storage.puts).toHaveLength(0)

  recorder.finish(current)

  const stored = await recorder.read(current)
  expect(stored).toMatchObject({ sampleTokens: 3, sampleDurationMs: 100 })
  expect(stored).not.toHaveProperty('firstOutputMs')
  expect(storage.puts).toHaveLength(1)
  expect(recorder.presentation(current, stored)).toEqual({ averageTokensPerSecond: 30 })
})

test('repeated recovery with unchanged prose preserves samples from the attached stream', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  recorder.restoreProjection('source', [root], [received('已有正文')], root.runId)
  recorder.observeFrame(current, [received('已有正文第一段')], 100)
  recorder.observeFrame(current, [received('已有正文第一段第二段')], 200)
  recorder.restoreProjection('source', [root], [received('已有正文第一段第二段')], root.runId)
  recorder.restoreProjection('source', [{ ...root, status: 'cancelled' }], [received('已有正文第一段第二段')], undefined, root.runId)
  expect(await recorder.read(current)).toMatchObject({
    sampleTokens: Math.ceil(estimateVisibleTokens('第二段')), sampleDurationMs: 100
  })
})

test('binds an unobserved recovered run and measures only subsequently received prose', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const historical = run('history')
  const current = identity(root.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  recorder.restoreProjection('source', [historical, root], [received('恢复快照已有的正文')], root.runId)

  recorder.observeFrame(current, [received('恢复快照已有的正文，后续')], 100)
  recorder.observeFrame(current, [received('恢复快照已有的正文，后续正文')], 200)
  recorder.sampleAll(1000)
  expect(recorder.presentation(current, undefined)).toMatchObject({
    liveTokensPerSecond: estimateVisibleTokens('后续') * 10,
    averageTokensPerSecond: estimateVisibleTokens('后续') * 10
  })
  expect(recorder.presentation(identity(historical.turnId), undefined)).toEqual({})
  recorder.finish(current)
  await recorder.read(current)
  expect(storage.puts).toHaveLength(1)
  expect(storage.puts[0]).toMatchObject({ sampleTokens: 3, sampleDurationMs: 100 })
  expect(storage.puts[0]).not.toHaveProperty('firstOutputMs')
})

test('a recovered run without a snapshot prefix establishes a speed baseline without inventing first wait', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  recorder.restoreProjection('source', [root], [], root.runId)
  recorder.observeFrame(current, [{ ...message('首帧已经错过'), runId: root.runId }], 100)
  recorder.observeFrame(current, [{ ...message('首帧已经错过，后续'), runId: root.runId }], 200)
  recorder.observeFrame(current, [{ ...message('首帧已经错过，后续正文'), runId: root.runId }], 300)
  recorder.sampleAll(1000)
  const expected = estimateVisibleTokens('后续，正文') * 1000 / 200
  expect(recorder.presentation(current, undefined)).toEqual({ liveTokensPerSecond: expected, averageTokensPerSecond: expected })
  recorder.finish(current)
  await recorder.read(current)
  expect(storage.puts[0]).not.toHaveProperty('firstOutputMs')
})

test('continuing the same run preserves first wait and samples subsequent attempts', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  recorder.request('source', 'session', 0)
  recorder.bind('source', root)
  recorder.observeFrame(current, [message('第一帧')], 20)
  recorder.observeFrame(current, [message('第一帧续写')], 120)
  recorder.finish(current)
  await recorder.read(current)
  expect(storage.puts).toHaveLength(2)

  const continued = { ...root, attemptId: 'attempt-2', version: 2 }
  expect(recorder.bind('source', continued, { continued: true })).toBe(true)
  recorder.observeFrame(current, [message('第一帧续写续跑第一段')], 1020)
  recorder.observeFrame(current, [message('第一帧续写续跑第一段后续')], 1120)
  recorder.sampleAll(2000)
  expect(recorder.presentation(current, undefined)).toMatchObject({
    firstOutputMs: 20,
    liveTokensPerSecond: estimateVisibleTokens('后续') * 10,
    averageTokensPerSecond: estimateVisibleTokens('续写后续') * 1000 / 200
  })
  recorder.finish(current)
  await recorder.read(current)
  expect(storage.puts).toHaveLength(3)
  expect(storage.puts[2]).toMatchObject({ firstOutputMs: 20, sampleTokens: Math.ceil(estimateVisibleTokens('续写后续')), sampleDurationMs: 200 })
})

test('queue submission uses its wall-clock send time and repeated binding retains samples', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  const submittedAt = Date.now() - 60
  const requestStartedAt = performance.now()
  expect(recorder.bind('', root, { submittedAt })).toBe(true)
  const identityForLocal = { ...current, source: '' }
  recorder.observeFrame(identityForLocal, [message('第一帧')], requestStartedAt + 80)
  expect(recorder.presentation(identityForLocal, undefined).firstOutputMs).toBeCloseTo(140, -1)
  recorder.observeFrame(identityForLocal, [message('第一帧续写')], requestStartedAt + 180)
  expect(recorder.bind('', root, { submittedAt })).toBe(true)
  recorder.observeFrame(identityForLocal, [message('第一帧续写后续')], requestStartedAt + 280)
  recorder.finish(identityForLocal)
  await recorder.read(identityForLocal)
  const firstOutputMs = storage.puts[0]?.firstOutputMs
  expect(storage.puts[1]).toMatchObject({ firstOutputMs, sampleTokens: Math.ceil(estimateVisibleTokens('续写后续')) })
  expect(storage.puts[1]?.sampleDurationMs).toBeCloseTo(200, 8)
  expect(recorder.bind('', root, { submittedAt })).toBe(true)
  expect(recorder.presentation(identityForLocal, await recorder.read(identityForLocal))).toMatchObject({ firstOutputMs })
  expect(recorder.presentation(identityForLocal, await recorder.read(identityForLocal)).averageTokensPerSecond)
    .toBeCloseTo(Math.ceil(estimateVisibleTokens('续写后续')) * 1000 / 200, 8)
})

test('a queued recovery with restored prose measures only its next observed stream frame', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  const submittedAt = Date.now() - 60
  const requestStartedAt = performance.now()
  expect(recorder.bind('source', root, { submittedAt })).toBe(true)
  recorder.restoreProjection('source', [root], [received('快照已有正文')], root.runId)
  expect(recorder.presentation(current, undefined).firstOutputMs).toBeUndefined()
  recorder.observeFrame(current, [received('快照已有正文流式第一段')], requestStartedAt + 40)
  expect(recorder.presentation(current, undefined).firstOutputMs).toBeCloseTo(100, -1)
  recorder.observeFrame(current, [received('快照已有正文流式第一段第二段')], requestStartedAt + 140)
  recorder.finish(current)
  expect(await recorder.read(current)).toMatchObject({
    firstOutputMs: expect.any(Number),
    sampleTokens: Math.ceil(estimateVisibleTokens('第二段')),
    sampleDurationMs: 100
  })
})

test('a late queue receipt measures an observed stream frame without inventing one from recovery', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  const submittedAt = Date.now() - 60
  const requestStartedAt = performance.now()
  recorder.restoreProjection('source', [root], [], root.runId)
  recorder.observeFrame(current, [received('流式第一段')], requestStartedAt + 40)
  expect(recorder.bind('source', root, { submittedAt })).toBe(true)
  expect(recorder.presentation(current, undefined).firstOutputMs).toBeCloseTo(100, -1)
  recorder.observeFrame(current, [received('流式第一段第二段')], requestStartedAt + 140)
  recorder.finish(current)
  expect(await recorder.read(current)).toMatchObject({
    firstOutputMs: expect.any(Number), sampleTokens: Math.ceil(estimateVisibleTokens('第二段')), sampleDurationMs: 100
  })
})

test('a queue receipt after several stream frames uses the first frame arrival time', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  const root = run('turn')
  const current = identity(root.turnId)
  const received = (content: string): ChatMessage => ({ ...message(content), runId: root.runId })
  const requestStartedAt = performance.now()
  recorder.restoreProjection('source', [root], [], root.runId)
  recorder.observeFrame(current, [received('流式第一段')], requestStartedAt + 40)
  recorder.observeFrame(current, [received('流式第一段第二段')], requestStartedAt + 140)
  recorder.bind('source', root, { submittedAt: Date.now() - 60 })
  expect(recorder.presentation(current, undefined).firstOutputMs).toBeCloseTo(100, -1)
  recorder.observeFrame(current, [received('流式第一段第二段第三段')], requestStartedAt + 240)
  recorder.finish(current)
  const stored = await recorder.read(current)
  expect(stored?.firstOutputMs).toBeCloseTo(100, -1)
  expect(stored).toMatchObject({ sampleTokens: Math.ceil(estimateVisibleTokens('第二段第三段')) })
  expect(stored?.sampleDurationMs).toBeCloseTo(200, 8)
})

test('the local engine empty source retains direct-send measurement', async () => {
  const storage = new MemoryTurnOutputStorage()
  const recorder = new TurnOutputMetricsRecorder(storage)
  recorder.request('', 'session', 0)
  expect(recorder.bind('', run('turn'))).toBe(true)
  const current = { ...identity('turn'), source: '' }
  recorder.observeFrame(current, [message('正文')], 40)
  expect(recorder.presentation(current, undefined)).toEqual({ firstOutputMs: 40 })
})

test('remote protocol permits only the run-scoped output measurement submission', () => {
  expect(remoteRequestError('remote', 'PUT', '/chat/runs/run-1/output-metrics')).toBeNull()
  expect(remoteRequestError('remote', 'PUT', '/api/v1/chat/runs/run-1/output-metrics')).toBeNull()
  for (const [method, path] of [
    ['GET', '/chat/runs/run-1/output-metrics'],
    ['POST', '/chat/runs/run-1/output-metrics'],
    ['PUT', '/chat/runs/run-1'],
    ['PUT', '/chat/output-metrics']
  ]) expect(remoteRequestError('remote', method, path), `${method} ${path}`).not.toBeNull()
})

test('estimateVisibleTokens matches CJK/ASCII weights and stays exact across incremental appends', () => {
  expect(estimateVisibleTokens('')).toBe(0)
  expect(estimateVisibleTokens('abcd')).toBe(1)
  expect(estimateVisibleTokens('中文')).toBe(3)
  expect(estimateVisibleTokens('一龥')).toBe(3)
  expect(estimateVisibleTokens('中文abcd🎉')).toBe(3 + 1 + 0.5)
  const parts = ['第一段说明：', 'const value = 42;\n', '继续补充中文内容与符号！？', 'tail-text']
  expect(parts.reduce((sum, part) => sum + estimateVisibleTokens(part), 0))
    .toBe(estimateVisibleTokens(parts.join('')))
})
