import { useCallback, useMemo, useState, type SetStateAction } from 'react'
import { getEngineSource } from '@renderer/core/engine/source'
import { isExtensionDestination, type WorkspaceEntry, type WorkspaceTab } from '../../app/navigation'

interface WorkspaceTabs {
  tab: WorkspaceTab
  entries: WorkspaceEntry[]
}

interface StoredProjectTabs {
  tab: WorkspaceTab
  surfaces: WorkspaceTab[]
}

const PROJECT_TABS_KEY = 'aether.work.projectTabs.v1'
const MAX_STORED_PROJECTS = 64
const BUILTIN_TABS = new Set<string>(['home', 'files', 'workspace', 'canvas', 'sources', 'browser', 'subagents', 'git', 'terminal'])

function isValidWorkspaceTab(value: unknown): value is WorkspaceTab {
  return typeof value === 'string' && (BUILTIN_TABS.has(value) || isExtensionDestination(value))
}

export function normalizeProjectTabScope(workspacePath: string | null | undefined): string {
  const trimmed = workspacePath?.trim()
  if (!trimmed) return '__default__'
  const normalized = trimmed.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:/.test(normalized) ? normalized.toLowerCase() : normalized
}

function readStoredProjectTabs(): Record<string, StoredProjectTabs> {
  try {
    const raw = localStorage.getItem(PROJECT_TABS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const result: Record<string, StoredProjectTabs> = {}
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

function writeStoredProjectTabs(projectKey: string, state: WorkspaceTabs): void {
  try {
    const stored = readStoredProjectTabs()
    delete stored[projectKey]
    stored[projectKey] = {
      tab: state.tab,
      surfaces: state.entries
        .filter((entry): entry is { kind: 'surface'; id: WorkspaceTab } => entry.kind === 'surface')
        .map(entry => entry.id)
    }
    const keys = Object.keys(stored)
    while (keys.length > MAX_STORED_PROJECTS) {
      const oldest = keys.shift()
      if (oldest) delete stored[oldest]
    }
    localStorage.setItem(PROJECT_TABS_KEY, JSON.stringify(stored))
  } catch {
    /* localStorage 不可用或已满时退化为内存态 */
  }
}

function loadProjectFallback(projectKey: string, defaultTab: WorkspaceTab): WorkspaceTabs {
  const saved = readStoredProjectTabs()[projectKey]
  if (!saved) return { tab: defaultTab, entries: [] }
  return {
    tab: saved.tab,
    entries: saved.surfaces.map(id => ({ kind: 'surface', id }))
  }
}

/** Keep lightweight navigation above the pane's animated mount boundary,
 * remembered per project (workspacePath) rather than per session. */
export function useWorkspaceTabs(
  source: number,
  workspacePath: string | null | undefined,
  defaultTab: WorkspaceTab = 'home'
) {
  const projectKey = normalizeProjectTabScope(workspacePath)
  const fallback = useMemo<WorkspaceTabs>(() => loadProjectFallback(projectKey, defaultTab), [projectKey, defaultTab])
  const [memory, setMemory] = useState(() => ({ source, projects: new Map<string, WorkspaceTabs>() }))
  const state = (memory.source === source ? memory.projects.get(projectKey) : undefined) ?? fallback
  const update = useCallback((change: (previous: WorkspaceTabs) => WorkspaceTabs): void => {
    if (source !== getEngineSource()) return
    setMemory(previous => {
      const sameSource = previous.source === source
      const saved = sameSource ? previous.projects.get(projectKey) : undefined
      const base = saved ?? loadProjectFallback(projectKey, defaultTab)
      const next = change(base)
      if (next === saved) return previous
      const projects = new Map(sameSource ? previous.projects : [])
      projects.delete(projectKey)
      projects.set(projectKey, next)
      while (projects.size > MAX_STORED_PROJECTS) projects.delete(projects.keys().next().value!)
      writeStoredProjectTabs(projectKey, next)
      return { source, projects }
    })
  }, [source, projectKey, defaultTab])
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
