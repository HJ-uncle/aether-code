import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storageMap = new Map<string, string>()
const canvasStore = new Map<string, string>()
const dispatchedEvents: Array<{ type: string; detail: unknown }> = []
const rollbackMock = vi.fn(async () => ({
  txId: 'tx-undo-1',
  sessionId: 'sess-overwrite',
  restoredPreviousSession: true,
  restoredWorkspaceFiles: 1
}))
const deleteNextStepSessionMock = vi.fn(async () => undefined)
const allowRootMock = vi.fn(async () => undefined)

vi.mock('@renderer/core/engine/history-runtime-cache', () => ({
  invalidateHistoryRuntimeCache: vi.fn()
}))
vi.mock('@renderer/core/engine/command-job-store', () => ({
  forgetCommandSession: vi.fn()
}))
vi.mock('@renderer/core/engine/session-view-cache', () => ({
  sessionViewCache: { invalidate: vi.fn() }
}))
vi.mock('@renderer/core/workspace/fs-client', () => ({
  allowRoot: (...args: unknown[]) => allowRootMock(...args),
  invalidateSessionFileTarget: vi.fn()
}))
vi.mock('@renderer/features/canvas/canvas-board', () => ({
  canvasStorageKey: (source: string, sessionId: string) => `aether.work.canvas.v1:${source}:${sessionId}`,
  forgetCanvasBoard: vi.fn()
}))
vi.mock('@renderer/features/collaboration/SubagentsPanel', () => ({
  forgetSubagentPanelMemory: vi.fn()
}))
vi.mock('@renderer/features/conversation/ConversationView', () => ({
  forgetConversationViewCache: vi.fn()
}))
vi.mock('@renderer/features/history/pending-sessions', () => ({
  removePendingSession: vi.fn()
}))

import { getSessionState, updateSessionState } from '../sessions/state'
import {
  applyImportedSessionToClient,
  captureClientRollbackSnapshot,
  collectClientShellMetadata,
  formatBundleBytes,
  invalidateRendererSessionCaches,
  rollbackImportedSessionInClient,
  SESSION_IMPORTED_EVENT
} from '../sessions/session-portability'

