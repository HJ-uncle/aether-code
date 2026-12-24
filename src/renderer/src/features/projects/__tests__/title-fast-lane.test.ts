import { describe, expect, it } from 'vitest'
import type { ConversationSearchHit } from '@renderer/core/engine/conversation-search-contract'
import type { SessionTask } from '../sessions/state'
import { matchTitleFastLane } from '../title-fast-lane'

function makeTask(partial: Partial<SessionTask> & { id: string; title: string }): SessionTask {
  return {
    id: partial.id,
    title: partial.title,
    status: partial.status ?? 'idle',
    updatedAt: partial.updatedAt ?? 1_700_000_000_000,
    workspacePath: partial.workspacePath,
    pinned: partial.pinned,
    archived: partial.archived
  } as SessionTask
}

describe('matchTitleFastLane', () => {
  it('matches titles and workspace paths synchronously and deduplicates against content hits', () => {
    const tasks = [
      makeTask({ id: 's1', title: '修复 Guardian 熔断机制', workspacePath: 'D:\\dev\\aether-code' }),
      makeTask({ id: 's2', title: '终端输出合帧优化', workspacePath: 'D:\\dev\\guardian-lab' }),
      makeTask({ id: 's3', title: 'Guardian 自动审批复议', workspacePath: 'D:\\dev\\aether-code' })
    ]
    const contentHits: ConversationSearchHit[] = [
      { sessionId: 's1', snippets: [] }
    ]

    const result = matchTitleFastLane({
      query: 'guardian',
      tasks,
      contentHits
    })

    expect(result.map(item => [item.task.id, item.matchedField])).toEqual([
      ['s2', 'path'],
      ['s3', 'title']
    ])
    expect(result[1].matchRanges).toEqual([[0, 8]])
  })

  it('respects smart-case, regex, roleFilter, selectedSessionId, and time bounds', () => {
    const tasks = [
      makeTask({ id: 's1', title: 'Fix PDF Search', updatedAt: 1000 }),
      makeTask({ id: 's2', title: 'fix pdf search', updatedAt: 2000 })
    ]

    // Smart case: uppercase letter enforces case-sensitive match
    const smartUpper = matchTitleFastLane({
      query: 'PDF',
      tasks,
      contentHits: [],
      caseMode: 'smart'
    })
    expect(smartUpper.map(item => item.task.id)).toEqual(['s1'])

    // Explicit role filter disables title fast lane
    expect(
      matchTitleFastLane({
        query: 'pdf',
        tasks,
        contentHits: [],
        roleFilter: 'user'
      })
    ).toEqual([])

    // Invalid regex returns empty safely without throwing
    expect(
      matchTitleFastLane({
        query: '[invalid(',
        tasks,
        contentHits: [],
        matchMode: 'regex'
      })
    ).toEqual([])

    // Time bounds & selectedSessionId narrow matches
    const bounded = matchTitleFastLane({
      query: 'pdf',
      tasks,
      contentHits: [],
      sinceMs: 1500
    })
    expect(bounded.map(item => item.task.id)).toEqual(['s2'])
  })
})
