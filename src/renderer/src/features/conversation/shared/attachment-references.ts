import type { ChatAttachment } from '../../../core/engine/useChat'
import { pastedTextLabel } from '../../../../../shared/pasted-text-label'
import type { Mention } from './mention-context'

export const ATTACHMENT_DRAG_TYPE = 'application/x-aether-attachment-reference'

export interface AttachmentReference {
  id: string
  label: string
  file: ChatAttachment
}

/** Legacy receipts need a deterministic identity until they are saved again. */
export function attachmentIdentity(file: Pick<ChatAttachment, 'attachmentId' | 'path'>): string {
  return file.attachmentId || `legacy:${file.path.replace(/\\/g, '/')}`
}

export function attachmentReferences(files: readonly ChatAttachment[]): AttachmentReference[] {
  let image = 0, document = 0
  return files.map(file => ({ id: attachmentIdentity(file), file,
    label: pastedTextLabel(file.name, file.type) ??
      (file.type.startsWith('image/') ? `图${++image}` : `附件${++document}`) }))
}

export function attachmentMention(reference: AttachmentReference): Mention {
  return { source: 'file', origin: 'attachment', attachmentId: reference.id,
    path: reference.file.path, displayText: inlineAttachmentLabel(reference) }
}

export function inlineAttachmentLabel(reference: AttachmentReference): string {
  return pastedTextLabel(reference.file.name, reference.file.type) ??
    (reference.file.type.startsWith('image/') ? reference.label : reference.file.name)
}

/** Deleted inline tags keep their receipts for undo without silently sending their files. */
export function draftAttachmentSelection(files: readonly ChatAttachment[], mentions: readonly Mention[]): ChatAttachment[] {
  return attachmentReferences(files).filter(reference =>
    !reference.file.inlineReference || mentions.some(mention => referencesAttachment(mention, reference)))
    .map(reference => reference.file)
}

export function freezeAttachmentReferences(files: readonly ChatAttachment[]): ChatAttachment[] {
  return attachmentReferences(files).map(({ id, label, file }) => ({ ...file, attachmentId: id, referenceLabel: label }))
}

/** IDs determine order; a stale drop must never discard an upload that just completed. */
export function reorderAttachments(files: readonly ChatAttachment[], ids: readonly string[]): ChatAttachment[] {
  const byId = new Map(files.map(file => [attachmentIdentity(file), file]))
  const ordered: ChatAttachment[] = []
  for (const id of ids) {
    const file = byId.get(id)
    if (file) { ordered.push(file); byId.delete(id) }
  }
  return [...ordered, ...byId.values()]
}

export function setAttachmentInlineState(files: readonly ChatAttachment[], id: string, inlineReference: boolean): ChatAttachment[] {
  let changed = false
  const next = files.map(file => {
    if (attachmentIdentity(file) !== id || file.inlineReference === inlineReference) return file
    changed = true
    return { ...file, inlineReference }
  })
  return changed ? next : [...files]
}

/** Moves an attachment (including source-only pasted text/history) into the strip at an optional card position. */
export function moveAttachmentIntoStripOrder(
  files: readonly ChatAttachment[],
  file: ChatAttachment,
  stripIds: readonly string[],
  target?: { id: string; after: boolean }
): ChatAttachment[] {
  const id = attachmentIdentity(file)
  const existing = files.find(item => attachmentIdentity(item) === id)
  const moved: ChatAttachment = { ...(existing ?? file), inlineReference: false }
  const remaining = files.filter(item => attachmentIdentity(item) !== id)
  let insertAt = -1
  if (target && target.id !== id) {
    const index = remaining.findIndex(item => attachmentIdentity(item) === target.id)
    if (index >= 0) insertAt = index + (target.after ? 1 : 0)
  }
  if (insertAt < 0) {
    let lastStripIndex = -1
    for (const stripId of stripIds) {
      if (stripId === id) continue
      const index = remaining.findIndex(item => attachmentIdentity(item) === stripId)
      if (index > lastStripIndex) lastStripIndex = index
    }
    insertAt = lastStripIndex >= 0 ? lastStripIndex + 1 : 0
  }
  return [...remaining.slice(0, insertAt), moved, ...remaining.slice(insertAt)]
}

export function referencesAttachment(mention: Mention, reference: AttachmentReference): boolean {
  if (mention.source !== 'file' || mention.origin !== 'attachment' || mention.content !== undefined) return false
  const samePath = mention.path?.replace(/\\/g, '/') === reference.file.path.replace(/\\/g, '/')
  // A canvas source may publish several versions under one identity. Match the
  // receipt's path as well so an old reference never borrows a newer thumbnail.
  return mention.attachmentId ? mention.attachmentId === reference.id && samePath : samePath
}
