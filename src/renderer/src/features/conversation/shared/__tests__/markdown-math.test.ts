import { describe, expect, it, beforeEach } from 'vitest'
import { Marked, type Token } from 'marked'
import {
  createMathExtensions,
  getCachedKatexHtml,
  renderKatexHtml,
  resetKatexCacheForTest,
  type MathBlockToken,
  type MathInlineToken,
} from '../markdown-math'
import { stablePrefixLength } from '../Markdown'

function createTestMarked(): Marked {
  const instance = new Marked({ gfm: true, breaks: false })
  instance.use({ extensions: createMathExtensions() })
  return instance
}

function collectTypes(tokens: Token[]): Array<{ type: string; text?: string; displayMode?: boolean }> {
  const out: Array<{ type: string; text?: string; displayMode?: boolean }> = []
  const walk = (list: Token[] | undefined): void => {
    if (!list) return
    for (const token of list) {
      if (token.type === 'mathBlock') {
        const math = token as MathBlockToken
        out.push({ type: 'mathBlock', text: math.text })
      } else if (token.type === 'mathInline') {
        const math = token as MathInlineToken
        out.push({ type: 'mathInline', text: math.text, displayMode: math.displayMode })
      } else if ('tokens' in token && Array.isArray(token.tokens)) {
        walk(token.tokens as Token[])
      }
    }
  }
  walk(tokens)
  return out
}

describe('markdown-math tokenizer & stablePrefixLength', () => {
  const marked = createTestMarked()

  beforeEach(() => {
    resetKatexCacheForTest()
  })

  it('parses block and inline LaTeX delimiters accurately', () => {
    const md = [
      '当$n>0$时，欧拉公式为 $e^{i\\pi} + 1 = 0$，亦可写作 \\(a^2 + b^2 = c^2\\)。',
      '',
      '$$',
      'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
      '$$',
      '',
      '\\[',
      '\\int_0^1 x^2 dx = \\frac{1}{3}',
      '\\]',
    ].join('\n')

    const hits = collectTypes(marked.lexer(md))
    expect(hits).toEqual([
      { type: 'mathInline', text: 'n>0', displayMode: false },
      { type: 'mathInline', text: 'e^{i\\pi} + 1 = 0', displayMode: false },
      { type: 'mathInline', text: 'a^2 + b^2 = c^2', displayMode: false },
      { type: 'mathBlock', text: 'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}' },
      { type: 'mathBlock', text: '\\int_0^1 x^2 dx = \\frac{1}{3}' },
    ])
  })

  it('avoids false positives on currency ranges, shell variables, escaped dollars and code', () => {
    const samples = [
      '本次预算大约 $50 到 $100 左右。',
      '价格区间是 $50-$100，性价比很高。',
      '在终端执行 echo $HOME/$PATH 查看环境变量。',
      '标识符 foo$bar$baz 不应被拆成公式。',
      '转义符号 \\$50 和 \\$100 应保持原文。',
      '行内代码 `$x + y$` 和 `$$a+b$$` 必须保持代码样式。',
      '```tex\n$$\\frac{1}{2}$$\n```',
    ]
    for (const sample of samples) {
      expect(collectTypes(marked.lexer(sample)), sample).toEqual([])
    }
  })

  it('does not prematurely tokenize unclosed streaming math blocks', () => {
    expect(collectTypes(marked.lexer('$$\n\\sum_{i=1}^n i'))).toEqual([])
    expect(collectTypes(marked.lexer('\\[\n\\alpha + \\beta'))).toEqual([])
  })

  it('keeps stablePrefixLength from splitting across blank lines inside multiline math blocks', () => {
    const unclosed = '第一段\n\n$$\na = 1\n\nb = 2\n'
    expect(stablePrefixLength(unclosed)).toBe('第一段\n\n'.length)

    const closed = '第一段\n\n$$\na = 1\n\nb = 2\n$$\n\n尾段'
    expect(stablePrefixLength(closed)).toBe('第一段\n\n$$\na = 1\n\nb = 2\n$$\n\n'.length)

    const bracketUnclosed = '前文\n\n\\[\nx = 1\n\ny = 2\n'
    expect(stablePrefixLength(bracketUnclosed)).toBe('前文\n\n'.length)

    const singleLine = '前文\n\n$$x^2 + y^2 = z^2$$\n\n后文'
    expect(stablePrefixLength(singleLine)).toBe('前文\n\n$$x^2 + y^2 = z^2$$\n\n'.length)
  })

  it('renders via KaTeX with caching, strict trust=false and DoS protection', async () => {
    const html = await renderKatexHtml('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', true)
    expect(html).not.toBeNull()
    expect(html).toContain('katex-display')
    expect(html).toContain('<math')
    // 加载后二次读取应同步命中 LRU 缓存
    expect(getCachedKatexHtml('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', true)).toBe(html)

    // trust: false 下禁止输出 javascript: 链接或事件处理器
    const untrusted = await renderKatexHtml('\\href{javascript:alert(1)}{click}', false)
    if (untrusted !== null) {
      expect(untrusted.toLowerCase()).not.toContain('javascript:')
      expect(untrusted.toLowerCase()).not.toContain('<script')
    }

    // 递归宏 DoS 不会卡死或抛未捕获异常
    const macroBomb = await renderKatexHtml('\\def\\a{\\a\\a}\\a', false)
    expect(macroBomb === null || typeof macroBomb === 'string').toBe(true)
  })
})
