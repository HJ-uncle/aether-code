import {
  busyOperationOf,
  changeCountOf,
  conflictFilesOf,
  stagedFilesOf,
  unstagedFilesOf,
  type GitStoreState
} from '@renderer/core/git/git-store'

export type GitStatusBarSyncMode = 'hidden' | 'sync' | 'publish' | 'syncing'

export interface GitStatusBarBranchView {
  branchName: string
  dirtyMarkers: string
  label: string
  tooltip: string
  spinning: boolean
  disabled: boolean
}

export interface GitStatusBarSyncView {
  visible: boolean
  mode: GitStatusBarSyncMode
  icon: 'sync' | 'cloud-upload-outline'
  label: string
  ariaLabel: string
  tooltip: string
  spinning: boolean
  disabled: boolean
}

export interface GitStatusBarActionsView {
  changeCount: number
  conflictCount: number
  badgeLabel: string
  ariaLabel: string
  tooltip: string
}

export interface GitStatusBarViewModel {
  visible: boolean
  busy: boolean
  busyOperation: string
  branch: GitStatusBarBranchView
  sync: GitStatusBarSyncView
  actions: GitStatusBarActionsView
}

const SYNC_OPERATIONS = new Set(['sync', 'pull', 'push', 'fetch'])
const BRANCH_OPERATIONS = new Set(['checkout', 'commit', 'merge', 'rebase', 'cherry-pick', 'revert'])

function isDetachedBranch(branch: string): boolean {
  const trimmed = branch.trim()
  return !trimmed || trimmed === 'HEAD' || trimmed === '(detached)' || trimmed.startsWith('(')
}

/**
 * Pure presentation model for the VS Code-style status bar Git widget.
 * Keeps branch dirty indicators, ahead/behind counts, publish eligibility and busy/loading locks deterministic.
 */
export function buildGitStatusBarViewModel(state: GitStoreState): GitStatusBarViewModel {
  const busyOperation = busyOperationOf(state)
  const busy = busyOperation !== ''

  const changeCount = changeCountOf(state)
  const stagedCount = stagedFilesOf(state).length
  const unstagedCount = unstagedFilesOf(state).length
  const conflictCount = conflictFilesOf(state).length
  const dirtyMarkers =
    `${unstagedCount > 0 ? '*' : ''}${stagedCount > 0 ? '+' : ''}${conflictCount > 0 ? '!' : ''}`

  const rawBranch = state.branch.trim()
  const branchName = rawBranch || 'HEAD'
  const mergingSuffix = state.merging ? ' (合并中)' : ''
  const branchLabel = `${branchName}${mergingSuffix}${dirtyMarkers}`
  const branchSpinning = BRANCH_OPERATIONS.has(busyOperation)

  const branchTooltipParts: string[] = [`当前分支：${branchName}`]
  if (state.upstream) branchTooltipParts.push(`上游：${state.upstream}`)
  if (state.merging) branchTooltipParts.push('处于合并中')
  if (unstagedCount > 0) branchTooltipParts.push(`${unstagedCount} 项未暂存更改`)
  if (stagedCount > 0) branchTooltipParts.push(`${stagedCount} 项已暂存更改`)
  if (conflictCount > 0) branchTooltipParts.push(`${conflictCount} 项冲突`)
  branchTooltipParts.push(busy ? 'Git 操作进行中…' : '点击切换或新建分支')

  const ahead = Math.max(0, state.ahead ?? 0)
  const behind = Math.max(0, state.behind ?? 0)
  const syncSpinning = SYNC_OPERATIONS.has(busyOperation)
  const hasCounts = ahead > 0 || behind > 0
  const countsLabel = hasCounts ? `${behind}↓ ${ahead}↑` : ''

  let sync: GitStatusBarSyncView
  if (syncSpinning) {
    sync = {
      visible: true,
      mode: 'syncing',
      icon: 'sync',
      label: countsLabel,
      ariaLabel: '正在同步更改',
      tooltip: '正在与远程仓库同步更改…',
      spinning: true,
      disabled: true
    }
  } else if (state.upstream) {
    const syncDetail = hasCounts
      ? `拉取 ${behind} 个提交、推送 ${ahead} 个提交`
      : `与 ${state.upstream} 已同步`
    sync = {
      visible: true,
      mode: 'sync',
      icon: 'sync',
      label: countsLabel,
      ariaLabel: hasCounts ? `同步更改 ${countsLabel}` : '同步更改',
      tooltip: busy ? `Git 操作进行中（${syncDetail}）` : `同步更改（${syncDetail}）`,
      spinning: false,
      disabled: busy
    }
  } else if (!isDetachedBranch(rawBranch) && state.remotes.length > 0) {
    sync = {
      visible: true,
      mode: 'publish',
      icon: 'cloud-upload-outline',
      label: '',
      ariaLabel: `发布分支 ${branchName}`,
      tooltip: busy ? 'Git 操作进行中…' : `发布分支 “${branchName}” 到远程`,
      spinning: false,
      disabled: busy
    }
  } else {
    sync = {
      visible: false,
      mode: 'hidden',
      icon: 'sync',
      label: '',
      ariaLabel: '同步更改',
      tooltip: '',
      spinning: false,
      disabled: true
    }
  }

  const actionsBadgeLabel =
    changeCount > 99 ? '99+' : changeCount > 0 ? String(changeCount) : ''
  const actionsTooltipParts: string[] = ['Git 快捷操作']
  if (changeCount > 0) actionsTooltipParts.push(`${changeCount} 个变更`)
  if (conflictCount > 0) actionsTooltipParts.push(`${conflictCount} 个冲突`)
  const actionsAriaLabel =
    changeCount > 0
      ? `Git 快捷操作（${changeCount} 个变更${conflictCount > 0 ? `，${conflictCount} 个冲突` : ''}）`
      : 'Git 快捷操作'

  return {
    visible: state.isRepo,
    busy,
    busyOperation,
    branch: {
      branchName,
      dirtyMarkers,
      label: branchLabel,
      tooltip: branchTooltipParts.join(' · '),
      spinning: branchSpinning,
      disabled: busy
    },
    sync,
    actions: {
      changeCount,
      conflictCount,
      badgeLabel: actionsBadgeLabel,
      ariaLabel: actionsAriaLabel,
      tooltip: actionsTooltipParts.join(' · ')
    }
  }
}
