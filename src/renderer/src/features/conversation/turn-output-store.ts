import { TURN_OUTPUT_DATABASE, TURN_OUTPUT_METRICS_SCHEMA_VERSION, TURN_OUTPUT_STORE } from './turn-output-contract'
import type { TurnOutputIdentity, TurnOutputMetrics, LegacyTurnOutputMetrics } from './turn-output-contract'

const DATABASE = TURN_OUTPUT_DATABASE
const STORE = TURN_OUTPUT_STORE
let opened: Promise<IDBDatabase> | undefined

function database(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: ['source', 'sessionId', 'turnId'] })
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('本机问答测量存储正在等待其他页面关闭'))
  }).catch(error => { opened = undefined; throw error })
  return opened
}

async function execute<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database()
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode)
    const request = action(transaction.objectStore(STORE))
    let result: T
    let failed = false
    request.onsuccess = () => { result = request.result }
    request.onerror = () => { failed = true; reject(request.error) }
    transaction.oncomplete = () => { if (!failed) resolve(result) }
    transaction.onabort = () => reject(transaction.error ?? request.error)
  })
}

function finite(value: unknown, positive = false): value is number {
  return typeof value === 'number' && Number.isFinite(value) && (positive ? value > 0 : value >= 0)
}

function normalize(raw: unknown, identity: TurnOutputIdentity): TurnOutputMetrics | LegacyTurnOutputMetrics | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<TurnOutputMetrics & LegacyTurnOutputMetrics>
  if (value.schemaVersion !== TURN_OUTPUT_METRICS_SCHEMA_VERSION || value.source !== identity.source ||
    value.sessionId !== identity.sessionId || value.turnId !== identity.turnId || !finite(value.measuredAt)) return undefined
  const base = { schemaVersion: 1 as const, ...identity, measuredAt: value.measuredAt as number }
  const firstOutputMs = finite(value.firstOutputMs) ? value.firstOutputMs : undefined
  if (value.reporter === 'aether-renderer') {
    if (value.sampleTokens !== undefined && Number.isSafeInteger(value.sampleTokens) && finite(value.sampleTokens, true) && finite(value.sampleDurationMs, true)) {
      return { ...base, reporter: value.reporter, firstOutputMs, sampleTokens: value.sampleTokens, sampleDurationMs: value.sampleDurationMs, runId: value.runId }
    }
    return { ...base, reporter: value.reporter, firstOutputMs, runId: value.runId }
  }
  if (value.reporter !== undefined) return undefined
  if (Number.isSafeInteger(value.sampleCharacters) && finite(value.sampleCharacters, true) && finite(value.sampleDurationMs, true)) {
    return { ...base, firstOutputMs, sampleCharacters: value.sampleCharacters, sampleDurationMs: value.sampleDurationMs }
  }
  return { ...base, firstOutputMs }
}

export async function loadTurnOutputMetrics(identity: TurnOutputIdentity): Promise<TurnOutputMetrics | LegacyTurnOutputMetrics | undefined> {
  return normalize(await execute('readonly', store => store.get([identity.source, identity.sessionId, identity.turnId])), identity)
}

export function putTurnOutputMetrics(metrics: TurnOutputMetrics): Promise<TurnOutputMetrics> {
  return execute('readwrite', store => store.put(metrics)).then(() => metrics)
}

export async function deleteTurnOutputMetrics(identity: TurnOutputIdentity): Promise<void> {
  await execute('readwrite', store => store.delete([identity.source, identity.sessionId, identity.turnId]))
}

export async function deleteSessionTurnOutputMetrics(source: string, sessionId: string): Promise<void> {
  const db = await database()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite')
    const request = transaction.objectStore(STORE).openCursor(IDBKeyRange.bound([source, sessionId, ''], [source, sessionId, []]))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      cursor.delete()
      cursor.continue()
    }
    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? request.error)
  })
}
