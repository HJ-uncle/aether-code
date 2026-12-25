import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  bindSessionGitStore,
  retainSessionGitStore,
  sessionGitStoreFor
} from '../git/session-git-store'
import {
  getWorkGitRepository,
  gitRepositoryKey,
  matchesLegacyWorkGitDraftKey,
  setWorkGitRepository,
  subscribeWorkGitRepository,
  workGitDraftKey,
  workGitRepositoryKey
} from '../git/work-repository-selection'
import { getGitActivity, publishGitActivity } from '../git/git-activity'
import {
  createFileTreeScope,
  FILE_TREE_MEMORY_KEY,
  readFileTreeMemory,
  writeFileTreeMemory
} from '../workspace/file-tree-memory'

const engineState = vi.hoisted(() => ({ source: 1, storageKey: 'acct-a' }))
const captureSessionGitTarget = vi.hoisted(() => vi.fn())

vi.mock('../engine/source', () => ({
  getEngineSource: () => engineState.source,
  getEngineStorageKey: () => engineState.storageKey,
  subscribeEngineSource: () => () => {},
  sessionStorageKey: (base: string, source = engineState.storageKey) =>
    source ? `${base}:${encodeURIComponent(source)}` : base
}))

vi.mock('../git/git-client', () => ({
  createGitClient: () => ({}),
  gitAddSshKey: vi.fn()
}))

vi.mock('../workspace/workspace-store', () => ({
  getWorkspaceState: () => ({ root: null })
}))

vi.mock('../workspace/connection', () => ({
  onWorkspaceConnectionChanged: () => () => {},
  workspaceConnectionKey: () => 'local'
}))

vi.mock('../git/git-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/git-target')>()),
  captureSessionGitTarget
}))

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key: string) {
      return data.get(key) ?? null
    },
    key(index: number) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key: string) {
      data.delete(key)
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    }
  }
}

let storage: Storage

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  engineState.source = 1
  engineState.storageKey = 'acct-a'
  storage = createMemoryStorage()
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('window', {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  })
  captureSessionGitTarget.mockImplementation(async (sessionId: string, cwd: string) => ({
    source: engineState.source,
    expectedEngine: {},
    sessionId,
    root: 'D:\\dev\\ai-agent-engine',
    bindingEpoch: 'epoch-1',
    cwd: cwd || '.',
    route: 'session',
    key: `${sessionId}:${cwd}`
  }))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('shares one GitStore and commit draft across sessions in the same repository', async () => {
  const repoA = 'D:\\dev\\ai-agent-engine'
  const repoB = 'd:/dev/ai-agent-engine/'
  const storeA = sessionGitStoreFor(1, 'session-a', repoA, '')
  const storeB = sessionGitStoreFor(1, 'session-b', repoB, '')

  expect(storeB).toBe(storeA)
  expect(gitRepositoryKey(repoA, '', 'session-a')).toBe(gitRepositoryKey(repoB, '', 'session-b'))

  storeA.setCommitMessage('feat: shared draft')
  expect(storeB.getGitState().commitMessage).toBe('feat: shared draft')

  vi.advanceTimersByTime(450)
  const raw = storage.getItem('aether:gitCommitDrafts:acct-a')
  const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {}
  expect(parsed[workGitDraftKey(repoA, '', 'session-a')]).toBe('feat: shared draft')
  expect(parsed[workGitDraftKey(repoB, '', 'session-b')]).toBe('feat: shared draft')
})

it('keeps non-absolute workspaces isolated per session', () => {
  const storeA = sessionGitStoreFor(1, 'scratch-a', '.', '')
  const storeB = sessionGitStoreFor(1, 'scratch-b', '.', '')

  expect(storeA).not.toBe(storeB)
  storeA.setCommitMessage('only scratch-a')
  expect(storeB.getGitState().commitMessage).toBe('')
})

