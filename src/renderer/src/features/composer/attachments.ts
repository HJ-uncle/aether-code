import type { ChatAttachment, ChatMessage } from '../../core/engine/useChat'
import type { ImageSourceAttachment } from '@shared/final-result'
import { INVALID_IMAGE_EDIT_BASE, isImageReferenceMime, requireImageEditBaseAttachment, sameImageEditBase, type ImageEditBase } from '@shared/model-kind'
import { mentionToken, type Mention } from '../conversation/shared/mention-context'
import { attachmentIdentity, attachmentReferences, freezeAttachmentReferences, inlineAttachmentLabel, type AttachmentReference } from '../conversation/shared/attachment-references'

const attachmentKey = (path: string): string => path.replace(/\\/g, '/')

/** Keep upload receipts (including live remote tokens) when history has only a path. */
export function mergeSessionAttachments(...groups: readonly (readonly ChatAttachment[])[]): ChatAttachment[] {
  const files = new Map<string, ChatAttachment>()
  for (const group of groups) for (const file of group) {
    const key = attachmentKey(file.path)
    const first = files.get(key)
    if (!first) { files.set(key, file); continue }
    if (first.attachmentId && file.attachmentId && first.attachmentId !== file.attachmentId) continue
    const metadata = {
      ...(!first.attachmentId && file.attachmentId ? { attachmentId: file.attachmentId } : {}),
      ...(!first.referenceLabel && file.referenceLabel ? { referenceLabel: file.referenceLabel } : {}),
      ...(!first.sourceImage && file.sourceImage ? { sourceImage: file.sourceImage } : {}),
      ...(!first.sourceAttachment && file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {}),
      ...(!first.material && file.material && first.attachmentId && first.attachmentId === file.attachmentId ? { material: file.material } : {}),
      ...(!first.remoteUploadId && file.remoteUploadId ? { remoteUploadId: file.remoteUploadId } : {}),
      ...(!first.sha256 && file.sha256 ? { sha256: file.sha256 } : {})
    }
    if (Object.keys(metadata).length) files.set(key, { ...first, ...metadata })
  }
  return [...files.values()]
}

function isAttachmentReference(mention: Mention): mention is Mention & { path: string } {
  return mention.source === 'file' && Boolean(mention.path) &&
    mention.origin !== 'workspace' && mention.origin !== 'artifact'
}

function needsAttachmentLookup(mention: Mention): mention is Mention & { path: string } {
  return isAttachmentReference(mention) && mention.content === undefined
}

function mentionedAttachment(mention: Mention, files: readonly ChatAttachment[]): ChatAttachment | undefined {
  if (!needsAttachmentLookup(mention)) return undefined
  const path = attachmentKey(mention.path)
  return files.find(file => attachmentKey(file.path) === path &&
    (!mention.attachmentId || mention.attachmentId === attachmentIdentity(file)))
}

/** References select resources for this turn; merely keeping a resource never resends it. */
export function draftAttachments(
  pending: readonly ChatAttachment[],
  sources: readonly ChatAttachment[],
  mentions: readonly Mention[],
  imageEditBase?: ImageEditBase | null
): ChatAttachment[] {
  // Plain text and cleared drafts cannot select history; avoid merging it on every send and render.
  if (!pending.length && !mentions.some(needsAttachmentLookup)) return []
  const files = mergeSessionAttachments(pending, sources)
  const pendingPaths = new Set(pending.map(file => attachmentKey(file.path)))
  const referenced = new Set(mentions.flatMap(mention => mentionedAttachment(mention, files) ?? []))
  const embedded = new Set(mentions.filter(mention => mention.path && mention.content !== undefined)
    .map(mention => attachmentKey(mention.path!)))
  return [
    ...files.filter(file => pendingPaths.has(attachmentKey(file.path)) &&
      (!file.inlineReference || referenced.has(file) || Boolean(imageEditBase && imageEditBase.attachmentId === file.attachmentId))),
    ...[...referenced].filter(file => !pendingPaths.has(attachmentKey(file.path)))
  ].filter(file => !embedded.has(attachmentKey(file.path)))
}

export function draftAttachmentsAfterSubmission(
  current: ChatAttachment[], submitted: readonly ChatAttachment[], clearDraft: boolean
): ChatAttachment[] {
  if (!clearDraft) return current
  const accepted = new Map(submitted.map(file => [attachmentKey(file.path), attachmentIdentity(file)]))
  return current.filter(file => accepted.get(attachmentKey(file.path)) !== attachmentIdentity(file))
}

export function historyImageReferences(current: readonly AttachmentReference[], sources: readonly ChatAttachment[], query: string): AttachmentReference[] {
  const claimed = new Set(current.map(reference => reference.id))
  const paths = new Set(current.map(reference => attachmentKey(reference.file.path)))
  const keyword = query.trim().toLowerCase(), matches: AttachmentReference[] = []
  for (const file of mergeSessionAttachments(sources).reverse()) {
    if (!file.type.startsWith('image/') || !`历史图片 ${file.name}`.toLowerCase().includes(keyword)) continue
    const id = attachmentIdentity(file), path = attachmentKey(file.path)
    if (claimed.has(id) || paths.has(path)) continue
    claimed.add(id); paths.add(path)
    matches.push({ file, id, label: '历史图片' })
    if (matches.length === 12) break
  }
  return matches
}

