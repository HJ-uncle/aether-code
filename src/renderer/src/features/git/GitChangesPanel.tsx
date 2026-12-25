/**
 * Git 变更面板主容器（移植自 wuzu-client 的 GitChangesPanel.vue）
 *
 * 为什么存在：Agent 会在用户工作区直接改文件，用户需要一个不依赖 Agent 自述的
 * 核对手段 —— 「它到底动了哪些文件 / 现在能提交什么 / 历史上做过什么」在这里一眼可见。
 *
 * 结构对齐 VSCode 源代码管理面板与 wuzu 源组件，自上而下：
 *   1. 顶部工具条：变更计数 + 视图/排序菜单 + pull/push/fetch/refresh + 更多操作二级菜单
 *   2. 分支条（GitBranchBar）+ 提交条（GitCommitBar）——同步/拉取/推送已归入提交条，
 *   3. 多选批量操作条（选中 ≥2 时出现）
 *   4. 内容区：合并冲突横幅 → 合并更改组 → 暂存的更改组 → 更改组 → 提交历史 → 存储
 *   5. 底部汇总（+增/-删行数）
 *   6. 非仓库态 / 克隆流程中的空态
 *
 * 文件行打开现有编辑区中的 Monaco 差异视图；双击仍可直接打开源码。
 * 与源组件的关键偏差：
 *   - 「定位到产生该更改的会话」依赖 wuzu 的 codeChange 记录与会话库，aether 没有，菜单项省略。
 *   - 冲突文件在源码中按块解决；面板的批量入口仍打开文件供用户逐块核对。
 *   - 弹窗体系：Element Plus 的 ElMessageBox 换成 aether 的 Dialog/PromptDialog/ContextMenu。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX
} from 'react'
import type {
  GitCommitInfo,
  GitCommitRef,
  GitFileChange,
  GitLogEntry,
  GitStashEntry
} from '@shared/git-types'
import { classifyGitError } from '@shared/git-error-state'
import { ErrorText } from '@renderer/ui/ErrorText'
import { documentKey, openFile } from '@renderer/core/editor/editor-store'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { FILE_TREE_ROW_HEIGHT } from '@renderer/features/explorer/FileTreeRow'
import { openGitDiff } from './git-diff-navigation'
import { startCloneFlow, useGitCloneFlow } from '@renderer/core/git/git-clone-flow'
import {
  changeCountOf,
  conflictFilesOf,
  stagedFilesOf,
  totalAdditionsOf,
  totalDeletionsOf,
  unstagedFilesOf,
  busyOperationOf
} from '@renderer/core/git/git-store'
import { useGitActions, useGitStore, useGitHost } from '@renderer/core/git/git-context'
import { assertGitTarget } from '@renderer/core/git/git-target'
import { getEngineSource } from '@renderer/core/engine/source'
import { executeCommand } from '@renderer/core/platform/commands'
import { setLayout } from '@renderer/core/platform/layout-state'
import { paths } from '@renderer/core/workspace/fs-client'
import {
  forgetRecentFolder,
  getRecentFolders,
  onRecentFoldersChanged
} from '@renderer/core/workspace/recent-folders'
import { openFolderAt, useWorkspace } from '@renderer/core/workspace/workspace-store'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Dialog } from '@renderer/ui/Dialog'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { MotionPresence, useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Icon, type IconName } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { GitBranchBar } from './GitBranchBar'
import { GitChangeRow } from './GitChangeRow'
import { GitVirtualList } from './GitVirtualList'
import { GitChangeTreeRow } from './GitChangeTreeNode'
import {
  buildGitChangeTree,
  collectGitChangeTreeDirKeys,
  collectGitChangeTreeFiles,
  flattenGitChangeTree,
  type GitChangeTreeFlatRow,
  type GitChangeTreeNodeData
} from '@renderer/core/git/git-change-tree'
import { GitCommitBar } from './GitCommitBar'
import { type GitCommitMenuAvailability, type GitCommitMenuActions } from './GitCommitBar'

import { GitRepositoryNotice } from './GitRepositoryNotice'
import { GitOutputDialog } from './GitOutputDialog'
import { GitAskpassDialog } from './GitAskpassDialog'
import { GitCommitDetailDialog } from './GitCommitDetailDialog'
import { GitCommitHoverCard } from './GitCommitHoverCard'
import {
  GitHistoryGraph,
  GitHistoryGraphContinuation,
  gitHistoryGraphWidth,
  GIT_HISTORY_ROW_HEIGHT
} from './GitHistoryGraph'
import { GitCommitFiles } from './GitCommitFiles'
import { buildHistoryViewModels } from '@renderer/core/git/git-history-graph'
import { GitCloneOverlay } from './GitCloneOverlay'
import { configureGitCloneFlow } from './clone-hooks'
import { GitPickDialog } from './GitPickDialog'
import { GitMultiPickDialog } from './GitMultiPickDialog'
import { branchPickOptions, commitPickOptions, remoteBranchPickOptions, remotePickOptions, stashPickOptions, tagPickOptions, type GitPickOption } from './git-pick-options'
import { GitStashHoverCard } from './GitStashHoverCard'
import { setGitMenuTarget } from './git-menu'


/** 历史每页大小，对齐源组件 LOG_PAGE_SIZE */
const LOG_PAGE_SIZE = 50

type ChangeGroup = 'staged' | 'unstaged' | 'conflict'
type ViewMode = 'list' | 'tree'
type SortBy = 'path' | 'status'

/** 状态排序权重：新增 > 修改 > 删除 > 重命名 > 复制 > 未跟踪（对齐源组件 STATUS_ORDER） */
const STATUS_ORDER: Record<string, number> = {
  added: 0,
  modified: 1,
  deleted: 2,
  renamed: 3,
  copied: 4,
  untracked: 5
}

function sortFiles(files: GitFileChange[], sortBy: SortBy): GitFileChange[] {
  const arr = [...files]
  if (sortBy === 'path') {
    arr.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'))
  } else {
    arr.sort((a, b) => {
      const diff = (STATUS_ORDER[a.changeType] ?? 9) - (STATUS_ORDER[b.changeType] ?? 9)
      return diff !== 0 ? diff : a.path.localeCompare(b.path, 'zh-CN')
    })
  }
  return arr
}

/** ref 展示排序：head > remote > tag > 其他（对齐源 compareRefs） */
function compareRefs(a: GitCommitRef, b: GitCommitRef): number {
  const rank = (r: GitCommitRef): number =>
    r.type === 'head' ? 0 : r.type === 'remote' ? 1 : r.type === 'tag' ? 2 : 3
  return rank(a) - rank(b)
}

/** 行内 refs 徽章：最多 2 个，按 head/remote/tag 排序 */
function commitRefs(commit: GitLogEntry): GitCommitRef[] {
  return (commit.refs ?? []).slice().sort(compareRefs).slice(0, 2)
}

function refBadgeClass(ref: GitCommitRef): string {
  return `git-panel__ref-badge git-panel__ref-badge--${ref.type}`
}

function refBadgeText(ref: GitCommitRef): string {
  if (ref.type === 'head') return `● ${ref.name}`
  if (ref.type === 'tag') return `⚑ ${ref.name}`
  return ref.name
}

/** 提交时间显示：短格式 MM-dd HH:mm（对齐源 formatCommitDate） */
function formatCommitDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function isWorkspaceUnavailableError(errorCode: string | undefined, message: string): boolean {
  return classifyGitError(errorCode, message) === 'workspace-unavailable'
}

function isGitNotInstalledError(errorCode: string | undefined, message: string): boolean {
  return classifyGitError(errorCode, message) === 'git-not-installed'
}

