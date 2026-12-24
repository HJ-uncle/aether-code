import { subscribeEngineSource } from '../engine/source'
import { isSharedGitWorkspace, normalizeGitWorkspaceKey } from './work-repository-selection'

export interface GitActivitySnapshot {
  sessionId: string
  workspacePath?: string
  label: string
  detail: string
  /** Compact status summary shown beside the Git activity row. */
  statusLabel?: string
  updatedAt: number
}

const activities = new Map<string, GitActivitySnapshot>()
const listeners = new Set<() => void>()

function activityKey(sessionId: string, workspacePath?: string | null): string {
  if (workspacePath && isSharedGitWorkspace(workspacePath)) {
    return `repo:${normalizeGitWorkspaceKey(workspacePath)}`
  }
  return `session:${sessionId}`
}

function notify(): void {
  for (const listener of listeners) listener()
}

export function publishGitActivity(
  sessionId: string,
  activity: Omit<GitActivitySnapshot, 'sessionId' | 'workspacePath'> | null,
  workspacePath?: string | null
): void {
  const key = activityKey(sessionId, workspacePath)
  if (!activity) {
    if (!activities.delete(key)) return
  } else {
    const normalizedWorkspace = workspacePath && isSharedGitWorkspace(workspacePath)
      ? normalizeGitWorkspaceKey(workspacePath)
      : undefined
    const next: GitActivitySnapshot = {
      ...activity,
      sessionId,
      ...(normalizedWorkspace ? { workspacePath: normalizedWorkspace } : {})
    }
    const previous = activities.get(key)
    if (
      previous &&
      previous.label === next.label &&
      previous.detail === next.detail &&
      previous.statusLabel === next.statusLabel &&
      previous.updatedAt === next.updatedAt &&
      previous.workspacePath === next.workspacePath
    ) return
    activities.set(key, next)
  }
  notify()
}

export function getGitActivity(sessionId: string | null, workspacePath?: string | null): GitActivitySnapshot | null {
  if (workspacePath && isSharedGitWorkspace(workspacePath)) {
    const shared = activities.get(`repo:${normalizeGitWorkspaceKey(workspacePath)}`)
    if (shared) return shared
  }
  return sessionId ? activities.get(`session:${sessionId}`) ?? null : null
}

export function subscribeGitActivity(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

subscribeEngineSource(() => {
  if (!activities.size) return
  activities.clear()
  notify()
})
