import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

export interface TextSelectionSnapshot {
  start: number
  end: number
  backward: boolean
  selectedText: string
}

/**
 * Compute character offsets of a DOM selection relative to `root`.
 * Returns null immediately when there is no active non-collapsed selection inside `root`.
 */
export function captureTextSelectionSnapshot(root: HTMLElement): TextSelectionSnapshot | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null

  const selectedText = selection.toString()
  if (!selectedText) return null

  const startRange = document.createRange()
  startRange.selectNodeContents(root)
  startRange.setEnd(range.startContainer, range.startOffset)
  const start = startRange.toString().length

  const endRange = document.createRange()
  endRange.selectNodeContents(root)
  endRange.setEnd(range.endContainer, range.endOffset)
  const end = endRange.toString().length

  if (end <= start) return null

  let backward = false
  if (selection.anchorNode && selection.focusNode) {
    const pos = selection.anchorNode.compareDocumentPosition(selection.focusNode)
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) backward = true
    else if (selection.anchorNode === selection.focusNode && selection.anchorOffset > selection.focusOffset) backward = true
  }

  return { start, end, backward, selectedText }
}

function locateTextOffset(root: HTMLElement, targetOffset: number): { node: Text; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let remaining = Math.max(0, targetOffset)
  let lastText: Text | null = null
  let current = walker.nextNode() as Text | null
  while (current) {
    const len = current.data.length
    if (remaining <= len) {
      return { node: current, offset: remaining }
    }
    remaining -= len
    lastText = current
    current = walker.nextNode() as Text | null
  }
  if (lastText) return { node: lastText, offset: lastText.data.length }
  return null
}

/**
 * Restore a previously captured character-offset selection inside `root`.
 * Verifies the restored text still matches the snapshot (allowing exact index search fallback if shifted).
 */
export function restoreTextSelectionSnapshot(root: HTMLElement, snapshot: TextSelectionSnapshot): boolean {
  const selection = window.getSelection()
  if (!selection) return false

  const fullText = root.textContent ?? ''
  let start = snapshot.start
  let end = snapshot.end

  if (fullText.slice(start, end) !== snapshot.selectedText) {
    // Try nearest match around the original offset so minor prefix normalization still restores accurately.
    const windowStart = Math.max(0, start - 64)
    const found = fullText.indexOf(snapshot.selectedText, windowStart)
    if (found === -1 || Math.abs(found - start) > 256) return false
    start = found
    end = found + snapshot.selectedText.length
  }

  const startPos = locateTextOffset(root, start)
  const endPos = locateTextOffset(root, end)
  if (!startPos || !endPos) return false

  try {
    if (typeof selection.setBaseAndExtent === 'function') {
      if (snapshot.backward) {
        selection.setBaseAndExtent(endPos.node, endPos.offset, startPos.node, startPos.offset)
      } else {
        selection.setBaseAndExtent(startPos.node, startPos.offset, endPos.node, endPos.offset)
      }
    } else {
      const range = document.createRange()
      range.setStart(startPos.node, startPos.offset)
      range.setEnd(endPos.node, endPos.offset)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    return true
  } catch {
    return false
  }
}

/**
 * Preserve user text selection across streaming Markdown DOM updates.
 * Zero work when no text is selected or when not streaming.
 */
export function useStreamSelectionPreserver(
  containerRef: RefObject<HTMLElement | null>,
  streaming: boolean,
  content: string
): void {
  const snapshotRef = useRef<TextSelectionSnapshot | null>(null)
  const restoringRef = useRef(false)
  const pointerDownRef = useRef(false)

  useEffect(() => {
    if (!streaming) {
      snapshotRef.current = null
      return
    }

    const onPointerDown = (): void => {
      pointerDownRef.current = true
    }
    const onPointerUp = (): void => {
      pointerDownRef.current = false
      const root = containerRef.current
      if (!root) return
      snapshotRef.current = captureTextSelectionSnapshot(root)
    }
    const onSelectionChange = (): void => {
      if (restoringRef.current) return
      const root = containerRef.current
      if (!root) return
      const current = captureTextSelectionSnapshot(root)
      if (current) {
        snapshotRef.current = current
      } else if (!pointerDownRef.current) {
        const sel = window.getSelection()
        // Clear snapshot when user explicitly clicks elsewhere or collapses selection.
        if (!sel || sel.isCollapsed || (sel.anchorNode && !root.contains(sel.anchorNode))) {
          snapshotRef.current = null
        }
      }
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [containerRef, streaming])

  useLayoutEffect(() => {
    if (!streaming || pointerDownRef.current) return
    const root = containerRef.current
    const saved = snapshotRef.current
    if (!root || !saved) return

    const active = captureTextSelectionSnapshot(root)
    if (active && active.selectedText === saved.selectedText) return

    restoringRef.current = true
    try {
      const ok = restoreTextSelectionSnapshot(root, saved)
      if (!ok) snapshotRef.current = null
    } finally {
      restoringRef.current = false
    }
  }, [containerRef, streaming, content])
}
