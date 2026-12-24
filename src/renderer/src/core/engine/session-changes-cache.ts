import type { EngineFileChange } from '@shared/ipc'
import { requestOrThrow } from './client'
import { getEngineSource, getExpectedEngine } from './source'
import { mergeFileChanges } from './tool-file-changes'

interface ChangeCacheEntry {
  data?: EngineFileChange[]
  promise?: Promise<EngineFileChange[]>
  error?: boolean
}

const MAX_CACHE_ENTRIES = 32
const sessionChangeCache = new Map<string, ChangeCacheEntry>()

export function resetSessionChangesCache(): void {
  sessionChangeCache.clear()
}

/**
 * 读取并按引擎源 + 会话 ID 缓存轻量文件变更账本（含子代理产出的归属记录）。
 * 并发请求去重；失败时保留上次成功结果供界面继续展示。
 */
export function loadSessionChanges(sessionId: string, force = false): Promise<EngineFileChange[]> {
  if (!sessionId) return Promise.resolve([])
  const source = typeof getEngineSource === 'function' ? getEngineSource() : 'default'
  const key = `${source}:${sessionId}`
  const existing = sessionChangeCache.get(key)
  if (!force) {
    if (existing?.promise) return existing.promise
    if (existing?.data) return Promise.resolve(existing.data)
  }
  if (sessionChangeCache.size >= MAX_CACHE_ENTRIES && !sessionChangeCache.has(key)) {
    const oldest = sessionChangeCache.keys().next().value
    if (oldest) sessionChangeCache.delete(oldest)
  }
  const entry: ChangeCacheEntry = existing ? { ...existing, error: false } : {}
  const promise = requestOrThrow<unknown>({
    method: 'GET',
    path: '/changes',
    query: { sessionId, initialDisplay: '1' },
    expectedEngine: getExpectedEngine()
  }).then(rows => {
    const owned = Array.isArray(rows)
      ? mergeFileChanges(rows.filter(row => row && typeof row === 'object' && (row as Partial<EngineFileChange>).sessionId === sessionId))
      : []
    const latest = sessionChangeCache.get(key)
    if (!latest || latest.promise === promise) sessionChangeCache.set(key, { data: owned })
    return owned
  }).catch(err => {
    const latest = sessionChangeCache.get(key)
    if (latest?.promise === promise) sessionChangeCache.set(key, { data: latest.data, error: true })
    throw err
  })
  entry.promise = promise
  sessionChangeCache.set(key, entry)
  return promise
}

/** 仅匹配身份明确的本轮变更记录；绝不按到达时间或路径猜测归属。 */
export function filterTurnSessionChanges(
  changes: readonly EngineFileChange[],
  runId?: string,
  turnId?: string
): EngineFileChange[] {
  if (!runId && !turnId) return []
  return changes.filter(change => {
    if (change.runId && runId) return change.runId === runId
    if (change.turnId && turnId) return change.turnId === turnId
    return false
  })
}
