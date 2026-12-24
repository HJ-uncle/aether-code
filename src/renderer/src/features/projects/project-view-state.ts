import type {
  ConversationSearchRoleFilter,
  ConversationSearchSort,
  ConversationSearchTimePreset
} from '@renderer/core/engine/conversation-search-contract'
import type { ConversationSearchCacheEntry } from '@renderer/core/engine/useConversationSearch'

export interface ProjectViewState {
  search: string
  searchMode: 'title' | 'content'
  contentCaseSensitive: boolean
  contentRegex: boolean
  contentSessionId: string
  contentTimePreset: ConversationSearchTimePreset
  contentTimeAnchorMs: number
  contentRoleFilter: ConversationSearchRoleFilter
  contentSort: ConversationSearchSort
  searchCollection: 'projects' | 'independent' | null
  filter: 'all' | 'pinned' | 'archived'
  independentScope: 'current' | 'archived'
  mobileDetail: boolean
  contentScrollTop: number
  searchCache: ConversationSearchCacheEntry | null
}

// Keep transient Projects page search/filter state in memory per engine source
// so leaving to inspect a matched session and returning restores the view instantly.
const viewStates = new Map<string, ProjectViewState>()

export function createDefaultProjectViewState(now = Date.now()): ProjectViewState {
  return {
    search: '',
    searchMode: 'content',
    contentCaseSensitive: false,
    contentRegex: false,
    contentSessionId: '',
    contentTimePreset: 'all',
    contentTimeAnchorMs: now,
    contentRoleFilter: 'all',
    contentSort: 'recent',
    searchCollection: null,
    filter: 'all',
    independentScope: 'current',
    mobileDetail: false,
    contentScrollTop: 0,
    searchCache: null
  }
}

export function readProjectViewState(source: string): ProjectViewState | null {
  return viewStates.get(source) ?? null
}

export function patchProjectViewState(source: string, patch: Partial<ProjectViewState>): ProjectViewState {
  const next: ProjectViewState = {
    ...(viewStates.get(source) ?? createDefaultProjectViewState()),
    ...patch
  }
  viewStates.set(source, next)
  return next
}

export function clearProjectViewState(source: string): void {
  viewStates.delete(source)
}
