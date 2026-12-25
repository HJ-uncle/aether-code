import { beforeEach, expect, it, vi } from 'vitest'
import { createGitStore } from '../git/git-store-instance'
import { createGitQueryLane } from '../git/git-query-lane'
import { gitStreamInvalidates } from '../git/store-live-sync'
import type { GitTarget } from '../git/git-target'

const client = vi.hoisted(() => ({
  supportsTrackedFastPath: () => false,
  gitStatus: vi.fn(), gitBranchInfo: vi.fn(), gitListStashes: vi.fn(), gitListTags: vi.fn(),
  gitBlame: vi.fn(), gitStageFiles: vi.fn()
}))
vi.mock('../git/git-client', () => ({ createGitClient: () => client }))
vi.mock('../engine/source', () => ({ getEngineSource: () => 1, sessionStorageKey: (key: string) => key }))
vi.mock('../engine/client', () => ({}))
vi.mock('../engine/stream-owner', () => ({ getStreamOwner: () => ({ sessionId: 'a' }) }))
vi.mock('../workspace/workspace-store', () => ({}))
vi.mock('../workspace/connection', () => ({ onWorkspaceConnectionChanged: () => () => {} }))
vi.mock('../git/git-target', async importOriginal => ({
  ...await importOriginal<typeof import('../git/git-target')>(),
  assertGitTarget: () => {},
  captureWorkspaceGitTarget: async (cwd: string) => ({ cwd, route: 'local' })
}))
const branchInfo = { branch: 'main', upstream: null, ahead: null, behind: null }
const snapshot = { success: true, isRepo: true, files: [], branchInfo, headOid: 'abc', stashCount: 0 }
const makeStore = (session = true) => createGitStore({ initialCwd: '/repo', identity: () => 'test',
  captureTarget: session ? async () => ({ route: 'session' }) as GitTarget : undefined })

beforeEach(() => {
  vi.resetAllMocks()
  client.gitStatus.mockResolvedValue(snapshot)
  client.gitBranchInfo.mockResolvedValue({ success: true, info: branchInfo })
  client.gitListStashes.mockResolvedValue({ success: true, stashes: [] })
})

it.each([true, false])('shares one snapshot and keeps unchanged references, session=%s', async session => {
  const store = makeStore(session)
  await Promise.all([store.refreshGit('/repo'), store.refreshGit('/repo')])
  expect(client.gitStatus).toHaveBeenCalledTimes(1)
  expect(client.gitBranchInfo).not.toHaveBeenCalled()
  expect(client.gitListStashes).not.toHaveBeenCalled()
  const before = store.getGitState()
  expect(before.status?.branch).toBe('main')
  await store.refreshGit('/repo', { background: true })
  expect(store.getGitState()).toBe(before)
  client.gitListTags.mockResolvedValue({ success: true, tags: ['v1'] })
  await Promise.all([store.loadTags(), store.loadTags()])
  expect(client.gitListTags).toHaveBeenCalledTimes(1)
})

it('uses tracked then complete status when the local client supports fast paint', async () => {
  const store = makeStore(false)
  const fast = vi.spyOn(client, 'supportsTrackedFastPath').mockReturnValue(true)
  try {
    await Promise.all([store.refreshGit('/repo'), store.refreshGit('/repo')])
    expect(client.gitStatus.mock.calls).toEqual([[{ mode: 'tracked' }], []])
    expect(store.getGitState().status?.branch).toBe('main')
  } finally { fast.mockRestore() }
})

it('falls back on legacy status, rechecks nonempty stashes and retains last good status on failure', async () => {
  const store = makeStore()
  client.gitStatus.mockResolvedValueOnce({ success: true, isRepo: true, files: [] })
  await store.refreshGit('/repo')
  expect(store.getGitState().status?.branch).toBe('main')
  client.gitStatus.mockResolvedValueOnce({ ...snapshot, stashCount: 1 })
  await store.refreshGit('/repo')
  expect(client.gitListStashes).toHaveBeenCalledTimes(2)
  const before = store.getGitState().status
  client.gitStatus.mockResolvedValueOnce({ success: false, error: 'unavailable' })
  await store.refreshGit('/repo')
  expect(store.getGitState().status).toBe(before)
  expect(store.getGitState().errorMessage).toBe('unavailable')
})

