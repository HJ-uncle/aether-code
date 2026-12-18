import { useEffect, useState, type JSX } from 'react'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { exportToolDiagnostics, toolFailureMessage } from '@renderer/core/engine/tool-feedback'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { partialBatchSummary, sessionToolFeedback, type SessionToolFeedback } from './tool-feedback'
import './tool-outcome.css'

/** A step can fail during normal iteration; only the root run owns task alerts. */
export function ToolOutcome({ tool, feedback = sessionToolFeedback(tool), includeOutput = false }: {
  tool: ToolActivity; feedback?: SessionToolFeedback | null; includeOutput?: boolean
}): JSX.Element | null {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])
  if (!feedback?.detail) return null
  if (feedback.summaryOnly || ['empty-directory', 'deferred', 'not-executed'].includes(feedback.kind)) return <div className="work-tool-outcome" role="note">{feedback.detail}</div>
  const reason = toolFailureMessage(tool)
  const partial = feedback.kind === 'partial-success' ? partialBatchSummary(tool) : null
  const diagnostic = feedback.kind === 'denied' ? exportToolDiagnostics(tool) : [reason && reason !== feedback.detail && !tool.result.includes(reason) ? reason : '',
    ...(partial?.failures.map(failure => [failure.path, failure.reason].filter(Boolean).join('：')) ?? []),
    includeOutput || feedback.diagnosticOnly ? tool.result : ''].filter(Boolean).join('\n')
  const copy = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(exportToolDiagnostics(tool) || feedback.detail); setCopied(true) }
    catch { toast.error('复制诊断失败，请重试') }
  }
  return <div className="work-tool-outcome" role="note">
    <div className="work-tool-outcome__summary"><span>{feedback.detail}</span>
    <button type="button" aria-label={copied ? '已复制诊断' : '复制诊断'} title={copied ? '已复制' : '复制命令、错误与输出'} onClick={() => void copy()}>
      <Icon name={copied ? 'check' : 'copy'} size={12} /><span>{copied ? '已复制' : '复制诊断'}</span>
    </button></div>
    {diagnostic ? <details className="work-tool-outcome__diagnostic">
      <summary>诊断详情</summary><pre>{diagnostic}</pre>
    </details> : null}
  </div>
}
