import { describe, expect, it, vi, beforeEach } from 'vitest'

const requestOrThrowMock = vi.fn()
const toastSuccessMock = vi.fn()
const toastInfoMock = vi.fn()
const toastErrorMock = vi.fn()
const applyImportMock = vi.fn()
const captureSnapshotMock = vi.fn()
const collectClientMetaMock = vi.fn()
const collectProjectsMock = vi.fn(() => ['/repo/demo'])

vi.mock('@renderer/core/engine/client', () => ({
  requestOrThrow: (...args: unknown[]) => requestOrThrowMock(...args)
}))
vi.mock('@renderer/core/engine/source', () => ({
  getEngineStorageKey: () => 'embedded'
}))
vi.mock('@renderer/core/toast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    info: (...args: unknown[]) => toastInfoMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args)
  }
}))
vi.mock('../sessions/session-portability', () => ({
  applyImportedSessionToClient: (...args: unknown[]) => applyImportMock(...args),
  captureClientRollbackSnapshot: (...args: unknown[]) => captureSnapshotMock(...args),
  collectClientShellMetadata: (...args: unknown[]) => collectClientMetaMock(...args),
  collectRegisteredProjectPaths: () => collectProjectsMock(),
  formatBundleBytes: (n: number) => `${n} B`,
  rollbackImportedSessionInClient: vi.fn()
}))

import {
  configureMeshRelay,
  diffPeerSessions,
  dispatchRemoteMeshTask,
  drainMeshOfflineQueue,
  getPeerMeshStatus,
  requestPeerMeshDrawer,
  respondMeshApproval,
  scheduleMeshPeer,
  subscribePeerMeshDrawer,
  syncSessionsWithPeer,
  wakeMeshPeer
} from '../mesh/peer-mesh-client'

describe('peer-mesh client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('dispatches and unsubscribes drawer open events cleanly', () => {
    const listener = vi.fn()
    const dispose = subscribePeerMeshDrawer(listener)
    requestPeerMeshDrawer()
    expect(listener).toHaveBeenCalledTimes(1)
    dispose()
    requestPeerMeshDrawer()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('surfaces business error codes from mesh API envelope', async () => {
    requestOrThrowMock.mockResolvedValueOnce({ code: 40311, message: '设备权限不足' })
    await expect(getPeerMeshStatus()).rejects.toThrow('设备权限不足')
  })

  it('forwards registered local project paths for Git affinity catalog diff', async () => {
    requestOrThrowMock.mockResolvedValueOnce({ code: 200, data: { entries: [], counts: { total: 0 } } })
    await diffPeerSessions('peer-1')
    expect(requestOrThrowMock).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      path: '/api/v1/mesh/local/peers/peer-1/catalog-diff',
      body: { knownProjectPaths: ['/repo/demo'] }
    }))
  })

  it('captures rollback snapshot on pull, refreshes client shell, and shows undo toast', async () => {
    captureSnapshotMock.mockResolvedValueOnce({ sessionId: 's-1', previousTask: null, previousCanvasSerialized: null })
    requestOrThrowMock.mockResolvedValueOnce({
      code: 200,
      data: {
        peerNodeId: 'peer-1',
        direction: 'pull',
        workspaceMode: 'delta',
        total: 1,
        succeeded: 1,
        failed: 0,
        totalTransferredBytes: 2048,
        durationMs: 42,
        results: [{
          sessionId: 's-1',
          importedSessionId: 's-1',
          direction: 'pull',
          ok: true,
          txId: 'tx-99',
          backupAvailable: true,
          overwroteExisting: true,
          workspaceMode: 'delta',
          workspacePath: '/repo/demo',
          restoredMessages: 10,
          restoredWorkspaceFiles: 2,
          transferredBytes: 2048,
          durationMs: 40,
          warnings: []
        }]
      }
    })

    const onOpen = vi.fn()
    const batch = await syncSessionsWithPeer(
      { peerNodeId: 'peer-1', sessionIds: ['s-1'], direction: 'pull', workspaceMode: 'delta' },
      { titlesBySessionId: { 's-1': 'Edge Debug' }, onOpenSession: onOpen }
    )
    expect(batch.succeeded).toBe(1)
    expect(captureSnapshotMock).toHaveBeenCalledWith('embedded', 's-1')
    expect(applyImportMock).toHaveBeenCalledWith(
      'embedded',
      expect.objectContaining({ sessionId: 's-1', txId: 'tx-99', restoredMessages: 10, restoredWorkspaceFiles: 2 }),
      expect.objectContaining({ fallbackTitle: 'Edge Debug', onOpen })
    )
    expect(toastSuccessMock).toHaveBeenCalledWith(
      expect.stringContaining('2048 B'),
      expect.objectContaining({ action: expect.objectContaining({ label: '撤回' }) })
    )
  })

  it('calls Phase 3B capability scheduler, remote dispatch and approval passthrough routes', async () => {
    requestOrThrowMock
      .mockResolvedValueOnce({ code: 200, data: { recommended: { nodeId: 'gpu-1', score: 92 }, candidates: [] } })
      .mockResolvedValueOnce({ code: 200, data: { selectedPeerNodeId: 'gpu-1', run: { runId: 'mrun_1', status: 'running' } } })
      .mockResolvedValueOnce({ code: 200, data: { approvalId: 'appr_1', status: 'approved' } })

    const sched = await scheduleMeshPeer({ requiredTags: ['gpu'] })
    expect(sched.recommended?.nodeId).toBe('gpu-1')
    expect(requestOrThrowMock).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: 'POST',
      path: '/api/v1/mesh/local/schedule',
      body: { requiredTags: ['gpu'] }
    }))

    const dispatched = await dispatchRemoteMeshTask({
      sessionId: 'sess-1',
      prompt: 'Run remote test',
      constraints: { requiredTags: ['gpu'] }
    })
    expect(dispatched.run?.runId).toBe('mrun_1')

    const approved = await respondMeshApproval({ runId: 'mrun_1', approvalId: 'appr_1', approved: true })
    expect(approved.status).toBe('approved')
    expect(requestOrThrowMock).toHaveBeenNthCalledWith(3, expect.objectContaining({
      method: 'POST',
      path: '/api/v1/mesh/local/dispatch/mrun_1/approve',
      body: { approvalId: 'appr_1', approved: true, reason: undefined }
    }))
  })

  it('calls Phase 3C reverse WSS relay, offline queue drain and wakeup hook routes', async () => {
    requestOrThrowMock
      .mockResolvedValueOnce({ code: 200, data: { enabled: true, connected: true, url: 'wss://relay.example.com/mesh-relay', onlinePeersViaRelay: ['iot-1'], reconnectAttempts: 0 } })
      .mockResolvedValueOnce({ code: 200, data: { attempted: 2, delivered: 2, failed: 0 } })
      .mockResolvedValueOnce({ code: 200, data: { peerNodeId: 'iot-1', triggered: ['wol'], wolSent: true, message: 'ok' } })

    const relay = await configureMeshRelay({ enabled: true, url: 'wss://relay.example.com/mesh-relay' })
    expect(relay.connected).toBe(true)

    const drain = await drainMeshOfflineQueue({ forceImmediate: true })
    expect(drain.delivered).toBe(2)

    const wake = await wakeMeshPeer('iot-1', 2000)
    expect(wake.wolSent).toBe(true)
  })
})
