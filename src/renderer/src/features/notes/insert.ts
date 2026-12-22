export type NoteInsertResult = { ok: true } | { ok: false; reason?: string }
type NoteTarget = (text: string) => NoteInsertResult

// Home and the current conversation share one composer per renderer window.
let currentTarget: NoteTarget | undefined

export function registerNoteTarget(target: NoteTarget): () => void {
  currentTarget = target
  return () => {
    if (currentTarget === target) currentTarget = undefined
  }
}

export function insertNote(text: string): NoteInsertResult {
  if (!text.trim() || !currentTarget) return { ok: false }
  return currentTarget(text)
}
