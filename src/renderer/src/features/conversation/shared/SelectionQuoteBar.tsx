import { useCallback, useEffect, useRef, useState, type JSX, type RefObject } from 'react'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import type { ExtensionContext, ExtensionMenuItem } from '@renderer/features/extensions'

interface QuoteBarState {
  rawText: string
  text: string
  top: number
  left: number
  placement: 'above' | 'below'
  messageRoot: HTMLElement | null
}

interface SelectionMenuState {
  id: number
  rawText: string
  text: string
  x: number
  y: number
  messageRoot: HTMLElement | null
  anchor: HTMLElement | null
}

const MAX_QUOTE_LENGTH = 2000
const MAX_FIND_QUERY_LENGTH = 120

export const SELECTION_QUICK_PROMPTS = {
  explain: '请解释以下内容。',
  elaborate: '请结合上下文展开说明以下内容。',
  summarize: '请用简洁要点总结以下内容。',
  translateZh: '请将以下内容翻译为自然流畅的中文。',
  translateEn: '请将以下内容翻译为自然地道的英文。'
} as const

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

export function formatFindSelectionQuery(raw: string): string {
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  if (!singleLine) return ''
  return singleLine.slice(0, MAX_FIND_QUERY_LENGTH)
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

export interface SelectionMenuActions {
  rawText: string
  readOnly?: boolean
  onQuote: (selectedText: string) => void
  onCopy?: (rawText: string) => void
  onAsk?: (selectedText: string, prompt: string) => void
  onFind?: (query: string) => void
  onSaveNote?: (rawText: string) => void
  onSelectAllMessage?: () => void
  clearSelection?: () => void
  pluginItems?: readonly ExtensionMenuItem[]
  extensionContext?: ExtensionContext
  messageId?: string
  messageRole?: string
}

export function buildSelectionMenuItems(actions: SelectionMenuActions): ContextMenuItem[] {
  const { rawText, readOnly = false, onQuote, onCopy, onAsk, onFind, onSaveNote, onSelectAllMessage, clearSelection, pluginItems, extensionContext, messageId, messageRole } = actions
  const quoted = normalizeQuotedSelection(rawText)
  const markdownQuote = formatQuotedMarkdown(rawText).trimEnd()
  const findQuery = formatFindSelectionQuery(rawText)
  const canWrite = !readOnly && Boolean(quoted)
  const copyText = rawText.replace(/\r\n/g, '\n')
  const items: ContextMenuItem[] = []

  if (canWrite) {
    items.push({
      id: 'quote',
      label: '引用',
      title: '添加到输入框引用区',
      icon: <Icon name="chat" size={14} />,
      onSelect: () => {
        onQuote(quoted)
        clearSelection?.()
      }
    })
  }

  if (onCopy) {
    items.push({
      id: 'copy',
      label: '复制',
      hint: 'Ctrl+C',
      icon: <Icon name="copy" size={14} />,
      disabled: !copyText.trim(),
      onSelect: () => onCopy(rawText)
    })
    items.push({
      id: 'copy-as-quote',
      label: '复制为引用',
      title: '以 Markdown 引用格式（> …）复制',
      icon: <Icon name="content-copy" size={14} />,
      disabled: !markdownQuote,
      onSelect: () => {
        if (markdownQuote) onCopy(markdownQuote)
      }
    })
  }

  if (canWrite && onAsk) {
    const ask = (prompt: string): void => {
      onAsk(quoted, prompt)
      clearSelection?.()
    }
    items.push({
      id: 'ask-explain',
      label: '解释',
      title: '引用并预填“解释”提问',
      icon: <Icon name="book-open" size={14} />,
      separatorBefore: items.length > 0,
      onSelect: () => ask(SELECTION_QUICK_PROMPTS.explain)
    })
    items.push({
      id: 'ask-elaborate',
      label: '展开说明',
      title: '引用并预填“展开说明”提问',
      icon: <Icon name="sparkles" size={14} />,
      onSelect: () => ask(SELECTION_QUICK_PROMPTS.elaborate)
    })
    items.push({
      id: 'ask-summarize',
      label: '精简总结',
      title: '引用并预填“精简总结”提问',
      icon: <Icon name="file-check" size={14} />,
      onSelect: () => ask(SELECTION_QUICK_PROMPTS.summarize)
    })
    items.push({
      id: 'ask-translate',
      label: '翻译',
      icon: <Icon name="globe" size={14} />,
      onSelect: () => {},
      children: [
        {
          id: 'ask-translate-zh',
          label: '翻译为中文',
          onSelect: () => ask(SELECTION_QUICK_PROMPTS.translateZh)
        },
        {
          id: 'ask-translate-en',
          label: '翻译为英文',
          onSelect: () => ask(SELECTION_QUICK_PROMPTS.translateEn)
        }
      ]
    })
  }

  const utilityItems: ContextMenuItem[] = []
  if (onFind && findQuery) {
    utilityItems.push({
      id: 'find-in-conversation',
      label: '在对话中查找',
      icon: <Icon name="search" size={14} />,
      onSelect: () => onFind(findQuery)
    })
  }
  if (onSaveNote && rawText.trim()) {
    utilityItems.push({
      id: 'save-to-notes',
      label: '保存为备忘录',
      icon: <Icon name="sticky-note-plus" size={14} />,
      onSelect: () => onSaveNote(rawText)
    })
  }
  if (onSelectAllMessage) {
    utilityItems.push({
      id: 'select-all-message',
      label: '全选本条',
      icon: <Icon name="check-all" size={14} />,
      onSelect: onSelectAllMessage
    })
  }

  if (utilityItems.length) {
    items.push(
      ...utilityItems.map((item, index) => (index === 0 && items.length > 0 ? { ...item, separatorBefore: true } : item))
    )
  }

  if (!readOnly && quoted && pluginItems?.length) {
    const targetContext: ExtensionContext = {
      ...extensionContext,
      selectionText: quoted,
      ...(messageId ? { messageId } : {}),
      ...(messageRole ? { messageRole } : {}),
    }
    items.push(
      ...pluginItems.map((item, index) => ({
        id: `plugin:${item.id}`,
        label: item.label,
        icon: <Icon name="puzzle" size={14} />,
        disabled: item.disabled,
        separatorBefore: index === 0 && items.length > 0,
        onSelect: () => {
          if (item.onSelectWithContext) item.onSelectWithContext(targetContext)
          else item.onSelect()
          clearSelection?.()
        },
      }))
    )
  }

  return items
}

function readSelectionMessageMeta(messageRoot: HTMLElement | null): { messageId?: string; messageRole?: string } {
  if (!messageRoot) return {}
  const msgEl = messageRoot.closest<HTMLElement>('[data-message-id]')
  const messageId = msgEl?.dataset.messageId
  const messageRole = messageRoot.closest('.work-message__user, .work-message--user') ? 'user' : 'assistant'
  return { ...(messageId ? { messageId } : {}), messageRole }
}

const ASSISTANT_CONTENT_SELECTOR = '.work-assistant-content .md, .work-message--assistant .md'
const MESSAGE_CONTENT_SELECTOR = '.work-assistant-content .md, .work-message--assistant .md, .work-message__user .message__bubble'

function isInteractiveElement(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement
  if (!el) return false
  return Boolean(el.closest('button, input, textarea, select, [contenteditable="true"], .selection-quote-bar, .md-code-head'))
}

function getMessageRoot(node: Node | null, container: HTMLElement, selector: string): HTMLElement | null {
  const el = node instanceof Element ? node : node?.parentElement
  if (!el || !container.contains(el)) return null
  return el.closest<HTMLElement>(selector)
}

function readSelectionInContainer(
  container: HTMLElement,
  selector: string,
  minLength: number
): { rawText: string; text: string; range: Range; messageRoot: HTMLElement } | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const startRoot = getMessageRoot(range.startContainer, container, selector)
  const endRoot = getMessageRoot(range.endContainer, container, selector)
  if (!startRoot || !endRoot || isInteractiveElement(range.startContainer) || isInteractiveElement(range.endContainer)) {
    return null
  }
  const rawText = selection.toString()
  const text = rawText.trim()
  if (text.length < minLength) return null
  return { rawText, text, range, messageRoot: startRoot }
}

