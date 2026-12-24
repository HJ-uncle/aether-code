import type { TokenizerAndRendererExtension, Tokens } from 'marked'

export interface MathBlockToken extends Tokens.Generic {
  type: 'mathBlock'
  raw: string
  text: string
}

export interface MathInlineToken extends Tokens.Generic {
  type: 'mathInline'
  raw: string
  text: string
  displayMode: boolean
}

const MAX_MATH_SOURCE_LENGTH = 8192
const MATH_CACHE_LIMIT = 256
const BLOCKED_KATEX_HTML_RE = /<(?:script|iframe|object|embed|link|meta)\b|\bon[a-z]+\s*=|javascript\s*:/i

type KatexModule = typeof import('katex')

let katexModule: KatexModule | null = null
let katexLoadPromise: Promise<KatexModule> | null = null
const htmlCache = new Map<string, string>()

function cacheKey(tex: string, displayMode: boolean): string {
  return `${displayMode ? '1' : '0'}\0${tex}`
}

function readCache(key: string): string | undefined {
  const hit = htmlCache.get(key)
  if (hit === undefined) return undefined
  htmlCache.delete(key)
  htmlCache.set(key, hit)
  return hit
}

function writeCache(key: string, html: string): void {
  htmlCache.delete(key)
  htmlCache.set(key, html)
  if (htmlCache.size > MATH_CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value
    if (oldest !== undefined) htmlCache.delete(oldest)
  }
}

function isSafeKatexHtml(html: string): boolean {
  return html.length > 0 && !BLOCKED_KATEX_HTML_RE.test(html)
}

function renderWithKatex(katex: KatexModule, tex: string, displayMode: boolean): string | null {
  const trimmed = tex.trim()
  if (!trimmed || trimmed.length > MAX_MATH_SOURCE_LENGTH) return null
  const key = cacheKey(trimmed, displayMode)
  const cached = readCache(key)
  if (cached !== undefined) return cached
  try {
    const rendered = katex.renderToString(trimmed, {
      displayMode,
      output: 'htmlAndMathml',
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      maxExpand: 1000,
      maxSize: 500,
      errorColor: 'var(--err)',
    })
    if (!isSafeKatexHtml(rendered)) return null
    writeCache(key, rendered)
    return rendered
  } catch {
    return null
  }
}

/**
 * 同步读取缓存或使用已加载的 KaTeX 模块直接渲染，避免首次加载完成后再次出现 fallback 闪烁。
 */
export function getCachedKatexHtml(tex: string, displayMode: boolean): string | null {
  const trimmed = tex.trim()
  if (!trimmed || trimmed.length > MAX_MATH_SOURCE_LENGTH) return null
  const cached = readCache(cacheKey(trimmed, displayMode))
  if (cached !== undefined) return cached
  if (!katexModule) return null
  return renderWithKatex(katexModule, trimmed, displayMode)
}

/**
 * 按需加载 KaTeX 与其最小化样式（构建期已裁剪仅保留 .woff2 字体），无公式会话零成本。
 */
export function loadKatex(): Promise<KatexModule> {
  if (katexModule) return Promise.resolve(katexModule)
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => {
      const resolved = (mod.default ?? mod) as KatexModule
      katexModule = resolved
      return resolved
    }).catch(error => {
      katexLoadPromise = null
      throw error
    })
  }
  return katexLoadPromise
}

export async function renderKatexHtml(tex: string, displayMode: boolean): Promise<string | null> {
  const sync = getCachedKatexHtml(tex, displayMode)
  if (sync !== null) return sync
  const trimmed = tex.trim()
  if (!trimmed || trimmed.length > MAX_MATH_SOURCE_LENGTH) return null
  try {
    const katex = await loadKatex()
    return renderWithKatex(katex, trimmed, displayMode)
  } catch {
    return null
  }
}

/** 仅用于测试重置缓存。 */
export function resetKatexCacheForTest(): void {
  htmlCache.clear()
}

const ASCII_WORD_RE = /[0-9A-Za-z]/

function isEscaped(src: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && src.charCodeAt(i) === 92; i -= 1) {
    backslashes += 1
  }
  return (backslashes & 1) === 1
}

/** 查找行内数学公式的起始偏移，提前跳过紧跟英数字或反斜杠转义的 `$` 以防货币/Shell 误判。 */
function findInlineMathStart(src: string): number | undefined {
  let index = 0
  while (index < src.length) {
    const ch = src.charCodeAt(index)
    if (ch === 36 /* $ */) {
      if (!isEscaped(src, index)) {
        const isDouble = src.charCodeAt(index + 1) === 36
        const prev = index > 0 ? src[index - 1] : ''
        if (isDouble || !ASCII_WORD_RE.test(prev)) {
          return index
        }
      }
      index += 1
      continue
    }
    if (ch === 92 /* \ */) {
      const next = src.charCodeAt(index + 1)
      if ((next === 40 /* ( */ || next === 91 /* [ */) && !isEscaped(src, index)) {
        return index
      }
    }
    index += 1
  }
  return undefined
}

function findUnescapedPair(src: string, start: number, first: number, second: number): number {
  for (let i = start; i + 1 < src.length; i += 1) {
    const ch = src.charCodeAt(i)
    if (ch === 10 && src.charCodeAt(i + 1) === 10) return -1
    if (ch === first && src.charCodeAt(i + 1) === second && !isEscaped(src, i)) {
      return i
    }
  }
  return -1
}

