/**
 * 纯函数测试：会话搜索 SSE 分块解析、高亮切片、消息定位（含用户消息精确匹配）。
 * 不启动 Electron / 引擎进程。
 */
import { test, expect } from '@playwright/test'
import {
  CONVERSATION_SEARCH_DEBOUNCE_MS,
  DEFAULT_LIMIT,
  DEFAULT_MAX_SNIPPETS,
  DEFAULT_TIMEOUT_MS,
  MAX_LIMIT,
  MAX_SNIPPETS,
  parseConversationSearchSseChunk,
  sliceHighlightedText
} from '../src/renderer/src/core/engine/conversation-search-contract'
import { findMessageIndexForReveal } from '../src/renderer/src/features/sessions/conversation-fork'

type Msg = Parameters<typeof findMessageIndexForReveal>[0][number]
function msg(partial: Partial<Msg> & { id: string; role: 'user' | 'assistant' }): Msg {
  return { content: '', thinking: '', tools: [], items: [], status: 'done', createdAt: 0, ...partial } as Msg
}

test.describe('conversation-search-contract constants', () => {
  test('exports the documented default limits', () => {
    expect(CONVERSATION_SEARCH_DEBOUNCE_MS).toBe(300)
    expect(DEFAULT_LIMIT).toBe(50)
    expect(MAX_LIMIT).toBe(200)
    expect(DEFAULT_MAX_SNIPPETS).toBe(8)
    expect(MAX_SNIPPETS).toBe(20)
    expect(DEFAULT_TIMEOUT_MS).toBe(15000)
  })
})

test.describe('parseConversationSearchSseChunk', () => {
  test('parses complete frames of every event type', () => {
    const chunk = [
      'event: progress\ndata: {"type":"progress","progress":{"scanned":1,"total":3}}\n\n',
      'data: {"type":"hit","hit":{"sessionId":"s1","messageId":"m1","role":"user","snippets":[]}}\n\n',
      'data: {"type":"done","done":{"hasMore":true,"nextCursor":"c2","truncated":false,"timedOut":false,"incompleteSessions":1}}\n\n',
      'data: {"type":"error","error":{"message":"boom","code":"E1"}}\n\n'
    ].join('')
    const { events, buffer } = parseConversationSearchSseChunk(chunk)
    expect(buffer).toBe('')
    expect(events.map(e => e.type)).toEqual(['progress', 'hit', 'done', 'error'])
    expect(events[0]).toMatchObject({ type: 'progress', progress: { scanned: 1, total: 3 } })
    expect(events[1]).toMatchObject({ type: 'hit', hit: { messageId: 'm1', role: 'user' } })
    expect(events[2]).toMatchObject({ type: 'done', done: { hasMore: true, nextCursor: 'c2' } })
    expect(events[3]).toMatchObject({ type: 'error', error: { message: 'boom', code: 'E1' } })
  })

  test('keeps trailing partial frame in buffer and resumes on next chunk', () => {
    const first = parseConversationSearchSseChunk('data: {"type":"progress","progress":{"scanned":2')
    expect(first.events).toEqual([])
    expect(first.buffer).toBe('data: {"type":"progress","progress":{"scanned":2')

    const second = parseConversationSearchSseChunk(',"total":4}}\n\ndata: {"type":"done","done":{"hasMore":false}}\n\n', first.buffer)
    expect(second.events.map(e => e.type)).toEqual(['progress', 'done'])
    expect(second.events[0]).toMatchObject({ type: 'progress', progress: { scanned: 2, total: 4 } })
    expect(second.buffer).toBe('')
  })

  test('ignores comments, blank data, [DONE] sentinel and malformed JSON', () => {
    const chunk = [
      ': keep-alive\n\n',
      'data: [DONE]\n\n',
      'data: {not json}\n\n',
      'data: {"type":"unknown"}\n\n'
    ].join('')
    const { events, buffer } = parseConversationSearchSseChunk(chunk)
    expect(events).toEqual([])
    expect(buffer).toBe('')
  })

  test('handles CRLF separators', () => {
    const { events, buffer } = parseConversationSearchSseChunk(
      'data: {"type":"hit","hit":{"sessionId":"s","messageId":"m","role":"assistant","snippets":[]}}\r\n\r\n'
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'hit', hit: { sessionId: 's', messageId: 'm' } })
    expect(buffer).toBe('')
  })
})

