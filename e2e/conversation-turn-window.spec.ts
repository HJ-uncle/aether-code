/** Pure catalog and window math. DOM measurement/navigation are covered by the
 * main session's Electron run; these tests keep large-catalog invariants fast. */
import { expect, test } from '@playwright/test'
import type { ChatMessage } from '../src/renderer/src/core/engine/useChat'
import type { DisplayHistoryTurn } from '../src/renderer/src/core/engine/display-history'
import { selectedConversationIds, sessionConversationCatalog, type SessionNavigationGroup } from '../src/renderer/src/features/conversation/message-nav'
import { conversationWindowRange, conversationWindowRows } from '../src/renderer/src/features/conversation/ConversationTurnWindow'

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
})
