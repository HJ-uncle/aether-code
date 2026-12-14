import type { CanvasCamera, CanvasNode, CanvasPoint } from './canvas-board'
import { canvasLod, type CardView } from './canvas-viewport'

export type CanvasOverviewPreview =
  | { kind: 'camera'; camera: CanvasCamera }
  | { kind: 'nodes'; origins: ReadonlyMap<string, CanvasPoint>; delta: CanvasPoint }

export function shouldUseCanvasOverview(
  nodes: readonly CanvasNode[],
  views: ReadonlyMap<string, CardView>,
  preview: CanvasOverviewPreview | null
): boolean {
  if (nodes.length < 2 || !preview || preview.kind === 'nodes' && preview.origins.size !== nodes.length) return false
  // Culling legitimately omits far-offscreen views; never remount them just to decide a preview.
  return nodes.some(node => (views.get(node.id)?.visibility ?? 0) > 0) && nodes.every(node => {
    const view = views.get(node.id)
    if ((view?.visibility ?? 0) > 0 && view?.lod !== 0) return false
    return preview.kind !== 'camera' || canvasLod(node.width * preview.camera.zoom, view?.lod) === 0
  })
}

interface OverviewStyle { fill: string; border: string; selected: boolean }

/** A transient rendering surface only; the complete interactive card DOM remains intact. */
export class CanvasOverview {
  private active = false
  private restoreFrame: number | undefined
  private nodes: readonly CanvasNode[] = []
  private styles = new Map<string, OverviewStyle>()
  private links: Path2D[] = []
  private linkColor = ''

  constructor(private readonly canvas: HTMLCanvasElement, private readonly world: HTMLElement) {}

  paint(nodes: readonly CanvasNode[], camera: CanvasCamera, preview: CanvasOverviewPreview, size: { width: number; height: number }, elements: ReadonlyMap<string, HTMLElement>): void {
    this.cancelRestore()
    const context = this.canvas.getContext('2d')
    if (!context || size.width <= 0 || size.height <= 0) { this.restore(); return }
    if (!this.active || this.nodes !== nodes) this.prepare(nodes, elements)
    this.active = true
    const dpr = window.devicePixelRatio || 1
    const width = Math.max(1, Math.ceil(size.width * dpr)), height = Math.max(1, Math.ceil(size.height * dpr))
    if (this.canvas.width !== width || this.canvas.height !== height) { this.canvas.width = width; this.canvas.height = height }
    this.canvas.style.width = `${size.width}px`; this.canvas.style.height = `${size.height}px`
    this.canvas.hidden = false
    this.world.style.contentVisibility = 'hidden'
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    context.clearRect(0, 0, size.width, size.height)
    const delta = preview.kind === 'nodes' ? preview.delta : { x: 0, y: 0 }
    context.save()
    context.translate(camera.x + delta.x * camera.zoom, camera.y + delta.y * camera.zoom)
    context.scale(camera.zoom, camera.zoom)
    context.strokeStyle = this.linkColor
    context.globalAlpha = 0.65
    context.lineWidth = 1.5
    for (const link of this.links) context.stroke(link)
    context.restore()
    context.globalAlpha = 1
    for (const node of nodes) {
      const at = preview.kind === 'nodes' ? preview.origins.get(node.id) ?? node : node
      const x = camera.x + (at.x + delta.x) * camera.zoom, y = camera.y + (at.y + delta.y) * camera.zoom
      const w = node.width * camera.zoom, h = node.height * camera.zoom
      if (x >= size.width || y >= size.height || x + w <= 0 || y + h <= 0) continue
      const style = this.styles.get(node.id)
      if (!style) continue
      context.fillStyle = style.fill
      context.fillRect(x, y, w, h)
      context.strokeStyle = style.border
      context.lineWidth = style.selected ? 2 : 1
      const inset = style.selected ? 1 : 0.5
      context.strokeRect(x + inset, y + inset, Math.max(0, w - inset * 2), Math.max(0, h - inset * 2))
    }
  }

  restoreAfterFrame(): void {
    // Let React commit the settled cards before resuming their native style and layout work.
    if (!this.active) { this.restore(); return }
    this.restoreFrame ??= requestAnimationFrame(() => {
      this.restoreFrame = undefined
      this.restore()
    })
  }

  restore(): void {
    this.cancelRestore()
    this.active = false
    this.canvas.hidden = true
    this.world.style.contentVisibility = 'visible'
  }

  private cancelRestore(): void {
    if (this.restoreFrame !== undefined) cancelAnimationFrame(this.restoreFrame)
    this.restoreFrame = undefined
  }

  private prepare(nodes: readonly CanvasNode[], elements: ReadonlyMap<string, HTMLElement>): void {
    this.nodes = nodes
    this.styles.clear()
    this.links = []
    const groups = new Map<string, { element: HTMLElement; nodes: CanvasNode[] }>()
    for (const node of nodes) {
      const element = elements.get(node.id)
      if (!element) continue
      const selected = element.classList.contains('is-selected')
      const key = `${element.dataset.canvasNode}:${element.dataset.imageRole}:${element.dataset.mediaKind}:${selected}`
      const group = groups.get(key)
      if (group) group.nodes.push(node)
      else groups.set(key, { element, nodes: [node] })
    }
    for (const { element, nodes: group } of groups.values()) {
      const style = getComputedStyle(element), selected = element.classList.contains('is-selected')
      const resolved = { fill: style.backgroundColor, border: selected ? style.outlineColor : style.borderTopColor, selected }
      for (const node of group) this.styles.set(node.id, resolved)
    }
    for (const edge of this.world.querySelectorAll<SVGPathElement>('[data-canvas-edge]')) {
      const path = edge.getAttribute('d')
      if (path) this.links.push(new Path2D(path))
    }
    this.linkColor = getComputedStyle(this.world.querySelector('[data-canvas-edge]') ?? this.canvas).stroke
  }
}