it('loads the most recent legacy per-session draft and cleans up legacy slots on save/clear', () => {
  const olderKey = 'aether:workGitDraft:old-session:D%3A%5Cdev%5Clegacy-repo::acct-a'
  const newerKey = 'aether:workGitDraft:new-session:d%3A%2Fdev%2Flegacy-repo%2F::acct-a'
  const otherRepoKey = 'aether:workGitDraft:other-session:D%3A%5Cdev%5Cother-repo::acct-a'
  const otherAccountKey = 'aether:workGitDraft:old-session:D%3A%5Cdev%5Clegacy-repo::acct-b'

  expect(matchesLegacyWorkGitDraftKey(olderKey, 'D:\\dev\\legacy-repo', '')).toBe(true)
  expect(matchesLegacyWorkGitDraftKey(newerKey, 'D:\\dev\\legacy-repo', '')).toBe(true)
  expect(matchesLegacyWorkGitDraftKey(otherRepoKey, 'D:\\dev\\legacy-repo', '')).toBe(false)
  expect(matchesLegacyWorkGitDraftKey(otherAccountKey, 'D:\\dev\\legacy-repo', '')).toBe(false)

  storage.setItem(
    'aether:gitCommitDrafts:acct-a',
    JSON.stringify({
      [olderKey]: 'older draft',
      [otherRepoKey]: 'other repo draft',
      [otherAccountKey]: 'other account draft',
      [newerKey]: 'newer draft'
    })
  )

  const store = sessionGitStoreFor(1, 'third-session', 'D:\\dev\\legacy-repo', '')
  expect(store.getGitState().commitMessage).toBe('newer draft')

  store.setCommitMessage('   ')
  vi.advanceTimersByTime(450)
  const parsed = JSON.parse(storage.getItem('aether:gitCommitDrafts:acct-a') ?? '{}') as Record<
    string,
    string
  >
  expect(parsed[olderKey]).toBeUndefined()
  expect(parsed[newerKey]).toBeUndefined()
  expect(parsed[workGitDraftKey('D:\\dev\\legacy-repo', '', 'third-session')]).toBeUndefined()
  expect(parsed[otherRepoKey]).toBe('other repo draft')
  expect(parsed[otherAccountKey]).toBe('other account draft')
})

it('uses the active sessionId for /git/binding and rejects cross-session root mismatches', async () => {
  const cwd = 'D:\\dev\\binding-check'
  captureSessionGitTarget.mockImplementation(async (sessionId: string, repoPath: string) => ({
    source: engineState.source,
    expectedEngine: {},
    sessionId,
    root: sessionId === 'mismatch-session' ? 'C:\\scratch\\other' : cwd,
    bindingEpoch: 'epoch-1',
    cwd: repoPath || '.',
    route: 'session',
    key: `${sessionId}:${repoPath}`
  }))

  const store = sessionGitStoreFor(1, 's1', cwd, '')
  const releasePanel = retainSessionGitStore(store, 's1')
  await store.captureTarget()
  expect(captureSessionGitTarget).toHaveBeenLastCalledWith('s1', '')

  const releaseStatus = bindSessionGitStore(store, 's2')
  await store.captureTarget()
  expect(captureSessionGitTarget).toHaveBeenLastCalledWith('s2', '')

  // Fallback to still-retained s1 when s2 unmounts
  releaseStatus()
  await store.captureTarget()
  expect(captureSessionGitTarget).toHaveBeenLastCalledWith('s1', '')

  // Reject a session whose authenticated root differs from the shared store's bound root
  const releaseMismatch = bindSessionGitStore(store, 'mismatch-session')
  await expect(store.captureTarget()).rejects.toThrow('不一致')
  releaseMismatch()
  releasePanel()
})

it('allows single-session root mismatch (e.g. symlink or recovery hint)', async () => {
  const cwd = 'D:\\link\\single-repo'
  captureSessionGitTarget.mockResolvedValue({
    source: 1,
    expectedEngine: {},
    sessionId: 'only-session',
    root: 'D:\\real\\single-repo',
    bindingEpoch: 'epoch-1',
    cwd: '.',
    route: 'session',
    key: 'only-session:.'
  })

  const store = sessionGitStoreFor(1, 'only-session', cwd, '')
  const target = await store.captureTarget()
  expect(target.root).toBe('D:\\real\\single-repo')
})

