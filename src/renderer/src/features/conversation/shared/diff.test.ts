import { describe, expect, it } from 'vitest'
import { computeLineDiff, diffStats } from './diff'

describe('computeLineDiff', () => {
  it('大文件远距离多点局部编辑应精确统计增删，不退化为整段估算', () => {
    const oldLines = Array.from({ length: 2000 }, (_, i) => `line-${i + 1}\n`)
    const newLines = [...oldLines]
    // 类似 chat.ts：第 74 行删 1 行，第 1795 行改 1 行（跨度 > 1700 行）
    newLines.splice(73, 1)
    newLines[1793] = 'line-1795-modified\n'

    const rows = computeLineDiff(oldLines.join(''), newLines.join(''))
    const stats = diffStats(rows)

    expect(stats).toEqual({ added: 1, removed: 2, approximate: false })
    expect(rows.filter(r => r.type === 'del').map(r => r.oldNo)).toEqual([74, 1795])
    expect(rows.filter(r => r.type === 'add').map(r => r.newNo)).toEqual([1794])
  })

  it('还原前后文本一致且行号连续', () => {
    const oldText = 'a\nb\nc\nd\ne\n'
    const newText = 'a\nx\nc\ny\nz\ne\n'
    const rows = computeLineDiff(oldText, newText)
    const stats = diffStats(rows)

    expect(stats).toEqual({ added: 3, removed: 2, approximate: false })
    const reconstructedOld = rows.filter(r => r.type !== 'add').map(r => `${r.text}\n`).join('')
    const reconstructedNew = rows.filter(r => r.type !== 'del').map(r => `${r.text}\n`).join('')
    expect(reconstructedOld).toBe(oldText)
    expect(reconstructedNew).toBe(newText)
  })

  it('末尾无换行符的行不与有换行符的行视为相同', () => {
    const rows = computeLineDiff('a\nb', 'a\nb\n')
    const stats = diffStats(rows)
    expect(stats).toEqual({ added: 1, removed: 1, approximate: false })
    expect(rows.find(r => r.type === 'del')?.noNewline).toBe(true)
    expect(rows.find(r => r.type === 'add')?.noNewline).toBeUndefined()
  })

  it('真实编辑距离超过预算且存在共同行时才标记 approximate', () => {
    // 构造 2000 行几乎全部重写但夹杂共同行的场景（D > 1500）
    const oldLines = Array.from({ length: 2000 }, (_, i) => (i === 1000 ? 'shared\n' : `old-${i}\n`))
    const newLines = Array.from({ length: 2000 }, (_, i) => (i === 1000 ? 'shared\n' : `new-${i}\n`))

    const rows = computeLineDiff(oldLines.join(''), newLines.join(''))
    const stats = diffStats(rows)

    expect(stats.approximate).toBe(true)
    expect(stats.added).toBe(2000)
    expect(stats.removed).toBe(2000)
  })
})
