import { useSyncExternalStore } from 'react'

const listeners = new Set<() => void>()
let currentNow = Date.now()
let timer: ReturnType<typeof setInterval> | null = null

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    currentNow = Date.now()
    timer = setInterval(() => {
      currentNow = Date.now()
      for (const item of listeners) item()
    }, 1000)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
}

const noopSubscribe = (): (() => void) => () => {}
const getSnapshot = (): number => currentNow

/**
 * Shared 1-second wall-clock subscription for running timers (subagent rows,
 * cards, status bar, turn usage). Uses a single interval across the renderer
 * and automatically stops when no active timer is mounted.
 */
export function useSecondClock(active: boolean): number {
  return useSyncExternalStore(active ? subscribe : noopSubscribe, getSnapshot, getSnapshot)
}
