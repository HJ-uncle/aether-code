import type { CanvasCamera, CanvasNode, CanvasPoint } from './canvas-board'

export type CanvasLod = 0 | 1 | 2
export interface CardView { lod: CanvasLod; visibility: 0 | 1 | 2 }
export interface ViewportSize { width: number; height: number }
const OVERSCAN = 300

export function canvasLod(width: number, previous?: CanvasLod): CanvasLod {
  if (width < 40 || (previous === 0 && width <= 52)) return 0
  if (width >= 360 || (previous === 2 && width > 320)) return 2
  return 1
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
  previous: ReadonlyMap<string, CardView>, position: (node: CanvasNode) => CanvasPoint): ReadonlyMap<string, CardView> {
  let next: Map<string, CardView> | undefined
  for (const node of nodes) {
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
