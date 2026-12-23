import { computeLineDiff } from '@renderer/features/conversation/shared/diff'

export type NoteDiffSegment = {
  type: 'equal' | 'ins' | 'del'
  text: string
}

const TOKEN_RE = /[A-Za-z0-9_]+|\r?\n|[ \t]+|\p{Extended_Pictographic}|[\s\S]/gu
const MAX_TOKEN_D = 600
const MAX_PAIR_CELLS = 400
const MIN_SIMILARITY = 0.25

function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? []
}

function nonWhitespaceLength(text: string): number {
  return text.replace(/\s+/g, '').length
}

function nonWhitespaceTokens(text: string): string[] {
  return tokenize(text).filter(token => !/^\s+$/.test(token))
}

function lineSimilarity(a: string, b: string): number {
  const ta = nonWhitespaceTokens(a)
  const tb = nonWhitespaceTokens(b)
  if (!ta.length || !tb.length) return 0
  const counts = new Map<string, number>()
  for (const token of ta) counts.set(token, (counts.get(token) ?? 0) + 1)
  let shared = 0
  for (const token of tb) {
    const left = counts.get(token) ?? 0
    if (left > 0) {
      shared++
      counts.set(token, left - 1)
    }
  }
  return (2 * shared) / (ta.length + tb.length)
}

function computeMyersTokenDiff(
  oldTokens: readonly string[],
  newTokens: readonly string[],
  prefix: number,
  m: number,
  n: number
): NoteDiffSegment[] | null {
  const maxD = Math.min(m + n, MAX_TOKEN_D)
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
      while (x < m && y < n && oldTokens[prefix + x] === newTokens[prefix + y]) {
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

  const out: NoteDiffSegment[] = []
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
      out.push({ type: 'equal', text: oldTokens[prefix + x] })
    }
    if (x === prevX) {
      y--
      out.push({ type: 'ins', text: newTokens[prefix + y] })
    } else {
      x--
      out.push({ type: 'del', text: oldTokens[prefix + x] })
    }
  }
  while (x > 0 && y > 0) {
    x--
    y--
    out.push({ type: 'equal', text: oldTokens[prefix + x] })
  }
  out.reverse()
  return out
}

