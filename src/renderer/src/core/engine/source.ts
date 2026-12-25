import type { EngineSnapshot } from '@shared/ipc'

type SourceSnapshot = Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'phase' | 'accountId' | 'meshPeer'>
let snapshot: SourceSnapshot = { mode: 'embedded', baseUrl: '', phase: 'idle', meshPeer: null }
let generation = 0
let storageSource = ''
const listeners = new Set<() => void>()
const readinessListeners = new Set<() => void>()

/** Transport identities expire at restart; persisted preferences keep the endpoint identity. */
export function engineConnectionKey(value: SourceSnapshot): string {
  return JSON.stringify([value.mode, value.baseUrl.replace(/\/+$/, ''), value.instanceId ?? null, value.accountId ?? null, value.meshPeer?.nodeId ?? null])
}
export function engineStorageKey(value: Pick<SourceSnapshot, 'mode' | 'baseUrl' | 'accountId' | 'meshPeer'>): string {
  const endpoint = value.mode === 'embedded'
    ? ''
    : value.meshPeer?.nodeId
      ? 'remote:mesh:' + value.meshPeer.nodeId
      : 'remote:' + value.baseUrl.replace(/\/+$/, '')
  return value.accountId ? endpoint + ':account:' + value.accountId : endpoint
}
export function getEngineStorageKey(): string { return storageSource }
export function getEngineSource(): number { return generation }
export function getExpectedEngine(): Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'> {
  return { mode: snapshot.mode, baseUrl: snapshot.baseUrl, instanceId: snapshot.instanceId, accountId: snapshot.accountId }
}
export function isRemoteEngine(): boolean { return snapshot.mode === 'remote' }
export function isEngineReady(): boolean { return snapshot.phase === 'ready' }
export function assertEngineSource(source: number): void {
  if (source !== generation || !isEngineReady()) throw new Error('引擎连接已变化，请在当前会话重试')
}
export function publishEngineSource(next: SourceSnapshot): void {
  const readinessChanged = (next.phase === 'ready') !== isEngineReady()
  const changed = (next.phase === 'ready' && engineStorageKey(next) !== storageSource) ||
    engineConnectionKey(next) !== engineConnectionKey(snapshot) ||
    (next.phase !== 'ready' && snapshot.phase === 'ready')
  snapshot = next
  if (next.phase === 'ready') storageSource = engineStorageKey(next)
  if (changed) {
    generation++
    for (const listener of listeners) listener()
  }
  if (readinessChanged) for (const listener of readinessListeners) listener()
}
export function subscribeEngineSource(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
/** Readiness can change without replacing the connection identity. */
export function subscribeEngineReadiness(listener: () => void): () => void {
  readinessListeners.add(listener)
  return () => { readinessListeners.delete(listener) }
}
export function sessionStorageKey(base: string, source = getEngineStorageKey()): string {
  return source ? base + ':' + encodeURIComponent(source) : base
}
