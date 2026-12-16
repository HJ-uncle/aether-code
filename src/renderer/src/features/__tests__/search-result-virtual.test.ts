// Pure tests for flattened global search results, virtual windowing, keyboard reveal, and cached highlight regex.
import { expect, test } from 'vitest'
import {
  compileHighlightRegExp,
  computeSearchResultWindow,
  computeSearchRowRevealDelta,
  flattenSearchResults,
  SEARCH_RESULT_OVERSCAN,
  SEARCH_RESULT_ROW_HEIGHT,
  SEARCH_RESULT_VIRTUAL_THRESHOLD,
  splitHighlightSegments,
  type SearchFileGroup
} from '../search/search-result-virtual'

function makeGroup(path: string, lines: number[]): SearchFileGroup {
  return {
    path,
    hits: lines.map((line) => ({
      path,
      line,
      text: `const match_${line} = true`
    }))
  }
}

test('按当前折叠状态把文件头与展开的命中行合并为单一扁平列表，并预切文件名和目录', () => {
  const groups: SearchFileGroup[] = [
    makeGroup('src/renderer/search/SearchView.tsx', [12, 48]),
    makeGroup('README.md', [3]),
    makeGroup('packages/core/index.ts', [9, 20])
  ]

  const rows = flattenSearchResults(groups, {
    'packages/core/index.ts': true
  })

  expect(rows.map((row) => (row.kind === 'file' ? ['file', row.fileName, row.dirName, row.hitCount, row.collapsed] : ['hit', row.hitKey]))).toEqual([
    ['file', 'SearchView.tsx', 'src/renderer/search', 2, false],
    ['hit', 'src/renderer/search/SearchView.tsx:12'],
    ['hit', 'src/renderer/search/SearchView.tsx:48'],
    ['file', 'README.md', '', 1, false],
    ['hit', 'README.md:3'],
    ['file', 'index.ts', 'packages/core', 2, true]
  ])
})

test('超过阈值时启用虚拟窗口并保证总高度守恒，阈值内直出不虚拟化', () => {
  const below = computeSearchResultWindow(SEARCH_RESULT_VIRTUAL_THRESHOLD, 200, 340)
  expect(below).toEqual({
    virtual: false,
    start: 0,
    end: SEARCH_RESULT_VIRTUAL_THRESHOLD,
    topSpacer: 0,
    bottomSpacer: 0
  })

  const total = 240
  const viewportTop = SEARCH_RESULT_ROW_HEIGHT * 50
  const viewportHeight = SEARCH_RESULT_ROW_HEIGHT * 10
  const win = computeSearchResultWindow(total, viewportTop, viewportHeight)
  expect(win.virtual).toBe(true)
  expect(win.start).toBe(50 - SEARCH_RESULT_OVERSCAN)
  expect(win.end).toBe(60 + SEARCH_RESULT_OVERSCAN)
  expect(win.topSpacer + (win.end - win.start) * SEARCH_RESULT_ROW_HEIGHT + win.bottomSpacer)
    .toBe(total * SEARCH_RESULT_ROW_HEIGHT)

  // 折叠后结果大幅缩短、scrollTop 暂时越界时钳制到末尾，窗口不为空
  const clamped = computeSearchResultWindow(120, 99999, 340)
  expect(clamped.virtual).toBe(true)
  expect(clamped.end).toBe(120)
  expect(clamped.start).toBeLessThan(clamped.end)
  expect(clamped.bottomSpacer).toBe(0)
})

test('键盘导航选中视口外行时计算最小滚动增量，视口内返回 null', () => {
  const rowH = SEARCH_RESULT_ROW_HEIGHT
  const viewportTop = rowH * 20
  const viewportHeight = rowH * 10

  expect(computeSearchRowRevealDelta(24, viewportTop, viewportHeight, rowH)).toBeNull()
  expect(computeSearchRowRevealDelta(15, viewportTop, viewportHeight, rowH)).toBe(-5 * rowH)
  expect(computeSearchRowRevealDelta(35, viewportTop, viewportHeight, rowH)).toBe(6 * rowH)
})

test('缓存的高亮正则支持多次复用、全字/大小写/正则语义，且对非法和零宽正则安全', () => {
  const regex = compileHighlightRegExp('foo', {
    caseSensitive: false,
    wholeWord: true,
    useRegex: false
  })
  expect(regex).not.toBeNull()

  // 连续复用同一正则实例，验证 lastIndex 每次都会重置
  expect(splitHighlightSegments('foo bar foobar FOO', regex)).toEqual([
    { text: 'foo', hit: true },
    { text: ' bar foobar ', hit: false },
    { text: 'FOO', hit: true }
  ])
  expect(splitHighlightSegments('FOO only', regex)).toEqual([
    { text: 'FOO', hit: true },
    { text: ' only', hit: false }
  ])

  // 非法正则回退为 null 且原样返回文本
  const invalid = compileHighlightRegExp('[unclosed', {
    caseSensitive: true,
    wholeWord: false,
    useRegex: true
  })
  expect(invalid).toBeNull()
  expect(splitHighlightSegments('abc', invalid)).toEqual([{ text: 'abc', hit: false }])

  // 零宽正则不会死循环
  const zeroWidth = compileHighlightRegExp('^|(?=b)', {
    caseSensitive: false,
    wholeWord: false,
    useRegex: true
  })
  expect(splitHighlightSegments('abc', zeroWidth)).toEqual([{ text: 'abc', hit: false }])
})
