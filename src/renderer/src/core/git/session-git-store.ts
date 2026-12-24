import { createGitStore, type GitStore } from './git-store-instance'
import { captureSessionGitTarget } from './git-target'
import { getEngineSource } from '../engine/source'
import {
  gitRepositoryKey,
  isSharedGitWorkspace,
  matchesLegacyWorkGitDraftKey,
  normalizeGitWorkspaceKey,
  workGitDraftKey
} from './work-repository-selection'

interface Entry {
  store: GitStore
  users: number
  sessionId: string
  sessionCounts: Map<string, number>
  shared: boolean
  boundRoot: string
  boundSessionId: string
}
const stores = new Map<string, Entry>()
const MAX_IDLE_STORES = 16

function findEntry(store: GitStore): Entry | undefined {
  for (const value of stores.values()) {
    if (value.store === store) return value
  }
  return undefined
}

/** Tracks which sessions currently back /git/binding without affecting store retention or polling. */
export function bindSessionGitStore(store: GitStore, sessionId: string): () => void {
  const entry = findEntry(store)
  if (!entry || !sessionId) return () => {}
  entry.sessionId = sessionId
  entry.sessionCounts.set(sessionId, (entry.sessionCounts.get(sessionId) ?? 0) + 1)
  return () => {
    const count = (entry.sessionCounts.get(sessionId) ?? 0) - 1
    if (count > 0) {
      entry.sessionCounts.set(sessionId, count)
      return
    }
    entry.sessionCounts.delete(sessionId)
    if (entry.sessionId === sessionId && entry.sessionCounts.size > 0) {
      entry.sessionId = [...entry.sessionCounts.keys()][entry.sessionCounts.size - 1]
    }
  }
}

/**
 * Shared repository store for Work sessions pointing at the same workspace path.
 * Auth bindings (/git/binding) remain session-scoped via the active sessionId.
 */
export function sessionGitStoreFor(
  source: number,
  sessionId: string,
  cwd: string,
  repositoryPath = ''
): GitStore {
  const shared = isSharedGitWorkspace(cwd)
  const repoKey = gitRepositoryKey(cwd, repositoryPath, sessionId)
  const key = JSON.stringify([source, repoKey])
  const cached = stores.get(key)
  if (cached) {
    if (sessionId) cached.sessionId = sessionId
    stores.delete(key)
    stores.set(key, cached)
    return cached.store
  }
  const entry: Entry = {
    store: undefined as unknown as GitStore,
    users: 0,
    sessionId,
    sessionCounts: new Map(),
    shared,
    boundRoot: '',
    boundSessionId: ''
  }
  const store = createGitStore({
    initialCwd: repositoryPath ? `${cwd || '.'}/${repositoryPath}` : cwd || '.',
    draftKey: workGitDraftKey(cwd, repositoryPath, sessionId),
    legacyDraftMatch: shared
      ? (slotKey) => matchesLegacyWorkGitDraftKey(slotKey, cwd, repositoryPath)
      : undefined,
    identity: () => JSON.stringify([getEngineSource(), repoKey]),
    captureTarget: async () => {
      if (source !== getEngineSource()) throw new Error('Git 连接已变化，请在当前任务重试')
      const activeSessionId = entry.sessionId
      // The authenticated binding is authoritative; the saved directory is a
      // recovery hint and can differ from the engine's scratch workspace.
      const target = await captureSessionGitTarget(activeSessionId, repositoryPath)
      const normalizedRoot = normalizeGitWorkspaceKey(target.root)
      if (
        entry.shared &&
        entry.boundRoot &&
        activeSessionId !== entry.boundSessionId &&
        normalizedRoot !== entry.boundRoot
      ) {
        throw new Error('当前会话绑定的 Git 工作区与项目目录不一致，请重新打开面板')
      }
      entry.boundRoot = normalizedRoot
      entry.boundSessionId = activeSessionId
      return target
    }
  })
  entry.store = store
  stores.set(key, entry)
  return store
}

export function retainSessionGitStore(store: GitStore, sessionId?: string): () => void {
  const entry = findEntry(store)
  if (entry) entry.users += 1
  const releaseSession = sessionId ? bindSessionGitStore(store, sessionId) : null
  return () => {
    releaseSession?.()
    if (entry) entry.users -= 1
    if (entry?.users) return
    store.stopGitAutoFetch()
    const idle = [...stores].filter(([, value]) => {
      const state = value.store.getGitState()
      const operation = state.repositoryOperation?.getSnapshot()
      return (
        !value.users &&
        !state.operation &&
        !state.committing &&
        !operation?.pending &&
        operation?.phase !== 'running'
      )
    })
    for (const [key, value] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_STORES))) {
      value.store.disposeGitStore()
      stores.delete(key)
    }
  }
}
