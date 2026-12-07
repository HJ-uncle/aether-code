import { isImageAssetLocator, isImageSourceAttachment, type ImageAssetLocator, type ImageSourceAttachment } from '../../../../../shared/final-result'
import {
  canvasImageLinks,
  imagePreviewReference,
  type CanvasImage
} from '../../canvas/canvas-board'

export interface AttachmentOriginContext {
  sessionId: string
  messageId: string
  runId?: string
}
/** Pick an immutable original only when its published graph contains actual relations. An attachment
 * path/label/size/hash is never an identity; otherwise keep the existing same-message attachment gallery. */
export function attachmentPreviewOrigin(
  images: readonly CanvasImage[],
  context: AttachmentOriginContext,
  file: { type: string; sourceImage?: ImageAssetLocator; sourceAttachment?: ImageSourceAttachment; attachmentId?: string }
): ImageAssetLocator | undefined {
  if (!context.sessionId || !file.type.startsWith('image/')) return undefined
  const local = images.filter((node) => node.result.sessionId === context.sessionId)
  const links = canvasImageLinks(local)
  const related = (node: CanvasImage): boolean =>
    links.some((edge) => edge.from === node || edge.to === node)
  const locator = (node: CanvasImage): ImageAssetLocator => ({
    runId: node.result.runId,
    assetId: node.result.items[0].assetId
  })
  const bound = new Set<CanvasImage>()
  const binding = isImageSourceAttachment(file.sourceAttachment)
    ? file.sourceAttachment
    : file.attachmentId && context.messageId
      ? { messageId: context.messageId, attachmentId: file.attachmentId }
      : undefined
  if (binding) {
    for (const child of local) {
      if (child.input || (context.runId && child.result.runId !== context.runId)) continue
      let matchedInChild = 0
      for (const entry of child.result.imageInputs ?? []) {
        if (
          entry.sourceAttachment?.messageId !== binding.messageId ||
          entry.sourceAttachment.attachmentId !== binding.attachmentId
        )
          continue
        matchedInChild += 1
        if (matchedInChild > 1) return undefined
        const origin = imagePreviewReference(local, {
          runId: child.result.runId,
          assetId: entry.assetId
        })
        if (origin && links.some((edge) => edge.from === origin && edge.to === child))
          bound.add(origin)
      }
    }
  }
  if (bound.size > 1) return undefined
  const claimed = isImageAssetLocator(file.sourceImage)
    ? imagePreviewReference(local, file.sourceImage)
    : undefined
  const recorded = bound.values().next().value
  if (recorded) return !claimed || claimed === recorded ? locator(recorded) : undefined
  return claimed && related(claimed) ? locator(claimed) : undefined
}
