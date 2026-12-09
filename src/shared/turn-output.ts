export const TURN_OUTPUT_METRICS_SCHEMA_VERSION = 1

/** Renderer observations persisted with their engine run, never response text. */
export interface TurnOutputMetrics {
  schemaVersion: typeof TURN_OUTPUT_METRICS_SCHEMA_VERSION
  reporter: 'aether-renderer'
  firstOutputMs?: number
  /** Estimated visible-output tokens; providers do not report per-delta counts. */
  sampleTokens?: number
  sampleDurationMs?: number
  measuredAt: number
}

export function normalizeTurnOutputMetrics(raw: unknown): TurnOutputMetrics | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<TurnOutputMetrics>
  if (value.schemaVersion !== TURN_OUTPUT_METRICS_SCHEMA_VERSION || value.reporter !== 'aether-renderer') return undefined
  const finite = (input: unknown, positive = false): input is number => typeof input === 'number' && Number.isFinite(input) && (positive ? input > 0 : input >= 0)
  if (value.firstOutputMs !== undefined && !finite(value.firstOutputMs)) return undefined
  if (value.sampleTokens !== undefined && (!Number.isSafeInteger(value.sampleTokens) || !finite(value.sampleTokens, true))) return undefined
  if (value.sampleDurationMs !== undefined && !finite(value.sampleDurationMs, true)) return undefined
  if ((value.sampleTokens === undefined) !== (value.sampleDurationMs === undefined)) return undefined
  if (!finite(value.measuredAt)) return undefined
  return {
    schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION,
    reporter: 'aether-renderer',
    ...(value.firstOutputMs !== undefined ? { firstOutputMs: value.firstOutputMs } : {}),
    ...(value.sampleTokens !== undefined && value.sampleDurationMs !== undefined
      ? { sampleTokens: value.sampleTokens, sampleDurationMs: value.sampleDurationMs } : {}),
    measuredAt: value.measuredAt
  }
}