it('shares sub-repository selection per project and migrates/clears legacy keys', () => {
  const cwd = 'D:\\dev\\multi-repo'
  const legacyKey = 'aether:workGitRepository:old-session:d%3A%2Fdev%2Fmulti-repo%2F:acct-a'
  const otherKey = 'aether:workGitRepository:other-session:D%3A%5Cdev%5Cother:acct-a'
  storage.setItem(legacyKey, 'packages/app')
  storage.setItem(otherKey, 'services/api')

  expect(workGitRepositoryKey('s1', cwd)).toBe(workGitRepositoryKey('s2', 'd:/dev/multi-repo/'))
  expect(getWorkGitRepository('s2', cwd)).toBe('packages/app')

  const listener = vi.fn()
  const unsubscribe = subscribeWorkGitRepository(listener)
  setWorkGitRepository('s2', cwd, '')
  expect(listener).toHaveBeenCalledTimes(1)
  expect(getWorkGitRepository('s1', cwd)).toBe('')
  expect(storage.getItem(legacyKey)).toBeNull()
  expect(storage.getItem(otherKey)).toBe('services/api')

  setWorkGitRepository('s1', cwd, 'apps/web')
  expect(getWorkGitRepository('s2', 'd:/dev/multi-repo/')).toBe('apps/web')
  unsubscribe()

  // Non-absolute paths stay session-scoped
  setWorkGitRepository('scratch-1', '.', 'sub-a')
  expect(getWorkGitRepository('scratch-2', '.')).toBe('')
})

it('shares git activity by normalized workspace path and isolates non-absolute sessions', () => {
  publishGitActivity(
    'session-a',
    { label: 'Git · 3 个变更', detail: '当前分支 main', statusLabel: '+10  -2', updatedAt: 100 },
    'D:\\dev\\shared-activity'
  )
  expect(getGitActivity('session-b', 'd:/dev/shared-activity/')).toMatchObject({
    label: 'Git · 3 个变更',
    workspacePath: 'd:/dev/shared-activity'
  })
  expect(getGitActivity('session-b', 'D:\\dev\\other-activity')).toBeNull()

  publishGitActivity('session-b', null, 'd:/dev/shared-activity/')
  expect(getGitActivity('session-a', 'D:\\dev\\shared-activity')).toBeNull()

  publishGitActivity(
    'scratch-a',
    { label: 'Git · 1 个变更', detail: '.', statusLabel: '+1  -0', updatedAt: 200 },
    '.'
  )
  expect(getGitActivity('scratch-b', '.')).toBeNull()
  expect(getGitActivity('scratch-a', '.')?.label).toBe('Git · 1 个变更')
})

it('shares work file tree memory per normalized root and migrates legacy per-session entries', () => {
  const root = 'D:\\dev\\tree-repo'
  const oldKey = JSON.stringify(['work', 'acct-a', 'old-session', 'd:/dev/tree-repo'])
  const newKey = JSON.stringify(['work', 'acct-a', 'new-session', 'd:/dev/tree-repo'])
  storage.setItem(
    FILE_TREE_MEMORY_KEY,
    JSON.stringify({
      [oldKey]: { expanded: [root, `${root}\\old`], selection: [], cursorPath: null, activeFilePath: null, scrollTop: 10, scrollLeft: 0, filter: '' },
      [newKey]: { expanded: [root, `${root}\\src`], selection: [`${root}\\src\\a.ts`], cursorPath: null, activeFilePath: null, scrollTop: 80, scrollLeft: 0, filter: 'foo' }
    })
  )

  const scopeA = createFileTreeScope('work', 'acct-a', 'session-a', root)
  const scopeB = createFileTreeScope('work', 'acct-a', 'session-b', 'd:/dev/tree-repo/')
  expect(scopeA.key).toBe(scopeB.key)
  expect(readFileTreeMemory(scopeB, storage)).toMatchObject({
    expanded: [scopeB.root, `${root}\\src`],
    scrollTop: 80,
    filter: 'foo'
  })

  writeFileTreeMemory(scopeB, { filter: 'bar' }, storage)
  const saved = JSON.parse(storage.getItem(FILE_TREE_MEMORY_KEY) ?? '{}') as Record<string, unknown>
  expect(saved[oldKey]).toBeUndefined()
  expect(saved[newKey]).toBeUndefined()
  expect(readFileTreeMemory(scopeA, storage)).toMatchObject({
    expanded: [root, `${root}\\src`],
    scrollTop: 80,
    filter: 'bar'
  })

  // Connection workspaces retain the legacy key; relative task roots stay session-scoped.
  const connectionA = createFileTreeScope('code', 'acct-a', 'conn-a', root)
  const connectionB = createFileTreeScope('code', 'acct-a', 'conn-b', root)
  expect(connectionA.key).not.toBe(connectionB.key)
  const relA = createFileTreeScope('work', 'acct-a', 's-a', '.')
  const relB = createFileTreeScope('work', 'acct-a', 's-b', '.')
  expect(relA.key).not.toBe(relB.key)
})