/** stash 时间：ISO → 中文相对时间，超过一周显示具体日期 */
function formatStashDate(iso?: string): string {
  if (!iso) return ''
  const ts = new Date(iso).getTime()
  if (Number.isNaN(ts)) return iso
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  if (diff < 604800_000) return `${Math.floor(diff / 86400_000)} 天前`
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** stash 默认消息前缀「On <branch>:」——拆出分支单独展示 */
const STASH_DEFAULT_RE = /^On ([^:]+):\s*/
function stashDisplayMessage(message: string): string {
  const m = STASH_DEFAULT_RE.exec(message)
  const rest = m ? message.slice(m[0].length).trim() : message.trim()
  return rest || '（无说明）'
}
function stashBranchLabel(message: string): string {
  return STASH_DEFAULT_RE.exec(message)?.[1] ?? ''
}

/** 历史视图模型：泳道几何由 core/git/git-history-graph 的 buildHistoryViewModels 预计算 */
interface HistoryVM {
  hash: string
  commit: GitLogEntry
  isIncoming: boolean
  graph: import('@renderer/core/git/git-history-graph').HistoryItemViewModel
}

/**
 * 面板内确认弹窗的统一入口（原内联 confirmState 的薄封装）。
 * 参数顺序沿用旧签名 (message, title, confirmLabel, danger)，内部转给全局 confirmDialog。
 */
function confirmAction(
  message: string,
  title: string,
  confirmLabel = '确定',
  danger = false
): Promise<boolean> {
  return confirmDialog({ title, body: message, confirmText: confirmLabel, danger, className: 'git-dialog' })
}

interface PromptState {
  id: number
  title: string
  label: string
  initialValue?: string
  allowEmpty?: boolean
  resolve: (value: string | null) => void
}

interface PickState {
  id: number
  title: string
  description: string
  options: GitPickOption[]
  resolve: (value: string | null) => void
}

interface MultiPickState extends Omit<PickState, 'resolve'> {
  resolve: (values: string[] | null) => void
}

interface StashDetailState {
  index: number
  branch: string
  message: string
  date: string
  hash: string
  /** 本次存储涉及的文件（stash show --name-only）；null = 加载中 */
  files: string[] | null
}

interface HoverCardState {
  visible: boolean
  commit: GitLogEntry | null
  anchor: DOMRect | null
}
interface StashHoverState {
  visible: boolean
  stash: GitStashEntry | null
  anchor: DOMRect | null
}

interface CommitDetailState {
  loading: boolean
  info?: GitCommitInfo
  error?: string
}

export function GitChangesPanel({ onOpenGit }: { onOpenGit?: () => void }): JSX.Element {
  const quick = Boolean(onOpenGit)
  const {
    createBranch,
    createTag,
    deleteTag,
    deleteRemoteTag,
    deleteRemoteBranch,
    deleteBranch,
    discardWorktree,
    discardWorktreeFiles,
    fetchRemote,
    gitInitRepo,
    loadCurrentUser,
    loadHistoryAuthors,
    loadLog,
    ensureLog,
    loadStashes,
    loadTags,
    loadRemotes,
    loadRemoteBranches,
    loadBranches,
    sync,
    merge,
    mergeAbort,
    publishBranch,
    pull,
    pullRebase,
    push,
    pushForce,
    pushTag,
    pushTags,
    pullFrom,
    pushTo,
    pushToBranch,
    pushToMany,
    rebase,
    rebaseAbort,
    refreshGit,
    selectGitFile,
    reloadLog,
    renameBranch,
    revertCommit,
    addRemote,
    removeRemote,
    cherryPick,
    cherryPickAbort,
    commitAmend,
    undoCommit,
    commitEmpty,
    setHistoryFilter,
    stageFiles,
    stashApply,
    stashDrop,
    stashDropBatch,
    stashPop,
    stashPush,
    stashPushStaged,
    stashClear,
    unstage,
    stage,
    unstageFiles
  } = useGitActions()
  const store = useGitActions()
  const host = useGitHost()
  const git = useGitStore()
  useEffect(() => {
    if (!quick) return
    const frame = requestAnimationFrame(() => panelRootRef.current?.querySelector('textarea')?.focus())
    return () => cancelAnimationFrame(frame)
  }, [quick])
  const [slowInitialRead, setSlowInitialRead] = useState(false)
  useEffect(() => {
    setSlowInitialRead(false)
    if (!git.loading || git.loaded || host.unavailableReason) return
    const timer = window.setTimeout(() => setSlowInitialRead(true), 5000)
    return () => window.clearTimeout(timer)
  }, [git.loading, git.loaded, host.unavailableReason])
  const cloneFlow = useGitCloneFlow()
  const connectionWorkspace = useWorkspace(!host.task)
  const workspace = { root: host.task ? (host.cwd ?? git.cwd) : connectionWorkspace.root }
  const workspaceUnavailable = isWorkspaceUnavailableError(git.errorCode, git.errorMessage)
  const gitNotInstalled = isGitNotInstalledError(git.errorCode, git.errorMessage)
  const gitRepoAvailable = git.isRepo && !workspaceUnavailable && !gitNotInstalled
  const recentFolders = useSyncExternalStore(onRecentFoldersChanged, getRecentFolders)

  // 克隆流程的宿主回调（目录选择/确认/打开工作区）幂等注入一次。
  useEffect(() => {
    if (!host.task) configureGitCloneFlow()
  }, [host.task])

  // ---------- 展开态 ----------
  const [stagedExpanded, setStagedExpanded] = useState(true)
  const [unstagedExpanded, setUnstagedExpanded] = useState(true)
  const [conflictExpanded, setConflictExpanded] = useState(true)
  const [stashExpanded, setStashExpanded] = useState(false)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [fullHistoryGraph, setFullHistoryGraph] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>('tree')
  const [sortBy, setSortBy] = useState<SortBy>('path')
  const [collapsedConflictDirs, setCollapsedConflictDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [collapsedStagedDirs, setCollapsedStagedDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [collapsedUnstagedDirs, setCollapsedUnstagedDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [initializing, setInitializing] = useState(false)
  const [notice, setNotice] = useState('')
  const [outputOpen, setOutputOpen] = useState(false)

  // ---------- 菜单 ----------
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  const [viewMenuPos, setViewMenuPos] = useState({ x: 0, y: 0 })
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [moreMenuPos, setMoreMenuPos] = useState({ x: 0, y: 0 })
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    file: GitFileChange
  } | null>(null)
  const [dirContextMenu, setDirContextMenu] = useState<{
    x: number
    y: number
    group: ChangeGroup
    node: GitChangeTreeNodeData
  } | null>(null)
  const [commitMenu, setCommitMenu] = useState<{
    x: number
    y: number
    commit: GitLogEntry
  } | null>(null)

  // ---------- 对话框 ----------
  const [promptState, setPromptState] = useState<PromptState | null>(null)
  const promptSequence = useRef(0)
  const [pickState, setPickState] = useState<PickState | null>(null)
  const [multiPickState, setMultiPickState] = useState<MultiPickState | null>(null)
  const [pushResult, setPushResult] = useState<{ title: string; detail: string; success: boolean } | null>(null)
  const [commitDetailHash, setCommitDetailHash] = useState('')
  const [stashDetail, setStashDetail] = useState<StashDetailState | null>(null)
  // Resolve Git decisions immediately; retain only their presentation through
  // exit so a fast follow-up request cannot be closed by an older dialog.
  const pickMotion = useMotionPresence(Boolean(pickState))
  const shownPick = useMotionValue(pickState)
  const multiPickMotion = useMotionPresence(Boolean(multiPickState))
  const shownMultiPick = useMotionValue(multiPickState)
  const pushResultMotion = useMotionPresence(Boolean(pushResult))
  const shownPushResult = useMotionValue(pushResult)
  const stashDetailMotion = useMotionPresence(Boolean(stashDetail))
  const shownStashDetail = useMotionValue(stashDetail)
  const [stashMenu, setStashMenu] = useState<{ x: number; y: number; stash: GitStashEntry } | null>(
    null
  )

  // ---------- 多选 ----------
  const [selection, setSelection] = useState<Map<string, GitFileChange>>(new Map())
  const selectionAnchorRef = useRef('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [expandedHunks, setExpandedHunks] = useState<Set<string>>(() => new Set())
  const panelRootRef = useRef<HTMLDivElement>(null)
  const [panelVisible, setPanelVisible] = useState(false)
  const [commitAvailability, setCommitAvailability] = useState<GitCommitMenuAvailability | null>(null)
  const [commitActions, setCommitActions] = useState<GitCommitMenuActions | null>(null)


  // ---------- 历史 ----------
  const [expandedCommitHash, setExpandedCommitHash] = useState('')
  const retainedCommitKeys = useMemo<ReadonlySet<string>>(
    () => (expandedCommitHash ? new Set([expandedCommitHash]) : new Set()),
    [expandedCommitHash]
  )
  const [commitDetails, setCommitDetails] = useState<ReadonlyMap<string, CommitDetailState>>(
    () => new Map()
  )
  const commitDetailsRef = useRef(new Map<string, CommitDetailState>())
  const commitDetailGeneration = useRef(0)
  const engineSource = getEngineSource()
  useLayoutEffect(() => {
    commitDetailGeneration.current += 1
    commitDetailsRef.current = new Map()
    setCommitDetails(commitDetailsRef.current)
    setExpandedCommitHash('')
    setCollapsedConflictDirs(new Set())
    setCollapsedStagedDirs(new Set())
    setCollapsedUnstagedDirs(new Set())
    return () => {
      commitDetailGeneration.current += 1
    }
  }, [store, git.cwd, engineSource])
  const [commitHover, setCommitHover] = useState<HoverCardState>({
    visible: false,
    commit: null,
    anchor: null
  })
  const commitHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const historyDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  // ---------- stash ----------
  const [stashHover, setStashHover] = useState<StashHoverState>({
    visible: false,
    stash: null,
    anchor: null
  })
  const stashHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [stashSelectionMode, setStashSelectionMode] = useState(false)
  const [stashSelected, setStashSelected] = useState<Set<number>>(new Set())
  const [stashBatchDropping, setStashBatchDropping] = useState(false)

  useEffect(() => {
    return () => {
      // A hidden task must not launch delayed reads or revive an old hover card.
      for (const timer of [historyDebounceRef, commitHoverTimerRef, stashHoverTimerRef]) {
        if (timer.current) clearTimeout(timer.current)
        timer.current = null
      }
    }
  }, [store, git.cwd, engineSource])

  // ---------- 派生数据（useMemo 隔离，store 无 selector 会整体重渲染） ----------
  const staged = useMemo(() => sortFiles(stagedFilesOf(git), sortBy), [git.files, sortBy])
  const unstaged = useMemo(() => sortFiles(unstagedFilesOf(git), sortBy), [git.files, sortBy])
  const conflicts = useMemo(() => sortFiles(conflictFilesOf(git), sortBy), [git.files, sortBy])
  const conflictTree = useMemo(() => buildGitChangeTree(quick ? [] : conflicts), [quick, conflicts])
  const stagedTree = useMemo(() => buildGitChangeTree(quick ? [] : staged), [quick, staged])
  const unstagedTree = useMemo(() => buildGitChangeTree(quick ? [] : unstaged), [quick, unstaged])
  const conflictTreeRows = useMemo(
    () => flattenGitChangeTree(conflictTree, collapsedConflictDirs),
    [conflictTree, collapsedConflictDirs]
  )
  const stagedTreeRows = useMemo(
    () => flattenGitChangeTree(stagedTree, collapsedStagedDirs),
    [stagedTree, collapsedStagedDirs]
  )
  const unstagedTreeRows = useMemo(
    () => flattenGitChangeTree(unstagedTree, collapsedUnstagedDirs),
    [unstagedTree, collapsedUnstagedDirs]
  )
  const toggleTreeDir = useCallback((group: ChangeGroup, dirKey: string): void => {
    const setCollapsed =
      group === 'staged'
        ? setCollapsedStagedDirs
        : group === 'unstaged'
          ? setCollapsedUnstagedDirs
          : setCollapsedConflictDirs
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(dirKey)) next.delete(dirKey)
      else next.add(dirKey)
      return next
    })
  }, [])
  const changeCount = useMemo(() => changeCountOf(git), [git.files])
  const totalAdditions = useMemo(() => totalAdditionsOf(git), [git.files])
  const totalDeletions = useMemo(() => totalDeletionsOf(git), [git.files])
  const busyOperation = busyOperationOf(git)
  const gitBusy = git.committing || busyOperation !== ''
  const stashWriteBusy = gitBusy || batchBusy || stashBatchDropping
  const historyWriteBusy = gitBusy || batchBusy || stashBatchDropping
  const canWriteHistory = useCallback((): boolean => {
    // New commits can appear before the originating mutation finishes its
    // refresh. Read the current store again after a menu click or confirmation.
    const latest = store.getGitState()
    return !latest.committing && !busyOperationOf(latest) && !batchBusy && !stashBatchDropping
  }, [store, batchBusy, stashBatchDropping])
  const canWriteStash = useCallback((): boolean => {
    // Refresh can publish the new stash before the mutation's finally releases it.
    // Recheck at invocation as well as disabling controls in the rendered snapshot.
    const latest = store.getGitState()
    return !latest.committing && !busyOperationOf(latest) && !batchBusy && !stashBatchDropping
  }, [store, batchBusy, stashBatchDropping])

  const historyFilterActive =
    git.historySearch.trim() !== '' ||
    git.historyAuthor.trim() !== '' ||
    git.historyRef.trim() !== ''

  const historyVMs = useMemo<HistoryVM[]>(() => {
    if (quick) return []
    // 无过滤时把远端领先提交拼在本地历史之上；过滤态不拼（与 incoming 重叠会撞 key）
    const showIncoming =
      !historyFilterActive && git.commits.length > 0 && git.incomingCommits.length > 0
    const merged = showIncoming ? [...git.incomingCommits, ...git.commits] : git.commits
    const incomingHashes = new Set(git.incomingCommits.map((c) => c.hash))
    const graphs = buildHistoryViewModels(merged, git.commits[0]?.hash ?? '')
    return merged.map((commit, i) => {
      const info = commitDetails.get(commit.hash)?.info
      return {
        hash: commit.hash,
        commit: info ? { ...commit, body: info.body, fileChanges: info.fileChanges } : commit,
        isIncoming: showIncoming && incomingHashes.has(commit.hash),
        graph: graphs[i]
      }
    })
  }, [quick, git.commits, git.incomingCommits, historyFilterActive, commitDetails])
  // Only the horizontal scroll range uses the widest row. Each commit keeps
  // its own graph width so early, narrow rows don't inherit empty lane space.
  const fullHistoryGraphWidth = useMemo(() => historyVMs.reduce(
    (width, vm) => Math.max(width, gitHistoryGraphWidth(vm.graph, true)), 22
  ), [historyVMs])

  // ---------- 通用弹窗辅助 ----------
  const promptInput = useCallback(
    (
      title: string,
      label: string,
      options: { initialValue?: string; allowEmpty?: boolean } = {}
    ): Promise<string | null> =>
      new Promise((resolve) => {
        setPromptState({
          id: ++promptSequence.current,
          title,
          label,
          initialValue: options.initialValue,
          allowEmpty: options.allowEmpty,
          resolve
        })
      }),
    []
  )

  const pickOption = useCallback(
    (title: string, description: string, options: PickState['options']): Promise<string | null> =>
      new Promise((resolve) => {
        setPickState({ id: ++promptSequence.current, title, description, options, resolve })
      }),
    []
  )

  // ---------- 文件打开 ----------
  const toAbsolute = useCallback(
    (path: string): string => {
      if (/^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('/')) return path
      return paths.join(git.cwd, path)
    },
    [git.cwd]
  )

  const openSourceFile = useCallback(
    (path: string): void => {
      if (host.onOpenFile) {
        void host.onOpenFile(path)
        return
      }
      if (host.task) return
      const abs = toAbsolute(path)
      void openFile(abs)
      setLayout({ activeEditorView: documentKey(abs) })
    },
    [toAbsolute, host]
  )

  /** 比较独立的 Git 基线与工作区实时文档，暂存区比较保持只读。 */
  const handleSelectFile = useCallback(
    async (file: GitFileChange): Promise<void> => {
      selectGitFile(file.path)
      if (host.onOpenDiff) await host.onOpenDiff(file.path, file.staged)
      else if (!host.task) await openGitDiff(git.cwd, file.path, file.staged)
    },
    [git.cwd, host, selectGitFile]
  )

  // ---------- 多选逻辑 ----------
  const rowKey = (group: ChangeGroup, path: string): string => `${group}:${path}`
  const groupList = useCallback(
    (group: ChangeGroup): GitFileChange[] =>
      group === 'staged' ? staged : group === 'unstaged' ? unstaged : conflicts,
    [staged, unstaged, conflicts]
  )

  const handleRowSelect = useCallback(
    (group: ChangeGroup, file: GitFileChange, event: React.MouseEvent): void => {
      if (event.ctrlKey || event.metaKey) {
        const key = rowKey(group, file.path)
        setSelection((prev) => {
          const next = new Map(prev)
          if (next.has(key)) next.delete(key)
          else next.set(key, file)
          return next
        })
        selectionAnchorRef.current = key
        return
      }
      if (event.shiftKey) {
        const treeRows =
          group === 'staged'
            ? stagedTreeRows
            : group === 'unstaged'
              ? unstagedTreeRows
              : conflictTreeRows
        const list =
          viewMode === 'tree'
            ? treeRows.flatMap((row) => (row.node.file ? [row.node.file] : []))
            : groupList(group)
        const targetIdx = list.findIndex((f) => f.path === file.path)
        if (targetIdx < 0) return
        const anchorIdx = selectionAnchorRef.current
          ? list.findIndex((f) => rowKey(group, f.path) === selectionAnchorRef.current)
          : -1
        const from = anchorIdx >= 0 ? Math.min(anchorIdx, targetIdx) : targetIdx
        const to = anchorIdx >= 0 ? Math.max(anchorIdx, targetIdx) : targetIdx
        setSelection(() => {
          const next = new Map<string, GitFileChange>()
          for (let i = from; i <= to; i++) next.set(rowKey(group, list[i].path), list[i])
          return next
        })
        return
      }
      selectionAnchorRef.current = rowKey(group, file.path)
      setSelection(new Map([[rowKey(group, file.path), file]]))
      void handleSelectFile(file)
    },
    [viewMode, conflictTreeRows, stagedTreeRows, unstagedTreeRows, groupList, handleSelectFile]
  )

  const clearSelection = useCallback((): void => setSelection(new Map()), [])

  /** 把相对路径追加到 .gitignore（经 IPC，主进程幂等写入）；成功后刷新状态 */
  const handleAppendGitignore = useCallback(
    async (file: GitFileChange): Promise<void> => {
      const res = await store.appendGitignore(file.path)
      if (!res.success) setNotice(res.error ?? '写入 .gitignore 失败')
    },
    [store]
  )

  const pathsOfGroup = useCallback(
    (group: ChangeGroup): string[] => {
      const prefix = `${group}:`
      return [...selection.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
    },
    [selection]
  )
  const selectedWorktreePaths = useMemo(
    () => [...new Set([...pathsOfGroup('unstaged'), ...pathsOfGroup('conflict')])],
    [pathsOfGroup]
  )
  const selectedStagedPaths = useMemo(() => pathsOfGroup('staged'), [pathsOfGroup])
  const selectedUnstagedPaths = useMemo(() => pathsOfGroup('unstaged'), [pathsOfGroup])
  const selectedDiscardablePaths = useMemo(
    () => [...new Set([...pathsOfGroup('unstaged'), ...pathsOfGroup('staged')])],
    [pathsOfGroup]
  )

  // 列表刷新后剔除已消失的行。刻意放在渲染期做（React 认可的 derived-state 调整
  // 模式），而非 effect 里 setState —— 后者会触发级联渲染并被
  // react-hooks/set-state-in-effect 拦截。
  const [prevGroups, setPrevGroups] = useState({ staged, unstaged, conflicts })
  const groupsChanged =
    staged !== prevGroups.staged ||
    unstaged !== prevGroups.unstaged ||
    conflicts !== prevGroups.conflicts
  if (groupsChanged) {
    setPrevGroups({ staged, unstaged, conflicts })
    if (selection.size > 0) {
      const alive = new Set<string>()
      for (const f of staged) alive.add(rowKey('staged', f.path))
      for (const f of unstaged) alive.add(rowKey('unstaged', f.path))
      for (const f of conflicts) alive.add(rowKey('conflict', f.path))
      let changed = false
      const next = new Map(selection)
      for (const key of [...next.keys()]) {
        if (!alive.has(key)) {
          next.delete(key)
          changed = true
        }
      }
      if (changed) setSelection(next)
    }
    if (collapsedConflictDirs.size > 0) {
      const aliveDirs = collectGitChangeTreeDirKeys(conflictTree)
      const next = new Set([...collapsedConflictDirs].filter((key) => aliveDirs.has(key)))
      if (next.size !== collapsedConflictDirs.size) setCollapsedConflictDirs(next)
    }
    if (collapsedStagedDirs.size > 0) {
      const aliveDirs = collectGitChangeTreeDirKeys(stagedTree)
      const next = new Set([...collapsedStagedDirs].filter((key) => aliveDirs.has(key)))
      if (next.size !== collapsedStagedDirs.size) setCollapsedStagedDirs(next)
    }
    if (collapsedUnstagedDirs.size > 0) {
      const aliveDirs = collectGitChangeTreeDirKeys(unstagedTree)
      const next = new Set([...collapsedUnstagedDirs].filter((key) => aliveDirs.has(key)))
      if (next.size !== collapsedUnstagedDirs.size) setCollapsedUnstagedDirs(next)
    }
  }

  // 多选锚点（Shift 范围选的起点）也是易失状态：其指向的行被刷掉后清空。
  // ref 只能在 effect/事件里读写，不能放进上面的渲染期分支。
  useEffect(() => {
    if (!groupsChanged) return
    const anchor = selectionAnchorRef.current
    if (!anchor) return
    const alive = new Set<string>()
    for (const f of staged) alive.add(rowKey('staged', f.path))
    for (const f of unstaged) alive.add(rowKey('unstaged', f.path))
    for (const f of conflicts) alive.add(rowKey('conflict', f.path))
    if (!alive.has(anchor)) selectionAnchorRef.current = ''
  }, [groupsChanged, staged, unstaged, conflicts])

  // Ctrl+A 全选 / Esc 取消选择（限定焦点在面板内）
  useEffect(() => {
    if (quick) return
    const onKey = (event: KeyboardEvent): void => {
      const root = panelRootRef.current
      if (!root || !root.contains(event.target as Node)) return
      if ((event.ctrlKey || event.metaKey) && (event.key === 'a' || event.key === 'A')) {
        const el = event.target as HTMLElement
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable) return
        event.preventDefault()
        const next = new Map<string, GitFileChange>()
        for (const group of ['conflict', 'staged', 'unstaged'] as ChangeGroup[]) {
          for (const f of groupList(group)) next.set(rowKey(group, f.path), f)
        }
        setSelection(next)
        return
      }
      if (event.key === 'Escape' && selection.size > 0) {
        event.preventDefault()
        clearSelection()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [quick, groupList, selection.size, clearSelection])

  // ---------- 行操作 ----------
  const handleToggleStage = useCallback(async (file: GitFileChange): Promise<void> => {
    // 合并冲突文件处于 unmerged 状态，点“标记为已解决”始终执行 stage（git add），不能按 staged 反向 unstage。
    const res = file.conflict
      ? await stage(file.path)
      : file.staged
        ? await unstage(file.path)
        : await stage(file.path)
    if (!res.success) setNotice(res.error ?? '操作失败')
  }, [])

  const handleDiscard = useCallback(
    async (file: GitFileChange): Promise<void> => {
      const ok = await confirmAction(
        file.staged
          ? `确定取消 ${file.path} 的暂存更改？暂存区将还原到 HEAD，工作区的改动会保留。`
          : `确定放弃 ${file.path} 的工作区更改？将还原到暂存区版本，已暂存的内容会保留。此操作不可撤销。`,
        '放弃更改',
        '放弃更改',
        true
      )
      if (!ok) return
      const res = file.staged ? await unstage(file.path) : await discardWorktree(file.path)
      if (!res.success) setNotice(res.error ?? '操作失败')
    },
    [confirmAction]
  )

  const handleBatchStage = useCallback(async (): Promise<void> => {
    if (selectedWorktreePaths.length === 0 || batchBusy) return
    setBatchBusy(true)
    try {
      const res = await stageFiles(selectedWorktreePaths)
      if (res.success) clearSelection()
      else setNotice(res.error ?? '暂存失败')
    } finally {
      setBatchBusy(false)
    }
  }, [selectedWorktreePaths, batchBusy, clearSelection])

  const handleBatchUnstage = useCallback(async (): Promise<void> => {
    if (selectedStagedPaths.length === 0 || batchBusy) return
    setBatchBusy(true)
    try {
      const res = await unstageFiles(selectedStagedPaths)
      if (res.success) clearSelection()
      else setNotice(res.error ?? '取消暂存失败')
    } finally {
      setBatchBusy(false)
    }
  }, [selectedStagedPaths, batchBusy, clearSelection])

  const handleBatchDiscard = useCallback(async (): Promise<void> => {
    if (selectedDiscardablePaths.length === 0 || batchBusy) return
    const ok = await confirmAction(
      `确定放弃所选 ${selectedDiscardablePaths.length} 个文件的更改？暂存组只取消暂存，更改组只还原工作区到暂存区版本。此操作不可撤销。`,
      '批量放弃更改',
      '放弃更改',
      true
    )
    if (!ok) return
    setBatchBusy(true)
    try {
      // Restore against the captured index before unstaging: the same MM path
      // may be selected in both groups, and its staged content must survive.
      if (selectedUnstagedPaths.length > 0) {
        const res = await discardWorktreeFiles(selectedUnstagedPaths)
        if (!res.success) {
          setNotice(res.error ?? '放弃工作区更改失败')
          return
        }
      }
      if (selectedStagedPaths.length > 0) {
        const res = await unstageFiles(selectedStagedPaths)
        if (!res.success) {
          setNotice(res.error ?? '取消暂存失败')
          return
        }
      }
      clearSelection()
    } finally {
      setBatchBusy(false)
    }
  }, [
    selectedDiscardablePaths,
    selectedUnstagedPaths,
    selectedStagedPaths,
    batchBusy,
    confirmAction,
    clearSelection
  ])

  const handleStageAll = useCallback(async (): Promise<void> => {
    const paths = unstaged.map((f) => f.path)
    if (paths.length === 0) return
    const res = await stageFiles(paths)
    if (!res.success) setNotice(res.error ?? '操作失败')
  }, [unstaged])

  const handleUnstageAll = useCallback(async (): Promise<void> => {
    const paths = staged.map((f) => f.path)
    if (paths.length === 0) return
    const res = await unstageFiles(paths)
    if (!res.success) setNotice(res.error ?? '操作失败')
  }, [staged])

  const handleDiscardAll = useCallback(async (): Promise<void> => {
    const paths = [...new Set(unstaged.map((f) => f.path))]
    if (paths.length === 0) return
    const ok = await confirmAction(
      `确定放弃 ${paths.length} 个文件的工作区更改？已暂存的内容会保留。此操作不可撤销。`,
      '全部放弃更改',
      '放弃更改',
      true
    )
    if (!ok) return
    const res = await discardWorktreeFiles(paths)
    if (!res.success) setNotice(res.error ?? '操作失败')
  }, [unstaged, confirmAction])

  const handleDirToggleStage = useCallback(
    async (group: ChangeGroup, dirNode: GitChangeTreeNodeData): Promise<void> => {
      const paths = [...new Set(collectGitChangeTreeFiles(dirNode).map((f) => f.path))]
      if (paths.length === 0 || gitBusy || batchBusy) return
      setBatchBusy(true)
      try {
        // 合并冲突目录点“标记为已解决”始终执行 stage（git add）。
        const res = group === 'staged' ? await unstageFiles(paths) : await stageFiles(paths)
        if (!res.success) setNotice(res.error ?? '操作失败')
      } finally {
        setBatchBusy(false)
      }
    },
    [gitBusy, batchBusy, stageFiles, unstageFiles]
  )

  const handleDirDiscard = useCallback(
    async (group: ChangeGroup, dirNode: GitChangeTreeNodeData): Promise<void> => {
      if (group === 'conflict') return
      const paths = [...new Set(collectGitChangeTreeFiles(dirNode).map((f) => f.path))]
      if (paths.length === 0 || gitBusy || batchBusy) return
      const ok = await confirmAction(
        group === 'staged'
          ? `确定取消 ${dirNode.key} 下 ${paths.length} 个文件的暂存更改？暂存区将还原到 HEAD，工作区的改动会保留。`
          : `确定放弃 ${dirNode.key} 下 ${paths.length} 个文件的工作区更改？将还原到暂存区版本，已暂存的内容会保留。此操作不可撤销。`,
        '放弃文件夹更改',
        '放弃更改',
        true
      )
      if (!ok) return
      const latest = store.getGitState()
      if (latest.committing || busyOperationOf(latest)) return
      setBatchBusy(true)
      try {
        const res = group === 'staged' ? await unstageFiles(paths) : await discardWorktreeFiles(paths)
        if (!res.success) setNotice(res.error ?? '操作失败')
      } finally {
        setBatchBusy(false)
      }
    },
    [gitBusy, batchBusy, confirmAction, store, unstageFiles, discardWorktreeFiles]
  )

  // ---------- 远端操作 ----------
  const [remoteBusy, setRemoteBusy] = useState('')
  const handleRemote = useCallback(
    async (action: 'pull' | 'push' | 'fetch'): Promise<void> => {
      if (gitBusy || remoteBusy) return
      setRemoteBusy(action)
      try {
        const res =
          action === 'pull' ? await pull() : action === 'push' ? await push() : await fetchRemote()
        if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? '操作失败')
      } finally {
        setRemoteBusy('')
      }
    },
    [gitBusy, remoteBusy]
  )

  // ---------- 初始化 / 克隆 ----------
  const handleInit = useCallback(async (): Promise<void> => {
    if (initializing) return
    setInitializing(true)
    try {
      const res = await gitInitRepo()
      if (!res.success) setNotice(res.error ?? '初始化失败')
    } finally {
      setInitializing(false)
    }
  }, [gitInitRepo, initializing])

  useEffect(() => {
    const root = panelRootRef.current
    if (quick || !root || !root.getClientRects().length || root.closest('[hidden], [inert], [aria-hidden="true"]')) return
    setPanelVisible(true)
    const targetRoot = root
    return setGitMenuTarget({ active: true, unavailable: Boolean(host.unavailableReason) || workspaceUnavailable || gitNotInstalled, initializing, batchBusy, remoteBusy: Boolean(remoteBusy), git,
      selectedWorktreePaths, selectedStagedPaths, selectedDiscardablePaths, canClone: !host.task || Boolean(host.onClone), commit: commitAvailability ?? undefined }, {
      refresh: () => refreshGit(git.cwd), init: handleInit,
      clone: () => { if (host.onClone) host.onClone(); else startCloneFlow() },
      stageSelected: handleBatchStage, stageAll: handleStageAll,
      unstageSelected: handleBatchUnstage, unstageAll: handleUnstageAll, discardSelected: handleBatchDiscard,
      history: () => setHistoryExpanded(true),
      checkout: () => { const trigger = targetRoot.querySelector<HTMLButtonElement>('.git-branchbar__trigger'); if (trigger && !trigger.disabled && targetRoot.getClientRects().length && !targetRoot.closest('[hidden], [inert], [aria-hidden="true"]')) trigger.click() },
      ...commitActions
    })
  }, [quick, panelVisible, host, git, initializing, batchBusy, remoteBusy, selectedWorktreePaths, selectedStagedPaths, selectedDiscardablePaths,
    handleInit, handleBatchStage, handleStageAll, handleBatchUnstage, handleUnstageAll, handleBatchDiscard, commitActions, commitAvailability])

  // ---------- 历史 ----------
  useEffect(() => {
    if (quick || !git.loaded || !gitRepoAvailable || git.loading || git.operation || host.unavailableReason) return
    // Warm the retained task store even while collapsed; history has its own
    // loading/error state and never holds the file list behind a spinner.
    void ensureLog(LOG_PAGE_SIZE)
  }, [quick, ensureLog, git.cwd, git.loaded, gitRepoAvailable, git.loading, git.operation, host.unavailableReason])

  useEffect(() => {
    if (!historyExpanded || !gitRepoAvailable || host.unavailableReason) return
    void ensureLog(LOG_PAGE_SIZE)
    void loadBranches()
    void loadCurrentUser()
    void loadHistoryAuthors()
  }, [historyExpanded, git.cwd, gitRepoAvailable, host.unavailableReason, ensureLog, loadBranches, loadCurrentUser, loadHistoryAuthors])

  const handleHistoryFilterInput = useCallback((value: string): void => {
    void setHistoryFilter({ search: value }, { reload: false })
    if (historyDebounceRef.current) clearTimeout(historyDebounceRef.current)
    historyDebounceRef.current = setTimeout(() => {
      historyDebounceRef.current = null
      void reloadLog(LOG_PAGE_SIZE)
    }, 300)
  }, [])

  const handleHistoryFilterChange = useCallback((): void => {
    if (historyDebounceRef.current) {
      clearTimeout(historyDebounceRef.current)
      historyDebounceRef.current = null
    }
  }, [])

  const clearAllHistoryFilter = useCallback((): void => {
    handleHistoryFilterChange()
    void setHistoryFilter({ search: '', author: '', ref: '' })
  }, [handleHistoryFilterChange, setHistoryFilter])

  // 「加载更多」哨兵：进入视口自动翻页
  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadLog(LOG_PAGE_SIZE, true)
      },
      { rootMargin: '60px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [historyExpanded, historyFilterActive, git.logExhausted, git.commits.length])

  const isMyCommit = useCallback(
    (commit: GitLogEntry): boolean => !!git.currentUser && commit.author === git.currentUser,
    [git.currentUser]
  )
  const isTodayCommit = useCallback((commit: GitLogEntry): boolean => {
    const d = new Date(commit.date)
    if (Number.isNaN(d.getTime())) return false
    const now = new Date()
    return (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    )
  }, [])

  const loadCommitDetails = useCallback(
    async (hash: string): Promise<void> => {
      const cached = commitDetailsRef.current.get(hash)
      if (cached?.loading || cached?.info) return
      const generation = commitDetailGeneration.current
      const cwd = git.cwd
      const source = getEngineSource()
      const current = (): boolean =>
        generation === commitDetailGeneration.current &&
        source === getEngineSource() &&
        store.getGitState().cwd === cwd
      const publish = (value: CommitDetailState): void => {
        if (!current()) return
        const next = new Map(commitDetailsRef.current)
        next.set(hash, value)
        commitDetailsRef.current = next
        setCommitDetails(next)
      }
      publish({ loading: true })
      try {
        const target = await store.captureTarget()
        if (!current()) return
        // History endpoints may intentionally omit per-file data; only commit-show
        // can distinguish an empty commit from an unloaded summary.
        const info = await store.loadCommitShow(cwd, hash)
        assertGitTarget(target)
        if (!info) throw new Error('读取提交文件失败，请重试')
        publish({ loading: false, info })
      } catch (error) {
        publish({ loading: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
    [store, git.cwd]
  )

  const toggleCommitExpand = useCallback(
    (hash: string): void => {
      setExpandedCommitHash((prev) => (prev === hash ? '' : hash))
      if (expandedCommitHash !== hash) void loadCommitDetails(hash)
    },
    [expandedCommitHash, loadCommitDetails]
  )

  // 提交 hover 卡片：400ms 延迟显示，离开 150ms 后关闭（对齐 VSCode hover 交互）
  const handleCommitHover = useCallback(
    (vm: HistoryVM, event: React.MouseEvent<HTMLElement>): void => {
      if (commitMenu) return
      if (commitHover.commit?.hash === vm.hash && commitHover.visible) return
      if (commitHoverTimerRef.current) clearTimeout(commitHoverTimerRef.current)
      const el = event.currentTarget
      commitHoverTimerRef.current = setTimeout(() => {
        setCommitHover({ visible: true, commit: vm.commit, anchor: el.getBoundingClientRect() })
      }, 400)
    },
    [commitMenu, commitHover]
  )
  const handleCommitHoverLeave = useCallback((): void => {
    if (commitHoverTimerRef.current) clearTimeout(commitHoverTimerRef.current)
    commitHoverTimerRef.current = setTimeout(() => {
      setCommitHover((prev) => ({ ...prev, visible: false }))
    }, 150)
  }, [])
  const keepCommitHover = useCallback((): void => {
    if (commitHoverTimerRef.current) clearTimeout(commitHoverTimerRef.current)
    commitHoverTimerRef.current = null
  }, [])
  const hideCommitHover = useCallback((): void => {
    setCommitHover((prev) => ({ ...prev, visible: false }))
  }, [])

  const handleCopyHash = useCallback(async (hash: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(hash)
      setNotice('已复制提交哈希')
    } catch {
      setNotice('复制失败')
    }
  }, [])

  const commitMenuAction = useCallback(
    async (action: string): Promise<void> => {
      const commit = commitMenu?.commit
      if (!commit) return
      if (['create-branch', 'cherry-pick', 'revert'].includes(action) && !canWriteHistory()) return
      setCommitMenu(null)
      switch (action) {
        case 'detail':
          setCommitDetailHash(commit.hash)
          return
        case 'create-branch': {
          const name = await promptInput(
            `基于提交 ${commit.shortHash} 创建并切换到新分支`,
            '分支名'
          )
          if (!name || !canWriteHistory()) return
          const res = await createBranch(name, commit.hash)
          if (res.success) await loadLog()
          else setNotice(res.error ?? '创建失败')
          return
        }
        case 'copy-hash':
          await handleCopyHash(commit.hash)
          return
        case 'copy-message': {
          const full = commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject
          try {
            await navigator.clipboard.writeText(full)
            setNotice('已复制提交信息')
          } catch {
            setNotice('复制失败')
          }
          return
        }
        case 'cherry-pick': {
          const res = await cherryPick(commit.hash)
          if (!res.success) {
            setNotice(res.error ?? '拣选失败')
            if (res.errorCode !== 'merge-conflict') await refreshGit(git.cwd)
          }
          return
        }
        case 'revert': {
          const ok = await confirmAction(
            `确定反转提交 ${commit.shortHash}（${commit.subject}）？将生成一个反向提交。`,
            '反转提交',
            '反转',
            true
          )
          if (!ok || !canWriteHistory()) return
          const res = await revertCommit(commit.hash)
          if (res.success) await loadLog()
          else setNotice(res.error ?? '反转失败')
          return
        }
      }
    },
    [commitMenu, promptInput, handleCopyHash, confirmAction, canWriteHistory, createBranch, cherryPick, revertCommit, loadLog, refreshGit, git.cwd]
  )

  // ---------- stash ----------
  const handleStashApply = useCallback(async (index?: number): Promise<void> => {
    if (!canWriteStash()) return
    const res = await stashApply(index)
    if (!res.success) setNotice(res.error ?? '恢复失败')
  }, [canWriteStash, stashApply])
  const handleStashPop = useCallback(async (index?: number): Promise<void> => {
    if (!canWriteStash()) return
    const res = await stashPop(index)
    if (!res.success) setNotice(res.error ?? '恢复失败')
  }, [canWriteStash, stashPop])
  const handleStashDrop = useCallback(
    async (index: number): Promise<void> => {
      if (!canWriteStash()) return
      const ok = await confirmAction(
        `确定删除存储 ${index}？其中保存的改动将不可恢复。`,
        '删除存储',
        '删除',
        true
      )
      if (!ok || !canWriteStash()) return
      const res = await stashDrop(index)
      if (!res.success) setNotice(res.error ?? '删除失败')
    },
    [confirmAction, canWriteStash, stashDrop]
  )
  const handleStashView = useCallback(
    (index: number): void => {
      const stash = store.getGitState().stashes.find((s) => s.index === index)
      setStashDetail({
        index,
        branch: stash ? stashBranchLabel(stash.message) : '',
        message: stash ? stashDisplayMessage(stash.message) : '',
        date: stash?.date ?? '',
        hash: stash?.hash ?? '',
        files: null
      })
      // 弹窗打开后异步补逐文件清单（stash show --name-only）；
      // 失败不清弹窗：清单区显示「加载失败」，元信息仍然可用
      if (!git.cwd) return
      void store
        .readClient((client) => client.gitStashShowFiles(index))
        .then((result) => {
          if (!result.success) throw new Error(result.error ?? 'git stash show 执行失败')
          const files = (result.content ?? '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
          setStashDetail((prev) => (prev && prev.index === index ? { ...prev, files } : prev))
        })
        .catch((err: unknown) => {
          console.error('[git] 读取存储文件清单失败', err)
          setStashDetail((prev) => (prev && prev.index === index ? { ...prev, files: [] } : prev))
        })
    },
    [git.stashes, git.cwd, store]
  )

  /** stash 行右键菜单：查看详情 / 恢复 / 恢复并删除 / 删除（源 hover 操作 + 右键同一套动作） */
  const stashContextItems = useCallback(
    (stash: GitStashEntry): ContextMenuItem[] => [
      { id: 'stash-view', label: '查看详情', onSelect: () => handleStashView(stash.index) },
      {
        id: 'stash-apply',
        label: '恢复（保留记录）',
        separatorBefore: true,
        disabled: stashWriteBusy,
        onSelect: () => void handleStashApply(stash.index)
      },
      { id: 'stash-pop', label: '恢复并删除', disabled: stashWriteBusy, onSelect: () => void handleStashPop(stash.index) },
      {
        id: 'stash-drop',
        label: '删除存储',
        danger: true,
        separatorBefore: true,
        disabled: stashWriteBusy,
        onSelect: () => void handleStashDrop(stash.index)
      }
    ],
    [handleStashView, handleStashApply, handleStashPop, handleStashDrop, stashWriteBusy]
  )

  const handleStashHover = useCallback(
    (stash: GitStashEntry, event: React.MouseEvent<HTMLElement>): void => {
      if (stashHover.stash?.index === stash.index && stashHover.visible) return
      if (stashHoverTimerRef.current) clearTimeout(stashHoverTimerRef.current)
      const el = event.currentTarget
      stashHoverTimerRef.current = setTimeout(() => {
        setStashHover({ visible: true, stash, anchor: el.getBoundingClientRect() })
      }, 400)
    },
    [stashHover]
  )
  const handleStashHoverLeave = useCallback((): void => {
    if (stashHoverTimerRef.current) clearTimeout(stashHoverTimerRef.current)
    stashHoverTimerRef.current = setTimeout(() => {
      setStashHover((prev) => ({ ...prev, visible: false }))
    }, 150)
  }, [])
  const keepStashHover = useCallback((): void => {
    if (stashHoverTimerRef.current) clearTimeout(stashHoverTimerRef.current)
    stashHoverTimerRef.current = null
  }, [])
  const hideStashHover = useCallback((): void => {
    setStashHover((prev) => ({ ...prev, visible: false }))
  }, [])

  const toggleStashSelect = useCallback((index: number): void => {
    setStashSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])
  const handleStashDropBatch = useCallback(async (): Promise<void> => {
    const indexes = [...stashSelected].sort((a, b) => a - b)
    if (indexes.length === 0 || !canWriteStash()) return
    const ok = await confirmAction(
      `确定删除所选 ${indexes.length} 条存储？删除后无法恢复。`,
      '批量删除存储',
      '删除',
      true
    )
    if (!ok || !canWriteStash()) return
    setStashBatchDropping(true)
    try {
      const result = await stashDropBatch(indexes)
      if (!result.success) {
        setNotice(result.error ?? '批量删除失败')
        return
      }
      setStashSelectionMode(false)
      setStashSelected(new Set())
      await loadStashes()
    } finally {
      setStashBatchDropping(false)
    }
  }, [stashSelected, canWriteStash, confirmAction, stashDropBatch, loadStashes])

  // ---------- tag ----------
  const handleCreateTag = useCallback(async (): Promise<void> => {
    const name = await promptInput('创建标签', '标签名')
    if (!name) return
    const message = await promptInput('标签说明（可选，留空即轻量标签）', '说明', {
      allowEmpty: true
    })
    if (message === null) return
    const res = await createTag(name, message || undefined)
    if (!res.success) setNotice(res.error ?? '创建失败')
  }, [promptInput])

  const handleDeleteTag = useCallback(async (): Promise<void> => {
    await loadTags()
    if (store.getGitState().tags.length === 0) {
      setNotice('当前没有标签')
      return
    }
    const picked = await pickOption(
      '删除标签…',
      '选择要删除的本地标签',
      tagPickOptions(store.getGitState().tags)
    )
    if (!picked) return
    const ok = await confirmAction(`确定删除标签 ${picked}？`, '删除标签', '删除', true)
    if (!ok) return
    const res = await deleteTag(picked)
    if (!res.success) setNotice(res.error ?? '删除失败')
  }, [store, pickOption, confirmAction])

  const handlePushTag = useCallback(async (): Promise<void> => {
    await loadTags()
    if (store.getGitState().tags.length === 0) {
      setNotice('当前没有标签')
      return
    }
    const picked = await pickOption(
      '推送标签…',
      '选择要推送到 origin 的标签',
      tagPickOptions(store.getGitState().tags)
    )
    if (!picked) return
    const res = await pushTag(picked)
    if (!res.success) setNotice(res.error ?? '推送失败')
  }, [store, pickOption])

  // ---------- 「更多操作」二级菜单 ----------
  interface MoreMenuGroup {
    key: string
    label: string
    icon: IconName
    items: { action: string; label: string; disabled?: boolean; separatorBefore?: boolean }[]
  }
  const moreMenuGroups: MoreMenuGroup[] = useMemo(
    () => [
      {
        key: 'sync',
        label: '拉取，推送',
        icon: 'git',
        items: [
          { action: 'sync', label: '同步' },
          { action: 'pull', label: '拉取', separatorBefore: true },
          { action: 'pullRebase', label: '拉取（变基）' },
          { action: 'pullFrom', label: '拉取自…' },
          { action: 'push', label: '推送', separatorBefore: true },
          { action: 'pushTo', label: '推送到…' },
          { action: 'pushToBranch', label: '推送到其他分支…' },
          { action: 'pushToMany', label: '推送到多个远程…' },
          { action: 'pushForce', label: '强制推送（force-with-lease）' }
        ]
      },
      {
        key: 'commit',
        label: '提交',
        icon: 'check',
        items: [
          { action: 'commitAmend', label: '修补上一次提交（amend）' },
          { action: 'undoCommit', label: '撤销上一次提交' },
          { action: 'commitEmpty', label: '空提交…', separatorBefore: true }
        ]
      },
      {
        key: 'branch',
        label: '分支',
        icon: 'git',
        items: [
          { action: 'createBranch', label: '新建分支…' },
          { action: 'createBranchFrom', label: '基于其他分支/提交新建…' },
          { action: 'merge', label: '合并分支…', separatorBefore: true },
          { action: 'mergeAbort', label: '中止合并', disabled: !git.merging },
          { action: 'rebase', label: '变基到分支…' },
          { action: 'rebaseAbort', label: '中止变基' },
          { action: 'cherryPick', label: '拣选提交（cherry-pick）…' },
          { action: 'cherryPickAbort', label: '中止拣选' },
          { action: 'renameBranch', label: '重命名当前分支…', separatorBefore: true },
          { action: 'deleteBranch', label: '删除分支…' },
          { action: 'deleteRemoteBranch', label: '删除远程分支…' },
          { action: 'publishBranch', label: '发布分支到 origin', disabled: Boolean(git.upstream), separatorBefore: true }
        ]
      },
      {
        key: 'remote',
        label: '远程',
        icon: 'git',
        items: [
          { action: 'addRemote', label: '添加远程仓库…' },
          { action: 'removeRemote', label: '删除远程仓库…' }
        ]
      },
      {
        key: 'stash',
        label: '存储',
        icon: 'git',
        items: [
          { action: 'stashPush', label: '存储当前更改…' },
          { action: 'stashPushUntracked', label: '存储当前更改（含未跟踪文件）…' },
          {
            action: 'stashPushStaged',
            label: '只存储已暂存的更改…',
            disabled: staged.length === 0
          },
          {
            action: 'stashApply',
            label: '恢复最新一次存储的改动',
            disabled: git.stashes.length === 0,
            separatorBefore: true
          },
          {
            action: 'stashApplyPick',
            label: '恢复某次存储的改动…',
            disabled: git.stashes.length === 0
          },
          {
            action: 'stashPop',
            label: '恢复最新一次并删除该存储',
            disabled: git.stashes.length === 0
          },
          { action: 'stashPopPick', label: '恢复某次并删除…', disabled: git.stashes.length === 0 },
          {
            action: 'stashDropPick',
            label: '删除某次存储…',
            disabled: git.stashes.length === 0,
            separatorBefore: true
          },
          { action: 'stashView', label: '查看存储详情…', disabled: git.stashes.length === 0 },
          { action: 'stashClear', label: '清空全部存储', disabled: git.stashes.length === 0 }
        ]
      },
      {
        key: 'tag',
        label: '标记',
        icon: 'git',
        items: [
          { action: 'createTag', label: '创建标签…' },
          { action: 'deleteTag', label: '删除标签…' },
          { action: 'pushTag', label: '推送标签…', separatorBefore: true },
          { action: 'pushTags', label: '推送所有标签' },
          { action: 'deleteRemoteTag', label: '删除远程标签…' }
        ]
      }
    ],
    [git.merging, git.upstream, git.stashes.length, staged.length]
  )
  const handleMenuAction = useCallback(
    async (action: string): Promise<void> => {
      setMoreMenuOpen(false)
      if (action.startsWith('stash') && action !== 'stashView' && !canWriteStash()) return
      // notice takes precedence over the store's current error, so a previous
      // failure must not survive a new command that succeeds. Failures below
      // replace it with the result of the current command.
      setNotice('')
      switch (action) {
        case 'sync': {
          const result = await sync()
          if (!result.success && result.errorCode !== 'merge-conflict') setNotice(result.error ?? '同步失败')
          return
        }
        case 'pull':
          await handleRemote('pull')
          return
        case 'push':
          await handleRemote('push')
          return
        case 'pullRebase': {
          const res = await pullRebase()
          if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? '拉取（变基）失败')
          return
        }
        case 'pullFrom': {
          await loadRemoteBranches()
          const picked = await pickOption(
            '拉取自…',
            '选择要拉取的远程分支',
            remoteBranchPickOptions(store.getGitState().remoteBranches, store.getGitState().remoteBranchInfos)
          )
          if (!picked) return
          const sep = picked.indexOf('/')
          if (sep < 0) return
          const res = await pullFrom(picked.slice(0, sep), picked.slice(sep + 1))
          if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? '拉取失败')
          return
        }
        case 'pushTo': {
          await loadRemotes()
          const picked = await pickOption(
            '推送到…',
            '选择远程仓库',
            remotePickOptions(store.getGitState().remotes)
          )
          if (!picked) return
          const res = await pushTo(picked)
          if (!res.success) setNotice(res.error ?? '推送失败')
          return
        }
        case 'pushToBranch': {
          await loadRemoteBranches()
          const branches = store.getGitState().remoteBranches
          if (branches.length === 0) {
            setNotice('当前没有远程分支，请先获取远程更新')
            return
          }
          const picked = await pickOption(
            '推送到其他分支…',
            `将当前分支「${git.branch}」的提交推送到选中的远程分支；远程无法快进时会拒绝推送。`,
            remoteBranchPickOptions(branches, store.getGitState().remoteBranchInfos)
          )
          if (!picked) return
          const separator = picked.indexOf('/')
          if (separator < 1) return
          if (
            !(await confirmAction(
              `确定把当前分支「${git.branch}」推送到 ${picked}？`,
              '推送到其他分支',
              '推送'
            ))
          )
            return
          const result = await pushToBranch(picked.slice(0, separator), picked.slice(separator + 1))
          if (!result.success) setNotice(result.error ?? '推送失败')
          return
        }
        case 'pushToMany': {
          await loadRemotes()
          const remotes = store.getGitState().remotes
          if (remotes.length === 0) {
            setNotice('当前没有配置远程仓库')
            return
          }
          const selected = await new Promise<string[] | null>((resolve) =>
            setMultiPickState({
              id: ++promptSequence.current,
              title: '推送到多个远程…',
              description: '将当前分支推送到所选远程仓库，每个远程的结果独立显示。',
              options: remotePickOptions(remotes),
              resolve
            })
          )
          if (!selected?.length) return
          const result = await pushToMany(selected)
          setPushResult({
            title: result.success ? '多远程推送完成' : '多远程推送结果',
            success: result.success,
            detail: result.error || (result.success ? `已成功推送到：${selected.join('、')}` : '推送未全部完成，请核对各远程仓库。')
          })
          return
        }
        case 'pushForce': {
          const ok = await confirmAction(
            '强制推送会覆盖远程历史（force-with-lease），仅在确认远程没有被他人更新时使用。继续？',
            '强制推送',
            '强制推送',
            true
          )
          if (!ok) return
          const res = await pushForce()
          if (!res.success) setNotice(res.error ?? '强制推送失败')
          return
        }
        case 'commitAmend': {
          if (!(await confirmAction('将把暂存区改动并入上一次提交，沿用原提交信息。这会改写最近一次提交。', '修补上一次提交（amend）', '修补提交'))) return
          const res = await commitAmend()
          if (!res.success) setNotice(res.error ?? '修补提交失败')
          return
        }
        case 'undoCommit': {
          if (!(await confirmAction('确定撤销上一次提交？提交内容会回到暂存区，不会丢失。', '撤销上一次提交', '撤销提交'))) return
          const res = await undoCommit()
          if (!res.success) setNotice(res.error ?? '撤销提交失败')
          return
        }
        case 'createBranch': {
          const name = await promptInput(
            '新建分支',
            `基于当前分支「${git.branch || 'HEAD'}」创建并切换到新分支`
          )
          if (!name) return
          const result = await createBranch(name)
          if (!result.success) setNotice(result.error ?? '创建分支失败')
          return
        }
        case 'createBranchFrom': {
          const startPoint = await promptInput(
            '基于其他起点新建分支',
            '起点（分支名、标签或提交哈希；留空使用 HEAD）',
            { allowEmpty: true }
          )
          if (startPoint === null) return
          const name = await promptInput(
            '新建分支',
            `基于「${startPoint || 'HEAD'}」创建并切换到新分支`
          )
          if (!name) return
          const result = await createBranch(name, startPoint || undefined)
          if (!result.success) setNotice(result.error ?? '创建分支失败')
          return
        }
        case 'merge': {
          await loadBranches()
          const picked = await pickOption(
            '合并分支…',
            '选择要合并进当前分支的分支',
            branchPickOptions(store.getGitState().branches, store.getGitState().branchInfos, git.branch)
          )
          if (!picked) return
          const res = await merge(picked)
          if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? '合并失败')
          return
        }
        case 'rebase': {
          await loadBranches()
          const picked = await pickOption(
            '变基到分支…',
            '选择目标分支（当前分支将变基到其上）',
            branchPickOptions(store.getGitState().branches, store.getGitState().branchInfos, git.branch)
          )
          if (!picked) return
          const res = await rebase(picked)
          if (!res.success) setNotice(res.error ?? '变基失败')
          return
        }
        case 'rebaseAbort': {
          const res = await rebaseAbort()
          if (!res.success) setNotice(res.error ?? '中止变基失败')
          return
        }
        case 'cherryPick': {
          await loadLog(LOG_PAGE_SIZE)
          const picked = await pickOption(
            '拣选提交（cherry-pick）…',
            '选择要拣选的提交',
            commitPickOptions(store.getGitState().commits)
          )
          if (!picked) return
          const res = await cherryPick(picked)
          if (!res.success) setNotice(res.error ?? '拣选失败')
          return
        }
        case 'cherryPickAbort': {
          const res = await cherryPickAbort()
          if (!res.success) setNotice(res.error ?? '中止拣选失败')
          return
        }
        case 'renameBranch': {
          const next = await promptInput(`重命名分支 ${git.branch}`, '新分支名', {
            initialValue: git.branch
          })
          if (!next || next === git.branch) return
          const res = await renameBranch(git.branch, next)
          if (!res.success) setNotice(res.error ?? '重命名失败')
          return
        }
        case 'deleteBranch': {
          await loadBranches()
          const picked = await pickOption(
            '删除分支…',
            '选择要删除的本地分支',
            branchPickOptions(store.getGitState().branches, store.getGitState().branchInfos, git.branch)
          )
          if (!picked) return
          const ok = await confirmAction(`确定删除分支 ${picked}？`, '删除分支', '删除', true)
          if (!ok) return
          const res = await deleteBranch(picked)
          if (!res.success) setNotice(res.error ?? '删除分支失败')
          return
        }
        case 'deleteRemoteBranch': {
          await loadRemoteBranches()
          const picked = await pickOption(
            '删除远程分支…',
            '选择要删除的远程分支',
            remoteBranchPickOptions(store.getGitState().remoteBranches, store.getGitState().remoteBranchInfos)
          )
          if (!picked) return
          const sep = picked.indexOf('/')
          if (sep < 0) return
          const ok = await confirmAction(
            `确定删除远程分支 ${picked}？`,
            '删除远程分支',
            '删除',
            true
          )
          if (!ok) return
          const res = await deleteRemoteBranch(picked.slice(0, sep), picked.slice(sep + 1))
          if (!res.success) setNotice(res.error ?? '删除远程分支失败')
          return
        }
        case 'publishBranch': {
          const res = await publishBranch()
          if (!res.success) setNotice(res.error ?? '发布分支失败')
          return
        }
        case 'addRemote': {
          const name = await promptInput('添加远程仓库', '远程名称（如 origin）')
          if (!name) return
          const url = await promptInput('添加远程仓库', '仓库 URL')
          if (!url) return
          const res = await addRemote(name, url)
          if (!res.success) setNotice(res.error ?? '添加远程失败')
          else await loadRemotes()
          return
        }
        case 'removeRemote': {
          await loadRemotes()
          const picked = await pickOption(
            '删除远程仓库…',
            '选择要删除的远程',
            remotePickOptions(store.getGitState().remotes)
          )
          if (!picked) return
          const ok = await confirmAction(`确定删除远程 ${picked}？`, '删除远程仓库', '删除', true)
          if (!ok) return
          const res = await removeRemote(picked)
          if (!res.success) setNotice(res.error ?? '删除远程失败')
          else await loadRemotes()
          return
        }
        case 'pushTags': {
          const res = await pushTags()
          if (!res.success) setNotice(res.error ?? '推送标签失败')
          return
        }
        case 'commitEmpty': {
          const msg = await promptInput('空提交不需要任何改动，请输入提交信息', '提交信息')
          if (!msg) return
          const res = await commitEmpty(msg)
          if (!res.success) setNotice(res.error ?? '空提交失败')
          return
        }
        case 'mergeAbort': {
          const res = await mergeAbort()
          if (!res.success) setNotice(res.error ?? '中止合并失败')
          return
        }
        case 'stashPush': {
          const msg = await promptInput('存储说明（可选，留空回车即存）', '说明', {
            allowEmpty: true
          })
          if (msg === null || !canWriteStash()) return
          const res = await stashPush(msg || undefined)
          if (!res.success) setNotice(res.error ?? '存储失败')
          return
        }
        case 'stashPushUntracked': {
          const msg = await promptInput('存储说明（可选，含未跟踪文件）', '说明', {
            allowEmpty: true
          })
          if (msg === null || !canWriteStash()) return
          const res = await stashPush(msg || undefined, true)
          if (!res.success) setNotice(res.error ?? '存储失败')
          return
        }
        case 'stashPushStaged': {
          const msg = await promptInput('存储说明（只存储已暂存的更改）', '说明', {
            allowEmpty: true
          })
          if (msg === null || !canWriteStash()) return
          const res = await stashPushStaged(msg || undefined)
          if (!res.success) setNotice(res.error ?? '存储失败')
          return
        }
        case 'stashApply':
          await handleStashApply()
          return
        case 'stashPop':
          await handleStashPop()
          return
        case 'stashPopPick': {
          await loadStashes()
          const picked = await pickOption(
            '恢复某次并删除',
            '选择要恢复并删除的存储',
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          await handleStashPop(Number(picked))
          return
        }
        case 'stashView': {
          await loadStashes()
          const picked = await pickOption(
            '查看存储详情…',
            '选择要查看的存储',
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          handleStashView(Number(picked))
          return
        }
        case 'stashClear': {
          const ok = await confirmAction(
            '确定清空全部存储？其中保存的改动将不可恢复。',
            '清空存储',
            '清空',
            true
          )
          if (!ok || !canWriteStash()) return
          const res = await stashClear()
          if (!res.success) setNotice(res.error ?? '清空失败')
          return
        }
        case 'deleteRemoteTag': {
          await loadTags()
          const picked = await pickOption(
            '删除远程标签…',
            '选择要删除的远程标签',
            tagPickOptions(store.getGitState().tags)
          )
          if (!picked) return
          const ok = await confirmAction(
            `确定删除远程标签 ${picked}？`,
            '删除远程标签',
            '删除',
            true
          )
          if (!ok) return
          const res = await deleteRemoteTag(picked)
          if (!res.success) setNotice(res.error ?? '删除远程标签失败')
          return
        }
        case 'stashApplyPick': {
          await loadStashes()
          const picked = await pickOption(
            '恢复某次存储的改动',
            '选择要恢复的存储（恢复后保留记录）',
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          await handleStashApply(Number(picked))
          return
        }
        case 'stashDropPick': {
          await loadStashes()
          const picked = await pickOption(
            '删除某次存储',
            '选择要删除的存储',
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          await handleStashDrop(Number(picked))
          return
        }
        case 'createTag':
          await handleCreateTag()
          return
        case 'deleteTag':
          await handleDeleteTag()
          return
        case 'pushTag':
          await handlePushTag()
          return
      }
    },
    [
      handleRemote,
      promptInput,
      git.stashes,
      git.branches,
      git.branch,
      git.commits,
      git.remoteBranches,
      git.remotes,
      git.tags,
      pickOption,
      confirmAction,
      handleStashApply,
      handleStashPop,
      handleStashDrop,
      handleStashView,
      canWriteStash,
      handleCreateTag,
      handleDeleteTag,
      handlePushTag
    ]
  )

  // ---------- 文件右键菜单 ----------
  // 对齐源 GitChangesPanel.vue 的 9 项完整菜单。三项刻意缺席（依赖缺失）：
  // - 打开文件 (HEAD)：aether 无只读虚拟文档宿主，拿到 HEAD 内容后无处可渲染。
  // - 在文件资源管理器中显示：主进程 IPC 无 shell.showItemInFolder 通道。
  // - 在资源管理器视图中显示：ExplorerView 未暴露 reveal/选中外部文件的入口。
  // 「定位到产生该更改的会话」依赖 wuzu 的 codeChange 会话记录，aether 无此数据，同样不加。
  const fileContextItems = useCallback(
    (file: GitFileChange): ContextMenuItem[] => {
      const items: ContextMenuItem[] = [
        { id: 'open-diff', label: '打开更改', onSelect: () => void handleSelectFile(file) },
        { id: 'open-file', label: '打开文件', onSelect: () => openSourceFile(file.path) }
      ]
      if (file.conflict) {
        // 冲突文件：源提供「采用当前/传入更改」两步解决（resolveConflictText 已有纯函数，
        // 但缺编辑器写回链路），这里仅保留语义明确的标记入口，由 GitChangeRow 行内按钮承载。
      }
      items.push(
        {
          id: 'discard',
          label: '放弃更改',
          danger: true,
          separatorBefore: true,
          onSelect: () => void handleDiscard(file)
        },
        {
          id: 'toggle-stage',
          label: file.staged ? '取消暂存更改' : '暂存更改',
          onSelect: () => void handleToggleStage(file)
        },
        {
          id: 'append-gitignore',
          label: '添加到 .gitignore',
          separatorBefore: true,
          onSelect: () => void handleAppendGitignore(file)
        }
      )
      return items
    },
    [handleSelectFile, openSourceFile, handleDiscard, handleToggleStage, handleAppendGitignore]
  )

  const dirContextItems = useCallback(
    (group: ChangeGroup, dirNode: GitChangeTreeNodeData): ContextMenuItem[] => {
      const count = collectGitChangeTreeFiles(dirNode).length
      const busy = gitBusy || batchBusy || count === 0
      if (group === 'conflict') {
        return [
          {
            id: 'dir-resolve',
            label: `标记为已解决（${count} 个文件）`,
            disabled: busy,
            onSelect: () => void handleDirToggleStage(group, dirNode)
          }
        ]
      }
      return [
        {
          id: 'dir-toggle-stage',
          label: group === 'staged' ? `取消暂存更改（${count} 个文件）` : `暂存更改（${count} 个文件）`,
          disabled: busy,
          onSelect: () => void handleDirToggleStage(group, dirNode)
        },
        {
          id: 'dir-discard',
          label: `放弃更改（${count} 个文件）`,
          danger: true,
          separatorBefore: true,
          disabled: busy,
          onSelect: () => void handleDirDiscard(group, dirNode)
        }
      ]
    },
    [gitBusy, batchBusy, handleDirToggleStage, handleDirDiscard]
  )

  // ---------- 面板点击：点空白清空多选 ----------
  const handlePanelClick = useCallback(
    (event: React.MouseEvent): void => {
      if (selection.size === 0) return
      if ((event.target as HTMLElement | null)?.closest('.git-row, .git-tree__file')) return
      clearSelection()
    },
    [selection.size, clearSelection]
  )

  // ---------- 分组渲染辅助 ----------
  const renderChangeRow = (group: ChangeGroup, file: GitFileChange): JSX.Element => (
    <GitChangeRow
      key={`${group}-${file.path}`}
      file={file}
      active={git.selectedPath === file.path}
      selected={selection.has(rowKey(group, file.path))}
      writeBusy={gitBusy || batchBusy}
      onHunksOpenChange={(open) =>
        setExpandedHunks((previous) => {
          const next = new Set(previous)
          const key = rowKey(group, file.path)
          if (open) next.add(key)
          else next.delete(key)
          return next
        })
      }
      onSelect={(f, e) => handleRowSelect(group, f, e)}
      onOpen={(f) => openSourceFile(f.path)}
      onDiscard={(f) => void handleDiscard(f)}
      onToggleStage={(f) => void handleToggleStage(f)}
      onContextMenu={(f, e) => {
        e.preventDefault()
        setContextMenu({ x: e.clientX, y: e.clientY, file: f })
      }}
    />
  )

  const renderChangeList = (group: ChangeGroup, files: GitFileChange[]): JSX.Element => (
    <GitVirtualList
      items={files}
      itemKey={(file) => rowKey(group, file.path)}
      itemHeight={30}
      retainedKeys={expandedHunks}
      renderItem={(file) => renderChangeRow(group, file)}
    />
  )

  const renderChangeTree = (
    group: ChangeGroup,
    rows: readonly GitChangeTreeFlatRow[]
  ): JSX.Element => (
    <div
      role="tree"
      aria-label={
        group === 'staged'
          ? '暂存的更改目录树'
          : group === 'unstaged'
            ? '更改目录树'
            : '合并更改目录树'
      }
    >
      <GitVirtualList
        items={rows}
        itemKey={(row) => `${group}-tree-${row.key}`}
        itemHeight={FILE_TREE_ROW_HEIGHT}
        renderItem={(row) => (
          <GitChangeTreeRow
            node={row.node}
            depth={row.depth}
            group={group}
            collapsed={row.collapsed}
            active={row.node.file ? git.selectedPath === row.node.file.path : false}
            selected={row.node.file ? selection.has(rowKey(group, row.node.file.path)) : false}
            writeBusy={gitBusy || batchBusy}
            onToggleDir={(dirKey) => toggleTreeDir(group, dirKey)}
            onToggleStageDir={(dirNode) => void handleDirToggleStage(group, dirNode)}
            onDiscardDir={group === 'conflict' ? undefined : (dirNode) => void handleDirDiscard(group, dirNode)}
            onContextMenuDir={(dirNode, e) => {
              e.preventDefault()
              setDirContextMenu({ x: e.clientX, y: e.clientY, group, node: dirNode })
            }}
            onSelect={(f, e) => handleRowSelect(group, f, e)}
            onOpen={(f) => openSourceFile(f.path)}
            onDiscard={(f) => void handleDiscard(f)}
            onToggleStage={(f) => void handleToggleStage(f)}
            onContextMenuFile={(f, e) => {
              e.preventDefault()
              setContextMenu({ x: e.clientX, y: e.clientY, file: f })
            }}
          />
        )}
      />
    </div>
  )

  const renderGroupHeader = (
    title: string,
    count: number | string | JSX.Element,
    expanded: boolean,
    onToggle: () => void,
    actions?: JSX.Element,
    variant?: 'conflict'
  ): JSX.Element => (
    <div
      className={`git-panel__group-head${variant ? ` git-panel__group-head--${variant}` : ''}`}
      role="button"
      tabIndex={0}
      aria-label={title}
      aria-expanded={expanded}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          onToggle()
        }
      }}
    >
      <Icon name="chevron" size={16} className={expanded ? '' : 'is-collapsed'} />
      <span>{title}</span>
      <span className="git-panel__count">{count}</span>
      <span className="git-panel__spacer" />
      {actions}
    </div>
  )

  // ---------- 空态 ----------
  const cloneStage = host.task ? 'idle' : cloneFlow.stage

  /**
   * 「最近打开」列表。点击直接打开该项目（openFolderAt 会重新筑态，Git 随之刷新）；
   * 打开流程若抛错就把这条记录摘掉，避免用户反复点到同一个死项。
   * 当前已打开的项目不列入 —— 它就在上面写着。
   */
  const recentProjects = useMemo(
    () =>
      recentFolders
        .filter((folder) => folder !== workspace.root)
        .map((folder) => ({
          path: folder,
          name: folder.split(/[\\/]/).filter(Boolean).pop() ?? folder
        })),
    [recentFolders, workspace.root]
  )
  const openRecentProject = useCallback((folder: string): void => {
    void openFolderAt(folder).catch(() => forgetRecentFolder(folder))
  }, [])

  let content: JSX.Element | null
  let summary: string
  if (cloneStage !== 'idle') {
    summary = cloneStage === 'picking' ? '请选择克隆目标目录…' : '正在克隆仓库'
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{summary}</div>
        {cloneStage === 'running' ? (
          <div className="git-panel__empty-desc">{cloneFlow.message || '准备克隆…'}</div>
        ) : null}
      </div>
    )
  } else if (host.task && !workspace.root) {
    summary = '任务工作区尚未就绪'
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">任务工作区尚未就绪</div>
      </div>
    )
  } else if (!workspace.root) {
    summary = '未打开目录'
    // 没打开任何目录：空态不能再说「不是 Git 仓库」——用户还没选目录，无从谈起。
    // 这里给的是真正的第一步（打开目录 / 克隆已有仓库）+ 最近打开列表。
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">未打开工作目录</div>
        <div className="git-panel__empty-desc">打开一个目录后即可查看 Git 变更</div>
        <div className="git-panel__empty-actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void executeCommand('aether.workspace.openFolder')}
          >
            打开目录
          </button>
          {!host.task || host.onClone ? (
            <button
              type="button"
              className="btn"
              onClick={() => (host.onClone ? host.onClone() : startCloneFlow())}
            >
              克隆仓库
            </button>
          ) : null}
        </div>

        {recentProjects.length > 0 ? (
          <div className="git-panel__recent">
            <div className="git-panel__recent-title">最近打开</div>
            <div className="git-panel__recent-list">
              {recentProjects.map((project) => (
                <div key={project.path} className="git-panel__recent-row">
                  <button
                    type="button"
                    className="git-panel__recent-item"
                    title={project.path}
                    onClick={() => openRecentProject(project.path)}
                  >
                    <Icon name="explorer" size={16} />
                    <span className="git-panel__recent-name">{project.name}</span>
                  </button>
                  <button
                    type="button"
                    className="git-panel__recent-del"
                    title="从最近打开中移除"
                    aria-label={`从最近打开中移除 ${project.name}`}
                    onClick={() => forgetRecentFolder(project.path)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    )
  } else if (host.unavailableReason && !gitRepoAvailable) {
    summary = '等待引擎就绪'
    content = (
      <div className="git-panel__empty" role="status">
        <Icon name="git" size={24} />
        <span>{host.unavailableReason}</span>
      </div>
    )
  } else if (!git.loaded && !git.errorMessage) {
    summary = '正在扫描 Git 仓库…'
    content = (
      <div className="git-panel__empty" role="status">
        <Spinner size={24} />
        <span>{summary}</span>
        {slowInitialRead ? <span className="git-panel__empty-desc">读取耗时较长，正在等待工作区或 Git 请求结束。</span> : null}
      </div>
    )
  } else if (workspaceUnavailable) {
    summary = '工作区不可用'
    content = (
      <div className="git-panel__empty" role="status">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">工作区目录不可用</div>
        <div className="git-panel__empty-desc">
          当前工作区目录不存在或已被移除，暂时无法读取 Git。请重新选择一个工作区目录。
        </div>
        <div className="git-panel__empty-actions">
          {!host.task ? (
            <button type="button" className="btn btn--primary" onClick={() => void executeCommand('aether.workspace.openFolder')}>
              重新选择工作区
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => void refreshGit(git.cwd)}>
            重试
          </button>
        </div>
      </div>
    )
  } else if (gitNotInstalled) {
    summary = 'Git 不可用'
    content = (
      <div className="git-panel__empty" role="status">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">Git 不可用</div>
        <div className="git-panel__empty-desc">当前环境未找到 Git。请安装 Git 并加入 PATH 后重试。</div>
        <button type="button" className="btn" onClick={() => void refreshGit(git.cwd)}>
          重试
        </button>
      </div>
    )
  } else if (git.errorMessage && !gitRepoAvailable) {
    summary = 'Git 状态读取失败'
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">暂时无法读取 Git 仓库</div>
        {/Resource is busy: workspace session/i.test(git.errorMessage) ? (
          <>
            <div className="git-panel__empty-desc">任务工作区仍被上次操作占用，暂时无法读取 Git。</div>
            <details className="git-panel__empty-desc"><summary>技术详情</summary>{git.errorMessage}</details>
          </>
        ) : <div className="git-panel__empty-desc"><ErrorText message={git.errorMessage} fallback="无法读取 Git 仓库状态。" /></div>}
        <button type="button" className="btn" onClick={() => void refreshGit(git.cwd)}>
          重试
        </button>
      </div>
    )
  } else if (!git.isRepo) {
    summary = '未初始化 Git 仓库'
    content = (
      <div className="git-panel__empty git-panel__init">
        <p>此文件夹没有 Git 仓库。初始化后即可查看和提交更改。</p>
        <button
          type="button"
          className="btn btn--primary"
          disabled={initializing || gitBusy || git.loading}
          aria-busy={initializing}
          onClick={() => void handleInit()}
        >
          {initializing ? '正在初始化…' : '初始化仓库'}
        </button>
      </div>
    )
  } else {
    summary = changeCount > 0 ? `${changeCount} 个变更` : '工作空间干净'
    content = quick ? null : (
      <div className="git-panel__scroll">
        <div className="git-panel__body">
          {/* 合并进行中横幅 */}
          {conflicts.length > 0 ? (
            <div className="git-panel__merge-banner">
              <div className="git-panel__merge-banner-title">
                <Icon name="git" size={16} />
                <span>合并存在 {conflicts.length} 个冲突文件，请逐个解决后提交</span>
              </div>
              {git.mergeMessage ? (
                <div className="git-panel__merge-banner-msg">{git.mergeMessage}</div>
              ) : null}
              <div className="git-panel__merge-banner-actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    const first = conflicts[0]
                    if (!first) return
                    selectGitFile(first.path)
                    openSourceFile(first.path)
                  }}
                >
                  去解决冲突
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={gitBusy}
                  onClick={() => void mergeAbort()}
                >
                  中止合并
                </button>
              </div>
            </div>
          ) : null}

          {/* 合并冲突组 */}
          {conflicts.length > 0 ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                '合并更改',
                conflicts.length,
                conflictExpanded,
                () => setConflictExpanded((v) => !v),
                undefined,
                'conflict'
              )}
              <MotionPresence show={conflictExpanded}>{conflictExpanded ? (
                <div className="git-panel__list">
                  {viewMode === 'list'
                    ? renderChangeList('conflict', conflicts)
                    : renderChangeTree('conflict', conflictTreeRows)}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}

          {/* 暂存区 */}
          {staged.length > 0 ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                '暂存的更改',
                staged.length,
                stagedExpanded,
                () => setStagedExpanded((v) => !v),
                <button
                  type="button"
                  className="git-panel__group-btn"
                  title="全部取消暂存"
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleUnstageAll()
                  }}
                >
                  <Icon name="minimize" size={16} />
                </button>
              )}
              <MotionPresence show={stagedExpanded}>{stagedExpanded ? (
                <div className="git-panel__list">
                  {viewMode === 'list'
                    ? renderChangeList('staged', staged)
                    : renderChangeTree('staged', stagedTreeRows)}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}

          {/* 更改组 */}
          {unstaged.length > 0 ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                '更改',
                unstaged.length,
                unstagedExpanded,
                () => setUnstagedExpanded((v) => !v),
                <>
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title="全部暂存"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleStageAll()
                    }}
                  >
                    <Icon name="plus" size={16} />
                  </button>
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title="放弃全部更改（仅工作区，暂存区保留）"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleDiscardAll()
                    }}
                  >
                    <Icon name="undo" size={16} />
                  </button>
                </>
              )}
              <MotionPresence show={unstagedExpanded}>{unstagedExpanded ? (
                <div className="git-panel__list">
                  {viewMode === 'list'
                    ? renderChangeList('unstaged', unstaged)
                    : renderChangeTree('unstaged', unstagedTreeRows)}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}

          {/* 提交历史 */}
          <section className="git-panel__section git-panel__section--history" data-history-expanded={historyExpanded}>
            <div className="git-panel__history-header">
            {renderGroupHeader(
              '提交历史',
              git.logLoaded ? historyVMs.length : git.logLoading
                ? <span role="status" aria-label="正在加载提交历史"><Spinner size={12} /></span>
                : git.logError ? '!' : '…',
              historyExpanded,
              () => setHistoryExpanded((v) => !v),
              <button
                type="button"
                className="git-panel__group-btn"
                title="刷新历史"
                disabled={git.logLoading}
                onClick={(e) => {
                  e.stopPropagation()
                  void reloadLog(LOG_PAGE_SIZE)
                }}
              >
                <Icon name="restart" size={16} />
              </button>
            )}
            {historyExpanded ? (
                <div className="git-panel__history-filter">
                  <div className="git-panel__history-search">
                    <Icon name="search" size={16} />
                    <input
                      className="ui-input ui-input--compact"
                      type="text"
                      placeholder="搜索提交信息…"
                      value={git.historySearch}
                      onChange={(e) => handleHistoryFilterInput(e.target.value)}
                    />
                    {git.historySearch ? (
                      <button
                        type="button"
                        title="清空搜索"
                        onClick={() => {
                          void setHistoryFilter({ search: '' })
                          handleHistoryFilterChange()
                        }}
                      >
                        <Icon name="close" size={16} />
                      </button>
                    ) : null}
                  </div>
                  <Select
                    value={git.historyAuthor}
                    options={[
                      { value: '', label: '作者' },
                      ...git.historyAuthors.map((a) => ({ value: a, label: a }))
                    ]}
                    onChange={(v) => {
                      void setHistoryFilter({ author: v })
                      handleHistoryFilterChange()
                    }}
                    title="作者"
                    width={180}
                    className="git-panel__filter-select"
                  />
                  <Select
                    value={git.historyRef}
                    options={[
                      { value: '', label: '当前分支' },
                      { value: 'all', label: '全部分支' },
                      ...git.branches.map((b) => ({ value: b, label: b }))
                    ]}
                    onChange={(v) => {
                      void setHistoryFilter({ ref: v })
                      handleHistoryFilterChange()
                    }}
                    title="分支"
                    width={180}
                    className="git-panel__filter-select"
                  />
                  <button
                    type="button"
                    className="git-panel__group-btn git-panel__graph-toggle"
                    title="完整图谱"
                    aria-label="完整图谱"
                    aria-pressed={fullHistoryGraph}
                    onClick={() => { hideCommitHover(); setFullHistoryGraph((value) => !value) }}
                  >
                    <Icon name="graph" size={16} />
                  </button>
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title="清除过滤"
                    onClick={clearAllHistoryFilter}
                  >
                    <Icon name="filter-remove" size={16} />
                  </button>
                </div>
            ) : null}
            </div>
            {git.logError ? (
              <div className="git-panel__history-empty" role="alert">
                <ErrorText message={git.logError} fallback="无法读取提交历史。" />
                <button type="button" className="btn" disabled={git.logLoading} onClick={() => void reloadLog(LOG_PAGE_SIZE)}>
                  重试加载提交历史
                </button>
              </div>
            ) : null}
            <MotionPresence show={historyExpanded}>{historyExpanded ? (
              <div className="git-panel__history">
                {historyVMs.length === 0 ? (
                  <div className="git-panel__history-empty" role={git.logLoading ? 'status' : undefined}>
                    {git.logLoading || !git.logLoaded && !git.logError ? '正在加载提交历史…'
                      : git.logError ? '提交历史暂不可用'
                      : historyFilterActive ? '没有符合条件的提交' : '暂无提交记录'}
                  </div>
                ) : (
                  <div className="git-panel__history-viewport" data-graph-mode={fullHistoryGraph ? 'full' : 'compact'}
                    tabIndex={fullHistoryGraph ? 0 : undefined} aria-label={fullHistoryGraph ? '完整提交图谱，可横向滚动' : undefined}>
                    <div className="git-panel__history-canvas" style={fullHistoryGraph ? { minWidth: fullHistoryGraphWidth + 320 } : undefined}>
                  <GitVirtualList
                    items={historyVMs}
                    itemKey={(vm) => vm.hash}
                    itemHeight={GIT_HISTORY_ROW_HEIGHT}
                    retainedKeys={retainedCommitKeys}
                    renderItem={(vm) => (
                      <div key={vm.hash} className="git-panel__commit-entry"
                        style={fullHistoryGraph ? { width: `max(100cqw, ${gitHistoryGraphWidth(vm.graph, true) + 320}px)` } : undefined}>
                        <div
                          className={`git-panel__commit-row${expandedCommitHash === vm.hash ? ' is-active' : ''}`}
                          style={{ height: GIT_HISTORY_ROW_HEIGHT }}
                          onClick={() => toggleCommitExpand(vm.hash)}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            hideCommitHover()
                            setCommitMenu({ x: e.clientX, y: e.clientY, commit: vm.commit })
                          }}
                          onMouseEnter={(e) => handleCommitHover(vm, e)}
                          onMouseLeave={handleCommitHoverLeave}
                        >
                          <GitHistoryGraph item={vm.graph} width={gitHistoryGraphWidth(vm.graph, fullHistoryGraph)} />
                          <span
                            className={`git-panel__commit-subject${vm.isIncoming ? ' is-incoming' : ''}`}
                          >
                            {vm.commit.subject}
                          </span>
                          <span
                            className={`git-panel__commit-author${
                              vm.isIncoming
                                ? ' is-incoming'
                                : isMyCommit(vm.commit)
                                  ? ' is-mine'
                                  : ''
                            }`}
                          >
                            {!vm.isIncoming && isMyCommit(vm.commit) ? '· ' : ''}
                            {vm.commit.author}
                          </span>
                          {commitRefs(vm.commit).map((ref, ri) => (
                            <span key={ri} className={refBadgeClass(ref)} title={ref.name}>
                              {refBadgeText(ref)}
                            </span>
                          ))}
                          <span
                            className={`git-panel__commit-date${isTodayCommit(vm.commit) ? ' is-today' : ''}`}
                          >
                            {formatCommitDate(vm.commit.date)}
                          </span>
                        </div>
                        <MotionPresence show={expandedCommitHash === vm.hash}>{expandedCommitHash === vm.hash ? (
                          <div className="git-panel__commit-files" style={{ paddingLeft: gitHistoryGraphWidth(vm.graph, fullHistoryGraph) + 16 }}>
                            <GitHistoryGraphContinuation item={vm.graph} width={gitHistoryGraphWidth(vm.graph, fullHistoryGraph)} />
                            {!commitDetails.has(vm.hash) || commitDetails.get(vm.hash)?.loading ? (
                              <div className="git-panel__history-empty" role="status">
                                <Spinner size={14} /> 正在读取提交文件…
                              </div>
                            ) : commitDetails.get(vm.hash)?.error ? (
                              <div className="git-panel__history-empty" role="alert">
                                <ErrorText message={commitDetails.get(vm.hash)?.error ?? ''} fallback="无法读取提交文件。" />
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void loadCommitDetails(vm.hash)}
                                >
                                  重试读取提交文件
                                </button>
                              </div>
                            ) : (vm.commit.fileChanges ?? []).length === 0 ? (
                              <div className="git-panel__history-empty">该提交没有文件变更</div>
                            ) : (
                              <GitCommitFiles
                                files={vm.commit.fileChanges ?? []}
                                viewMode={viewMode}
                                historicalDiff={!!host.onOpenCommitDiff}
                                onOpen={(file) => {
                                  if (host.onOpenCommitDiff) void host.onOpenCommitDiff(file, vm.hash)
                                  else openSourceFile(file.path)
                                }}
                              />
                            )}
                          </div>
                        ) : null}</MotionPresence>
                      </div>
                    )}
                  />
                    </div>
                  </div>
                )}

                {!historyFilterActive && !git.logExhausted && git.commits.length > 0 ? (
                  <div
                    ref={sentinelRef}
                    className="git-panel__load-more"
                    aria-busy={git.logLoadingMore}
                  >
                    {git.logLoadingMore ? (
                      <span className="git-panel__loading-status" role="status">
                        <Spinner size={13} /><span>加载提交记录…</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="git-panel__load-more-button"
                        disabled={git.logLoading}
                        onClick={() => void loadLog(LOG_PAGE_SIZE, true)}
                      >
                        <Icon name={git.logError ? 'restart' : 'chevron-down'} size={13} />
                        {git.logError ? '重试加载更早的提交' : '加载更早的提交'}
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}</MotionPresence>
          </section>

          {/* 存储区 */}
          {git.stashes.length > 0 || stashExpanded ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                '存储',
                git.stashes.length,
                stashExpanded,
                () => setStashExpanded((v) => !v),
                <>
                  {stashSelectionMode ? (
                    <button
                      type="button"
                      className="git-panel__group-btn"
                      title="退出批量管理"
                      onClick={(e) => {
                        e.stopPropagation()
                        setStashSelectionMode(false)
                        setStashSelected(new Set())
                      }}
                    >
                      <Icon name="close" size={16} />
                    </button>
                  ) : git.stashes.length > 1 ? (
                    <button
                      type="button"
                      className="git-panel__group-btn"
                      title="批量删除"
                      onClick={(e) => {
                        e.stopPropagation()
                        setStashSelectionMode(true)
                        setStashSelected(new Set())
                      }}
                    >
                      <Icon name="check" size={16} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title="刷新存储列表"
                    onClick={(e) => {
                      e.stopPropagation()
                      void loadStashes()
                    }}
                  >
                    <Icon name="restart" size={16} />
                  </button>
                </>
              )}
              <MotionPresence show={stashExpanded && stashSelectionMode && git.stashes.length > 0}>{stashExpanded && stashSelectionMode && git.stashes.length > 0 ? (
                <div className="git-panel__stash-batch">
                  <span className="git-panel__spacer" />
                  <span>已选 {stashSelected.size} 条</span>
                  <button
                    type="button"
                    className="btn"
                    disabled={stashSelected.size === 0 || stashWriteBusy}
                    onClick={() => void handleStashDropBatch()}
                  >
                    删除所选
                  </button>
                </div>
              ) : null}</MotionPresence>
              <MotionPresence show={stashExpanded}>{stashExpanded ? (
                <div className="git-panel__list">
                  {git.stashes.length === 0 ? (
                    <div className="git-panel__history-empty">暂无存储记录</div>
                  ) : (
                    git.stashes.map((stash) => (
                      <div
                        key={stash.index}
                        className={`git-panel__stash-row${
                          stashSelectionMode && stashSelected.has(stash.index) ? ' is-active' : ''
                        }`}
                        role="group"
                        aria-label={`存储 ${stash.index}`}
                        onMouseEnter={(e) => handleStashHover(stash, e)}
                        onMouseLeave={handleStashHoverLeave}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          setStashMenu({ x: e.clientX, y: e.clientY, stash })
                        }}
                      >
                        {stashSelectionMode ? (
                          <input
                            type="checkbox"
                            aria-label={`选择存储 ${stash.index}`}
                            checked={stashSelected.has(stash.index)}
                            onChange={() => toggleStashSelect(stash.index)}
                            onClick={(e) => e.stopPropagation()}
                          />
                        ) : null}
                        <button
                          type="button"
                          className="git-panel__stash-open"
                          aria-label={`${stashSelectionMode ? '选择存储' : '查看存储'} ${stash.index}：${stashDisplayMessage(stash.message)}`}
                          aria-pressed={stashSelectionMode ? stashSelected.has(stash.index) : undefined}
                          onClick={() => stashSelectionMode ? toggleStashSelect(stash.index) : handleStashView(stash.index)}
                        >
                          <Icon name="package-variant-closed" size={16} />
                          <span className="git-panel__stash-msg">
                            {stashDisplayMessage(stash.message)}
                          </span>
                          {!stashSelectionMode ? (
                            <span className="git-panel__stash-meta">
                              {stashBranchLabel(stash.message) ? (
                                <span className="git-panel__stash-branch">
                                  {stashBranchLabel(stash.message)}
                                </span>
                              ) : null}
                              <span>{formatStashDate(stash.date)}</span>
                            </span>
                          ) : null}
                        </button>
                        {!stashSelectionMode ? (
                          <span className="git-panel__stash-actions">
                            <button
                              type="button"
                              className="git-row__btn"
                              title="查看详情"
                              onClick={(e) => {
                                e.stopPropagation()
                                handleStashView(stash.index)
                              }}
                            >
                              <Icon name="eye-outline" size={16} />
                            </button>
                            <button
                              type="button"
                              className="git-row__btn"
                              title="恢复改动（保留此存储）"
                              disabled={stashWriteBusy}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleStashApply(stash.index)
                              }}
                            >
                              <Icon name="package-up" size={16} />
                            </button>
                            <button
                              type="button"
                              className="git-row__btn"
                              title="恢复改动并删除此存储"
                              disabled={stashWriteBusy}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleStashPop(stash.index)
                              }}
                            >
                              <Icon name="upload-outline" size={16} />
                            </button>
                            <button
                              type="button"
                              className="git-row__btn"
                              title="删除该存储"
                              disabled={stashWriteBusy}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleStashDrop(stash.index)
                              }}
                            >
                              <Icon name="delete-outline" size={16} />
                            </button>
                          </span>
                        ) : null}
                      </div>
                    ))
                  )}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div ref={panelRootRef} className="git-panel" onClick={handlePanelClick}>
      {/* 顶部工具条 */}
      <div className="git-panel__repository-header">
      <div className="git-panel__toolbar">
        <span className="git-panel__summary">{summary}</span>
        <span className="git-panel__spacer" />

        {gitRepoAvailable ? (
          <>
            {!quick && <button
              type="button"
              className="git-panel__tool-btn"
              title="查看与排序"
              onClick={(e) => {
                e.stopPropagation()
                const rect = e.currentTarget.getBoundingClientRect()
                setViewMenuPos({ x: rect.left, y: rect.bottom + 4 })
                setMoreMenuOpen(false)
                setViewMenuOpen((v) => !v)
              }}
            >
              <Icon name="dots-horizontal" size={16} />
            </button>}
            <button
              type="button"
              className="git-panel__tool-btn"
              title="拉取 (git pull)"
              aria-label="拉取 (git pull)"
              aria-busy={remoteBusy === 'pull'}
              disabled={gitBusy || remoteBusy !== ''}
              onClick={() => void handleRemote('pull')}
            >
              {remoteBusy === 'pull' ? (
                <Spinner size={14} />
              ) : (
                <Icon name="source-pull" size={16} />
              )}
              {git.behind ? (
                <span className="git-panel__badge git-panel__badge--behind">{git.behind}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="git-panel__tool-btn"
              title="推送 (git push)"
              aria-label="推送 (git push)"
              aria-busy={remoteBusy === 'push'}
              disabled={gitBusy || remoteBusy !== ''}
              onClick={() => void handleRemote('push')}
            >
              {remoteBusy === 'push' ? (
                <Spinner size={14} />
              ) : (
                <Icon name="cloud-upload-outline" size={16} />
              )}
              {git.ahead ? (
                <span className="git-panel__badge git-panel__badge--ahead">{git.ahead}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="git-panel__tool-btn"
              title="获取 (git fetch --all)"
              aria-busy={remoteBusy === 'fetch'}
              disabled={gitBusy || remoteBusy !== ''}
              onClick={() => void handleRemote('fetch')}
            >
              {remoteBusy === 'fetch' ? (
                <Spinner size={14} />
              ) : (
                <Icon name="cloud-download-outline" size={16} />
              )}
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="git-panel__tool-btn"
          title="命令日志"
          onClick={() => setOutputOpen(true)}
        >
          <Icon name="terminal" size={16} />
        </button>
        <button
          type="button"
          className="git-panel__tool-btn"
          title="刷新"
          disabled={git.loading || Boolean(host.unavailableReason)}
          aria-busy={git.loading}
          onClick={() => void refreshGit(git.cwd)}
        >
          {git.loading ? <Spinner size={14} /> : <Icon name="restart" size={16} />}
        </button>
        {gitRepoAvailable ? (
          <button
            type="button"
            className="git-panel__tool-btn"
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation()
              const rect = e.currentTarget.getBoundingClientRect()
              setMoreMenuPos({ x: rect.left, y: rect.bottom + 4 })
              setViewMenuOpen(false)
              setMoreMenuOpen((v) => !v)
            }}
          >
            <Icon name="dots-vertical" size={16} />
          </button>
        ) : null}
      </div>
      {gitRepoAvailable ? (
        <div className="git-panel__branch-area" key={git.cwd}>
          <GitBranchBar position="top" />
        </div>
      ) : null}
      </div>

      {/* 仓库导航与提交草稿分开，切换分支不混在提交动作里。 */}
      {gitRepoAvailable ? (
        <div className="git-panel__commit-area" key={git.cwd}>
          <GitCommitBar onMenuActionsChange={(availability, actions) => { setCommitAvailability(availability); setCommitActions(actions) }} />
        </div>
      ) : null}

      {/* 多选批量操作条 */}
      {selection.size >= 2 ? (
        <div className="git-panel__batch-bar">
          <span className="git-panel__spacer">已选 {selection.size} 个文件</span>
          <button
            type="button"
            className="btn"
            disabled={batchBusy || selectedWorktreePaths.length === 0}
            onClick={() => void handleBatchStage()}
          >
            暂存
          </button>
          <button
            type="button"
            className="btn"
            disabled={batchBusy || selectedStagedPaths.length === 0}
            onClick={() => void handleBatchUnstage()}
          >
            取消暂存
          </button>
          <button
            type="button"
            className="btn btn--danger"
            disabled={batchBusy || selectedDiscardablePaths.length === 0}
            onClick={() => void handleBatchDiscard()}
          >
            放弃更改
          </button>
          <button
            type="button"
            className="git-panel__group-btn"
            title="取消选择（Esc）"
            onClick={clearSelection}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      ) : null}

      {/* 错误/通知条：与 GitRepositoryNotice 互斥去重，避免同一条失败消息上下显示两次 */}
      {(() => {
        const repoOpSnapshot = git.repositoryOperation?.getSnapshot() ?? null
        const repoNoticeVisible =
          repoOpSnapshot !== null &&
          repoOpSnapshot.phase !== 'running' &&
          !(repoOpSnapshot.phase === 'succeeded' && !repoOpSnapshot.actionError)
        const inlineErrorText = notice || (git.loaded && !repoNoticeVisible ? git.errorMessage : '')
        const showInlineNotice =
          Boolean(inlineErrorText) &&
          !(
            repoNoticeVisible &&
            repoOpSnapshot?.failure?.error &&
            inlineErrorText === repoOpSnapshot.failure.error
          )
        return showInlineNotice ? (
          <InlineNotice
            className="notice notice--error"
            role="alert"
            onDismiss={() => {
              setNotice('')
              store.clearError()
            }}
          >
            {inlineErrorText}
          </InlineNotice>
        ) : null
      })()}

      {/* 内容区 */}
      <GitRepositoryNotice
        operation={git.repositoryOperation}
        onRefresh={() => refreshGit(git.cwd)}
        onOpenOutput={() => setOutputOpen(true)}
        onDismiss={() => {
          setNotice('')
          store.dismissRepositoryOperation()
        }}
      />
      <GitOutputDialog open={outputOpen} cwd={git.cwd} onClose={() => setOutputOpen(false)} />
      <GitAskpassDialog />
      {onOpenGit ? (
        <div className="git-panel__footer git-quick__footer">
          {changeCount > 0 ? (
            <>
              <span className="git-panel__stat git-panel__stat--add" title="新增行数">+{totalAdditions}</span>
              <span className="git-panel__stat git-panel__stat--del" title="删除行数">-{totalDeletions}</span>
            </>
          ) : null}
          {conflicts.length > 0 && <span className="git-quick__conflicts">{conflicts.length} 个冲突</span>}
          <button type="button" className="git-quick__open" onClick={onOpenGit}>
            打开 Git 标签页 <Icon name="open-in-new" size={14} />
          </button>
        </div>
      ) : <div className="git-panel__content">{content}</div>}

      {/* 底部汇总 */}
      {!quick && changeCount > 0 ? (
        <div className="git-panel__footer">
          <span className="git-panel__stat git-panel__stat--add">+{totalAdditions}</span>
          <span className="git-panel__stat git-panel__stat--del">-{totalDeletions}</span>
        </div>
      ) : null}

      {/* 视图与排序菜单 */}
      {viewMenuOpen ? (
        <ContextMenu
          x={viewMenuPos.x}
          y={viewMenuPos.y}
          onClose={() => setViewMenuOpen(false)}
          items={[
            {
              id: 'view-list',
              label: '以列表形式查看',
              checked: viewMode === 'list',
              onSelect: () => setViewMode('list')
            },
            {
              id: 'view-tree',
              label: '以树形式查看',
              checked: viewMode === 'tree',
              onSelect: () => setViewMode('tree')
            },
            {
              id: 'sort-path',
              label: '按路径排序',
              checked: sortBy === 'path',
              separatorBefore: true,
              onSelect: () => setSortBy('path')
            },
            {
              id: 'sort-status',
              label: '按状态排序',
              checked: sortBy === 'status',
              onSelect: () => setSortBy('status')
            }
          ]}
        />
      ) : null}

      {/* 更多操作菜单：一级分组入口，hover 展开二级 */}
      {moreMenuOpen ? (
        <ContextMenu
          x={moreMenuPos.x}
          y={moreMenuPos.y}
          onClose={() => {
            setMoreMenuOpen(false)
          }}
          items={moreMenuGroups.map((group) => ({
            id: `group-${group.key}`,
            label: group.label,
            onSelect: () => {},
            children: group.items.map((item) => ({
              id: item.action,
              label: item.label,
              separatorBefore: item.separatorBefore,
              disabled: item.disabled || (group.key === 'stash'
                ? item.action !== 'stashView' && stashWriteBusy
                : gitBusy),
              onSelect: () => void handleMenuAction(item.action)
            }))
          }))}
        />
      ) : null}

      {/* 文件右键菜单 */}
      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={fileContextItems(contextMenu.file)}
          onClose={() => setContextMenu(null)}
        />
      ) : null}

      {/* 文件夹右键菜单 */}
      {dirContextMenu ? (
        <ContextMenu
          x={dirContextMenu.x}
          y={dirContextMenu.y}
          items={dirContextItems(dirContextMenu.group, dirContextMenu.node)}
          onClose={() => setDirContextMenu(null)}
        />
      ) : null}

      {/* stash 右键菜单 */}
      {stashMenu ? (
        <ContextMenu
          x={stashMenu.x}
          y={stashMenu.y}
          items={stashContextItems(stashMenu.stash)}
          onClose={() => setStashMenu(null)}
        />
      ) : null}

      {/* 提交右键菜单 */}
      {commitMenu ? (
        <ContextMenu
          x={commitMenu.x}
          y={commitMenu.y}
          onClose={() => setCommitMenu(null)}
          items={[
            {
              id: 'detail',
              label: '查看提交详情',
              onSelect: () => void commitMenuAction('detail')
            },
            {
              id: 'create-branch',
              label: '在此提交上新建分支…',
              disabled: historyWriteBusy,
              onSelect: () => void commitMenuAction('create-branch')
            },
            {
              id: 'copy-hash',
              label: '复制提交哈希',
              onSelect: () => void commitMenuAction('copy-hash')
            },
            {
              id: 'copy-message',
              label: '复制提交信息',
              onSelect: () => void commitMenuAction('copy-message')
            },
            {
              id: 'cherry-pick',
              label: '拣选此提交（cherry-pick）',
              disabled: historyWriteBusy,
              onSelect: () => void commitMenuAction('cherry-pick')
            },
            {
              id: 'revert',
              label: '反转此提交（revert）',
              danger: true,
              disabled: historyWriteBusy,
              onSelect: () => void commitMenuAction('revert')
            }
          ]}
        />
      ) : null}

      {/* 通用输入弹窗 */}
      {promptState ? (
        <PromptDialog
          key={promptState.id}
          className="git-dialog"
          title={promptState.title}
          label={promptState.label}
          initialValue={promptState.initialValue}
          validate={(v) => (promptState.allowEmpty || v ? null : '内容不能为空')}
          onConfirm={(value) => {
            promptState.resolve(value)
          }}
          onClose={() => {
            promptState.resolve(null)
            // PromptDialog closes after awaiting onConfirm; the next step may
            // already have opened a different prompt by that point.
            setPromptState((current) => (current === promptState ? null : current))
          }}
        />
      ) : null}

      {/* 通用选择弹窗 */}
      {pickMotion.present && shownPick ? (
        <GitPickDialog
          key={shownPick.id}
          open={Boolean(pickState)}
          title={shownPick.title}
          description={shownPick.description}
          items={shownPick.options.map((o) => ({
            id: o.value,
            label: o.label,
            hint: o.hint,
            description: o.description,
            icon: o.icon
          }))}
          searchPlaceholder="搜索…"
          onPick={(id) => {
            shownPick.resolve(id)
            setPickState(current => current === shownPick ? null : current)
          }}
          onClose={() => {
            shownPick.resolve(null)
            setPickState(current => current === shownPick ? null : current)
          }}
        />
      ) : null}

      {/* 提交详情弹窗 */}
      {multiPickMotion.present && shownMultiPick ? (
        <GitMultiPickDialog
          key={shownMultiPick.id}
          open={Boolean(multiPickState)}
          title={shownMultiPick.title}
          description={shownMultiPick.description}
          searchLabel="筛选远程仓库"
          searchPlaceholder="搜索远程仓库…"
          items={shownMultiPick.options.map((option) => ({
            id: option.value,
            label: option.label,
            hint: option.hint,
            description: option.description,
            icon: option.icon
          }))}
          onPick={(values) => {
            shownMultiPick.resolve(values)
            setMultiPickState((current) => (current === shownMultiPick ? null : current))
          }}
          onClose={() => {
            shownMultiPick.resolve(null)
            setMultiPickState((current) => (current === shownMultiPick ? null : current))
          }}
        />
      ) : null}
      {pushResultMotion.present && shownPushResult ? (
        <Dialog
          open={Boolean(pushResult)}
          className="git-dialog"
          title={shownPushResult.title}
          onClose={() => setPushResult(null)}
          footer={
            <button type="button" className="btn btn--primary" onClick={() => setPushResult(null)}>
              关闭
            </button>
          }
        >
          {shownPushResult.success ? <pre className="git-push-result">{shownPushResult.detail}</pre>
            : <ErrorText message={shownPushResult.detail} fallback="推送未全部完成，请核对各远程仓库。" />}
        </Dialog>
      ) : null}

      <GitCommitDetailDialog
        open={Boolean(commitDetailHash)}
        hash={commitDetailHash}
        onOpenFileDiff={
          host.onOpenCommitDiff
            ? (file, info) => {
                setCommitDetailHash('')
                void host.onOpenCommitDiff?.(file, info.hash)
              }
            : undefined
        }
        onOpenWorktree={(info) => {
          const file = info.fileChanges[0]
          if (file) {
            setCommitDetailHash('')
            openSourceFile(file.path)
          }
        }}
        onClose={() => setCommitDetailHash('')}
      />

      {/* 提交 hover 卡片 */}
      <GitCommitHoverCard
        commit={commitHover.commit}
        visible={commitHover.visible}
        anchor={commitHover.anchor}
        onKeep={keepCommitHover}
        onLeave={hideCommitHover}
      />

      {/* stash hover 卡片 */}
      <GitStashHoverCard
        stash={stashHover.stash}
        visible={stashHover.visible}
        anchor={stashHover.anchor}
        onKeep={keepStashHover}
        onLeave={hideStashHover}
      />

      {/* 存储详情弹窗 */}
      {stashDetailMotion.present && shownStashDetail ? (
        <Dialog
          open={Boolean(stashDetail)}
          className="git-dialog"
          title={`存储 ${shownStashDetail.index} 详情`}
          onClose={() => setStashDetail(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setStashDetail(null)}>
                关闭
              </button>
              <button
                type="button"
                className="btn"
                disabled={stashWriteBusy}
                onClick={() => {
                  const idx = shownStashDetail.index
                  setStashDetail(null)
                  void handleStashApply(idx)
                }}
              >
                恢复改动（保留存储）
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={stashWriteBusy}
                onClick={() => {
                  const idx = shownStashDetail.index
                  setStashDetail(null)
                  void handleStashPop(idx)
                }}
              >
                恢复改动并删除存储
              </button>
            </>
          }
        >
          <div className="git-panel__stash-detail">
            <div className="git-panel__stash-detail-row">
              <span>当时分支</span>
              <span>{shownStashDetail.branch || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-row">
              <span>说明</span>
              <span>{shownStashDetail.message || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-row">
              <span>存储时间</span>
              <span>{formatStashDate(shownStashDetail.date) || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-row">
              <span>版本哈希</span>
              <span className="git-panel__stash-hash">{shownStashDetail.hash || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-files">
              <span className="git-panel__stash-detail-files-label">
                涉及文件{shownStashDetail.files ? `（${shownStashDetail.files.length}）` : ''}
              </span>
              {shownStashDetail.files === null ? (
                <span className="git-panel__stash-detail-files-empty">加载中…</span>
              ) : shownStashDetail.files.length === 0 ? (
                <span className="git-panel__stash-detail-files-empty">无文件信息</span>
              ) : (
                <ul className="git-panel__stash-detail-files-list">
                  {shownStashDetail.files.map((file) => (
                    <li key={file} className="git-panel__stash-detail-file" title={file}>
                      <FileGlyph name={file} />
                      {file}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </Dialog>
      ) : null}

      {/* 克隆流程 UI */}
      {!host.task ? <GitCloneOverlay /> : null}
    </div>
  )
}