/**
 * Floating selection toolbar inside assistant replies and right-click context menu
 * for text selections across conversation messages.
 * Renders nothing when idle so there is zero DOM overhead.
 */
export function SelectionQuoteBar({
  containerRef,
  onQuote,
  onCopy,
  onAsk,
  onFind,
  onSaveNote,
  pluginItems,
  extensionContext,
  disabled = false,
  readOnly = false
}: {
  containerRef: RefObject<HTMLElement | null>
  onQuote: (selectedText: string) => void
  onCopy?: (rawText: string) => void
  onAsk?: (selectedText: string, prompt: string) => void
  onFind?: (query: string) => void
  onSaveNote?: (rawText: string) => void
  pluginItems?: readonly ExtensionMenuItem[]
  extensionContext?: ExtensionContext
  disabled?: boolean
  readOnly?: boolean
}): JSX.Element | null {
  const [bar, setBar] = useState<QuoteBarState | null>(null)
  const [menu, setMenu] = useState<SelectionMenuState | null>(null)
  const menuSeqRef = useRef(0)
  const menuOpenRef = useRef(false)
  menuOpenRef.current = Boolean(menu)

  const clearSelection = useCallback((): void => {
    window.getSelection()?.removeAllRanges()
    setBar(null)
    setMenu(null)
  }, [])

  const openContextMenu = useCallback((
    rawText: string,
    text: string,
    x: number,
    y: number,
    messageRoot: HTMLElement | null,
    anchor: HTMLElement | null
  ): void => {
    setBar(null)
    setMenu({ id: ++menuSeqRef.current, rawText, text, x, y, messageRoot, anchor })
  }, [])

  useEffect(() => {
    if (disabled || readOnly) setBar(null)
  }, [disabled, readOnly])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const updateFromSelection = (): void => {
      if (disabled || readOnly || menuOpenRef.current) {
        setBar(null)
        return
      }
      const hit = readSelectionInContainer(container, ASSISTANT_CONTENT_SELECTOR, 2)
      if (!hit) {
        setBar(null)
        return
      }
      const rect = hit.range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setBar(null)
        return
      }
      const margin = 10
      const preferAbove = rect.top > 56
      const top = preferAbove ? rect.top - margin : rect.bottom + margin
      const centerX = rect.left + rect.width / 2
      const halfWidth = 116
      const left = Math.min(Math.max(centerX, halfWidth), Math.max(halfWidth, window.innerWidth - halfWidth))
      setBar({
        rawText: hit.rawText,
        text: hit.text,
        top,
        left,
        placement: preferAbove ? 'above' : 'below',
        messageRoot: hit.messageRoot
      })
    }

    const hideBar = (): void => setBar(null)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setBar(null)
        return
      }
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        if (!container.contains(event.target as Node | null)) return
        const hit = readSelectionInContainer(container, MESSAGE_CONTENT_SELECTOR, 1)
        if (!hit) return
        event.preventDefault()
        event.stopPropagation()
        const rect = hit.range.getBoundingClientRect()
        openContextMenu(hit.rawText, hit.text, rect.left + Math.min(rect.width / 2, 24), rect.bottom + 4, hit.messageRoot, container)
      }
    }
    const onContextMenu = (event: MouseEvent): void => {
      if (event.defaultPrevented || isInteractiveElement(event.target as Node | null)) return
      if (!getMessageRoot(event.target as Node | null, container, MESSAGE_CONTENT_SELECTOR)) return
      const hit = readSelectionInContainer(container, MESSAGE_CONTENT_SELECTOR, 1)
      if (!hit) return
      event.preventDefault()
      event.stopPropagation()
      openContextMenu(hit.rawText, hit.text, event.clientX, event.clientY, hit.messageRoot, container)
    }
    const onSelectionChange = (): void => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) setBar(null)
    }
    const onMouseUp = (event: MouseEvent): void => {
      // Ignore right-click mouseup so it does not reopen the floating bar over the context menu.
      if (event.button === 2) return
      requestAnimationFrame(updateFromSelection)
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.shiftKey || event.key.startsWith('Arrow') || event.key === 'a') {
        requestAnimationFrame(updateFromSelection)
      }
    }

    container.addEventListener('mouseup', onMouseUp)
    container.addEventListener('keyup', onKeyUp)
    container.addEventListener('contextmenu', onContextMenu)
    container.addEventListener('scroll', hideBar, { passive: true, capture: true })
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', hideBar)
    return () => {
      container.removeEventListener('mouseup', onMouseUp)
      container.removeEventListener('keyup', onKeyUp)
      container.removeEventListener('contextmenu', onContextMenu)
      container.removeEventListener('scroll', hideBar, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', hideBar)
    }
  }, [containerRef, disabled, readOnly, openContextMenu])

  const selectAllMessage = menu?.messageRoot
    ? (): void => {
        const target = menu.messageRoot
        if (!target?.isConnected) return
        const selection = target.ownerDocument.getSelection()
        if (!selection) return
        selection.removeAllRanges()
        const range = target.ownerDocument.createRange()
        range.selectNodeContents(target)
        selection.addRange(range)
      }
    : undefined

  const menuMessageMeta = menu ? readSelectionMessageMeta(menu.messageRoot) : {}
  const menuItems = menu
    ? buildSelectionMenuItems({
        rawText: menu.rawText,
        readOnly: disabled || readOnly,
        onQuote,
        onCopy,
        onAsk,
        onFind,
        onSaveNote,
        onSelectAllMessage: selectAllMessage,
        clearSelection,
        pluginItems,
        extensionContext,
        ...menuMessageMeta,
      })
    : []

  if (!bar && !menu) return null

  return (
    <>
      {bar && !menu && !disabled && !readOnly ? (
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
              clearSelection()
            }}
          >
            <Icon name="chat" size={13} />
            <span>引用</span>
          </button>
          {onCopy || onAsk ? <span className="selection-quote-bar__divider" aria-hidden="true" /> : null}
          {onCopy ? (
            <button
              type="button"
              className="selection-quote-bar__action"
              title="复制选中内容"
              onClick={() => {
                onCopy(bar.rawText)
                setBar(null)
              }}
            >
              <Icon name="copy" size={13} />
              <span>复制</span>
            </button>
          ) : null}
          {onAsk ? (
            <button
              type="button"
              className="selection-quote-bar__action"
              title="引用并预填“解释”提问"
              onClick={() => {
                const text = normalizeQuotedSelection(bar.text)
                if (text) onAsk(text, SELECTION_QUICK_PROMPTS.explain)
                clearSelection()
              }}
            >
              <Icon name="book-open" size={13} />
              <span>解释</span>
            </button>
          ) : null}
          <button
            type="button"
            className="selection-quote-bar__action selection-quote-bar__action--icon"
            aria-label="更多划词操作"
            title="更多操作（也可直接右键选中文本）"
            aria-haspopup="menu"
            aria-expanded={Boolean(menu)}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              openContextMenu(bar.rawText, bar.text, rect.left, rect.bottom + 6, bar.messageRoot, containerRef.current)
            }}
          >
            <Icon name="dots-horizontal" size={14} />
          </button>
        </div>
      ) : null}
      {menu && menuItems.length ? (
        <ContextMenu
          key={menu.id}
          x={menu.x}
          y={menu.y}
          items={menuItems}
          ariaLabel="划词操作菜单"
          anchor={menu.anchor}
          closeOnAnchorPointerDown
          keepFocus
          onClose={() => setMenu((current) => (current?.id === menu.id ? null : current))}
        />
      ) : null}
    </>
  )
}
