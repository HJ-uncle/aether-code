import type { CanvasCamera, CanvasNode, CanvasPoint } from './canvas-board'
import type { CanvasSpatialIndex } from './canvas-spatial-index'

export type CanvasLod = 0 | 1 | 2
export interface CardView { lod: CanvasLod; visibility: 0 | 1 | 2 }
export interface ViewportSize { width: number; height: number }
export interface CanvasBoxLike { x: number; y: number; width: number; height: number }
const OVERSCAN = 300
const LINK_OVERSCAN = 480

export function canvasLod(width: number, previous?: CanvasLod): CanvasLod {
  if (width < 40 || (previous === 0 && width <= 52)) return 0
  if (width >= 360 || (previous === 2 && width > 320)) return 2
  return 1
}

export function canvasEdgeVisible(
  from: CanvasBoxLike,
  to: CanvasBoxLike,
  camera: CanvasCamera,
  viewport: ViewportSize,
  overscan = LINK_OVERSCAN
): boolean {
  if (viewport.width <= 0 || viewport.height <= 0) return true
  const minX = Math.min(from.x, to.x)
  const minY = Math.min(from.y, to.y)
  const maxX = Math.max(from.x + from.width, to.x + to.width)
  const maxY = Math.max(from.y + from.height, to.y + to.height)
  const left = camera.x + minX * camera.zoom
  const top = camera.y + minY * camera.zoom
  const right = camera.x + maxX * camera.zoom
  const bottom = camera.y + maxY * camera.zoom
  return left < viewport.width + overscan && top < viewport.height + overscan && right > -overscan && bottom > -overscan
}

export function canvasVisibleLinks<T extends { from: CanvasBoxLike; to: CanvasBoxLike }>(
  links: readonly T[],
  camera: CanvasCamera,
  viewport: ViewportSize,
  overscan = LINK_OVERSCAN
): T[] {
  if (!links.length || viewport.width <= 0 || viewport.height <= 0) return [...links]
  return links.filter(link => canvasEdgeVisible(link.from, link.to, camera, viewport, overscan))
}

export function canvasCardView(node: CanvasNode, at: CanvasPoint, camera: CanvasCamera, viewport: ViewportSize, previous?: CanvasLod): CardView {
  const lod = canvasLod(node.width * camera.zoom, previous)
  if (viewport.width <= 0 || viewport.height <= 0) return { lod, visibility: 0 }
  const x = camera.x + at.x * camera.zoom, y = camera.y + at.y * camera.zoom
  const right = x + node.width * camera.zoom, bottom = y + node.height * camera.zoom
  const inside = x < viewport.width && y < viewport.height && right > 0 && bottom > 0
  const near = x < viewport.width + OVERSCAN && y < viewport.height + OVERSCAN && right > -OVERSCAN && bottom > -OVERSCAN
  return { lod, visibility: inside ? 2 : near ? 1 : 0 }
}

export function canvasCardViews(nodes: readonly CanvasNode[], camera: CanvasCamera, viewport: ViewportSize,
  previous: ReadonlyMap<string, CardView>, position: (node: CanvasNode) => CanvasPoint,
  spatial?: CanvasSpatialIndex<CanvasNode>, retained?: ReadonlySet<string>): ReadonlyMap<string, CardView> {
  let next: Map<string, CardView> | undefined
  if (spatial && nodes.length > 200 && viewport.width > 0 && viewport.height > 0) {
    const near = spatial.query({ x: (-OVERSCAN - camera.x) / camera.zoom, y: (-OVERSCAN - camera.y) / camera.zoom,
      width: (viewport.width + 2 * OVERSCAN) / camera.zoom, height: (viewport.height + 2 * OVERSCAN) / camera.zoom })
    const candidates = new Map(near.map(node => [node.id, node]))
    for (const id of retained ?? []) {
      const node = spatial.get(id)
      if (node) candidates.set(id, node)
    }
    for (const [id, node] of candidates) {
      const old = previous.get(id)
      const view = canvasCardView(node, position(node), camera, viewport, old?.lod)
      if (!old || old.lod !== view.lod || old.visibility !== view.visibility) {
        next ??= new Map(previous)
        next.set(id, view)
      }
    }
    for (const [id, view] of previous) {
      if (view.visibility === 0 || candidates.has(id)) continue
      next ??= new Map(previous)
      next.set(id, { ...view, visibility: 0 })
    }
  } else for (const node of nodes) {
    const old = previous.get(node.id)
    const view = canvasCardView(node, position(node), camera, viewport, old?.lod)
    if (!old || old.lod !== view.lod || old.visibility !== view.visibility) {
      next ??= new Map(previous)
      next.set(node.id, view)
    }
  }
  if ((next ?? previous).size > nodes.length) {
    const live = new Set(nodes.map(node => node.id))
    next ??= new Map(previous)
    for (const id of next.keys()) if (!live.has(id)) next.delete(id)
  }
  return next ?? previous
}
