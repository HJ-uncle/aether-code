import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { attachmentIdentity, attachmentMention, attachmentReferences, referencesAttachment, type AttachmentReference } from './attachment-references'
import { isResourceMention, isStoredMention, mentionToken, type Mention } from './mention-context'
import { toolkitName } from '@shared/toolkits'

export const ATTACHMENT_CHIP_DRAG_TYPE = 'application/x-aether-attachment-chip'
export const ATTACHMENT_CLIPBOARD_TYPE = 'application/x-aether-attachment-clipboard'

export interface MentionClipboardAttachment {
  attachmentId: string
  file: ChatAttachment
}

export interface MentionClipboardSnapshot {
  token: string
  draft: { text: string; mentions: Mention[] }
  scope: string
  engineSource: number
  sourceSessionId?: string
  sourceRoot: string | null
  attachments: MentionClipboardAttachment[]
  plainText?: string
}

// Keep the latest structured snapshot at module scope so copying an attachment
// chip in one session and pasting it into another session survives draftScope
// switches while still requiring the matching opaque clipboard token.
let activeAttachmentClipboard: MentionClipboardSnapshot | null = null

function normalizeClipboardText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function saveAttachmentClipboard(snapshot: MentionClipboardSnapshot): void {
  activeAttachmentClipboard = snapshot
}

export function clearAttachmentClipboard(): void {
  activeAttachmentClipboard = null
}

export function readAttachmentClipboard(token: string): MentionClipboardSnapshot | null {
  return token && activeAttachmentClipboard?.token === token ? activeAttachmentClipboard : null
}

export function readAttachmentClipboardByPlainText(plainText: string): MentionClipboardSnapshot | null {
  if (!plainText || !activeAttachmentClipboard?.plainText) return null
  return normalizeClipboardText(activeAttachmentClipboard.plainText) === normalizeClipboardText(plainText)
    ? activeAttachmentClipboard
    : null
}

/** Collect unique attachment files referenced by a copied draft in first-seen order. */
export function clipboardAttachmentsForDraft(
  draft: { text: string; mentions: readonly Mention[] },
  references: readonly AttachmentReference[]
): MentionClipboardAttachment[] {
  const seen = new Set<string>()
  const result: MentionClipboardAttachment[] = []
  for (const mention of draft.mentions) {
    if (mention.origin !== 'attachment' || mention.content !== undefined) continue
    const reference = references.find(item => referencesAttachment(mention, item))
    if (!reference || seen.has(reference.id)) continue
    seen.add(reference.id)
    result.push({ attachmentId: reference.id, file: reference.file })
  }
  return result
}

/** Human-readable plain-text fallback for external apps instead of internal
 * `@.ae/attachments/...-uuid.txt` paths. In-app paste uses the structured token. */
export function formatClipboardPlainText(draft: { text: string; mentions: readonly Mention[] }): string {
  let text = '', cursor = 0
  for (const mention of draft.mentions) {
    if (mention.origin !== 'attachment' || mention.content !== undefined) continue
    const token = mentionToken(mention), start = mention.textOffset
    if (start === undefined || start < cursor || draft.text.slice(start, start + token.length) !== token) continue
    text += draft.text.slice(cursor, start)
    text += `@${mention.displayText}`
    cursor = start + token.length
  }
  return text + draft.text.slice(cursor)
}

/** Transfer data selects an existing resource; it never supplies paths or markup. */
export function attachmentDropReference(raw: string, references: readonly AttachmentReference[]): AttachmentReference | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string') return undefined
    return references.find(reference => reference.id === value.id)
  } catch { return undefined }
}

export function attachmentDragKey(raw: string, owner: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || !('owner' in value) || value.owner !== owner ||
      !('key' in value) || typeof value.key !== 'string') return undefined
    return value.key
  } catch { return undefined }
}

/** Only a locally captured, same-session clipboard snapshot reaches this function.
 * Keep authored resource/toolkit chips; rebind attachment IDs so removed files cannot revive.
 * Text and Agent tokens never become executable selectors through this path. */
