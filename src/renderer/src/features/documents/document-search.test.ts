import { describe, expect, it } from 'vitest'
import {
  extractHtmlPlainText,
  extractHtmlPlainTextsChunked,
  searchPageTexts,
  searchPageTextsChunked,
  type DocumentSearchResult
} from './document-search'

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

  it('runs chunked search asynchronously with progressive results and respects limit', async () => {
    const pages = Array.from({ length: 12 }, (_, idx) =>
      idx % 3 === 0 ? `第 ${idx + 1} 页 Aether 文档` : `第 ${idx + 1} 页无关文本`
    )
    const partials: DocumentSearchResult[] = []
    const result = await searchPageTextsChunked(pages, 'aether', {
      yieldBudgetMs: 1,
      onProgress: partial => partials.push(partial)
    })
    expect(result).toEqual(searchPageTexts(pages, 'aether'))
    expect(result.matches).toHaveLength(4)

    const limited = await searchPageTextsChunked(pages, 'aether', { limit: 2, yieldBudgetMs: 1 })
    expect(limited.truncated).toBe(true)
    expect(limited.matches).toHaveLength(2)
  })

  it('aborts chunked search and chunked html extraction immediately when signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const searchRes = await searchPageTextsChunked(['aether', 'aether'], 'aether', { signal: controller.signal })
    expect(searchRes).toEqual({ matches: [], truncated: false })

    const cache = new Map<string, string>()
    const texts = await extractHtmlPlainTextsChunked(['<p>hello</p>'], cache, { signal: controller.signal })
    expect(texts).toEqual([])
    expect(cache.size).toBe(0)
  })

  it('caches extracted html plain text across repeated chunked extractions', async () => {
    const cache = new Map<string, string>()
    const pages = ['<section><p>第一页</p></section>', '<section><p>第二页</p></section>']
    const first = await extractHtmlPlainTextsChunked(pages, cache, { yieldBudgetMs: 100 })
    expect(first[0]).toContain('第一页')
    expect(first[1]).toContain('第二页')
    expect(cache.size).toBe(2)

    cache.set(pages[0], '命中缓存文本')
    const second = await extractHtmlPlainTextsChunked(pages, cache, { yieldBudgetMs: 100 })
    expect(second[0]).toBe('命中缓存文本')
  })
})
