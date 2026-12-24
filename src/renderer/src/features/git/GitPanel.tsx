import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react'
import {
  getEngineSource,
  isEngineReady,
  sessionStorageKey,
  subscribeEngineReadiness,
  subscribeEngineSource
} from '@renderer/core/engine/source'
import { retainSessionGitStore, sessionGitStoreFor } from '@renderer/core/git/session-git-store'
import { wireGitStoreLiveSync } from '@renderer/core/git/store-live-sync'
import { GitProvider } from '@renderer/core/git/git-context'
import { PreviewSplit } from '@renderer/ui/PreviewSplit'
import { GitChangesPanel } from '@renderer/features/git/GitChangesPanel'
import { Icon } from '@renderer/ui/icons'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { gitFilePath } from '@renderer/core/git/git-target'
import { publishGitActivity } from '@renderer/core/git/git-activity'
import { changeCountOf, totalAdditionsOf, totalDeletionsOf } from '@renderer/core/git/git-store'
import type { GitCommitFileChange } from '@shared/git-types'
import { Spinner } from '@renderer/ui/ui-primitives'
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
  return (
    <TaskGitPanel
      key={JSON.stringify([source, props.sessionId, props.cwd])}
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
  workspaceRunId,
  onOpenFile,
  onOpenDiff
}: GitPanelProps & { sessionId: string; source: number }): JSX.Element {
  const engineReady = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const repositoryKey = sessionStorageKey(
    `aether:workGitRepository:${encodeURIComponent(sessionId)}:${encodeURIComponent(cwd || '')}`
  )
  const [repositoryPath, setRepositoryPath] = useState(() => {
    try {
      const path = localStorage.getItem(repositoryKey)
      return path ? gitFilePath(path) : ''
    } catch {
      return ''
    }
  })
  const [cloneOpen, setCloneOpen] = useState(false)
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
      publishGitActivity(sessionId, null)
      return
    }
    const additions = totalAdditionsOf(git)
    const deletions = totalDeletionsOf(git)
    const label = changes > 0 ? `Git · ${changes} 个变更` : repository?.label || git.operation || (git.committing ? '提交更改' : '刷新仓库状态')
    const detail = git.branch ? `当前分支 ${git.branch}` : selectedCwd
    const statusLabel = changes > 0 ? `+${additions.toLocaleString()}  -${deletions.toLocaleString()}` : '进行中'
    publishGitActivity(sessionId, { label, detail, statusLabel, updatedAt: Date.now() })
    return () => publishGitActivity(sessionId, null)
  }, [sessionId, selectedCwd, git.files, git.loading, git.committing, git.operation, git.incomingLoading, git.logLoading, git.timelineLoading, git.repositoryOperation, git.branch])
  const [comparison, setComparison] = useState<{
    path: string
    staged: boolean
    commit?: { hash: string; file: GitCommitFileChange }
  } | null>(null)
  const selectRepository = (path: string): void => {
    try {
      localStorage.setItem(repositoryKey, path)
    } catch {
      /* Opening a completed clone does not depend on preference storage. */
    }
    setRepositoryPath(path)
    setComparison(null)
  }
  const openFile = useCallback(
    (path: string): void => onOpenFile?.(repositoryPath ? `${repositoryPath}/${path}` : path),
    [onOpenFile, repositoryPath]
  )
  useEffect(() => retainSessionGitStore(store), [store])
  useEffect(() => {
    return wireGitStoreLiveSync({
      store,
      target: () => JSON.stringify([source, getEngineSource(), sessionId, selectedCwd, workspaceRunId]),
      cwd: () => selectedCwd,
      profile: 'general',
      sessionId: () => sessionId,
      initialDelayMs: 250,
      eligible: () => active && source === getEngineSource() && isEngineReady(),
      subscribe: wake => {
        
        const engine = subscribeEngineSource(wake)
        return () => { engine() }
      }
    })
  }, [store, active, source, sessionId, selectedCwd, workspaceRunId])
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
          <PreviewSplit className="work-git-panel__layout" storageKey="aether:work-git-list"
            label="Git 列表" defaultRatio={32} listPosition="end" enabled={Boolean(comparison)}
            list={<div className="work-git-panel__manager"><GitChangesPanel key={repositoryPath} /></div>}>
            {comparison ? (
              <Suspense fallback={<div className="work-git-panel work-git-panel--empty"><Spinner size={18} /></div>}>
                <GitDiff
                  store={store}
                  {...comparison}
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
