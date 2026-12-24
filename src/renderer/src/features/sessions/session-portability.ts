import type {
  ClientSessionShellMetadata,
  SessionImportPickResult,
  SessionImportResult
} from '@shared/session-portability'
import {
  getEngineSource,
  getEngineStorageKey,
  getExpectedEngine,
  isRemoteEngine,
  sessionStorageKey
} from '@renderer/core/engine/source'
import { invalidateHistoryRuntimeCache } from '@renderer/core/engine/history-runtime-cache'
import { forgetCommandSession } from '@renderer/core/engine/command-job-store'
import { sessionViewCache } from '@renderer/core/engine/session-view-cache'
import { allowRoot, invalidateSessionFileTarget } from '@renderer/core/workspace/fs-client'
import { canvasStorageKey, forgetCanvasBoard } from '../canvas/canvas-board'
import { forgetSubagentPanelMemory } from '../collaboration/SubagentsPanel'
import { forgetConversationViewCache } from '../conversation/ConversationView'
import { nextStepEngineScope } from '../conversation/next-step-store'
import { removePendingSession } from '../history/pending-sessions'
import {
  normalizeProjectPath,
  patchProjectPreferences,
  PROJECT_PREFERENCES_KEY,
  readProjectPreferences
} from '../projects/project-preferences'
import {
  flushSessionDrafts,
  getSessionDraft,
  getSessionState,
  removeSessionTask,
  updateSessionDraft,
  updateSessionState,
  type SessionTask
} from './state'

export const SESSION_IMPORTED_EVENT = 'aether:session-imported'

export type SessionPortabilityDialogRequest =
  | { kind: 'export'; sessionId: string }
  | { kind: 'import'; file?: SessionImportPickResult }

const requestListeners = new Set<(req: SessionPortabilityDialogRequest) => void>()

export function requestSessionExportDialog(sessionId: string): void {
  for (const listener of requestListeners) listener({ kind: 'export', sessionId })
}

export function requestSessionImportDialog(file?: SessionImportPickResult): void {
  for (const listener of requestListeners) listener({ kind: 'import', file })
}

export function subscribeSessionPortabilityRequests(
  listener: (req: SessionPortabilityDialogRequest) => void
): () => void {
  requestListeners.add(listener)
  return () => { requestListeners.delete(listener) }
}

export function formatBundleBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function collectRegisteredProjectPaths(source = getEngineStorageKey()): string[] {
  const storageKey = sessionStorageKey(PROJECT_PREFERENCES_KEY, source)
  const prefs = readProjectPreferences(storageKey)
  const seen = new Map<string, string>()
  for (const p of prefs.registeredPaths) {
    const key = normalizeProjectPath(p)
    if (!seen.has(key)) seen.set(key, p)
  }
  for (const task of getSessionState(source).tasks) {
    if (!task.workspacePath) continue
    const key = normalizeProjectPath(task.workspacePath)
    if (!seen.has(key)) seen.set(key, task.workspacePath)
  }
  return [...seen.values()]
}

function asClientShellMetadata(raw: unknown): ClientSessionShellMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.schemaVersion !== 1) return null
  return record as unknown as ClientSessionShellMetadata
}

export async function collectClientShellMetadata(
  source: string,
  taskId: string
): Promise<ClientSessionShellMetadata | undefined> {
  flushSessionDrafts(source)
  const task = getSessionState(source).tasks.find(item => item.id === taskId)
  if (!task) return undefined
  const draft = getSessionDraft(source, taskId)

  let canvasBoardSerialized: string | null = null
  try {
    const key = canvasStorageKey(source, taskId)
    const read = await window.aether.canvasBoard.read(key, null)
    if (read?.serialized) canvasBoardSerialized = read.serialized
  } catch {
    // Canvas board is optional; never block session export.
  }

  let projectName: string | undefined
  if (task.workspacePath) {
    const storageKey = sessionStorageKey(PROJECT_PREFERENCES_KEY, source)
    const prefs = readProjectPreferences(storageKey)
    projectName = prefs.names[normalizeProjectPath(task.workspacePath)]
  }

  return {
    schemaVersion: 1,
    title: task.title,
    pinned: task.pinned,
    labelColor: task.labelColor,
    archived: task.archived,
    archivedAt: task.archivedAt,
    draft: draft.text || task.draft || undefined,
    modelId: task.modelId || undefined,
    agentId: task.agentId,
    agentLocked: task.agentLocked,
    resources: task.resources ? { ...task.resources } : undefined,
    canvasBoardSerialized,
    projectName,
    forkedFrom: task.forkedFrom ? { ...task.forkedFrom } : undefined
  }
}

export function invalidateRendererSessionCaches(source: string, sessionId: string): void {
  invalidateHistoryRuntimeCache(sessionId)
  forgetCommandSession(sessionId)
  forgetConversationViewCache(sessionId)
  forgetSubagentPanelMemory(sessionId)
  invalidateSessionFileTarget(sessionId)
  removePendingSession(sessionId)
  sessionViewCache.invalidate(getEngineSource(), source, sessionId)
  if (typeof localStorage !== 'undefined') {
    try {
      forgetCanvasBoard(localStorage, source, sessionId)
    } catch { /* ignore */ }
  }
  void window.aether?.nextStepCache?.deleteSession(nextStepEngineScope(source), sessionId).catch(() => undefined)
}

export interface ClientSessionRollbackSnapshot {
  sessionId: string
  previousTask: SessionTask | null
  previousCanvasSerialized: string | null
  wasActive: boolean
}

