import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import type { SessionTask } from '@renderer/features/sessions/state'
import type { Page, WorkspaceTab } from './navigation'
import type { ProjectGroup } from '@renderer/features/projects/project-preferences'

export interface ApplicationMenuState {
  page: Page
  workspace: boolean
  pane: 'conversation' | 'workspace'
  task: SessionTask | null
  hasSources: boolean
  hasArtifacts: boolean
  hasSubagents: boolean
  hasTerminals: boolean
  conversationSelected: boolean
  tasks: readonly SessionTask[]
  taskActions: ContextMenuItem[]
  project: { path: string; name: string; pinned: boolean; archived: boolean } | null
  projects: readonly ProjectGroup[]
  onOpenProject: (path: string) => void
  onPage: (page: Page) => void
  onNewTask: () => void
  onNewProjectTask: (path: string) => void | Promise<void>
  onOpenTask: (id: string) => void
  onOpenConversation: (url: string) => void
  onWorkspace: (tab: WorkspaceTab) => void
  onWorkspaceOverview: (tab: WorkspaceTab) => void
  onConversation: () => void
  onToggleNavigation: () => void
  onSelectConversation: () => void
  onSearchTasks: () => void
  onProjectSearch: () => void
  onShowArchivedTasks: () => void
  onShowArchivedProjects: () => void
  onProjectPreference: (change: { pinned?: boolean; archived?: boolean }) => void | Promise<void>
  onOpenLocalFile: () => void | Promise<void>
}

let current: ApplicationMenuState | null = null
let owner: symbol | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const emit = (): void => { for (const listener of listeners) listener() }

// The title bar is a sibling of the application surface, not its descendant.
// Publishing outside React's provider tree keeps their navigation state shared.
export function publishApplicationMenu(value: ApplicationMenuState | null): () => void {
  owner = null
  current = value
  emit()
  return () => {
    if (current !== value) return
    current = null
    emit()
  }
}

export function usePublishApplicationMenu(value: ApplicationMenuState): void {
  const identity = useRef(Symbol('application-menu')).current
  useLayoutEffect(() => {
    if (owner === identity && current === value) return
    owner = identity
    current = value
    emit()
  }, [identity, value])
  useLayoutEffect(() => () => {
    if (owner !== identity) return
    owner = null
    current = null
    emit()
  }, [identity])
}

export function useApplicationMenu(): ApplicationMenuState | null {
  return useSyncExternalStore(subscribe, () => current)
}
