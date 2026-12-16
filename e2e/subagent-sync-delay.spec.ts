// 覆盖延迟到达的活跃页、真实冲突的原子拒绝和重读恢复。
import { expect, test } from '@playwright/test'
import { createSubagentDiscovery, reduceSubagentDiscovery, restartSubagentDiscovery, subagentDiscoveryRead } from '../src/renderer/src/core/engine/subagent-discovery'

const scope = { tenantId: 't', parentSessionId: 'p' }
const item = { ...scope, rootSessionId: 'p', parentConversationId: 'c', parentMessageId: 'm', parentToolCallId: 'tool',
  childSessionId: 'child', modelId: 'model', runId: 'run', createdAt: 1, createdRevision: 1,
  revision: 4, runSeq: 3, status: 'running', deleted: false }
const page = { protocolVersion: 1, source: 'durable-lifecycle', generation: 'g', scope, mode: 'active',
  asOfRevision: 4, floorRevision: 0, activeCount: 1, includedCount: 1, scannedCount: 1, hasMore: false,
  membershipCompleteness: 'complete', nextCursor: null, items: [item] }
const initial = createSubagentDiscovery({ source: 1, expectedEngine: undefined, localEpoch: 1, parentSessionId: 'p' })
const current = reduceSubagentDiscovery(initial, subagentDiscoveryRead(initial), page, 1).state

test('过期活跃页不能覆盖较新的状态或触发身份冲突', () => {
  const older = { ...item, revision: 2, status: 'queued', childSessionId: 'old' }
  const restarted = restartSubagentDiscovery(current, '重新核对')
  const result = reduceSubagentDiscovery(restarted, subagentDiscoveryRead(restarted, 'active'),
    { ...page, asOfRevision: 2, items: [older] }, 2)
  expect(result.status).toBe('applied')
  expect(result.state.refs.get('run')?.ref).toEqual(item)
  expect(result.state.latestRevision).toBe(4)
})

test('身份或同序列状态冲突不推进游标，下一次合法变更可正常应用', () => {
  const input = subagentDiscoveryRead(current, 'changes')
  const change = { ...page, mode: 'changes', asOfRevision: 5, nextRevision: 5, activeCount: 0 }
  const done = { ...item, revision: 5, status: 'succeeded' }
  for (const ref of [done, { ...item, revision: 5, childSessionId: 'other' }]) {
    const result = reduceSubagentDiscovery(current, input, { ...change, items: [ref] }, 2)
    expect(result.reason).toBe('identity-or-version-conflict')
    expect(result.state).toBe(current)
    expect(subagentDiscoveryRead(result.state, 'changes').afterRevision).toBe(4)
  }
  const recovered = reduceSubagentDiscovery(current, input, { ...change, items: [{ ...done, runSeq: 4 }] }, 3)
  expect(recovered.state.refs.get('run')?.ref.status).toBe('succeeded')
})
