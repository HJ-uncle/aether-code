import { useEffect, type JSX, type RefObject } from 'react'
import { Icon } from '@renderer/ui/icons'

export const DOCUMENT_SEARCH_LIMIT = 2000

export interface DocumentPageMatch {
  /** 0-based page/section index */
  page: number
  /** 0-based match index within that page */
  indexInPage: number
}

export interface DocumentSearchResult {
  matches: DocumentPageMatch[]
  truncated: boolean
}

export function searchPageTexts(pageTexts: string[], query: string, limit = DOCUMENT_SEARCH_LIMIT): DocumentSearchResult {
  const needle = query.trim().toLowerCase()
  if (!needle) return { matches: [], truncated: false }
  const matches: DocumentPageMatch[] = []
  for (let page = 0; page < pageTexts.length; page++) {
    const haystack = pageTexts[page].toLowerCase()
    let offset = 0
    let indexInPage = 0
    while (offset <= haystack.length - needle.length) {
      const found = haystack.indexOf(needle, offset)
      if (found < 0) break
      if (matches.length >= limit) return { matches, truncated: true }
      matches.push({ page, indexInPage })
      indexInPage++
      offset = found + needle.length
    }
  }
  return { matches, truncated: false }
}

export function extractHtmlPlainText(html: string): string {
  if (!html) return ''
  if (typeof DOMParser !== 'undefined') {
    const parsed = new DOMParser().parseFromString(html, 'text/html')
    parsed.querySelectorAll('style, script, noscript').forEach(node => node.remove())
    return parsed.body?.textContent ?? ''
  }
  return html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ')
}

export function clearContainerHighlights(container: HTMLElement): void {
  const marks = container.querySelectorAll('mark[data-aether-search]')
  if (!marks.length) return
  const parents = new Set<Node>()
  for (const mark of marks) {
    const parent = mark.parentNode
    if (!parent) continue
    parents.add(parent)
    parent.replaceChild(container.ownerDocument.createTextNode(mark.textContent || ''), mark)
  }
  for (const parent of parents) parent.normalize()
}

export function ensureIframeSearchStyle(doc: Document): void {
  if (doc.querySelector('style[data-aether-search-style]')) return
  const style = doc.createElement('style')
  style.setAttribute('data-aether-search-style', 'true')
  style.textContent = [
    'mark[data-aether-search] { background: rgba(255, 212, 59, 0.45); color: inherit; padding: 0; border-radius: 2px; }',
    'mark[data-aether-search="active"] { background: rgba(255, 169, 77, 0.8); outline: 2px solid #e8590c; border-radius: 2px; }',
  ].join('\n')
  doc.head?.appendChild(style)
}

/**
 * Highlights case-insensitive substring matches inside text nodes of `container`
 * without disturbing non-text structure. Returns the active `<mark>` element if present.
 */
export function highlightContainerMatches(
  container: HTMLElement,
  query: string,
  activeIndexInContainer: number
): HTMLElement | null {
  clearContainerHighlights(container)
  const needle = query.trim().toLowerCase()
  if (!needle) return null

  const doc = container.ownerDocument
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      const tag = parent.tagName
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    },
  })

  const textNodes: Text[] = []
  let current: Node | null
  while ((current = walker.nextNode())) textNodes.push(current as Text)

  let matchCounter = 0
  let activeElement: HTMLElement | null = null

  for (const node of textNodes) {
    const text = node.nodeValue || ''
    const lower = text.toLowerCase()
    let cursor = 0
    let found = lower.indexOf(needle, cursor)
    if (found < 0) continue

    const fragment = doc.createDocumentFragment()
    while (found >= 0) {
      if (found > cursor) fragment.appendChild(doc.createTextNode(text.slice(cursor, found)))
      const mark = doc.createElement('mark')
      const isActive = matchCounter === activeIndexInContainer
      mark.setAttribute('data-aether-search', isActive ? 'active' : 'match')
      mark.textContent = text.slice(found, found + needle.length)
      if (isActive) activeElement = mark
      fragment.appendChild(mark)
      matchCounter++
      cursor = found + needle.length
      found = lower.indexOf(needle, cursor)
    }
    if (cursor < text.length) fragment.appendChild(doc.createTextNode(text.slice(cursor)))
    node.parentNode?.replaceChild(fragment, node)
  }

  return activeElement
}

export function useDocumentSearchShortcut(
  active: boolean,
  ready: boolean,
  bodyRef: RefObject<HTMLElement | null>,
  onOpen: () => void
): void {
  useEffect(() => {
    if (!active || !ready) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        const host = bodyRef.current?.closest('.document-preview-host')
        if (!host) return
        const target = event.target as Node | null
        if (target && !host.contains(target) && document.activeElement !== document.body) return
        event.preventDefault()
        onOpen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, ready, bodyRef, onOpen])
}

export function DocumentSearchTrigger({ open, onToggle, title = '搜索文档内容 (Ctrl+F)' }: {
  open: boolean
  onToggle: () => void
  title?: string
}): JSX.Element {
  return <button type="button" className="document-preview__search-trigger" aria-pressed={open} title={title} onClick={onToggle}>
    <Icon name="search" size={14} />
    <span>搜索</span>
  </button>
}

export function DocumentSearchBar({
  inputRef,
  query,
  placeholder = '搜索文档内容…',
  ariaLabel = '文档搜索',
  searching,
  matchCount,
  activeIndex,
  truncated,
  onChange,
  onStep,
  onClose,
  extra,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  query: string
  placeholder?: string
  ariaLabel?: string
  searching: boolean
  matchCount: number
  activeIndex: number
  truncated: boolean
  onChange: (value: string) => void
  onStep: (delta: number) => void
  onClose: () => void
  extra?: JSX.Element | null
}): JSX.Element {
  return <div className="document-preview__search-bar" role="search" aria-label={ariaLabel}>
    <label className="document-preview__search-field">
      <Icon name="search" size={14} />
      <input ref={inputRef} type="search" value={query} placeholder={placeholder} aria-label={placeholder}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); onStep(event.shiftKey ? -1 : 1) }
          else if (event.key === 'Escape') { event.preventDefault(); onClose() }
        }} />
    </label>
    {extra}
    <span className="document-preview__search-count" aria-live="polite">
      {!query.trim() ? '' : searching ? '搜索中…' : matchCount ? `${activeIndex + 1} / ${matchCount}${truncated ? '+' : ''}` : '无结果'}
    </span>
    <div className="document-preview__search-nav">
      <button type="button" className="document-preview__search-btn" aria-label="上一个匹配项" title="上一个 (Shift+Enter)" disabled={!matchCount} onClick={() => onStep(-1)}>
        <Icon name="chevron-up" size={14} />
      </button>
      <button type="button" className="document-preview__search-btn" aria-label="下一个匹配项" title="下一个 (Enter)" disabled={!matchCount} onClick={() => onStep(1)}>
        <Icon name="chevron-down" size={14} />
      </button>
      <button type="button" className="document-preview__search-btn" aria-label="关闭搜索" title="关闭 (Esc)" onClick={onClose}>
        <Icon name="close" size={14} />
      </button>
    </div>
  </div>
}