it('invalidates blame on same-branch HEAD movement and does not cache failure', async () => {
  const store = makeStore()
  await store.refreshGit('/repo')
  client.gitBlame.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true, lines: [] })
  await store.loadBlame('a')
  await store.loadBlame('a')
  expect(store.blameReady('a')).toBe(true)
  client.gitStatus.mockResolvedValueOnce({ ...snapshot, headOid: 'next' })
  await store.refreshGit('/repo', { background: true })
  expect(store.blameReady('a')).toBe(false)
})

it('prioritizes user queries, joins identical requests and separates invalidated generations', async () => {
  const lane = createGitQueryLane()
  const order: string[] = []
  const run = (name: string) => async () => { order.push(name); return name }
  const first = lane.schedule(run('active'), true)
  const low = lane.schedule(run('low'), true, 'low')
  const promoted = lane.schedule(run('promoted'), true, 'same')
  expect(lane.schedule(run('duplicate'), false, 'same')).toBe(promoted)
  lane.invalidate()
  const user = lane.schedule(run('user'), false, 'same')
  await Promise.all([first, low, promoted, user])
  expect(order).toEqual(['active', 'promoted', 'user', 'low'])
  await expect(lane.schedule(async () => { throw Error('failed') }, false, 'retry')).rejects.toThrow('failed')
  await expect(lane.schedule(run('retry'), false, 'retry')).resolves.toBe('retry')
})

it('serializes user writes without timers, then refreshes the final index', async () => {
  const store = makeStore(false)
  let active = 0
  let max = 0
  const order: string[] = []
  client.gitStageFiles.mockImplementation(async ([path]: string[]) => {
    order.push(path)
    max = Math.max(max, ++active)
    await Promise.resolve()
    active--
    return { success: true }
  })
  vi.useFakeTimers()
  try {
    const results = await Promise.all([store.stageFiles(['a']), store.stageFiles(['b'])])
    expect(results.every(r => r.success)).toBe(true)
    expect(order).toEqual(['a', 'b'])
    expect(max).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(store.getGitState().operation).toBe('')
    expect(store.getGitState().status?.branch).toBe('main')
  } finally { vi.useRealTimers() }
})

it('does not publish an old selection when a request resolves late', async () => {
  const store = makeStore()
  let finish!: (value: typeof snapshot) => void
  const pending = new Promise<typeof snapshot>(resolve => { finish = resolve })
  client.gitStatus.mockReturnValueOnce(pending)
  const old = store.refreshGit('/repo')
  await vi.waitFor(() => expect(client.gitStatus).toHaveBeenCalledOnce())
  const next = store.refreshGit('/other')
  finish({ ...snapshot, branchInfo: { ...branchInfo, branch: 'old' } })
  await Promise.all([old, next])
  expect(store.getGitState()).toMatchObject({ cwd: '/other', branch: 'main', loading: false })
})

it('ignores read-only and unrelated hints without dropping writes', () => {
  const hint = (name: string, sessionId = 'a') => gitStreamInvalidates({ type: 'payload', streamId: 'x',
    payload: { toolEnd: { name, sessionId } } }, id => id === 'a')
  expect(hint('read_file')).toBe(false)
  expect(hint('write_file', 'b')).toBe(false)
  expect(hint('write_file')).toBe(true)
  expect(hint('execute_cmd')).toBe(true)

  const sharedHint = (name: string, sessionId = 'a') => gitStreamInvalidates({ type: 'payload', streamId: 'x',
    payload: { toolEnd: { name, sessionId } } }, id => id === 'a' || id === 'b')
  expect(sharedHint('read_file', 'a')).toBe(false)
  expect(sharedHint('write_file', 'a')).toBe(true)
  expect(sharedHint('write_file', 'b')).toBe(false)
})
