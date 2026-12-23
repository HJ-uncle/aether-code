export type NoteInsertResult = { ok: true } | { ok: false; reason?: string }
type NoteTarget = (text: string) => NoteInsertResult
export interface NoteComposerModelContext {
  modelId?: string
  defaultModelId?: string
}
export interface NoteTargetOptions {
  /** Returns the active composer's model selection when this target is currently visible. */
  getModelContext?: () => NoteComposerModelContext | null
}

interface RegisteredTarget {
  insert: NoteTarget
  getModelContext?: () => NoteComposerModelContext | null
}

// Home and the current conversation share one composer per renderer window.
const targets = new Map<NoteTarget, RegisteredTarget>()

export function registerNoteTarget(target: NoteTarget, options?: NoteTargetOptions): () => void {
  targets.delete(target)
  targets.set(target, { insert: target, getModelContext: options?.getModelContext })
  return () => {
    targets.delete(target)
  }
}

export function getActiveNoteModelContext(): NoteComposerModelContext | null {
  const registered = [...targets.values()]
  for (let i = registered.length - 1; i >= 0; i -= 1) {
    const context = registered[i].getModelContext?.()
    if (context) return context
  }
  return null
}

export function insertNote(text: string): NoteInsertResult {
  if (!text.trim()) return { ok: false }
  const registered = [...targets.values()]
  let failureReason: string | undefined
  for (let i = registered.length - 1; i >= 0; i -= 1) {
    const result = registered[i].insert(text)
    if (result.ok) return result
    if (!failureReason && result.reason) failureReason = result.reason
  }
  return failureReason ? { ok: false, reason: failureReason } : { ok: false }
}
