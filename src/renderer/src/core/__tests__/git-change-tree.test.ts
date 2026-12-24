// Pure Git change-tree builder & flattener tests: no Electron, IPC or Git process.
import { expect, test } from 'vitest'
import type { GitFileChange } from '@shared/git-types'
import {
  buildGitChangeTree,
  collectGitChangeTreeDirKeys,
  collectGitChangeTreeFiles,
  flattenGitChangeTree
} from '../git/git-change-tree'

function fileChange(path: string, overrides: Partial<GitFileChange> = {}): GitFileChange {
  return {
    path,
    changeType: 'modified',
    staged: false,
    stagedChange: null,
    unstagedChange: 'modified',
    binary: false,
    additions: 1,
    deletions: 0,
    ...overrides
  }
}

test('压缩单子目录链，并在分支或目录直属文件处停止', () => {
  const tree = buildGitChangeTree([
    fileChange('.wuzu/plans/kind-plotting-pudding.md', { changeType: 'deleted', deletions: 24, additions: 0 }),
    fileChange('apps/desktop/src/main/hub/__tests__/window.test.ts'),
    fileChange('apps/desktop/src/main/hub/channels/window.ts'),
    fileChange('apps/desktop/src/main/ipc/sender-guard.ts'),
    fileChange('apps/desktop/src/main/ipc/__tests__/sender-guard.test.ts'),
    fileChange('apps/desktop/src/main/services/backend-client.ts'),
    fileChange('README.md')
  ])

  expect(tree.map((node) => ({ key: node.key, name: node.name, isDir: node.isDir }))).toEqual([
    { key: '.wuzu/plans', name: '.wuzu/plans', isDir: true },
    { key: 'apps/desktop/src/main', name: 'apps/desktop/src/main', isDir: true },
    { key: 'README.md', name: 'README.md', isDir: false }
  ])

  const mainChildren = tree[1].children ?? []
  expect(mainChildren.map((node) => node.name)).toEqual(['hub', 'ipc', 'services'])

  const ipcChildren = mainChildren[1].children ?? []
  expect(ipcChildren.map((node) => ({ name: node.name, isDir: node.isDir }))).toEqual([
    { name: '__tests__', isDir: true },
    { name: 'sender-guard.ts', isDir: false }
  ])
})

test('按当前折叠集合扁平化树节点并隐藏折叠目录的后代', () => {
  const tree = buildGitChangeTree([
    fileChange('apps/desktop/src/main/hub/__tests__/a.test.ts'),
    fileChange('apps/desktop/src/main/hub/channels/a.ts'),
    fileChange('apps/desktop/src/main/ipc/guard.ts'),
    fileChange('package.json')
  ])

  const expandedRows = flattenGitChangeTree(tree, new Set())
  expect(expandedRows.map((row) => [row.depth, row.node.isDir ? 'dir' : 'file', row.node.name, row.collapsed])).toEqual([
    [0, 'dir', 'apps/desktop/src/main', false],
    [1, 'dir', 'hub', false],
    [2, 'dir', '__tests__', false],
    [3, 'file', 'a.test.ts', false],
    [2, 'dir', 'channels', false],
    [3, 'file', 'a.ts', false],
    [1, 'dir', 'ipc', false],
    [2, 'file', 'guard.ts', false],
    [0, 'file', 'package.json', false]
  ])

  const collapsedRows = flattenGitChangeTree(tree, new Set(['apps/desktop/src/main/hub']))
  expect(collapsedRows.map((row) => [row.depth, row.node.isDir ? 'dir' : 'file', row.node.name, row.collapsed])).toEqual([
    [0, 'dir', 'apps/desktop/src/main', false],
    [1, 'dir', 'hub', true],
    [1, 'dir', 'ipc', false],
    [2, 'file', 'guard.ts', false],
    [0, 'file', 'package.json', false]
  ])

  expect([...collectGitChangeTreeDirKeys(tree)].sort()).toEqual([
    'apps/desktop/src/main',
    'apps/desktop/src/main/hub',
    'apps/desktop/src/main/hub/__tests__',
    'apps/desktop/src/main/hub/channels',
    'apps/desktop/src/main/ipc'
  ])
})

test('过滤空路径、对重复路径去重并保持目录优先的自然排序', () => {
  const tree = buildGitChangeTree([
    fileChange(''),
    fileChange('docs/part-10.md'),
    fileChange('docs/part-2.md'),
    fileChange('docs/part-2.md'),
    fileChange('docs/sub/index.md')
  ])

  expect(tree).toHaveLength(1)
  expect(tree[0].name).toBe('docs')
  expect((tree[0].children ?? []).map((node) => node.name)).toEqual(['sub', 'part-2.md', 'part-10.md'])
})

test('收集目录节点（含压缩目录与嵌套子目录）下的全部改动文件且不影响兄弟目录', () => {
  const tree = buildGitChangeTree([
    fileChange('生成图片/a.png', { changeType: 'untracked' }),
    fileChange('生成图片/b.png', { changeType: 'untracked' }),
    fileChange('docs/plugin-api/content/a.html'),
    fileChange('docs/plugin-api/content/nested/b.html'),
    fileChange('docs/plugin-api/snapshot.json'),
    fileChange('docs-extra/other.md')
  ])

  const imageDir = tree.find((node) => node.key === '生成图片')!
  expect(collectGitChangeTreeFiles(imageDir).map((f) => f.path)).toEqual([
    '生成图片/a.png',
    '生成图片/b.png'
  ])

  const docsDir = tree.find((node) => node.key === 'docs/plugin-api')!
  expect(collectGitChangeTreeFiles(docsDir).map((f) => f.path)).toEqual([
    'docs/plugin-api/content/nested/b.html',
    'docs/plugin-api/content/a.html',
    'docs/plugin-api/snapshot.json'
  ])
})
