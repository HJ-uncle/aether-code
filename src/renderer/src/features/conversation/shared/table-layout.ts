import type { Tokens } from 'marked'

export type TableColumnSize = 'sm' | 'md' | 'lg'

export interface AnalyzedTableColumn {
  align: 'left' | 'center' | 'right'
  numeric: boolean
  size: TableColumnSize
}

const PLACEHOLDER_CELL_RE = /^(?:-|—|–|--|n\/a|na|null|none|\/|~|暂无|无)$/i

/**
 * Recognizes financial figures, counts, percentages, deltas, ratios, durations, byte sizes, and resolutions.
 */
const NUMERIC_CELL_RE =
  /^[~≈<>≤≥±+-]?\s*(?:[$¥€£₹]|USD|CNY|RMB|EUR|GBP)?\s*[+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|‰|bp|bps|px|rem|em|pt|ms|s|m|h|d|ns|us|µs|B|KB|MB|GB|TB|KiB|MiB|GiB|Hz|kHz|MHz|GHz|fps|x|×|倍|元|万|亿|千|百|个|条|次|份|项|行|页|天|小时|分钟|秒))?$/i

const NUMERIC_PAIR_RE = /^\d+(?:\.\d+)?\s*(?:\/|×|x|:)\s*\d+(?:\.\d+)?(?:\s*%)?$/i

export function isNumericTableCell(raw: string): boolean {
  const text = raw.trim()
  if (!text) return false
  // Strip lightweight markdown inline emphasis/code wrappers around numbers (e.g., `**12.5%**`, `` `42ms` ``).
  const cleaned = text.replace(/^[`*_~]+|[`*_~]+$/g, '').trim()
  if (!cleaned) return false
  return NUMERIC_CELL_RE.test(cleaned) || NUMERIC_PAIR_RE.test(cleaned)
}

function visualLength(text: string): number {
  let width = 0
  for (const ch of text.trim()) {
    const code = ch.codePointAt(0) ?? 0
    width += code > 0x2e80 ? 2 : 1
  }
  return width
}

export function analyzeTableColumns(token: Tokens.Table): AnalyzedTableColumn[] {
  const columnCount = token.header.length
  const results: AnalyzedTableColumn[] = []

  for (let col = 0; col < columnCount; col++) {
    const explicit = token.align?.[col]
    let nonEmpty = 0
    let numericCount = 0
    let maxWidth = visualLength(token.header[col]?.text ?? '')

    for (const row of token.rows) {
      const raw = (row[col]?.text ?? '').trim()
      if (raw) {
        const w = visualLength(raw)
        if (w > maxWidth) maxWidth = w
      }
      if (!raw || PLACEHOLDER_CELL_RE.test(raw)) continue
      nonEmpty += 1
      if (isNumericTableCell(raw)) numericCount += 1
    }

    const numeric = nonEmpty > 0 && numericCount / nonEmpty >= 0.8
    const align: 'left' | 'center' | 'right' =
      explicit === 'left' || explicit === 'center' || explicit === 'right'
        ? explicit
        : numeric
          ? 'right'
          : 'left'

    const size: TableColumnSize = maxWidth <= 10 ? 'sm' : maxWidth <= 26 ? 'md' : 'lg'
    results.push({ align, numeric, size })
  }

  return results
}
