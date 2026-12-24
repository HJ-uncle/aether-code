import { createContext, use, useEffect, useState, type JSX, type ReactNode } from 'react'
import { isSupersededRunningTool } from '@renderer/core/engine/chat-timeline'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { toolDisplayName } from '@renderer/core/engine/tool-labels'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { sessionSubagentName } from '../collaboration/subagents'
import { sessionDependencyProgress } from '../sessions/dependency-progress'
import type { SessionController } from '../sessions/session-presentation'
import { SESSION_THINKING_LABEL, sessionMessageThinking, sessionToolTarget } from './message-timeline'
import { sessionMessageRunning } from './tool-presentation'
import { sessionWaitingStatus } from './waiting-status'

export function toolFeedback(tool: ToolActivity, workspacePath?: string | null) {
  const name = tool.name === 'subagent' || tool.subagent || tool.subagentRef ? sessionSubagentName(tool) : undefined
  return {
    phase: 'tool' as const, toolId: tool.id, label: `${name ?? toolDisplayName(tool.name)}…`,
    detail: sessionToolTarget(tool, workspacePath) || '正在执行操作。',
    fullTarget: sessionToolTarget(tool, undefined, true), subagent: Boolean(name)
  }
}

export type Stage = ReturnType<typeof toolFeedback>
  | { phase: 'waiting_children'; label: string; detail: string; accessibleLabel: string }
  | { phase: 'waiting'; label: string; icon: ReturnType<typeof sessionWaitingStatus>['icon']; detail?: undefined }
  | { phase: 'preparing' | 'stopping' | 'compacting' | 'retrying' | 'thinking' | 'generating' | 'processing'; label: string; detail?: undefined }

export function stageText(stage: Stage): string {
  return stage.detail ? `${stage.label} · ${stage.detail}` : stage.label
}

function runFeedback(controller: SessionController, pendingCount: number) {
  const waiting = controller.pending.length > 0
  const recovering = !controller.ready || Boolean(controller.historyRecovery &&
    (controller.historyRecovery.phase === 'blocked' || controller.historyRecovery.failures > 0 &&
      ['connecting', 'retrying'].includes(controller.historyRecovery.phase)))
  const message = controller.messages.findLast(item => item.role === 'assistant')
  const terminal = !controller.launching && message?.run && !sessionMessageRunning(message)
  const active = !recovering && !terminal && (controller.pendingInitialStart || controller.launching || controller.streaming || controller.stopping || waiting)
  const current = message && (controller.stopping || sessionMessageRunning(message)) ? message : null
  const startedAt = current?.run?.startedAt ?? current?.startedAt ?? current?.createdAt
    ?? (controller.launching ? controller.activeTask?.createdAt : undefined)
  const pendingAsk = controller.pending.filter(item => item.kind === 'ask').length
  const pendingSourceWait = controller.pending.filter(item => item.kind === 'permission' && item.sourceChange?.wait).length
  const pendingPermission = controller.pending.filter(item => item.kind === 'permission' && !item.sourceChange?.wait).length
  const waitingStatus = sessionWaitingStatus(pendingAsk, pendingPermission, pendingSourceWait)
  const isSourceWaitOnly = pendingSourceWait > 0 && !pendingAsk && !pendingPermission

  function resolveStage(): Stage {
    if (controller.stopping) return { phase: 'stopping', label: '正在停止任务…' }
    if (controller.launching) return { phase: 'preparing', label: '正在准备任务…' }
    if (waiting) return { phase: 'waiting', icon: waitingStatus.icon, label: pendingCount > 1 ? `待处理 ${pendingCount} 项` : waitingStatus.label }
    if (current?.run?.compaction?.phase === 'running') return { phase: 'compacting', label: '正在自动压缩上下文…' }
    if (current?.capacityRetry) return { phase: 'retrying', label: `模型服务繁忙，正在重试（${current.capacityRetry}/3）` }
    const dependency = sessionDependencyProgress(current?.run)
    if (dependency) return { phase: 'waiting_children', ...dependency }
    const running = current?.tools.findLast(tool =>
      tool.state === 'running' && isVisibleToolActivity(tool) && !isSupersededRunningTool(current, tool))
    if (running) return toolFeedback(running, controller.workspacePath)
    if (current && sessionMessageThinking(current)) return { phase: 'thinking', label: SESSION_THINKING_LABEL }
    // An earlier progress note is not fresh output after a tool has finished.
    if (current?.content && (!current.items?.length || current.items.at(-1)?.kind === 'content')) {
      return { phase: 'generating', label: '正在生成回复…' }
    }
    return { phase: 'processing', label: '等待 Agent 响应…' }
  }

  return { active, waiting, waitingIcon: waitingStatus.icon, isSourceWaitOnly, startedAt,
    messageId: current?.id, runId: current?.run?.runId, sessionId: controller.activeTask?.id, stage: resolveStage() }
}

type Feedback = ReturnType<typeof runFeedback>
const FeedbackContext = createContext<Feedback | null>(null)

// Only bridge a brief gap after an activity. Never defer a decision, a new tool,
// a terminal event or another run. Streaming updates must not restart the timer.
function useStableStage(live: Feedback, scope: string): Stage {
  const { stage } = live
  const [previous, setPrevious] = useState<{ key: string; stage: Stage } | null>(null)
  const key = live.active && live.messageId ? JSON.stringify([scope, live.runId, live.messageId]) : null
  const hold = previous && previous.key === key && stage.phase === 'processing'
  useEffect(() => {
    if (!hold) return
    const timer = window.setTimeout(() => setPrevious(null), 240)
    return () => window.clearTimeout(timer)
  }, [hold])
  if (hold) return previous.stage
  if (key && (stage.phase === 'tool' || stage.phase === 'thinking')) {
    const last = previous?.stage
    if (previous?.key !== key || last?.phase !== stage.phase || last.label !== stage.label ||
      stage.phase === 'tool' && last.phase === 'tool' && (last.toolId !== stage.toolId || last.detail !== stage.detail || last.fullTarget !== stage.fullTarget)) {
      setPrevious({ key, stage })
    }
  } else if (previous) setPrevious(null)
  return stage
}

export function SessionRunFeedbackProvider({ controller, scope, pendingCount, children }: {
  controller: SessionController; scope: string; pendingCount: number; children: ReactNode
}): JSX.Element {
  const live = runFeedback(controller, pendingCount)
  const stage = useStableStage(live, scope)
  return <FeedbackContext.Provider value={{ ...live, stage }}>{children}</FeedbackContext.Provider>
}

export function useSessionRunFeedback(): Feedback {
  const feedback = use(FeedbackContext)
  if (!feedback) throw new Error('SessionRunStatus requires SessionRunFeedbackProvider')
  return feedback
}

// React 19's use() lets historical turns skip the live subscription entirely.
export function useMessageStage(running: boolean, sessionId: string, messageId: string): Stage | undefined {
  const feedback = running ? use(FeedbackContext) : null
  return feedback?.active && feedback.sessionId === sessionId && feedback.messageId === messageId ? feedback.stage : undefined
}