export function isDraftImageReference(mention: Mention, files: readonly ChatAttachment[]): boolean {
  return mentionedAttachment(mention, files)?.type.startsWith('image/') === true
}

export function imageDraftHasPrompt(text: string, mentions: readonly Mention[]): boolean {
  for (const mention of [...mentions].reverse()) {
    if (!isAttachmentReference(mention) || mention.textOffset === undefined) continue
    const offset = mention.textOffset, token = mentionToken(mention)
    if (text.slice(offset, offset + token.length) === token) text = text.slice(0, offset) + text.slice(offset + token.length)
  }
  return Boolean(text.replace(/​/g, '').trim())
}

export function freezeDraftAttachmentReferences(pending: readonly ChatAttachment[], sources: readonly ChatAttachment[], mentions: readonly Mention[],
  imageEditBase?: ImageEditBase | null): { attachments: ChatAttachment[]; mentions: Mention[] } {
  if (imageEditBase === null) throw new Error(INVALID_IMAGE_EDIT_BASE)
  const files = draftAttachments(pending, sources, mentions, imageEditBase)
  if (imageEditBase) {
    const base = requireImageEditBaseAttachment(imageEditBase, files)
    if (!isImageReferenceMime(base.type)) throw new Error(INVALID_IMAGE_EDIT_BASE)
  }
  const attachments = freezeAttachmentReferences(files)
  if (imageEditBase) requireImageEditBaseAttachment(imageEditBase, attachments)
  const references = attachmentReferences(attachments)
  return { attachments, mentions: mentions.map(mention => {
    if (!needsAttachmentLookup(mention)) return mention
    const file = mentionedAttachment(mention, files)
    if (!file) {
      if (mention.origin === 'attachment' && mention.attachmentId) throw new Error('这条附件引用已不可用，请在输入框中重新选择。')
      return mention
    }
    const reference = references[files.indexOf(file)]
    return file.type.startsWith('image/') ? { ...mention, origin: 'attachment', attachmentId: reference.id, displayText: inlineAttachmentLabel(reference) } : mention
  }) }
}

export function restoreImageEditBase(current: ImageEditBase | null | undefined, incoming: ImageEditBase | null | undefined): ImageEditBase | null | undefined {
  if (incoming === undefined) return current
  if (current !== undefined && !sameImageEditBase(current, incoming))
    throw new Error('当前草稿已有不同的底图。请先解除底图，再把这条消息添加到输入框。')
  return incoming
}

/** Inline resource references stay inline when a sent turn is restored for editing. */
export function restoreSessionAttachments(
  pending: readonly ChatAttachment[],
  sources: readonly ChatAttachment[],
  incoming: readonly ChatAttachment[],
  mentions: readonly Mention[],
  imageEditBase?: ImageEditBase | null
): { attachments: ChatAttachment[]; sources: ChatAttachment[] } {
  const references = mentions.filter(isAttachmentReference)
  const embedded = new Set(references.filter(mention => mention.content !== undefined)
    .map(mention => attachmentKey(mention.path)))
  const referenced = new Set(references.flatMap(mention => mentionedAttachment(mention, incoming) ?? []))
  const restored = incoming.flatMap(file => {
    if (embedded.has(attachmentKey(file.path))) return []
    if (imageEditBase && imageEditBase.attachmentId === file.attachmentId) return [{ ...file, inlineReference: true }]
    if (!referenced.has(file)) return [file]
    return file.type.startsWith('image/') ? [{ ...file, inlineReference: true }] : []
  })
  return {
    attachments: mergeSessionAttachments(pending, restored),
    sources: mergeSessionAttachments(sources, incoming)
  }
}

/** Index unambiguous canonical sourceAttachment bindings already published in this session's image results. */
export function publishedAttachmentSources(messages: readonly ChatMessage[]): ReadonlyMap<string, ImageSourceAttachment> {
  const bindings = new Map<string, ImageSourceAttachment | null>()
  for (const message of messages) {
    if (message.role !== 'assistant' || message.finalResult?.presentation !== 'generated-image') continue
    for (const input of message.finalResult.imageInputs ?? []) {
      if (input.sourceImage || !input.sourceAttachment) continue
      const { messageId, attachmentId } = input.sourceAttachment
      const existing = bindings.get(attachmentId)
      if (existing === undefined) bindings.set(attachmentId, { messageId, attachmentId })
      else if (existing && existing.messageId !== messageId) bindings.set(attachmentId, null)
    }
  }
  const resolved = new Map<string, ImageSourceAttachment>()
  for (const [id, binding] of bindings) if (binding) resolved.set(id, binding)
  return resolved
}

export function attachPublishedSources(
  attachments: readonly ChatAttachment[],
  published: ReadonlyMap<string, ImageSourceAttachment>
): ChatAttachment[] {
  if (!published.size) return [...attachments]
  let changed = false
  const next = attachments.map(file => {
    if (file.sourceImage || file.sourceAttachment || !file.attachmentId) return file
    const binding = published.get(file.attachmentId)
    if (!binding) return file
    changed = true
    return { ...file, sourceAttachment: binding }
  })
  return changed ? next : [...attachments]
}

export function sessionMessageAttachments(messages: readonly ChatMessage[]): ChatAttachment[] {
  const published = publishedAttachmentSources(messages)
  return attachPublishedSources(
    mergeSessionAttachments(...messages.filter(message => message.role === 'user').map(message => message.attachments ?? [])),
    published
  )
}