export async function captureClientRollbackSnapshot(
  source: string,
  sessionId: string
): Promise<ClientSessionRollbackSnapshot> {
  flushSessionDrafts(source)
  const state = getSessionState(source)
  const existing = state.tasks.find(item => item.id === sessionId) ?? null
  let previousCanvasSerialized: string | null = null
  if (existing) {
    try {
      const read = await window.aether.canvasBoard.read(canvasStorageKey(source, sessionId), null)
      if (read?.serialized) previousCanvasSerialized = read.serialized
    } catch { /* ignore */ }
  }
  return {
    sessionId,
    previousTask: existing ? { ...existing } : null,
    previousCanvasSerialized,
    wasActive: state.activeTaskId === sessionId
  }
}

export async function applyImportedSessionToClient(
  source: string,
  result: SessionImportResult,
  options: {
    fallbackTitle?: string
    onOpen?: (sessionId: string) => void
  } = {}
): Promise<void> {
  const { sessionId } = result
  const meta = asClientShellMetadata(result.clientMetadata)

  invalidateRendererSessionCaches(source, sessionId)

  // Restore canvas board if included in client metadata.
  if (meta?.canvasBoardSerialized) {
    try {
      const parsed = JSON.parse(meta.canvasBoardSerialized) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        await window.aether.canvasBoard.write(canvasStorageKey(source, sessionId), parsed)
      }
    } catch { /* ignore malformed canvas data */ }
  } else if (result.overwroteExisting) {
    await window.aether.canvasBoard.remove(canvasStorageKey(source, sessionId)).catch(() => undefined)
  }

  // Authorize workspace root in local mode so file tree / explorer works immediately.
  if (result.workspacePath && !isRemoteEngine()) {
    await allowRoot(result.workspacePath).catch(() => undefined)
  }

  // Register custom project display name if provided and not yet set.
  if (result.workspacePath && meta?.projectName) {
    const storageKey = sessionStorageKey(PROJECT_PREFERENCES_KEY, source)
    const prefs = readProjectPreferences(storageKey)
    const normalized = normalizeProjectPath(result.workspacePath)
    if (!prefs.names[normalized]) {
      patchProjectPreferences(storageKey, current => ({
        names: { ...current.names, [normalized]: meta.projectName! }
      }))
    }
  }

  const now = Date.now()
  updateSessionState(source, state => {
    const existing = state.tasks.find(item => item.id === sessionId)
    const resolvedTitle = meta?.title?.trim() || options.fallbackTitle?.trim() || existing?.title || '导入的会话'
    const nextTask: SessionTask = {
      id: sessionId,
      title: resolvedTitle,
      autoTitle: 'settled',
      draft: meta?.draft ?? '',
      status: result.restoredMessages > 0 ? 'done' : 'draft',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      pinned: meta?.pinned ?? existing?.pinned,
      labelColor: meta?.labelColor ?? existing?.labelColor,
      archived: meta?.archived ?? false,
      archivedAt: meta?.archivedAt,
      workspacePath: result.workspacePath,
      modelId: meta?.modelId ?? existing?.modelId ?? state.homeModelId ?? '',
      attachments: [],
      sources: [],
      agentId: meta?.agentId ?? existing?.agentId,
      agentLocked: meta?.agentLocked ?? (result.restoredMessages > 0 ? true : undefined),
      resources: meta?.resources ?? existing?.resources,
      forkedFrom: meta?.forkedFrom
    }
    const remaining = state.tasks.filter(item => item.id !== sessionId)
    return {
      ...state,
      tasks: [nextTask, ...remaining]
    }
  })

  if (meta?.draft !== undefined) {
    updateSessionDraft(source, sessionId, meta.draft, [])
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_IMPORTED_EVENT, {
      detail: { sessionId, source, overwroteExisting: result.overwroteExisting }
    }))
  }

  options.onOpen?.(sessionId)
}

export async function rollbackImportedSessionInClient(
  source: string,
  txId: string,
  snapshot: ClientSessionRollbackSnapshot,
  options: { onOpen?: (sessionId: string) => void } = {}
): Promise<void> {
  await window.aether.sessionPortability.rollbackImport({
    expectedEngine: getExpectedEngine(),
    txId
  })

  const { sessionId, previousTask, previousCanvasSerialized } = snapshot
  invalidateRendererSessionCaches(source, sessionId)

  if (previousCanvasSerialized) {
    try {
      const parsed = JSON.parse(previousCanvasSerialized) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        await window.aether.canvasBoard.write(canvasStorageKey(source, sessionId), parsed)
      }
    } catch { /* ignore */ }
  } else {
    await window.aether.canvasBoard.remove(canvasStorageKey(source, sessionId)).catch(() => undefined)
  }

  if (previousTask) {
    updateSessionState(source, state => ({
      ...state,
      tasks: [previousTask, ...state.tasks.filter(item => item.id !== sessionId)]
    }))
    updateSessionDraft(source, sessionId, previousTask.draft ?? '', previousTask.mentions ?? [])
    if (previousTask.workspacePath && !isRemoteEngine()) {
      await allowRoot(previousTask.workspacePath).catch(() => undefined)
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SESSION_IMPORTED_EVENT, {
        detail: { sessionId, source, rolledBack: true }
      }))
    }
    options.onOpen?.(sessionId)
  } else {
    removeSessionTask(source, sessionId)
  }
}
