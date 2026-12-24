import { describe, expect, it } from 'vitest'
import {
  buildSandboxedHtmlSrcDoc,
  detectInlinePreviewKind,
  isHtmlPreviewComplete,
} from '../inline-code-preview-utils'

describe('inline-code-preview-utils', () => {
  it('distinguishes full HTML documents from ordinary HTML snippets', () => {
    expect(detectInlinePreviewKind('html', '<!DOCTYPE html><html><body>Hi</body></html>')).toBe('html')
    expect(detectInlinePreviewKind('HTML', '  <html lang="zh"><body>Hi</body></html>')).toBe('html')
    expect(detectInlinePreviewKind('htm', '<html><body>Hi</body></html>')).toBe('html')
    expect(detectInlinePreviewKind('html', '<div class="card">Hello</div>')).toBeNull()
    expect(detectInlinePreviewKind('html', '<button>Click</button>')).toBeNull()
    expect(detectInlinePreviewKind('tsx', '<html><body>Not html lang</body></html>')).toBeNull()
  })

  it('recognizes SVG blocks accurately', () => {
    expect(detectInlinePreviewKind('svg', '<svg viewBox="0 0 100 100"><circle r="10"/></svg>')).toBe('svg')
    expect(detectInlinePreviewKind('SVG', '')).toBe('svg')
    expect(detectInlinePreviewKind('svg', 'plain text without svg tag')).toBeNull()
    expect(detectInlinePreviewKind('xml', '<svg></svg>')).toBeNull()
  })

  it('recognizes Mermaid blocks accurately', () => {
    expect(detectInlinePreviewKind('mermaid', 'flowchart LR\n  A --> B')).toBe('mermaid')
    expect(detectInlinePreviewKind('MERMAID', '')).toBe('mermaid')
    expect(detectInlinePreviewKind('mmd', 'flowchart LR\n  A --> B')).toBeNull()
  })

  it('detects closing </html> tag for streaming guard', () => {
    expect(isHtmlPreviewComplete('<!DOCTYPE html><html><body>partial')).toBe(false)
    expect(isHtmlPreviewComplete('<!DOCTYPE html><html><body>done</body></HTML>')).toBe(true)
  })

  it('injects theme-aware scrollbar and color-scheme into srcDoc', () => {
    const darkDoc = buildSandboxedHtmlSrcDoc('<!DOCTYPE html><html><head><title>T</title></head><body>Hi</body></html>', true)
    expect(darkDoc).toContain('color-scheme:dark')
    expect(darkDoc).toContain('<title>T</title>')

    const lightDoc = buildSandboxedHtmlSrcDoc('<html><body>Hi</body></html>', false)
    expect(lightDoc).toContain('color-scheme:light')
    expect(lightDoc).toContain('<body>Hi')
    expect(lightDoc).toContain('aether:inline-preview-height')
  })
})
