import type { BrowserPickedElement } from '@shared/browser-api'
import { dispatchComposerQuote } from '@renderer/features/git/git-review'

export interface BrowserAnnotationInput {
  pageUrl: string
  pageTitle?: string
  element?: BrowserPickedElement | null
  comment: string
}

/**
 * Format a web page / element annotation into concise Markdown for the active AI conversation.
 * Page URLs, titles, selectors and element text are untrusted web content and stay fenced as data.
 */
export function formatBrowserAnnotationForAi(input: BrowserAnnotationInput): string {
  const comment = input.comment.trim()
  if (!comment) return ''
  const title = input.pageTitle?.trim()
  const url = input.pageUrl.trim() || '当前网页'
  const lines: string[] = [
    title ? `网页批注：${title}（\`${url}\`）` : `网页批注：\`${url}\``
  ]
  if (input.element) {
    const el = input.element
    const meta: string[] = [`selector: ${el.selector}`, `tag: <${el.tag}>`]
    if (el.rect.width > 0 || el.rect.height > 0) {
      meta.push(`box: ${Math.round(el.rect.width)}x${Math.round(el.rect.height)} @ (${Math.round(el.rect.x)}, ${Math.round(el.rect.y)})`)
    }
    if (el.styles) {
      const stylePairs = Object.entries(el.styles)
        .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
        .map(([key, value]) => `${key}: ${value}`)
      if (stylePairs.length) meta.push(`styles: ${stylePairs.join('; ')}`)
    }
    if (el.text?.trim()) {
      meta.push(`text: ${el.text.trim().slice(0, 200)}`)
    }
    lines.push('```text')
    lines.push(...meta)
    lines.push('```')
  }
  lines.push(`修改意见：${comment}`)
  return lines.join('\n')
}

export function sendBrowserAnnotationToAi(input: BrowserAnnotationInput): boolean {
  const formatted = formatBrowserAnnotationForAi(input)
  if (!formatted) return false
  return dispatchComposerQuote(formatted)
}
