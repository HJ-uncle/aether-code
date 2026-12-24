/** Pure display-history hydration: the tail publishes immediately and complete
 * recovery resumes from it. Cancellation and mutations cannot publish a mix. */
import { expect, test } from 'vitest'
import type { EngineRequestResult } from '../ipc'
import { DisplayHistoryUnsupportedError, loadCompleteDisplayHistory } from '../../renderer/src/core/engine/complete-display-history'
import { cacheDisplayHistory, type DisplayHistoryPage } from '../../renderer/src/core/engine/display-history'

const sessionId = 'complete-display-session'
const ids = Array.from({ length: 25 }, (_, index) => `user-${String(index + 1).padStart(2, '0')}`)
function page(turnIds: string[], anchor?: string, mutation = 'original', limit = 10): DisplayHistoryPage {
  const start = anchor ? turnIds.indexOf(anchor) : Math.max(0, turnIds.length - limit)
  if (start < 0) throw new Error(`Unknown fixture anchor ${anchor}`)
  const selected = turnIds.slice(start, start + limit)
  return { schemaVersion: 1, grouping: 'root', revision: `${mutation}:${turnIds.length}`, mutationRevision: mutation,
    backend: 'jsonl', completeness: 'complete',
    turns: turnIds.map(userMessageId => ({ userMessageId, conversationId: `turn-${userMessageId}`, preview: userMessageId })),
    loadedTurnIds: selected,
    messages: selected.flatMap(id => [{ id, role: 'user', content: id, conversationId: `turn-${id}` },
      { id: `${id}-answer`, role: 'assistant', content: `${mutation}:${id}`, conversationId: `turn-${id}` }]) }
}
const success = (data: unknown): EngineRequestResult<unknown> => ({ ok: true, code: 200, message: 'ok', data })
const failure = (code: number): EngineRequestResult<unknown> => ({ ok: false, code, message: 'fixture failure', data: null })
function completeCache(turnIds: string[], mutation = 'original'): ReturnType<typeof cacheDisplayHistory> {
  return cacheDisplayHistory(sessionId, page(turnIds, turnIds[0], mutation, turnIds.length))
}

test('default opening reads only the real tail and publishes it immediately', async () => {
  const anchors: Array<string | undefined> = []
  const published: string[][] = []
  const output = await loadCompleteDisplayHistory({ sessionId, complete: false, current: () => true,
    onPage: cache => published.push([...cache.bodies.keys()]),
    request: async anchor => { anchors.push(anchor); return success(page(ids, anchor)) } })
  expect(anchors).toEqual([undefined])
  expect(published).toEqual([ids.slice(-10)])
  expect([...output!.cache.bodies.keys()]).toEqual(ids.slice(-10))
  expect(output?.cache.page.turns).toHaveLength(ids.length)
})

test('a targeted read gets its page without forcing unrelated older bodies', async () => {
  const previous = cacheDisplayHistory(sessionId, page(ids))
  const anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, previous, userMessageId: ids[4], complete: false,
    current: () => true, request: async anchor => { anchors.push(anchor); return success(page(ids, anchor)) } })
  expect(anchors).toEqual([ids[4]])
  expect([...output!.cache.bodies.keys()].sort()).toEqual([...ids.slice(4, 14), ...ids.slice(-10)].sort())
  expect(output?.missingAnchor).toBe(false)
})

test('complete recovery resumes a validated tail from bottom to top without rereading it', async () => {
  const previous = cacheDisplayHistory(sessionId, page(ids))
  const anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, previous, complete: true, current: () => true,
    request: async anchor => { anchors.push(anchor); return success(page(ids, anchor)) } })
  expect(anchors).toEqual([ids[5], ids[0]])
  expect(output?.cache.bodies.size).toBe(ids.length)
})

test('a complete read resumes every missing cached body serially from newest to oldest', async () => {
  const anchors: Array<string | undefined> = [], previous = cacheDisplayHistory(sessionId, page(ids))
  let requestsInFlight = 0
  const output = await loadCompleteDisplayHistory({ sessionId, previous, current: () => true,
    request: async (anchor, limit) => {
      expect(requestsInFlight++).toBe(0)
      anchors.push(anchor)
      await Promise.resolve()
      requestsInFlight--
      return success(page(ids, anchor, 'original', limit))
    } })
  expect(anchors).toEqual([ids[5], ids[0]])
  expect(output?.cache.page.turns.map(turn => turn.userMessageId)).toEqual(ids)
  expect([...output!.cache.bodies.keys()].sort()).toEqual([...ids].sort())
  expect(output?.missingAnchor).toBe(false)
  expect([...previous.bodies.keys()]).toEqual(ids.slice(-10))
})

