export type SessionTerminalAction = 'toggle' | 'new'

const listeners = new Set<(action: SessionTerminalAction) => void>()

/** Global terminal commands target the active session. */
export function requestSessionTerminal(action: SessionTerminalAction): void {
  for (const listener of listeners) listener(action)
}

export function onSessionTerminalRequest(listener: (action: SessionTerminalAction) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
