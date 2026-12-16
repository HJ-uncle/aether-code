export interface ReadRecoveryState { failures: number; delayed: boolean }

// Count settled cycles, not individual requests or observers of a shared read.
export function advanceReadRecovery(previous: ReadRecoveryState, result: 'success' | 'transient-failure' | 'superseded'): ReadRecoveryState {
  if (result === 'superseded') return previous
  const failures = result === 'success' ? 0 : Math.min(30, previous.failures + 1)
  return { failures, delayed: failures >= 2 }
}

export function nextReadDelay(baseDelay: number, failures: number, maxDelay: number): number {
  return Math.min(maxDelay, baseDelay * 2 ** Math.max(0, Math.min(30, failures)))
}
