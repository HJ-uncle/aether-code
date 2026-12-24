import { describe, expect, it } from 'vitest'
import { formatBrowserAnnotationForAi } from '../browser-annotation'

describe('P3 Batch 2: Browser element annotation formatting', () => {
  it('formats picked element metadata, styles and comment inside a fenced data block', () => {
    const text = formatBrowserAnnotationForAi({
      pageUrl: 'http://localhost:5173/dashboard',
      pageTitle: '控制台',
      element: {
        selector: 'header.top-nav > button.cta-primary',
        tag: 'button',
        text: '立即发布',
        pageUrl: 'http://localhost:5173/dashboard',
        pageTitle: '控制台',
        rect: { x: 420.4, y: 16.2, width: 96.6, height: 32.1 },
        styles: {
          color: 'rgb(255, 255, 255)',
          fontSize: '13px',
          padding: '6px 12px'
        }
      },
      comment: '把这个按钮右侧间距调小到 8px 并加上加载态图标'
    })
    expect(text).toContain('网页批注：控制台（`http://localhost:5173/dashboard`）')
    expect(text).toContain('selector: header.top-nav > button.cta-primary')
    expect(text).toContain('tag: <button>')
    expect(text).toContain('box: 97x32 @ (420, 16)')
    expect(text).toContain('styles: color: rgb(255, 255, 255); fontSize: 13px; padding: 6px 12px')
    expect(text).toContain('text: 立即发布')
    expect(text).toContain('修改意见：把这个按钮右侧间距调小到 8px 并加上加载态图标')
  })

  it('supports whole-page fallback annotation and rejects empty comments', () => {
    expect(formatBrowserAnnotationForAi({ pageUrl: 'http://localhost:3000', comment: '   ' })).toBe('')
    const pageOnly = formatBrowserAnnotationForAi({
      pageUrl: 'http://localhost:3000/login',
      comment: '整体表单垂直居中偏上，往下移一点'
    })
    expect(pageOnly).toContain('网页批注：`http://localhost:3000/login`')
    expect(pageOnly).not.toContain('```')
    expect(pageOnly).toContain('修改意见：整体表单垂直居中偏上，往下移一点')
  })
})
