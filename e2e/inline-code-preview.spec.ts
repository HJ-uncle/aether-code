/**
 * 纯函数测试：正文内联 SVG / 完整 HTML 预览判定与沙箱 srcDoc 构造
 * - 普通 HTML 片段保持代码高亮（返回 null）
 * - 完整 HTML 页面（<!DOCTYPE html> / <html>）识别为 html 预览
 * - SVG 代码块识别为 svg 预览，流式闭合判定准确
 */
import { test, expect } from '@playwright/test'
import {
  buildSandboxedHtmlSrcDoc,
  detectInlinePreviewKind,
  isHtmlPreviewComplete,
} from '../src/renderer/src/features/conversation/shared/inline-code-preview-utils'

test.describe('inline-code-preview-utils', () => {
  test('detectInlinePreviewKind distinguishes full HTML docs from snippets', () => {
    expect(detectInlinePreviewKind('html', '<!DOCTYPE html><html><body>Hi</body></html>')).toBe('html')
    expect(detectInlinePreviewKind('HTML', '  <html lang="zh"><body>Hi</body></html>')).toBe('html')
    expect(detectInlinePreviewKind('htm', '<html><body>Hi</body></html>')).toBe('html')
    // Ordinary snippets must stay on the code highlight path
    expect(detectInlinePreviewKind('html', '<div class="card">Hello</div>')).toBeNull()
    expect(detectInlinePreviewKind('html', '<button>Click</button>')).toBeNull()
    expect(detectInlinePreviewKind('tsx', '<html><body>Not html lang</body></html>')).toBeNull()
  })

  test('detectInlinePreviewKind recognizes SVG blocks', () => {
    expect(detectInlinePreviewKind('svg', '<svg viewBox="0 0 100 100"><circle r="10"/></svg>')).toBe('svg')
    expect(detectInlinePreviewKind('SVG', '')).toBe('svg')
    expect(detectInlinePreviewKind('svg', 'plain text without svg tag')).toBeNull()
    expect(detectInlinePreviewKind('xml', '<svg></svg>')).toBeNull()
  })

  test('isHtmlPreviewComplete detects closing html tag', () => {
    expect(isHtmlPreviewComplete('<!DOCTYPE html><html><body>partial')).toBe(false)
    expect(isHtmlPreviewComplete('<!DOCTYPE html><html><body>done</body></HTML>')).toBe(true)
  })

  test('buildSandboxedHtmlSrcDoc injects theme-aware base style', () => {
    const darkDoc = buildSandboxedHtmlSrcDoc('<!DOCTYPE html><html><head><title>T</title></head><body>Hi</body></html>', true)
    expect(darkDoc).toContain('color-scheme:dark')
    expect(darkDoc).toContain('<title>T</title>')

    const lightDoc = buildSandboxedHtmlSrcDoc('<html><body>Hi</body></html>', false)
    expect(lightDoc).toContain('color-scheme:light')
    expect(lightDoc).toContain('<body>Hi')
    expect(lightDoc).toContain('aether:inline-preview-height')
  })
})
