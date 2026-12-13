/** The native adapter publishes only already-resolved, enabled keybindings. */
let shortcuts = new Map<string, string>()

function normalizeKeybinding(key: string): string {
  let ctrl = false
  let alt = false
  let shift = false
  let name = ''
  for (const token of key.toLowerCase().split('+')) {
    if (token === 'ctrl' || token === 'cmd' || token === 'meta') ctrl = true
    else if (token === 'alt') alt = true
    else if (token === 'shift') shift = true
    else name = token
  }
  return [...(ctrl ? ['ctrl'] : []), ...(alt ? ['alt'] : []), ...(shift ? ['shift'] : []), name].join('+')
}

export function setNativeMenuShortcuts(value: ReadonlyMap<string, string>): void {
  shortcuts = new Map([...value].map(([command, key]) => [command, normalizeKeybinding(key)]))
}

export function clearNativeMenuShortcuts(): void { shortcuts = new Map() }

export function shouldDeferToNativeMenu(command: string, event: KeyboardEvent): boolean {
  if (!navigator.platform.toLowerCase().includes('mac')) return false
  const key = event.key === ' ' ? 'space' : event.key.toLowerCase()
  if (['control', 'shift', 'alt', 'meta', 'capslock', 'numlock', 'scrolllock', 'fn', 'fnlock'].includes(key)) return false
  const serialized = [...(event.metaKey ? ['ctrl'] : []), ...(event.altKey ? ['alt'] : []), ...(event.shiftKey ? ['shift'] : []), key].join('+')
  return shortcuts.get(command) === serialized
}
