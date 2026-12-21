import { describe, expect, it } from 'vitest'
import { extractHtmlPlainText, searchPageTexts } from './document-search'

describe('document-search', () => {
  it('finds case-insensitive matches across multiple pages and respects limit', () => {
    const pages = [
      'Aether 文档预览支持 PDF 搜索，PDF 文本层高亮。',
      '第二页包含 Word 与 PPT 内容，以及 pdf 大小写测试。',
    ]

    const result = searchPageTexts(pages, 'pdf')
    expect(result.truncated).toBe(false)
    expect(result.matches).toEqual([
      { page: 0, indexInPage: 0 },
      { page: 0, indexInPage: 1 },
      { page: 1, indexInPage: 0 },
    ])

    const limited = searchPageTexts(pages, 'pdf', 2)
    expect(limited.truncated).toBe(true)
    expect(limited.matches).toHaveLength(2)
  })

  it('extracts plain text from sanitized html without style blocks', () => {
    const html = '<style>.title { color: red; }</style><section><h1>季度报告</h1><p>核心指标达成 120%</p></section>'
    const text = extractHtmlPlainText(html)
    expect(text).toContain('季度报告')
    expect(text).toContain('核心指标达成 120%')
    expect(text).not.toContain('color: red')
  })
})
