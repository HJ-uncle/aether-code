import type { GitCommitFileChange } from '@shared/git-types'

export interface GitCommitFileTreeNode {
  path: string
  name: string
  file?: GitCommitFileChange
  children?: GitCommitFileTreeNode[]
}

export interface GitCommitFileTreeFlatRow {
  key: string
  node: GitCommitFileTreeNode
  depth: number
  collapsed: boolean
}

export const GIT_COMMIT_DIALOG_VIRTUAL_THRESHOLD = 80
export const GIT_COMMIT_DIALOG_ROW_HEIGHT = 26
export const GIT_COMMIT_DIALOG_OVERSCAN = 8
export const GIT_COMMIT_DIALOG_DEFAULT_VIEWPORT = 240

export interface CommitDialogFileWindow {
  virtual: boolean
  start: number
  end: number
  topSpacer: number
  bottomSpacer: number
}

const naturalOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

/** Preserve real ancestry; grouping by similar path prefixes can misplace files. */
export function buildCommitFileTree(files: readonly GitCommitFileChange[]): GitCommitFileTreeNode[] {
  const roots: GitCommitFileTreeNode[] = []
  const directories = new Map<string, GitCommitFileTreeNode>()
  const seen = new Set<string>()
  for (const file of files) {
    if (!file.path || seen.has(file.path)) continue
    seen.add(file.path)
    const segments = file.path.split('/')
    let children = roots
    let directoryPath = ''
    for (const name of segments.slice(0, -1)) {
      directoryPath = directoryPath ? `${directoryPath}/${name}` : name
      let directory = directories.get(directoryPath)
      if (!directory) {
        directory = { path: directoryPath, name, children: [] }
        directories.set(directoryPath, directory)
        children.push(directory)
      }
      children = directory.children!
    }
    children.push({ path: file.path, name: segments[segments.length - 1], file })
  }

  const compactAndSort = (nodes: GitCommitFileTreeNode[]): GitCommitFileTreeNode[] => nodes.map(node => {
    if (!node.children) return node
    let directory = { ...node, children: compactAndSort(node.children) }
    // Stop at a branch or a directory containing a file: hiding either would
    // give siblings an incorrect visible parent and lose useful collapse points.
    while (directory.children.length === 1 && directory.children[0].children) {
      const child = directory.children[0]
      directory = { path: child.path, name: `${directory.name}/${child.name}`, children: child.children! }
    }
    return directory
  }).sort((a, b) => Number(!!b.children) - Number(!!a.children)
    || naturalOrder.compare(a.name, b.name) || a.name.localeCompare(b.name, 'zh-CN'))

  return compactAndSort(roots)
}

/** 按当前折叠集合把提交文件目录树摊平为可见行数组，供 GitVirtualList 渲染。 */
export function flattenCommitFileTree(
  nodes: readonly GitCommitFileTreeNode[],
  collapsedDirs: ReadonlySet<string>,
  depth = 0
): GitCommitFileTreeFlatRow[] {
  const rows: GitCommitFileTreeFlatRow[] = []
  const walk = (items: readonly GitCommitFileTreeNode[], level: number): void => {
    for (const node of items) {
      if (node.children) {
        const collapsed = collapsedDirs.has(node.path)
        rows.push({
          key: `dir:${node.path}`,
          node,
          depth: level,
          collapsed
        })
        if (!collapsed && node.children.length > 0) {
          walk(node.children, level + 1)
        }
      } else {
        rows.push({
          key: `file:${node.path}`,
          node,
          depth: level,
          collapsed: false
        })
      }
    }
  }
  walk(nodes, depth)
  return rows
}

/** 收集提交文件树中所有现存目录路径，用于文件列表变化后清理失效的折叠态。 */
export function collectCommitFileTreeDirKeys(nodes: readonly GitCommitFileTreeNode[]): Set<string> {
  const keys = new Set<string>()
  const walk = (items: readonly GitCommitFileTreeNode[]): void => {
    for (const node of items) {
      if (!node.children) continue
      keys.add(node.path)
      walk(node.children)
    }
  }
  walk(nodes)
  return keys
}

/** 计算提交详情弹窗独立滚动容器的虚拟渲染窗口。 */
export function computeCommitDialogFileWindow(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = GIT_COMMIT_DIALOG_ROW_HEIGHT,
  threshold = GIT_COMMIT_DIALOG_VIRTUAL_THRESHOLD,
  overscan = GIT_COMMIT_DIALOG_OVERSCAN
): CommitDialogFileWindow {
  if (itemCount <= 0) {
    return { virtual: false, start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 }
  }
  if (itemCount <= threshold) {
    return { virtual: false, start: 0, end: itemCount, topSpacer: 0, bottomSpacer: 0 }
  }
  const safeRowHeight = Math.max(1, rowHeight)
  const effectiveViewport = viewportHeight > 0 ? viewportHeight : GIT_COMMIT_DIALOG_DEFAULT_VIEWPORT
  const totalHeight = itemCount * safeRowHeight
  const maxScrollTop = Math.max(0, totalHeight - effectiveViewport)
  const clampedScrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop))
  const start = Math.max(0, Math.floor(clampedScrollTop / safeRowHeight) - overscan)
  const end = Math.min(itemCount, Math.ceil((clampedScrollTop + effectiveViewport) / safeRowHeight) + overscan)
  return {
    virtual: true,
    start,
    end,
    topSpacer: start * safeRowHeight,
    bottomSpacer: Math.max(0, (itemCount - end) * safeRowHeight)
  }
}
