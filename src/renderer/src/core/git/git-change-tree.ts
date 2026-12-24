import type { GitFileChange } from '@shared/git-types'

export interface GitChangeTreeNodeData {
  key: string
  name: string
  isDir: boolean
  file?: GitFileChange
  children?: GitChangeTreeNodeData[]
}

export interface GitChangeTreeFlatRow {
  key: string
  node: GitChangeTreeNodeData
  depth: number
  collapsed: boolean
}

const naturalOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

/**
 * 将平铺改动文件组装为目录树，并压缩仅含单一子目录的连续目录链（Compact Folders）。
 * 合并后的目录保留最内层目录的完整路径作为 key，确保分支拆分或重新合并时折叠态稳定。
 */
export function buildGitChangeTree(files: readonly GitFileChange[]): GitChangeTreeNodeData[] {
  const roots: GitChangeTreeNodeData[] = []
  const dirMap = new Map<string, GitChangeTreeNodeData>()
  const seen = new Set<string>()

  for (const file of files) {
    if (!file.path || seen.has(file.path)) continue
    seen.add(file.path)
    const parts = file.path.split('/').filter(Boolean)
    if (parts.length === 0) continue

    let curPath = ''
    let parentChildren = roots
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      const isLeaf = i === parts.length - 1
      curPath = curPath ? `${curPath}/${part}` : part
      if (isLeaf) {
        parentChildren.push({ key: file.path, name: part, isDir: false, file })
      } else {
        let dir = dirMap.get(curPath)
        if (!dir) {
          dir = { key: curPath, name: part, isDir: true, children: [] }
          dirMap.set(curPath, dir)
          parentChildren.push(dir)
        }
        parentChildren = dir.children!
      }
    }
  }

  const compactAndSort = (nodes: GitChangeTreeNodeData[]): GitChangeTreeNodeData[] =>
    nodes
      .map((node) => {
        if (!node.isDir || !node.children) return node
        let directory: GitChangeTreeNodeData = {
          ...node,
          children: compactAndSort(node.children)
        }
        while (
          directory.children &&
          directory.children.length === 1 &&
          directory.children[0].isDir &&
          directory.children[0].children
        ) {
          const child = directory.children[0]
          directory = {
            key: child.key,
            name: `${directory.name}/${child.name}`,
            isDir: true,
            children: child.children
          }
        }
        return directory
      })
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        return naturalOrder.compare(a.name, b.name) || a.name.localeCompare(b.name, 'zh-CN')
      })

  return compactAndSort(roots)
}

/** 按当前折叠集合把目录树摊平为可见行数组，供虚拟列表直接渲染。 */
export function flattenGitChangeTree(
  nodes: readonly GitChangeTreeNodeData[],
  collapsedDirs: ReadonlySet<string>,
  depth = 0
): GitChangeTreeFlatRow[] {
  const rows: GitChangeTreeFlatRow[] = []
  const walk = (items: readonly GitChangeTreeNodeData[], level: number): void => {
    for (const node of items) {
      if (node.isDir) {
        const collapsed = collapsedDirs.has(node.key)
        rows.push({
          key: `dir:${node.key}`,
          node,
          depth: level,
          collapsed
        })
        if (!collapsed && node.children && node.children.length > 0) {
          walk(node.children, level + 1)
        }
      } else {
        rows.push({
          key: `file:${node.key}`,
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

/** 收集目录节点（含压缩目录与嵌套子目录）下的全部改动文件，按路径去重。 */
export function collectGitChangeTreeFiles(node: GitChangeTreeNodeData): GitFileChange[] {
  const files: GitFileChange[] = []
  const seen = new Set<string>()
  const walk = (current: GitChangeTreeNodeData): void => {
    if (!current.isDir) {
      if (current.file && !seen.has(current.file.path)) {
        seen.add(current.file.path)
        files.push(current.file)
      }
      return
    }
    if (!current.children) return
    for (const child of current.children) walk(child)
  }
  walk(node)
  return files
}

/** 收集树中所有现存目录节点 key，用于变更刷新后清理失效的折叠状态。 */
export function collectGitChangeTreeDirKeys(nodes: readonly GitChangeTreeNodeData[]): Set<string> {
  const keys = new Set<string>()
  const walk = (items: readonly GitChangeTreeNodeData[]): void => {
    for (const node of items) {
      if (!node.isDir) continue
      keys.add(node.key)
      if (node.children) walk(node.children)
    }
  }
  walk(nodes)
  return keys
}
