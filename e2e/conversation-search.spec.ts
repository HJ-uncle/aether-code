/**
 * 纯函数测试：会话搜索 SSE 分块解析、高亮切片、消息定位（含用户消息精确匹配）。
 * 不启动 Electron / 引擎进程。
 */
import { test, expect } from '@playwright/test'
import {
  CONVERSATION_SEARCH_DEBOUNCE_MS,
  CONVERSATION_SEARCH_HIGH_HIT_THRESHOLD,
  CONVERSATION_SEARCH_MAX_ADAPTIVE_DEBOUNCE_MS,
  CONVERSATION_SEARCH_SHORT_QUERY_DEBOUNCE_MS,
  DEFAULT_LIMIT,
  DEFAULT_MAX_SNIPPETS,
  DEFAULT_TIMEOUT_MS,
  MAX_LIMIT,
  MAX_SNIPPETS,
  MAX_TIMEOUT_MS,
  computeConversationSearchDebounceMs,
  findConversationSearchTextMatches,
  parseConversationSearchEventPayload,
  parseConversationSearchSseChunk,
  resolveConversationSearchCaseSensitive,
  resolveConversationSearchRoles,
  resolveConversationSearchTimeBounds,
  sliceHighlightedText,
  validateConversationSearchQuery
} from '../src/renderer/src/core/engine/conversation-search-contract'
import {
  collectLoadedMessageFindMatches,
  mergeRemoteSessionFindMatches,
  pickBestOccurrenceIndexForSnippet,
  shouldHandleConversationFindShortcut
} from '../src/renderer/src/features/conversation/conversation-find'
import { parseSseBlock } from '../src/main/engine/sse'
import { remoteRequestError } from '../src/main/engine/protocol'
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
    expect(MAX_TIMEOUT_MS).toBe(30000)
  })
})

