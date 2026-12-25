import { abortStream, onStreamEvent, requestOrThrow, startStream } from '@renderer/core/engine/client'
import { getEngineStorageKey } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import type {
  CatalogDiffSummary,
  DiscoveredPeerRecord,
  ExecutionLeaseRecord,
  MeshApprovalRequest,
  MeshDispatchEvent,
  MeshDispatchRunRecord,
  MeshHandoffOptions,
  MeshHandoffResult,
  MeshRemoteDispatchOptions,
  MeshScheduleResult,
  OfflineQueueTask,
  PairingTicket,
  PeerMeshConfigPatch,
  PeerMeshLocalEvent,
  PeerMeshStatus,
  PeerMeshSyncBatchResult,
  PeerMeshSyncInput,
  PeerProbeResult,
  PeerTrustLevel,
  PeerWakeupConfig,
  PeerWakeupResult,
  RelayStatusSnapshot,
  ScheduleConstraints,
  TrustedPeerRecord
} from '@shared/peer-mesh'
import {
  applyImportedSessionToClient,
  captureClientRollbackSnapshot,
  collectClientShellMetadata,
  collectRegisteredProjectPaths,
  formatBundleBytes,
  rollbackImportedSessionInClient,
  type ClientSessionRollbackSnapshot
} from '../sessions/session-portability'

const drawerListeners = new Set<() => void>()

export function requestPeerMeshDrawer(): void {
  for (const listener of drawerListeners) listener()
}

export function subscribePeerMeshDrawer(listener: () => void): () => void {
  drawerListeners.add(listener)
  return () => { drawerListeners.delete(listener) }
}

async function meshApi<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
  query?: Record<string, string | number | boolean | undefined>
): Promise<T> {
  // requestOrThrow() already unwraps the engine's { code, message, data } envelope
  // and throws when code !== 200 / code !== 0.
  const data = await requestOrThrow<T>({
    method,
    path,
    ...(query ? { query } : {}),
    ...(body !== undefined ? { body } : {}),
    timeoutMs
  })
  if (data === null || data === undefined) {
    throw new Error('引擎未返回设备协同数据，请确认已重启加载新版引擎')
  }
  return data
}

export function getPeerMeshStatus(): Promise<PeerMeshStatus> {
  return meshApi<PeerMeshStatus>('GET', '/api/v1/mesh/local/status')
}

