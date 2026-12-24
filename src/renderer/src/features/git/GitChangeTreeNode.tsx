/**
 * Git 改动目录树行组件：共用文件树行展示与缩进参考线，
 * 目录折叠态和扁平化行数组由面板统一管理，便于接入 GitVirtualList。
 */
import type { JSX, MouseEvent } from 'react'
import type { GitFileChange } from '@shared/git-types'
import {
  collectGitChangeTreeFiles,
  type GitChangeTreeNodeData
} from '@renderer/core/git/git-change-tree'
import { STATUS_COLOR, STATUS_LETTER, visualKeyOf } from '@renderer/core/git/git-status-visuals'
import { FileTreeRow } from '@renderer/features/explorer/FileTreeRow'
import { Icon, type IconName } from '@renderer/ui/icons'

export type { GitChangeTreeNodeData } from '@renderer/core/git/git-change-tree'

function treeStatusIconName(file: GitFileChange): IconName {
  if (file.binary) return 'file-question-outline'
  if (file.conflict) return 'source-merge'
  if (file.changeType === 'added' || file.changeType === 'untracked') return 'file-plus-outline'
  if (file.changeType === 'deleted') return 'file-remove-outline'
  return 'file-edit-outline'
}

export type GitChangeTreeGroup = 'staged' | 'unstaged' | 'conflict'

export interface GitChangeTreeRowProps {
  node: GitChangeTreeNodeData
  depth: number
  group?: GitChangeTreeGroup
  collapsed?: boolean
  active?: boolean
  selected?: boolean
  writeBusy?: boolean
  onToggleDir?: (dirKey: string) => void
  onToggleStageDir?: (dirNode: GitChangeTreeNodeData) => void
  onDiscardDir?: (dirNode: GitChangeTreeNodeData) => void
  onContextMenuDir?: (dirNode: GitChangeTreeNodeData, event: MouseEvent) => void
  onSelect?: (file: GitFileChange, event: MouseEvent) => void
  onOpen?: (file: GitFileChange) => void
  onDiscard?: (file: GitFileChange) => void
  onToggleStage?: (file: GitFileChange) => void
  onContextMenuFile?: (file: GitFileChange, event: MouseEvent) => void
}

