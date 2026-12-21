import { describe, expect, it } from 'vitest'
import { searchSpreadsheetSources, type SpreadsheetPageSource } from './spreadsheet-page'

function createSource(rows: (string | number | null)[][], merges: string[] = []): SpreadsheetPageSource {
  const rowCount = rows.length
  const columnCount = Math.max(0, ...rows.map(row => row.length))
  return {
    rowCount,
    columnCount,
    model: { merges },
    getCell: (row, column) => {
      const value = rows[row - 1]?.[column - 1] ?? null
      const text = value === null ? '' : String(value)
      const cell = { value, text, numFmt: '' }
      return { ...cell, isMerged: false, master: cell, style: {} }
    },
    getColumn: () => ({}),
    getRow: () => ({}),
  }
}

describe('searchSpreadsheetSources', () => {
  it('matches case-insensitively in current sheet and whole workbook', () => {
    const sources = [
      createSource([
        ['部门', '负责人'],
        ['互动娱乐事业群', '姜卓成(jiangzhuocheng)'],
        ['艺术采购部', '陈邦镰'],
      ]),
      createSource([
        ['明细', '金额'],
        ['互动娱乐事业群-水滴', 6667.74],
      ]),
    ]

    const sheetOnly = searchSpreadsheetSources(sources, '互动娱乐', 'sheet', 0, false)
    expect(sheetOnly.matches).toEqual([{ sheet: 0, row: 1, column: 0 }])
    expect(sheetOnly.truncated).toBe(false)

    const workbook = searchSpreadsheetSources(sources, '互动娱乐', 'workbook', 0, false)
    expect(workbook.matches).toEqual([
      { sheet: 0, row: 1, column: 0 },
      { sheet: 1, row: 1, column: 0 },
    ])

    const caseInsensitive = searchSpreadsheetSources(sources, 'JIANGZHUOCHENG', 'sheet', 0, false)
    expect(caseInsensitive.matches).toEqual([{ sheet: 0, row: 1, column: 1 }])
  })

  it('deduplicates merged cells and respects match limit', () => {
    const source = createSource([
      ['合并标题', '合并标题'],
      ['普通项', '普通项'],
    ], ['A1:B1'])

    const merged = searchSpreadsheetSources([source], '合并标题', 'sheet', 0, false)
    expect(merged.matches).toEqual([{ sheet: 0, row: 0, column: 0 }])

    const limited = searchSpreadsheetSources([source], '普通项', 'sheet', 0, false, 1)
    expect(limited.matches).toEqual([{ sheet: 0, row: 1, column: 0 }])
    expect(limited.truncated).toBe(true)
  })
})
