import { describe, expect, it } from 'vitest'
import { composePromptWithQuotes, formatQuotedMarkdown, quotePreviewLine } from '../SelectionQuoteBar'

describe('SelectionQuoteBar helpers (#4)', () => {
  it('formats single and multi-line selections as markdown blockquotes', () => {
    expect(formatQuotedMarkdown('核心性能结论')).toBe('> 核心性能结论\n\n')
    expect(formatQuotedMarkdown('第一行\r\n\r\n第二行')).toBe('> 第一行\n>\n> 第二行\n\n')
    expect(formatQuotedMarkdown('   ')).toBe('')
  })

  it('collapses preview line and composes outgoing prompt with quoted snippets', () => {
    expect(quotePreviewLine('  第一行\n  第二行  ')).toBe('第一行 第二行')
    expect(composePromptWithQuotes(['要点 A', '要点 B'], '请展开解释')).toBe('> 要点 A\n\n> 要点 B\n\n请展开解释')
    expect(composePromptWithQuotes(['仅引用'], '')).toBe('> 仅引用')
    expect(composePromptWithQuotes([], '普通问题')).toBe('普通问题')
  })
})
