// Pure tests for commit file tree builder/flattener and commit detail dialog virtualization window.
import { expect, test } from 'vitest'
import type { GitCommitFileChange } from '@shared/git-types'
import {
  buildCommitFileTree,
  collectCommitFileTreeDirKeys,
  computeCommitDialogFileWindow,
  flattenCommitFileTree,
  GIT_COMMIT_DIALOG_OVERSCAN,
  GIT_COMMIT_DIALOG_ROW_HEIGHT,
  GIT_COMMIT_DIALOG_VIRTUAL_THRESHOLD
} from '../git/git-commit-file-tree'

function commitFile(path: string, code = 'M'): GitCommitFileChange {
  return { path, code }
}

test('提交文件树压缩单子目录、按折叠状态展平并收集目录键', () => {
  const tree = buildCommitFileTree([
    commitFile('apps/desktop/src/main/hub/__tests__/window.test.ts', 'A'),
    commitFile('apps/desktop/src/main/hub/channels/window.ts', 'M'),
    commitFile('apps/desktop/src/main/ipc/guard.ts', 'M'),
    commitFile('README.md', 'M')
  ])

  expect(tree.map((node) => ({ path: node.path, name: node.name, isDir: Boolean(node.children) }))).toEqual([
    { path: 'apps/desktop/src/main', name: 'apps/desktop/src/main', isDir: true },
    { path: 'README.md', name: 'README.md', isDir: false }
  ])

  const expandedRows = flattenCommitFileTree(tree, new Set())
  expect(expandedRows.map((row) => [row.depth, row.node.children ? 'dir' : 'file', row.node.name, row.collapsed])).toEqual([
    [0, 'dir', 'apps/desktop/src/main', false],
    [1, 'dir', 'hub', false],
    [2, 'dir', '__tests__', false],
    [3, 'file', 'window.test.ts', false],
    [2, 'dir', 'channels', false],
    [3, 'file', 'window.ts', false],
    [1, 'dir', 'ipc', false],
    [2, 'file', 'guard.ts', false],
    [0, 'file', 'README.md', false]
  ])

  const collapsedRows = flattenCommitFileTree(tree, new Set(['apps/desktop/src/main/hub']))
  expect(collapsedRows.map((row) => [row.depth, row.node.children ? 'dir' : 'file', row.node.name, row.collapsed])).toEqual([
    [0, 'dir', 'apps/desktop/src/main', false],
    [1, 'dir', 'hub', true],
    [1, 'dir', 'ipc', false],
    [2, 'file', 'guard.ts', false],
    [0, 'file', 'README.md', false]
  ])

  expect([...collectCommitFileTreeDirKeys(tree)].sort()).toEqual([
    'apps/desktop/src/main',
    'apps/desktop/src/main/hub',
    'apps/desktop/src/main/hub/__tests__',
    'apps/desktop/src/main/hub/channels',
    'apps/desktop/src/main/ipc'
  ])
})

test('提交详情弹窗文件列表在阈值以内不虚拟化，超过阈值后按固定行高计算视口窗口', () => {
  const small = computeCommitDialogFileWindow(GIT_COMMIT_DIALOG_VIRTUAL_THRESHOLD, 100, 240)
  expect(small).toEqual({
    virtual: false,
    start: 0,
    end: GIT_COMMIT_DIALOG_VIRTUAL_THRESHOLD,
    topSpacer: 0,
    bottomSpacer: 0
  })

  const total = 150
  const scrollTop = 26 * 40 // row 40
  const viewportHeight = 26 * 9 // 9 rows
  const win = computeCommitDialogFileWindow(total, scrollTop, viewportHeight)
  expect(win.virtual).toBe(true)
  expect(win.start).toBe(40 - GIT_COMMIT_DIALOG_OVERSCAN)
  expect(win.end).toBe(49 + GIT_COMMIT_DIALOG_OVERSCAN)
  expect(win.topSpacer + (win.end - win.start) * GIT_COMMIT_DIALOG_ROW_HEIGHT + win.bottomSpacer)
    .toBe(total * GIT_COMMIT_DIALOG_ROW_HEIGHT)

  // 滚动位置超过新列表总高度时钳制到末尾，不返回空切片
  const clamped = computeCommitDialogFileWindow(120, 99999, 240)
  expect(clamped.virtual).toBe(true)
  expect(clamped.end).toBe(120)
  expect(clamped.start).toBeLessThan(clamped.end)
  expect(clamped.bottomSpacer).toBe(0)
})
