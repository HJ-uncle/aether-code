import { useCallback, useSyncExternalStore } from 'react'
import type { AppSettings } from '@shared/ipc'
import { DEVELOPER_AGENT_ID } from '@renderer/core/engine/agent-catalogue'
import { getEngineStorageKey, sessionStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'

const STORAGE_KEY = 'aether:agentTaskMode'
const tables = new Map<string, Record<string, boolean>>()
const listeners = new Set<() => void>()

function tableFor(source: string): Record<string, boolean> {
  const key = sessionStorageKey(STORAGE_KEY, source)
  const cached = tables.get(key)
  if (cached) return cached
  const table = Object.create(null) as Record<string, boolean>
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [agentId, enabled] of Object.entries(parsed)) {
        if (typeof enabled === 'boolean') table[agentId] = enabled
      }
    }
  } catch {
    // Fallback to default when local preference storage is unavailable.
  }
  tables.set(key, table)
  return table
}

function changed(): void { for (const listener of listeners) listener() }

function storageChanged(event: StorageEvent): void {
  if (event.key === null) tables.clear()
  else if (event.key === STORAGE_KEY || event.key.startsWith(`${STORAGE_KEY}:`)) tables.delete(event.key)
  else return
  changed()
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', storageChanged)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) window.removeEventListener('storage', storageChanged)
  }
}

export function loadAgentTaskMode(agentId: string, source = getEngineStorageKey()): boolean {
  if (!agentId) return false
  return tableFor(source)[agentId] === true
}

export function saveAgentTaskMode(agentId: string, enabled: boolean, source = getEngineStorageKey()): void {
  if (!agentId) return
  const table = tableFor(source)
  if (table[agentId] === enabled) return
  table[agentId] = enabled
  try {
    localStorage.setItem(sessionStorageKey(STORAGE_KEY, source), JSON.stringify(table))
  } catch {
    // Keep in-memory state when persistence is unavailable.
  }
  changed()
}

export function resolveTaskMode(options: {
  agentId?: string
  settings: Pick<AppSettings, 'taskModeWork'>
  source?: string
}): boolean {
  const { agentId, settings } = options
  const fallback = settings.taskModeWork !== false
  if (!agentId || agentId === DEVELOPER_AGENT_ID) return fallback
  return tableFor(options.source ?? getEngineStorageKey())[agentId] ?? fallback
}

export function useEffectiveTaskMode(
  settings: Pick<AppSettings, 'taskModeWork'>,
  agentId?: string
): boolean {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineStorageKey)
  const read = useCallback(
    () => resolveTaskMode({ agentId, settings, source }),
    [agentId, settings, source]
  )
  return useSyncExternalStore(subscribe, read)
}
