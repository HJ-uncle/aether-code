import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import {
  getEngineSource,
  isEngineReady,
  subscribeEngineReadiness,
  subscribeEngineSource
} from '@renderer/core/engine/source'
import {
  bindSessionGitStore,
  retainSessionGitStore,
  sessionGitStoreFor
} from '@renderer/core/git/session-git-store'
import {
  getWorkGitRepository,
  gitRepositoryKey,
  isSharedGitWorkspace,
  normalizeGitWorkspaceKey,
  setWorkGitRepository,
  subscribeWorkGitRepository
} from '@renderer/core/git/work-repository-selection'
import { wireGitStoreLiveSync } from '@renderer/core/git/store-live-sync'
import { GitProvider } from '@renderer/core/git/git-context'
import { PreviewSplit } from '@renderer/ui/PreviewSplit'
import { GitChangesPanel } from '@renderer/features/git/GitChangesPanel'
import { Icon } from '@renderer/ui/icons'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { gitFilePath } from '@renderer/core/git/git-target'
import { publishGitActivity } from '@renderer/core/git/git-activity'
import { changeCountOf, totalAdditionsOf, totalDeletionsOf } from '@renderer/core/git/git-store'
import type { GitBranchCompareFile, GitBranchCompareResult, GitCommitFileChange } from '@shared/git-types'
import { isRemoteEngine } from '@renderer/core/engine/source'
import {
  dispatchComposerQuote,
  formatReviewCommentsForAi,
  pickDefaultBaseBranch,
  type GitReviewComment
} from './git-review'
import { Spinner } from '@renderer/ui/ui-primitives'
import { sessionMatchesGitWorkspace } from './git-workspace-session'
import './git-panel.css'

const GitDiff = lazy(() => import('./GitDiff').then(m => ({ default: m.GitDiff })))

export interface GitPanelProps {
  cwd: string | null | undefined
  sessionId?: string | null
  active?: boolean
  workspaceRunId?: string | null
  onOpenFile?: (path: string) => void
  onOpenDiff?: (path: string, staged: boolean) => void
}

/** Work and Code share the full Git UI; only ownership and file navigation differ. */
export function GitPanel(props: GitPanelProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  if (!props.sessionId)
    return (
      <div className="work-git-panel work-git-panel--empty">
        <Icon name="git" size={24} />
        <strong>任务工作区尚未就绪</strong>
        <span>任务建立后即可管理它的独立工作区或项目目录。</span>
      </div>
    )
  const workspaceCwd = props.cwd || ''
  const panelKey = isSharedGitWorkspace(workspaceCwd)
    ? JSON.stringify([source, normalizeGitWorkspaceKey(workspaceCwd)])
    : JSON.stringify([source, props.sessionId, workspaceCwd])
  return (
    <TaskGitPanel
      key={panelKey}
      {...props}
      source={source}
      sessionId={props.sessionId}
    />
  )
}

