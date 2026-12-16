/**
 * Pure-function tests for `search_history` source & pagination summaries
 * and process-list activity grouping boundaries. No Electron/engine needed.
 */
import { expect, test } from '@playwright/test'
import { historySearchArgsSummary, historySearchSummary } from '../src/renderer/src/features/conversation/shared/history-search-summary'
import { sessionActivityGroups } from '../src/renderer/src/features/conversation/activity-groups'

test('formats streaming arguments safely without exposing partial JSON', () => {
  expect(historySearchArgsSummary('')).toBe('')
  expect(historySearchArgsSummary('{"messageId":"tool-result:abc')).toBe('')
  expect(historySearchArgsSummary(JSON.stringify({ query: 'settlement reference' }))).toBe('"settlement reference"')
  expect(historySearchArgsSummary(JSON.stringify({ query: 'settlement reference', offset: 10 }))).toBe('"settlement reference" · 第 11 条起')
  expect(historySearchArgsSummary(JSON.stringify({ messageId: 'tool-result:11111111-2222-3333-4444-555555555555:HlofF0Hd', contentOffset: 16000 })))
    .toBe('历史消息 · …HlofF0Hd · 从 16,000 字起')
  expect(historySearchArgsSummary(JSON.stringify({ messageId: 'old-write', toolArguments: true, contentOffset: 8000 })))
    .toBe('原始参数 · old-write · 从 8,000 字起')
  expect(historySearchArgsSummary(JSON.stringify({ messageId: 'layout-image', imageIndex: 1 })))
    .toBe('原图 #1 · layout-image')
  expect(historySearchArgsSummary(JSON.stringify({ messageIds: ['id-1', 'id-2', 'id-1', 'id-3'] })))
    .toBe('3 条历史消息')
  expect(historySearchArgsSummary(JSON.stringify({ messageIds: ['id-1', 'id-2'] }), true))
    .toBe('2 条历史消息\n- id-1\n- id-2')
})

test('formats settled single-message source, char ranges, toolArguments, imageIndex, and legacy receipts', () => {
  const firstPage = historySearchSummary({
    args: JSON.stringify({ messageId: 'tool-result:turn-1:HlofF0Hd' }),
    result: JSON.stringify({
      messages: [{
        messageId: 'tool-result:turn-1:HlofF0Hd',
        role: 'tool',
        toolName: 'execute_cmd',
        content: 'x'.repeat(16_000),
        contentOffset: 0,
        contentChars: 20_000,
        nextContentOffset: 16_000,
      }],
    }),
  })
  expect(firstPage).toBe('执行命令结果 · …HlofF0Hd · 0–16,000 / 20,000 字')

  const tailPage = historySearchSummary({
    args: JSON.stringify({ messageId: 'tool-result:turn-1:HlofF0Hd', contentOffset: 16_000 }),
    result: JSON.stringify({
      messages: [{
        messageId: 'tool-result:turn-1:HlofF0Hd',
        role: 'tool',
        toolName: 'execute_cmd',
        content: 'x'.repeat(4_000),
        contentOffset: 16_000,
        contentChars: 20_000,
        nextContentOffset: null,
      }],
    }),
  })
  expect(tailPage).toBe('执行命令结果 · …HlofF0Hd · 16,000–20,000 / 20,000 字（尾页）')

  const completeSingle = historySearchSummary({
    args: JSON.stringify({ messageId: 'msg-short' }),
    result: JSON.stringify({
      messages: [{
        messageId: 'msg-short',
        role: 'tool',
        toolName: 'subagent_wait',
        content: 'done',
        contentOffset: 0,
        contentChars: 4,
        nextContentOffset: null,
      }],
    }),
  })
  expect(completeSingle).toBe('等待子代理结果 · msg-short · 共 4 字')

  const rawArgs = historySearchSummary({
    args: JSON.stringify({ messageId: 'old-write', toolArguments: true, contentOffset: 0 }),
    result: JSON.stringify({
      messages: [{
        messageId: 'old-write',
        role: 'assistant',
        toolName: 'write_file',
        contentSource: 'tool_arguments',
        content: '{'.repeat(8_000),
        contentOffset: 0,
        contentChars: 14_200,
        nextContentOffset: 8_000,
      }],
    }),
  })
  expect(rawArgs).toBe('写入文件原始参数 · old-write · 0–8,000 / 14,200 字')

  const image = historySearchSummary({
    args: JSON.stringify({ messageId: 'layout-img', imageIndex: 0 }),
    result: JSON.stringify({
      messages: [{ messageId: 'layout-img', role: 'user', content: 'caption', contentOffset: 0, contentChars: 7, nextContentOffset: null }],
      filename: 'archive-layout-img-0.png',
    }),
  })
  expect(image).toBe('用户消息原图 #0 · layout-img')

  // Legacy receipts without `toolName` fall back gracefully to role label.
  const legacy = historySearchSummary({
    args: JSON.stringify({ messageId: 'tool-result:legacy:abc123' }),
    result: JSON.stringify({
      messages: [{
        messageId: 'tool-result:legacy:abc123',
        role: 'tool',
        content: 'a'.repeat(2_000),
        contentOffset: 0,
        contentChars: 5_000,
        nextContentOffset: 2_000,
      }],
    }),
  })
  expect(legacy).toBe('工具结果 · …abc123 · 0–2,000 / 5,000 字')
})

