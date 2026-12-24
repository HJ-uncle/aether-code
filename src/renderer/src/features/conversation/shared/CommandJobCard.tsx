import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { cleanTerminalOutput } from '@shared/ansi'
import { useApp } from '@renderer/core/app-context'
import { presentClientIssue, type ClientIssue } from '@renderer/core/errors/client-issue'
import { nextReadDelay } from '@renderer/core/errors/read-recovery'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { getEngineSource } from '@renderer/core/engine/source'
import { useWorkbenchVisible } from '@renderer/core/platform/workbench-visibility'
import type { CommandJobSnapshot, CommandSandboxStatus } from '@shared/command-job'
import { commandJobActive, commandJobDisplayLabel, commandJobInvocation, commandJobStopMessage, commandToolState, mergeCommandJob } from '@renderer/core/engine/command-job-state'
import {
  guardianReviewToDecisionMeta,
  normalizeGuardianDecisionMeta,
  type GuardianDecisionMeta,
  type ToolGuardianReviewState
} from '@renderer/core/engine/security'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { cancelCommandJob, commandJobMissing, deleteCommandJob, ingestCommandJob, refreshCommandJobs, refreshCommandOutput, restartCommandJob, useCommandJob } from '@renderer/core/engine/command-job-store'
import { MotionPresence, useMotionVisibility } from '@renderer/ui/MotionPresence'
import { Icon } from '@renderer/ui/icons'
import { ToolIcon } from './tool-icon'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { exportToolDiagnostics } from '@renderer/core/engine/tool-feedback'
import { toast } from '@renderer/core/toast'
import { ToolOutcome } from '../ToolOutcome'
import { sessionToolFeedback } from '../tool-feedback'

const GUARDIAN_RISK_TEXT: Record<GuardianDecisionMeta['riskLevel'], string> = {
  low: '低风险',
  medium: '中风险',
  high: '高风险',
  unknown: '未知风险'
}
const GUARDIAN_BADGE_STYLE = {
  flex: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 6px',
  borderRadius: 'var(--radius-round)',
  border: '1px solid color-mix(in srgb, var(--ok) 32%, transparent)',
  background: 'var(--ok-soft)',
  color: 'var(--ok-fg)',
  fontSize: '10.5px',
  fontWeight: 500,
  lineHeight: 1.4,
  whiteSpace: 'nowrap' as const
}

function guardianApprovalTitle(approval: GuardianDecisionMeta): string {
  const risk = GUARDIAN_RISK_TEXT[approval.riskLevel] ?? GUARDIAN_RISK_TEXT.unknown
  const duration = approval.durationMs > 0
    ? ` · ${approval.durationMs >= 1000 ? `${(approval.durationMs / 1000).toFixed(1)}s` : `${approval.durationMs}ms`}`
    : ''
  return approval.reason
    ? `Guardian 自动放行 · ${risk}${duration}：${approval.reason}`
    : `Guardian 自动放行 · ${risk}${duration}`
}

const SANDBOX_MECHANISM_LABEL: Record<CommandSandboxStatus['mechanism'], string> = {
  none: '未隔离',
  'windows-restricted-token-low-il-job': 'Windows Low IL',
  'windows-appcontainer': 'Windows AppContainer',
  'macos-seatbelt': 'macOS Seatbelt',
  'linux-bwrap': 'Linux bwrap',
  'linux-landlock-seccomp': 'Linux Landlock',
}

function sandboxBadgeInfo(sandbox?: CommandSandboxStatus): { label: string; title: string } | undefined {
  if (!sandbox || !sandbox.enforced || sandbox.mechanism === 'none') return undefined
  const fsLabel = sandbox.fsMode === 'workspace-write' || sandbox.effectiveMode === 'workspace-write'
    ? '工作区可写'
    : '只读沙箱'
  const netLabel = sandbox.networkIsolated ? ' · 断网' : ''
  const mechanism = SANDBOX_MECHANISM_LABEL[sandbox.mechanism] ?? sandbox.mechanism
  return {
    label: `${fsLabel}${netLabel}`,
    title: `OS 沙箱已生效（${mechanism}${sandbox.integritySid ? ` · ${sandbox.integritySid}` : ''}${sandbox.networkIsolated ? ' · 内核网络隔离' : ' · 网络未隔离'}）`,
  }
}

