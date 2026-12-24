import {
  resolveConversationSearchCaseSensitive,
  type ConversationSearchCaseMode,
  type ConversationSearchHit,
  type ConversationSearchMatchMode,
  type ConversationSearchRoleFilter
} from '@renderer/core/engine/conversation-search-contract'
import type { SessionTask } from '../sessions/state'

export interface TitleFastLaneMatch {
  readonly task: SessionTask
  readonly matchedField: 'title' | 'path'
  readonly matchRanges: ReadonlyArray<readonly [number, number]>
}

export interface TitleFastLaneOptions {
  readonly query: string
  readonly tasks: readonly SessionTask[]
  readonly contentHits: readonly ConversationSearchHit[]
  readonly selectedSessionId?: string
  readonly roleFilter?: ConversationSearchRoleFilter
  readonly matchMode?: ConversationSearchMatchMode
  readonly caseMode?: ConversationSearchCaseMode
  readonly sinceMs?: number
  readonly untilMs?: number
  readonly limit?: number
}

const DEFAULT_FAST_LANE_LIMIT = 8

function collectLiteralRanges(
  text: string,
  needle: string,
  caseSensitive: boolean
): Array<readonly [number, number]> {
  if (!text || !needle) return []
  const hay = caseSensitive ? text : text.toLocaleLowerCase()
  const q = caseSensitive ? needle : needle.toLocaleLowerCase()
  if (!q) return []
  const ranges: Array<readonly [number, number]> = []
  let offset = 0
  while (offset <= hay.length - q.length) {
    const found = hay.indexOf(q, offset)
    if (found < 0) break
    ranges.push([found, found + q.length] as const)
    offset = found + q.length
    if (ranges.length >= 6) break
  }
  return ranges
}

function collectRegexRanges(
  text: string,
  pattern: RegExp
): Array<readonly [number, number]> {
  if (!text) return []
  const ranges: Array<readonly [number, number]> = []
  pattern.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const value = match[0]
    if (!value) {
      pattern.lastIndex += 1
      continue
    }
    ranges.push([match.index, match.index + value.length] as const)
    if (ranges.length >= 6) break
  }
  return ranges
}

/**
 * 0ms synchronous title/workspace-path fast lane for conversation content search.
 * Runs entirely on already-loaded in-memory `SessionTask` entries and deduplicates
 * against asynchronous engine content hits by `sessionId`.
 */
export function matchTitleFastLane(options: TitleFastLaneOptions): TitleFastLaneMatch[] {
  const trimmed = options.query.trim()
  if (!trimmed) return []
  // When user filters explicitly by message role (user/assistant), title matches do not belong to a message role.
  if (options.roleFilter && options.roleFilter !== 'all') return []

  const matchMode = options.matchMode ?? 'literal'
  const caseMode = options.caseMode ?? 'smart'
  const caseSensitive = resolveConversationSearchCaseSensitive(trimmed, matchMode, caseMode)
  let regex: RegExp | null = null
  if (matchMode === 'regex') {
    try {
      regex = new RegExp(trimmed, caseSensitive ? 'g' : 'gi')
    } catch {
      return []
    }
  }

  const contentHitIds = new Set(options.contentHits.map(hit => hit.sessionId))
  const limit = Math.max(1, options.limit ?? DEFAULT_FAST_LANE_LIMIT)
  const matches: TitleFastLaneMatch[] = []

  for (const task of options.tasks) {
    if (options.selectedSessionId && task.id !== options.selectedSessionId) continue
    if (contentHitIds.has(task.id)) continue
    if (options.sinceMs !== undefined && task.updatedAt < options.sinceMs) continue
    if (options.untilMs !== undefined && task.updatedAt > options.untilMs) continue

    const title = task.title || ''
    const titleRanges = regex
      ? collectRegexRanges(title, regex)
      : collectLiteralRanges(title, trimmed, caseSensitive)
    if (titleRanges.length > 0) {
      matches.push({ task, matchedField: 'title', matchRanges: titleRanges })
      if (matches.length >= limit) break
      continue
    }

    const workspacePath = task.workspacePath || ''
    if (workspacePath) {
      const pathRanges = regex
        ? collectRegexRanges(workspacePath, regex)
        : collectLiteralRanges(workspacePath, trimmed, caseSensitive)
      if (pathRanges.length > 0) {
        matches.push({ task, matchedField: 'path', matchRanges: pathRanges })
        if (matches.length >= limit) break
      }
    }
  }

  return matches
}