export function GitChangeTreeRow({
  node,
  depth,
  group,
  collapsed = false,
  active = false,
  selected = false,
  writeBusy = false,
  onToggleDir,
  onToggleStageDir,
  onDiscardDir,
  onContextMenuDir,
  onSelect,
  onOpen,
  onDiscard,
  onToggleStage,
  onContextMenuFile
}: GitChangeTreeRowProps): JSX.Element | null {
  if (node.isDir) {
    const toggle = (): void => onToggleDir?.(node.key)
    const dirFiles = collectGitChangeTreeFiles(node)
    const dirCount = dirFiles.length
    const dirMode: GitChangeTreeGroup =
      group ??
      (dirFiles.length > 0 && dirFiles.every((f) => f.conflict)
        ? 'conflict'
        : dirFiles.length > 0 && dirFiles.every((f) => f.staged)
          ? 'staged'
          : 'unstaged')
    const showDirActions = dirCount > 0 && Boolean(onToggleStageDir || (dirMode !== 'conflict' && onDiscardDir))
    const isConflictDir = dirMode === 'conflict'
    const isStagedDir = dirMode === 'staged'

    return (
      <FileTreeRow
        name={node.name}
        path={node.key}
        title={node.key}
        depth={depth}
        isDirectory
        isExpanded={!collapsed}
        indentGuides
        className="git-tree__dir group"
        onClick={toggle}
        onActivate={toggle}
        onContextMenu={onContextMenuDir ? (event) => onContextMenuDir(node, event) : undefined}
        trailing={showDirActions ? (
          <span className={`git-row__actions${isConflictDir ? ' git-row__actions--conflict' : ''}`}>
            {isConflictDir ? (
              onToggleStageDir ? (
                <button
                  type="button"
                  className="git-row__btn"
                  title={`标记文件夹内 ${dirCount} 个冲突文件为已解决（暂存）`}
                  aria-label={`标记 ${node.key} 为已解决`}
                  disabled={writeBusy}
                  onClick={(event) => {
                    event.stopPropagation()
                    onToggleStageDir(node)
                  }}
                >
                  <Icon name="check" size={16} className="git-row__add" />
                </button>
              ) : null
            ) : (
              <>
                {onToggleStageDir ? (
                  <button
                    type="button"
                    className="git-row__btn"
                    title={isStagedDir ? `取消暂存此文件夹更改（${dirCount}）` : `暂存此文件夹更改（${dirCount}）`}
                    aria-label={isStagedDir ? `取消暂存 ${node.key}` : `暂存 ${node.key}`}
                    disabled={writeBusy}
                    onClick={(event) => {
                      event.stopPropagation()
                      onToggleStageDir(node)
                    }}
                  >
                    <Icon name={isStagedDir ? 'close' : 'plus'} size={16} />
                  </button>
                ) : null}
                {onDiscardDir ? (
                  <button
                    type="button"
                    className="git-row__btn"
                    title={isStagedDir ? `取消暂存此文件夹更改（${dirCount}）` : `放弃此文件夹更改（${dirCount}）`}
                    aria-label={`放弃 ${node.key} 的更改`}
                    disabled={writeBusy}
                    onClick={(event) => {
                      event.stopPropagation()
                      onDiscardDir(node)
                    }}
                  >
                    <Icon name="undo" size={16} />
                  </button>
                ) : null}
              </>
            )}
          </span>
        ) : undefined}
      />
    )
  }

  const file = node.file
  if (!file) return null

  const visualKey = visualKeyOf(file)
  const statusLetter = STATUS_LETTER[visualKey]
  const statusColor = STATUS_COLOR[visualKey]
  const showStats = !file.binary && (file.additions > 0 || file.deletions > 0)

  return (
    <FileTreeRow
      name={node.name}
      path={file.path}
      title={file.conflict ? `${file.path}（合并冲突，需手动解决）` : file.path}
      depth={depth}
      isDirectory={false}
      isSelected={selected}
      isActive={!selected && active}
      indentGuides
      className="git-tree__file group"
      nameClassName={file.changeType === 'deleted' ? 'is-deleted' : ''}
      nameStyle={{ color: statusColor }}
      icon={<span className="git-row__icon" style={{ color: statusColor }}>
        <Icon name={treeStatusIconName(file)} size={16} />
      </span>}
      onClick={(event) => onSelect?.(file, event)}
      onActivate={() => onOpen?.(file)}
      onDoubleClick={() => onOpen?.(file)}
      onContextMenu={(event) => onContextMenuFile?.(file, event)}
      trailing={<>
        {showStats ? (
          <span className="git-row__stats">
            {file.additions > 0 ? <span className="git-row__add">+{file.additions}</span> : null}
            {file.deletions > 0 ? <span className="git-row__del">-{file.deletions}</span> : null}
          </span>
        ) : null}
        <span className={`git-row__actions${file.conflict ? ' git-row__actions--conflict' : ''}`}>
          {file.conflict ? (
            <button
              type="button"
              className="git-row__btn"
              title="标记为已解决（暂存该文件）"
              disabled={writeBusy}
              onClick={(event) => {
                event.stopPropagation()
                onToggleStage?.(file)
              }}
            >
              <Icon name="check" size={16} className="git-row__add" />
            </button>
          ) : (
            <>
              <button
                type="button"
                className="git-row__btn"
                title={file.staged ? '取消暂存' : '暂存'}
                disabled={writeBusy}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleStage?.(file)
                }}
              >
                <Icon name={file.staged ? 'close' : 'plus'} size={16} />
              </button>
              <button
                type="button"
                className="git-row__btn"
                title="放弃更改"
                disabled={writeBusy}
                onClick={(event) => {
                  event.stopPropagation()
                  onDiscard?.(file)
                }}
              >
                <Icon name="undo" size={16} />
              </button>
            </>
          )}
        </span>
        <span className="git-row__code" style={{ color: statusColor }}>{statusLetter}</span>
      </>}
    />
  )
}
