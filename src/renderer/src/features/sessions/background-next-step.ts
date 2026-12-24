import { restoreChatSnapshot } from '@renderer/core/engine/chat-recovery'
import { checkDisplayHistory } from '@renderer/core/engine/display-history'
import { buildVersionFingerprint, fingerprintMatchesActivity } from '@renderer/core/engine/session-view-cache'
import { extractCompletedNextStepContext, type NextStepRecommendationContext } from '../conversation/next-step-recommendations'
import type { SessionTask } from './state'

// Match the completed foreground window, not the maximum number of rounds a
// running session may already have in memory. Never use this as a navigation index.
const TAIL_TURNS = 3

export function backgroundNextStepQuery(sessionId: string) {
  return { sessionId, initialDisplay: '1', displayMode: 'window', limit: String(TAIL_TURNS),
    groupRootFollowups: 'true', groupSteers: 'true', tailOnly: '1' }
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
