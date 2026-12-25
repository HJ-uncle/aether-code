import { subscribeEngineSource } from '@renderer/core/engine/source'
import { extensionRegistry } from './registry'
import type { ExtensionContext, ExtensionPage } from './types'

export const MAX_ALIVE_WEBVIEWS = 4
const IDLE_EVICT_MS = 15 * 60_000

export interface PooledWebviewEntry {
  poolKey: string
  page: ExtensionPage
  context: ExtensionContext
  lastActiveAt: number
}

const listeners = new Set<() => void>()
const entries = new Map<string, PooledWebviewEntry>()
let snapshot: PooledWebviewEntry[] = []
let sweepTimer: number | undefined

function emit(): void {
  snapshot = [...entries.values()]
  for (const listener of listeners) listener()
}

function ensureSweep(): void {
  if (sweepTimer || typeof window === 'undefined') return
  sweepTimer = window.setInterval(() => {
    const now = Date.now()
    let changed = false
    for (const [key, entry] of entries) {
      if (now - entry.lastActiveAt > IDLE_EVICT_MS) {
        entries.delete(key)
        changed = true
      }
    }
    if (changed) emit()
    if (!entries.size && sweepTimer) {
      window.clearInterval(sweepTimer)
      sweepTimer = undefined
    }
  }, 60_000)
}

/** Compute the keep-alive identity key. Global pages stay alive across session switches. */
export function webviewPoolKey(page: ExtensionPage, sessionId: string | null | undefined): string {
  const scopeKey = page.scope === 'session' ? (sessionId ?? '') : 'global'
  return `${page.identity.instanceId}:${page.id}:${scopeKey}`
}

export function touchPooledWebview(page: ExtensionPage, context: ExtensionContext): string {
  const poolKey = webviewPoolKey(page, context.sessionId)
  const existing = entries.get(poolKey)
  const now = Date.now()
  if (existing) {
    // Refresh LRU order without unnecessary snapshot churn if page/context unchanged.
    entries.delete(poolKey)
    entries.set(poolKey, { poolKey, page, context: { ...context }, lastActiveAt: now })
    emit()
    return poolKey
  }
  entries.set(poolKey, { poolKey, page, context: { ...context }, lastActiveAt: now })
  while (entries.size > MAX_ALIVE_WEBVIEWS) {
    const oldest = entries.keys().next().value
    if (oldest === undefined || oldest === poolKey) break
    entries.delete(oldest)
  }
  ensureSweep()
  emit()
  return poolKey
}

export function evictPooledWebview(poolKey: string): void {
  if (entries.delete(poolKey)) emit()
}

export function clearWebviewPool(): void {
  if (!entries.size) return
  entries.clear()
  emit()
}

export function subscribeWebviewPool(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getWebviewPoolSnapshot(): readonly PooledWebviewEntry[] {
  return snapshot
}

// Immediately evict pooled pages when their plugin is disabled, uninstalled, upgraded, or engine switches.
extensionRegistry.subscribe(() => {
  let changed = false
  for (const [key, entry] of entries) {
    if (!extensionRegistry.has(entry.page.identity)) {
      entries.delete(key)
      changed = true
    }
  }
  if (changed) emit()
})

subscribeEngineSource(() => {
  clearWebviewPool()
})
