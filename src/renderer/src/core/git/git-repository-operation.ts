import type { GitResult } from '@shared/git-types'
import { createGitClient, type ScopedGitClient } from './git-client'
import { assertGitTarget, gitFailure, type GitTarget } from './git-target'

export interface GitRepositorySnapshot {
  readonly label: string
  readonly phase: 'running' | 'failed' | 'succeeded'
  readonly pending: 'run' | 'retry' | null
  readonly failure?: Readonly<GitResult>
  readonly actionError?: string
  readonly retryAllowed: boolean
}
export interface GitRepositoryOperation {
  readonly target: GitTarget
  getSnapshot(): GitRepositorySnapshot
  subscribe(listener: () => void): () => void
  start(): Promise<GitResult>
  retry(): Promise<GitResult>
}

/** Capture the target and command once; allow direct retry only when the
 * failure explicitly reports `executionDisposition === 'not_started'`. */
export function createRepositoryOperation(input: {
  target: GitTarget
  label: string
  run(client: ScopedGitClient): Promise<GitResult>
  assertCurrent?: () => void
  onSuccess?: () => void | Promise<void>
}): GitRepositoryOperation {
  const { target, label, run, assertCurrent, onSuccess } = input
  const client = createGitClient(target), listeners = new Set<() => void>()
  let started = false
  let state: GitRepositorySnapshot = Object.freeze({ label, phase: 'running', pending: null, retryAllowed: false })
  const current = (): void => { assertGitTarget(target); assertCurrent?.() }
  const update = (patch: Partial<GitRepositorySnapshot>): void => {
    const next = { ...state, ...patch }
    next.retryAllowed = next.phase === 'failed' && !next.pending && next.failure?.executionDisposition === 'not_started' && !next.actionError
    state = Object.freeze(next)
    for (const listener of listeners) { try { listener() } catch { /* Rendering cannot own the operation. */ } }
  }
  const execute = async (pending: 'run' | 'retry'): Promise<GitResult> => {
    update({ pending, actionError: undefined })
    let result: GitResult
    try {
      current(); result = await run(client); current()
      if (!result || typeof result !== 'object' || typeof result.success !== 'boolean')
        throw new Error('Git 返回了无效结果，请刷新仓库状态')
    }
    catch (error) { result = gitFailure(error) }
    if (result.success) {
      update({ phase: 'succeeded', failure: undefined })
      try { current(); await onSuccess?.() }
      catch (error) { update({ actionError: '操作已完成，刷新失败：' + (gitFailure(error).error || '') }) }
    } else update({ phase: 'failed', failure: Object.freeze(gitFailure(result)) })
    update({ pending: null })
    return result
  }
  const operation: GitRepositoryOperation = {
    target, getSnapshot: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    start: async () => {
      if (started) return gitFailure(undefined, '这项操作已经执行过，请刷新查看结果')
      started = true; return execute('run')
    },
    retry: async () => {
      if (!state.retryAllowed) return gitFailure(undefined, '尚未确认操作未开始，不能重复执行')
      return execute('retry')
    }
  }
  return Object.freeze(operation)
}

/** All current scoped Git methods return a Result. Clone argument values before
 * queueing so a retry never reads a later draft, selection, or mutable path list. */
export function captureGitCommand<K extends keyof ScopedGitClient>(method: K, ...args: Parameters<ScopedGitClient[K]>): (client: ScopedGitClient) => Promise<GitResult> {
  const captured = structuredClone(args)
  return client => {
    const run = client[method] as (...parameters: Parameters<ScopedGitClient[K]>) => Promise<GitResult>
    return run(...structuredClone(captured))
  }
}