test('an already complete cache only refreshes the tail', async () => {
  const previous = completeCache(ids), anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, previous, current: () => true,
    request: async anchor => { anchors.push(anchor); return success(page(ids, anchor)) } })
  expect(anchors).toEqual([undefined])
  expect(output?.cache.bodies.size).toBe(ids.length)
})

test('one thousand turns use the supported ten-turn batch without duplicate page reads', async () => {
  const thousand = Array.from({ length: 1000 }, (_, index) => `large-user-${index}`)
  const anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, current: () => true,
    request: async (anchor, limit) => {
      expect(limit).toBe(10)
      anchors.push(anchor)
      return success(page(thousand, anchor, 'original', limit))
    } })
  expect(anchors).toHaveLength(100)
  expect(new Set(anchors).size).toBe(100)
  expect(anchors[0]).toBeUndefined()
  expect(anchors[1]).toBe('large-user-980')
  expect(anchors[2]).toBe('large-user-970')
  expect(anchors.at(-1)).toBe('large-user-0')
  expect(output?.cache.bodies.size).toBe(1000)
  expect(output?.cache.bodies.get('large-user-0')?.at(-1)?.content).toBe('original:large-user-0')
  expect(output?.cache.bodies.get('large-user-999')?.at(-1)?.content).toBe('original:large-user-999')
})

test('cancelling between pages returns no candidate and leaves the visible cache untouched', async () => {
  const previous = cacheDisplayHistory(sessionId, page(ids)), anchors: Array<string | undefined> = []
  let active = true
  const output = await loadCompleteDisplayHistory({ sessionId, previous, current: () => active,
    request: async anchor => {
      anchors.push(anchor)
      if (anchor) active = false
      return success(page(ids, anchor))
    } })
  expect(output).toBeNull()
  expect(anchors).toEqual([ids[5]])
  expect([...previous.bodies.keys()]).toEqual(ids.slice(-10))
})

test('a mutation during cached hydration restarts once without mixing old and new bodies', async () => {
  const previous = cacheDisplayHistory(sessionId, page(ids)), anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, previous, current: () => true,
    request: async anchor => {
      anchors.push(anchor)
      return success(page(ids, anchor, anchors.length === 1 ? 'original' : 'edited'))
    } })
  expect(anchors).toEqual([ids[5], ids[0], undefined, ids[10]])
  expect(output?.cache.bodies.size).toBe(ids.length)
  expect([...output!.cache.bodies.values()].flatMap(body => body.filter(message => message.role === 'assistant').map(message => message.content)))
    .toEqual(expect.arrayContaining(ids.map(id => `edited:${id}`)))
  expect([...previous.bodies.values()].flatMap(body => body.filter(message => message.role === 'assistant').map(message => message.content)))
    .toEqual(ids.slice(-10).map(id => `original:${id}`))
})

test('continuous destructive changes stop after one restart', async () => {
  let calls = 0
  await expect(loadCompleteDisplayHistory({ sessionId, current: () => true,
    request: async anchor => success(page(ids, anchor, `mutation-${++calls}`)) }))
    .rejects.toThrow('历史记录在加载期间有更新')
  expect(calls).toBe(4)
})

test('newly appended tail turns do not keep an opening history read alive indefinitely', async () => {
  const initial = ids.slice(0, 14), anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, current: () => true,
    request: async anchor => {
      anchors.push(anchor)
      return success(page(anchor ? ids.slice(0, 15) : initial, anchor))
    } })
  expect(anchors).toEqual([undefined, ids[0]])
  expect([...output!.cache.bodies.keys()].sort()).toEqual([...initial].sort())
  expect(output?.cache.page.turns.map(turn => turn.userMessageId)).toEqual(ids.slice(0, 15))
})

