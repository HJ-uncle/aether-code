const MAX_ENTRIES_PER_SESSION = 20
const MAX_SESSIONS = 100

const historyByScope = new Map<string, string[]>()

function touchSession(scopeKey: string, entries: string[]): void {
  historyByScope.delete(scopeKey)
  historyByScope.set(scopeKey, entries)
  while (historyByScope.size > MAX_SESSIONS) {
    const oldest = historyByScope.keys().next().value
    if (oldest === undefined) break
    historyByScope.delete(oldest)
  }
}

export function recordPromptHistory(scopeKey: string, rawText: string): void {
  if (!scopeKey) return
  const text = rawText.trim()
  if (!text) return
  const existing = historyByScope.get(scopeKey) ?? []
  const deduped = existing[existing.length - 1] === text
    ? existing.slice()
    : [...existing.filter((item) => item !== text), text]
  const trimmed = deduped.length > MAX_ENTRIES_PER_SESSION
    ? deduped.slice(deduped.length - MAX_ENTRIES_PER_SESSION)
    : deduped
  touchSession(scopeKey, trimmed)
}

export function getPromptHistory(scopeKey: string): readonly string[] {
  if (!scopeKey) return []
  return historyByScope.get(scopeKey) ?? []
}

export function clearPromptHistory(scopeKey?: string): void {
  if (scopeKey) historyByScope.delete(scopeKey)
  else historyByScope.clear()
}

export interface PromptHistoryNavState {
  /** -1 means live draft; 0..len-1 indexes into history (len-1 is most recent). */
  cursor: number
  savedDraft: string
}

export const INITIAL_PROMPT_HISTORY_NAV: PromptHistoryNavState = {
  cursor: -1,
  savedDraft: ''
}

export function stepPromptHistory(
  scopeKey: string,
  nav: PromptHistoryNavState,
  direction: 'up' | 'down',
  currentText: string
): { nav: PromptHistoryNavState; text: string } | null {
  const entries = getPromptHistory(scopeKey)
  if (entries.length === 0) return null

  if (direction === 'up') {
    if (nav.cursor === -1) {
      const nextCursor = entries.length - 1
      return {
        nav: { cursor: nextCursor, savedDraft: currentText },
        text: entries[nextCursor]
      }
    }
    if (nav.cursor <= 0) return null
    const nextCursor = nav.cursor - 1
    return {
      nav: { cursor: nextCursor, savedDraft: nav.savedDraft },
      text: entries[nextCursor]
    }
  }

  // direction === 'down'
  if (nav.cursor === -1) return null
  if (nav.cursor >= entries.length - 1) {
    return {
      nav: INITIAL_PROMPT_HISTORY_NAV,
      text: nav.savedDraft
    }
  }
  const nextCursor = nav.cursor + 1
  return {
    nav: { cursor: nextCursor, savedDraft: nav.savedDraft },
    text: entries[nextCursor]
  }
}
