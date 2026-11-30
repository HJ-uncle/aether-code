import { notifyCommandsChanged, registerCommands, type CommandDefinition } from '@renderer/core/platform/commands'
import {
  busyOperationOf,
  stagedFilesOf,
  unstagedFilesOf,
  type GitStoreState
} from '@renderer/core/git/git-store'
import type { GitCommitMenuAvailability } from './GitCommitBar'

export const GIT_MENU_COMMANDS = {
  refresh: 'aether.git.refresh',
  init: 'aether.git.init',
  clone: 'aether.git.clone',
  stageSelected: 'aether.git.stageSelected',
  stageAll: 'aether.git.stageAll',
  unstageSelected: 'aether.git.unstageSelected',
  unstageAll: 'aether.git.unstageAll',
  discardSelected: 'aether.git.discardSelected',
  commitStaged: 'aether.git.commitStaged',
  commitAll: 'aether.git.commitAll',
  fetch: 'aether.git.fetch',
  pull: 'aether.git.pull',
  push: 'aether.git.push',
  sync: 'aether.git.sync',
  publish: 'aether.git.publish',
  checkout: 'aether.git.checkout',
  history: 'aether.git.history'
} as const
export type GitMenuCommand = typeof GIT_MENU_COMMANDS[keyof typeof GIT_MENU_COMMANDS]

export interface GitMenuTarget {
  /** Registration is removed when its owning task becomes hidden or unmounted. */
  active: boolean
  unavailable: boolean
  initializing: boolean
  batchBusy: boolean
  remoteBusy: boolean
  git: GitStoreState
  /** Paths are already partitioned by the same selection code as the panel. */
  selectedWorktreePaths: readonly string[]
  selectedStagedPaths: readonly string[]
  selectedDiscardablePaths: readonly string[]
  canClone: boolean
  /** The commit bar supplies these exact conditions only while it is mounted. */
  commit?: GitCommitMenuAvailability
}

export type GitMenuAction = 'refresh' | 'init' | 'clone' | 'stageSelected' | 'stageAll' |
  'unstageSelected' | 'unstageAll' | 'discardSelected' | 'commitStaged' | 'commitAll' |
  'fetch' | 'pull' | 'push' | 'sync' | 'publish' | 'checkout' | 'history'
export type GitMenuActions = Record<GitMenuAction, () => void | Promise<void>>

export function isGitMenuCommandEnabled(id: GitMenuCommand, target: GitMenuTarget | null): boolean {
  if (!target?.active || target.unavailable) return false
  const git = target.git
  const writeBusy = git.committing || busyOperationOf(git) !== ''
  const busy = writeBusy || target.batchBusy || target.remoteBusy
  const staged = stagedFilesOf(git)
  const unstaged = unstagedFilesOf(git)
  switch (id) {
    case GIT_MENU_COMMANDS.refresh: return Boolean(git.cwd) && !git.loading
    case GIT_MENU_COMMANDS.init: return Boolean(git.cwd) && git.loaded && !git.isRepo && !git.errorMessage && !target.initializing && !busy && !git.loading
    case GIT_MENU_COMMANDS.clone: return target.canClone && !busy
    case GIT_MENU_COMMANDS.stageSelected: return git.loaded && git.isRepo && target.selectedWorktreePaths.length > 0 && !busy
    case GIT_MENU_COMMANDS.stageAll: return git.isRepo && unstaged.length > 0 && !busy
    case GIT_MENU_COMMANDS.unstageSelected: return git.loaded && git.isRepo && target.selectedStagedPaths.length > 0 && !busy
    case GIT_MENU_COMMANDS.unstageAll: return git.isRepo && staged.length > 0 && !busy
    case GIT_MENU_COMMANDS.discardSelected: return git.loaded && git.isRepo && target.selectedDiscardablePaths.length > 0 && !busy
    case GIT_MENU_COMMANDS.commitStaged: return target.commit?.commitStaged === true
    case GIT_MENU_COMMANDS.commitAll: return target.commit?.commitAll === true
    case GIT_MENU_COMMANDS.fetch: return target.commit?.fetch === true
    case GIT_MENU_COMMANDS.pull: return target.commit?.pull === true
    case GIT_MENU_COMMANDS.push: return target.commit?.push === true
    case GIT_MENU_COMMANDS.sync: return target.commit?.sync === true
    case GIT_MENU_COMMANDS.publish: return target.commit?.publish === true
    case GIT_MENU_COMMANDS.checkout: return git.loaded && git.isRepo && !busy
    case GIT_MENU_COMMANDS.history: return git.loaded && git.isRepo && !git.loading
    default: return false
  }
}

let target: GitMenuTarget | null = null
let actions: GitMenuActions | null = null
export function setGitMenuTarget(value: GitMenuTarget | null, nextActions?: Partial<GitMenuActions>): () => void {
  const registeredActions = value ? { ...nextActions } as GitMenuActions : null
  target = value
  actions = registeredActions
  notifyCommandsChanged()
  return () => {
    if (actions !== registeredActions) return
    target = null
    actions = null
    notifyCommandsChanged()
  }
}

export function registerGitMenuCommands(): () => void {
  const definitions: CommandDefinition[] = (Object.keys(GIT_MENU_COMMANDS) as (keyof typeof GIT_MENU_COMMANDS)[]).map(key => {
    const id = GIT_MENU_COMMANDS[key]
    return { id, title: titles[key], category: '源代码管理', enabled: () => isGitMenuCommandEnabled(id, target), run: async () => {
      if (!isGitMenuCommandEnabled(id, target)) return
      await actions?.[key as GitMenuAction]?.()
    } }
  })
  return registerCommands(definitions)
}

const titles: Record<keyof typeof GIT_MENU_COMMANDS, string> = {
  refresh: '刷新 Git 状态', init: '初始化 Git 仓库…', clone: '克隆仓库…',
  stageSelected: '暂存所选更改', stageAll: '暂存全部更改', unstageSelected: '取消暂存所选更改',
  unstageAll: '取消暂存全部更改', discardSelected: '放弃所选更改…', commitStaged: '提交暂存区',
  commitAll: '提交全部改动', fetch: '获取远程更新', pull: '拉取', push: '推送', sync: '同步',
  publish: '发布当前分支', checkout: '切换或创建分支…', history: '提交历史 / 图谱'
}
