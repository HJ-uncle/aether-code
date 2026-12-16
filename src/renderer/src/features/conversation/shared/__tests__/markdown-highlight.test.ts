import { afterEach, describe, expect, test } from 'vitest'
import {
  clearHighlightCache,
  escapeHighlightHtml,
  hasOverlongHighlightLine,
  HIGHLIGHT_AUTO_MAX_CHARS,
  HIGHLIGHT_CACHE_LIMIT,
  HIGHLIGHT_MAX_CHARS,
  HIGHLIGHT_MAX_LINE_CHARS,
  highlightCacheSize,
  highlightCodeHtml,
  normalizeHighlightLang,
  shouldSkipCodeHighlight
} from '../markdown-highlight'

afterEach(() => {
  clearHighlightCache()
})

describe('markdown-highlight', () => {
  test('normalizes common language aliases and strips info-string metadata', () => {
    expect(normalizeHighlightLang('ts title="app.ts"')).toBe('typescript')
    expect(normalizeHighlightLang('JS')).toBe('javascript')
    expect(normalizeHighlightLang('sh')).toBe('bash')
    expect(normalizeHighlightLang('py')).toBe('python')
    expect(normalizeHighlightLang(undefined)).toBe('')
  })

  test('detects minified or overlong single lines in a single pass', () => {
    expect(hasOverlongHighlightLine('a'.repeat(HIGHLIGHT_MAX_LINE_CHARS))).toBe(false)
    expect(hasOverlongHighlightLine('a'.repeat(HIGHLIGHT_MAX_LINE_CHARS + 1))).toBe(true)
    expect(hasOverlongHighlightLine(`short\n${'b'.repeat(HIGHLIGHT_MAX_LINE_CHARS + 1)}\nend`)).toBe(true)
  })

  test('applies circuit breaker for oversized code, unknown large auto-detect, and overlong lines', () => {
    expect(shouldSkipCodeHighlight('', 'typescript')).toBe(true)
    expect(shouldSkipCodeHighlight('const x = 1', 'typescript')).toBe(false)
    const overAllLimit = 'const x = 1;\n'.repeat(Math.ceil((HIGHLIGHT_MAX_CHARS + 100) / 13))
    expect(shouldSkipCodeHighlight(overAllLimit, 'typescript')).toBe(true)
    const overAutoLimit = 'plain line text\n'.repeat(Math.ceil((HIGHLIGHT_AUTO_MAX_CHARS + 100) / 16))
    expect(shouldSkipCodeHighlight(overAutoLimit, '')).toBe(true)
    expect(shouldSkipCodeHighlight(overAutoLimit, 'nonexistent-lang-xyz')).toBe(true)
    expect(shouldSkipCodeHighlight(overAutoLimit, 'typescript')).toBe(false)
    expect(shouldSkipCodeHighlight('x'.repeat(HIGHLIGHT_MAX_LINE_CHARS + 1), 'typescript')).toBe(true)
  })

  test('falls back to escaped HTML without caching when circuit breaker trips', () => {
    const oversized = `<script>${'x'.repeat(HIGHLIGHT_MAX_LINE_CHARS + 10)}</script>`
    const html = highlightCodeHtml(oversized, 'html')
    expect(html).toBe(escapeHighlightHtml(oversized))
    expect(highlightCacheSize()).toBe(0)
  })

  test('highlights known language and bounds module LRU cache at HIGHLIGHT_CACHE_LIMIT', () => {
    const first = highlightCodeHtml('const answer = 42', 'ts')
    expect(first).toContain('hljs-')
    expect(highlightCodeHtml('const answer = 42', 'typescript')).toBe(first)
    expect(highlightCacheSize()).toBe(1)

    for (let i = 0; i < HIGHLIGHT_CACHE_LIMIT + 25; i++) {
      highlightCodeHtml(`const item_${i} = ${i}`, 'ts')
    }
    expect(highlightCacheSize()).toBe(HIGHLIGHT_CACHE_LIMIT)
  })
})