export function subscribePeerMeshEvents(
  onEvent: (event: PeerMeshLocalEvent) => void,
  onStateChange?: (state: 'connecting' | 'connected' | 'fallback') => void
): () => void {
  let disposed = false
  let activeStreamId = ''
  let reconnectTimer: number | null = null
  let reconnectAttempt = 0
  let deliveredAny = false

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return
    reconnectAttempt += 1
    const delayMs = Math.min(8_000, 1_500 * reconnectAttempt)
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delayMs)
  }

  const stopStreamListener = onStreamEvent(ev => {
    if (disposed || !activeStreamId || ev.streamId !== activeStreamId) return
    if (ev.type === 'payload') {
      const raw = ev.payload as unknown as Partial<PeerMeshLocalEvent> | undefined
      if (raw && typeof raw === 'object' && typeof raw.kind === 'string') {
        if (!deliveredAny) {
          deliveredAny = true
          reconnectAttempt = 0
          onStateChange?.('connected')
        }
        onEvent(raw as PeerMeshLocalEvent)
      }
      return
    }
    if (ev.type === 'error') {
      activeStreamId = ''
      // Legacy engines without /mesh/local/events return 404: fall back cleanly to polling.
      if (ev.status === 404 || ev.status === 405) {
        onStateChange?.('fallback')
        return
      }
      onStateChange?.('fallback')
      scheduleReconnect()
      return
    }
    if (ev.type === 'done') {
      activeStreamId = ''
      if (!disposed) {
        onStateChange?.('fallback')
        scheduleReconnect()
      }
    }
  })

  const connect = () => {
    if (disposed) return
    clearReconnect()
    deliveredAny = false
    const streamId = `mesh-events-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    activeStreamId = streamId
    onStateChange?.('connecting')
    void startStream({
      streamId,
      path: '/api/v1/mesh/local/events',
      method: 'GET',
      body: undefined
    }).then(res => {
      if (disposed || activeStreamId !== streamId) return
      if (!res?.ok) {
        activeStreamId = ''
        onStateChange?.('fallback')
        scheduleReconnect()
      }
    }).catch(() => {
      if (disposed || activeStreamId !== streamId) return
      activeStreamId = ''
      onStateChange?.('fallback')
      scheduleReconnect()
    })
  }

  connect()

  return () => {
    disposed = true
    clearReconnect()
    stopStreamListener()
    if (activeStreamId) {
      const sid = activeStreamId
      activeStreamId = ''
      void abortStream(sid).catch(() => undefined)
    }
  }
}

export function configurePeerMesh(patch: PeerMeshConfigPatch): Promise<PeerMeshStatus> {
  return meshApi<PeerMeshStatus>('POST', '/api/v1/mesh/local/config', patch)
}

export function openPeerPairing(trustLevel?: PeerTrustLevel): Promise<PairingTicket> {
  return meshApi<PairingTicket>('POST', '/api/v1/mesh/local/pairing/open', trustLevel ? { trustLevel } : {})
}

export function closePeerPairing(): Promise<{ closed: boolean }> {
  return meshApi<{ closed: boolean }>('POST', '/api/v1/mesh/local/pairing/close', {})
}

export function pairWithPeer(input: {
  endpoint?: string
  pairUrl?: string
  code?: string
  trustLevel?: PeerTrustLevel
}): Promise<TrustedPeerRecord> {
  return meshApi<TrustedPeerRecord>('POST', '/api/v1/mesh/local/pair', input, 20_000)
}

export function listMeshPeers(): Promise<{ trusted: TrustedPeerRecord[]; discovered: DiscoveredPeerRecord[] }> {
  return meshApi<{ trusted: TrustedPeerRecord[]; discovered: DiscoveredPeerRecord[] }>('GET', '/api/v1/mesh/local/peers')
}

export function updatePeerTrust(nodeId: string, trustLevel: PeerTrustLevel): Promise<TrustedPeerRecord> {
  return meshApi<TrustedPeerRecord>('PATCH', `/api/v1/mesh/local/peers/${encodeURIComponent(nodeId)}/trust`, { trustLevel })
}

export function removeMeshPeer(nodeId: string): Promise<{ removed: boolean; nodeId: string }> {
  return meshApi<{ removed: boolean; nodeId: string }>('DELETE', `/api/v1/mesh/local/peers/${encodeURIComponent(nodeId)}`)
}

export function probeMeshPeer(nodeId: string): Promise<PeerProbeResult> {
  return meshApi<PeerProbeResult>('POST', `/api/v1/mesh/local/peers/${encodeURIComponent(nodeId)}/probe`, {}, 10_000)
}

export function diffPeerSessions(nodeId: string): Promise<CatalogDiffSummary> {
  const knownProjectPaths = collectRegisteredProjectPaths()
  return meshApi<CatalogDiffSummary>(
    'POST',
    `/api/v1/mesh/local/peers/${encodeURIComponent(nodeId)}/catalog-diff`,
    { knownProjectPaths },
    20_000
  )
}

export async function syncSessionsWithPeer(
  input: PeerMeshSyncInput,
  options: {
    titlesBySessionId?: Record<string, string>
    onOpenSession?: (sessionId: string) => void
  } = {}
): Promise<PeerMeshSyncBatchResult> {
  const source = getEngineStorageKey()
  const knownProjectPaths = input.knownProjectPaths ?? collectRegisteredProjectPaths(source)

  // Capture rollback snapshots before pulling into local sessions so users can 1-click undo.
  const snapshots = new Map<string, ClientSessionRollbackSnapshot>()
  if (input.direction === 'pull') {
    for (const sid of input.sessionIds) {
      snapshots.set(sid, await captureClientRollbackSnapshot(source, sid))
    }
  }

  // Collect lightweight client metadata when pushing local sessions to a peer.
  let clientMetaBySession = input.clientMetaBySession
  if (input.direction === 'push' && !clientMetaBySession) {
    const collected: Record<string, Record<string, unknown>> = {}
    for (const sid of input.sessionIds) {
      const meta = await collectClientShellMetadata(source, sid)
      if (meta) collected[sid] = meta as unknown as Record<string, unknown>
    }
    if (Object.keys(collected).length > 0) clientMetaBySession = collected
  }

  const batch = await meshApi<PeerMeshSyncBatchResult>(
    'POST',
    '/api/v1/mesh/local/sync',
    {
      ...input,
      knownProjectPaths,
      ...(clientMetaBySession ? { clientMetaBySession } : {})
    },
    300_000
  )

  if (batch.direction === 'pull') {
    const okItems = batch.results.filter(r => r.ok)
    for (let i = 0; i < okItems.length; i++) {
      const item = okItems[i]
      await applyImportedSessionToClient(
        source,
        {
          txId: item.txId ?? '',
          sessionId: item.importedSessionId,
          originalSessionId: item.sessionId,
          overwroteExisting: Boolean(item.overwroteExisting),
          workspacePlan: {
            kind: item.workspaceMode === 'none' ? 'skip' : 'materialize',
            reason: item.workspaceMode === 'none' ? '仅同步会话上下文' : '已按所选模式同步工作区',
            targetPath: item.workspacePath ?? null,
            willOverwriteFiles: item.workspaceMode !== 'none',
            fileCount: item.restoredWorkspaceFiles ?? 0,
            totalBytes: item.transferredBytes
          },
          workspacePath: item.workspacePath ?? null,
          restoredMessages: item.restoredMessages ?? 0,
          restoredSubagents: 0,
          restoredArtifacts: 0,
          restoredWorkspaceFiles: item.restoredWorkspaceFiles ?? 0,
          backupAvailable: Boolean(item.backupAvailable),
          warnings: item.warnings
        },
        {
          fallbackTitle: options.titlesBySessionId?.[item.sessionId],
          onOpen: okItems.length === 1 ? options.onOpenSession : undefined
        }
      )
    }

    // Offer instant undo toast when a single pulled session has a rollback transaction.
    if (okItems.length === 1 && okItems[0].txId && okItems[0].backupAvailable) {
      const item = okItems[0]
      const snap = snapshots.get(item.sessionId)
      if (snap) {
        toast.success(`已拉取会话（${formatBundleBytes(item.transferredBytes)}）`, {
          action: {
            label: '撤回',
            onClick: () => {
              void rollbackImportedSessionInClient(source, item.txId!, snap, {
                onOpen: options.onOpenSession
              }).then(
                () => toast.info('已撤回本次同步覆盖'),
                (err) => toast.error(`撤回失败：${err instanceof Error ? err.message : String(err)}`)
              )
            }
          }
        })
      }
    }
  }

  return batch
}

// ===================== Phase 3B Client APIs =====================

export function listMeshLeases(): Promise<ExecutionLeaseRecord[]> {
  return meshApi<ExecutionLeaseRecord[]>('GET', '/api/v1/mesh/local/leases')
}

export function scheduleMeshPeer(constraints: ScheduleConstraints = {}): Promise<MeshScheduleResult> {
  return meshApi<MeshScheduleResult>('POST', '/api/v1/mesh/local/schedule', constraints, 20_000)
}

export function handoffSessionToPeer(options: MeshHandoffOptions): Promise<MeshHandoffResult> {
  const knownProjectPaths = options.knownProjectPaths ?? collectRegisteredProjectPaths()
  return meshApi<MeshHandoffResult>('POST', '/api/v1/mesh/local/handoff', {
    ...options,
    knownProjectPaths
  }, 120_000)
}

export function dispatchRemoteMeshTask(
  options: MeshRemoteDispatchOptions
): Promise<{ run?: MeshDispatchRunRecord; queuedTask?: OfflineQueueTask; selectedPeerNodeId: string }> {
  const knownProjectPaths = options.knownProjectPaths ?? collectRegisteredProjectPaths()
  return meshApi<{ run?: MeshDispatchRunRecord; queuedTask?: OfflineQueueTask; selectedPeerNodeId: string }>(
    'POST',
    '/api/v1/mesh/local/dispatch',
    { ...options, knownProjectPaths },
    60_000
  )
}

export function listMeshDispatchRuns(): Promise<MeshDispatchRunRecord[]> {
  return meshApi<MeshDispatchRunRecord[]>('GET', '/api/v1/mesh/local/dispatch')
}

export function getMeshDispatchEvents(
  runId: string,
  afterSeq = 0
): Promise<{ run: MeshDispatchRunRecord; events: MeshDispatchEvent[] }> {
  return meshApi<{ run: MeshDispatchRunRecord; events: MeshDispatchEvent[] }>(
    'GET',
    `/api/v1/mesh/local/dispatch/${encodeURIComponent(runId)}/events`,
    undefined,
    30_000,
    { afterSeq }
  )
}

export function respondMeshApproval(input: {
  runId: string
  approvalId: string
  approved: boolean
  reason?: string
}): Promise<MeshApprovalRequest> {
  return meshApi<MeshApprovalRequest>(
    'POST',
    `/api/v1/mesh/local/dispatch/${encodeURIComponent(input.runId)}/approve`,
    {
      approvalId: input.approvalId,
      approved: input.approved,
      reason: input.reason
    }
  )
}

export function cancelMeshDispatchRun(runId: string): Promise<MeshDispatchRunRecord> {
  return meshApi<MeshDispatchRunRecord>('POST', `/api/v1/mesh/local/dispatch/${encodeURIComponent(runId)}/cancel`, {})
}

// ===================== Phase 3C Client APIs =====================

export function getMeshRelayStatus(): Promise<RelayStatusSnapshot> {
  return meshApi<RelayStatusSnapshot>('GET', '/api/v1/mesh/local/relay')
}

export function configureMeshRelay(input: { enabled: boolean; url?: string }): Promise<RelayStatusSnapshot> {
  return meshApi<RelayStatusSnapshot>('POST', '/api/v1/mesh/local/relay', input, 15_000)
}

export function listMeshOfflineQueue(peerNodeId?: string): Promise<OfflineQueueTask[]> {
  return meshApi<OfflineQueueTask[]>(
    'GET',
    '/api/v1/mesh/local/queue',
    undefined,
    30_000,
    peerNodeId ? { peerNodeId } : undefined
  )
}

export function drainMeshOfflineQueue(input: {
  peerNodeId?: string
  forceImmediate?: boolean
} = {}): Promise<{ attempted: number; delivered: number; failed: number }> {
  return meshApi<{ attempted: number; delivered: number; failed: number }>('POST', '/api/v1/mesh/local/queue/drain', input, 60_000)
}

export function cancelMeshOfflineTask(taskId: string): Promise<{ cancelled: boolean; taskId: string }> {
  return meshApi<{ cancelled: boolean; taskId: string }>('DELETE', `/api/v1/mesh/local/queue/${encodeURIComponent(taskId)}`)
}

export function updateMeshPeerWakeup(nodeId: string, wakeup: PeerWakeupConfig): Promise<TrustedPeerRecord> {
  return meshApi<TrustedPeerRecord>('PATCH', `/api/v1/mesh/local/peers/${encodeURIComponent(nodeId)}/wakeup`, wakeup)
}

export function wakeMeshPeer(nodeId: string, waitOnlineMs = 0): Promise<PeerWakeupResult> {
  return meshApi<PeerWakeupResult>('POST', `/api/v1/mesh/local/peers/${encodeURIComponent(nodeId)}/wake`, { waitOnlineMs }, 30_000)
}
