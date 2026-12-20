import { useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'
import type { GitRepositoryOperation } from '@renderer/core/git/git-repository-operation'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import './git-repository-notice.css'

/** 当 Git 原始 stderr 未命中中文规则时，清洗噪声行后直接展示关键报错，避免被通用兜底文案吞掉。 */
export function gitNoticeFallback(raw: string): string {
  const sanitized = sanitizeDiagnostic(raw)
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^hint:/i.test(line))
  const summary = lines.slice(0, 2).join(' ').slice(0, 200)
  return summary || 'Git 操作未完成，请查看诊断详情。'
}

export function GitRepositoryNotice({ operation, onRefresh, onDismiss, onOpenOutput }: {
  operation: GitRepositoryOperation | null
  onRefresh: () => void | Promise<void>
  onDismiss?: () => void
  onOpenOutput?: () => void
}): JSX.Element | null {
  if (!operation) return null
  return <RepositoryNotice operation={operation} onRefresh={onRefresh} onDismiss={onDismiss} onOpenOutput={onOpenOutput} />
}
function RepositoryNotice({ operation, onRefresh, onDismiss, onOpenOutput }: {
  operation: GitRepositoryOperation
  onRefresh: () => void | Promise<void>
  onDismiss?: () => void
  onOpenOutput?: () => void
}): JSX.Element | null {
  const state = useSyncExternalStore(operation.subscribe, operation.getSnapshot)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const currentOperation = useRef(operation)
  currentOperation.current = operation
  const refreshInFlight = useRef<GitRepositoryOperation | null>(null)
  useEffect(() => { setRefreshing(false); setRefreshError('') }, [operation])
  const refresh = async (): Promise<void> => {
    if (refreshInFlight.current === operation || state.pending) return
    refreshInFlight.current = operation
    setRefreshing(true); setRefreshError('')
    try { await onRefresh() }
    catch (error) {
      if (currentOperation.current === operation) setRefreshError(error instanceof Error ? error.message : '刷新仓库失败')
    }
    finally {
      if (refreshInFlight.current === operation) refreshInFlight.current = null
      if (currentOperation.current === operation) setRefreshing(false)
    }
  }
  if (state.phase === 'running' || state.phase === 'succeeded' && !state.actionError) return null
  const unsafe = state.failure?.executionDisposition !== 'not_started'
  // A later lease inspection can observe another reader or writer. It is the
  // current repository state, not evidence of why this command failed.
  const failureCode = state.failure?.errorCode
  const headline = state.phase === 'succeeded' ? `${state.label}已完成`
    : failureCode === 'git-orphan' ? '上次 Git 操作已中断'
    : failureCode === 'git-busy' ? '仓库正在处理其他操作'
    : failureCode === 'git-quarantined' ? 'Git 操作结束状态尚未确认'
    : `${state.label}未完成`
  const description = state.phase === 'succeeded' ? '可以刷新查看仓库的最新状态。' : unsafe ? '这项操作可能已经产生修改。先检查文件和提交记录，再选择下一项操作。' : '本次操作尚未开始。'
  const leaseStatus = state.recovered ? '当前状态：中断占用已恢复。'
    : state.lease?.recoverable ? '当前状态：检测到可恢复的中断占用。'
    : state.lease?.busy ? '当前状态：仓库正被其他操作占用。' : ''
  const pendingText = state.pending === 'recover' ? '正在恢复…' : state.pending === 'retry' ? '正在重试…' : '正在核对…'
  const busy = Boolean(state.pending || refreshing)
  return (
    <section className="git-repository-notice" aria-label="Git 操作状态">
      <div className="git-repository-notice__content" role="status" aria-live="polite" aria-atomic="true">
        <Icon name={state.phase === 'succeeded' ? 'check' : 'info'} size={16} />
        <div className="git-repository-notice__body">
          <strong>{headline}</strong>
          {state.failure?.error && state.phase === 'failed' && <div className="git-repository-notice__error"><ErrorText message={state.failure.error} fallback={gitNoticeFallback(state.failure.error)} /></div>}
          <p>{description}</p>
          {leaseStatus && <p>{leaseStatus}</p>}
        </div>
        {onDismiss && (
          <button
            type="button"
            className="git-repository-notice__close"
            aria-label="关闭提示"
            title="关闭提示"
            disabled={busy}
            onClick={onDismiss}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      {state.actionError && <p className="git-repository-notice__error" role="alert">{state.actionError}</p>}
      {refreshError && <p className="git-repository-notice__error" role="alert">{refreshError}</p>}
      <div className="git-repository-notice__actions">
        {busy ? <span role="status"><Spinner size={12} />{refreshing ? '正在刷新…' : pendingText}</span> : <>
          {state.phase === 'failed' && <button type="button" className="btn" onClick={() => void operation.inspect()}>重新核对</button>}
          {state.phase === 'failed' && state.lease?.recoverable && <button type="button" className="btn" onClick={() => void operation.recover()}>恢复中断占用</button>}
          {state.retryAllowed && <button type="button" className="btn btn--primary" onClick={() => void operation.retry()}>重试原操作</button>}
          <button type="button" className="btn" onClick={() => void refresh()}>刷新仓库</button>
          {onOpenOutput && <button type="button" className="btn" onClick={onOpenOutput}>查看日志</button>}
        </>}
      </div>
    </section>
  )
}