test('a page that omits its requested body fails instead of looping or publishing partial history', async () => {
  let calls = 0
  await expect(loadCompleteDisplayHistory({ sessionId, current: () => true,
    request: async () => { calls++; return success(page(ids)) } }))
    .rejects.toThrow('完整对话记录格式不正确')
  expect(calls).toBe(2)
})

test('a resumed read cannot silently lose a previously indexed turn', async () => {
  const anchors: Array<string | undefined> = []
  const previous = cacheDisplayHistory(sessionId, page(ids))
  await expect(loadCompleteDisplayHistory({ sessionId, previous, current: () => true,
    request: async anchor => { anchors.push(anchor); return success(page(anchor ? ids.slice(0, -1) : ids, anchor)) } }))
    .rejects.toThrow('历史记录在加载期间发生变化')
  expect(anchors).toEqual([ids[5]])
  expect(previous.bodies.has(ids.at(-1)!)).toBe(true)
})

test('a deleted requested anchor refreshes the full index but still reports that navigation failed', async () => {
  const anchors: Array<string | undefined> = []
  const output = await loadCompleteDisplayHistory({ sessionId, userMessageId: 'deleted', current: () => true,
    request: async anchor => {
      anchors.push(anchor)
      return anchor === 'deleted' ? failure(40400) : success(page(ids, anchor))
    } })
  expect(anchors).toEqual(['deleted', undefined, ids[5], ids[0]])
  expect(output?.missingAnchor).toBe(true)
  expect(output?.cache.bodies.size).toBe(ids.length)
})

test('unsupported display history remains distinguishable from a missing anchor', async () => {
  let calls = 0
  await expect(loadCompleteDisplayHistory({ sessionId, current: () => true,
    request: async () => { calls++; return failure(404) } })).rejects.toBeInstanceOf(DisplayHistoryUnsupportedError)
  expect(calls).toBe(1)
})


test('retries one transient display request failure before marking the turn unavailable', async () => {
  let calls = 0
  const output = await loadCompleteDisplayHistory({ sessionId, complete: false, current: () => true,
    request: async anchor => {
      calls++
      return calls === 1 ? failure(50000) : success(page(ids, anchor))
    } })
  expect(calls).toBe(2)
  expect(output?.cache.bodies.size).toBe(10)
})

test('windowed snapshots reuse their own history and explicit complete reads refill every partial process', async () => {
  const { initialDisplayCache, mergeDisplayHistory } = await import('../../renderer/src/core/engine/display-history')
  const source = page(ids, undefined, 'original', 3)
  const { messages, ...metadata } = source
  const answer = messages.at(-1)!
  Object.assign(answer, { processWindow: { assistantId: answer.id, total: 120, pageSize: 50, start: 120, end: 120, startedAt: 10 } })
  const compact = { ...metadata, pageTruncated: true, messagesFromHistory: true }
  const cache = initialDisplayCache(sessionId, compact, messages, null)
  expect(cache?.bodies.size).toBe(3)
  const restored = mergeDisplayHistory(cache, [], new Set())
  expect(restored.at(-1)).toMatchObject({ id: answer.id, content: answer.content, startedAt: 10, processWindow: { total: 120 } })
  expect(initialDisplayCache(sessionId, compact, messages.slice(2), null)).toBeNull()
  const all = await loadCompleteDisplayHistory({ sessionId, previous: cache, complete: true, current: () => true,
    request: async (anchor, limit) => success(page(ids, anchor, 'original', limit)) })
  expect(all!.cache.bodies.size).toBe(ids.length)
  expect(all!.cache.bodies.get(ids.at(-1)!)!.at(-1)).not.toHaveProperty('processWindow')
})

