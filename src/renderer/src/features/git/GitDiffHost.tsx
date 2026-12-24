import { lazy, Suspense, useEffect, useSyncExternalStore, type JSX } from 'react'
import { getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { retainSessionGitStore } from '@renderer/core/git/session-git-store'
import { isSharedGitWorkspace, normalizeGitWorkspaceKey } from '@renderer/core/git/work-repository-selection'
import { useSessionState } from '../sessions/state'
import { Dialog } from '@renderer/ui/Dialog'
import { Spinner } from '@renderer/ui/ui-primitives'
import { closeGitDiff, getGitDiffRequest, subscribeGitDiffRequests } from './git-diff-navigation'
import './git-panel.css'

const GitDiff = lazy(() => import('./GitDiff').then(m => ({ default: m.GitDiff })))

/** A shared snapshot dialog replaces the retired editor-view registration. */
export function GitDiffHost(): JSX.Element | null {
  const request = useSyncExternalStore(subscribeGitDiffRequests, getGitDiffRequest)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const state = useSessionState(getEngineStorageKey())
  const sessionId = state.activeTaskId ?? state.homeSessionId
  const workspacePath = state.activeTaskId
    ? state.tasks.find(task => task.id === state.activeTaskId)?.workspacePath
    : state.homeWorkspacePath
  const sameProject = Boolean(
    request &&
    workspacePath &&
    isSharedGitWorkspace(workspacePath) &&
    isSharedGitWorkspace(request.target.root) &&
    normalizeGitWorkspaceKey(workspacePath) === normalizeGitWorkspaceKey(request.target.root)
  )
  const current = Boolean(
    request && request.source === source && (request.sessionId === sessionId || sameProject)
  )
  useEffect(() => request && current ? retainSessionGitStore(request.store, request.sessionId) : undefined, [request, current])
  useEffect(() => { if (request && !current) closeGitDiff(request.id) }, [request, current])
  if (!request || !current) return null
  const close = (): void => closeGitDiff(request.id)
  return <Dialog open title="文件差异" width={1100} onClose={close}>
    <div style={{ height: 'min(70vh, 760px)', minHeight: 280 }}>
      <Suspense fallback={<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}><Spinner size={18} /></div>}>
        <GitDiff key={request.id} store={request.store} path={request.path} staged={request.staged} onClose={close} />
      </Suspense>
    </div>
  </Dialog>
}
