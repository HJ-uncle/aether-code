import type { JSX } from 'react'
import { useSecondClock } from '@renderer/core/shared-second-clock'
import { useSessionRunFeedback } from './SessionRunFeedback'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { formatSessionElapsed } from './elapsed'
import { type SessionController, reportError } from '../sessions/session-presentation'

function canShowRootStop(controller: SessionController): boolean {
  const terminal = controller.currentRun && !['running', 'waiting'].includes(controller.currentRun.status)
  return Boolean(controller.pendingInitialStart || controller.launching || !terminal &&
    (controller.streaming || controller.stopping || controller.pending.length > 0 || ['running', 'waiting'].includes(controller.activeTask?.status ?? '')))
}

/** Root cancellation stays discoverable when the conversation pane is hidden. */
export function SessionRootStop({ controller, compact = false }: { controller: SessionController; compact?: boolean }): JSX.Element | null {
  const stopping = controller.stopping
  if (!canShowRootStop(controller)) return null
  return <button className={compact ? 'work-run-stop' : 'btn btn--sm'} type="button"
    aria-label={stopping ? '正在停止任务' : '停止任务'} aria-busy={stopping} title={stopping ? '正在停止任务' : '停止任务'}
    disabled={!controller.ready || stopping} onClick={() => {
    if (stopping) return
    void controller.stop().catch(reportError)
  }}>
    {stopping ? <Spinner size={13} /> : compact ? (
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <rect x="8" y="8" width="8" height="8" rx="1.6" />
      </svg>
    ) : <Icon name="stop" size={13} />}
    {!compact && (stopping ? '正在停止…' : '停止任务')}
  </button>
}

/** Single unified run status bar, docked seamlessly to the top of the composer
 * (or standalone above archived notices) so scroll content never shifts height. */
export function SessionRunStatus({
  controller,
  docked = false,
  visible = true,
  pendingPanel,
  pendingControls,
  cancellation = true,
  hasPending = false,
  pendingCollapsed = false
}: {
  controller: SessionController
  docked?: boolean
  visible?: boolean
  pendingPanel?: JSX.Element | null
  pendingControls?: JSX.Element | null
  cancellation?: boolean
  hasPending?: boolean
  pendingCollapsed?: boolean
}): JSX.Element | null {
  const live = useSessionRunFeedback()
  const dockedPending = docked && hasPending
  const showTray = (live.active && visible) || dockedPending
  const now = useSecondClock(live.active && showTray)
  const presence = useMotionPresence(showTray)
  const feedback = useMotionValue(showTray ? live : null)
  if (!presence.present || !feedback) return null

  const { waiting, waitingIcon, isSourceWaitOnly, startedAt, stage } = feedback
  const { phase, label } = stage
  const seconds = Math.max(0, Math.floor((now - (startedAt ?? now)) / 1000))
  const elapsed = formatSessionElapsed(seconds * 1000)
  const runningTool = stage.phase === 'tool' ? stage : undefined
  const dependency = stage.phase === 'waiting_children' ? stage : undefined
  const namePrefix = !runningTool?.subagent && controller.agentId && controller.agentIdentity.name
  const sweep = feedback.active && !waiting && phase !== 'stopping'
    ? (runningTool || dependency ? 'activity' : 'status') : undefined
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
          : phase === 'retrying'
            ? '上游模型服务繁忙，系统正在自动重试，可以随时停止。'
          : dependency
            ? dependency.detail
            : phase === 'thinking'
              ? 'Agent 已开始分析任务，结果会接着显示在这里。'
              : phase === 'generating'
                ? '回复正在生成，可以随时停止。'
                : phase === 'tool'
                  ? stage.detail
                  : seconds >= 15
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
      {cancellation ? <SessionRootStop controller={controller} compact /> : null}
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
        {waiting || dockedPending ? <Icon name={waitingIcon} size={14} /> : <Spinner size={13} variant="bars" />}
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
          {label}
        </span>
        {runningTool || dependency ? (
          <>
            <span className="work-run-status__sep" aria-hidden="true">·</span>
            <span className="work-run-status__detail" title={runningTool ? runningTool.fullTarget : dependency!.detail}>{detail}</span>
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
    </>
  )
}