test('formats batch messageIds and query results with full hover detail', () => {
  const batchTool = {
    args: JSON.stringify({ messageIds: ['m1', 'm2', 'm3', 'm-missing'] }),
    result: JSON.stringify({
      messages: [
        { messageId: 'm1', role: 'tool', toolName: 'execute_cmd', content: 'a'.repeat(1_200), contentOffset: 0, contentChars: 1_200, nextContentOffset: null },
        { messageId: 'm2', role: 'tool', toolName: 'subagent_wait', content: 'b'.repeat(3_000), contentOffset: 0, contentChars: 5_000, nextContentOffset: 3_000 },
        { messageId: 'm3', role: 'user', content: 'c'.repeat(500), contentOffset: 0, contentChars: 500, nextContentOffset: null },
      ],
      missingMessageIds: ['m-missing'],
      totalMatches: 3,
    }),
  }
  expect(historySearchSummary(batchTool)).toBe('3 条历史（执行命令结果、等待子代理结果等） · 共 4,700 字 · 含待续页 · 缺失 1 条')
  const detail = historySearchSummary(batchTool, true)
  expect(detail).toContain('- 执行命令结果 [m1] · 共 1,200 字')
  expect(detail).toContain('- 等待子代理结果 [m2] · 0–3,000 / 5,000 字（下一页 3,000）')
  expect(detail).toContain('未命中：m-missing')

  const querySummary = historySearchSummary({
    args: JSON.stringify({ query: 'amber-7319' }),
    result: JSON.stringify({
      messages: [{ messageId: 'early-1', role: 'user', content: 'amber-7319', contentOffset: 0, contentChars: 10, nextContentOffset: null }],
      totalMatches: 3,
    }),
  })
  expect(querySummary).toBe('"amber-7319" · 命中 3 条')
})

test('keeps distinct pagination calls ungrouped while collapsing identical duplicate calls', () => {
  const page1 = {
    id: 't1',
    name: 'search_history',
    args: JSON.stringify({ messageId: 'tool-result:1:HlofF0Hd', contentOffset: 0 }),
    state: 'done' as const,
    result: JSON.stringify({ messages: [{ messageId: 'tool-result:1:HlofF0Hd', role: 'tool', toolName: 'execute_cmd', content: 'a'.repeat(100), contentOffset: 0, contentChars: 200, nextContentOffset: 100 }] }),
  }
  const page1Dup = { ...page1, id: 't2' }
  const page2 = {
    ...page1,
    id: 't3',
    args: JSON.stringify({ messageId: 'tool-result:1:HlofF0Hd', contentOffset: 100 }),
    result: JSON.stringify({ messages: [{ messageId: 'tool-result:1:HlofF0Hd', role: 'tool', toolName: 'execute_cmd', content: 'b'.repeat(100), contentOffset: 100, contentChars: 200, nextContentOffset: null }] }),
  }

  const groups = sessionActivityGroups([page1, page1Dup, page2])
  expect(groups).toHaveLength(2)
  expect(groups[0].map(t => t.id)).toEqual(['t1', 't2'])
  expect(groups[1].map(t => t.id)).toEqual(['t3'])
})
