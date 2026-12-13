export type MediaPlayerZone = 'outside' | 'near' | 'visible'
export type MediaPlayerPhase = 'idle' | 'near' | 'active' | 'retained'

export interface MediaPlayerLifecycle {
  phase: MediaPlayerPhase
  currentTime: number
}

export const initialMediaPlayerLifecycle: MediaPlayerLifecycle = { phase: 'idle', currentTime: 0 }

/** Near-viewport cards keep an already-created element paused, but never start a new load. */
export function transitionMediaPlayer(
  state: MediaPlayerLifecycle,
  zone: MediaPlayerZone,
  userRequested = false
): MediaPlayerLifecycle {
  const loaded = state.phase === 'active' || state.phase === 'retained'
  return {
    ...state,
    phase: zone === 'visible' || userRequested ? 'active' : zone === 'near' && loaded ? 'retained' : zone === 'near' ? 'near' : 'idle'
  }
}

export function mediaPlayerShouldAuthorize(phase: MediaPlayerPhase): boolean {
  return phase === 'active'
}

export function mediaPlayerShouldMount(phase: MediaPlayerPhase, hasStreamUrl: boolean): boolean {
  return phase === 'active' || (phase === 'retained' && hasStreamUrl)
}

export function rememberMediaPlayerPosition(state: MediaPlayerLifecycle, currentTime: number): MediaPlayerLifecycle {
  return Number.isFinite(currentTime) && currentTime >= 0 ? { ...state, currentTime } : state
}

export function restoredMediaPlayerPosition(currentTime: number, duration: number): number {
  if (!Number.isFinite(currentTime) || currentTime <= 0) return 0
  return Number.isFinite(duration) && duration >= 0 ? Math.min(currentTime, duration) : currentTime
}