test.describe('main SSE bridge & remote route compatibility for conversation search', () => {
  test('parseSseBlock preserves named events and JSON done payload for IPC streaming', () => {
    const start = parseSseBlock('event: start\ndata: {"searchId":"id-1","totalSessions":12}')
    expect(start).toEqual({
      type: 'payload',
      eventName: 'start',
      payload: { searchId: 'id-1', totalSessions: 12 },
      eventId: undefined
    })

    const hit = parseSseBlock('event: hit\ndata: {"sessionId":"s1","totalMatches":2,"snippets":[]}')
    expect(hit).toEqual({
      type: 'payload',
      eventName: 'hit',
      payload: { sessionId: 's1', totalMatches: 2, snippets: [] },
      eventId: undefined
    })

    const doneWithPayload = parseSseBlock('event: done\ndata: {"hasMore":true,"nextCursor":"cur-1","truncated":true,"timedOut":false,"incompleteSessions":["s2","s3"]}')
    expect(doneWithPayload).toEqual({
      type: 'done',
      payload: {
        hasMore: true,
        nextCursor: 'cur-1',
        truncated: true,
        timedOut: false,
        incompleteSessions: ['s2', 's3']
      },
      eventId: undefined
    })

    expect(parseSseBlock('event: done\ndata: [DONE]')).toEqual({ type: 'done', eventId: undefined })
    expect(parseSseBlock('data: [DONE]')).toEqual({ type: 'done', eventId: undefined })
  })

  test('parseConversationSearchEventPayload normalizes engine wire events including array incompleteSessions', () => {
    expect(parseConversationSearchEventPayload({ searchId: 's', totalSessions: 7 }, 'start')).toEqual({
      type: 'progress',
      progress: { scanned: 0, total: 7, scannedSessions: 0, totalSessions: 7 }
    })
    expect(parseConversationSearchEventPayload({
      scannedSessions: 3,
      totalSessions: 7,
      matchedSessions: 1
    }, 'progress')).toEqual({
      type: 'progress',
      progress: { scannedSessions: 3, totalSessions: 7, matchedSessions: 1 }
    })
    expect(parseConversationSearchEventPayload({
      hasMore: true,
      nextCursor: 'c-next',
      truncated: true,
      timedOut: false,
      incompleteSessions: ['s1', 's2']
    }, 'done')).toEqual({
      type: 'done',
      done: {
        hasMore: true,
        nextCursor: 'c-next',
        truncated: true,
        timedOut: false,
        incompleteSessions: 2
      }
    })
    expect(parseConversationSearchEventPayload({ code: 50000, message: 'boom' }, 'error')).toEqual({
      type: 'error',
      error: { code: 50000, message: 'boom' }
    })
  })

  test('remote engine mode permits POST /conversation/search/stream', () => {
    expect(remoteRequestError('remote', 'POST', '/conversation/search/stream')).toBeNull()
    expect(remoteRequestError('remote', 'POST', '/api/v1/conversation/search/stream')).toBeNull()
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

test.describe('Smart Case, regex pre-validation and adaptive debounce', () => {
  test('resolveConversationSearchCaseSensitive implements Smart Case and ignores regex escapes', () => {
    expect(resolveConversationSearchCaseSensitive('alpha', 'literal', 'smart')).toBe(false)
    expect(resolveConversationSearchCaseSensitive('Alpha', 'literal', 'smart')).toBe(true)
    expect(resolveConversationSearchCaseSensitive('alpha', 'literal', 'sensitive')).toBe(true)
    expect(resolveConversationSearchCaseSensitive('Alpha', 'literal', 'insensitive')).toBe(false)
    // Regex metacharacter escapes (\S, \D, \W, \P{L}) must not trigger Smart Case.
    expect(resolveConversationSearchCaseSensitive('error_\\d+\\S+\\D\\P{L}', 'regex', 'smart')).toBe(false)
    expect(resolveConversationSearchCaseSensitive('Error_\\d+\\S+', 'regex', 'smart')).toBe(true)
  })

  test('validateConversationSearchQuery blocks invalid regex locally while accepting literal text', () => {
    expect(validateConversationSearchQuery('(unclosed', 'literal')).toEqual({ ok: true })
    expect(validateConversationSearchQuery('error_\\d+', 'regex')).toEqual({ ok: true })
    expect(validateConversationSearchQuery('   ', 'regex')).toEqual({ ok: true })
    const invalid = validateConversationSearchQuery('(unclosed', 'regex')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.message).toContain('正则表达式无效')
  })

  test('computeConversationSearchDebounceMs throttles high-hit and short queries without breaking zero delay', () => {
    expect(computeConversationSearchDebounceMs(0, {
      query: 'a', matchMode: 'regex', previousHitCount: 999, previousTruncated: true
    })).toBe(0)

    expect(computeConversationSearchDebounceMs(CONVERSATION_SEARCH_DEBOUNCE_MS, {
      query: 'hello', matchMode: 'literal', previousHitCount: 5, previousTruncated: false
    })).toBe(CONVERSATION_SEARCH_DEBOUNCE_MS)

    expect(computeConversationSearchDebounceMs(CONVERSATION_SEARCH_DEBOUNCE_MS, {
      query: 'ab', matchMode: 'literal', previousHitCount: 0, previousTruncated: false
    })).toBe(CONVERSATION_SEARCH_SHORT_QUERY_DEBOUNCE_MS)

    const highHitDelay = computeConversationSearchDebounceMs(CONVERSATION_SEARCH_DEBOUNCE_MS, {
      query: 'hello', matchMode: 'literal', previousHitCount: CONVERSATION_SEARCH_HIGH_HIT_THRESHOLD, previousTruncated: false
    })
    expect(highHitDelay).toBeGreaterThan(CONVERSATION_SEARCH_DEBOUNCE_MS)
    expect(highHitDelay).toBeLessThanOrEqual(CONVERSATION_SEARCH_MAX_ADAPTIVE_DEBOUNCE_MS)

    const truncatedDelay = computeConversationSearchDebounceMs(CONVERSATION_SEARCH_DEBOUNCE_MS, {
      query: 'hello', matchMode: 'literal', previousHitCount: 2, previousTruncated: true
    })
    expect(truncatedDelay).toBe(highHitDelay)
  })
})

test.describe('session/time/role filters and hit metadata', () => {
  test('resolveConversationSearchTimeBounds computes exact sinceMs bounds for presets', () => {
    const now = 1_760_000_000_000
    const day = 24 * 60 * 60 * 1000
    expect(resolveConversationSearchTimeBounds('all', now)).toEqual({})
    expect(resolveConversationSearchTimeBounds('24h', now)).toEqual({ sinceMs: now - day })
    expect(resolveConversationSearchTimeBounds('7d', now)).toEqual({ sinceMs: now - 7 * day })
    expect(resolveConversationSearchTimeBounds('30d', now)).toEqual({ sinceMs: now - 30 * day })
    expect(resolveConversationSearchTimeBounds('24h', 1000)).toEqual({ sinceMs: 0 })
    expect(resolveConversationSearchTimeBounds('7d', Number.NaN)).toEqual({})
  })

  test('resolveConversationSearchRoles maps role filter tabs to request roles', () => {
    expect(resolveConversationSearchRoles('all')).toBeUndefined()
    expect(resolveConversationSearchRoles('user')).toEqual(['user'])
    expect(resolveConversationSearchRoles('assistant')).toEqual(['assistant'])
  })

  test('parseConversationSearchEventPayload preserves latestMatchedAt and relevanceScore on hit events', () => {
    const parsed = parseConversationSearchEventPayload({
      sessionId: 's-ranked',
      totalMatches: 4,
      latestMatchedAt: 1_760_000_000_500,
      relevanceScore: 3.125,
      snippets: []
    }, 'hit')
    expect(parsed).toEqual({
      type: 'hit',
      hit: {
        sessionId: 's-ranked',
        totalMatches: 4,
        latestMatchedAt: 1_760_000_000_500,
        relevanceScore: 3.125,
        snippets: []
      }
    })
  })
})

test.describe('in-conversation find & post-jump highlight helpers', () => {
  test('findConversationSearchTextMatches aligns with Smart Case, regex and zero-width guards', () => {
    expect(findConversationSearchTextMatches('Alpha alpha ALPHA', 'alpha', 'literal', 'smart')).toEqual({
      ok: true,
      caseSensitive: false,
      matches: [[0, 5], [6, 11], [12, 17]]
    })
    expect(findConversationSearchTextMatches('Alpha alpha ALPHA', 'Alpha', 'literal', 'smart')).toEqual({
      ok: true,
      caseSensitive: true,
      matches: [[0, 5]]
    })
    expect(findConversationSearchTextMatches('err-101 and err-202', 'err-\\d+', 'regex', 'smart')).toEqual({
      ok: true,
      caseSensitive: false,
      matches: [[0, 7], [12, 19]]
    })
    // Zero-width regex must terminate cleanly without hanging.
    const zeroWidth = findConversationSearchTextMatches('abc', '.*', 'regex', 'smart', 8)
    expect(zeroWidth.ok).toBe(true)
    if (zeroWidth.ok) expect(zeroWidth.matches).toEqual([[0, 3]])

    const invalid = findConversationSearchTextMatches('abc', '[unclosed', 'regex', 'smart')
    expect(invalid.ok).toBe(false)
  })

  test('collectLoadedMessageFindMatches scans loaded user/assistant messages and respects cap', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'needle first and needle second', createdAt: 100 }),
      msg({ id: 'a1', role: 'assistant', content: 'reply with NEEDLE here', createdAt: 200 })
    ]
    const all = collectLoadedMessageFindMatches(messages, 'needle', 'literal', 'smart')
    expect(all.ok).toBe(true)
    if (all.ok) {
      expect(all.truncated).toBe(false)
      expect(all.matches.map(m => `${m.messageId}#${m.occurrenceIndex}`)).toEqual(['u1#0', 'u1#1', 'a1#0'])
    }
    const capped = collectLoadedMessageFindMatches(messages, 'needle', 'literal', 'smart', 2)
    expect(capped.ok).toBe(true)
    if (capped.ok) {
      expect(capped.truncated).toBe(true)
      expect(capped.matches).toHaveLength(2)
    }
  })

  test('mergeRemoteSessionFindMatches appends only unloaded history hits in chronological turn order', () => {
    const loadedMessages = [msg({ id: 'u2', role: 'user', content: 'latest needle', createdAt: 2000 })]
    const loadedRes = collectLoadedMessageFindMatches(loadedMessages, 'needle', 'literal', 'smart')
    expect(loadedRes.ok).toBe(true)
    const loadedMatches = loadedRes.ok ? loadedRes.matches : []

    const merged = mergeRemoteSessionFindMatches(
      loadedMatches,
      loadedMessages,
      [{
        sessionId: 's1',
        snippets: [
          { messageId: 'u2', role: 'user', text: 'latest needle', createdAt: 2000, matchRanges: [[7, 13]] },
          { messageId: 'u1', turnId: 't1', role: 'user', text: 'older needle', createdAt: 1000, matchRanges: [[6, 12]] }
        ]
      }],
      [
        { userMessageId: 'u1', conversationId: 't1' },
        { userMessageId: 'u2', conversationId: 't2' }
      ]
    )
    expect(merged.map(item => `${item.source}:${item.messageId}`)).toEqual(['remote:u1', 'loaded:u2'])
  })

  test('pickBestOccurrenceIndexForSnippet selects the occurrence matching snippet context', () => {
    const blockText = 'intro section with needle in paragraph one ... middle filler ... final target needle near deployment step'
    const first = blockText.indexOf('needle')
    const second = blockText.indexOf('needle', first + 1)
    const occurrences = [
      { blockText, start: first, end: first + 6 },
      { blockText, start: second, end: second + 6 }
    ]
    expect(pickBestOccurrenceIndexForSnippet(occurrences, '…final target needle near deployment step')).toBe(1)
    expect(pickBestOccurrenceIndexForSnippet(occurrences, 'intro section with needle in paragraph one…')).toBe(0)
  })

  test('shouldHandleConversationFindShortcut stays out of workspace editor, terminal and overlays', () => {
    expect(shouldHandleConversationFindShortcut({
      active: true, hasTopOverlay: false, insideWorkspacePane: false, insideCodeOrTerminal: false, insideDialog: false, insideIgnored: false
    })).toBe(true)
    expect(shouldHandleConversationFindShortcut({
      active: true, hasTopOverlay: false, insideWorkspacePane: true, insideCodeOrTerminal: false, insideDialog: false, insideIgnored: false
    })).toBe(false)
    expect(shouldHandleConversationFindShortcut({
      active: true, hasTopOverlay: false, insideWorkspacePane: false, insideCodeOrTerminal: true, insideDialog: false, insideIgnored: false
    })).toBe(false)
    expect(shouldHandleConversationFindShortcut({
      active: true, hasTopOverlay: true, insideWorkspacePane: false, insideCodeOrTerminal: false, insideDialog: false, insideIgnored: false
    })).toBe(false)
    expect(shouldHandleConversationFindShortcut({
      active: false, hasTopOverlay: false, insideWorkspacePane: false, insideCodeOrTerminal: false, insideDialog: false, insideIgnored: false
    })).toBe(false)
  })
})
