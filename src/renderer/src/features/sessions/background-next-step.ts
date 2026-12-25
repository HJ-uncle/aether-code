import { restoreChatSnapshot } from '@renderer/core/engine/chat-recovery'
import { checkDisplayHistory } from '@renderer/core/engine/display-history'
import { buildVersionFingerprint, fingerprintMatchesActivity } from '@renderer/core/engine/session-view-cache'
import { extractCompletedNextStepContext, type NextStepRecommendationContext } from '../conversation/next-step-recommendations'
import type { SessionTask } from './state'

// Match the completed foreground window, not the maximum number of rounds a
// running session may already have in memory. Never use this as a navigation index.
const TAIL_TURNS = 3

export const BACKGROUND_NEXT_STEP_DELAYS_MS = [350, 1500, 4000, 10000] as const

const NON_RETRYABLE_CODES = new Set([400, 40001, 401, 40100, 403, 40300, 404, 40400, 413, 41301, 501, 50101])

export function backgroundNextStepQuery(sessionId: string) {
  return { sessionId, initialDisplay: '1', displayMode: 'window', limit: String(TAIL_TURNS),
    groupRootFollowups: 'true', groupSteers: 'true', tailOnly: '1', recommendationTail: '1' }
}

/** Return the delay before the next background attempt, or null once retries are exhausted. */
export function nextBackgroundNextStepDelayMs(attemptIndex: number): number | null {
  return attemptIndex >= 0 && attemptIndex < BACKGROUND_NEXT_STEP_DELAYS_MS.length
    ? BACKGROUND_NEXT_STEP_DELAYS_MS[attemptIndex]
    : null
}

/** Retry transient conflicts (409/40901), rate limits, 5xx and transport errors,
 * but never hammer permanent client/size/unsupported failures. */
export function isRetryableBackgroundNextStepError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  if (typeof code !== 'number' || !Number.isFinite(code)) return true
  if (NON_RETRYABLE_CODES.has(code)) return false
  if (code === 408 || code === 409 || code === 40901 || code === 429) return true
  if (code >= 400 && code < 500) return false
  if (code >= 40000 && code < 50000) return false
  return true
}

export function recommendationVersion(task?: SessionTask): string | undefined {
  const activity = task?.activity
  if (!task || task.archived || task.status !== 'done' || activity?.status !== 'succeeded') return
  return JSON.stringify([activity.runId, activity.attemptId, activity.seq, activity.version])
}

export function backgroundNextStepContext(raw: unknown, task: SessionTask): NextStepRecommendationContext | null {
  const page = checkDisplayHistory(raw, undefined, TAIL_TURNS)
  const runs = page.rootRuns, run = runs?.at(-1)
  if (!runs || !run || run.status !== 'succeeded' || runs.some(item => item.sessionId !== task.id) ||
    !fingerprintMatchesActivity(buildVersionFingerprint(run, null), task.activity) ||
    run.userMessageId !== page.turns.at(-1)?.userMessageId || run.userMessageId !== page.loadedTurnIds.at(-1) ||
    !page.messages.some(row => row.role === 'assistant' && row.id === run.assistantMessageId)) return null

  // Preserve finalResult and run metadata (including media exclusions). A raw
  // replay can concatenate intermediate output and produce a different cache key.
  const { messages } = restoreChatSnapshot({ schemaVersion: 1, source: 'persisted', sessionId: task.id,
    eventId: null, finished: true, projection: [], history: page.messages, run, runs, changes: [], todos: [] })
  const context = extractCompletedNextStepContext(messages, task.id)
  return context?.messageId === run.assistantMessageId ? context : null
}
