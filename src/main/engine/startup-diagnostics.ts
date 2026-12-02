import type { EngineSnapshot } from '../../shared/ipc'
import { ConnectionProbeError } from './remote-probe'

export class EmbeddedStartupError extends Error {
  constructor(readonly stage: NonNullable<EngineSnapshot['startupStage']>, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EmbeddedStartupError'
  }
}

/** Retain the known handshake stage, not a response body that could contain secrets. */
export function embeddedStartupStage(error: unknown, fallback: NonNullable<EngineSnapshot['startupStage']> = 'runtime'): NonNullable<EngineSnapshot['startupStage']> {
  const seen = new Set<unknown>()
  let cause: unknown = error
  while (cause && !seen.has(cause)) {
    seen.add(cause)
    if (cause instanceof EmbeddedStartupError) return cause.stage
    if (cause instanceof ConnectionProbeError) return fallback
    cause = cause instanceof Error ? cause.cause : undefined
  }
  return fallback
}
