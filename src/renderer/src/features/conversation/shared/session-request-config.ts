import { normalizeRootRunRequestConfig, type RootRunRequestConfig } from '../../../../../shared/root-run'
import { isDisableReasoningEffort, normalizeReasoningEffort } from '../../../../../shared/reasoning-effort'
import { normalizeSessionThinkingMode, type SessionThinkingMode } from './session-thinking-store'

export type ComposerThinkingMode = SessionThinkingMode | 'on'
export interface SessionRequestSelection {
  anchorRunId?: string
  config: RootRunRequestConfig
  /** Explicit Auto must remove a previous server thinking tier after a reload. */
  omitThinkingMode?: boolean
}
const key = (sessionId: string, source: string): string => 'aether:session-request:' + (source || 'embedded') + ':' + sessionId

export function loadSessionRequestSelection(sessionId: string, source: string): SessionRequestSelection | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(sessionId, source)) || 'null')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    if (record.anchorRunId !== undefined && typeof record.anchorRunId !== 'string') return null
    const config = normalizeRootRunRequestConfig(record.config)
    return config ? { anchorRunId: record.anchorRunId as string | undefined, config, omitThinkingMode: record.omitThinkingMode === true } : null
  } catch { return null }
}
export function saveSessionRequestSelection(sessionId: string, source: string, selection: SessionRequestSelection): void {
  if (!sessionId) return
  try { localStorage.setItem(key(sessionId, source), JSON.stringify(selection)) } catch { /* In-memory choices still work. */ }
}

/** A new external run supersedes unsent local choices anchored to an older run. */
export function resolveSessionRequestConfig(input: {
  serverConfig?: RootRunRequestConfig
  runId?: string
  selection?: SessionRequestSelection | null
  fallbackConfig: RootRunRequestConfig
}): RootRunRequestConfig {
  const base = input.serverConfig ?? input.fallbackConfig
  const overrides = input.selection?.anchorRunId === input.runId ? input.selection?.config : undefined
  const result = { ...base, ...overrides }
  if (input.selection?.anchorRunId === input.runId && input.selection?.omitThinkingMode) delete result.thinkingMode
  return result
}

export function requestedThinkingMode(mode: ComposerThinkingMode): RootRunRequestConfig['thinkingMode'] {
  if (mode === 'on') return true
  const normalized = normalizeSessionThinkingMode(mode)
  if (!normalized || normalized === 'auto') return undefined
  if (normalized === 'off') return false
  return normalized
}
export function composerThinkingMode(value: RootRunRequestConfig['thinkingMode']): ComposerThinkingMode {
  if (value === false) return 'off'
  if (value === true) return 'on'
  if (typeof value === 'string') {
    if (isDisableReasoningEffort(value)) return 'off'
    const normalized = normalizeReasoningEffort(value)
    if (normalized) return normalized
  }
  return 'auto'
}
