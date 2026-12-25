import { useEffect } from 'react'
import { request } from './client'
import { getEngineSource, getExpectedEngine, isEngineReady } from './source'
import { isSharedGitWorkspace, normalizeGitWorkspaceKey } from '../git/work-repository-selection'

let owner: string | undefined
let tail = Promise.resolve()
let current: { source: number; path: string; pathKey: string; sessionId: string; refresh: () => void } | undefined
let leasedSource: number | undefined

function codegraphPathKey(path: string): string {
  return isSharedGitWorkspace(path) ? normalizeGitWorkspaceKey(path) : path.trim()
}

export async function reactivateProject(source: number, path: string, sessionId?: string): Promise<void> {
  if (!current || current.source !== source || current.pathKey !== codegraphPathKey(path)) return
  if (sessionId?.trim()) current.sessionId = sessionId
  current.refresh()
  await tail
}

// UI status watchers disappear when a popover closes. Keep a bounded fallback
// only for explicitly started jobs, shared per project path.
const jobs = new Map<string, { timer: ReturnType<typeof setTimeout>; sessionId?: string }>()
export function observeIndex(source: number, path: string | null | undefined, sessionId: string | undefined, indexing: boolean): void {
  if (source !== getEngineSource()) return
  const normalized = path?.trim() ? codegraphPathKey(path) : ''
  const key = JSON.stringify([source, normalized || sessionId || ''])
  const existing = jobs.get(key)
  if (existing) clearTimeout(existing.timer)
  jobs.delete(key)
  const done = (): void => {
    if (current?.source === source) current.refresh()
  }
  if (!indexing) return done()
  const entry = { timer: undefined as unknown as ReturnType<typeof setTimeout>, sessionId: sessionId ?? existing?.sessionId }
  const expectedEngine = getExpectedEngine()
  let attempts = 0
  function schedule(): void {
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (source !== getEngineSource()) { jobs.delete(key); return }
          const result = await request<{ indexing: boolean }>({ method: 'GET', path: '/codegraph/status',
            expectedEngine, query: { path: path || undefined, sessionId: entry.sessionId } }).catch(() => null)
          if (jobs.get(key)?.timer !== timer) return
          jobs.delete(key)
          if (result?.ok && !result.data?.indexing) done()
          else if (++attempts < 60 && (result?.ok || attempts < 3)) schedule()
        } catch (err) {
          console.warn('[codegraph] Status polling failed:', err)
        }
      })()
    }, 5000)
    entry.timer = timer
    jobs.set(key, entry)
  }
  schedule()
}

export function activateProject(source: number, path: string, sessionId?: string): () => void {
  if (!sessionId?.trim() || !path.trim()) return () => {}
  const expectedEngine = getExpectedEngine()
  const windowOwner = owner ??= crypto.randomUUID()
  const pathKey = codegraphPathKey(path)
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let failures = 0
  let unsupported = false
  const target = { source, path, pathKey, sessionId, refresh: enqueue }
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
        body: { owner: windowOwner, path: target.path, sessionId: target.sessionId } }).catch(() => null)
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
  const pathKey = path?.trim() ? codegraphPathKey(path) : ''
  const hasSession = Boolean(sessionId?.trim())
  useEffect(() => {
    if (!pathKey || !path || !hasSession || source !== getEngineSource()) return undefined
    if (current?.source === source && current.pathKey === pathKey && sessionId?.trim()) {
      current.sessionId = sessionId
      return undefined
    }
    return activateProject(source, path, sessionId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, pathKey, hasSession])
  useEffect(() => {
    if (pathKey && sessionId?.trim() && current?.source === source && current.pathKey === pathKey) {
      current.sessionId = sessionId
    }
  }, [source, pathKey, sessionId])
}
