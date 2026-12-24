import { describe, expect, it } from 'vitest'
import type { RootRun } from '@shared/root-run'
import { boundDisplayHistoryBodies, cacheDisplayHistory, checkDisplayHistory, mergeDisplayHistory, removeDisplayHistoryTurns } from '../display-history'

function run(index: number): RootRun {
  return {
    schemaVersion: 1,
    runId: `run-${index}`,
    sessionId: 'session',
    turnId: `turn-${index}`,
    userMessageId: `user-${index}`,
    assistantMessageId: `assistant-${index}`,
    version: 2,
    seq: index,
    status: 'succeeded',
    createdAt: index,
    updatedAt: index + 1,
    finishedAt: index + 1,
    pending: [],
  }
}

function page(index: number, limit = 1, anchorMessageId?: string) {
  const current = run(index)
  const turns = [
    { userMessageId: 'user-1', conversationId: 'turn-1', preview: 'first', createdAt: 1 },
    { userMessageId: 'user-2', conversationId: 'turn-2', preview: 'second', createdAt: 2 },
  ]
  const loaded = anchorMessageId ? [anchorMessageId] : [`user-${index}`]
  const messages = [
    { id: `user-${index}`, role: 'user', content: `prompt ${index}`, conversationId: current.turnId, metadata: { rootRunId: current.runId } },
    { id: current.assistantMessageId, role: 'assistant', content: `answer ${index}`, conversationId: current.turnId, metadata: { rootRunId: current.runId } },
  ]
  return checkDisplayHistory({
    schemaVersion: 1,
    grouping: 'root',
    turns,
    messages,
    loadedTurnIds: loaded,
    revision: 'revision-1',
    mutationRevision: 'mutation-1',
    backend: 'jsonl',
    completeness: 'complete',
    rootRuns: [current],
  }, anchorMessageId, limit)
}