test('opening one process page does not fetch neighboring turns or reset the page on overlapping prefetch', async () => {
  const data = page(ids, ids[1], 'original', 1)
  const answer = data.messages.at(-1)!
  const marker = { assistantId: answer.id, total: 51, pageSize: 50, start: 0, end: 1 }
  Object.assign(answer, { processWindow: marker })
  data.messages.splice(1, 0, { id: 'call-1', role: 'assistant', toolCall: { id: 'op', name: 'read_file' }, conversationId: answer.conversationId },
    { id: 'result-1', role: 'tool', content: 'result', toolCallId: 'op' })
  const output = await loadCompleteDisplayHistory({ sessionId, userMessageId: ids[1], complete: false, limit: 1, current: () => true,
    request: async (anchor, limit) => { expect([anchor, limit]).toEqual([ids[1], 1]); return success(data) } })
  const summary = page(ids, ids[1], 'original', 1)
  Object.assign(summary.messages.at(-1)!, { processWindow: { ...marker, start: 51, end: 51 } })
  const cache = cacheDisplayHistory(sessionId, summary, output!.cache)
  expect(cache.bodies.get(ids[1])!.at(-1)).toMatchObject({ id: answer.id, processWindow: marker, tools: [{ id: 'op', result: 'result' }] })
  const replacement = cacheDisplayHistory(sessionId, { ...summary, mutationRevision: 'edited' }, cache)
  expect(replacement.bodies.get(ids[1])!.at(-1)!.tools).toEqual([])
})

test('canvas recovery keeps the current process page and stops scheduling batches when closed', async () => {
  const tail = page(ids)
  const answer = tail.messages.at(-1)!
  const marker = { assistantId: answer.id, total: 51, pageSize: 50, start: 51, end: 51 }
  Object.assign(answer, { processWindow: marker })
  const previous = cacheDisplayHistory(sessionId, tail)
  const anchors: Array<string | undefined> = []
  const result = await loadCompleteDisplayHistory({ sessionId, previous, allowProcessWindows: true, current: () => true,
    request: async (anchor, limit) => { anchors.push(anchor); return success(page(ids, anchor, 'original', limit)) } })
  expect(anchors).toEqual([ids[5], ids[0]])
  expect(result?.cache.bodies.get(ids.at(-1)!)?.at(-1)?.processWindow).toEqual(marker)
  expect(result?.cache.bodies.size).toBe(ids.length)
  let active = true, reads = 0, publications = 0
  const aborted = await loadCompleteDisplayHistory({ sessionId, previous, allowProcessWindows: true, current: () => active,
    request: async anchor => { reads++; active = false; return success(page(ids, anchor)) }, onPage: () => { publications++ } })
  expect(aborted).toBeNull()
  expect([reads, publications, previous.bodies.size]).toEqual([1, 0, 10])
})

test('a full copy uses actual tool output and never retains the live preview lazy descriptor', async () => {
  const { mergeDisplayHistory } = await import('../../renderer/src/core/engine/display-history')
  const data = page(ids, ids[0], 'original', 1)
  data.messages.splice(1, 0, { id: 'tool', role: 'assistant', toolCall: { id: 'op', name: 'read_file' }, conversationId: data.messages[0].conversationId },
    { id: 'output', role: 'tool', content: 'complete output', toolCallId: 'op' })
  const cache = cacheDisplayHistory(sessionId, data)
  const preview = structuredClone(cache.bodies.get(ids[0])!)
  const tool = preview.at(-1)!.tools[0]
  tool.result = ''
  tool.deferredBody = { sessionId, messageId: 'output', bytes: 15 }
  const [full] = mergeDisplayHistory(cache, preview, new Set()).at(-1)!.tools
  expect(full.result).toBe('complete output')
  expect(full.deferredBody).toBeUndefined()
  expect(tool.deferredBody?.messageId).toBe('output')
})

test('copying two distant turns skips unrelated history and rejects a vanished selection', async () => {
  const previous = cacheDisplayHistory(sessionId, page(ids))
  const selectedTurnIds = new Set([ids[0], ids[12]])
  const calls: string[] = []
  const output = await loadCompleteDisplayHistory({ sessionId, previous, complete: true, fullBodies: true, selectedTurnIds, limit: 1, current: () => true,
    request: async (anchor, limit) => { calls.push(anchor!); return success(page(ids, anchor, 'original', limit)) } })
  expect(calls).toEqual([ids[12], ids[0]])
  expect(output?.cache.bodies.size).toBe(12)
  expect(previous.bodies.size).toBe(10)
  await expect(loadCompleteDisplayHistory({ sessionId, previous, selectedTurnIds, fullBodies: true, limit: 1, current: () => true,
    request: async (anchor, limit) => success(page(ids.slice(1), anchor, 'original', limit)) })).rejects.toThrow('历史记录在加载期间发生变化')
})
