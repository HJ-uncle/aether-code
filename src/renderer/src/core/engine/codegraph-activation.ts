import { useEffect } from 'react'
import { request } from './client'
import { getEngineSource, getExpectedEngine, isEngineReady } from './source'

let owner: string | undefined
let tail = Promise.resolve()
let current: { source: number; path: string; sessionId: string; refresh: () => void } | undefined
let leasedSource: number | undefined

export async function reactivateProject(source: number, path: string, sessionId: string): Promise<void> {
  if (current?.source !== source || current.path !== path || current.sessionId !== sessionId) return
  current.refresh()
  await tail
}

// UI status watchers disappear when a popover closes. Keep a bounded fallback
// only for explicitly started jobs, using the initiating session's scope.
const jobs = new Map<string, ReturnType<typeof setTimeout>>()
export function observeIndex(source: number, path: string | null | undefined, sessionId: string | undefined, indexing: boolean): void {
  if (source !== getEngineSource()) return
  const key = JSON.stringify([source, path || '', sessionId])
  clearTimeout(jobs.get(key))
  jobs.delete(key)
  const done = (): void => {
    if (current?.source === source) current.refresh()
  }
  if (!indexing) return done()
  const expectedEngine = getExpectedEngine()
  let attempts = 0
  function schedule(): void {
    const timer = setTimeout(async () => {
      if (source !== getEngineSource()) { jobs.delete(key); return }
      const result = await request<{ indexing: boolean }>({ method: 'GET', path: '/codegraph/status',
        expectedEngine, query: { path: path || undefined, sessionId } }).catch(() => null)
      if (jobs.get(key) !== timer) return
      jobs.delete(key)
      if (result?.ok && !result.data?.indexing) done()
      else if (++attempts < 60 && (result?.ok || attempts < 3)) schedule()
    }, 5000)
    jobs.set(key, timer)
  }
  schedule()
}

export function activateProject(source: number, path: string, sessionId?: string): () => void {
  if (!sessionId?.trim() || !path.trim()) return () => {}
  const expectedEngine = getExpectedEngine()
  const windowOwner = owner ??= crypto.randomUUID()
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let failures = 0
  let unsupported = false
  const target = { source, path, sessionId, refresh: enqueue }
  current = target
  async function release(): Promise<void> {
    if (leasedSource !== source) return
    leasedSource = undefined
    await request({ method: 'POST', path: '/codegraph/activate', expectedEngine, body: { owner: windowOwner, path: '' } })
  }
  function enqueue(): void {
    if (unsupported) return
    clearTimeout(timer)
    const token = ++revision
    const live = (): boolean => current === target && token === revision && source === getEngineSource() && isEngineReady()
    tail = tail.then(async () => {
      if (!live()) return
      leasedSource = source
      const result = await request<{ leaseRequired?: boolean }>({ method: 'POST', path: '/codegraph/activate', expectedEngine,
        body: { owner: windowOwner, path, sessionId } }).catch(() => null)
      if (!live()) return
      if (result?.ok) {
        failures = 0
        if (result.data?.leaseRequired === false) { leasedSource = undefined; return }
      } else {
        const code = result?.code ?? 0
        const status = code >= 10000 ? Math.floor(code / 100) : code
        if (status === 404 || status === 405) { unsupported = true; leasedSource = undefined; return }
        if ((status >= 400 && status < 500 && ![408, 429].includes(status)) || ++failures >= 3) return release()
      }
      timer = setTimeout(enqueue, 30_000)
    }).catch(() => { /* The engine expires abandoned leases. */ })
  }
  enqueue()
  function stop(): void {
    clearTimeout(timer)
    window.removeEventListener('pagehide', stop)
    if (current !== target) return
    current = undefined
    // React installs a valid replacement in the same effect flush. Preserve
    // the owner binding in that case, including rapid A -> B -> C changes.
    tail = tail.then(() => current?.source === source ? undefined : release()).catch(() => {})
  }
  window.addEventListener('pagehide', stop)
  return stop
}

export function useCodeGraphActivation(source: number, path: string | null | undefined, sessionId?: string): void {
  useEffect(() => {
    return path && source === getEngineSource() ? activateProject(source, path, sessionId) : undefined
  }, [source, path, sessionId])
}