export function rebindAttachmentClipboard(draft: { text: string; mentions: readonly Mention[] }, references: readonly AttachmentReference[]):
  { text: string; mentions: Mention[] } | null {
  let text = '', cursor = 0
  const mentions: Mention[] = []
  for (const mention of draft.mentions) {
    const toolkit = mention.source === 'toolkit'
    const resource = isResourceMention(mention), binding = toolkit || resource
    const inlineContent = mention.content !== undefined && !mention.path
    if (!binding && !inlineContent && (mention.origin !== 'attachment' || mention.content !== undefined)) continue
    if (binding && !isStoredMention(mention)) return null
    const token = mentionToken(mention), start = mention.textOffset
    if (start === undefined || start < cursor || draft.text.slice(start, start + token.length) !== token) return null
    const reference = (binding || inlineContent) ? undefined : references.find(item => referencesAttachment(mention, item))
    if (!binding && !inlineContent && !reference) return null
    text += draft.text.slice(cursor, start)
    const rebound: Mention = toolkit ? { source: 'toolkit', path: mention.path, displayText: toolkitName(mention.path!) }
      : resource ? { source: mention.source, path: mention.path, displayText: mention.displayText }
      : inlineContent ? { ...mention }
      : attachmentMention(reference!)
    mentions.push({ ...rebound, textOffset: text.length })
    text += mentionToken(rebound)
    cursor = start + token.length
  }
  if (!mentions.length) return null
  return { text: text + draft.text.slice(cursor), mentions }
}

/** Rebind a copied draft after cloning its attachment files into another session. */
export function remapCrossSessionClipboard(
  draft: { text: string; mentions: readonly Mention[] },
  importedBySourceId: ReadonlyMap<string, ChatAttachment>,
  existingTargetFiles: readonly ChatAttachment[] = []
): { text: string; mentions: Mention[] } | null {
  const combined: ChatAttachment[] = []
  const seen = new Set<string>()
  for (const file of [...existingTargetFiles, ...importedBySourceId.values()]) {
    const id = attachmentIdentity(file)
    if (seen.has(id)) continue
    seen.add(id)
    combined.push(file)
  }
  const targetReferences = attachmentReferences(combined)
  const targetById = new Map(targetReferences.map(reference => [reference.id, reference]))
  let text = '', cursor = 0
  const mentions: Mention[] = []
  for (const mention of draft.mentions) {
    const toolkit = mention.source === 'toolkit'
    const resource = isResourceMention(mention), binding = toolkit || resource
    const inlineContent = mention.content !== undefined && !mention.path
    if (!binding && !inlineContent && (mention.origin !== 'attachment' || mention.content !== undefined)) continue
    if (binding && !isStoredMention(mention)) return null
    const token = mentionToken(mention), start = mention.textOffset
    if (start === undefined || start < cursor || draft.text.slice(start, start + token.length) !== token) return null
    let rebound: Mention
    if (toolkit) {
      rebound = { source: 'toolkit', path: mention.path, displayText: toolkitName(mention.path!) }
    } else if (inlineContent) {
      rebound = { ...mention }
    } else if (resource) {
      rebound = { source: mention.source, path: mention.path, displayText: mention.displayText }
    } else {
      const sourceId = mention.attachmentId || (mention.path ? `legacy:${mention.path.replace(/\\/g, '/')}` : '')
      const imported = sourceId ? importedBySourceId.get(sourceId) : undefined
      const reference = imported ? targetById.get(attachmentIdentity(imported)) : undefined
      if (!reference) return null
      rebound = attachmentMention(reference)
    }
    text += draft.text.slice(cursor, start)
    mentions.push({ ...rebound, textOffset: text.length })
    text += mentionToken(rebound)
    cursor = start + token.length
  }
  if (!mentions.length) return null
  return { text: text + draft.text.slice(cursor), mentions }
}

export function inlineAttachmentDragId(raw: string): string | null {
  if (!raw) return null
  let parsed: Record<string, unknown>
  try { parsed = JSON.parse(raw) as Record<string, unknown> } catch { return null }
  return typeof parsed.attachmentId === 'string' && parsed.attachmentId ? parsed.attachmentId : null
}
