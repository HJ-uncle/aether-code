import type { RootRun } from '@shared/root-run'
import type { PendingInteraction } from './pending'

export interface WaitingStreamTransition {
  /** Stream ID currently parked on a durable `waiting` run, or null when active/cleared. */
  waitingStreamId: string | null
  /** Explicit `streaming` flag update for this run frame, or null to keep unchanged. */
  streaming: boolean | null
}

/**
 * Resolve how an incoming `__run__` frame on the active SSE stream affects
 * `streaming` and the parked-waiting stream tracker.
 *
 * Once the engine publishes `status: 'waiting'`, the durable pending request is
 * already persisted and rendered as an actionable card; keeping `streaming` true
 * until the trailing SSE `done` frame arrives (or forever if the stream stalls
 * before closing) locks the permission/question card buttons.
 */
export function transitionWaitingStream(input: {
  streamId: string
  activeStreamId: string | null
  currentWaitingStreamId: string | null
  runStatus: RootRun['status']
}): WaitingStreamTransition {
  const { streamId, activeStreamId, currentWaitingStreamId, runStatus } = input
  const isActiveStream = activeStreamId !== null && activeStreamId === streamId
  if (runStatus === 'waiting') {
    return {
      waitingStreamId: isActiveStream ? streamId : null,
      streaming: false
    }
  }
  if (runStatus === 'running') {
    return {
      waitingStreamId: currentWaitingStreamId === streamId ? null : currentWaitingStreamId,
      streaming: isActiveStream ? true : null
    }
  }
  return {
    waitingStreamId: currentWaitingStreamId === streamId ? null : currentWaitingStreamId,
    // A terminal __run__ frame is authoritative even when the trailing SSE
    // `done` frame is delayed (for example while the engine runs post-turn
    // auto-compaction). Release `streaming` immediately so sending and next-step
    // recommendations are not blocked by transport tail latency.
    streaming: isActiveStream ? false : null
  }
}

/**
 * Whether an active SSE stream should block submitting a pending response.
 * A parked stream whose run has already reached `waiting` is safe to detach
 * right before dispatching the `/chat` `toolResponse` resume request.
 */
export function hasBlockingPendingStream(activeStreamId: string | null, waitingStreamId: string | null): boolean {
  return Boolean(activeStreamId && activeStreamId !== waitingStreamId)
}

export interface PendingCardActionState {
  canRespond: boolean
  blocked: boolean
  blockedNotice: string | null
}

/**
 * Compute whether a pending permission/question card is currently actionable
 * and, when disabled for a non-submission reason on an active non-archived task,
 * return a concise status hint instead of silently graying out the buttons.
 */
export function resolvePendingCardActionState(input: {
  active: boolean
  archived: boolean
  ready: boolean
  historyReady: boolean
  streaming: boolean
  submitting: boolean
  pending: Pick<PendingInteraction, 'requestId' | 'runId'>
}): PendingCardActionState {
  const canRespond = !input.archived && input.ready && input.historyReady && !input.streaming
  const hasDurableIdentity = Boolean(input.pending.requestId && input.pending.runId)
  const blocked = !input.active || !canRespond || input.submitting || !hasDurableIdentity
  if (!blocked || input.submitting || !input.active || input.archived) {
    return { canRespond, blocked, blockedNotice: null }
  }
  if (!input.ready) {
    return { canRespond, blocked, blockedNotice: '引擎连接中，就绪后可操作…' }
  }
  return { canRespond, blocked, blockedNotice: '正在同步确认状态，请稍候…' }
}
