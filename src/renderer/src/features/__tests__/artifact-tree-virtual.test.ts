// Pure tests for SessionArtifacts tree virtualization window, reveal scroll, and keyboard navigation.
import { expect, test } from 'vitest'
import { FILE_TREE_ROW_HEIGHT } from '../explorer/FileTreeRow'
import type { SessionArtifactFile, SessionArtifactTreeNode } from '../artifacts/session-artifacts'
import {
  ARTIFACT_TREE_VIRTUAL_OVERSCAN,
  ARTIFACT_TREE_VIRTUAL_THRESHOLD,
  computeArtifactRevealScrollTop,
  computeArtifactTreeWindow,
  resolveArtifactTreeKeyAction
} from '../artifacts/artifact-tree-virtual'

function makeFile(key: string, name: string): SessionArtifactFile {
  return {
    key,
    path: key,
    name,
    displayPath: key,
    operations: [],
    net: []
  }
}

function makeDir(key: string, name: string, depth: number): SessionArtifactTreeNode {
  return { key, name, depth, children: [] }
}

function makeFileNode(key: string, name: string, depth: number): SessionArtifactTreeNode {
  return { key: `file:${key}`, name, depth, file: makeFile(key, name), children: [] }
}

test('不超过阈值时不启用虚拟化，超过阈值后按视口与 overscan 计算窗口并保持总高度一致', () => {
  const small = computeArtifactTreeWindow(ARTIFACT_TREE_VIRTUAL_THRESHOLD, 120, 300)
  expect(small).toEqual({
    virtual: false,
    start: 0,
    end: ARTIFACT_TREE_VIRTUAL_THRESHOLD,
    topSpacer: 0,
    bottomSpacer: 0
  })

  const totalRows = 250
  const scrollTop = 900 // row 30
  const viewportHeight = 300 // 10 rows
  const win = computeArtifactTreeWindow(totalRows, scrollTop, viewportHeight)

  expect(win.virtual).toBe(true)
  expect(win.start).toBe(30 - ARTIFACT_TREE_VIRTUAL_OVERSCAN)
  expect(win.end).toBe(40 + ARTIFACT_TREE_VIRTUAL_OVERSCAN)
  expect(win.topSpacer + (win.end - win.start) * FILE_TREE_ROW_HEIGHT + win.bottomSpacer)
    .toBe(totalRows * FILE_TREE_ROW_HEIGHT)

  // 当折叠目录导致行数骤减、scrollTop 暂时超过新内容底端时，窗口应钳制到末尾而非返回空切片
  const clamped = computeArtifactTreeWindow(120, 99999, 300)
  expect(clamped.virtual).toBe(true)
  expect(clamped.end).toBe(120)
  expect(clamped.start).toBeLessThan(clamped.end)
  expect(clamped.bottomSpacer).toBe(0)
})

test('选中项滚入视口仅在行超出上下边界时返回最小滚动量', () => {
  // 视口 300px = 10 行，当前显示 [10, 20) 行（scrollTop = 300）
  expect(computeArtifactRevealScrollTop(10, 300, 300)).toBeNull()
  expect(computeArtifactRevealScrollTop(19, 300, 300)).toBeNull()

  // 行 5 在视口上方 -> 滚到行 5 顶部
  expect(computeArtifactRevealScrollTop(5, 300, 300)).toBe(5 * FILE_TREE_ROW_HEIGHT)

  // 行 25 在视口下方 -> 滚到刚好让行 25 贴底可见
  expect(computeArtifactRevealScrollTop(25, 300, 300)).toBe(26 * FILE_TREE_ROW_HEIGHT - 300)
})

test('键盘导航基于完整可见行数组解析展开/收起、跨虚拟窗口跳转与回父目录', () => {
  const rows: SessionArtifactTreeNode[] = [
    makeDir('dir:src', 'src', 0),
    makeDir('dir:src/features', 'features', 1),
    ...Array.from({ length: 120 }, (_, i) => makeFileNode(`src/features/f-${i}.ts`, `f-${i}.ts`, 2)),
    makeFileNode('README.md', 'README.md', 0)
  ]
  const collapsed = new Set<string>(['dir:src/features'])

  // 折叠目录按 ArrowRight 触发展开，不移动焦点
  expect(resolveArtifactTreeKeyAction(rows, collapsed, 1, 'ArrowRight')).toEqual({
    kind: 'toggle',
    node: rows[1],
    expand: true
  })

  // 展开目录按 ArrowLeft 触发收起
  expect(resolveArtifactTreeKeyAction(rows, collapsed, 0, 'ArrowLeft')).toEqual({
    kind: 'toggle',
    node: rows[0],
    expand: false
  })

  // 远离父目录的深层文件按 ArrowLeft 直接回到父目录（即使父目录在当前虚拟窗口之外）
  expect(resolveArtifactTreeKeyAction(rows, new Set(), 120, 'ArrowLeft')).toEqual({
    kind: 'focus',
    index: 1,
    node: rows[1]
  })

  // Home / End 跨越整个虚拟列表定位首尾行
  expect(resolveArtifactTreeKeyAction(rows, new Set(), 50, 'Home')).toEqual({
    kind: 'focus',
    index: 0,
    node: rows[0]
  })
  expect(resolveArtifactTreeKeyAction(rows, new Set(), 0, 'End')).toEqual({
    kind: 'focus',
    index: rows.length - 1,
    node: rows[rows.length - 1]
  })
})
