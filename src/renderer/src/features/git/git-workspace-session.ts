import { getEngineStorageKey } from '@renderer/core/engine/source'
import {
  isSharedGitWorkspace,
  normalizeGitWorkspaceKey
} from '@renderer/core/git/work-repository-selection'
import { getSessionState } from '../sessions/state'

/** Allows live-sync invalidation from any session bound to the same absolute project directory. */
export function sessionMatchesGitWorkspace(
  eventSessionId: string,
  activeSessionId: string,
  workspacePath: string | null | undefined
): boolean {
  if (eventSessionId === activeSessionId) return true
  if (!workspacePath || !isSharedGitWorkspace(workspacePath)) return false
  const target = normalizeGitWorkspaceKey(workspacePath)
  const state = getSessionState(getEngineStorageKey())
  if (state.homeSessionId === eventSessionId && state.homeWorkspacePath) {
    return (
      isSharedGitWorkspace(state.homeWorkspacePath) &&
      normalizeGitWorkspaceKey(state.homeWorkspacePath) === target
    )
  }
  const task = state.tasks.find((item) => item.id === eventSessionId)
  return Boolean(
    task?.workspacePath &&
      isSharedGitWorkspace(task.workspacePath) &&
      normalizeGitWorkspaceKey(task.workspacePath) === target
  )
}
