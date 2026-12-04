interface EdgeBox {
  x: number
  y: number
  width: number
  height: number
}

// Bias each port toward the other card. Two sources above and below a target then
// end at different points on its face, without putting arrows in rounded corners.
const portBias = (offset: number, span: number): number =>
  Math.max(-span / 4, Math.min(span / 4, offset / 3))

/** Route entirely in the gap between the facing edges, in canvas coordinates. */
export function canvasEdgePath(from: EdgeBox, to: EdgeBox): string {
  const ax = from.x + from.width / 2,
    ay = from.y + from.height / 2
  const bx = to.x + to.width / 2,
    by = to.y + to.height / 2
  const dx = bx - ax,
    dy = by - ay
  const gapX = Math.abs(dx) - (from.width + to.width) / 2
  const gapY = Math.abs(dy) - (from.height + to.height) / 2
  // While the cards overlap there is no facing gap. Keep the logical link but
  // leave it unpainted until the drag exposes it; never draw across the image.
  if (gapX <= 0 && gapY <= 0) return ''
  if (gapX >= gapY) {
    const sign = Math.sign(dx),
      endInset = Math.min(4, gapX / 4)
    const x1 = ax + (sign * from.width) / 2,
      x2 = bx - sign * (to.width / 2 + endInset),
      middle = (x1 + x2) / 2
    const y1 = ay + portBias(dy, from.height),
      y2 = by - portBias(dy, to.height)
    return `M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`
  }
  const sign = Math.sign(dy),
    endInset = Math.min(4, gapY / 4)
  const y1 = ay + (sign * from.height) / 2,
    y2 = by - sign * (to.height / 2 + endInset),
    middle = (y1 + y2) / 2
  const x1 = ax + portBias(dx, from.width),
    x2 = bx - portBias(dx, to.width)
  return `M${x1} ${y1} C${x1} ${middle} ${x2} ${middle} ${x2} ${y2}`
}
