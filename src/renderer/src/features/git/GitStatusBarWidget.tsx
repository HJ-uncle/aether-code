/**
 * 状态栏 Git 小组件（对齐 VS Code 左下角分支切换 + 同步/发布双按钮体验，按需求置于状态栏最右侧）。
 *
 * 与任务 Git 面板复用同一个 sessionGitStoreFor 实例和 live-sync 调度器：
 * - 即使右侧未打开 Git 面板，也能实时展示当前分支、变更标记（* / + / !）与 ahead/behind（↓ / ↑）；
 * - 分支按钮向上右对齐弹出 Popover，支持筛选本地/远程分支、快速切换以及直接新建分支；
 * - 同步按钮在有上游时一键同步（分叉时弹出策略对话框），无上游且有远程时一键发布分支；
 * - 任一 Git 写操作进行中禁用按钮并呈现加载旋转态，避免并发争抢 index.lock。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import {
  getEngineSource,
  isEngineReady,
  subscribeEngineReadiness,
  subscribeEngineSource
} from '@renderer/core/engine/source'
import { sortedBranchesOf, type GitStoreState } from '@renderer/core/git/git-store'
import {
  bindSessionGitStore,
  retainSessionGitStore,
  sessionGitStoreFor
} from '@renderer/core/git/session-git-store'
import { wireGitStoreLiveSync } from '@renderer/core/git/store-live-sync'
import {
  getWorkGitRepository,
  gitRepositoryKey,
  subscribeWorkGitRepository
} from '@renderer/core/git/work-repository-selection'
import { runGitRemoteAction } from '@renderer/core/git/git-remote-actions'
import { chooseMergeStrategy } from '@renderer/core/git/git-merge-strategy'
import { GitProvider } from '@renderer/core/git/git-context'
import { executeCommand } from '@renderer/core/platform/commands'
import { GitChangesPanel } from './GitChangesPanel'
import { toast } from '@renderer/core/toast'
import { useExtensionContext } from '@renderer/features/extensions'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { pickDivergedStrategy } from './DivergedStrategyDialog'
import { buildGitStatusBarViewModel } from './git-status-bar-model'
import { sessionMatchesGitWorkspace } from './git-workspace-session'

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

function buildBranchRows(s: GitStoreState): { local: BranchRow[]; remote: BranchRow[] } {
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

export function GitStatusBarWidget(): JSX.Element | null {
  const context = useExtensionContext()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const engineReady = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const sessionId = context.sessionId ?? ''
  const cwd = context.workspacePath ?? ''
  const repositoryPath = useSyncExternalStore(
    subscribeWorkGitRepository,
    () => getWorkGitRepository(sessionId, cwd)
  )

  if (!sessionId || !cwd || !engineReady) return null

  const repoKey = gitRepositoryKey(cwd, repositoryPath, sessionId)

  return (
    <SessionGitStatusBarWidget
      key={JSON.stringify([source, repoKey])}
      source={source}
      sessionId={sessionId}
      cwd={cwd}
      repositoryPath={repositoryPath}
      repoKey={repoKey}
    />
  )
}

function SessionGitStatusBarWidget({
  source,
  sessionId,
  cwd,
  repositoryPath,
  repoKey
}: {
  source: number
  sessionId: string
  cwd: string
  repositoryPath: string
  repoKey: string
}): JSX.Element | null {
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const store = useMemo(
    () => sessionGitStoreFor(source, sessionId, cwd, repositoryPath),
    [source, sessionId, cwd, repositoryPath]
  )
  const state = store.useGitStore()
  const [actionsOpen, setActionsOpen] = useState(false)
  const [branchOpen, setBranchOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [sshPrompt, setSshPrompt] = useState<{
    resolve: (passphrase: string | null) => void
  } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const probedRemotesRef = useRef('')

  useEffect(() => retainSessionGitStore(store), [store])
  useEffect(() => bindSessionGitStore(store, sessionId), [store, sessionId])

  useEffect(() => {
    return wireGitStoreLiveSync({
      store,
      target: () => JSON.stringify([source, repoKey]),
      cwd: () => cwd || null,
      eligible: () => Boolean(cwd && isEngineReady()),
      sessionId: () => sessionIdRef.current,
      matchesSession: (id) => sessionMatchesGitWorkspace(id, sessionIdRef.current, cwd),
      profile: 'general',
      initialDelayMs: 400
    })
  }, [store, source, repoKey, cwd])

  // 本地分支未绑定上游时，按仓库按需探测一次远程列表，以决定是否显示「发布分支」按钮
  useEffect(() => {
    if (!state.isRepo || state.upstream || !state.branch || state.remotes.length > 0) return
    const key = `${state.cwd}:${state.branch}`
    if (probedRemotesRef.current === key) return
    probedRemotesRef.current = key
    void store.loadRemotes()
  }, [store, state.isRepo, state.upstream, state.branch, state.remotes.length, state.cwd])

  useEffect(() => {
    if (!branchOpen) return
    void store.loadBranches()
    void store.loadRemoteBranches()
    const frame = window.requestAnimationFrame(() => searchInputRef.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [branchOpen, store])

  const view = useMemo(() => buildGitStatusBarViewModel(state), [state])
  const { local, remote } = useMemo(() => buildBranchRows(state), [state])

  if (!view.visible) return null

  const kw = keyword.trim().toLowerCase()
  const match = (r: BranchRow): boolean =>
    !kw || r.name.toLowerCase().includes(kw) || r.detail.toLowerCase().includes(kw)
  const localRows = local.filter(match)
  const remoteRows = remote.filter(match)
  const exactExists =
    kw.length > 0 && state.branches.some((branch) => branch.toLowerCase() === kw)
  const canCreateInline = kw.length > 0 && !exactExists

  const handleCheckout = async (row: BranchRow): Promise<void> => {
    if (view.busy) return
    setBranchOpen(false)
    if (row.current) return
    const res = await store.checkout(row.name)
    if (res.success) {
      toast.success(row.remote ? `已检出远程分支 ${row.name}` : `已切换到分支 ${row.name}`)
    } else {
      toast.error(res.error ?? '切换分支失败')
    }
  }

  const handleCreateBranch = async (rawName: string): Promise<void> => {
    const name = rawName.trim()
    if (!name || view.busy) return
    setBranchOpen(false)
    setCreateDialogOpen(false)
    setKeyword('')
    const res = await store.createBranch(name)
    if (res.success) {
      toast.success(`已创建并切换到分支 ${name}`)
    } else {
      toast.error(res.error ?? '创建分支失败')
    }
  }

  const handleSyncAction = async (): Promise<void> => {
    if (view.sync.disabled) return
    const action = view.sync.mode === 'publish' ? 'publish' : 'sync'
    const remoteStore = {
      get cwd() { return store.getGitState().cwd },
      get branch() { return store.getGitState().branch },
      get upstream() { return store.getGitState().upstream },
      sync: store.sync,
      pull: store.pull,
      pullRebase: store.pullRebase,
      push: store.push,
      publishBranch: store.publishBranch,
      fetchRemote: store.fetchRemote,
      pullMerge: store.pullMerge,
      pullRebaseWithChoice: store.pullRebaseWithChoice,
      addSshKey: store.addSshKey
    }
    const res = await runGitRemoteAction(remoteStore, action, {
      requestSshPassphrase: () =>
        new Promise<string | null>((resolve) => setSshPrompt({ resolve })),
      choosePullStrategy: () =>
        chooseMergeStrategy(store, (info) => pickDivergedStrategy(info.detail))
    })
    if (!res) return
    if (res.success) {
      toast.success(action === 'publish' ? `已发布分支 ${view.branch.branchName}` : '已同步远程更改')
    } else {
      toast.error(res.error ?? (action === 'publish' ? '发布分支失败' : '同步更改失败'))
    }
  }

  return (
    <>
      <div className="status-bar__git" data-testid="status-bar-git" aria-label="Git 状态与操作">
        <Popover
          placement="up"
          align="end"
          width={296}
          flush
          label="切换或新建 Git 分支"
          open={branchOpen}
          disabled={view.branch.disabled}
          onOpenChange={(next) => {
            setBranchOpen(next)
            if (!next) setKeyword('')
          }}
          trigger={({ open }) => (
            <button
              type="button"
              className={`status-bar__item status-bar__git-branch${open ? ' is-open' : ''}`}
              data-testid="status-bar-git-branch"
              title={view.branch.tooltip}
              aria-label={`Git 分支 ${view.branch.label}`}
              aria-busy={view.branch.spinning || undefined}
              disabled={view.branch.disabled}
            >
              <span
                className={`status-bar__git-icon${view.branch.spinning ? ' is-spinning' : ''}`}
                aria-hidden="true"
              >
                <Icon name={view.branch.spinning ? 'sync' : 'source-branch'} size={13} />
              </span>
              <span className="status-bar__git-branch-name">{view.branch.label}</span>
            </button>
          )}
        >
          <div className="git-branchbar__panel status-bar__git-popover" data-testid="status-bar-git-popover">
            <div className="git-branchbar__search">
              <input
                ref={searchInputRef}
                className="git-input"
                type="text"
                value={keyword}
                placeholder="筛选分支或输入新分支名…"
                aria-label="筛选或新建分支"
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canCreateInline) {
                    e.preventDefault()
                    void handleCreateBranch(keyword)
                  }
                }}
              />
            </div>

            <div className="git-branchbar__list">
              <button
                type="button"
                className="git-branchbar__option git-branchbar__create"
                data-testid="status-bar-git-create-branch"
                disabled={view.busy}
                onClick={() => {
                  if (canCreateInline) {
                    void handleCreateBranch(keyword)
                  } else {
                    setBranchOpen(false)
                    setCreateDialogOpen(true)
                  }
                }}
              >
                <span className="git-branchbar__option-row">
                  <Icon name="plus" size={14} />
                  <span>
                    {canCreateInline
                      ? `基于当前分支创建 “${keyword.trim()}”`
                      : '创建新分支…'}
                  </span>
                </span>
              </button>

              {localRows.length > 0 ? (
                <>
                  <div className="git-branchbar__group">本地分支</div>
                  {localRows.map((row) => (
                    <button
                      key={`local:${row.name}`}
                      type="button"
                      className={`git-branchbar__option${row.current ? ' is-current' : ''}`}
                      disabled={view.busy}
                      onClick={() => void handleCheckout(row)}
                    >
                      <span className="git-branchbar__option-row">
                        <Icon name={row.current ? 'check' : 'source-branch'} size={14} />
                        <span className="git-branchbar__option-name">{row.name}</span>
                        {row.when ? <span className="git-branchbar__option-time">{row.when}</span> : null}
                      </span>
                      {row.detail ? (
                        <span className="git-branchbar__option-detail">{row.detail}</span>
                      ) : null}
                    </button>
                  ))}
                </>
              ) : null}

              {remoteRows.length > 0 ? (
                <>
                  <div className="git-branchbar__group">远程分支</div>
                  {remoteRows.map((row) => (
                    <button
                      key={`remote:${row.name}`}
                      type="button"
                      className="git-branchbar__option"
                      disabled={view.busy}
                      onClick={() => void handleCheckout(row)}
                    >
                      <span className="git-branchbar__option-row">
                        <Icon name="cloud-download-outline" size={14} />
                        <span className="git-branchbar__option-name">{row.name}</span>
                        {row.when ? <span className="git-branchbar__option-time">{row.when}</span> : null}
                      </span>
                      {row.detail ? (
                        <span className="git-branchbar__option-detail">{row.detail}</span>
                      ) : null}
                    </button>
                  ))}
                </>
              ) : null}

              {localRows.length === 0 && remoteRows.length === 0 ? (
                <div className="git-branchbar__empty">无匹配分支</div>
              ) : null}
            </div>
          </div>
        </Popover>

        {view.sync.visible ? (
          <button
            type="button"
            className="status-bar__item status-bar__git-sync"
            data-testid="status-bar-git-sync"
            data-sync-mode={view.sync.mode}
            title={view.sync.tooltip}
            aria-label={view.sync.ariaLabel}
            aria-busy={view.sync.spinning || undefined}
            disabled={view.sync.disabled}
            onClick={() => void handleSyncAction()}
          >
            <span
              className={`status-bar__git-icon${view.sync.spinning ? ' is-spinning' : ''}`}
              aria-hidden="true"
            >
              <Icon name={view.sync.icon} size={13} />
            </span>
            {view.sync.label ? (
              <span className="status-bar__git-counts">{view.sync.label}</span>
            ) : null}
          </button>
        ) : null}
        <Popover
          placement="up"
          align="end"
          width={340}
          flush
          panelClassName="git-quick"
          label="Git 快捷操作"
          open={actionsOpen}
          onOpenChange={setActionsOpen}
          trigger={({ open }) => (
            <button
              type="button"
              className="status-bar__item status-bar__git-actions"
              data-testid="status-bar-git-actions"
              title={view.actions.tooltip}
              aria-label={view.actions.ariaLabel}
              aria-haspopup="dialog"
              aria-expanded={open}
            >
              <Icon name={open ? 'chevron-down' : 'chevron-up'} size={16} />
              {view.actions.badgeLabel ? (
                <span
                  className={`status-bar__git-changes${view.actions.conflictCount > 0 ? ' is-conflict' : ''}`}
                  data-testid="status-bar-git-changes"
                  aria-hidden="true"
                >
                  {view.actions.badgeLabel}
                </span>
              ) : null}
            </button>
          )}
        >
          <GitProvider store={store} host={{ task: true, cwd: state.cwd }}>
            <GitChangesPanel onOpenGit={() => {
              setActionsOpen(false)
              void executeCommand('aether.git.open')
            }} />
          </GitProvider>
        </Popover>
      </div>

      {createDialogOpen ? (
        <PromptDialog
          title="新建分支"
          label={`基于当前分支 “${view.branch.branchName}” 创建新分支并切换`}
          initialValue={keyword.trim()}
          confirmLabel="创建并切换"
          validate={(value) => {
            const trimmed = value.trim()
            if (!trimmed) return '分支名不能为空'
            if (/\s/.test(trimmed)) return '分支名不能包含空白字符'
            if (state.branches.some((b) => b.toLowerCase() === trimmed.toLowerCase())) {
              return `本地已存在分支 “${trimmed}”`
            }
            return null
          }}
          onConfirm={(name) => void handleCreateBranch(name)}
          onClose={() => setCreateDialogOpen(false)}
        />
      ) : null}

      {sshPrompt ? (
        <PromptDialog
          title="输入 SSH 密钥口令"
          label="当前远程操作需要解锁 SSH 私钥"
          inputType="password"
          confirmLabel="继续"
          validate={(value) => (value ? null : '口令不能为空')}
          onConfirm={(passphrase) => {
            const { resolve } = sshPrompt
            setSshPrompt(null)
            resolve(passphrase)
          }}
          onClose={() => {
            const { resolve } = sshPrompt
            setSshPrompt(null)
            resolve(null)
          }}
        />
      ) : null}
    </>
  )
}
