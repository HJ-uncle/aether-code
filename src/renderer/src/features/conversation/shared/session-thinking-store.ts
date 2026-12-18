import { getEngineStorageKey, sessionStorageKey } from '../../../core/engine/source'
import { isDisableReasoningEffort, normalizeReasoningEffort } from '../../../../../shared/reasoning-effort'

const THINKING_MODES_KEY = 'aether:sessionThinkingModes'
const MAX_SLOTS = 100

export type SessionThinkingMode = 'auto' | 'off' | (string & {})

export function normalizeSessionThinkingMode(value: unknown): SessionThinkingMode | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'auto') return 'auto'
  if (lower === 'off' || isDisableReasoningEffort(lower)) return 'off'
  const effort = normalizeReasoningEffort(trimmed)
  return effort ?? null
}

function trimTable(table: Record<string, SessionThinkingMode>): void {
  const keys = Object.keys(table)
  while (keys.length > MAX_SLOTS) delete table[keys.shift() as string]
}

function readTable(source: string): Record<string, SessionThinkingMode> {
  const table = Object.create(null) as Record<string, SessionThinkingMode>
  try {
    const raw = localStorage.getItem(sessionStorageKey(THINKING_MODES_KEY, source))
    if (!raw) return table
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return table
    for (const [sessionId, mode] of Object.entries(parsed)) {
      const normalized = normalizeSessionThinkingMode(mode)
      if (normalized) table[sessionId] = normalized
    }
    trimTable(table)
  } catch {
    // An unavailable preference store must not block the user's next message.
  }
  return table
}

/** Only an explicit local choice can be restored; server thinking settings are not exposed. */
export function loadSessionThinkingMode(
  sessionId: string,
  source = getEngineStorageKey()
): SessionThinkingMode | null {
  return readTable(source)[sessionId] ?? null
}

export function saveSessionThinkingMode(
  sessionId: string,
  mode: SessionThinkingMode,
  source = getEngineStorageKey()
): void {
  const normalized = normalizeSessionThinkingMode(mode)
  if (!sessionId || !normalized) return
  const table = readTable(source)
  delete table[sessionId]
  table[sessionId] = normalized
  trimTable(table)
  try {
    localStorage.setItem(sessionStorageKey(THINKING_MODES_KEY, source), JSON.stringify(table))
  } catch {
    // Preserve the in-memory user choice even when storage is denied or full.
  }
}
