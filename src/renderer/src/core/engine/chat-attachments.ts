import { isImageAssetLocator, isImageSourceAttachment } from '../../../../shared/final-result'
import type { ChatAttachment } from './useChat'

export function isImageAttachment(file: { type?: unknown } | null | undefined): boolean {
  return typeof file?.type === 'string' && file.type.startsWith('image/')
}

/** Live and snapshot user rows bypass the strict archive envelope. Keep their
 * valid attachments displayable without trusting malformed rendering fields. */
export function displayHistoryAttachments(value: unknown): ChatAttachment[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const file = item as Record<string, unknown>
    if (typeof file.name !== 'string' || !file.name) return []
    const type = typeof file.type === 'string' ? file.type : ''
    const displayName = typeof file.displayName === 'string' && file.displayName ? file.displayName : undefined
    return [{
      path: file.name,
      name: displayName ?? (file.name.replace(/\\/g, '/').split('/').at(-1) || file.name),
      type,
      size: typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0 ? file.size : 0,
      ...(isImageAssetLocator(file.sourceImage) ? { sourceImage: file.sourceImage } : {}),
      ...(isImageSourceAttachment(file.sourceAttachment)
        ? { sourceAttachment: { messageId: file.sourceAttachment.messageId, attachmentId: file.sourceAttachment.attachmentId } }
        : {}),
      ...(typeof file.attachmentId === 'string' && file.attachmentId ? { attachmentId: file.attachmentId } : {}),
      ...(typeof file.referenceLabel === 'string' && file.referenceLabel ? { referenceLabel: file.referenceLabel } : {})
    }]
  })
}
