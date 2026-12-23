import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createRepositoryProcessScope, isPidAlive, type RepositoryProcessScope } from './repository-process'

export type RepositoryExecutionDisposition = 'not_started' | 'may_have_effects'
export type RepositoryAccess = 'read' | 'write'

export interface RepositoryLeaseOwner {
  pid: number
  generation: string
  acquiredAt: string
  resource: string
  op?: string
}

export interface RepositoryLeaseState {
  busy: boolean
  recoverable: boolean
  generation?: string
  owner?: RepositoryLeaseOwner
  reason?: string
}

export interface RepositoryLease {
  owner: Readonly<RepositoryLeaseOwner>
  assertOwned(): void
  release(): void
}

// Store cross-process write locks in OS temp dir (shared key with ai-agent-engine)
// so user `.git/` directories stay completely clean.
const LOCK_DIR = path.join(os.tmpdir(), 'aether-git-locks')
const localHeld = new Map<string, RepositoryLeaseOwner>()
const localWaiters = new Map<string, Set<() => void>>()

function normalizeLockKey(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function repositoryLockPath(canonicalKey: string, prefix = 'repo'): string {
  const digest = createHash('sha256').update(normalizeLockKey(canonicalKey)).digest('hex')
  return path.join(LOCK_DIR, `${prefix}-${digest}.lock`)
}

export function repositoryFailureMetadata(error: unknown): {
  executionDisposition: RepositoryExecutionDisposition
  errorCode?: 'git-busy'
} {
  const value = error as { executionDisposition?: unknown; code?: unknown } | null
  return {
    executionDisposition: value?.executionDisposition === 'not_started' ? 'not_started' : 'may_have_effects',
    ...(value?.code === 'GIT_REPOSITORY_BUSY' ? { errorCode: 'git-busy' as const } : {})
  }
}

export function cloneDestinationLock(target: string): string {
  const parent = path.dirname(path.resolve(target))
  const canonicalParent = fs.existsSync(parent) ? fs.realpathSync(parent) : parent
  return repositoryLockPath(path.join(canonicalParent, path.basename(target)), 'clone')
}

export function prepareCloneDestinationLock(target: string): string {
  fs.mkdirSync(LOCK_DIR, { recursive: true })
  return cloneDestinationLock(target)
}

export async function activeCloneRepositoryLease(directory: string): Promise<string | undefined> {
  const lock = cloneDestinationLock(directory)
  return (await repositoryLeaseStatus(lock)).busy ? lock : undefined
}

export async function physicalRepositoryLock(directory: string, prepareInit = false): Promise<string> {
  const canonical = await fsp.realpath(path.resolve(directory))
  let current = canonical
  for (;;) {
    const marker = path.join(current, '.git')
    try {
      const stat = await fsp.lstat(marker)
      if (stat.isDirectory()) return repositoryLockPath(await fsp.realpath(marker))
      if (stat.isFile()) {
        const match = /^gitdir:\s*(.+)$/im.exec(await fsp.readFile(marker, 'utf8'))
        if (!match) throw new Error('Invalid .git pointer file')
        const gitDir = await fsp.realpath(path.resolve(current, match[1].trim()))
        const commonFile = path.join(gitDir, 'commondir')
        let commonDir = gitDir
        try {
          const commonRel = (await fsp.readFile(commonFile, 'utf8')).trim()
          if (commonRel) commonDir = await fsp.realpath(path.resolve(gitDir, commonRel))
        } catch { /* Standard repository without commondir pointer. */ }
        return repositoryLockPath(commonDir)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  if (prepareInit) return repositoryLockPath(path.join(canonical, '.git'))
  return repositoryLockPath(canonical, 'workspace')
}

function readOwner(file: string): RepositoryLeaseOwner | undefined {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || stat.size > 16 * 1024) return undefined
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RepositoryLeaseOwner>
    if (!parsed || typeof parsed !== 'object' || !Number.isSafeInteger(parsed.pid) || parsed.pid! <= 0 || typeof parsed.generation !== 'string') {
      return undefined
    }
    return parsed as RepositoryLeaseOwner
  } catch {
    return undefined
  }
}

function tryCleanStaleLock(file: string): boolean {
  const owner = readOwner(file)
  if (owner) {
    if (isPidAlive(owner.pid)) return false
    try { fs.unlinkSync(file) } catch { /* Another process already cleaned it. */ }
    return true
  }
  try {
    const stat = fs.lstatSync(file)
    if (Date.now() - stat.mtimeMs > 1_000) {
      fs.unlinkSync(file)
      return true
    }
  } catch { /* Already gone. */ }
  return false
}

export async function repositoryLeaseStatus(file: string): Promise<RepositoryLeaseState> {
  const owner = readOwner(file)
  if (!owner) {
    tryCleanStaleLock(file)
    return { busy: false, recoverable: false }
  }
  if (!isPidAlive(owner.pid)) {
    tryCleanStaleLock(file)
    return { busy: false, recoverable: false }
  }
  const detail = owner.op ? `仓库正在执行 ${owner.op}` : `仓库正被其他 Git 操作占用 (pid=${owner.pid})`
  return { busy: true, recoverable: false, generation: owner.generation, owner, reason: detail }
}

export async function recoverRepositoryLease(file: string, _expectedGeneration?: string): Promise<RepositoryLeaseState> {
  return repositoryLeaseStatus(file)
}

function createBusyError(file: string, state: RepositoryLeaseState): Error {
  const error = new Error(state.reason ? `Git repository is busy: ${state.reason}` : 'Git repository is busy. Retry after the current operation ends.')
  Object.assign(error, {
    code: 'GIT_REPOSITORY_BUSY',
    errorCode: 'git-busy',
    executionDisposition: 'not_started',
    leaseFile: file,
    leaseState: state
  })
  return error
}

function waitForRelease(file: string, ms: number): Promise<void> {
  return new Promise(resolve => {
    const set = localWaiters.get(file) ?? new Set<() => void>()
    const wake = () => {
      clearTimeout(timer)
      set.delete(wake)
      if (!set.size) localWaiters.delete(file)
      resolve()
    }
    const timer = setTimeout(wake, ms)
    set.add(wake)
    localWaiters.set(file, set)
  })
}

export async function acquireRepositoryLease(file: string, waitMs = 0, op?: string): Promise<RepositoryLease> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const deadline = Date.now() + Math.max(0, Math.min(waitMs, 30_000))
  const generation = randomUUID()
  const owner: RepositoryLeaseOwner = Object.freeze({
    pid: process.pid,
    generation,
    acquiredAt: new Date().toISOString(),
    resource: path.resolve(file),
    ...(op ? { op } : {})
  })

  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify(owner) + '\n', 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      localHeld.set(file, owner)
      let released = false
      const assertOwned = (): void => {
        if (released || localHeld.get(file)?.generation !== generation) {
          throw new Error('Git repository lock ownership changed')
        }
      }
      const release = (): void => {
        if (released) return
        released = true
        if (localHeld.get(file)?.generation === generation) localHeld.delete(file)
        try {
          if (readOwner(file)?.generation === generation) fs.unlinkSync(file)
        } catch { /* Already cleaned up. */ }
        localWaiters.get(file)?.forEach(wake => wake())
      }
      return { owner, assertOwned, release }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (tryCleanStaleLock(file)) continue
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw createBusyError(file, await repositoryLeaseStatus(file))
      await waitForRelease(file, Math.min(50, remaining))
    }
  }
}

/** Run a Git operation with lightweight write serialization.
 * Read-only operations bypass the lock completely and run directly. */
export async function withRepositoryLease<T>(
  file: string,
  action: (scope: RepositoryProcessScope, assertOwned: () => void) => Promise<T>,
  waitMs = 0,
  _bindingLease?: unknown,
  access: RepositoryAccess = 'write',
  op?: string
): Promise<T> {
  if (access === 'read') {
    const scope = createRepositoryProcessScope()
    try {
      return await action(scope, () => {})
    } finally {
      await scope.close()
    }
  }

  const lease = await acquireRepositoryLease(file, waitMs, op)
  const scope = createRepositoryProcessScope()
  try {
    return await action(scope, lease.assertOwned)
  } finally {
    await scope.close()
    lease.release()
  }
}