function diffLinePair(oldText: string, newText: string): NoteDiffSegment[] {
  const oldTokens = tokenize(oldText)
  const newTokens = tokenize(newText)
  let prefix = 0
  while (prefix < oldTokens.length && prefix < newTokens.length && oldTokens[prefix] === newTokens[prefix]) prefix++
  let oldEnd = oldTokens.length
  let newEnd = newTokens.length
  while (oldEnd > prefix && newEnd > prefix && oldTokens[oldEnd - 1] === newTokens[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const segments: NoteDiffSegment[] = []
  if (prefix > 0) segments.push({ type: 'equal', text: oldTokens.slice(0, prefix).join('') })

  const m = oldEnd - prefix
  const n = newEnd - prefix
  if (m === 0 && n > 0) {
    segments.push({ type: 'ins', text: newTokens.slice(prefix, newEnd).join('') })
  } else if (n === 0 && m > 0) {
    segments.push({ type: 'del', text: oldTokens.slice(prefix, oldEnd).join('') })
  } else if (m > 0 && n > 0) {
    const mid = computeMyersTokenDiff(oldTokens, newTokens, prefix, m, n)
    if (mid) {
      for (const seg of mid) segments.push(seg)
    } else {
      segments.push({ type: 'del', text: oldTokens.slice(prefix, oldEnd).join('') })
      segments.push({ type: 'ins', text: newTokens.slice(prefix, newEnd).join('') })
    }
  }

  if (oldEnd < oldTokens.length) segments.push({ type: 'equal', text: oldTokens.slice(oldEnd).join('') })

  // 整句几乎完全重写时，少量偶然重合的虚词或标点会把预览切得支离破碎；改为整句删/增对比更易读。
  const sharedNewline = oldText.endsWith('\n') && newText.endsWith('\n')
  const oldBody = sharedNewline ? oldText.slice(0, -1) : oldText
  const newBody = sharedNewline ? newText.slice(0, -1) : newText
  const minBody = Math.min(nonWhitespaceLength(oldBody), nonWhitespaceLength(newBody))
  if (minBody >= 8) {
    let equalBody = 0
    for (const seg of segments) {
      if (seg.type === 'equal') equalBody += nonWhitespaceLength(seg.text)
    }
    if (equalBody / minBody < MIN_SIMILARITY) {
      const fallback: NoteDiffSegment[] = []
      if (oldBody) fallback.push({ type: 'del', text: oldBody })
      if (newBody) fallback.push({ type: 'ins', text: newBody })
      if (sharedNewline) fallback.push({ type: 'equal', text: '\n' })
      return fallback
    }
  }

  return segments
}

/** 按顺序为同一变更块里的旧行与新行寻找最相似配对，避免新增行把相邻改写行的行尾误匹配走。 */
function diffChangeHunk(delLines: readonly string[], addLines: readonly string[]): NoteDiffSegment[] {
  const dLen = delLines.length
  const aLen = addLines.length
  if (dLen * aLen > MAX_PAIR_CELLS) {
    return [
      { type: 'del', text: delLines.join('') },
      { type: 'ins', text: addLines.join('') }
    ]
  }

  const score: number[][] = Array.from({ length: dLen }, (_, i) =>
    Array.from({ length: aLen }, (_, j) => lineSimilarity(delLines[i], addLines[j]))
  )
  const dp: number[][] = Array.from({ length: dLen + 1 }, () => new Array<number>(aLen + 1).fill(0))
  const choice: number[][] = Array.from({ length: dLen + 1 }, () => new Array<number>(aLen + 1).fill(0))
  // choice: 1 = skip del[i], 2 = skip add[j], 3 = pair (i, j)
  for (let i = dLen - 1; i >= 0; i--) {
    for (let j = aLen - 1; j >= 0; j--) {
      let best = dp[i + 1][j]
      let act = 1
      if (dp[i][j + 1] > best) {
        best = dp[i][j + 1]
        act = 2
      }
      if (score[i][j] >= MIN_SIMILARITY) {
        const paired = score[i][j] + dp[i + 1][j + 1]
        if (paired > best) {
          best = paired
          act = 3
        }
      }
      dp[i][j] = best
      choice[i][j] = act
    }
  }

  const out: NoteDiffSegment[] = []
  let i = 0
  let j = 0
  while (i < dLen && j < aLen) {
    const act = choice[i][j]
    if (act === 3) {
      for (const seg of diffLinePair(delLines[i], addLines[j])) out.push(seg)
      i++
      j++
    } else if (act === 1) {
      out.push({ type: 'del', text: delLines[i] })
      i++
    } else {
      out.push({ type: 'ins', text: addLines[j] })
      j++
    }
  }
  while (i < dLen) out.push({ type: 'del', text: delLines[i++] })
  while (j < aLen) out.push({ type: 'ins', text: addLines[j++] })
  return out
}

function coalesceSegments(raw: readonly NoteDiffSegment[]): NoteDiffSegment[] {
  const merged: NoteDiffSegment[] = []
  let delBuf = ''
  let insBuf = ''

  const flushChanges = (): void => {
    if (delBuf) {
      merged.push({ type: 'del', text: delBuf })
      delBuf = ''
    }
    if (insBuf) {
      merged.push({ type: 'ins', text: insBuf })
      insBuf = ''
    }
  }

  for (const seg of raw) {
    if (!seg.text) continue
    if (seg.type === 'equal') {
      flushChanges()
      const last = merged[merged.length - 1]
      if (last && last.type === 'equal') last.text += seg.text
      else merged.push({ type: 'equal', text: seg.text })
    } else if (seg.type === 'del') {
      delBuf += seg.text
    } else {
      insBuf += seg.text
    }
  }
  flushChanges()
  return merged
}

export function computeNoteInlineDiff(original: string, polished: string): NoteDiffSegment[] {
  if (original === polished) return original ? [{ type: 'equal', text: original }] : []
  if (!original) return [{ type: 'ins', text: polished }]
  if (!polished) return [{ type: 'del', text: original }]

  const rows = computeLineDiff(original, polished)
  const raw: NoteDiffSegment[] = []
  let i = 0
  while (i < rows.length) {
    const row = rows[i]
    if (row.type === 'context') {
      raw.push({ type: 'equal', text: row.noNewline ? row.text : `${row.text}\n` })
      i++
      continue
    }
    const delLines: string[] = []
    while (i < rows.length && rows[i].type === 'del') {
      delLines.push(rows[i].noNewline ? rows[i].text : `${rows[i].text}\n`)
      i++
    }
    const addLines: string[] = []
    while (i < rows.length && rows[i].type === 'add') {
      addLines.push(rows[i].noNewline ? rows[i].text : `${rows[i].text}\n`)
      i++
    }
    if (delLines.length && addLines.length) {
      for (const seg of diffChangeHunk(delLines, addLines)) raw.push(seg)
    } else if (delLines.length) {
      raw.push({ type: 'del', text: delLines.join('') })
    } else if (addLines.length) {
      raw.push({ type: 'ins', text: addLines.join('') })
    }
  }
  return coalesceSegments(raw)
}
