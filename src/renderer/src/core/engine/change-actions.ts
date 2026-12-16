import type { EngineFileChange, EngineRequestInput } from '@shared/ipc'
import type { GitResult } from '@shared/git-types'
import { getEngineSource, subscribeEngineSource } from './source'

const keptBySession = new Map<string, Set<string>>()
const keepListeners = new Set<() => void>()
subscribeEngineSource(() => {
  keptBySession.clear()
  for (const listener of keepListeners) listener()
})

export function subscribeKeptChanges(listener: () => void): () => void {
  keepListeners.add(listener)
  return () => { keepListeners.delete(listener) }
}

export function isAcknowledgedKeep(sessionId: string, id: string): boolean {
  return keptBySession.get(sessionId)?.has(id) ?? false
}

type Request = <T>(input: EngineRequestInput) => Promise<T>

export function changeIdsOf(changes: EngineFileChange[]): string[] {
  return [...new Set(changes.flatMap(change => change.changeIds ?? [change.id]))]
}

export async function keepChanges(request: Request, sessionId: string, changes: EngineFileChange[]): Promise<void> {
  const ids = changeIdsOf(changes)
  if (!ids.length) return
  const source = getEngineSource()
  const result = await request<{ kept: number }>({ method: 'POST', path: '/changes/keep-many', body: { sessionId, ids } })
  if (result?.kept !== ids.length) throw new Error('部分改动未能保留，请刷新改动列表后重试')
  if (source !== getEngineSource()) return
  const kept = keptBySession.get(sessionId) ?? new Set<string>()
  for (const id of ids) kept.add(id)
  keptBySession.set(sessionId, kept)
  for (const listener of keepListeners) listener()
}

/** Staging is an explicit user action. A failed acknowledgement must not reset their index. */
export async function stageAndKeepChanges(
  stage: (paths: string[]) => Promise<GitResult>,
  request: Request,
  sessionId: string,
  changes: EngineFileChange[]
): Promise<boolean> {
  const result = await stage([...new Set(changes.map(change => change.path))])
  if (!result.success) throw new Error(result.error ?? 'git add 执行失败')
  const staged = new Set(result.stagedPaths ?? [])
  if (!staged.size) return false
  try {
    await keepChanges(request, sessionId, changes.filter(change => staged.has(change.path)))
  } catch (error) {
    throw new Error(`文件已暂存，但待确认状态保存失败。暂存内容已保留，请刷新后重试“保留”：${error instanceof Error ? error.message : String(error)}`)
  }
  return true
}
