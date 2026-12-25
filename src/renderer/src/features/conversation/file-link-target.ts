import { normalizeRelativeDotSegments } from '@shared/path-safety'
import { classifyChatLink, type ChatLinkTarget } from './shared/chat-link'

/** Share literal-path handling between left click and the file context menu. */
export function conversationFileLink(element: EventTarget | null, sessionId: string, engineUrl: string): {
  anchor: HTMLAnchorElement
  target: ChatLinkTarget
  line?: number
  column?: number
} | null {
  const anchor = element instanceof Element ? element.closest('a') : null
  const href = anchor?.getAttribute('href')
  if (!anchor || !href) return null
  const literal = anchor.getAttribute('data-work-file-path')
  const target = literal ? { kind: 'file' as const, path: literal }
    : classifyChatLink(href, sessionId, engineUrl)
  if (target.kind === 'file' || target.kind === 'artifact') {
    const normalized = normalizeRelativeDotSegments(target.path)
    if (literal) return { anchor, target: { ...target, path: normalized } }
    const locMatch = normalized.match(/:(\d+)(?::(\d+))?$/)
    const line = locMatch ? Number.parseInt(locMatch[1], 10) : undefined
    const column = locMatch?.[2] ? Number.parseInt(locMatch[2], 10) : undefined
    return {
      anchor,
      target: { ...target, path: normalized.replace(/:\d+(?::\d+)?$/, '') },
      ...(line && line > 0 ? { line } : {}),
      ...(column && column > 0 ? { column } : {})
    }
  }
  return { anchor, target }
}
