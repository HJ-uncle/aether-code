import { describe, expect, it } from 'vitest'
import {
  createSubagentDiscovery,
  reduceSubagentDiscovery,
  restartSubagentDiscovery,
  sameSubagentDiscoveryIdentity,
  type SubagentDiscoveryClientScope,
  type SubagentDiscoveryRef
} from '../subagent-discovery'

const testScope: SubagentDiscoveryClientScope = {
  source: 1,
  expectedEngine: undefined,
  parentSessionId: 'parent-1',
  rootSessionId: 'parent-1',
  parentConversationId: 'parent-1',
  localEpoch: 1
}

function makeRef(overrides: Partial<SubagentDiscoveryRef> = {}): SubagentDiscoveryRef {
  return {
    tenantId: 'default',
    runId: 'run-1',
    parentSessionId: 'parent-1',
    rootSessionId: 'parent-1',
    parentConversationId: 'parent-1',
    parentMessageId: 'msg-1',
    parentToolCallId: 'tool-1',
    childSessionId: 'child-1',
    modelId: '',
    createdAt: 1700000000000,
    revision: 1,
    createdRevision: 1,
    runSeq: 1,
    status: 'running',
    deleted: false,
    ...overrides
  }
}

describe('subagent discovery modelId mutation & restart recovery regression', () => {
  it('treats runtime modelId updates as mutable state rather than an identity conflict', () => {
    const initialRef = makeRef({ modelId: '', revision: 1, runSeq: 1, status: 'running' })
    const resolvedRef = makeRef({ modelId: 'gemini-4-neon', revision: 5, runSeq: 3, status: 'succeeded' })

    expect(sameSubagentDiscoveryIdentity(initialRef, resolvedRef)).toBe(true)

    // Still rejects true immutable identity mismatches (e.g. different childSessionId)
    expect(sameSubagentDiscoveryIdentity(initialRef, makeRef({ childSessionId: 'child-other' }))).toBe(false)

    const s0 = createSubagentDiscovery(testScope)
    const activeRaw = {
      protocolVersion: 1,
      source: 'durable-lifecycle',
      mode: 'active',
      generation: 'gen-1',
      scope: {
        tenantId: 'default',
        parentSessionId: 'parent-1',
        rootSessionId: 'parent-1',
        parentConversationId: 'parent-1'
      },
      asOfRevision: 2,
      floorRevision: 0,
      activeCount: 1,
      includedCount: 1,
      scannedCount: 1,
      hasMore: false,
      membershipCompleteness: 'complete',
      nextCursor: null,
      items: [initialRef]
    }
    const r1 = reduceSubagentDiscovery(
      s0,
      { scope: testScope, epoch: s0.epoch, mode: 'active' },
      activeRaw,
      1700000001000
    )
    expect(r1.status).toBe('applied')
    expect(r1.state.refs.get('run-1')?.ref.modelId).toBe('')

    const changesRaw = {
      protocolVersion: 1,
      source: 'durable-lifecycle',
      mode: 'changes',
      generation: 'gen-1',
      scope: {
        tenantId: 'default',
        parentSessionId: 'parent-1',
        rootSessionId: 'parent-1',
        parentConversationId: 'parent-1'
      },
      asOfRevision: 5,
      floorRevision: 0,
      nextRevision: 5,
      activeCount: 0,
      includedCount: 1,
      scannedCount: 1,
      hasMore: false,
      membershipCompleteness: 'complete',
      nextCursor: null,
      items: [resolvedRef]
    }
    const r2 = reduceSubagentDiscovery(
      r1.state,
      {
        scope: testScope,
        epoch: r1.state.epoch,
        generation: r1.state.generation,
        mode: 'changes',
        afterRevision: 2
      },
      changesRaw,
      1700000005000
    )
    expect(r2.status).toBe('applied')
    expect(r2.state.refs.get('run-1')?.ref.status).toBe('succeeded')
    expect(r2.state.refs.get('run-1')?.ref.modelId).toBe('gemini-4-neon')
  })

  it('clears stale unhydrated refs on restartSubagentDiscovery so future recovery never self-locks', () => {
    const s0 = createSubagentDiscovery(testScope)
    const r1 = reduceSubagentDiscovery(
      s0,
      { scope: testScope, epoch: s0.epoch, mode: 'active' },
      {
        protocolVersion: 1,
        source: 'durable-lifecycle',
        mode: 'active',
        generation: 'gen-1',
        scope: {
          tenantId: 'default',
          parentSessionId: 'parent-1',
          rootSessionId: 'parent-1',
          parentConversationId: 'parent-1'
        },
        asOfRevision: 3,
        floorRevision: 0,
        activeCount: 1,
        includedCount: 1,
        scannedCount: 1,
        hasMore: false,
        membershipCompleteness: 'complete',
        nextCursor: null,
        items: [makeRef({ runId: 'run-stale', modelId: 'old-model', revision: 2, createdRevision: 2 })]
      },
      1700000003000
    )
    expect(r1.status).toBe('applied')
    expect(r1.state.refs.has('run-stale')).toBe(true)

    const restarted = restartSubagentDiscovery(r1.state, 'identity-or-version-conflict')
    expect(restarted.epoch).toBe(r1.state.epoch + 1)
    expect(restarted.refs.size).toBe(0)
    expect(restarted.nextMode).toBe('active')
  })
})
