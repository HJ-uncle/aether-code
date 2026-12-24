import hljs from '@renderer/core/editor/hljs-core'

/** 语言别名归一：模型常写 js/ts/shell 这类短名，highlight.js 需要规范名 */
const LANG_ALIAS: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsx: 'javascript',
  tsx: 'typescript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  py: 'python',
  md: 'markdown',
  'c++': 'cpp',
  'c#': 'csharp',
  vue: 'xml',
  html: 'xml'
}

export const HIGHLIGHT_MAX_CHARS = 40_000
export const HIGHLIGHT_AUTO_MAX_CHARS = 16_000
export const HIGHLIGHT_MAX_LINE_CHARS = 2_000
export const HIGHLIGHT_CACHE_LIMIT = 200

const highlightCache = new Map<string, string>()

export function normalizeHighlightLang(lang: string | undefined): string {
  if (!lang) return ''
  const lower = lang.trim().toLowerCase().split(/\s/)[0]
  return LANG_ALIAS[lower] ?? lower
}

export function escapeHighlightHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Single-pass scan for minified/bundled lines that make regex-based highlighters stall. */
export function hasOverlongHighlightLine(code: string, maxLineChars = HIGHLIGHT_MAX_LINE_CHARS): boolean {
  let start = 0
  const length = code.length
  while (start < length) {
    const next = code.indexOf('\n', start)
    const end = next === -1 ? length : next
    if (end - start > maxLineChars) return true
    if (next === -1) break
    start = next + 1
  }
  return false
}

export function shouldSkipCodeHighlight(code: string, normalizedLang: string): boolean {
  if (!code) return true
  if (code.length > HIGHLIGHT_MAX_CHARS) return true
  if ((!normalizedLang || !hljs.getLanguage(normalizedLang)) && code.length > HIGHLIGHT_AUTO_MAX_CHARS) return true
  return hasOverlongHighlightLine(code)
}

/**
 * 代码高亮（带模块级 LRU 缓存与全语言大文本/压缩单行熔断）：
 * 命中缓存时零同步解析；超限或语言异常时退回 HTML 转义纯文本，绝不阻塞主线程或丢内容。
 */
export function highlightCodeHtml(code: string, lang: string): string {
  const normalized = normalizeHighlightLang(lang)
  if (shouldSkipCodeHighlight(code, normalized)) {
    return escapeHighlightHtml(code)
  }
  const cacheKey = `${normalized}\0${code}`
  const hit = highlightCache.get(cacheKey)
  if (hit !== undefined) {
    highlightCache.delete(cacheKey)
    highlightCache.set(cacheKey, hit)
    return hit
  }
  let html: string
  try {
    if (normalized && hljs.getLanguage(normalized)) {
      html = hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value
    } else if (code.length > HIGHLIGHT_AUTO_MAX_CHARS) {
      html = escapeHighlightHtml(code)
    } else {
      html = hljs.highlightAuto(code).value
    }
  } catch {
    html = escapeHighlightHtml(code)
  }
  highlightCache.set(cacheKey, html)
  if (highlightCache.size > HIGHLIGHT_CACHE_LIMIT) {
    const oldest = highlightCache.keys().next().value
    if (oldest !== undefined) highlightCache.delete(oldest)
  }
  return html
}

export function highlightCacheSize(): number {
  return highlightCache.size
}

export function clearHighlightCache(): void {
  highlightCache.clear()
}
