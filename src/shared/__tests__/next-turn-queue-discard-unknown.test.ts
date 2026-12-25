/** Next-turn queue discard-unknown contract tests: state transitions, CAS/phase guards,
 * auto-unpause when empty, and resume unlock when pending entries remain. */
import { expect, test } from 'vitest'
import { NextTurnQueueError, type NextTurnQueueEnvelope, type NextTurnQueueScope, type NextTurnQueueState } from '../next-turn-queue'
import { applyNextTurnQueueMutation, emptyNextTurnQueue as createEmptyQueueState } from '../next-turn-queue-state'
import type { NextTurnQueueMutation } from '../next-turn-queue'

const applyQueueMutation = (state: NextTurnQueueState, operation: NextTurnQueueMutation) =>
  applyNextTurnQueueMutation(state, state.revision, operation)

const scope: NextTurnQueueScope = {
  source: { mode: 'embedded', endpoint: '', accountId: null },
  tenantId: 'tenant-1',
  namespace: { id: 'ns-1', generation: 'gen-1' },
  owner: 'work',
  taskId: 'task-1'
}

function makeEnvelope(text: string): NextTurnQueueEnvelope {
  return {
    draft: { text, revision: 1, mentions: [] },
    model: { kind: 'engine-default' },
    workspace: { kind: 'local-workspace', identity: 'ws-1' },
    security: { policy: 'engine-session' },
    resources: {
      skills: { kind: 'inherit' },
      mcpServers: { kind: 'inherit' },
      knowledgeBases: { kind: 'inherit' }
    },
    thinking: { kind: 'inherit' },
    memory: { kind: 'inherit' },
    agent: { primaryAgentId: null, collaborators: [] },
    attachments: []
  }
}

function makeRecoveryEnvelope(): NextTurnQueueEnvelope {
  return { ...makeEnvelope('continue'), recovery: { runId: 'run-1', attemptId: 'attempt-1', version: 1, turnId: 'turn-1' } }
}

function makeUnknownState(withSecondPending: boolean): NextTurnQueueState {
  let state = createEmptyQueueState(scope)
  state = applyQueueMutation(state, { kind: 'enqueue', id: 'e1', envelope: makeEnvelope('first'), at: 1000 })
  if (withSecondPending) {
    state = applyQueueMutation(state, { kind: 'enqueue', id: 'e2', envelope: makeEnvelope('second'), at: 1001 })
  }
  state = applyQueueMutation(state, {
    kind: 'claim',
    id: 'e1',
    entryRevision: 1,
    at: 1002,
    frozen: {
      requestKey: 'req-1',
      bodyDigest: 'a'.repeat(64),
      entryRevision: 1,
      wireBody: '{}',
      anchor: { runId: 'run-0', attemptId: 'att-0', version: 1 }
    }
  })
  state = applyQueueMutation(state, {
    kind: 'admission-unknown',
    id: 'e1',
    reason: '重试后仍未取得接纳回执；未继续发送',
    submittedAt: 1003,
    at: 1004
  })
  return state
}

test('discard-unknown removes an admission-unknown entry and auto-unpauses when queue becomes empty', () => {
  const before = makeUnknownState(false)
  expect(before.paused).toBe(true)
  expect(before.entries[0]?.phase).toBe('admission-unknown')

  const after = applyQueueMutation(before, { kind: 'discard-unknown', id: 'e1', entryRevision: 1, at: 2000 })
  expect(after.entries).toHaveLength(0)
  expect(after.removed).toEqual([{ id: 'e1', entryRevision: 1, removedAt: 2000 }])
  expect(after.paused).toBe(false)
  expect(after.pauseReason).toBeUndefined()
})

test('discard-unknown keeps queue paused when pending entries remain, and unlocks resume', () => {
  const before = makeUnknownState(true)
  expect(before.paused).toBe(true)
  expect(before.entries.map(e => `${e.id}:${e.phase}`)).toEqual(['e1:admission-unknown', 'e2:pending'])

  const afterDiscard = applyQueueMutation(before, { kind: 'discard-unknown', id: 'e1', entryRevision: 1, at: 2000 })
  expect(afterDiscard.entries.map(e => `${e.id}:${e.phase}`)).toEqual(['e2:pending'])
  expect(afterDiscard.paused).toBe(true)

  const afterResume = applyQueueMutation(afterDiscard, { kind: 'resume' })
  expect(afterResume.paused).toBe(false)
})

test('discard-unknown rejects pending entries and mismatched entryRevision', () => {
  const state = makeUnknownState(true)
  expect(() => applyQueueMutation(state, { kind: 'discard-unknown', id: 'e2', entryRevision: 1, at: 2000 }))
    .toThrow(NextTurnQueueError)
  expect(() => applyQueueMutation(state, { kind: 'discard-unknown', id: 'e1', entryRevision: 99, at: 2000 }))
    .toThrow(NextTurnQueueError)
})