describe('display history root-run metadata', () => {
  it('accepts a newest suffix from a byte-bounded initial page', () => {
    const turns = [1, 2, 3].map(index => ({ userMessageId: 'user-' + index, conversationId: 'turn-' + index, preview: 'turn ' + index }))
    const checked = checkDisplayHistory({
      schemaVersion: 1,
      turns,
      messages: [
        { id: 'user-2', role: 'user', content: 'prompt 2', conversationId: 'turn-2' },
        { id: 'assistant-2', role: 'assistant', content: 'answer 2', conversationId: 'turn-2' },
        { id: 'user-3', role: 'user', content: 'prompt 3', conversationId: 'turn-3' },
        { id: 'assistant-3', role: 'assistant', content: 'answer 3', conversationId: 'turn-3' },
      ],
      loadedTurnIds: ['user-2', 'user-3'],
      pageTruncated: true,
      revision: 'revision-1',
      mutationRevision: 'mutation-1',
      backend: 'jsonl',
      completeness: 'complete',
    }, undefined, 2)

    expect(checked.loadedTurnIds).toEqual(['user-2', 'user-3'])
    expect(checked.messages.map(message => message.id)).toEqual(['user-2', 'assistant-2', 'user-3', 'assistant-3'])
  })

  it('projects a paged turn with its durable run state', () => {
    const cached = cacheDisplayHistory('session', page(2), null)
    const messages = mergeDisplayHistory(cached, [], new Set())

    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ id: 'user-2', runId: 'run-2', conversationId: 'turn-2' })
    expect(messages[1]).toMatchObject({ id: 'assistant-2', runId: 'run-2', status: 'done' })
  })

  it('removes deleted turn bodies, rows and root runs from the optimistic cache', () => {
    const latest = cacheDisplayHistory('session', page(2), null)
    const cached = cacheDisplayHistory('session', page(1, 1, 'user-1'), latest)
    const removed = removeDisplayHistoryTurns(cached, new Set(['user-1', 'turn-1']))

    expect(removed.page.turns.map(item => item.userMessageId)).toEqual(['user-2'])
    expect(removed.page.loadedTurnIds).toEqual([])
    expect(removed.page.rootRuns?.map(item => item.runId)).toEqual(['run-2'])
    expect(removed.bodies.has('user-1')).toBe(false)
  })
  it('inherits an omitted navigation index only for the same validated revision', () => {
    const inherited = page(2)
    const compact: Record<string, unknown> = {
      schemaVersion: inherited.schemaVersion, grouping: inherited.grouping, messages: inherited.messages,
      loadedTurnIds: inherited.loadedTurnIds, revision: inherited.revision, mutationRevision: inherited.mutationRevision,
      backend: inherited.backend, completeness: inherited.completeness, turnsOmitted: true
    }
    const restored = checkDisplayHistory(compact, 'user-2', 1, inherited)

    expect(restored.turns).toEqual(inherited.turns)
    expect(() => checkDisplayHistory({ ...compact, revision: 'different' }, 'user-2', 1, inherited)).toThrow()
  })

  it('bounds body retention without trimming the full navigation catalog', () => {
    const turns = Array.from({ length: 120 }, (_, index) => ({
      userMessageId: `user-${index + 1}`, conversationId: `turn-${index + 1}`, preview: `turn ${index + 1}`
    }))
    let cached = cacheDisplayHistory('session', checkDisplayHistory({
      schemaVersion: 1, turns, messages: [
        { id: 'user-1', role: 'user', content: 'prompt', conversationId: 'turn-1' },
        { id: 'assistant-1', role: 'assistant', content: 'answer', conversationId: 'turn-1' }
      ], loadedTurnIds: ['user-1'], revision: 'revision-1', mutationRevision: 'mutation-1', backend: 'jsonl', completeness: 'complete'
    }, 'user-1', 1), null)
    for (let index = 2; index <= 120; index++) {
      cached = cacheDisplayHistory('session', checkDisplayHistory({
        schemaVersion: 1, turns, messages: [
          { id: `user-${index}`, role: 'user', content: 'prompt', conversationId: `turn-${index}` },
          { id: `assistant-${index}`, role: 'assistant', content: 'answer', conversationId: `turn-${index}` }
      ], loadedTurnIds: [`user-${index}`], revision: 'revision-1', mutationRevision: 'mutation-1', backend: 'jsonl', completeness: 'complete',
      rootRuns: [run(index)]
      }, `user-${index}`, 1), cached)
    }
    const bounded = boundDisplayHistoryBodies(cached, ['user-120'], 32)

    expect(bounded.page.turns).toHaveLength(120)
    expect(bounded.bodies.size).toBe(32)
    expect(bounded.bodies.has('user-120')).toBe(true)
    expect(bounded.bodies.has('user-1')).toBe(false)
    expect((bounded.page.rootRuns ?? []).every(run => bounded.bodies.has(run.userMessageId))).toBe(true)

    // A body cache can already be under its limit while an earlier
    // implementation still retained every merged root run in the page.
    const sparse = { ...cached, bodies: new Map([...cached.bodies].slice(-2)) }
    const sparseBounded = boundDisplayHistoryBodies(sparse, ['user-120'], 32)
    expect(sparseBounded.bodies.size).toBe(2)
    expect(sparseBounded.page.rootRuns?.map(item => item.userMessageId)).toEqual(['user-119', 'user-120'])
  })

  it('retains run metadata when a later request loads an older page', () => {
    const latest = cacheDisplayHistory('session', page(2), null)
    const older = cacheDisplayHistory('session', page(1, 1, 'user-1'), latest)

    expect(older.page.rootRuns?.map(item => item.runId)).toEqual(['run-2', 'run-1'])
    const messages = mergeDisplayHistory(older, [], new Set())
    expect(messages.map(item => item.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
    expect(messages.find(item => item.id === 'assistant-1')).toMatchObject({ runId: 'run-1', status: 'done' })
  })
})

it('bounds retained body bytes as well as count without evicting a protected reading position', () => {
  const first = cacheDisplayHistory('session', page(1, 1, 'user-1'))
  const both = cacheDisplayHistory('session', page(2), first)
  const bounded = boundDisplayHistoryBodies(both, ['user-1'], 96, 256)
  expect([...bounded.bodies.keys()]).toEqual(['user-1'])
  expect(bounded.page.rootRuns?.map(item => item.userMessageId)).toEqual(['user-1'])
  expect(both.bodies.size).toBe(2)
})
