import { useCallback, useMemo, useState, type SetStateAction } from 'react'
import { getEngineSource } from '@renderer/core/engine/source'
import { isExtensionDestination, type WorkspaceEntry, type WorkspaceTab } from '../../app/navigation'

interface WorkspaceTabs {
  tab: WorkspaceTab
  entries: WorkspaceEntry[]
}

interface StoredSessionTabs {
  tab: WorkspaceTab
  surfaces: WorkspaceTab[]
}

const SESSION_TABS_KEY = 'aether.work.sessionTabs.v1'
const MAX_STORED_SESSIONS = 128
const BUILTIN_TABS = new Set<string>(['home', 'files', 'workspace', 'canvas', 'sources', 'browser', 'subagents', 'git', 'terminal'])

function isValidWorkspaceTab(value: unknown): value is WorkspaceTab {
  return typeof value === 'string' && (BUILTIN_TABS.has(value) || isExtensionDestination(value))
}

export function normalizeSessionTabScope(sessionId: string | null | undefined): string {
  const trimmed = sessionId?.trim()
  return trimmed ? `session:${trimmed}` : '__home__'
}

function readStoredSessionTabs(): Record<string, StoredSessionTabs> {
  try {
    const raw = localStorage.getItem(SESSION_TABS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const result: Record<string, StoredSessionTabs> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const record = value as Record<string, unknown>
      if (!isValidWorkspaceTab(record.tab)) continue
      const surfaces = Array.isArray(record.surfaces)
        ? record.surfaces.filter((item): item is WorkspaceTab => isValidWorkspaceTab(item))
        : []
      result[key] = { tab: record.tab, surfaces }
    }
    return result
  } catch {
    return {}
  }
}

function writeStoredSessionTabs(sessionKey: string, state: WorkspaceTabs): void {
  try {
    const stored = readStoredSessionTabs()
    delete stored[sessionKey]
    stored[sessionKey] = {
      tab: state.tab,
      surfaces: state.entries
        .filter((entry): entry is { kind: 'surface'; id: WorkspaceTab } => entry.kind === 'surface')
        .map(entry => entry.id)
    }
    const keys = Object.keys(stored)
    while (keys.length > MAX_STORED_SESSIONS) {
      const oldest = keys.shift()
      if (oldest) delete stored[oldest]
    }
    localStorage.setItem(SESSION_TABS_KEY, JSON.stringify(stored))
  } catch {
    /* localStorage 不可用或已满时退化为内存态 */
  }
}

function loadSessionFallback(sessionKey: string, defaultTab: WorkspaceTab): WorkspaceTabs {
  const saved = readStoredSessionTabs()[sessionKey]
  if (!saved) return { tab: defaultTab, entries: [] }
  return {
    tab: saved.tab,
    entries: saved.surfaces.map(id => ({ kind: 'surface', id }))
  }
}

/** Keep lightweight navigation above the pane's animated mount boundary,
 * remembered per session so each task keeps its own open tabs and files. */
export function useWorkspaceTabs(
  source: number,
  sessionId: string | null | undefined,
  defaultTab: WorkspaceTab = 'home'
) {
  const sessionKey = normalizeSessionTabScope(sessionId)
  const fallback = useMemo<WorkspaceTabs>(() => loadSessionFallback(sessionKey, defaultTab), [sessionKey, defaultTab])
  const [memory, setMemory] = useState(() => ({ source, sessions: new Map<string, WorkspaceTabs>() }))
  const state = (memory.source === source ? memory.sessions.get(sessionKey) : undefined) ?? fallback
  const update = useCallback((change: (previous: WorkspaceTabs) => WorkspaceTabs): void => {
    if (source !== getEngineSource()) return
    setMemory(previous => {
      const sameSource = previous.source === source
      const saved = sameSource ? previous.sessions.get(sessionKey) : undefined
      const base = saved ?? loadSessionFallback(sessionKey, defaultTab)
      const next = change(base)
      if (next === saved) return previous
      const sessions = new Map(sameSource ? previous.sessions : [])
      sessions.delete(sessionKey)
      sessions.set(sessionKey, next)
      while (sessions.size > MAX_STORED_SESSIONS) sessions.delete(sessions.keys().next().value!)
      writeStoredSessionTabs(sessionKey, next)
      return { source, sessions }
    })
  }, [source, sessionKey, defaultTab])
  const setTab = useCallback((tab: WorkspaceTab): void => {
    update(previous => previous.tab === tab ? previous : { ...previous, tab })
  }, [update])
  const setEntries = useCallback((change: SetStateAction<WorkspaceEntry[]>): void => {
    update(previous => {
      const entries = typeof change === 'function' ? change(previous.entries) : change
      return entries === previous.entries ? previous : { ...previous, entries }
    })
  }, [update])
  return { ...state, setTab, setEntries }
}
