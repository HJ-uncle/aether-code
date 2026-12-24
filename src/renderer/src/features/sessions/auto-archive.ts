import type { AutoArchiveInactiveDays } from '@shared/ipc'
import type { SessionTask } from './state'

const MS_PER_DAY = 86_400_000

/**
 * Selects idle non-archived sessions eligible for automatic archiving.
 * Strictly skips the active session, pinned sessions, running/waiting sessions,
 * unread sessions, and sessions carrying an unsent draft, attachment, or source.
 */
export function selectAutoArchiveCandidateIds(
  tasks: readonly SessionTask[],
  activeTaskId: string | null,
  thresholdDays: AutoArchiveInactiveDays | number,
  now = Date.now()
): string[] {
  if (!Number.isFinite(thresholdDays) || thresholdDays <= 0) return []
  const cutoff = now - thresholdDays * MS_PER_DAY
  const ids: string[] = []
  for (const task of tasks) {
    if (task.archived) continue
    if (task.id === activeTaskId) continue
    if (task.pinned) continue
    if (task.status === 'running' || task.status === 'waiting') continue
    if (task.completionUnread) continue
    if (task.draft.trim().length > 0) continue
    if (task.attachments.length > 0 || task.sources.length > 0) continue
    if (typeof task.updatedAt !== 'number' || !Number.isFinite(task.updatedAt) || task.updatedAt <= 0) continue
    if (task.updatedAt < cutoff) ids.push(task.id)
  }
  return ids
}
