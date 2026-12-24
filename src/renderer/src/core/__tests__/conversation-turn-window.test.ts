/** Pure catalog and window math. DOM measurement/navigation are covered by the
 * main session's Electron run; these tests keep large-catalog invariants fast. */
import { expect, test } from 'vitest'
import type { ChatMessage } from '../engine/useChat'
import type { DisplayHistoryTurn } from '../engine/display-history'
import { selectedConversationIds, sessionConversationCatalog, type SessionNavigationGroup } from '../../features/conversation/message-nav'
import {
  CONVERSATION_WINDOW_PINNED_TAIL,
  shouldWindowConversation,
  conversationWindowRange,
  conversationWindowRows,
  conversationWindowVisibleRows
} from '../../features/conversation/ConversationTurnWindow'

const message = (id: string): ChatMessage => ({ id, role: 'user', content: `full body ${id}`, thinking: '', tools: [], items: [], status: 'done', createdAt: 1 })
const groups: SessionNavigationGroup[] = ['new', 'live'].map((id, startIndex) => ({ id: `message:${id}`, startIndex, messages: [message(id)] }))
const index: DisplayHistoryTurn[] = Array.from({ length: 100 }, (_, i) => ({ userMessageId: `old-${i}`, preview: `preview ${i}` }))

test('catalog retains unloaded index rows without promoting preview to a body', () => {
  const catalog = sessionConversationCatalog(groups, index)
  expect(catalog).toHaveLength(102)
  expect(catalog[0]).toEqual({ id: 'message:old-0', userMessageId: 'old-0', preview: 'preview 0', group: undefined })
  expect(catalog.at(-2)?.group?.messages[0].content).toBe('full body new')
  expect(catalog.at(-1)?.group?.messages[0].content).toBe('full body live')
  expect(catalog.filter(entry => entry.group)).toHaveLength(2)
})

test('catalog preserves leading assistant and unowned peer groups for rendering and export', () => {
  const assistant = { ...message('opening'), role: 'assistant' as const, content: 'opening answer' }
  const peer = { ...message('peer'), role: 'assistant' as const, content: 'peer answer', collaborationOrigin: 'peer' }
  const catalog = sessionConversationCatalog([
    { id: 'message:opening', startIndex: 0, messages: [assistant] },
    { id: 'message:peer', startIndex: 1, messages: [peer] },
    ...groups
  ], index)
  expect(catalog.filter(entry => !entry.userMessageId).map(entry => entry.group?.messages[0].content)).toEqual(['opening answer', 'peer answer'])
  expect(catalog.filter(entry => !entry.userMessageId).every(entry => entry.group)).toBe(true)
  expect(selectedConversationIds(catalog, true, new Set())).toEqual(new Set(catalog.map(entry => entry.id)))
})

test('select all is all/except across the complete catalog, not just mounted bodies', () => {
  const catalog = sessionConversationCatalog(groups, index)
  const selected = selectedConversationIds(catalog, true, new Set(['message:old-7', 'message:live']))
  expect(selected.size).toBe(100)
  expect(selected.has('message:old-7')).toBe(false)
  expect(selected.has('message:live')).toBe(false)
  expect(selected.has('message:new')).toBe(true)
  expect(selectedConversationIds(catalog, false, selected)).toEqual(selected)
})

test('short catalogs window on loaded bodies, not previews or mirrored timeline text', () => {
  const items = Array.from({ length: 16 }, (_, index) => {
    const id = String(index), content = 'x'.repeat(1024)
    return { id, messages: [{ ...message(id), content, items: [{ kind: 'content' as const, text: content }] }] }
  })
  expect(shouldWindowConversation(items)).toBe(false)
  expect(shouldWindowConversation(items.map(({ id }) => ({ id, preview: 'x'.repeat(5000) })))).toBe(false)
  const messageWithThinking = { ...message('thinking'), thinking: 'x'.repeat(32768) }
  expect(shouldWindowConversation([...items, { id: 'more', messages: [messageWithThinking] }])).toBe(true)
  expect(shouldWindowConversation([...items, ...items])).toBe(true)
  expect(shouldWindowConversation([{ id: 'only', messages: [messageWithThinking, messageWithThinking] }])).toBe(false)
  expect(shouldWindowConversation(index.map(item => ({ id: item.userMessageId })))).toBe(true)
})