test('recovery identities remain reusable after abandon and after a legacy tombstone', () => {
  const id = 'work-continue-recovery-1'
  const recovery = makeRecoveryEnvelope()
  let state = createEmptyQueueState(scope)

  state = applyQueueMutation(state, { kind: 'enqueue-recovery', id, envelope: recovery, at: 1000 })
  state = applyQueueMutation(state, { kind: 'abandon-recovery', id, entryRevision: 1, at: 1001 })
  expect(state.entries).toHaveLength(0)
  expect(state.removed).toHaveLength(0)

  state = applyQueueMutation(state, { kind: 'enqueue-recovery', id, envelope: recovery, at: 1002 })
  expect(state.entries[0]?.id).toBe(id)

  const legacy = { ...state, entries: [], removed: [{ id, entryRevision: 1, removedAt: 1003 }], revision: state.revision + 1 }
  const restored = applyQueueMutation(legacy, { kind: 'enqueue-recovery', id, envelope: recovery, at: 1004 })
  expect(restored.removed).toHaveLength(0)
  expect(restored.entries[0]?.id).toBe(id)
})

const acceptedReceipt = {
  runId: 'run-1',
  turnId: 'turn-1',
  userMessageId: 'user-1',
  assistantMessageId: 'assistant-1'
}

test('accepted clears entry reason and auto-unpauses when admission-unknown triggered the pause', () => {
  const before = makeUnknownState(true)
  expect(before.paused).toBe(true)
  expect(before.pauseReason).toBe('重试后仍未取得接纳回执；未继续发送')

  const after = applyQueueMutation(before, {
    kind: 'accepted',
    id: 'e1',
    receipt: acceptedReceipt,
    at: 2000
  })
  expect(after.entries[0]?.phase).toBe('accepted')
  expect('reason' in after.entries[0]!).toBe(false)
  expect(after.paused).toBe(false)
  expect(after.pauseReason).toBeUndefined()
})

test('accepted preserves manual user pause and failed-turn pause', () => {
  let state = makeUnknownState(true)
  state = applyQueueMutation(state, { kind: 'pause', reason: '用户暂停待发队列' })
  const after = applyQueueMutation(state, {
    kind: 'accepted',
    id: 'e1',
    receipt: acceptedReceipt,
    at: 2000
  })
  expect(after.entries[0]?.phase).toBe('accepted')
  expect('reason' in after.entries[0]!).toBe(false)
  expect(after.paused).toBe(true)
  expect(after.pauseReason).toBe('用户暂停待发队列')
})

test('accepted unpauses after recover-interrupted-submissions once receipt is confirmed', () => {
  let state = createEmptyQueueState(scope)
  state = applyQueueMutation(state, { kind: 'enqueue', id: 'e1', envelope: makeEnvelope('first'), at: 1000 })
  state = applyQueueMutation(state, { kind: 'enqueue', id: 'e2', envelope: makeEnvelope('second'), at: 1001 })
  state = applyQueueMutation(state, {
    kind: 'claim',
    id: 'e1',
    entryRevision: 1,
    at: 1002,
    frozen: {
      requestKey: 'req-1',
      bodyDigest: 'a'.repeat(64),
      entryRevision: 1,
      wireBody: '{}',
      anchor: { runId: 'run-0', attemptId: 'att-0', version: 1 }
    }
  })
  state = applyQueueMutation(state, { kind: 'recover-interrupted-submissions', at: 1005 })
  expect(state.paused).toBe(true)
  expect(state.pauseReason).toBe('Unconfirmed admission requires reconciliation')

  const after = applyQueueMutation(state, {
    kind: 'accepted',
    id: 'e1',
    receipt: acceptedReceipt,
    at: 2000
  })
  expect(after.paused).toBe(false)
  expect(after.pauseReason).toBeUndefined()
})

test('terminal succeeded self-heals legacy accepted entry still carrying admission-unknown pauseReason', () => {
  const before = makeUnknownState(true)
  const legacyAccepted: NextTurnQueueState = {
    ...before,
    entries: before.entries.map((entry, idx) =>
      idx === 0
        ? {
            ...entry,
            phase: 'accepted',
            receipt: acceptedReceipt
          }
        : entry
    )
  }
  const after = applyQueueMutation(legacyAccepted, {
    kind: 'terminal',
    id: 'e1',
    outcome: 'succeeded',
    at: 3000
  })
  expect(after.entries[0]?.phase).toBe('terminal')
  expect('reason' in after.entries[0]!).toBe(false)
  expect(after.paused).toBe(false)
  expect(after.pauseReason).toBeUndefined()
})

test('terminal failed still pauses remaining pending entries', () => {
  const before = makeUnknownState(true)
  const accepted = applyQueueMutation(before, {
    kind: 'accepted',
    id: 'e1',
    receipt: acceptedReceipt,
    at: 2000
  })
  expect(accepted.paused).toBe(false)

  const failed = applyQueueMutation(accepted, {
    kind: 'terminal',
    id: 'e1',
    outcome: 'failed',
    at: 3000
  })
  expect(failed.paused).toBe(true)
  expect(failed.pauseReason).toBe('上一轮执行失败，后续待发队列已自动暂停')
})
