import { expect, test } from 'vitest'
import {
  clearProjectViewState,
  createDefaultProjectViewState,
  patchProjectViewState,
  readProjectViewState
} from '../projects/project-view-state'

let sequence = 0
const sourceKey = (): string => `project-view-state-${++sequence}`

test('defaults match initial projects view state', () => {
  const state = createDefaultProjectViewState(123456)
  expect(state).toEqual({
    search: '',
    searchMode: 'content',
    contentCaseSensitive: false,
    contentRegex: false,
    contentSessionId: '',
    contentTimePreset: 'all',
    contentTimeAnchorMs: 123456,
    contentRoleFilter: 'all',
    contentSort: 'recent',
    searchCollection: null,
    filter: 'all',
    independentScope: 'current',
    mobileDetail: false,
    contentScrollTop: 0,
    searchCache: null
  })
})

test('persists and patches search state independently per engine source', () => {
  const first = sourceKey()
  const second = sourceKey()

  expect(readProjectViewState(first)).toBeNull()

  patchProjectViewState(first, {
    search: '测试',
    contentCaseSensitive: true,
    contentRegex: true,
    contentRoleFilter: 'assistant',
    contentTimePreset: '7d',
    contentTimeAnchorMs: 999,
    contentSort: 'matches',
    filter: 'pinned',
    contentScrollTop: 420
  })

  expect(readProjectViewState(second)).toBeNull()
  expect(readProjectViewState(first)).toMatchObject({
    search: '测试',
    contentCaseSensitive: true,
    contentRegex: true,
    contentRoleFilter: 'assistant',
    contentTimePreset: '7d',
    contentTimeAnchorMs: 999,
    contentSort: 'matches',
    filter: 'pinned',
    contentScrollTop: 420
  })

  patchProjectViewState(first, {
    searchCache: {
      key: 'k1',
      status: 'done',
      progress: { scannedSessions: 10, totalSessions: 183 },
      hits: [],
      hasMore: true,
      nextCursor: 'cursor-1',
      truncated: true,
      timedOut: false,
      incompleteSessions: 0,
      error: null,
      validationError: null
    }
  })

  expect(readProjectViewState(first)?.search).toBe('测试')
  expect(readProjectViewState(first)?.searchCache?.nextCursor).toBe('cursor-1')

  clearProjectViewState(first)
  expect(readProjectViewState(first)).toBeNull()
})