describe('renderer session-portability client state roundtrip', () => {
  const source = ''

  beforeEach(() => {
    storageMap.clear()
    canvasStore.clear()
    dispatchedEvents.length = 0
    rollbackMock.mockClear()
    allowRootMock.mockClear()
    deleteNextStepSessionMock.mockClear()

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v) },
      removeItem: (k: string) => { storageMap.delete(k) },
      clear: () => { storageMap.clear() }
    })

    vi.stubGlobal('window', {
      dispatchEvent: (ev: { type: string; detail?: unknown }) => {
        dispatchedEvents.push({ type: ev.type, detail: ev.detail })
        return true
      },
      aether: {
        canvasBoard: {
          read: async (key: string) => ({ serialized: canvasStore.get(key) ?? null, migrated: false, removedLegacy: false, error: null }),
          write: async (key: string, payload: Record<string, unknown>) => { canvasStore.set(key, JSON.stringify(payload)) },
          remove: async (key: string) => { canvasStore.delete(key) }
        },
        nextStepCache: {
          deleteSession: deleteNextStepSessionMock
        },
        sessionPortability: {
          rollbackImport: rollbackMock
        }
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('formats byte sizes cleanly', () => {
    expect(formatBundleBytes(0)).toBe('0 B')
    expect(formatBundleBytes(512)).toBe('512 B')
    expect(formatBundleBytes(1536)).toBe('1.5 KB')
    expect(formatBundleBytes(2.5 * 1024 * 1024)).toBe('2.5 MB')
  })

  it('collects metadata, overwrites existing session on import, and restores exact previous state on rollback', async () => {
    // Seed existing session + canvas
    updateSessionState(source, state => ({
      ...state,
      activeTaskId: 'sess-overwrite',
      tasks: [{
        id: 'sess-overwrite',
        title: 'Old Local Title',
        draft: 'old draft',
        status: 'done',
        createdAt: 1000,
        updatedAt: 2000,
        pinned: true,
        labelColor: 'blue',
        workspacePath: '/local/old-repo',
        modelId: 'model-old',
        attachments: [],
        sources: []
      }]
    }))
    canvasStore.set('aether.work.canvas.v1::sess-overwrite', JSON.stringify({ nodes: [{ id: 'old-node' }] }))

    const collected = await collectClientShellMetadata(source, 'sess-overwrite')
    expect(collected?.title).toBe('Old Local Title')
    expect(collected?.pinned).toBe(true)
    expect(collected?.labelColor).toBe('blue')
    expect(collected?.canvasBoardSerialized).toContain('old-node')

    const rollbackSnapshot = await captureClientRollbackSnapshot(source, 'sess-overwrite')
    expect(rollbackSnapshot.previousTask?.title).toBe('Old Local Title')

    const opened: string[] = []
    await applyImportedSessionToClient(source, {
      txId: 'tx-undo-1',
      sessionId: 'sess-overwrite',
      originalSessionId: 'sess-overwrite',
      overwroteExisting: true,
      workspacePlan: {
        kind: 'local-direct-ref',
        reason: '本机零拷贝直引',
        targetPath: '/local/new-repo',
        willOverwriteFiles: false,
        fileCount: 0,
        totalBytes: 0
      },
      workspacePath: '/local/new-repo',
      restoredMessages: 12,
      restoredSubagents: 1,
      restoredArtifacts: 2,
      restoredWorkspaceFiles: 0,
      clientMetadata: {
        schemaVersion: 1,
        title: 'Imported Title',
        pinned: false,
        labelColor: 'green',
        draft: 'imported draft',
        canvasBoardSerialized: JSON.stringify({ nodes: [{ id: 'imported-node' }] })
      },
      backupAvailable: true,
      warnings: []
    }, { onOpen: id => opened.push(id) })

    const afterImport = getSessionState(source).tasks.find(t => t.id === 'sess-overwrite')
    expect(afterImport?.title).toBe('Imported Title')
    expect(afterImport?.labelColor).toBe('green')
    expect(afterImport?.workspacePath).toBe('/local/new-repo')
    expect(canvasStore.get('aether.work.canvas.v1::sess-overwrite')).toContain('imported-node')
    expect(allowRootMock).toHaveBeenCalledWith('/local/new-repo')
    expect(opened).toEqual(['sess-overwrite'])
    expect(dispatchedEvents.some(e => e.type === SESSION_IMPORTED_EVENT)).toBe(true)

    // Rollback restores exact pre-import SessionTask + canvas board
    await rollbackImportedSessionInClient(source, 'tx-undo-1', rollbackSnapshot, { onOpen: id => opened.push(id) })
    expect(rollbackMock).toHaveBeenCalledOnce()
    const afterRollback = getSessionState(source).tasks.find(t => t.id === 'sess-overwrite')
    expect(afterRollback?.title).toBe('Old Local Title')
    expect(afterRollback?.labelColor).toBe('blue')
    expect(afterRollback?.workspacePath).toBe('/local/old-repo')
    expect(canvasStore.get('aether.work.canvas.v1::sess-overwrite')).toContain('old-node')
  })

  it('normalizes next-step cache deleteSession scope across embedded and remote sources', () => {
    invalidateRendererSessionCaches('', 'sess-embedded')
    invalidateRendererSessionCaches(':account:acc-1', 'sess-acc')
    invalidateRendererSessionCaches('remote:https://example.com:8443:account:acc-2', 'sess-remote')

    expect(deleteNextStepSessionMock.mock.calls).toEqual([
      ['embedded', 'sess-embedded'],
      [':account:acc-1', 'sess-acc'],
      ['remote:https://example.com:8443:account:acc-2', 'sess-remote']
    ])
  })
})