test('window uses measured heights and bounded overscan at every viewport', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `turn-${i}`)
  const heights = new Map([['turn-0', 900], ['turn-999', 1000]])
  const { rows, total } = conversationWindowRows(ids, heights, 100)
  expect(rows[0]).toEqual({ id: 'turn-0', index: 0, top: 0, height: 900 })
  expect(rows[1].top).toBe(900)
  expect(total).toBe(101_700)
  for (const top of [0, 900, 1000, 30_000, 60_000, total]) {
    const { start, end } = conversationWindowRange(rows, top, 600, 480, 24)
    expect(end - start).toBeLessThanOrEqual(24)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeLessThanOrEqual(rows.length)
    expect(end).toBeGreaterThan(start)
    if (top < total) expect(rows[Math.min(end - 1, rows.length - 1)].top + rows[Math.min(end - 1, rows.length - 1)].height).toBeGreaterThanOrEqual(top)
  }
})

test('tiny and empty catalogs never invent a window row', () => {
  expect(conversationWindowRows([], new Map())).toEqual({ rows: [], total: 0 })
  expect(conversationWindowRange([], 0, 600)).toEqual({ start: 0, end: 0 })
  expect(conversationWindowRange(conversationWindowRows(['only'], new Map()).rows, 1000, 600)).toEqual({ start: 0, end: 1 })
  expect(conversationWindowVisibleRows([], 0, 0, undefined, CONVERSATION_WINDOW_PINNED_TAIL)).toEqual([])
})

test('pinned tail keeps live streaming turns mounted while honoring bounded mount budget', () => {
  const ids = Array.from({ length: 120 }, (_, i) => `turn-${i}`)
  const { rows } = conversationWindowRows(ids, new Map(), 160)
  // User scrolled near the top while a live turn streams at the bottom.
  const { start, end } = conversationWindowRange(rows, 320, 600, 480, 24)
  const visible = conversationWindowVisibleRows(rows, start, end, ['turn-40'], CONVERSATION_WINDOW_PINNED_TAIL, 24)
  const visibleIds = new Set(visible.map(row => row.id))
  for (let i = 120 - CONVERSATION_WINDOW_PINNED_TAIL; i < 120; i++) {
    expect(visibleIds.has(`turn-${i}`)).toBe(true)
  }
  expect(visibleIds.has('turn-40')).toBe(true)
  // Window rows + pinned tail stay within 24 (+ 1 explicit extra target).
  expect(visible.length).toBeLessThanOrEqual(25)
  // Returned rows remain strictly ordered by index.
  for (let i = 1; i < visible.length; i++) {
    expect(visible[i].index).toBeGreaterThan(visible[i - 1].index)
  }
})

test('layout keeps a single hole per unread span, with the correct boundary on both sides of a jump', async () => {
  const { conversationLayout } = await import('../../features/conversation/message-nav')
  const { pickNextPrefetchTurnId } = await import('../../features/conversation/conversation-history-prefetch')
  const loaded = ['old-4', 'old-5', 'old-99'].map((id, startIndex) => ({ id: `message:${id}`, startIndex, messages: [message(id)] }))
  const catalog = sessionConversationCatalog(loaded, index)
  const rows = conversationLayout(catalog)
  expect(catalog).toHaveLength(100)
  expect(rows.map(row => row.catalogIndex)).toEqual([3, 4, 5, 98, 99])
  expect(rows.filter(row => row.gap)).toHaveLength(2)
  const pick = (direction: 'up' | 'down', i: number) => pickNextPrefetchTurnId(rows,
    { visibleStart: i, visibleEnd: i + 1, prefetchStart: i, prefetchEnd: i + 1, direction }, new Set(), new Set(), new Set())
  expect(pick('up', 0)).toBe('old-3')
  expect(pick('down', 0)).toBe('old-3')
  expect(pick('up', 3)).toBe('old-98')
  expect(pick('down', 3)).toBe('old-6')
  expect(shouldWindowConversation(rows)).toBe(true)
  expect(conversationLayout(sessionConversationCatalog([], index))).toHaveLength(1)
  expect(conversationLayout(sessionConversationCatalog(groups, []))).toHaveLength(2)
})
