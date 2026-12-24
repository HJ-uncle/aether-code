import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_VISIBLE_RECORDS, goalRecords, loadRunChanges, resetGoalChangesCache, type ActivityScope } from '../GoalRecords'
import type { SubagentRun } from '@shared/subagent'
import type { EngineFileChange } from '@shared/ipc'

vi.mock('../../artifacts/FileChangeRow', () => ({}))
vi.mock('../../collaboration/SubagentCard', () => ({}))
vi.mock('../shared/SubagentToolHistory', () => ({}))
const requestOrThrowMock = vi.fn()
vi.mock('@renderer/core/engine/client', () => ({
  requestOrThrow: (...args: unknown[]) => requestOrThrowMock(...args)
}))
vi.mock('@renderer/core/engine/source', () => ({
  getEngineSource: () => 'local',
  getExpectedEngine: () => ({ source: 'local' })
}))
vi.mock('@renderer/core/engine/subagent-store', () => ({}))
vi.mock('../ToolActivity', () => ({ ToolActivity: () => null }))

beforeEach(() => {
  requestOrThrowMock.mockReset()
  resetGoalChangesCache()
})

it('links four record types without trusting unrelated sessions, runs or titles', () => {
  const scope = { sessionId: 's', runId: 'root', turnId: 'turn', tools: [
    { id: 'dispatch', name: 'subagent_start' }, { id: 'write', name: 'edit_file', state: 'done', planStepId: 'step' },
    { id: 'other', name: 'edit_file', planStepId: 'different' }
  ], messages: [ { content: 'confirmed', collaborationOrigin: { senderInvocationRunId: 'child' } },
    { content: 'not ours', planStepId: 'different' }, { content: 'unknown' } ] } as ActivityScope
  const child = { parentSessionId: 's', parentToolCallId: 'dispatch', runId: 'child', description: 'review', status: 'succeeded',
    planStepId: 'goal', toolCalls: [{ id: 'write', name: 'read_file', status: 'succeeded' }] } as SubagentRun
  const file = { id: 'a', runId: 'root', toolCallId: 'write', path: 'foo' } as EngineFileChange
  const records = goalRecords(new Set(['goal', 'step']), scope, [child, { ...child, parentSessionId: 'foreign', runId: 'bad' }], [file, file,
    { ...file, id: 'b', producerRunId: 'child', path: 'bar' }, { ...file, id: 'c', producerRunId: 'bad' },
    { ...file, id: 'd', toolCallId: 'other' }, { ...file, id: 'e', turnId: 'previous' }])
  expect(records).toEqual({ 子代理: ['review · 完成'], 工具调用: ['edit_file · 完成'],
    协作消息: ['confirmed'], 文件变更: ['写入 · foo', '写入 · bar'] })
})

it('deduplicates concurrent /changes requests across expanded goals and refreshes when forced', async () => {
  let resolveReq!: (value: unknown) => void
  requestOrThrowMock.mockImplementationOnce(() => new Promise(resolve => { resolveReq = resolve }))
  const p1 = loadRunChanges('s1', 'run1')
  const p2 = loadRunChanges('s1', 'run1')
  expect(requestOrThrowMock).toHaveBeenCalledTimes(1)
  resolveReq([
    { id: 'c1', sessionId: 's1', runId: 'run1', path: 'a.ts', kind: 'write', status: 'pending', createdAt: 1, truncated: false, oldContent: null, newContent: '' },
    { id: 'c2', sessionId: 's1', runId: 'other', path: 'b.ts', kind: 'write', status: 'pending', createdAt: 2, truncated: false, oldContent: null, newContent: '' }
  ])
  const [r1, r2] = await Promise.all([p1, p2])
  expect(r1).toHaveLength(1)
  expect(r2).toHaveLength(1)
  expect(r1[0].id).toBe('c1')

  // Subsequent read hits cache without another request (even across different runIds in the same session)
  const r3 = await loadRunChanges('s1', 'run1')
  const r3Other = await loadRunChanges('s1', 'other')
  expect(requestOrThrowMock).toHaveBeenCalledTimes(1)
  expect(r3).toHaveLength(1)
  expect(r3Other).toHaveLength(1)
  expect(r3Other[0].id).toBe('c2')

  // Forced refresh bypasses cache
  requestOrThrowMock.mockResolvedValueOnce([])
  const r4 = await loadRunChanges('s1', 'run1', true)
  expect(requestOrThrowMock).toHaveBeenCalledTimes(2)
  expect(r4).toHaveLength(0)
})

it('keeps default visible record count bounded', () => {
  expect(DEFAULT_VISIBLE_RECORDS).toBeGreaterThan(0)
  expect(DEFAULT_VISIBLE_RECORDS).toBeLessThanOrEqual(20)
})