function findInlineSingleDollarClose(src: string): number {
  // 起始 `$` 后不能紧跟空白或另一个 `$`
  if (src.length < 3 || src.charCodeAt(1) === 36 || /\s/.test(src[1])) return -1
  for (let i = 1; i < src.length; i += 1) {
    const ch = src.charCodeAt(i)
    if (ch === 92 /* \ */) {
      i += 1
      continue
    }
    if (ch === 10 && src.charCodeAt(i + 1) === 10) return -1
    if (ch === 36 /* $ */) {
      // 结束 `$` 前不能是空白，后不能紧跟 `$` 或 ASCII 字母/数字（避免 $50-$100、$HOME/$PATH 误判）
      if (/\s/.test(src[i - 1])) return -1
      const after = src[i + 1] ?? ''
      if (after === '$' || ASCII_WORD_RE.test(after)) return -1
      return i
    }
  }
  return -1
}

function lastTokenEndsWithAsciiWordOrSlash(tokens: Tokens.Generic[] | undefined): boolean {
  if (!tokens || tokens.length === 0) return false
  const prev = tokens[tokens.length - 1]
  const raw = typeof prev?.raw === 'string' ? prev.raw : ''
  if (!raw) return false
  const tail = raw[raw.length - 1]
  return tail === '\\' || ASCII_WORD_RE.test(tail)
}

const SINGLE_LINE_DOLLAR_BLOCK_RE = /^ {0,3}\$\$([^\n]+?)\$\$[ \t]*(?:\n+|$)/
const MULTI_LINE_DOLLAR_BLOCK_RE = /^ {0,3}\$\$([^\n]*)\n([\s\S]*?)\n {0,3}\$\$[ \t]*(?:\n+|$)/
const SINGLE_LINE_BRACKET_BLOCK_RE = /^ {0,3}\\\[([^\n]+?)\\\][ \t]*(?:\n+|$)/
const MULTI_LINE_BRACKET_BLOCK_RE = /^ {0,3}\\\[[ \t]*\n([\s\S]*?)\n {0,3}\\\][ \t]*(?:\n+|$)/

/**
 * 为 Marked 提供块级（`$$...$$`、`\[...\]`）与行内（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`）数学公式分词扩展。
 * 未闭合的定界符（如流式输出中）不提前匹配，避免半截公式抖动或报错。
 */
export function createMathExtensions(): TokenizerAndRendererExtension[] {
  const mathBlock: TokenizerAndRendererExtension = {
    name: 'mathBlock',
    level: 'block',
    start(src: string): number | undefined {
      const dollar = src.search(/^ {0,3}\$\$/m)
      const bracket = src.search(/^ {0,3}\\\[/m)
      if (dollar === -1) return bracket === -1 ? undefined : bracket
      if (bracket === -1) return dollar
      return Math.min(dollar, bracket)
    },
    tokenizer(src: string): MathBlockToken | undefined {
      if (src.startsWith('$$') || /^ {1,3}\$\$/.test(src)) {
        const single = SINGLE_LINE_DOLLAR_BLOCK_RE.exec(src)
        if (single && single[1].trim().length > 0 && !single[1].includes('$$')) {
          return { type: 'mathBlock', raw: single[0], text: single[1].trim() }
        }
        const multi = MULTI_LINE_DOLLAR_BLOCK_RE.exec(src)
        if (multi) {
          const head = multi[1].trim()
          if (!head.includes('$$')) {
            const combined = head ? `${head}\n${multi[2]}` : multi[2]
            if (combined.trim().length > 0) {
              return { type: 'mathBlock', raw: multi[0], text: combined.trim() }
            }
          }
        }
        return undefined
      }
      if (/^ {0,3}\\\[/ .test(src)) {
        const multi = MULTI_LINE_BRACKET_BLOCK_RE.exec(src)
        if (multi && multi[1].trim().length > 0) {
          return { type: 'mathBlock', raw: multi[0], text: multi[1].trim() }
        }
        const single = SINGLE_LINE_BRACKET_BLOCK_RE.exec(src)
        if (single && single[1].trim().length > 0 && !single[1].includes('\\]')) {
          return { type: 'mathBlock', raw: single[0], text: single[1].trim() }
        }
      }
      return undefined
    },
  }

  const mathInline: TokenizerAndRendererExtension = {
    name: 'mathInline',
    level: 'inline',
    start(src: string): number | undefined {
      return findInlineMathStart(src)
    },
    tokenizer(src: string, tokens: Tokens.Generic[]): MathInlineToken | undefined {
      if (src.startsWith('\\(')) {
        const close = findUnescapedPair(src, 2, 92 /* \ */, 41 /* ) */)
        if (close === -1) return undefined
        const body = src.slice(2, close).trim()
        if (!body) return undefined
        return {
          type: 'mathInline',
          raw: src.slice(0, close + 2),
          text: body,
          displayMode: false,
        }
      }
      if (src.startsWith('\\[')) {
        const close = findUnescapedPair(src, 2, 92 /* \ */, 93 /* ] */)
        if (close === -1) return undefined
        const body = src.slice(2, close).trim()
        if (!body) return undefined
        return {
          type: 'mathInline',
          raw: src.slice(0, close + 2),
          text: body,
          displayMode: true,
        }
      }
      if (src.startsWith('$$')) {
        const close = findUnescapedPair(src, 2, 36 /* $ */, 36 /* $ */)
        if (close === -1) return undefined
        const body = src.slice(2, close).trim()
        if (!body) return undefined
        return {
          type: 'mathInline',
          raw: src.slice(0, close + 2),
          text: body,
          displayMode: true,
        }
      }
      if (src.startsWith('$')) {
        if (lastTokenEndsWithAsciiWordOrSlash(tokens)) return undefined
        const close = findInlineSingleDollarClose(src)
        if (close === -1) return undefined
        const body = src.slice(1, close)
        if (!body.trim()) return undefined
        return {
          type: 'mathInline',
          raw: src.slice(0, close + 1),
          text: body,
          displayMode: false,
        }
      }
      return undefined
    },
  }

  return [mathBlock, mathInline]
}
