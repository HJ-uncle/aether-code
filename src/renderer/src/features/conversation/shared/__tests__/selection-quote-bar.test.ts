import { describe, expect, it, vi } from 'vitest'
import {
  SELECTION_QUICK_PROMPTS,
  buildSelectionMenuItems,
  composePromptWithQuotes,
  formatFindSelectionQuery,
  formatQuotedMarkdown,
  quotePreviewLine
} from '../SelectionQuoteBar'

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

  it('normalizes find queries to a single line within 120 characters', () => {
    expect(formatFindSelectionQuery('  第一行\n\t第二行  ')).toBe('第一行 第二行')
    expect(formatFindSelectionQuery('   ')).toBe('')
    expect(formatFindSelectionQuery('a'.repeat(150)).length).toBe(120)
  })

  it('builds full context menu items with quote, copy, AI actions, translate submenu, find, notes and select-all', () => {
    const onQuote = vi.fn()
    const onCopy = vi.fn()
    const onAsk = vi.fn()
    const onFind = vi.fn()
    const onSaveNote = vi.fn()
    const onSelectAllMessage = vi.fn()
    const clearSelection = vi.fn()
    const raw = '  第一行\r\n第二行  '

    const items = buildSelectionMenuItems({
      rawText: raw,
      onQuote,
      onCopy,
      onAsk,
      onFind,
      onSaveNote,
      onSelectAllMessage,
      clearSelection
    })

    expect(items.map((item) => item.id)).toEqual([
      'quote',
      'copy',
      'copy-as-quote',
      'ask-explain',
      'ask-elaborate',
      'ask-summarize',
      'ask-translate',
      'find-in-conversation',
      'save-to-notes',
      'select-all-message'
    ])

    items.find((item) => item.id === 'copy')?.onSelect()
    expect(onCopy).toHaveBeenCalledWith(raw)

    items.find((item) => item.id === 'copy-as-quote')?.onSelect()
    expect(onCopy).toHaveBeenCalledWith('> 第一行\n> 第二行')

    items.find((item) => item.id === 'ask-explain')?.onSelect()
    expect(onAsk).toHaveBeenCalledWith('第一行\n第二行', SELECTION_QUICK_PROMPTS.explain)
    expect(clearSelection).toHaveBeenCalledTimes(1)

    const translate = items.find((item) => item.id === 'ask-translate')
    expect(translate?.children?.map((child) => child.id)).toEqual(['ask-translate-zh', 'ask-translate-en'])
    translate?.children?.[1]?.onSelect()
    expect(onAsk).toHaveBeenCalledWith('第一行\n第二行', SELECTION_QUICK_PROMPTS.translateEn)

    items.find((item) => item.id === 'find-in-conversation')?.onSelect()
    expect(onFind).toHaveBeenCalledWith('第一行 第二行')

    items.find((item) => item.id === 'save-to-notes')?.onSelect()
    expect(onSaveNote).toHaveBeenCalledWith(raw)

    items.find((item) => item.id === 'select-all-message')?.onSelect()
    expect(onSelectAllMessage).toHaveBeenCalledTimes(1)
  })

  it('omits write actions in readOnly mode while keeping copy, find, note and select-all', () => {
    const items = buildSelectionMenuItems({
      rawText: '已归档消息中的文本',
      readOnly: true,
      onQuote: vi.fn(),
      onCopy: vi.fn(),
      onAsk: vi.fn(),
      onFind: vi.fn(),
      onSaveNote: vi.fn(),
      onSelectAllMessage: vi.fn()
    })

    expect(items.map((item) => item.id)).toEqual([
      'copy',
      'copy-as-quote',
      'find-in-conversation',
      'save-to-notes',
      'select-all-message'
    ])
  })
})
