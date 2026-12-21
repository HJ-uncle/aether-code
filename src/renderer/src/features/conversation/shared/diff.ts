/**
 * 行级 diff：所有输入行都保留，采用 Myers O((N+M)D) 算法。
 * 公共前后缀直接跳过；仅当真实编辑距离 D 超过预算时才按整段替换展示并标记估算。
 */

export interface DiffRow {
  type: 'context' | 'add' | 'del'
  text: string
  /** 旧文件行号（1 起始；add 行无） */
  oldNo?: number
  /** 新文件行号（1 起始；del 行无） */
  newNo?: number
  /** 该行在文件末尾且没有换行符；不能把它和有换行符的行视为相同。 */
  noNewline?: boolean
  /** 超出计算预算的中段按整段替换，增删数量是上界。 */
  approximate?: boolean
}

export interface DiffStats {
  added: number
  removed: number
  approximate: boolean
}

/** 限制 Myers 最大编辑距离 D，兼顾大文件多点局部编辑精度与极端重写时的内存/耗时上限。 */
const MAX_MYERS_D = 1500

/** 渲染上限只影响折叠展示，不能用于统计。 */
export const MAX_RENDER_ROWS = 400
export const DIFF_APPROXIMATION_HINT = '中间差异过大，按整段替换估算；增删行数可能高于实际值。'

/** 换行符属于前一行：空文件是零行，末尾换行也不会多造一行。 */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function makeRow(
  type: DiffRow['type'],
  line: string,
  oldNo?: number,
  newNo?: number,
  approximate = false
): DiffRow {
  const hasNewline = line.endsWith('\n')
  return {
    type,
    text: hasNewline ? line.slice(0, -1) : line,
    ...(oldNo === undefined ? {} : { oldNo }),
    ...(newNo === undefined ? {} : { newNo }),
    ...(!hasNewline ? { noNewline: true } : {}),
    ...(approximate ? { approximate: true } : {})
  }
}

function computeMyersMiddleDiff(
  oldLines: readonly string[],
  newLines: readonly string[],
  prefix: number,
  m: number,
  n: number
): DiffRow[] | null {
  const maxD = Math.min(m + n, MAX_MYERS_D)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (d === 0) {
        x = 0
      } else if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < m && y < n && oldLines[prefix + x] === newLines[prefix + y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= m && y >= n) {
        foundD = d
        break
      }
    }
    if (foundD >= 0) break
    trace.push(v.slice(offset - d, offset + d + 1))
  }

  if (foundD < 0) return null

  const midRows: DiffRow[] = []
  let x = m
  let y = n
  for (let d = foundD; d >= 1; d--) {
    const prevV = trace[d - 1]
    const prevOffset = d - 1
    const k = x - y
    const prevK = (k === -d || (k !== d && prevV[k - 1 + prevOffset] < prevV[k + 1 + prevOffset]))
      ? k + 1
      : k - 1
    const prevX = prevV[prevK + prevOffset]
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      x--
      y--
      midRows.push(makeRow('context', oldLines[prefix + x], prefix + x + 1, prefix + y + 1))
    }
    if (x === prevX) {
      y--
      midRows.push(makeRow('add', newLines[prefix + y], undefined, prefix + y + 1))
    } else {
      x--
      midRows.push(makeRow('del', oldLines[prefix + x], prefix + x + 1))
    }
  }
  while (x > 0 && y > 0) {
    x--
    y--
    midRows.push(makeRow('context', oldLines[prefix + x], prefix + x + 1, prefix + y + 1))
  }
  midRows.reverse()
  return midRows
}

export function computeLineDiff(oldText: string, newText: string): DiffRow[] {
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const rows: DiffRow[] = []
  for (let i = 0; i < prefix; i++) rows.push(makeRow('context', oldLines[i], i + 1, i + 1))

  const m = oldEnd - prefix
  const n = newEnd - prefix
  if (m === 0 || n === 0) {
    for (let i = prefix; i < oldEnd; i++) rows.push(makeRow('del', oldLines[i], i + 1))
    for (let j = prefix; j < newEnd; j++) rows.push(makeRow('add', newLines[j], undefined, j + 1))
  } else {
    const midRows = computeMyersMiddleDiff(oldLines, newLines, prefix, m, n)
    if (midRows) {
      for (const row of midRows) rows.push(row)
    } else {
      // 没有共同的行时，整段替换本身就是精确结果，不必误标为估算。
      const oldMiddle = new Set(oldLines.slice(prefix, oldEnd))
      const approximate = newLines.slice(prefix, newEnd).some(line => oldMiddle.has(line))
      for (let i = prefix; i < oldEnd; i++) rows.push(makeRow('del', oldLines[i], i + 1, undefined, approximate))
      for (let j = prefix; j < newEnd; j++) rows.push(makeRow('add', newLines[j], undefined, j + 1, approximate))
    }
  }

  for (let i = oldEnd, j = newEnd; i < oldLines.length; i++, j++) {
    rows.push(makeRow('context', oldLines[i], i + 1, j + 1))
  }
  return rows
}

export function diffStats(rows: readonly DiffRow[]): DiffStats {
  let added = 0
  let removed = 0
  let approximate = false
  for (const row of rows) {
    if (row.type === 'add') added++
    else if (row.type === 'del') removed++
    if (row.approximate) approximate = true
  }
  return { added, removed, approximate }
}

/** 空文件的创建/删除是文件状态变化，但都是零行文本变化。 */
export function diffForNewFile(newText: string): DiffRow[] {
  return splitLines(newText).map((line, index) => makeRow('add', line, undefined, index + 1))
}

export function diffForDeletedFile(oldText: string): DiffRow[] {
  return splitLines(oldText).map((line, index) => makeRow('del', line, index + 1))
}
