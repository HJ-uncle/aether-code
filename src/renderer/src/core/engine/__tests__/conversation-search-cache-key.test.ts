import { expect, test } from 'vitest'
import { buildConversationSearchCacheKey } from '../useConversationSearch'

test('cache key ignores sessionIds order and duplicates and query outer whitespace', () => {
  const first = buildConversationSearchCacheKey('  测试  ', {
    matchMode: 'literal',
    caseMode: 'smart',
    roles: ['assistant', 'user', 'assistant'],
    sort: 'recent',
    sessionIds: ['s-2', 's-1', 's-2']
  })
  const second = buildConversationSearchCacheKey('测试', {
    matchMode: 'literal',
    caseMode: 'smart',
    roles: ['user', 'assistant'],
    sort: 'recent',
    sessionIds: ['s-1', 's-2']
  })
  expect(first).toBe(second)
})

test('cache key changes when query, mode, filters, sort, or scope set change', () => {
  const base = buildConversationSearchCacheKey('测试', {
    matchMode: 'literal',
    caseMode: 'smart',
    roles: ['user'],
    sinceMs: 1000,
    sort: 'recent',
    sessionIds: ['s-1', 's-2']
  })

  expect(buildConversationSearchCacheKey('测试2', {
    matchMode: 'literal', caseMode: 'smart', roles: ['user'], sinceMs: 1000, sort: 'recent', sessionIds: ['s-1', 's-2']
  })).not.toBe(base)
  expect(buildConversationSearchCacheKey('测试', {
    matchMode: 'regex', caseMode: 'smart', roles: ['user'], sinceMs: 1000, sort: 'recent', sessionIds: ['s-1', 's-2']
  })).not.toBe(base)
  expect(buildConversationSearchCacheKey('测试', {
    matchMode: 'literal', caseMode: 'sensitive', roles: ['user'], sinceMs: 1000, sort: 'recent', sessionIds: ['s-1', 's-2']
  })).not.toBe(base)
  expect(buildConversationSearchCacheKey('测试', {
    matchMode: 'literal', caseMode: 'smart', roles: ['assistant'], sinceMs: 1000, sort: 'recent', sessionIds: ['s-1', 's-2']
  })).not.toBe(base)
  expect(buildConversationSearchCacheKey('测试', {
    matchMode: 'literal', caseMode: 'smart', roles: ['user'], sinceMs: 2000, sort: 'recent', sessionIds: ['s-1', 's-2']
  })).not.toBe(base)
  expect(buildConversationSearchCacheKey('测试', {
    matchMode: 'literal', caseMode: 'smart', roles: ['user'], sinceMs: 1000, sort: 'matches', sessionIds: ['s-1', 's-2']
  })).not.toBe(base)
  expect(buildConversationSearchCacheKey('测试', {
    matchMode: 'literal', caseMode: 'smart', roles: ['user'], sinceMs: 1000, sort: 'recent', sessionIds: ['s-1', 's-3']
  })).not.toBe(base)
})
