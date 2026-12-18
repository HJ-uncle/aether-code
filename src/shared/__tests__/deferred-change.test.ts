import { expect, it, vi } from 'vitest'
import type { EngineFileChange } from '../ipc'
import { resolveChangeContent, watchChangeContent } from '../../renderer/src/features/artifacts/deferred-change'
import { sessionFileChangeCode, sessionFileChangeStats } from '../../renderer/src/features/artifacts/file-change-presentation'
import { turnFileChangeSummaries } from '../../renderer/src/features/artifacts/turn-file-changes'
import { sessionArtifacts } from '../../renderer/src/features/sessions/state'

const row: EngineFileChange = { sessionId: 's', path: '/work/a.ts', id: 'op', createdAt: 1, kind: 'write', status: 'pending',
  oldContent: null, newContent: null, truncated: false, deferredContent: true }
const detail = { ...row, deferredContent: false, oldContent: 'before', newContent: '' }

it('does not infer file creation or zero lines from deferred placeholders', async () => {
  expect(sessionFileChangeCode(row)).toBe('M')
  expect(sessionFileChangeCode({ ...row, oldHash: 'missing' })).toBe('U')
  expect(sessionFileChangeStats(row)).toBeNull()
  const read = vi.fn(async () => detail)
  expect(await resolveChangeContent('s', detail, read)).toBe(detail)
  expect(read).not.toHaveBeenCalled()
  const restored = await resolveChangeContent('s', row, read)
  expect(read).toHaveBeenCalledExactlyOnceWith('s', 'op')
  expect(restored.newContent).toBe('')
  expect(sessionFileChangeStats(restored)).toMatchObject({ removed: 1, added: 0 })
})

it('keeps the original receipt for historical fallback without fetching while listing', () => {
  const messages = [{ tools: [{ state: 'done', change: row }] }] as Parameters<typeof sessionArtifacts>[0]
  expect(sessionArtifacts(messages, [], 's')[0]).toMatchObject({ content: null, deferredReceipt: row })
  expect(sessionArtifacts(messages, [], 'other')).toEqual([])
})

it('uses only ordered operation endpoints and preserves aggregate metadata', async () => {
  const first = { ...row, id: 'z', newHash: 'bridge' }
  const last = { ...detail, id: 'a', createdAt: 2, oldHash: 'bridge', newContent: 'after' }
  const [summary] = turnFileChangeSummaries('s', 'turn', [last, first])
  expect(summary.deferredContent).toBe(true)
  const read = vi.fn(async (_session: string, id: string) => id === 'z' ? { ...detail, id } : last)
  const projection = { ...summary, changeIds: ['z', 'middle', 'a'], requiresExplicitRevert: true }
  const restored = await resolveChangeContent('s', projection, read)
  expect(read.mock.calls).toEqual([['s', 'z'], ['s', 'a']])
  expect(restored).toEqual({ ...projection, oldContent: 'before', newContent: 'after', deferredContent: false })
})

it('rejects foreign, incomplete or mismatched details and allows retry after failure', async () => {
  const read = vi.fn(async () => detail)
  await expect(resolveChangeContent('other', row, read)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  for (const invalid of [row, { ...detail, sessionId: 'other' }, { ...detail, path: '/other' }, { ...detail, id: 'wrong' }]) {
    await expect(resolveChangeContent('s', row, async () => invalid)).rejects.toThrow()
  }
  read.mockRejectedValueOnce(new Error('offline'))
  const received = vi.fn()
  watchChangeContent('s', row, read, received)
  await vi.waitFor(() => expect(received).toHaveBeenCalledWith(undefined))
  watchChangeContent('s', row, read, received)
  await vi.waitFor(() => expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ oldContent: 'before' })))
})

it.each([true, false])('ignores late same-ID responses after switching session (failure: %s)', async fail => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const receive = vi.fn()
  const stop = watchChangeContent('s', row, async () => { await pending; if (fail) throw new Error(); return detail }, receive)
  stop()
  watchChangeContent('next', { ...row, sessionId: 'next' }, async () => ({ ...detail, sessionId: 'next' }), receive)
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'next' })))
  release()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(receive).toHaveBeenCalledTimes(1)
})
