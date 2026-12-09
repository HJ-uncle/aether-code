import { useState, useEffect, type JSX } from 'react'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { sessionDependencyProgress } from '../sessions/dependency-progress'
import { formatSessionElapsed } from './elapsed'
import { sessionToolTarget } from './message-timeline'
import { sessionSubagentName } from '../collaboration/subagents'
import { sessionWaitingStatus } from './waiting-status'
import { type SessionController, reportError } from '../sessions/session-presentation'

/** Only real engine events change the phase; elapsed time never invents progress. */
function useSessionRunFeedback(controller: SessionController) {
  const [now, setNow] = useState(Date.now)
  const waiting = controller.pending.length > 0
  const recovering = !controller.ready || Boolean(controller.historyRecovery &&
    (controller.historyRecovery.phase === 'blocked' || controller.historyRecovery.failures > 0 &&
      ['connecting', 'retrying'].includes(controller.historyRecovery.phase)))
  const message = controller.messages.findLast((item) => item.role === 'assistant')
  const terminal = !controller.launching && message?.run && !['running', 'waiting'].includes(message.run.status)
  const active = !recovering && !terminal && (controller.streaming || controller.launching || controller.stopping || waiting)
  const current = message && (controller.stopping || ['streaming', 'waiting'].includes(message.status)) ? message : null
  const startedAt = current?.run?.startedAt ?? current?.startedAt ?? current?.createdAt
    ?? (controller.launching ? controller.activeTask?.createdAt : undefined)
  const compacting = current?.run?.compaction?.phase === 'running'
  const dependency = !controller.stopping && !controller.launching && !waiting && !compacting ? sessionDependencyProgress(current?.run) : undefined
  const running = current && !dependency
    ? [...current.tools].reverse().find((tool) => tool.state === 'running' && isVisibleToolActivity(tool))
    : null
  const subagentName = running && (running.name === 'subagent' || running.subagent || running.subagentRef)
    ? sessionSubagentName(running) : undefined
  const thinking = current?.items?.at(-1)?.kind === 'thinking' || Boolean(current && !current.items?.length && current.thinking && !current.content && !running)
  const phase = controller.stopping
    ? 'stopping'
    : controller.launching
    ? 'preparing'
    : waiting
      ? 'waiting'
      : compacting
        ? 'compacting'
        : dependency
          ? 'waiting_children'
        : running
          ? 'tool'
          : thinking
            ? 'thinking'
            : current?.content
              ? 'generating'
              : 'processing'
  const pendingAsk = controller.pending.filter(item => item.kind === 'ask').length
  const pendingSourceWait = controller.pending.filter(item => item.kind === 'permission' && Boolean(item.sourceChange?.wait)).length
  const pendingPermission = controller.pending.filter(item => item.kind === 'permission' && !item.sourceChange?.wait).length
  const waitingStatus = waiting ? sessionWaitingStatus(pendingAsk, pendingPermission, pendingSourceWait) : null
  const isSourceWaitOnly = waiting && pendingSourceWait > 0 && pendingAsk === 0 && pendingPermission === 0
  const label = controller.stopping
    ? '正在停止任务…'
    : controller.launching
    ? '正在准备任务…'
    : waitingStatus
      ? waitingStatus.label
      : compacting
        ? '正在自动压缩上下文…'
        : dependency
          ? dependency.label
        : running
          ? `${subagentName ?? toolDisplayName(running.name)}…`
          : thinking
            ? '正在思考…'
            : current?.content
              ? '正在生成回复…'
              : '等待 Agent 响应…'

  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])

  const seconds = Math.max(0, Math.floor((now - (startedAt ?? now)) / 1000))
  const elapsed = formatSessionElapsed(seconds * 1000)
  const sweep = active && !waiting && !controller.stopping
    ? (running || dependency ? 'activity' : 'status')
    : undefined
  // The default assistant has no agentId; a running child's name is already in the status.
  const namePrefix = phase === 'tool' && subagentName
    ? undefined
    : subagentName || (controller.agentId && controller.agentIdentity.name)
  const waitingIcon = waitingStatus?.icon ?? 'chat'
  return { active, waiting, waitingIcon, isSourceWaitOnly, phase, label, namePrefix, elapsed, seconds, running, dependency, sweep }
}

/** Root cancellation stays discoverable when the conversation pane is hidden. */
export function SessionRootStop({ controller, compact = false }: { controller: SessionController; compact?: boolean }): JSX.Element | null {
  const stopping = controller.stopping
  const terminal = controller.currentRun && !['running', 'waiting'].includes(controller.currentRun.status)
  const active = controller.pendingInitialStart || controller.launching || !terminal &&
    (controller.streaming || stopping || controller.pending.length > 0 || ['running', 'waiting'].includes(controller.activeTask?.status ?? ''))
  if (!active) return null
  return <button className={compact ? 'work-quiet-button work-run-stop' : 'btn btn--sm'} type="button"
    aria-label={stopping ? '正在停止任务' : '停止任务'} aria-busy={stopping} title={stopping ? '正在停止任务' : '停止当前任务'}
    disabled={!controller.ready || stopping} onClick={() => {
    if (stopping) return
    void controller.stop().catch(reportError)
  }}>
    {stopping ? <Spinner size={13} /> : <Icon name="stop" size={13} />}
    {compact ? stopping ? '停止中' : '停止' : stopping ? '正在停止…' : '停止任务'}
  </button>
}

/** Single unified run status bar, docked seamlessly to the top of the composer
 * (or standalone above archived notices) so scroll content never shifts height. */
