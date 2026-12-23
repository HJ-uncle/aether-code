import { describe, expect, it } from 'vitest'
import { computeNoteInlineDiff, type NoteDiffSegment } from '../diff'

function reconstructOriginal(segments: readonly NoteDiffSegment[]): string {
  return segments.filter(s => s.type !== 'ins').map(s => s.text).join('')
}

function reconstructPolished(segments: readonly NoteDiffSegment[]): string {
  return segments.filter(s => s.type !== 'del').map(s => s.text).join('')
}

describe('computeNoteInlineDiff', () => {
  it('highlights inline Chinese additions and replacements cleanly', () => {
    const original = '不为表面的简洁牺牲必要能力。'
    const polished = '不因追求表面的简洁而牺牲必要能力。'
    const segments = computeNoteInlineDiff(original, polished)

    expect(reconstructOriginal(segments)).toBe(original)
    expect(reconstructPolished(segments)).toBe(polished)
    expect(segments).toEqual([
      { type: 'equal', text: '不' },
      { type: 'del', text: '为' },
      { type: 'ins', text: '因追求' },
      { type: 'equal', text: '表面的简洁' },
      { type: 'ins', text: '而' },
      { type: 'equal', text: '牺牲必要能力。' }
    ])
  })

  it('keeps unchanged lines intact and highlights newly added list items', () => {
    const original = [
      '我们的核心是：**轻量、精简、快速和易操作。**',
      '',
      '- 简单自然：少引入新概念。',
      '- 稳定可靠：保护用户数据。'
    ].join('\n')
    const polished = [
      '我们的核心是：**轻量、精简、快速且易操作。**',
      '',
      '- 简单自然：尽量少引入新概念。',
      '- 直观易操作：降低上手成本。',
      '- 稳定可靠：保护用户数据。'
    ].join('\n')
    const segments = computeNoteInlineDiff(original, polished)

    expect(reconstructOriginal(segments)).toBe(original)
    expect(reconstructPolished(segments)).toBe(polished)
    expect(segments.some(s => s.type === 'ins' && s.text.includes('直观易操作：降低上手成本。'))).toBe(true)
    expect(segments.some(s => s.type === 'equal' && s.text.includes('- 稳定可靠：保护用户数据。'))).toBe(true)
  })

  it('falls back to block deletion and insertion on near-total rewrites instead of noisy character fragments', () => {
    const original = '今天天气很好，适合去公园散步。'
    const polished = '重构登录接口并补充完整单元测试。'
    const segments = computeNoteInlineDiff(original, polished)

    expect(reconstructOriginal(segments)).toBe(original)
    expect(reconstructPolished(segments)).toBe(polished)
    expect(segments).toEqual([
      { type: 'del', text: original },
      { type: 'ins', text: polished }
    ])
  })

  it('keeps English words atomic and never splits surrogate pairs', () => {
    const original = '🚀 fix login bug in auth service'
    const polished = '✨ resolve login issue in auth service'
    const segments = computeNoteInlineDiff(original, polished)

    expect(reconstructOriginal(segments)).toBe(original)
    expect(reconstructPolished(segments)).toBe(polished)
    expect(segments.filter(s => s.type === 'del').map(s => s.text)).toEqual(['🚀', 'fix', 'bug'])
    expect(segments.filter(s => s.type === 'ins').map(s => s.text)).toEqual(['✨', 'resolve', 'issue'])
  })

  it('handles identical and empty inputs without errors', () => {
    expect(computeNoteInlineDiff('hello', 'hello')).toEqual([{ type: 'equal', text: 'hello' }])
    expect(computeNoteInlineDiff('', 'new')).toEqual([{ type: 'ins', text: 'new' }])
    expect(computeNoteInlineDiff('old', '')).toEqual([{ type: 'del', text: 'old' }])
    expect(computeNoteInlineDiff('', '')).toEqual([])
  })
})
