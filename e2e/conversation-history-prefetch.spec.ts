/**
 * 纯函数测试：历史会话视口预加载调度与 peer 来源过滤。
 * 覆盖：
 * - computePrefetchRange 方向性预加载窗口（向上/向下/静止）
 * - pickNextPrefetchTurnId 优先级（可见区 > 滚动方向 > 反方向）、去重与失败隔离
 * - sessionConversationCatalog / sessionGroupedDisplayTurns / sessionNavigationTurns 对 peer 来源的过滤与防误删
 */
import { test, expect } from '@playwright/test'
import {
  computePrefetchRange,
  pickNextPrefetchTurnId,
  type PrefetchCatalogEntry
} from '../src/renderer/src/features/conversation/conversation-history-prefetch'
import {
  sessionConversationCatalog,
  sessionGroupedDisplayTurns,
  sessionNavigationTurns
} from '../src/renderer/src/features/conversation/message-nav'
import type { DisplayHistoryTurn } from '../src/renderer/src/core/engine/display-history'

test.describe('conversation-history-prefetch', () => {
  test('computePrefetchRange 按滚动方向扩展预加载窗口', () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({ top: index * 100, height: 100 }))
    const up = computePrefetchRange(rows, 2000, 500, 'up')
    const down = computePrefetchRange(rows, 2000, 500, 'down')

    expect(up.visibleStart).toBe(20)
    expect(up.visibleEnd).toBeGreaterThanOrEqual(25)
    // 向上滚动时，上方预加载比向下滚动更远，下方缓冲更短
    expect(up.prefetchStart).toBeLessThan(down.prefetchStart)
    expect(down.prefetchEnd).toBeGreaterThan(up.prefetchEnd)
  })

  test('pickNextPrefetchTurnId 按可见区优先、跳过已加载/在途/失败条目', () => {
    const catalog: PrefetchCatalogEntry[] = Array.from({ length: 10 }, (_, index) => ({
      userMessageId: `m${index}`,
      loaded: index === 5
    }))
    const range = { visibleStart: 4, visibleEnd: 6, prefetchStart: 1, prefetchEnd: 8, direction: 'up' as const }

    // P1: 可见区未加载的 m4 优先
    expect(pickNextPrefetchTurnId(catalog, range, new Set(['m5']), new Set(), new Set())).toBe('m4')
    // m4 在途后，P2: 向上滚动优先加载紧邻可见区上沿的 m3
    expect(pickNextPrefetchTurnId(catalog, range, new Set(['m5']), new Set(['m4']), new Set())).toBe('m3')
    // m3 失败后自动跳过，加载 m2，不会陷入 m3 死循环
    expect(pickNextPrefetchTurnId(catalog, range, new Set(['m5']), new Set(['m4']), new Set(['m3']))).toBe('m2')
  })

  test('message-nav 过滤已确认的 peer 来源且不误删用户消息', () => {
    const index: DisplayHistoryTurn[] = [
      { userMessageId: 'u1', preview: '真实提问 1', origin: 'human' },
      { userMessageId: 'p1', preview: '[对等 Agent 消息]\n{"sender":"child:1"}', origin: 'peer' },
      { userMessageId: 'u2', preview: '[对等 Agent 消息] 这是用户自己发的文本' }
    ]
    const catalog = sessionConversationCatalog([], index)
    expect(catalog.map(entry => entry.userMessageId)).toEqual(['u1', 'u2'])

    const groups = [
      {
        id: 'message:u1',
        startIndex: 0,
        messages: [
          {
            id: 'u1',
            role: 'user' as const,
            content: '真实提问 1',
            thinking: '',
            tools: [],
            items: [],
            status: 'done' as const,
            createdAt: 1
          },
          {
            id: 'p_attached',
            role: 'user' as const,
            content: '内部协作投递',
            thinking: '',
            tools: [],
            items: [],
            status: 'done' as const,
            createdAt: 2,
            collaborationOrigin: { kind: 'peer' as const, participantId: 'child:1', body: '内部协作投递' }
          }
        ]
      }
    ]
    const grouped = sessionGroupedDisplayTurns(
      groups,
      [
        { userMessageId: 'u1', preview: '真实提问 1' },
        { userMessageId: 'p_attached', preview: '内部协作投递' }
      ],
      ['u1', 'p_attached']
    )
    expect(grouped?.map(turn => turn.userMessageId)).toEqual(['u1'])

    const navTurns = sessionNavigationTurns(groups, grouped, ['u1', 'p_attached'])
    expect(navTurns.map(turn => turn.message.id)).toEqual(['u1'])
  })
})