export function SessionRunStatus({
  controller,
  openActivity,
  docked = false,
  pendingPanel,
  pendingControls,
  hasPending = false,
  pendingCollapsed = false,
  pendingCount = 0
}: {
  controller: SessionController
  openActivity?: (toolId: string) => void
  docked?: boolean
  pendingPanel?: JSX.Element | null
  pendingControls?: JSX.Element | null
  hasPending?: boolean
  pendingCollapsed?: boolean
  pendingCount?: number
}): JSX.Element | null {
  const live = useSessionRunFeedback(controller)
  const dockedPending = docked && hasPending
  const showTray = live.active || dockedPending
  const presence = useMotionPresence(showTray)
  const feedback = useMotionValue(showTray ? live : null)
  const activeFeedback = feedback ?? live
  const runningTool = activeFeedback.running
  const target = runningTool ? sessionToolTarget(runningTool, controller.workspacePath) : ''
  const fullTarget = runningTool ? sessionToolTarget(runningTool, undefined, true) : ''
  const activityLabel = runningTool ? toolDisplayName(runningTool.name) : ''
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: live.active && Boolean(fullTarget),
    preferredSide: 'above',
    label: activityLabel,
    content: (
      <>
        <div className="logline-hover__heading"><strong>{activityLabel}</strong></div>
        <div className="logline-hover__target">{fullTarget}</div>
      </>
    )
  })
  if (!presence.present || !feedback) return null

  const { waiting, waitingIcon, isSourceWaitOnly, elapsed, phase, label, namePrefix, dependency, sweep } = feedback
  const detail = phase === 'stopping'
    ? '正在停止当前任务，已生成的内容会保留。'
    : phase === 'preparing'
      ? '正在连接任务会话，准备开始执行。'
      : phase === 'waiting'
        ? isSourceWaitOnly
          ? '正在等待其他任务完成，完成后自动复核并继续。'
          : docked
            ? pendingCollapsed
              ? '请展开并处理当前确认或补充请求，任务会继续执行。'
              : '请在上方处理当前确认或补充请求，任务会继续执行。'
            : '请回复上方的问题或确认请求，任务会继续执行。'
        : phase === 'compacting'
          ? '正在整理上下文，完成后继续当前任务。'
          : dependency
            ? dependency.detail
            : phase === 'thinking'
              ? 'Agent 已开始分析任务，结果会接着显示在这里。'
              : phase === 'generating'
                ? '回复正在生成，可以随时停止。'
                : phase === 'tool'
                  ? target || '正在执行操作，点击可查看活动详情。'
                  : feedback.seconds >= 15
                    ? '暂未收到回复内容，可以继续等待或停止任务。'
                    : '任务已发送，正在等待首个响应。'

  const controls = (
    <>
      {dockedPending ? pendingControls : null}
      {live.active ? (
        <span className="work-run-status__elapsed" title="本轮累计用时（含等待）">
          {elapsed}
        </span>
      ) : null}
      <SessionRootStop controller={controller} compact />
    </>
  )
  const stageTitle = dependency?.detail ?? (!runningTool ? detail : undefined)
  const stageAriaLabel = dependency?.accessibleLabel ?? '任务运行状态'
  const renderedPendingPanel = dockedPending && !pendingCollapsed ? pendingPanel : null

  const tray = (
    <div
      className={`work-run-status${docked ? ' work-run-status--docked' : ''}`}
      data-current-run-feedback={live.active ? 'true' : undefined}
      data-state={waiting || dockedPending ? 'waiting' : 'running'}
      data-phase={phase}
      aria-label="Agent 执行反馈"
      title={!runningTool ? detail : undefined}
    >
      <span className="work-run-status__indicator" aria-hidden="true">
        {waiting || dockedPending ? <Icon name={waitingIcon} size={14} /> : <Spinner size={13} />}
      </span>
      <div className="work-run-status__body" data-feedback-sweep={sweep}>
        {namePrefix ? <strong className="work-run-status__name" title={namePrefix}>{namePrefix}</strong> : null}
        <span
          className="work-run-status__stage"
          role="status"
          aria-live={live.active ? 'polite' : 'off'}
          aria-atomic="true"
          aria-label={stageAriaLabel}
          title={stageTitle}
        >
          {dockedPending && pendingCount > 1 ? `待处理 ${pendingCount} 项` : label}
        </span>
        {runningTool ? (
          <>
            <span className="work-run-status__sep" aria-hidden="true">·</span>
            <button
              {...triggerProps}
              type="button"
              className="work-run-status__activity"
              aria-label="查看正在执行的活动"
              onClick={() => openActivity?.(runningTool.id)}
            >
              <span>{detail}</span>
              <Icon name="chevron-right" size={12} />
            </button>
          </>
        ) : dependency ? (
          <>
            <span className="work-run-status__sep" aria-hidden="true">·</span>
            <span className="work-run-status__detail" title={dependency.detail}>{dependency.detail}</span>
          </>
        ) : null}
      </div>
      <div className="work-run-status__controls">
        {controls}
      </div>
    </div>
  )

  return (
    <>
      <div
        {...presence.motionProps}
        className={`work-run-status-tray${docked ? ' work-run-status-tray--docked' : ''}${dockedPending ? ' work-run-status-tray--pending' : ''}${dockedPending && pendingCollapsed ? ' is-collapsed' : ''}`}
      >
        <div className="work-run-status-tray__inner">
          {/* The request card leads and the status row closes the tray: the decision
              buttons stay directly under the content they belong to, while the pager
              and run controls move with the status row instead of crowding the card. */}
          {renderedPendingPanel ? (
            <div className="work-pending-dock">
              {renderedPendingPanel}
            </div>
          ) : null}
          {tray}
        </div>
      </div>
      {tooltip}
    </>
  )
}
