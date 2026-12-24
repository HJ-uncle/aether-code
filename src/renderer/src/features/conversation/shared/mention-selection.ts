import { useEffect } from 'react'
import './attachment-references.css'

const MENTION_CHIP_SELECTOR = '[data-mention-key], .mention-chip'

/**
 * Computes continuous per-line rounded selection capsule rects inside `box`.
 * Mention chips are measured as atomic boxes so thumbnails, icons, and
 * ellipsis-clipped labels never fragment the highlight or leak unclipped width.
 */
export function selectionCapsuleRects(range: Range, box: HTMLElement): DOMRect[] {
  const clip = box.getBoundingClientRect()
  if (clip.width <= 0 || clip.height <= 0) return []
  const collected: DOMRect[] = []
  const pushRect = (rect: DOMRect): void => {
    if (
      rect.width >= 0.5 && rect.height >= 0.5 &&
      rect.right > clip.left && rect.left < clip.right &&
      rect.bottom > clip.top && rect.top < clip.bottom
    ) collected.push(rect)
  }
  if (
    range.startContainer === range.endContainer &&
    range.startContainer.nodeType === Node.TEXT_NODE &&
    !range.startContainer.parentElement?.closest(MENTION_CHIP_SELECTOR)
  ) {
    for (const rect of range.getClientRects()) pushRect(rect)
  } else {
    const subRange = document.createRange()
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: node => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as HTMLElement
          if (el.dataset.mentionKey || el.classList.contains('mention-chip')) {
            if (range.intersectsNode(el)) pushRect(el.getBoundingClientRect())
            return NodeFilter.FILTER_REJECT
          }
          return NodeFilter.FILTER_SKIP
        }
        return NodeFilter.FILTER_ACCEPT
      }
    })
    let node: Node | null
    while ((node = walker.nextNode())) {
      const length = node.nodeValue?.length ?? 0
      if (length === 0 || !range.intersectsNode(node)) continue
      const start = node === range.startContainer ? range.startOffset : 0
      const end = node === range.endContainer ? range.endOffset : length
      if (end <= start) continue
      subRange.setStart(node, start)
      subRange.setEnd(node, end)
      for (const rect of subRange.getClientRects()) pushRect(rect)
    }
  }
  if (!collected.length) return []
  collected.sort((a, b) => a.top - b.top || a.left - b.left)
  const lines: { left: number; right: number; top: number; bottom: number }[] = []
  for (const rect of collected) {
    const line = lines.find(item => Math.min(item.bottom, rect.bottom) - Math.max(item.top, rect.top) > 2)
    if (line) {
      line.left = Math.min(line.left, rect.left)
      line.right = Math.max(line.right, rect.right)
      line.top = Math.min(line.top, rect.top)
      line.bottom = Math.max(line.bottom, rect.bottom)
    } else {
      lines.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })
    }
  }
  const lineHeight = Number.parseFloat(getComputedStyle(box).lineHeight) || 0
  return lines.map(line => {
    const height = Math.max(line.bottom - line.top, lineHeight)
    const centerY = (line.top + line.bottom) / 2
    const left = Math.max(clip.left, line.left - 2)
    const right = Math.min(clip.right, line.right + 2)
    const top = Math.max(clip.top, centerY - height / 2)
    const bottom = Math.min(clip.bottom, centerY + height / 2)
    return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
  }).filter(rect => rect.width > 0 && rect.height > 0)
}

export function syncSelectionOverlay(pool: HTMLSpanElement[], rects: readonly DOMRect[]): void {
  const host = document.body
  while (pool.length < rects.length) {
    const node = document.createElement('span')
    node.className = 'mention-input-selection__rect'
    node.setAttribute('aria-hidden', 'true')
    host.appendChild(node)
    pool.push(node)
  }
  while (pool.length > rects.length) pool.pop()?.remove()
  rects.forEach((rect, index) => {
    const node = pool[index]
    if (node.parentElement !== host) host.appendChild(node)
    Object.assign(node.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`
    })
  })
}

export function clearSelectionOverlay(pool: HTMLSpanElement[]): void {
  if (!pool.length) return
  for (const node of pool) node.remove()
  pool.length = 0
}

// One shared ref-counted listener across all mounted UserMessageContent bubbles
// so long conversations never register hundreds of selectionchange handlers.
let mountCount = 0
let activeBubble: HTMLElement | null = null
let activePool: HTMLSpanElement[] = []
let trackingGeometry = false

function clearActiveBubble(): void {
  clearSelectionOverlay(activePool)
  if (activeBubble) {
    activeBubble.classList.remove('has-custom-selection')
    activeBubble.querySelectorAll<HTMLElement>('.mention-chip.is-selected').forEach(chip => {
      chip.classList.remove('is-selected')
    })
    activeBubble = null
  }
  if (trackingGeometry) {
    trackingGeometry = false
    window.removeEventListener('scroll', syncMessageBubbleSelection, true)
    window.removeEventListener('resize', syncMessageBubbleSelection)
  }
}

function closestBubble(node: Node | null): HTMLElement | null {
  if (!node) return null
  const el = node instanceof Element ? node : node.parentElement
  return el?.closest<HTMLElement>('.message__bubble-content') ?? null
}

function syncMessageBubbleSelection(): void {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    clearActiveBubble()
    return
  }
  const range = selection.getRangeAt(0)
  const bubble = closestBubble(range.commonAncestorContainer)
  if (!bubble || !bubble.isConnected) {
    clearActiveBubble()
    return
  }
  if (activeBubble && activeBubble !== bubble) {
    clearActiveBubble()
  }
  const rects = selectionCapsuleRects(range, bubble)
  if (!rects.length) {
    clearActiveBubble()
    return
  }
  activeBubble = bubble
  bubble.classList.add('has-custom-selection')
  syncSelectionOverlay(activePool, rects)
  bubble.querySelectorAll<HTMLElement>('.mention-chip').forEach(chip => {
    chip.classList.toggle('is-selected', range.intersectsNode(chip))
  })
  if (!trackingGeometry) {
    trackingGeometry = true
    window.addEventListener('scroll', syncMessageBubbleSelection, { capture: true, passive: true })
    window.addEventListener('resize', syncMessageBubbleSelection, { passive: true })
  }
}

/**
 * Syncs rounded whole-line selection capsules (matching MentionInput) onto any
 * sent message bubble containing an active single-bubble text selection.
 */
export function useMessageSelectionCapsule(): void {
  useEffect(() => {
    if (mountCount === 0) {
      document.addEventListener('selectionchange', syncMessageBubbleSelection)
    }
    mountCount += 1
    return () => {
      mountCount -= 1
      if (mountCount === 0) {
        document.removeEventListener('selectionchange', syncMessageBubbleSelection)
        clearActiveBubble()
      }
    }
  }, [])
}
