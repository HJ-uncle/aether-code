import { getEngineStorageKey, sessionStorageKey } from '../../../core/engine/source'
import {
  isDisableReasoningEffort,
  normalizeReasoningEffort,
  resolveDefaultReasoningEffort,
} from '../../../../../shared/reasoning-effort'

const THINKING_MODES_KEY = 'aether:sessionThinkingModes'
const MODEL_THINKING_MODES_KEY = 'aether:modelThinkingModes'
const MAX_SLOTS = 100
const MAX_MODEL_SLOTS = 200

export type SessionThinkingMode = 'off' | (string & {})

export function normalizeSessionThinkingMode(value: unknown): SessionThinkingMode | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'off' || isDisableReasoningEffort(lower)) return 'off'
  const effort = normalizeReasoningEffort(trimmed)
  return effort ?? null
}

function trimTable(table: Record<string, SessionThinkingMode>, maxSlots = MAX_SLOTS): void {
  const keys = Object.keys(table)
  while (keys.length > maxSlots) delete table[keys.shift() as string]
}

function readTable(storageKey: string, source: string, maxSlots = MAX_SLOTS): Record<string, SessionThinkingMode> {
  const table = Object.create(null) as Record<string, SessionThinkingMode>
  try {
    const raw = localStorage.getItem(sessionStorageKey(storageKey, source))
    if (!raw) return table
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return table
    for (const [id, mode] of Object.entries(parsed)) {
      const normalized = normalizeSessionThinkingMode(mode)
      if (normalized) table[id] = normalized
    }
    trimTable(table, maxSlots)
  } catch {
    // An unavailable preference store must not block the user's next message.
  }
  return table
}

function writeTableEntry(
  storageKey: string,
  entryKey: string,
  mode: SessionThinkingMode,
  source: string,
  maxSlots = MAX_SLOTS
): void {
  const normalized = normalizeSessionThinkingMode(mode)
  if (!entryKey || !normalized) return
  const table = readTable(storageKey, source, maxSlots)
  delete table[entryKey]
  table[entryKey] = normalized
  trimTable(table, maxSlots)
  try {
    localStorage.setItem(sessionStorageKey(storageKey, source), JSON.stringify(table))
  } catch {
    // Preserve the in-memory user choice even when storage is denied or full.
  }
}

/** Only an explicit local choice can be restored; server thinking settings are not exposed. */
export function loadSessionThinkingMode(
  sessionId: string,
  source = getEngineStorageKey()
): SessionThinkingMode | null {
  return readTable(THINKING_MODES_KEY, source)[sessionId] ?? null
}

export function saveSessionThinkingMode(
  sessionId: string,
  mode: SessionThinkingMode,
  source = getEngineStorageKey()
): void {
  writeTableEntry(THINKING_MODES_KEY, sessionId, mode, source)
}

function normalizeModelThinkingKey(modelId: string | null | undefined): string {
  return typeof modelId === 'string' ? modelId.trim() : ''
}

/** Load the thinking mode bound to a specific model for the active engine source. */
export function loadModelThinkingMode(
  modelId: string | null | undefined,
  source = getEngineStorageKey()
): SessionThinkingMode | null {
  const key = normalizeModelThinkingKey(modelId)
  if (!key) return null
  return readTable(MODEL_THINKING_MODES_KEY, source, MAX_MODEL_SLOTS)[key] ?? null
}

/** Persist the thinking mode bound to a specific model so new sessions reuse it automatically. */
export function saveModelThinkingMode(
  modelId: string | null | undefined,
  mode: SessionThinkingMode,
  source = getEngineStorageKey()
): void {
  const key = normalizeModelThinkingKey(modelId)
  if (!key) return
  writeTableEntry(MODEL_THINKING_MODES_KEY, key, mode, source, MAX_MODEL_SLOTS)
}

/** Resolve the effective thinking mode for a model: saved per-model choice or default middle tier. */
export function resolveModelThinkingMode(
  modelId: string | null | undefined,
  supportedEfforts?: readonly string[] | null,
  source = getEngineStorageKey()
): SessionThinkingMode {
  const saved = loadModelThinkingMode(modelId, source)
  if (saved) return saved
  return resolveDefaultReasoningEffort(supportedEfforts)
}
