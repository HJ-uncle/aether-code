import { FILE_TREE_ROW_HEIGHT } from '../explorer/FileTreeRow'
import type { SessionArtifactTreeNode } from './session-artifacts'

/** 与 GitVirtualList 保持一致的虚拟化启用阈值：小树零额外开销，大变更集自动切虚拟窗口。 */
export const ARTIFACT_TREE_VIRTUAL_THRESHOLD = 100
export const ARTIFACT_TREE_VIRTUAL_OVERSCAN = 10
export const ARTIFACT_TREE_DEFAULT_VIEWPORT = 480

export interface ArtifactTreeWindow {
  virtual: boolean
  start: number
  end: number
  topSpacer: number
  bottomSpacer: number
}

export type ArtifactTreeKeyAction =
  | { kind: 'toggle'; node: SessionArtifactTreeNode; expand: boolean }
  | { kind: 'focus'; index: number; node: SessionArtifactTreeNode }

export function computeArtifactTreeWindow(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = FILE_TREE_ROW_HEIGHT,
  threshold = ARTIFACT_TREE_VIRTUAL_THRESHOLD,
  overscan = ARTIFACT_TREE_VIRTUAL_OVERSCAN
): ArtifactTreeWindow {
  if (rowCount <= 0) {
    return { virtual: false, start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 }
  }
  if (rowCount <= threshold) {
    return { virtual: false, start: 0, end: rowCount, topSpacer: 0, bottomSpacer: 0 }
  }
  const safeRowHeight = Math.max(1, rowHeight)
  const effectiveViewport = viewportHeight > 0 ? viewportHeight : ARTIFACT_TREE_DEFAULT_VIEWPORT
  const totalHeight = rowCount * safeRowHeight
  const maxScrollTop = Math.max(0, totalHeight - effectiveViewport)
  const clampedScrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop))
  const start = Math.max(0, Math.floor(clampedScrollTop / safeRowHeight) - overscan)
  const end = Math.min(rowCount, Math.ceil((clampedScrollTop + effectiveViewport) / safeRowHeight) + overscan)
  return {
    virtual: true,
    start,
    end,
    topSpacer: start * safeRowHeight,
    bottomSpacer: Math.max(0, (rowCount - end) * safeRowHeight)
  }
}

/** 计算使指定行完整落入滚动视口所需的最小 scrollTop；已在视口内则返回 null。 */
export function computeArtifactRevealScrollTop(
  rowIndex: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = FILE_TREE_ROW_HEIGHT
): number | null {
  if (rowIndex < 0 || viewportHeight <= 0) return null
  const safeRowHeight = Math.max(1, rowHeight)
  const rowTop = rowIndex * safeRowHeight
  const rowBottom = rowTop + safeRowHeight
  if (rowTop < scrollTop) return rowTop
  if (rowBottom > scrollTop + viewportHeight) return Math.max(0, rowBottom - viewportHeight)
  return null
}

/** 在完整可见行数组上解析树形键盘导航，确保虚拟窗口外目标（Home/End/回父目录）也能精准定位。 */
export function resolveArtifactTreeKeyAction(
  rows: readonly SessionArtifactTreeNode[],
  collapsed: ReadonlySet<string>,
  activeIndex: number,
  key: string
): ArtifactTreeKeyAction | null {
  if (activeIndex < 0 || activeIndex >= rows.length) return null
  const node = rows[activeIndex]
  if (key === 'ArrowRight' && !node.file && collapsed.has(node.key)) {
    return { kind: 'toggle', node, expand: true }
  }
  if (key === 'ArrowLeft' && !node.file && !collapsed.has(node.key)) {
    return { kind: 'toggle', node, expand: false }
  }

  let nextIndex = -1
  if (key === 'Home') {
    nextIndex = 0
  } else if (key === 'End') {
    nextIndex = rows.length - 1
  } else if (key === 'ArrowUp') {
    nextIndex = Math.max(0, activeIndex - 1)
  } else if (key === 'ArrowDown' || key === 'ArrowRight') {
    nextIndex = Math.min(rows.length - 1, activeIndex + 1)
  } else if (key === 'ArrowLeft') {
    for (let i = activeIndex - 1; i >= 0; i--) {
      if (rows[i].depth < node.depth) {
        nextIndex = i
        break
      }
    }
  }

  if (nextIndex < 0 || nextIndex >= rows.length || nextIndex === activeIndex) return null
  return { kind: 'focus', index: nextIndex, node: rows[nextIndex] }
}