function resolveJobGuardianApproval(job: CommandJobSnapshot, explicit?: GuardianDecisionMeta): GuardianDecisionMeta | undefined {
  const candidate = explicit ?? normalizeGuardianDecisionMeta(
    (job as unknown as { guardianApproval?: unknown; guardian_approval?: unknown; metadata?: Record<string, unknown> }).guardianApproval ??
    (job as unknown as { guardian_approval?: unknown }).guardian_approval ??
    (job as unknown as { metadata?: Record<string, unknown> }).metadata?.guardianApproval ??
    (job as unknown as { metadata?: Record<string, unknown> }).metadata?.guardian_approval
  )
  return candidate?.decision === 'approve' ? candidate : undefined
}

export function CommandJobCard({ job: initial, sessionId, active: surfaceActive = true, preserveHistory = false, presentation = 'card', readOnly = false, guardianApproval: explicitGuardianApproval, guardianReview }: { job: CommandJobSnapshot; sessionId: string; active?: boolean; preserveHistory?: boolean; presentation?: 'card' | 'service'; readOnly?: boolean; guardianApproval?: GuardianDecisionMeta; guardianReview?: ToolGuardianReviewState }): JSX.Element {
  const { engine, ready } = useApp()
  const visible = useWorkbenchVisible()
  const remoteReadOnly = engine.snapshot.mode === 'remote'
  const sourceEpoch = getEngineSource()
  const servicePresentation = presentation === 'service'
  // Running commands keep their status visible; output opens only on request.
  const [open, setOpen] = useState(false)
  const ancestorVisible = useMotionVisibility()
  const readOutput = surfaceActive && visible && ancestorVisible && ready && open
  const cached = useCommandJob(sessionId, initial.jobId, readOutput)
  const job = cached ? mergeCommandJob(initial, cached.job) : initial
  const [outputError, setOutputError] = useState<ClientIssue | null>(null)
  const [cancelError, setCancelError] = useState<ClientIssue | null>(null)
  const [checking, setChecking] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const retryOutput = useRef<(() => void) | null>(null)
  const hasOutput = useRef(false)
  hasOutput.current = Boolean(cached?.output.entries.length)
  const [missing, setMissing] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [actionError, setActionError] = useState<ClientIssue | null>(null)
  const [historyAction, setHistoryAction] = useState<'restart' | 'delete' | null>(null)
  const [stopping, setStopping] = useState(false)
  const [copied, setCopied] = useState(false)
  const detailsId = useId()
  const active = commandJobActive(job)
  const belongs = job.sessionId === sessionId
  const historyScope = useRef<{ current: boolean } | null>(null)
  const historyState = useRef({ readOnly, ready, belongs, active, historyAction })
  historyState.current = { readOnly, ready, belongs, active, historyAction }
  useLayoutEffect(() => {
    const scope = { current: true }
    historyScope.current = scope
    setHistoryAction(null); setStopping(false); setChecking(false)
    return () => { scope.current = false }
  }, [sourceEpoch, sessionId, job.jobId, surfaceActive, visible])
  useLayoutEffect(() => {
    setMissing(false); setDeleted(false); setCancelError(null); setActionError(null)
  }, [sourceEpoch, sessionId, job.jobId])
  useEffect(() => { if (!active || job.status === 'cancelling') setCancelError(null) }, [active, job.status])
  const commandText = commandJobInvocation(job)
  const commandPreview = commandText.replace(/\s+/g, ' ').trim()
  const commandSummary = commandPreview.length > 180 ? `${commandPreview.slice(0, 177)}…` : commandPreview
  const cancelledByStop = job.status === 'cancelled'
  const stopMessage = commandJobStopMessage(job)
  const label = job.background ? '后台命令' : '执行命令'
  const state = commandToolState(job)
  const guardianReviewing = guardianReview?.phase === 'started'
  const guardianApprovalFromReview =
    guardianReview?.phase === 'completed' && guardianReview.decision === 'approve' && !guardianReview.fallback
      ? guardianReviewToDecisionMeta(guardianReview)
      : undefined
  const guardianApproval = guardianReviewing
    ? undefined
    : (guardianApprovalFromReview ?? resolveJobGuardianApproval(job, explicitGuardianApproval))
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: !servicePresentation && Boolean(commandPreview), label, preferredSide: 'above',
    content: <div className="logline-hover__target">{commandText}</div>
  })
  // Keep the engine receipt intact. Work only removes a confirmed stopped
  // background process from its live card area, including after a reload.
  // A background service that was interrupted or disappeared has no useful
  // card to inspect. Keep ordinary failed commands (which carry diagnostics)
  // visible, but remove stale service receipts from Work after their endpoint
  // reports 404 or the durable job reaches the interrupted terminal state.
  const staleBackground = job.background && (missing || job.status === 'interrupted')
  const dismissed = belongs && job.background && (deleted || missing || !preserveHistory && (cancelledByStop || staleBackground))
  const cardRef = useRef<HTMLElement>(null)
  const restoreFocusOnExit = useRef(false)
  const outcomeTool: ToolActivity = {
    id: job.toolCallId ?? job.jobId, name: 'execute_cmd',
    args: JSON.stringify({ command: job.command, args: job.args, cwd: job.cwd }),
    state: commandToolState(job), error: job.error?.code, commandJob: job,
    result: cached?.output.entries.map(entry => entry.text).join('') ?? ''
  }
  const hasOmittedEarlierLogs = Boolean(cached?.output.tail && !cached.output.truncated && ((cached.output.entries[0]?.seq ?? 1) > 1 || job.earliestCursor > 0))
  const showChangeTracking = Boolean(job.changeTracking && (job.changeTracking.status === 'observing' || (job.changeTracking.recordedCount ?? 0) > 0))
  const isRedundantExitOutcome = Boolean(
    (job.error?.code === 'COMMAND_EXIT_FAILED' || job.error?.code === 'COMMAND_EXIT_NONZERO') &&
    cached?.output.entries.length
  )
  const feedback = sessionToolFeedback(outcomeTool)
  const statusLabel = feedback?.label ?? commandJobDisplayLabel(job)
  const includeStatus = state !== 'done' || Boolean(feedback)
  useLayoutEffect(() => {
    if (!servicePresentation) return
    const node = cardRef.current
    // A stop receipt moves the row to history, unmounting it before its own
    // dismissed effect can run. Preserve keyboard position in that transition.
    return () => {
      if (node?.contains(document.activeElement)) node.closest('.work-service-tray__panel')?.querySelector<HTMLElement>('.work-service-tray__close')?.focus({ preventScroll: true })
    }
  }, [servicePresentation])
  useLayoutEffect(() => {
    if (!dismissed || !cardRef.current || !(cardRef.current.contains(document.activeElement)
      || restoreFocusOnExit.current && document.activeElement === document.body)) return
    const message = cardRef.current.closest('.work-message')
    const target = message?.querySelector<HTMLElement>('.work-message__process-toggle, .work-process-section__toggle')
      ?? cardRef.current.closest('.work-conversation')?.querySelector<HTMLElement>('.work-composer [role="textbox"], .work-composer textarea')
      ?? cardRef.current.closest('.work-service-tray__panel')?.querySelector<HTMLElement>('.work-service-tray__close')
    target?.focus({ preventScroll: true })
  }, [dismissed])
  useEffect(() => { if (!active) setOpen(false) }, [active])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  useEffect(() => { if (initial.sessionId === sessionId) ingestCommandJob(initial) }, [initial, sessionId])
  useEffect(() => {
    setOutputError(null); setRetrying(false)
    if (dismissed || !belongs || !readOutput) return
    let alive = true, pending = false, failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const current = (): boolean => alive && sourceEpoch === getEngineSource()
    // Only the open reader owns a timer. A manual read replaces the pending
    // delay, never the in-flight read or its last successful output cursor.
    const refresh = async (manual = false): Promise<void> => {
      if (pending || !current()) return
      clearTimeout(timer)
      pending = true
      if (manual || failures > 0) setRetrying(true)
      let again = false
      try {
        const view = await refreshCommandOutput(sessionId, initial.jobId)
        if (!current()) return
        failures = 0
        setOutputError(null)
        again = commandJobActive(view.job) || view.output.hasMore
      } catch (cause) {
        if (!current()) return
        if (commandJobMissing(cause)) setMissing(true)
        const issue = presentClientIssue(cause, { operation: 'command-output',
          intent: manual ? 'user-read' : 'background-read', hasContent: hasOutput.current, consecutiveFailures: ++failures })
        setOutputError(issue)
        again = issue.recovery === 'read'
      } finally {
        pending = false
        if (current()) setRetrying(false)
      }
      if (again && current()) timer = setTimeout(() => { void refresh() }, nextReadDelay(1000, failures, 15000))
    }
    retryOutput.current = () => { void refresh(true) }
    void refresh()
    return () => { alive = false; retryOutput.current = null; clearTimeout(timer) }
  }, [dismissed, belongs, initial.jobId, sessionId, readOutput, sourceEpoch])
  const stop = async (): Promise<void> => {
    if (readOnly || !ready || sourceEpoch !== getEngineSource() || !belongs || stopping || !active) return
    restoreFocusOnExit.current = Boolean(cardRef.current?.contains(document.activeElement))
    const serviceFocusTarget = servicePresentation ? cardRef.current?.closest('.work-service-tray__panel')?.querySelector<HTMLElement>('.work-service-tray__close') : null
    const scope = historyScope.current
    const current = (): boolean => Boolean(scope?.current && sourceEpoch === getEngineSource())
    setStopping(true); setCancelError(null)
    // A later output read cannot invalidate the acknowledgement of a stop.
    try { await cancelCommandJob(sessionId, job.jobId) }
    catch (cause) {
      if (current() && historyState.current.active) setCancelError(presentClientIssue(cause, {
        operation: 'command-stop', intent: 'mutation', hasContent: true
      }))
    } finally {
      if (current()) setStopping(false)
      if (restoreFocusOnExit.current && document.activeElement === document.body && serviceFocusTarget?.isConnected) serviceFocusTarget.focus({ preventScroll: true })
    }
  }
  const restart = async (): Promise<void> => {
    if (readOnly || !ready || sourceEpoch !== getEngineSource() || !belongs || active || historyAction) return
    const scope = historyScope.current
    setHistoryAction('restart'); setActionError(null)
    try { await restartCommandJob(sessionId, job.jobId) }
    catch (cause) { if (scope?.current && sourceEpoch === getEngineSource()) setActionError(historyIssue(cause, '重启')) }
    finally { if (scope?.current && sourceEpoch === getEngineSource()) setHistoryAction(null) }
  }
  const remove = async (): Promise<void> => {
    if (readOnly || !ready || sourceEpoch !== getEngineSource() || !belongs || active || historyAction) return
    const scope = historyScope.current
    const current = (): boolean => Boolean(scope?.current && sourceEpoch === getEngineSource())
    if (!await confirmDialog({ title: '删除服务历史', body: '删除这条服务历史及其日志？此操作无法撤销。', confirmText: '删除', danger: true })) return
    const latest = historyState.current
    // Unlike a native blocking dialog, this confirmation allows the target
    // session or job to change while the user reviews it.
    if (!current() || latest.readOnly || !latest.ready || !latest.belongs || latest.active || latest.historyAction) return
    setHistoryAction('delete'); setActionError(null)
    try { await deleteCommandJob(sessionId, job.jobId); if (current()) setDeleted(true) }
    catch (error) { if (current()) setActionError(historyIssue(error, '删除')) }
    finally { if (current()) setHistoryAction(null) }
  }
  const historyIssue = (cause: unknown, action: string): ClientIssue => {
    const issue = presentClientIssue(cause, { operation: 'command-run', intent: 'mutation', hasContent: true })
    return issue.recovery === 'reconcile' ? { ...issue, message: `${action}结果暂未确认，请先核对服务状态` } : issue
  }
  const reconcile = async (): Promise<void> => {
    const scope = historyScope.current
    if (!scope?.current || checking || !ready || !belongs || sourceEpoch !== getEngineSource()) return
    const current = (): boolean => scope.current && sourceEpoch === getEngineSource()
    setChecking(true)
    try {
      await refreshCommandJobs(sessionId, { force: true })
      if (current()) { setCancelError(null); setActionError(null) }
    } catch (cause) {
      if (!current()) return
      const issue = presentClientIssue(cause, { operation: 'command-output', intent: 'user-read', hasContent: false })
      const failed = { ...issue, message: '暂时无法核对命令状态，请稍后再试', recovery: 'reconcile' as const }
      if (cancelError) setCancelError(failed)
      else setActionError(failed)
    } finally { if (current()) setChecking(false) }
  }
  const actionIssue = cancelError ?? actionError
  const awaitingCheck = checking || actionIssue?.recovery === 'reconcile'
  const actionNotice = <IssueNotice compact issue={actionIssue} busy={checking} action={actionIssue?.recovery === 'reconcile'
    ? { label: '核对状态', onClick: reconcile, disabled: !ready || !belongs } : undefined} />
  const outputNotice = <IssueNotice compact issue={outputError} busy={retrying} action={outputError?.recovery === 'read'
    ? { label: '重新读取输出', onClick: () => retryOutput.current?.(), disabled: !readOutput } : undefined} />
  if (servicePresentation) {
    // The row identifies a process; its exact invocation belongs in the disclosure.
    const executable = job.command.trim().match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/)
    const executableName = (executable?.[1] ?? executable?.[2] ?? executable?.[3] ?? '命令').split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, '') ?? '命令'
    const shortArgs = job.args.slice(0, 2).filter((arg, index) => !arg.startsWith('-') && arg.length < 48 && (index === 0 || job.args[0] === 'run'))
    const name = [executableName, ...shortArgs.map(arg => arg.split(/[\\/]/).pop())].join(' ')
    const copy = async (): Promise<void> => {
      try { await navigator.clipboard.writeText(sanitizeDiagnostic(exportToolDiagnostics(outcomeTool))); setCopied(true) }
      catch { toast.error('复制诊断失败，请重试') }
    }
    return <MotionPresence show={!dismissed} className="command-job-card-presence" data-command-presence={job.jobId}>
      <section ref={cardRef} className="work-service-card" data-surface="work" data-job-id={job.jobId} data-status={job.status} aria-label="后台服务任务">
        <div className="work-service-card__head">
          <button type="button" className="work-service-card__toggle" aria-label={`${open ? '收起' : '查看'}服务详情：${name}`} aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(value => !value)}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
            <strong>{name}</strong>
            <span className="work-service-card__status" role="status" aria-label="命令状态">{commandJobDisplayLabel(job)}</span>
            {(() => {
              const sbx = sandboxBadgeInfo(job.sandbox)
              return sbx ? (
                <span className="command-job-card__guardian-badge command-job-card__sandbox-badge" title={sbx.title} style={GUARDIAN_BADGE_STYLE}>
                  {sbx.label}
                </span>
              ) : null
            })()}
            {guardianReviewing ? (
              <span
                className="command-job-card__guardian-badge command-job-card__guardian-badge--reviewing"
                title="Guardian 正在对该操作进行实时安全评估…"
                role="status"
                aria-live="polite"
              >
                <span className="logline__guardian-dot" aria-hidden="true" />
                Guardian 正在安全评估…
              </span>
            ) : guardianApproval ? (
              <span
                className="command-job-card__guardian-badge command-job-card__guardian-badge--approved"
                title={guardianApprovalTitle(guardianApproval)}
                style={GUARDIAN_BADGE_STYLE}
              >
                Guardian 已放行
              </span>
            ) : null}
          </button>
          {active && belongs && !readOnly ? <button type="button" className="work-service-card__action" aria-label="停止命令" title="停止命令" disabled={awaitingCheck || !ready || stopping || job.status === 'cancelling'} onClick={() => void stop()}><Icon name="stop" size={12} /></button> : null}
          {!active && belongs && !readOnly ? <>
            <button type="button" className="work-service-card__action" aria-label={historyAction === 'restart' ? '正在重启服务' : '重启服务'} title="按原命令重新启动" aria-busy={historyAction === 'restart'} disabled={awaitingCheck || !ready || historyAction !== null} onClick={() => void restart()}><Icon name="restart" size={13} /></button>
            <button type="button" className="work-service-card__action work-service-card__action--danger" aria-label={historyAction === 'delete' ? '正在删除服务历史' : '删除服务历史'} title="删除历史及日志" aria-busy={historyAction === 'delete'} disabled={awaitingCheck || !ready || historyAction !== null} onClick={() => void remove()}><Icon name="trash" size={13} /></button>
          </> : null}
        </div>
        {!belongs ? <div className="work-service-card__error" role="alert">命令任务不属于当前会话</div> : actionNotice}
        <MotionPresence show={open} id={detailsId}>
          <div className="work-service-card__details">
            <div className="work-service-card__detail-head"><span>命令</span><button type="button" className="work-service-card__action" aria-label={copied ? '已复制诊断' : '复制诊断'} title={copied ? '已复制' : '复制命令、错误与输出'} onClick={() => void copy()}><Icon name={copied ? 'check' : 'copy'} size={13} /></button></div>
            <code className="work-service-card__command">{commandText}</code>
            <dl className="work-service-card__metadata">
              <div><dt>工作目录</dt><dd>{job.cwd}</dd></div>
              {remoteReadOnly ? <div><dt>位置</dt><dd>远端命令任务</dd></div> : null}
              {job.ownerSessionId !== sessionId ? <div><dt>子代理</dt><dd>{job.ownerRunId ?? job.ownerSessionId}</dd></div> : null}
              {job.exitCode !== null ? <div><dt>退出码</dt><dd>{job.exitCode}</dd></div> : null}
              {job.sandbox?.enforced ? <div><dt>OS 沙箱</dt><dd>{SANDBOX_MECHANISM_LABEL[job.sandbox.mechanism] ?? job.sandbox.mechanism}{job.sandbox.networkIsolated ? '（已断网）' : '（未断网）'}</dd></div> : null}
              {job.signal ? <div><dt>信号</dt><dd>{job.signal}</dd></div> : null}
            </dl>
            {stopMessage ? <p className="work-service-card__note" role="note">{stopMessage}</p> : job.error ? <IssueNotice compact issue={presentClientIssue(job.error.message || job.error.code, {
              operation: 'command-run', intent: 'execution', hasContent: hasOutput.current, code: job.error.code
            })} /> : null}
            {outputNotice}
            <div className="work-service-card__detail-head"><span>日志</span>{cached?.output.truncated || hasOmittedEarlierLogs ? <span>仅显示最近输出</span> : null}</div>
            <pre className="work-service-card__output" aria-label="命令输出">{cached?.output.entries.length ? cached.output.entries.map(entry => <span key={entry.seq} data-stream={entry.stream}>{cleanTerminalOutput(entry.text)}</span>) : '暂无输出'}</pre>
          </div>
        </MotionPresence>
      </section>
    </MotionPresence>
  }
  const card = <section ref={cardRef} className="logline-wrap compact-tool-row compact-tool-row--quiet command-job-card" data-surface="work" data-job-id={job.jobId} data-status={job.status} data-tool-state={state} aria-label="命令任务">
    <div className="command-job-card__head">
      <button {...triggerProps} type="button" className="logline command-job-card__toggle" aria-label={`${open ? '收起' : '展开'} ${label}${commandSummary ? ` · ${commandSummary}` : ''} · ${statusLabel}`} aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(value => !value)}>
        <span className={`logline__icon logline__icon--${state}`} aria-hidden="true">
          {state === 'waiting' ? <Icon size={13} name="clock-outline" /> : state === 'cancelled' ? <Icon size={13} name="stop" /> : state === 'unknown' ? <Icon size={13} name="info" /> : <ToolIcon name="execute_cmd" size={13} />}
        </span>
        <span className="logline__name">{label}</span>
        <span className="logline__summary">{commandSummary}</span>
        {includeStatus && !feedback?.routine ? <span className={`logline__status command-job-card__status${cancelledByStop ? ' command-job-card__status--stopped' : ''}`} role="status" aria-label="命令状态">{statusLabel}</span> : null}
        {(() => {
          const sbx = sandboxBadgeInfo(job.sandbox)
          return sbx ? (
            <span className="command-job-card__guardian-badge command-job-card__sandbox-badge" title={sbx.title} style={GUARDIAN_BADGE_STYLE}>
              {sbx.label}
            </span>
          ) : null
        })()}
        {guardianReviewing ? (
          <span
            className="command-job-card__guardian-badge command-job-card__guardian-badge--reviewing"
            title="Guardian 正在对该操作进行实时安全评估…"
            role="status"
            aria-live="polite"
          >
            <span className="logline__guardian-dot" aria-hidden="true" />
            Guardian 正在安全评估…
          </span>
        ) : guardianApproval ? (
          <span
            className="command-job-card__guardian-badge command-job-card__guardian-badge--approved"
            title={guardianApprovalTitle(guardianApproval)}
            style={GUARDIAN_BADGE_STYLE}
          >
            Guardian 已放行
          </span>
        ) : null}
        <Icon name="chevron-right" size={12} className="logline__chevron" />
      </button>
      {active && belongs && !readOnly ? <button className="command-job-card__stop" disabled={awaitingCheck || !ready || stopping || job.status === 'cancelling'} aria-label={stopping || job.status === 'cancelling' ? '正在停止命令' : '停止命令'} title={stopping || job.status === 'cancelling' ? '正在停止…' : '停止命令'} onClick={() => { void stop() }}><Icon name="stop" size={12} /></button> : null}
    </div>
    {tooltip}
    {actionNotice}
    <MotionPresence show={open} id={detailsId}><div className="logline__detail command-job-card__body">
      <div className="command-job-card__command"><code>{commandText}</code></div>
      {remoteReadOnly ? <div className="command-job-card__meta">远端命令任务</div> : null}
      <div className="command-job-card__meta" title={job.cwd}>工作目录：{job.cwd}{cancelledByStop || job.exitCode === null ? '' : ` · 退出码 ${job.exitCode}`}{!cancelledByStop && job.signal ? ` · ${job.signal}` : ''}{job.sandbox?.enforced ? ` · OS 沙箱：${SANDBOX_MECHANISM_LABEL[job.sandbox.mechanism] ?? job.sandbox.mechanism}` : ''}</div>
      {job.ownerSessionId !== sessionId ? <div className="command-job-card__meta">子代理任务：{job.ownerRunId ?? job.ownerSessionId}</div> : null}
      {showChangeTracking && job.changeTracking ? <div className="command-job-card__meta" role="note" title={job.changeTracking.note}>
        {job.changeTracking.status === 'observing' ? '正在记录工作区文件变化' : `已记录 ${job.changeTracking.recordedCount ?? 0} 项文件变化`}
        {job.changeTracking.status === 'partial' ? ' · 部分文件未纳入记录' : job.changeTracking.status === 'unavailable' ? ' · 记录不可用' : ''}
        {(job.changeTracking.recordedCount ?? 0) > 0 ? ' · 请在改动中逐项确认回退' : ''}
      </div> : null}
      {stopMessage ? <div className="command-job-card__stop-reason" role="note">{stopMessage}</div> : null}
      {cancelledByStop ? <details className="command-job-card__diagnostics">
        <summary>停止详情</summary>
        <div>退出码：{job.exitCode ?? '未提供'}{job.signal ? ` · 信号：${job.signal}` : ''}</div>
        {job.error ? <div>{sanitizeDiagnostic(`${job.error.message ?? ''}（${job.error.code}）`)}</div> : null}
      </details> : null}
      {job.status === 'interrupted' ? <div className="command-job-card__meta">任务已中断，未自动重新执行。</div> : null}
      {!belongs ? <div className="message__error" role="alert">命令任务不属于当前会话</div> : null}
      {outputNotice}
      {!isRedundantExitOutcome ? <ToolOutcome tool={outcomeTool} /> : null}
      {cached?.output.truncated ? <div className="command-job-card__meta">较早输出已截断，仅显示最近保留的内容。</div> : null}
      {hasOmittedEarlierLogs ? <div className="command-job-card__meta">仅显示最近输出，较早日志仍保留在磁盘。</div> : null}
      <pre className="command-job-card__output" aria-label="命令输出">{cached?.output.entries.length ? cached.output.entries.map(entry => <span key={entry.seq} data-stream={entry.stream} className={entry.stream === 'stderr' ? 'command-job-card__stderr' : undefined}>{cleanTerminalOutput(entry.text)}</span>) : '暂无输出'}</pre>
    </div></MotionPresence>
  </section>
  return <MotionPresence show={!dismissed} className="command-job-card-presence" data-command-presence={job.jobId}>{card}</MotionPresence>
}