function TaskGitPanel({
  cwd,
  sessionId,
  source,
  active = true,
  onOpenFile,
  onOpenDiff
}: GitPanelProps & { sessionId: string; source: number }): JSX.Element {
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const engineReady = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const workspaceCwd = cwd || ''
  const repositoryPath = useSyncExternalStore(
    subscribeWorkGitRepository,
    () => getWorkGitRepository(sessionId, workspaceCwd)
  )
  const [cloneOpen, setCloneOpen] = useState(false)
  const repoKey = gitRepositoryKey(workspaceCwd, repositoryPath, sessionId)
  const store = useMemo(
    () => sessionGitStoreFor(source, sessionId, cwd || '', repositoryPath),
    [source, sessionId, cwd, repositoryPath]
  )
  const selectedCwd = repositoryPath ? `${cwd || '.'}/${repositoryPath}` : cwd || '.'
  const git = store.useGitStore()
  useEffect(() => {
    const repository = git.repositoryOperation?.getSnapshot()
    const busy = git.loading || git.committing || Boolean(git.operation) || git.incomingLoading || git.logLoading || git.timelineLoading || repository?.phase === 'running'
    const changes = changeCountOf(git)
    if (!busy && changes === 0) {
      publishGitActivity(sessionIdRef.current, null, workspaceCwd)
      return
    }
    const additions = totalAdditionsOf(git)
    const deletions = totalDeletionsOf(git)
    const label = changes > 0 ? `Git · ${changes} 个变更` : repository?.label || git.operation || (git.committing ? '提交更改' : '刷新仓库状态')
    const detail = git.branch ? `当前分支 ${git.branch}` : selectedCwd
    const statusLabel = changes > 0 ? `+${additions.toLocaleString()}  -${deletions.toLocaleString()}` : '进行中'
    publishGitActivity(sessionIdRef.current, { label, detail, statusLabel, updatedAt: Date.now() }, workspaceCwd)
    return () => publishGitActivity(sessionIdRef.current, null, workspaceCwd)
  }, [workspaceCwd, selectedCwd, git.files, git.loading, git.committing, git.operation, git.incomingLoading, git.logLoading, git.timelineLoading, git.repositoryOperation, git.branch])
  const [comparison, setComparison] = useState<{
    path: string
    staged: boolean
    commit?: { hash: string; file: GitCommitFileChange }
    branchCompare?: { baseRef: string; mergeBase: string; file: GitBranchCompareFile }
  } | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [reviewBaseRef, setReviewBaseRef] = useState('')
  const [reviewResult, setReviewResult] = useState<GitBranchCompareResult | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewError, setReviewError] = useState('')
  const [reviewComments, setReviewComments] = useState<GitReviewComment[]>([])
  const [reviewToast, setReviewToast] = useState('')
  const canBranchReview = !isRemoteEngine() && git.isRepo && Boolean(git.branch)
  const compareCandidates = useMemo(() => {
    const merged = [...new Set([...git.branches, ...git.remoteBranches])]
    return merged.filter((name) => name && name !== git.branch)
  }, [git.branches, git.remoteBranches, git.branch])

  useEffect(() => {
    if (!reviewToast) return
    const timer = window.setTimeout(() => setReviewToast(''), 2400)
    return () => window.clearTimeout(timer)
  }, [reviewToast])

  useEffect(() => {
    if (!reviewOpen || !canBranchReview) return
    if (git.branches.length === 0) void store.loadBranches()
  }, [reviewOpen, canBranchReview, git.branches.length, store])

  useEffect(() => {
    if (!reviewOpen || !canBranchReview) return
    if (!reviewBaseRef || reviewBaseRef === git.branch) {
      const next = pickDefaultBaseBranch(git.branch, git.branches, git.remoteBranches)
      if (next) setReviewBaseRef(next)
    }
  }, [reviewOpen, canBranchReview, reviewBaseRef, git.branch, git.branches, git.remoteBranches])

  useEffect(() => {
    if (!reviewOpen || !canBranchReview || !reviewBaseRef) return
    let activeLoad = true
    setReviewLoading(true)
    setReviewError('')
    void store
      .readClient((client) => client.gitCompareBranch(reviewBaseRef))
      .then((res) => {
        if (!activeLoad) return
        if (!res.success) {
          setReviewResult(null)
          setReviewError(res.error || '读取分支对比失败')
          return
        }
        setReviewResult(res)
      })
      .catch((reason) => {
        if (activeLoad) {
          setReviewResult(null)
          setReviewError(reason instanceof Error ? reason.message : String(reason))
        }
      })
      .finally(() => {
        if (activeLoad) setReviewLoading(false)
      })
    return () => {
      activeLoad = false
    }
  }, [reviewOpen, canBranchReview, reviewBaseRef, store, git.branch])

  const sendAllReviewComments = (): void => {
    if (reviewComments.length === 0) return
    const formatted = formatReviewCommentsForAi(reviewComments, {
      branch: git.branch || undefined,
      baseRef: reviewOpen && reviewBaseRef ? reviewBaseRef : undefined
    })
    if (dispatchComposerQuote(formatted)) {
      setReviewComments([])
      setReviewToast(`已将 ${reviewComments.length} 条审阅意见发送到对话输入框`)
    }
  }
  const selectRepository = (path: string): void => {
    setWorkGitRepository(sessionId, workspaceCwd, path)
    setComparison(null)
    setReviewOpen(false)
    setReviewResult(null)
  }
  const openFile = useCallback(
    (path: string): void => onOpenFile?.(repositoryPath ? `${repositoryPath}/${path}` : path),
    [onOpenFile, repositoryPath]
  )
  useEffect(() => retainSessionGitStore(store), [store])
  useEffect(() => bindSessionGitStore(store, sessionId), [store, sessionId])
  useEffect(() => {
    return wireGitStoreLiveSync({
      store,
      target: () => JSON.stringify([source, getEngineSource(), repoKey]),
      cwd: () => selectedCwd,
      profile: 'general',
      sessionId: () => sessionIdRef.current,
      matchesSession: (id) => sessionMatchesGitWorkspace(id, sessionIdRef.current, workspaceCwd),
      initialDelayMs: 250,
      eligible: () => active && source === getEngineSource() && isEngineReady(),
      subscribe: wake => {
        
        const engine = subscribeEngineSource(wake)
        return () => { engine() }
      }
    })
  }, [store, active, source, repoKey, selectedCwd, workspaceCwd])
  const host = useMemo(
    () => ({
      task: true,
      cwd: selectedCwd,
      unavailableReason: engineReady ? undefined : '等待引擎就绪后读取 Git 状态',
      onOpenFile: openFile,
      onClone: (): void => setCloneOpen(true),
      onOpenCommitDiff: (file: GitCommitFileChange, hash: string): void =>
        setComparison({ path: file.path, staged: false, commit: { hash, file } }),
      onOpenDiff: (path: string, staged: boolean): void => {
        setComparison({ path, staged })
        onOpenDiff?.(path, staged)
      }
    }),
    [selectedCwd, openFile, onOpenDiff, engineReady]
  )
  return (
    <section
      className={`work-git-panel${comparison ? ' work-git-panel--comparing' : ''}`}
      aria-label="任务 Git"
    >
      {active ? (
        <GitProvider store={store} host={host}>
          {repositoryPath ? (
            <div className="work-git-panel__repository">
              <span title={repositoryPath}>{repositoryPath}</span>
              <button type="button" onClick={() => selectRepository('')}>
                返回任务根目录
              </button>
            </div>
          ) : null}
          {canBranchReview || reviewComments.length > 0 ? (
            <div className="work-git-review__bar">
              {canBranchReview ? (
                <button
                  type="button"
                  className={`work-git-review__toggle${reviewOpen ? ' is-open' : ''}`}
                  aria-expanded={reviewOpen}
                  onClick={() => setReviewOpen((open) => !open)}
                >
                  <Icon name="source-branch" size={13} />
                  <span>{reviewOpen ? '收起分支 Review' : '分支 Review'}</span>
                </button>
              ) : null}
              {reviewComments.length > 0 ? (
                <div className="work-git-review__summary">
                  <span>已记 {reviewComments.length} 条意见</span>
                  <button
                    type="button"
                    className="work-git-review__send-btn"
                    onClick={sendAllReviewComments}
                  >
                    全部发给 AI
                  </button>
                  <button type="button" onClick={() => setReviewComments([])}>
                    清空
                  </button>
                </div>
              ) : reviewToast ? (
                <span className="work-git-review__toast" role="status">
                  {reviewToast}
                </span>
              ) : null}
            </div>
          ) : null}
          {reviewOpen && canBranchReview ? (
            <section className="work-git-review__drawer" aria-label="本地分支对比 Review">
              <header className="work-git-review__controls">
                <label className="work-git-review__base">
                  <span>对比基准</span>
                  <select
                    aria-label="选择分支对比基准"
                    value={reviewBaseRef}
                    onChange={(event) => setReviewBaseRef(event.target.value)}
                  >
                    {compareCandidates.length === 0 ? (
                      <option value="">暂无其他分支</option>
                    ) : (
                      compareCandidates.map((branch) => (
                        <option key={branch} value={branch}>
                          {branch}
                        </option>
                      ))
                    )}
                  </select>
                </label>
                <span className="work-git-review__meta">
                  {reviewLoading
                    ? '对比中…'
                    : reviewResult
                      ? `${reviewResult.commitCount ?? 0} 次提交 · ${reviewResult.files?.length ?? 0} 个文件`
                      : ''}
                </span>
              </header>
              {reviewError ? (
                <p className="work-git-review__notice" role="alert">
                  {reviewError}
                </p>
              ) : !reviewLoading && reviewResult && (reviewResult.files?.length ?? 0) === 0 ? (
                <p className="work-git-review__notice">
                  当前分支相对 {reviewResult.baseRef} 没有提交级代码差异。
                </p>
              ) : (
                <ul className="work-git-review__files">
                  {(reviewResult?.files ?? []).map((file) => {
                    const commentCount = reviewComments.filter((c) => c.path === file.path).length
                    const selected =
                      comparison?.path === file.path &&
                      comparison.branchCompare?.baseRef === reviewResult?.baseRef
                    return (
                      <li key={`${file.code}:${file.path}`}>
                        <button
                          type="button"
                          className={`work-git-review__file${selected ? ' is-selected' : ''}`}
                          onClick={() => {
                            if (!reviewResult?.mergeBase || !reviewResult.baseRef) return
                            setComparison({
                              path: file.path,
                              staged: false,
                              branchCompare: {
                                baseRef: reviewResult.baseRef,
                                mergeBase: reviewResult.mergeBase,
                                file
                              }
                            })
                          }}
                        >
                          <span className={`work-git-review__code work-git-review__code--${file.code}`}>
                            {file.code}
                          </span>
                          <span className="work-git-review__path" title={file.path}>
                            {file.path}
                          </span>
                          {commentCount > 0 ? (
                            <span className="work-git-review__badge" title={`${commentCount} 条审阅意见`}>
                              {commentCount}
                            </span>
                          ) : null}
                          <span className="work-git-review__stats">
                            {file.binary ? 'BIN' : `+${file.additions} -${file.deletions}`}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          ) : null}
          <PreviewSplit className="work-git-panel__layout" storageKey="aether:work-git-list"
            label="Git 列表" defaultRatio={32} listPosition="end" enabled={Boolean(comparison)}
            list={<div className="work-git-panel__manager"><GitChangesPanel key={repositoryPath} /></div>}>
            {comparison ? (
              <Suspense fallback={<div className="work-git-panel work-git-panel--empty"><Spinner size={18} /></div>}>
                <GitDiff
                  store={store}
                  {...comparison}
                  comments={reviewComments}
                  onAddComment={(comment) =>
                    setReviewComments((prev) => [...prev, comment])
                  }
                  onRemoveComment={(id) =>
                    setReviewComments((prev) => prev.filter((item) => item.id !== id))
                  }
                  onClose={() => setComparison(null)}
                  onOpenFile={openFile}
                />
              </Suspense>
            ) : null}
          </PreviewSplit>
          {cloneOpen ? (
            <PromptDialog
              title="克隆仓库到任务工作区"
              className="git-dialog"
              label="仓库地址"
              confirmLabel="克隆"
              validate={(value) =>
                /^(?:(?:https?|ssh|git|file):\/\/|[^\s/@:]+@[^\s:]+:).+/.test(value)
                  ? null
                  : '请输入 HTTP(S)、SSH、Git 或 file 仓库地址'
              }
              onClose={() => setCloneOpen(false)}
              onConfirm={async (url) => {
                const target = await store.captureTarget()
                const result = await store.cloneRepository(url)
                if (!result.success || !result.finalPath)
                  throw new Error(result.error || '克隆未完成')
                const root = target.root.replace(/\\/g, '/').replace(/\/+$/, '')
                const finalPath = result.finalPath.replace(/\\/g, '/')
                const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(root)
                const normalize = (path: string): string => (windows ? path.toLowerCase() : path)
                if (!normalize(finalPath).startsWith(normalize(root) + '/'))
                  throw new Error('克隆目录不属于当前任务')
                if (source === getEngineSource())
                  selectRepository(gitFilePath(finalPath.slice(root.length + 1)))
              }}
            />
          ) : null}
        </GitProvider>
      ) : null}
    </section>
  )
}
