import { useSyncExternalStore } from 'react'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import type { SessionTask } from '@renderer/features/sessions/state'
import type { Page, WorkspaceTab } from './navigation'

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
const listeners = new Set<() => void>()
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// The title bar is a sibling of the application surface, not its descendant.
// Publishing outside React's provider tree keeps their navigation state shared.
export function publishApplicationMenu(value: ApplicationMenuState | null): () => void {
  current = value
  for (const listener of listeners) listener()
  return () => {
    if (current !== value) return
    current = null
    for (const listener of listeners) listener()
  }
}
export function useApplicationMenu(): ApplicationMenuState | null {
  return useSyncExternalStore(subscribe, () => current)
}
