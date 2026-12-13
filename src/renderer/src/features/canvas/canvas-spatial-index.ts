export interface SpatialCanvasBox { id: string; x: number; y: number; width: number; height: number }
export interface SpatialQueryBox { x: number; y: number; width: number; height: number }

export class CanvasNodeIndex<T extends { id: string }> {
  private nodes: readonly T[] = []
  private readonly byId = new Map<string, T>()
  private readonly indices = new Map<string, number>()
  setNodes(nodes: readonly T[]): this {
    if (nodes === this.nodes) return this
    this.nodes = nodes
    this.byId.clear(); this.indices.clear()
    for (let index = 0; index < nodes.length; index++) {
      this.byId.set(nodes[index].id, nodes[index]); this.indices.set(nodes[index].id, index)
    }
    return this
  }
  upsert(node: T): void {
    if (!this.byId.has(node.id)) this.indices.set(node.id, this.indices.size)
    this.byId.set(node.id, node)
  }
  get(id: string | null | undefined): T | undefined { return id == null ? undefined : this.byId.get(id) }
  has(id: string): boolean { return this.byId.has(id) }
  indexOf(id: string): number { return this.indices.get(id) ?? -1 }
}

const CELL_SIZE = 512
const cell = (value: number): number => Math.floor(value / CELL_SIZE)
const key = (x: number, y: number): string => `${x},${y}`

/** Geometry is a projection of the immutable board snapshot; queries preserve board order. */
export class CanvasSpatialIndex<T extends SpatialCanvasBox> {
  private nodes: readonly T[] = []
  private readonly byId = new Map<string, T>()
  private readonly positions = new Map<string, T>()
  private readonly indices = new Map<string, number>()
  private readonly cells = new Map<string, Set<string>>()
  private readonly memberships = new Map<string, string[]>()
  private readonly unindexed = new Set<string>()
  private placementTurnId?: string
  private placementPeers: readonly T[] = []
  private placementBounds?: { left: number; top: number; right: number; bottom: number }
  private bottom = 0

  get size(): number { return this.byId.size }
  get(id: string): T | undefined { return this.positions.get(id) }
  has(id: string): boolean { return this.byId.has(id) }
  all(): readonly T[] { return [...this.positions.values()].sort((a, b) => (this.indices.get(a.id) ?? 0) - (this.indices.get(b.id) ?? 0)) }

  setNodes(nodes: readonly T[]): void {
    if (nodes === this.nodes) return
    this.nodes = nodes
    this.byId.clear(); this.positions.clear(); this.indices.clear()
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index]
      this.byId.set(node.id, node); this.positions.set(node.id, node); this.indices.set(node.id, index)
    }
    this.rebuild()
  }

  clone(): CanvasSpatialIndex<T> {
    const copy = new CanvasSpatialIndex<T>()
    copy.setNodes(this.all())
    return copy
  }

  updatePosition(id: string, point: { x: number; y: number }): void {
    const node = this.positions.get(id)
    if (!node || (node.x === point.x && node.y === point.y)) return
    this.upsert({ ...node, x: point.x, y: point.y })
  }

  upsert(node: T): void {
    this.placementTurnId = undefined
    const previous = this.positions.get(node.id)
    if (!previous) this.indices.set(node.id, this.indices.size)
    this.byId.set(node.id, node); this.positions.set(node.id, node)
    this.bottom = Math.max(this.bottom, node.y + node.height)
    if (!previous || previous.x !== node.x || previous.y !== node.y || previous.width !== node.width || previous.height !== node.height) this.reinsert(node)
  }

  remove(id: string): void {
    const removedIndex = this.indices.get(id), removed = this.positions.get(id)
    if (removedIndex === undefined || !removed) return
    this.byId.delete(id); this.positions.delete(id); this.indices.delete(id)
    for (const [otherId, index] of this.indices) if (index > removedIndex) this.indices.set(otherId, index - 1)
    for (const membership of this.memberships.get(id) ?? []) this.cells.get(membership)?.delete(id)
    this.memberships.delete(id)
    this.unindexed.delete(id)
    this.placementTurnId = undefined
    if (removed.y + removed.height >= this.bottom) {
      this.bottom = 0
      for (const node of this.positions.values()) this.bottom = Math.max(this.bottom, node.y + node.height)
    }
  }

  query(box: SpatialQueryBox, gap = 0): T[] {
    if (![box.x, box.y, box.width, box.height, gap].every(Number.isFinite)) return []
    const x2 = box.x + box.width, y2 = box.y + box.height
    if (![x2, y2].every(Number.isFinite)) return this.all().filter(node => boxesOverlap(box, node, gap))
    const left = cell(Math.min(box.x, x2) - gap), right = cell(Math.max(box.x, x2) + gap)
    const top = cell(Math.min(box.y, y2) - gap), bottom = cell(Math.max(box.y, y2) + gap)
    // Overflowed or very large world bounds must not make a query allocate an enormous grid.
    if (![left, right, top, bottom].every(Number.isSafeInteger) || (right - left + 1) * (bottom - top + 1) > Math.max(4096, this.size * 16)) return this.all().filter(node => boxesOverlap(box, node, gap))
    const found = new Set<string>()
    for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++) {
      for (const id of this.cells.get(key(x, y)) ?? []) found.add(id)
    }
    const hits: { node: T; index: number }[] = []
    for (const id of this.unindexed) {
      const node = this.positions.get(id)
      if (node && boxesOverlap(box, node, gap)) found.add(id)
    }
    for (const id of found) {
      const positioned = this.positions.get(id), index = this.indices.get(id)
      if (positioned && index !== undefined && boxesOverlap(box, positioned, gap)) hits.push({ node: positioned, index })
    }
    return hits.sort((a, b) => a.index - b.index).map(hit => hit.node)
  }

  placement(turnId?: string): { peers: readonly T[]; bounds?: { left: number; top: number; right: number; bottom: number } } {
    if (turnId !== this.placementTurnId) {
      this.placementTurnId = turnId
      this.placementPeers = turnId ? this.all().filter(box => (box as T & { turnId?: string }).turnId === turnId) : []
      this.placementBounds = undefined
    }
    if (!this.placementBounds && this.placementPeers.length) {
      this.placementBounds = {
        left: Math.min(...this.placementPeers.map(box => box.x)), top: Math.min(...this.placementPeers.map(box => box.y)),
        right: Math.max(...this.placementPeers.map(box => box.x + box.width)), bottom: Math.max(...this.placementPeers.map(box => box.y + box.height))
      }
    }
    return { peers: this.placementPeers, bounds: this.placementBounds }
  }

  maxBottom(): number { return this.bottom }

  private rebuild(): void {
    this.cells.clear(); this.memberships.clear(); this.unindexed.clear(); this.bottom = 0
    this.placementTurnId = undefined
    for (const node of this.positions.values()) this.reinsert(node)
    for (const node of this.positions.values()) this.bottom = Math.max(this.bottom, node.y + node.height)
  }

  private reinsert(node: T): void {
    for (const membership of this.memberships.get(node.id) ?? []) this.cells.get(membership)?.delete(node.id)
    const memberships: string[] = []
    this.unindexed.delete(node.id)
    const left = cell(node.x), right = cell(node.x + node.width), top = cell(node.y), bottom = cell(node.y + node.height)
    // Huge but finite coordinates remain queryable through the linear fallback; do not allocate an unbounded grid.
    if (![left, right, top, bottom].every(Number.isSafeInteger) || (right - left + 1) * (bottom - top + 1) > 4096) {
      this.memberships.set(node.id, [])
      this.unindexed.add(node.id)
      return
    }
    for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++) {
      const membership = key(x, y)
      let members = this.cells.get(membership)
      if (!members) { members = new Set(); this.cells.set(membership, members) }
      members.add(node.id); memberships.push(membership)
    }
    this.memberships.set(node.id, memberships)
  }
}

