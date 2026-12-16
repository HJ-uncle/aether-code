import type { SearchHit } from '@shared/ipc'

/** 与 GitVirtualList / ArtifactTree 保持一致的虚拟化阈值：小结果集直出，大结果集自动启用虚拟窗口。 */
export const SEARCH_RESULT_VIRTUAL_THRESHOLD = 100
/** 对应 tokens.css 的 --control-h-lg (34px)，文件头与命中行采用统一固定行高。 */
export const SEARCH_RESULT_ROW_HEIGHT = 34
export const SEARCH_RESULT_OVERSCAN = 10
export const SEARCH_RESULT_DEFAULT_VIEWPORT = 480

export interface SearchFileGroup {
  path: string
  hits: SearchHit[]
}

export type SearchResultFlatRow =
  | {
      kind: 'file'
      key: string
      path: string
      fileName: string
      dirName: string
      hitCount: number
      collapsed: boolean
    }
  | {
      kind: 'hit'
      key: string
      hitKey: string
      hit: SearchHit
    }

export interface SearchResultWindow {
  virtual: boolean
  start: number
  end: number
  topSpacer: number
  bottomSpacer: number
}

export interface HighlightOptions {
  caseSensitive: boolean
  wholeWord: boolean
  useRegex: boolean
}

export interface HighlightSegment {
  text: string
  hit: boolean
}

export function searchHitKey(hit: Pick<SearchHit, 'path' | 'line'>): string {
  return `${hit.path}:${hit.line}`
}

/**
 * 按当前折叠状态将「文件头 + 展开的命中行」合并为单一扁平列表。
 * 同步预切分文件名与目录名，避免滚动渲染时对每行重复 split。
 */
export function flattenSearchResults(
  groups: readonly SearchFileGroup[],
  collapsed: Readonly<Record<string, boolean>>
): SearchResultFlatRow[] {
  const rows: SearchResultFlatRow[] = []
  for (const group of groups) {
    const isCollapsed = Boolean(collapsed[group.path])
    const slash = group.path.lastIndexOf('/')
    rows.push({
      kind: 'file',
      key: `file:${group.path}`,
      path: group.path,
      fileName: slash >= 0 ? group.path.slice(slash + 1) : group.path,
      dirName: slash > 0 ? group.path.slice(0, slash) : '',
      hitCount: group.hits.length,
      collapsed: isCollapsed
    })
    if (!isCollapsed) {
      for (const hit of group.hits) {
        const hitKey = searchHitKey(hit)
        rows.push({
          kind: 'hit',
          key: `hit:${hitKey}`,
          hitKey,
          hit
        })
      }
    }
  }
  return rows
}

/**
 * 计算全局搜索扁平列表的虚拟渲染窗口。
 * viewportTop 为滚动容器可视顶部相对列表顶部的偏移量（与 GitVirtualList 坐标约定一致），
 * 可同时兼容独立面板滚动与嵌入工作区外层滚动。
 */
export function computeSearchResultWindow(
  rowCount: number,
  viewportTop: number,
  viewportHeight: number,
  rowHeight = SEARCH_RESULT_ROW_HEIGHT,
  threshold = SEARCH_RESULT_VIRTUAL_THRESHOLD,
  overscan = SEARCH_RESULT_OVERSCAN
): SearchResultWindow {
  if (rowCount <= 0) {
    return { virtual: false, start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 }
  }
  if (rowCount <= threshold) {
    return { virtual: false, start: 0, end: rowCount, topSpacer: 0, bottomSpacer: 0 }
  }
  const safeRowHeight = Math.max(1, rowHeight)
  const effectiveViewport = viewportHeight > 0 ? viewportHeight : SEARCH_RESULT_DEFAULT_VIEWPORT
  const totalHeight = rowCount * safeRowHeight
  const maxTop = Math.max(0, totalHeight - effectiveViewport)
  const clampedTop = Math.max(0, Math.min(viewportTop, maxTop))
  const start = Math.max(0, Math.floor(clampedTop / safeRowHeight) - overscan)
  const end = Math.min(rowCount, Math.ceil((clampedTop + effectiveViewport) / safeRowHeight) + overscan)
  return {
    virtual: true,
    start,
    end,
    topSpacer: start * safeRowHeight,
    bottomSpacer: Math.max(0, (rowCount - end) * safeRowHeight)
  }
}

/**
 * 计算把指定索引行滚入当前视口所需的 scrollTop 增量（像素）。
 * 已完整处于视口内返回 null；用于虚拟化开启后键盘导航选中视口外未挂载行。
 */
export function computeSearchRowRevealDelta(
  rowIndex: number,
  viewportTop: number,
  viewportHeight: number,
  rowHeight = SEARCH_RESULT_ROW_HEIGHT
): number | null {
  if (rowIndex < 0 || viewportHeight <= 0) return null
  const safeRowHeight = Math.max(1, rowHeight)
  const rowTop = rowIndex * safeRowHeight
  const rowBottom = rowTop + safeRowHeight
  if (rowTop < viewportTop) return rowTop - viewportTop
  if (rowBottom > viewportTop + viewportHeight) return rowBottom - (viewportTop + viewportHeight)
  return null
}

/** 编译并缓存给所有命中行复用的全局高亮正则；空查询或非法正则返回 null。 */
export function compileHighlightRegExp(query: string, options: HighlightOptions): RegExp | null {
  if (!query) return null
  const source = options.useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const wrapped = options.wholeWord ? `\\b(?:${source})\\b` : source
  try {
    return new RegExp(wrapped, options.caseSensitive ? 'g' : 'gi')
  } catch {
    return null
  }
}

/** 使用已编译的全局高亮正则对单行文本分段；每次执行前重置 lastIndex，支持安全复用。 */
export function splitHighlightSegments(text: string, regex: RegExp | null): HighlightSegment[] {
  if (!regex || !text) return [{ text, hit: false }]
  regex.lastIndex = 0
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (let found = regex.exec(text); found; found = regex.exec(text)) {
    if (found[0].length === 0) {
      // 零宽正则（如 ^ 或 (?=foo)）不切分文本，仅推进一位避免死循环
      regex.lastIndex = found.index + 1
      continue
    }
    if (found.index > cursor) {
      segments.push({ text: text.slice(cursor, found.index), hit: false })
    }
    segments.push({ text: found[0], hit: true })
    cursor = found.index + found[0].length
    if (cursor >= text.length) break
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), hit: false })
  }
  return segments.length > 0 ? segments : [{ text, hit: false }]
}
