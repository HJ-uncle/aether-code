import type { CanvasImage, CanvasNode } from './canvas-board'

export const MAX_REFERENCE_THUMBNAIL_PREWARM = 16

/** A bounded idle read is only for actual reference snapshots, not every visible original. */
export function referenceThumbnailsToPrewarm(nodes: readonly CanvasNode[]): CanvasImage[] {
  return nodes.filter((node): node is CanvasImage => node.kind === 'image' && Boolean(node.input))
    .sort((a, b) => (b.runSeq ?? -1) - (a.runSeq ?? -1) || b.result.publishedAt - a.result.publishedAt)
    .slice(0, MAX_REFERENCE_THUMBNAIL_PREWARM)
}
