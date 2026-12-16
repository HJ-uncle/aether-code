import { useCallback, useMemo, useState, type JSX } from 'react'
import type { GitCommitFileChange } from '@shared/git-types'
import {
  buildCommitFileTree,
  collectCommitFileTreeDirKeys,
  flattenCommitFileTree,
  type GitCommitFileTreeFlatRow
} from '@renderer/core/git/git-commit-file-tree'
import { FileTreeRow } from '@renderer/features/explorer/FileTreeRow'
import { GitVirtualList } from './GitVirtualList'

const COMMIT_FILE_ROW_HEIGHT = 24
const treeRowKey = (row: GitCommitFileTreeFlatRow): string => row.key
const listFileKey = (file: GitCommitFileChange): string => file.path

function codeClass(code: string): string {
  if (code === 'A' || code === 'U') return 'is-added'
  if (code === 'D') return 'is-deleted'
  if (code === 'R' || code === 'C') return 'is-renamed'
  return 'is-modified'
}

interface GitCommitFilesProps {
  files: readonly GitCommitFileChange[]
  viewMode: 'list' | 'tree'
  historicalDiff: boolean
  onOpen: (file: GitCommitFileChange) => void
}

function CommitFileRow({ file, depth, list, historicalDiff, onOpen }: {
  file: GitCommitFileChange
  depth: number
  list?: boolean
  historicalDiff: boolean
  onOpen: (file: GitCommitFileChange) => void
}): JSX.Element {
  const slash = file.path.lastIndexOf('/')
  return (
    <FileTreeRow
      name={file.path.slice(slash + 1)}
      path={file.path}
      title={historicalDiff ? `查看 ${file.path} 在此提交中的变更` : `打开当前工作区的 ${file.path}`}
      depth={depth}
      rowHeight={COMMIT_FILE_ROW_HEIGHT}
      isDirectory={false}
      className="git-panel__commit-file git-panel__commit-tree-row"
      nameClassName="git-panel__commit-file-name"
      indentGuides={!list}
      onClick={(event) => { event.stopPropagation(); onOpen(file) }}
      onActivate={() => onOpen(file)}
      labelSuffix={list && slash > 0 ? (
        <span className="git-panel__commit-file-dir">{file.path.slice(0, slash)}</span>
      ) : undefined}
      trailing={<span className={`git-panel__commit-code ${codeClass(file.code)}`}>{file.code || 'M'}</span>}
    />
  )
}

function CommitTreeFlatRow({ row, historicalDiff, onToggleDir, onOpen }: {
  row: GitCommitFileTreeFlatRow
  historicalDiff: boolean
  onToggleDir: (dirPath: string) => void
  onOpen: (file: GitCommitFileChange) => void
}): JSX.Element | null {
  if (row.node.children) {
    const toggle = (): void => onToggleDir(row.node.path)
    return (
      <FileTreeRow
        name={row.node.name}
        path={row.node.path}
        title={row.node.path}
        depth={row.depth}
        rowHeight={COMMIT_FILE_ROW_HEIGHT}
        isDirectory
        isExpanded={!row.collapsed}
        className="git-panel__commit-dir git-panel__commit-tree-row"
        indentGuides
        onClick={(event) => { event.stopPropagation(); toggle() }}
        onActivate={toggle}
      />
    )
  }
  return row.node.file ? (
    <CommitFileRow
      file={row.node.file}
      depth={row.depth}
      historicalDiff={historicalDiff}
      onOpen={onOpen}
    />
  ) : null
}

/**
 * 折叠状态由提交文件树根组件维护，配合外层提交历史的 retainedKeys
 * 与内层 GitVirtualList，在大提交下避免 DOM 膨胀且滚动出视口时不丢失目录折叠态。
 */
export function GitCommitFiles({ files, viewMode, historicalDiff, onOpen }: GitCommitFilesProps): JSX.Element {
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set())
  const tree = useMemo(() => buildCommitFileTree(files), [files])
  const aliveDirKeys = useMemo(() => collectCommitFileTreeDirKeys(tree), [tree])

  const activeCollapsedDirs = useMemo(() => {
    if (collapsedDirs.size === 0) return collapsedDirs
    let hasStale = false
    for (const key of collapsedDirs) {
      if (!aliveDirKeys.has(key)) {
        hasStale = true
        break
      }
    }
    if (!hasStale) return collapsedDirs
    const next = new Set<string>()
    for (const key of collapsedDirs) {
      if (aliveDirKeys.has(key)) next.add(key)
    }
    return next
  }, [collapsedDirs, aliveDirKeys])

  const treeRows = useMemo(
    () => flattenCommitFileTree(tree, activeCollapsedDirs),
    [tree, activeCollapsedDirs]
  )

  const toggleDir = useCallback((dirPath: string): void => {
    setCollapsedDirs((previous) => {
      const next = new Set<string>()
      for (const key of previous) {
        if (aliveDirKeys.has(key)) next.add(key)
      }
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }, [aliveDirKeys])

  return (
    <div role="tree" aria-label="提交文件" className="git-panel__commit-file-tree">
      {viewMode === 'tree' ? (
        <GitVirtualList
          items={treeRows}
          itemKey={treeRowKey}
          itemHeight={COMMIT_FILE_ROW_HEIGHT}
          renderItem={(row) => (
            <CommitTreeFlatRow
              row={row}
              historicalDiff={historicalDiff}
              onToggleDir={toggleDir}
              onOpen={onOpen}
            />
          )}
        />
      ) : (
        <GitVirtualList
          items={files}
          itemKey={listFileKey}
          itemHeight={COMMIT_FILE_ROW_HEIGHT}
          renderItem={(file) => (
            <CommitFileRow
              file={file}
              depth={0}
              list
              historicalDiff={historicalDiff}
              onOpen={onOpen}
            />
          )}
        />
      )}
    </div>
  )
}
