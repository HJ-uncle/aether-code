import { useEffect, useState, type JSX, type RefObject } from 'react'
import { Icon } from '@renderer/ui/icons'

interface QuoteBarState {
  text: string
  top: number
  left: number
  placement: 'above' | 'below'
}

const MAX_QUOTE_LENGTH = 2000

export function normalizeQuotedSelection(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  if (!normalized) return ''
  return normalized.length > MAX_QUOTE_LENGTH
    ? `${normalized.slice(0, MAX_QUOTE_LENGTH).trimEnd()}…`
    : normalized
}

export function formatQuotedMarkdown(raw: string): string {
  const clipped = normalizeQuotedSelection(raw)
  if (!clipped) return ''
  const quoted = clipped
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
  return `${quoted}\n\n`
}

export function quotePreviewLine(raw: string): string {
  return normalizeQuotedSelection(raw).replace(/\s+/g, ' ').trim()
}

export function composePromptWithQuotes(quotes: readonly string[], prompt: string): string {
  const blocks = quotes.map((item) => formatQuotedMarkdown(item)).filter(Boolean)
  if (!blocks.length) return prompt
  const prefix = blocks.join('')
  return prompt ? `${prefix}${prompt}` : prefix.trimEnd()
}

function isInteractiveElement(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement
  if (!el) return false
  return Boolean(el.closest('button, input, textarea, select, [contenteditable="true"], .selection-quote-bar, .md-code-head'))
}

function isInsideAssistantReply(node: Node | null, container: HTMLElement): boolean {
  const el = node instanceof Element ? node : node?.parentElement
  if (!el || !container.contains(el)) return false
  return Boolean(el.closest('.work-assistant-content .md, .work-message--assistant .md'))
}

/**
 * Floating one-click "引用" pill shown above text selections inside assistant replies.
 * Renders nothing when idle so there is zero DOM overhead.
 */
export function SelectionQuoteBar({
  containerRef,
  onQuote,
  disabled = false
}: {
  containerRef: RefObject<HTMLElement | null>
  onQuote: (selectedText: string) => void
  disabled?: boolean
}): JSX.Element | null {
  const [bar, setBar] = useState<QuoteBarState | null>(null)

  useEffect(() => {
    if (disabled) {
      setBar(null)
      return
    }
    const container = containerRef.current
    if (!container) return

    const updateFromSelection = (): void => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setBar(null)
        return
      }
      const range = selection.getRangeAt(0)
      if (
        !isInsideAssistantReply(range.startContainer, container) ||
        !isInsideAssistantReply(range.endContainer, container) ||
        isInteractiveElement(range.startContainer) ||
        isInteractiveElement(range.endContainer)
      ) {
        setBar(null)
        return
      }
      const text = selection.toString().trim()
      if (text.length < 2) {
        setBar(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setBar(null)
        return
      }
      const margin = 10
      const preferAbove = rect.top > 56
      const top = preferAbove ? rect.top - margin : rect.bottom + margin
      const centerX = rect.left + rect.width / 2
      const left = Math.min(Math.max(centerX, 64), Math.max(64, window.innerWidth - 64))
      setBar({ text, top, left, placement: preferAbove ? 'above' : 'below' })
    }

    const hide = (): void => setBar(null)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setBar(null)
    }
    const onSelectionChange = (): void => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) setBar(null)
    }
    const onMouseUp = (): void => {
      requestAnimationFrame(updateFromSelection)
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.shiftKey || event.key.startsWith('Arrow') || event.key === 'a') {
        requestAnimationFrame(updateFromSelection)
      }
    }

    container.addEventListener('mouseup', onMouseUp)
    container.addEventListener('keyup', onKeyUp)
    container.addEventListener('scroll', hide, { passive: true, capture: true })
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', hide)
    return () => {
      container.removeEventListener('mouseup', onMouseUp)
      container.removeEventListener('keyup', onKeyUp)
      container.removeEventListener('scroll', hide, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', hide)
    }
  }, [containerRef, disabled])

  if (!bar) return null

  return (
    <div
      className={`selection-quote-bar selection-quote-bar--${bar.placement}`}
      role="toolbar"
      aria-label="划词操作"
      style={{ top: `${bar.top}px`, left: `${bar.left}px` }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="selection-quote-bar__btn"
        onClick={() => {
          const text = normalizeQuotedSelection(bar.text)
          if (text) onQuote(text)
          window.getSelection()?.removeAllRanges()
          setBar(null)
        }}
      >
        <Icon name="chat" size={13} />
        <span>引用</span>
      </button>
    </div>
  )
}
