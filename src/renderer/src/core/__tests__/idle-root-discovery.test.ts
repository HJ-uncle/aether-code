import { describe, expect, test } from 'vitest'
import type { RootRun } from '@shared/root-run'
import { idleRootChanged, latestKnownRootRun } from '../engine/idle-root-discovery'

function makeRun(overrides: Partial<RootRun> = {}): RootRun {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    userMessageId: 'u-1',
    assistantMessageId: 'a-1',
    status: 'succeeded',
    version: 3,
    seq: 1,
    createdAt: 1000,
    updatedAt: 2000,
    pending: [],
    ...overrides
  }
}

describe('idle-root-discovery', () => {
  test('latestKnownRootRun finds the latest settled run when activeRunId is null', () => {
    const older = makeRun({ runId: 'run-1', createdAt: 1000, updatedAt: 1500, version: 2 })
    const latest = makeRun({ runId: 'run-2', createdAt: 2000, updatedAt: 2500, version: 4 })
    const otherSession = makeRun({ runId: 'run-3', sessionId: 'sess-2', createdAt: 9000 })

    const known = latestKnownRootRun('sess-1', [older, latest, otherSession], null)
    expect(known).toBe(latest)
    expect(idleRootChanged('sess-1', known, latest)).toBe(false)
  })

  test('idleRootChanged still detects a newer server-owned run after a settled run', () => {
    const settled = makeRun({ runId: 'run-1', createdAt: 1000, updatedAt: 1500, version: 2 })
    const incoming = makeRun({ runId: 'run-2', status: 'running', createdAt: 2000, updatedAt: 2000, version: 1 })

    const known = latestKnownRootRun('sess-1', [settled], null)
    expect(idleRootChanged('sess-1', known, incoming)).toBe(true)
  })

  test('latestKnownRootRun prefers activeRunId when present', () => {
    const active = makeRun({ runId: 'run-active', status: 'running', createdAt: 1000 })
    const other = makeRun({ runId: 'run-other', status: 'succeeded', createdAt: 5000 })

    expect(latestKnownRootRun('sess-1', [active, other], 'run-active')).toBe(active)
  })
})
