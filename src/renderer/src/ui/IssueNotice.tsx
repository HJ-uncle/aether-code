import { useRef, useState, type JSX } from 'react'
import type { ClientIssue } from '../core/errors/client-issue'
import { InlineNotice } from './InlineNotice'
import './issue-notice.css'

export interface IssueNoticeProps {
  issue: ClientIssue | null
  id?: string
  busy?: boolean
  action?: { label: string; onClick: () => void | Promise<void>; disabled?: boolean }
  onDismiss?: () => void
  compact?: boolean
  className?: string
}

/** The owner decides what can safely be retried. Never replay an operation here. */
export function IssueNotice({ issue, id, busy, action, onDismiss, compact, className = '' }: IssueNoticeProps): JSX.Element | null {
  const lock = useRef(false)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState<ClientIssue>()
  if (!issue || issue.level === 'silent' || issue.level === 'recovering') return null
  const invoke = async (): Promise<void> => {
    if (!action || busy || action.disabled || lock.current) return
    lock.current = true
    setFailed(undefined); setPending(true)
    try { await action.onClick() }
    catch { setFailed(issue) }
    finally { lock.current = false; setPending(false) }
  }
  const critical = issue.level === 'critical'
  return <InlineNotice id={id} className={`ui-issue ${className}`} data-level={issue.level} data-compact={compact}
    role={critical ? 'alert' : 'status'} onDismiss={onDismiss} dismissDisabled={pending}
    actions={action ? <button type="button" className="ui-issue__action" disabled={busy || pending || action.disabled}
      onClick={() => void invoke()}>{action.label}</button> : undefined}>
    <span>{issue.message}</span>
    {failed === issue ? <span> · 操作未完成</span> : null}
    {issue.diagnostic && issue.level !== 'notice' ? <details><summary>诊断详情</summary><pre>{issue.diagnostic}</pre></details> : null}
  </InlineNotice>
}
