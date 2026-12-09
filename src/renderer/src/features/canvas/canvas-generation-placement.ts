export interface CanvasGenerationBox { x: number; y: number; width: number; height: number; turnId?: string }
export interface CanvasGenerationPlacement {
  turnId?: string
  preferred?: { x: number; y: number; keepColumn: boolean }
  reference?: CanvasGenerationBox
}

const GAP = 20, LINE_GAP = 72
const collides = (a: CanvasGenerationBox, b: CanvasGenerationBox): boolean =>
  a.x < b.x + b.width + GAP && a.x + a.width + GAP > b.x && a.y < b.y + b.height + GAP && a.y + a.height + GAP > b.y

/** Only automatic first placement supplies a turn/reference hint. This returns one new
 * box and never mutates existing cards or their lineage. */
export function placeCanvasGeneration(size: { width: number; height: number },
  occupied: readonly CanvasGenerationBox[], fallbackOrigin: { x: number; y: number },
  placement: CanvasGenerationPlacement = {}): CanvasGenerationBox {
  const peers = placement.turnId ? occupied.filter(box => box.turnId === placement.turnId) : []
  const bounds = peers.length ? {
    left: Math.min(...peers.map(box => box.x)), top: Math.min(...peers.map(box => box.y)),
    right: Math.max(...peers.map(box => box.x + box.width)), bottom: Math.max(...peers.map(box => box.y + box.height))
  } : undefined
  const find = (origin: { x: number; y: number }, keepColumn = false): { x: number; y: number } => {
    let x = origin.x, y = origin.y
    for (let index = 0; index <= occupied.length; index++) {
      const hit = occupied.find(box => collides({ x, y, ...size }, box))
      if (!hit) return { x, y }
      if (keepColumn) { y = hit.y + hit.height + GAP; continue }
      x = hit.x + hit.width + GAP
      if (x - origin.x > 650) { x = origin.x; y = Math.max(y + size.height + GAP, hit.y + hit.height + GAP) }
    }
    return { x: origin.x, y: Math.max(...occupied.map(box => box.y + box.height)) + GAP }
  }
  const boxAt = (point: { x: number; y: number }): CanvasGenerationBox => ({ ...point, ...size })
  if (placement.preferred) return boxAt(find(placement.preferred, placement.preferred.keepColumn))
  const reference = placement.reference
  const candidates = reference ? [
    { x: reference.x + reference.width + LINE_GAP, y: reference.y },
    { x: reference.x, y: reference.y + reference.height + GAP },
    { x: reference.x - size.width - LINE_GAP, y: reference.y },
    { x: reference.x, y: reference.y - size.height - GAP }
  ] : bounds ? [
    { x: bounds.right + GAP, y: bounds.top },
    { x: bounds.left, y: bounds.bottom + GAP },
    { x: bounds.left - size.width - GAP, y: bounds.top },
    { x: bounds.left, y: bounds.top - size.height - GAP }
  ] : []
  for (const candidate of candidates) if (!occupied.some(box => collides(boxAt(candidate), box))) return boxAt(candidate)
  // Adjacency is only a visual hint; it never grants a source relationship or an edge.
  return boxAt(find(candidates[0] ?? fallbackOrigin, candidates.length > 0))
}
