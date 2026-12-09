import type { TurnOutputMetrics as SyncedTurnOutputMetrics } from '@shared/turn-output'

export const TURN_OUTPUT_SAMPLE_INTERVAL_MS = 1000
export const TURN_OUTPUT_DATABASE = 'aether-turn-output'
export const TURN_OUTPUT_STORE = 'turns'
export { TURN_OUTPUT_METRICS_SCHEMA_VERSION } from '@shared/turn-output'

export interface TurnOutputMetrics extends SyncedTurnOutputMetrics {
  source: string
  sessionId: string
  turnId: string
  runId?: string
}

/** Match the engine's estimate without bundling a second tokenization rule.
 * Kept fractional: rounding each delta separately would swallow short chunks. */
export function estimateVisibleTokens(text: string): number {
  const chineseCount = text.match(/[一-龥]/g)?.length ?? 0
  return chineseCount * 1.5 + (text.length - chineseCount) * 0.25
}

export interface LegacyTurnOutputMetrics {
  schemaVersion: 1
  source: string
  sessionId: string
  turnId: string
  firstOutputMs?: number
  sampleCharacters?: number
  sampleDurationMs?: number
  measuredAt: number
}

export interface TurnOutputPresentation {
  firstOutputMs?: number
  liveTokensPerSecond?: number
  averageTokensPerSecond?: number
}

export interface TurnOutputIdentity {
  source: string
  sessionId: string
  turnId: string
}