test.describe('sliceHighlightedText', () => {
  test('splits plain and highlighted segments in order', () => {
    expect(sliceHighlightedText('hello world', [[6, 11]])).toEqual([
      { text: 'hello ', highlighted: false },
      { text: 'world', highlighted: true }
    ])
    expect(sliceHighlightedText('abc', [[0, 1], [2, 3]])).toEqual([
      { text: 'a', highlighted: true },
      { text: 'b', highlighted: false },
      { text: 'c', highlighted: true }
    ])
  })

  test('accepts object ranges and merges overlapping or adjacent ranges', () => {
    expect(sliceHighlightedText('abcdef', [{ start: 1, end: 4 }, [3, 5]])).toEqual([
      { text: 'a', highlighted: false },
      { text: 'bcde', highlighted: true },
      { text: 'f', highlighted: false }
    ])
  })

  test('safely clamps out-of-range, reversed, empty and non-finite ranges', () => {
    expect(sliceHighlightedText('abc', [[-5, 99]])).toEqual([{ text: 'abc', highlighted: true }])
    expect(sliceHighlightedText('abc', [[2, 1], [3, 3], [Number.NaN, 2]])).toEqual([
      { text: 'abc', highlighted: false }
    ])
    expect(sliceHighlightedText('', [[0, 1]])).toEqual([])
    expect(sliceHighlightedText('abc', [])).toEqual([{ text: 'abc', highlighted: false }])
  })
})

test.describe('findMessageIndexForReveal', () => {
  const messages = [
    msg({ id: 'u1', role: 'user', conversationId: 't1' }),
    msg({ id: 'a1', role: 'assistant', conversationId: 't1', run: { assistantMessageId: 'a1', runId: 'r1', turnId: 't1' } as never }),
    msg({ id: 'u2', role: 'user', conversationId: 't2' }),
    msg({ id: 'a2', role: 'assistant', conversationId: 't2', runId: 'r2' })
  ]

  test('matches user message precisely by messageId + role', () => {
    expect(findMessageIndexForReveal(messages, { messageId: 'u2', role: 'user' })).toBe(2)
    expect(findMessageIndexForReveal(messages, { messageId: 'u1' })).toBe(0)
  })

  test('messageId respects role filter and does not match wrong role', () => {
    expect(findMessageIndexForReveal(messages, { messageId: 'u2', role: 'assistant' })).toBe(-1)
  })

  test('preserves assistantMessageId -> runId -> turnId compatibility chain', () => {
    expect(findMessageIndexForReveal(messages, { assistantMessageId: 'a2' })).toBe(3)
    expect(findMessageIndexForReveal(messages, { assistantMessageId: 'a1' })).toBe(1)
    expect(findMessageIndexForReveal(messages, { runId: 'r2' })).toBe(3)
    expect(findMessageIndexForReveal(messages, { turnId: 't1' })).toBe(1)
  })

  test('falls back to turnId matching user/turn message when no assistant matches', () => {
    const onlyUser = [msg({ id: 'u9', role: 'user', conversationId: 't9' })]
    expect(findMessageIndexForReveal(onlyUser, { turnId: 't9' })).toBe(0)
    expect(findMessageIndexForReveal(messages, { turnId: 'u2' })).toBe(2)
    expect(findMessageIndexForReveal(messages, { turnId: 'missing' })).toBe(-1)
    expect(findMessageIndexForReveal(messages, {})).toBe(-1)
  })

  test('unknown messageId without fallback identifiers returns -1', () => {
    expect(findMessageIndexForReveal(messages, { messageId: 'nope', role: 'user' })).toBe(-1)
  })
})
