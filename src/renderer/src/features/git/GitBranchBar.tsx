/**
 * 分支切换栏（当前分支 + ahead/behind 徽标 + 分支切换浮层）
 *
 * 移植自 wuzu-client components/code/GitBranchBar.vue。源组件用 element-plus 的
 * filterable+allow-create el-select；aether 没有等价物，落地为 workbench Popover
 * + 内置搜索框：输入即过滤本地/远程分支，无匹配项时提供「创建新分支」入口
 * （用 PromptDialog 确认名字，与仓库既有新建交互一致）。
 *
 * 功能对齐源组件：
 * - 打开浮层时刷新本地 + 远程分支列表（Popover 的 trigger render-prop 拿到 open，
 *   用 ref 比对前后值实现 visible-change 语义）；
 * - 本地分支当前分支置顶（sortedBranchesOf），行内显示相对时间与最新提交摘要；
 * - 远程分支排除已被本地同名分支跟踪的，检出走 checkout（主进程自动 --track）；
 * - 写操作进行中（busyOperationOf 非空）禁用切换，避免并发抢 index.lock；
 * - 右侧附 fetch/pull/push/sync 菜单（ContextMenu），与源面板工具链一致。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { GitWorktreeInfo } from '@shared/git-types'
import { ErrorText } from '@renderer/ui/ErrorText'
import { getEngineStorageKey, isRemoteEngine } from '@renderer/core/engine/source'
import {
  gitWorktreeAdd,
  gitWorktreeList,
  gitWorktreePrune,
  gitWorktreeRemove
} from '@renderer/core/git/git-client'
import { busyOperationOf, sortedBranchesOf, type GitStoreState } from '@renderer/core/git/git-store'
import { useGitActions, useGitStore } from '@renderer/core/git/git-context'
import { openFolderAt } from '@renderer/core/workspace/workspace-store'
import { rememberSessionWorkspace } from '@renderer/features/workspace/workspace-history'
import { Popover } from '../../ui/Popover'
import { ContextMenu, type ContextMenuItem } from '../../ui/ContextMenu'
import { PromptDialog } from '../../ui/PromptDialog'
import { Icon } from '../../ui/icons'

function basenameOf(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = cleaned.lastIndexOf('/')
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

/** 相对时间（对齐 wuzu timelineFormat.relativeTime；aether 暂无该工具，就地实现） */
function relativeTime(iso: string): string {
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return iso
  const diff = Date.now() - t
  const min = 60_000
  const hour = 60 * min
  const day = 24 * hour
  if (diff < min) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / min)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`
  if (diff < 365 * day) return `${Math.max(1, Math.floor(diff / (30 * day)))} 个月前`
  const d = new Date(t)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

interface BranchRow {
  name: string
  current: boolean
  remote: boolean
  when: string
  detail: string
}

function buildRows(s: GitStoreState): { local: BranchRow[]; remote: BranchRow[] } {
  const local = sortedBranchesOf(s).map((name) => {
    const info = s.branchInfos.find((i) => i.name === name)
    return {
      name,
      current: name === s.branch,
      remote: false,
      when: info?.date ? relativeTime(info.date) : '',
      detail: info?.subject ? `${info.subject}${info.author ? ` · @${info.author}` : ''}` : ''
    }
  })
  const remote = s.remoteBranches
    .filter((name) => !s.branches.includes(name.split('/').slice(1).join('/')))
    .map((name) => {
      const info = s.remoteBranchInfos.find((i) => i.name === name)
      return {
        name,
        current: false,
        remote: true,
        when: info?.date ? relativeTime(info.date) : '',
        detail: info?.subject ? `${info.subject}${info.author ? ` · @${info.author}` : ''}` : ''
      }
    })
  return { local, remote }
}

interface GitBranchBarProps {
  /** 摆放位置：top 向下弹，bottom 向上弹（对齐源组件的 placement 语义） */
  position?: 'top' | 'bottom'
}

export function GitBranchBar({ position = 'bottom' }: GitBranchBarProps): JSX.Element {
  const {
    loadBranches,
    loadRemoteBranches,
    checkout,
    createBranch,
    fetchRemote,
    pull,
    push,
    sync
  } = useGitActions()
  const s = useGitStore()
  const busy = busyOperationOf(s) !== ''
  const [keyword, setKeyword] = useState('')
  const [creating, setCreating] = useState(false)
  const [creatingWorktree, setCreatingWorktree] = useState(false)
  const [worktrees, setWorktrees] = useState<GitWorktreeInfo[]>([])
  const [worktreeBusy, setWorktreeBusy] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [feedback, setFeedback] = useState<string | { error: string }>('')
  /** 上一次 Popover 的 open 值：render-prop 没有 onOpen 回调，靠渲染期比对模拟 visible-change */
  const prevOpenRef = useRef(false)
  const canManageWorktrees = Boolean(s.cwd) && !isRemoteEngine()

  const loadWorktrees = useCallback(async (): Promise<void> => {
    if (!s.cwd || isRemoteEngine()) {
      setWorktrees([])
      return
    }
    const res = await gitWorktreeList(s.cwd)
    if (res.success && res.worktrees) {
      setWorktrees(res.worktrees)
    }
  }, [s.cwd])

  const worktreeByBranch = useMemo(() => {
    const map = new Map<string, GitWorktreeInfo>()
    for (const wt of worktrees) {
      if (wt.branch && !wt.isCurrent && !wt.prunable) map.set(wt.branch, wt)
    }
    return map
  }, [worktrees])

  const hasPrunableWorktrees = useMemo(() => worktrees.some((wt) => wt.prunable), [worktrees])

  const { local, remote } = useMemo(() => buildRows(s), [s])
  const kw = keyword.trim().toLowerCase()
  const match = (r: BranchRow): boolean =>
    !kw || r.name.toLowerCase().includes(kw) || r.detail.toLowerCase().includes(kw)
  const localRows = local.filter(match)
  const remoteRows = remote.filter(match)
  /** 关键字与任何本地分支都不同名时，允许作为新分支名创建 */
  const canCreate = kw.length > 0 && !s.branches.some((b) => b.toLowerCase() === kw)

  const run = async (
    action: () => Promise<{ success: boolean; error?: string }>,
    ok: string
  ): Promise<void> => {
    const res = await action()
    setFeedback(res.success ? ok : { error: res.error || '分支操作失败。' })
  }

  // 操作结果提示只是瞬时反馈，常驻会让人误以为还有事情没完成：几秒后自动消失
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 3000)
    return () => window.clearTimeout(timer)
  }, [feedback])

  const openWorktree = async (wt: GitWorktreeInfo): Promise<void> => {
    if (wt.isCurrent || wt.prunable) return
    rememberSessionWorkspace(getEngineStorageKey(), wt.path)
    await openFolderAt(wt.path)
    setFeedback(`已切换到工作树 ${wt.branch || basenameOf(wt.path)}`)
  }

  const handleRemoveWorktree = async (wt: GitWorktreeInfo): Promise<void> => {
    if (!s.cwd || worktreeBusy) return
    setWorktreeBusy(true)
    try {
      const res = await gitWorktreeRemove(s.cwd, wt.path)
      if (!res.success) {
        setFeedback({ error: res.error || '移除工作树失败。' })
        return
      }
      setFeedback(`已移除工作树 ${wt.branch || basenameOf(wt.path)}`)
      await loadWorktrees()
    } finally {
      setWorktreeBusy(false)
    }
  }

  const handlePruneWorktrees = async (): Promise<void> => {
    if (!s.cwd || worktreeBusy) return
    setWorktreeBusy(true)
    try {
      const res = await gitWorktreePrune(s.cwd)
      if (!res.success) {
        setFeedback({ error: res.error || '清理失效工作树失败。' })
        return
      }
      setFeedback('已清理失效工作树记录')
      await loadWorktrees()
    } finally {
      setWorktreeBusy(false)
    }
  }

  const switchTo = (row: BranchRow): void => {
    if (row.current) return
    if (!row.remote) {
      const linkedWt = worktreeByBranch.get(row.name)
      if (linkedWt) {
        void openWorktree(linkedWt)
        return
      }
    }
    void run(
      () => checkout(row.name),
      row.remote ? `已检出远程分支 ${row.name}` : `已切换到 ${row.name}`
    )
  }

  const menuItems: ContextMenuItem[] = [
    {
      id: 'fetch',
      label: '获取（fetch）',
      disabled: busy,
      onSelect: () => void run(fetchRemote, '已获取远程更新')
    },
    {
      id: 'pull',
      label: '拉取（pull）',
      disabled: busy || !s.upstream,
      onSelect: () => void run(pull, '拉取完成')
    },
    {
      id: 'push',
      label: s.upstream ? '推送（push）' : '发布分支到 origin',
      disabled: busy,
      onSelect: () => void run(push, '推送完成')
    },
    {
      id: 'sync',
      label: '同步（先拉取再推送）',
      disabled: busy || !s.upstream,
      onSelect: () => void run(sync, '同步完成')
    }
  ]

  const renderOption = (row: BranchRow): JSX.Element => {
    const linkedWt = !row.remote ? worktreeByBranch.get(row.name) : undefined
    return (
      <button
        key={`${row.remote ? 'r' : 'l'}:${row.name}`}
        type="button"
        className={`git-branchbar__option${row.current ? ' is-current' : ''}`}
        title={linkedWt ? `分支已在并行工作树检出：${linkedWt.path}（点击直接切换）` : undefined}
        onClick={() => switchTo(row)}
      >
        <span className="git-branchbar__option-row">
          <Icon name={row.current ? 'check' : 'git'} size={16} />
          <span className="git-branchbar__option-name">{row.name}</span>
          {linkedWt ? <span className="git-branchbar__option-tag">工作树</span> : null}
          {row.when ? <span className="git-branchbar__option-time">{row.when}</span> : null}
        </span>
        {row.detail ? <span className="git-branchbar__option-detail">{row.detail}</span> : null}
      </button>
    )
  }

  return (
    <div
      className={`git-branchbar git-branchbar--${position}`}
      title={s.upstream ? `上游：${s.upstream}` : '切换 / 新建分支'}
    >
      <Popover
        className="git-branchbar__selector"
        placement={position === 'top' ? 'down' : 'up'}
        align="start"
        width={320}
        flush
        label="切换或新建分支"
        disabled={busy}
        trigger={({ open }) => {
          if (open !== prevOpenRef.current) {
            prevOpenRef.current = open
            if (open) {
              setKeyword('')
              setFeedback('')
              void loadBranches()
              void loadRemoteBranches()
              void loadWorktrees()
            }
          }
          return (
            <button type="button" className="git-branchbar__trigger" disabled={busy} aria-haspopup="dialog" aria-expanded={open} aria-label={`切换或新建分支：${s.branch || '未选择分支'}`}>
              <span className="git-branchbar__icon"><Icon name="git" size={16} /></span>
              <span className="git-branchbar__name">{s.branch || '选择分支'}</span>
              {s.upstream && ((s.ahead ?? 0) > 0 || (s.behind ?? 0) > 0) ? (
                <span className="git-branchbar__badge">
                  {s.behind ? `${s.behind}↓` : ''}
                  {s.ahead ? `${s.ahead}↑` : ''}
                </span>
              ) : null}
              <Icon name="chevron" size={16} />
            </button>
          )
        }}
      >
        <div className="git-branchbar__panel">
          <input
            className="git-branchbar__search ui-input ui-input--compact"
            value={keyword}
            placeholder="筛选分支，或输入新分支名"
            onChange={(event) => setKeyword(event.target.value)}
          />
          <div className="git-branchbar__list">
            {localRows.map(renderOption)}
            {remoteRows.length > 0 ? <div className="git-branchbar__group">远程分支</div> : null}
            {remoteRows.map(renderOption)}
            {localRows.length === 0 && remoteRows.length === 0 && !canCreate ? (
              <div className="git-branchbar__empty">无匹配分支</div>
            ) : null}
            {canCreate ? (
              <button
                type="button"
                className="git-branchbar__option git-branchbar__create"
                onClick={() => setCreating(true)}
              >
                <span className="git-branchbar__option-row">
                  <Icon name="plus" size={16} />
                  <span className="git-branchbar__option-name">创建新分支「{keyword.trim()}」</span>
                </span>
              </button>
            ) : null}
            {canManageWorktrees ? (
              <>
                <div className="git-branchbar__group git-branchbar__group--row">
                  <span>并行工作树</span>
                  <span className="git-branchbar__group-actions">
                    {hasPrunableWorktrees ? (
                      <button
                        type="button"
                        className="git-branchbar__mini-btn"
                        disabled={busy || worktreeBusy}
                        onClick={() => void handlePruneWorktrees()}
                      >
                        清理失效
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="git-branchbar__mini-btn"
                      disabled={busy || worktreeBusy}
                      onClick={() => setCreatingWorktree(true)}
                    >
                      + 新建
                    </button>
                  </span>
                </div>
                {worktrees.map((wt) => {
                  const title = wt.branch || (wt.detached ? `分离头指针 ${wt.head.slice(0, 7)}` : basenameOf(wt.path))
                  const canRemove = !wt.isMain && !wt.isCurrent && !wt.locked
                  return (
                    <div
                      key={wt.path}
                      className={`git-branchbar__worktree${wt.isCurrent ? ' is-current' : ''}`}
                    >
                      <button
                        type="button"
                        className="git-branchbar__option git-branchbar__worktree-btn"
                        disabled={wt.isCurrent || wt.prunable}
                        title={wt.path}
                        onClick={() => void openWorktree(wt)}
                      >
                        <span className="git-branchbar__option-row">
                          <Icon name={wt.isCurrent ? 'check' : 'git'} size={15} />
                          <span className="git-branchbar__option-name">{title}</span>
                          {wt.isMain ? <span className="git-branchbar__option-tag">主仓</span> : null}
                          {wt.locked ? <span className="git-branchbar__option-tag">锁定</span> : null}
                          {wt.prunable ? <span className="git-branchbar__option-tag">失效</span> : null}
                        </span>
                        <span className="git-branchbar__option-detail">{basenameOf(wt.path)}</span>
                      </button>
                      {canRemove ? (
                        <button
                          type="button"
                          className="git-branchbar__worktree-remove"
                          disabled={busy || worktreeBusy}
                          title={`移除工作树 ${wt.path}`}
                          onClick={() => void handleRemoveWorktree(wt)}
                        >
                          移除
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </>
            ) : null}
          </div>
        </div>
      </Popover>

      <button
        type="button"
        className="git-branchbar__menu-btn"
        disabled={busy}
        title="分支操作：获取、拉取、推送与同步"
        aria-label="分支远程操作"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect()
          setMenu({ x: rect.left, y: rect.bottom + 4 })
        }}
      >
        <Icon name="dots-horizontal" size={16} />
      </button>

      {feedback ? <div className="git-branchbar__feedback">
        {typeof feedback === 'string' ? feedback : <ErrorText message={feedback.error} fallback="分支操作失败。" />}
      </div> : null}

      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />
      ) : null}

      {creating ? (
        <PromptDialog
          title="新建分支"
          className="git-dialog"
          width={480}
          label="分支名"
          initialValue={keyword.trim()}
          confirmLabel="创建并切换"
          onConfirm={async (name) => {
            const res = await createBranch(name)
            if (!res.success) throw new Error(res.error ?? '创建分支失败')
            setFeedback(`已创建并切换到 ${name}`)
          }}
          onClose={() => setCreating(false)}
        />
      ) : null}

      {creatingWorktree ? (
        <PromptDialog
          title="新建并行工作树"
          className="git-dialog"
          width={480}
          label="新分支名（将在兄弟 .worktrees/ 目录创建独立工作树并自动切换）"
          initialValue={keyword.trim()}
          confirmLabel="创建并切换"
          onConfirm={async (name) => {
            const trimmed = name.trim()
            if (!trimmed) throw new Error('请输入新分支名称')
            const res = await gitWorktreeAdd(s.cwd, { branch: trimmed, createBranch: true })
            if (!res.success || !res.path) throw new Error(res.error ?? '创建并行工作树失败')
            rememberSessionWorkspace(getEngineStorageKey(), res.path)
            await openFolderAt(res.path)
            setFeedback(`已创建并切换到工作树 ${trimmed}`)
          }}
          onClose={() => setCreatingWorktree(false)}
        />
      ) : null}
    </div>
  )
}
