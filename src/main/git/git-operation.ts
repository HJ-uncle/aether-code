import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import path from 'node:path'
import { assertAllowed } from '../fs/file-service'
import {
  activeCloneRepositoryLease,
  physicalRepositoryLock,
  recoverRepositoryLease,
  repositoryLeaseStatus,
  withRepositoryLease
} from './repository-lease'
import { createRepositoryProcessScope, type RepositoryProcessScope } from './repository-process'
import { backgroundUtilitySupervisor } from '../utility/supervisor'

interface Operation {
  lock?: string
  scope: RepositoryProcessScope
  assertOwned: () => void
}
const operations = new AsyncLocalStorage<Operation>()

/** Keep compound write actions (stage+commit, pull+push, multi-file discard)
 * serialized under one lightweight write lock. Read-only queries bypass locking
 * completely and inject GIT_OPTIONAL_LOCKS=0 so they never block or contend. */
export async function withMainGitOperation<T>(
  cwd: string,
  action: () => Promise<T>,
  read = false,
  prepareInit = false
): Promise<T> {
  const allowed = assertAllowed(cwd)
  // A previously selected workspace may be deleted while the panel remains
  // mounted. Read-only probes must reach their typed "workspace unavailable"
  // result instead of failing in realpath before the Git service runs.
  if (read && (!fs.existsSync(allowed) || !fs.statSync(allowed).isDirectory())) return action()

  if (read) {
    const existing = operations.getStore()
    if (existing) {
      existing.assertOwned()
      return action()
    }
    const baseScope = createRepositoryProcessScope()
    const readScope: RepositoryProcessScope = {
      audits: baseScope.audits,
      run(file, args, options) {
        const env = { ...options.env, GIT_OPTIONAL_LOCKS: '0' }
        // Offload high-frequency read-only Git queries (status/diff/log/blame/branches)
        // to the background utility process while retaining main-process allowlist & arg hardening.
        if (
          options.input === undefined &&
          !options.signal &&
          !options.beforeDispatch &&
          !options.onStderr
        ) {
          const delegated = backgroundUtilitySupervisor.execGitReadOnly(file, args, {
            cwd: options.cwd,
            env,
            timeoutMs: options.timeoutMs,
            maxBytes: options.maxBytes
          })
          if (delegated) return delegated
        }
        return baseScope.run(file, args, {
          ...options,
          env
        })
      },
      close: () => baseScope.close()
    }
    try {
      return await operations.run({ scope: readScope, assertOwned: () => {} }, action)
    } finally {
      await baseScope.close()
    }
  }

  const initializesDirectory = prepareInit && !fs.existsSync(path.join(allowed, '.git'))
  const lock = await physicalRepositoryLock(allowed, prepareInit)
  const current = operations.getStore()
  if (current?.lock === lock) {
    current.assertOwned()
    return action()
  }
  try {
    return await withRepositoryLease(
      lock,
      (scope, assertOwned) => operations.run({ lock, scope, assertOwned }, action),
      0,
      undefined,
      'write'
    )
  } catch (error) {
    if (initializesDirectory) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        executionDisposition: 'may_have_effects'
      })
    }
    throw error
  }
}

export function mainGitProcessScope(): RepositoryProcessScope {
  const current = operations.getStore()
  if (!current) throw new Error('Git command was dispatched without an operation scope')
  current.assertOwned()
  return current.scope
}

export async function mainGitLeaseStatus(cwd: string) {
  const safe = assertAllowed(cwd)
  return repositoryLeaseStatus((await activeCloneRepositoryLease(safe)) ?? (await physicalRepositoryLock(safe)))
}

export async function recoverMainGitLease(cwd: string, generation: string) {
  const safe = assertAllowed(cwd)
  return recoverRepositoryLease((await activeCloneRepositoryLease(safe)) ?? (await physicalRepositoryLock(safe)), generation)
}