export function boxesOverlap(a: SpatialQueryBox, b: SpatialQueryBox, gap = 0): boolean {
  return a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y
}

export interface SpatialPlacement {
  turnId?: string
  preferred?: { x: number; y: number; keepColumn: boolean }
  reference?: SpatialQueryBox
}

/** Same placement priority as the original algorithm, without rescanning every box for collisions. */
export function placeSpatialCanvasBox<T extends SpatialCanvasBox & { turnId?: string }>(
  index: CanvasSpatialIndex<T>, size: { width: number; height: number },
  fallbackOrigin: { x: number; y: number }, placement: SpatialPlacement = {}
): SpatialQueryBox {
  const { bounds } = index.placement(placement.turnId)
  const find = (origin: { x: number; y: number }, keepColumn = false): { x: number; y: number } => {
    let x = origin.x, y = origin.y
    for (let i = 0; i <= index.size; i++) {
      const hit = index.query({ x, y, ...size }, 20)[0]
      if (!hit) return { x, y }
      if (keepColumn) { y = hit.y + hit.height + 20; continue }
      x = hit.x + hit.width + 20
      if (x - origin.x > 650) { x = origin.x; y = Math.max(y + size.height + 20, hit.y + hit.height + 20) }
    }
    return { x: origin.x, y: index.maxBottom() + 20 }
  }
  const boxAt = (point: { x: number; y: number }): SpatialQueryBox => ({ ...point, ...size })
  if (placement.preferred) return boxAt(find(placement.preferred, placement.preferred.keepColumn))
  const reference = placement.reference
  const candidates = reference ? [
    { x: reference.x + reference.width + 72, y: reference.y }, { x: reference.x, y: reference.y + reference.height + 20 },
    { x: reference.x - size.width - 72, y: reference.y }, { x: reference.x, y: reference.y - size.height - 20 }
  ] : bounds ? [
    { x: bounds.right + 20, y: bounds.top }, { x: bounds.left, y: bounds.bottom + 20 },
    { x: bounds.left - size.width - 20, y: bounds.top }, { x: bounds.left, y: bounds.top - size.height - 20 }
  ] : []
  for (const candidate of candidates) if (!index.query(boxAt(candidate), 20).length) return boxAt(candidate)
  return boxAt(find(candidates[0] ?? fallbackOrigin, candidates.length > 0))
}

export function shouldRetainCanvasCard(view: { visibility: number }, interaction: {
  selected?: boolean; focused?: boolean; dragging?: boolean; expanded?: boolean
}): boolean {
  return view.visibility > 0 || Boolean(interaction.selected || interaction.focused || interaction.dragging || interaction.expanded)
}

export function windowCanvasNodes<T extends { id: string }>(nodes: readonly T[], views: ReadonlyMap<string, { visibility: number }>,
  interaction: (node: T) => {
    selected?: boolean; focused?: boolean; dragging?: boolean; expanded?: boolean
  }, threshold = 200, windowed = nodes.length > threshold): readonly T[] {
  if (!windowed) return nodes
  return nodes.filter(node => shouldRetainCanvasCard(views.get(node.id) ?? { visibility: 0 }, interaction(node)))
}
