type NoteTarget = (text: string) => boolean

// Home and the current conversation share one composer per renderer window.
let currentTarget: NoteTarget | undefined

export function registerNoteTarget(target: NoteTarget): () => void {
  currentTarget = target
  return () => {
    if (currentTarget === target) currentTarget = undefined
  }
}

export function insertNote(text: string): boolean {
  return Boolean(text.trim()) && !!currentTarget?.(text)
}
