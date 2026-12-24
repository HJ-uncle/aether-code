import { describe, expect, it } from 'vitest'
import { Marked, type Tokens } from 'marked'
import { analyzeTableColumns, isNumericTableCell } from '../table-layout'

function parseTable(md: string): Tokens.Table {
  const marked = new Marked({ gfm: true })
  const token = marked.lexer(md).find((t): t is Tokens.Table => t.type === 'table')
  if (!token) throw new Error('expected table token')
  return token
}

describe('table-layout (#7)', () => {
  it('detects diverse numeric formats', () => {
    expect(isNumericTableCell('1,234.56')).toBe(true)
    expect(isNumericTableCell('+12.5%')).toBe(true)
    expect(isNumericTableCell('-3.2%')).toBe(true)
    expect(isNumericTableCell('$99.00')).toBe(true)
    expect(isNumericTableCell('¥1,200')).toBe(true)
    expect(isNumericTableCell('450ms')).toBe(true)
    expect(isNumericTableCell('128 KB')).toBe(true)
    expect(isNumericTableCell('2.4x')).toBe(true)
    expect(isNumericTableCell('**98.5%**')).toBe(true)
    expect(isNumericTableCell('1920×1080')).toBe(true)
    expect(isNumericTableCell('React 19')).toBe(false)
    expect(isNumericTableCell('优化说明')).toBe(false)
  })

  it('right-aligns numeric columns automatically while preserving explicit markdown alignment', () => {
    const md = [
      '| 项目 | 耗时 | 变化 | 居中数字 | 描述说明 |',
      '| --- | --- | --- | :---: | --- |',
      '| 冷启动 | 420ms | -18.5% | 100 | 首次打开窗口并渲染主界面完成耗时 |',
      '| 切换会话 | 38ms | -42.0% | 200 | 在 50 个历史会话之间快速切换 |',
      '| 内存占用 | 128 MB | — | 300 | 常驻渲染进程内存峰值 |'
    ].join('\n')
    const cols = analyzeTableColumns(parseTable(md))
    expect(cols).toHaveLength(5)
    expect(cols[0]).toMatchObject({ align: 'left', numeric: false })
    expect(cols[1]).toMatchObject({ align: 'right', numeric: true, size: 'sm' })
    expect(cols[2]).toMatchObject({ align: 'right', numeric: true, size: 'sm' })
    // Explicit center align must be preserved even though values are numeric
    expect(cols[3]).toMatchObject({ align: 'center', numeric: true })
    expect(cols[4]).toMatchObject({ align: 'left', numeric: false, size: 'lg' })
  })
})
