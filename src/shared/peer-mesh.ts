export type DeviceClass = 'desktop' | 'server' | 'iot-edge'
export type MeshNodeRole = 'host' | 'client'
export type PeerTrustLevel = 'view' | 'sync' | 'dispatch'
export type MeshWorkspaceSyncMode = 'none' | 'delta' | 'full'
export type MeshSyncDirection = 'pull' | 'push'

export type CatalogDiffStatus =
  | 'remote-only'
  | 'local-only'
  | 'in-sync'
  | 'remote-ahead'
  | 'local-ahead'
  | 'diverged'

export type WorkspaceAffinityKind =
  | 'local-direct-ref'
  | 'same-git-remote'
  | 'needs-copy'
  | 'scratch-only'

export interface NodeCapabilityProfile {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  platform: string
  arch: string
  hostname?: string
  engineVersion: string
  publicKeyFingerprint: string
  resources?: {
    cpuCores: number
    freeMemMB: number
    totalMemMB: number
  }
  capabilities: {
    /** Only explicit support counts: older nodes may only echo the prompt. */
    taskExecution?: boolean
    repoRemotes?: string[]
    cpuCores?: number
    freeMemoryMB?: number
    totalMemoryMB?: number
    tags: string[]
    powerSource?: 'ac' | 'battery' | 'unknown'
    supportsDirectHttp?: boolean
  }
  runtime?: {
    status: 'idle' | 'busy'
    activeRuns: number
    maxConcurrency: number
  }
  activeRuns?: number
  timestamp?: number
}

export interface PeerMeshStatus {
  enabled: boolean
  running: boolean
  role?: MeshNodeRole
  engineProxyAvailable?: boolean
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  publicKeyFingerprint: string
  listenHost: string
  listenPort: number
  endpoints: string[]
  mdnsEnabled: boolean
  mdnsActive: boolean
  tags: string[]
  defaultTrustLevel: PeerTrustLevel
  /** Authoritative engine field for active one-time pairing ticket. */
  activePairingTicket?: PairingTicket | null
  /** Legacy alias kept for compatibility with older mocks/engines. */
  activePairing?: {
    code: string
    endpoint: string
    pairUrl: string
    expiresAt: number
    trustLevel?: PeerTrustLevel
  } | null
  trustedPeerCount: number
  discoveredPeerCount: number
  activeLeasesCount?: number
  verifiedDispatch?: boolean
  activeDispatchCount?: number
  relayConnected?: boolean
  relayUrl?: string
  queuedTaskCount?: number
}

export interface PeerMeshConfigPatch {
  enabled?: boolean
  role?: MeshNodeRole
  displayName?: string
  deviceClass?: DeviceClass
  listenHost?: string
  listenPort?: number
  mdnsEnabled?: boolean
  tags?: string[]
  defaultTrustLevel?: PeerTrustLevel
  relayUrl?: string
  relayEnabled?: boolean
  maxBandwidthBps?: number
}

export interface PeerWakeupConfig {
  wolMac?: string
  wolBroadcast?: string
  wolPort?: number
  webhookUrl?: string
  webhookToken?: string
}

export interface TrustedPeerRecord {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  relation?: MeshNodeRole
  publicKey: string
  publicKeyFingerprint: string
  trustLevel: PeerTrustLevel
  endpoints: string[]
  tags: string[]
  pairedAt: number
  lastSeenAt: number
  lastProfile?: NodeCapabilityProfile
  wakeup?: PeerWakeupConfig
}

export interface DiscoveredPeerRecord {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  role?: MeshNodeRole
  publicKeyFingerprint: string
  endpoint: string
  host: string
  port: number
  pairingOpen: boolean
  paired: boolean
  lastSeenAt: number
}

export interface PairingTicket {
  code: string
  nodeId: string
  displayName: string
  deviceClass?: DeviceClass
  publicKeyFingerprint: string
  endpoint: string
  pairUrl: string
  trustLevel?: PeerTrustLevel
  createdAt: number
  expiresAt: number
}

export interface MeshSessionCatalogItem {
  sessionId: string
  tenantId?: string
  title: string
  mode: 'managed-scratch' | 'bound-project'
  agentId: string | null
  modelId?: string
  createdAt: number
  updatedAt: number
  turnCount: number
  messageCount: number
  subagentCount: number
  isRunning: boolean
  revision: {
    historyDbSeq: number
    contentHash: string
    lamportSeq: number
  }
  workspace?: {
    mode: 'managed-scratch' | 'bound-project'
    originalPath?: string
    normalizedName?: string
    gitRemote?: string
    gitBranch?: string
    gitHeadCommit?: string
    fileCount: number
    totalBytes: number
  }
}

export interface CatalogDiffEntry {
  sessionId: string
  title: string
  status: CatalogDiffStatus
  recommendedDirection?: 'pull' | 'push' | 'none' | 'conflict'
  local?: MeshSessionCatalogItem
  remote?: MeshSessionCatalogItem
  workspaceAffinity: WorkspaceAffinityKind
  matchedLocalWorkspacePath?: string
}

export interface CatalogDiffSummary {
  peerNodeId: string
  peerDisplayName: string
  peerOnline: boolean
  peerError?: string
  peerErrorCode?: string
  generatedAt?: number
  comparedAt?: number
  entries: CatalogDiffEntry[]
  counts: {
    total: number
    remoteOnly: number
    localOnly: number
    inSync: number
    remoteAhead: number
    localAhead: number
    diverged: number
  }
}

export type PeerMeshLocalEventKind =
  | 'snapshot'
  | 'status_changed'
  | 'pairing_changed'
  | 'peer_paired'
  | 'peer_updated'
  | 'peer_removed'
  | 'discovery_changed'
  | 'session_synced'

export interface PeerMeshLocalEvent {
  kind: PeerMeshLocalEventKind
  timestamp: number
  status?: PeerMeshStatus
  trusted?: TrustedPeerRecord[]
  discovered?: DiscoveredPeerRecord[]
  peer?: TrustedPeerRecord
  peerNodeId?: string
  peerDisplayName?: string
  role?: 'initiator' | 'responder'
  direction?: MeshSyncDirection
  sessionIds?: string[]
  reason?: string
}

export interface PeerProbeResult {
  online: boolean
  latencyMs?: number
  profile?: NodeCapabilityProfile
  error?: string
}

export interface PeerMeshSyncInput {
  peerNodeId: string
  sessionIds: string[]
  direction: MeshSyncDirection
  workspaceMode: MeshWorkspaceSyncMode
  targetWorkspaceDir?: string
  overwriteWorkspace?: boolean
  asCopy?: boolean
  knownProjectPaths?: string[]
  clientMetaBySession?: Record<string, Record<string, unknown>>
}

export interface PeerMeshSyncItemResult {
  sessionId: string
  importedSessionId: string
  direction: MeshSyncDirection
  ok: boolean
  txId?: string
  backupAvailable?: boolean
  overwroteExisting?: boolean
  workspaceMode: MeshWorkspaceSyncMode
  workspacePath?: string
  restoredMessages?: number
  restoredWorkspaceFiles?: number
  transferredBytes: number
  durationMs: number
  error?: string
  warnings: string[]
}

export interface PeerMeshSyncBatchResult {
  peerNodeId: string
  direction: MeshSyncDirection
  workspaceMode: MeshWorkspaceSyncMode
  total: number
  succeeded: number
  failed: number
  totalTransferredBytes: number
  durationMs: number
  results: PeerMeshSyncItemResult[]
}

// ===================== Phase 3B: Leases, Capability Scheduler, Handoff & Approval Passthrough =====================

export interface ExecutionLeaseRecord {
  sessionId: string
  leaseId: string
  ownerNodeId: string
  ownerDisplayName: string
  epoch: number
  acquiredAt: number
  renewedAt: number
  expiresAt: number
  purpose: 'session-handoff' | 'remote-dispatch' | 'subagent-offload'
}

export interface ScheduleConstraints {
  preferredDeviceClass?: DeviceClass
  requiredTags?: string[]
  preferredTags?: string[]
  minFreeMemMB?: number
  minCpuCores?: number
  gitRemote?: string
  preferIdle?: boolean
  candidateNodeIds?: string[]
}

export interface ScoredPeerCandidate {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  online: boolean
  eligible: boolean
  score: number
  latencyMs?: number
  reasons: string[]
  disqualifyReason?: string
  profile?: NodeCapabilityProfile
}

export interface MeshScheduleResult {
  recommended: ScoredPeerCandidate | null
  candidates: ScoredPeerCandidate[]
  evaluatedAt: number
}

export type MeshDispatchKind = 'session-handoff' | 'remote-turn' | 'subagent-offload'
export type MeshDispatchStatus =
  | 'queued'
  | 'syncing'
  | 'running'
  | 'waiting-approval'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface MeshApprovalRequest {
  approvalId: string
  runId: string
  sessionId: string
  toolName: string
  summary: string
  riskLevel: 'low' | 'medium' | 'high'
  payload?: Record<string, unknown>
  createdAt: number
  status: 'pending' | 'approved' | 'denied' | 'expired'
  decidedByNodeId?: string
  decidedAt?: number
  reason?: string
}

export interface MeshDispatchEvent {
  seq: number
  timestamp: number
  runId: string
  type:
    | 'status'
    | 'delta'
    | 'tool_start'
    | 'tool_end'
    | 'approval_required'
    | 'approval_resolved'
    | 'completed'
    | 'failed'
    | 'cancelled'
  text?: string
  status?: MeshDispatchStatus
  toolName?: string
  approval?: MeshApprovalRequest
  error?: string
  metadata?: Record<string, unknown>
}

export interface MeshDispatchRunRecord {
  runId: string
  kind: MeshDispatchKind
  sessionId: string
  targetSessionId: string
  sourceNodeId: string
  targetNodeId: string
  targetDisplayName: string
  leaseEpoch: number
  prompt: string
  agentRole?: string
  workspaceMode: MeshWorkspaceSyncMode
  status: MeshDispatchStatus
  outputText: string
  error?: string
  pendingApprovals: MeshApprovalRequest[]
  startedAt: number
  updatedAt: number
  finishedAt?: number
  durationMs?: number
}

export interface MeshHandoffOptions {
  peerNodeId: string
  sessionId: string
  workspaceMode: MeshWorkspaceSyncMode
  targetWorkspaceDir?: string
  overwriteWorkspace?: boolean
  continuePrompt?: string
  forceLease?: boolean
  knownProjectPaths?: string[]
}

export interface MeshHandoffResult {
  sessionId: string
  targetNodeId: string
  targetDisplayName: string
  lease: ExecutionLeaseRecord
  syncedBytes: number
  dispatchRun?: MeshDispatchRunRecord
  durationMs: number
}

export interface MeshRemoteDispatchOptions {
  peerNodeId?: string
  constraints?: ScheduleConstraints
  kind?: MeshDispatchKind
  sessionId: string
  prompt: string
  agentRole?: string
  workspaceMode?: MeshWorkspaceSyncMode
  targetWorkspaceDir?: string
  enqueueIfOffline?: boolean
  wakeIfOffline?: boolean
  knownProjectPaths?: string[]
}

// ===================== Phase 3C: Reverse WSS Relay, Offline Queue & Wakeup =====================

export interface OfflineQueueTask {
  taskId: string
  type: 'sync' | 'handoff' | 'dispatch'
  peerNodeId: string
  peerDisplayName: string
  payload: Record<string, unknown>
  status: 'pending' | 'retrying' | 'delivered' | 'failed' | 'cancelled'
  attempts: number
  maxAttempts: number
  createdAt: number
  updatedAt: number
  nextRetryAt: number
  lastError?: string
}

export interface PeerWakeupResult {
  peerNodeId: string
  triggered: Array<'wol' | 'webhook'>
  wolSent?: boolean
  webhookStatus?: number
  onlineAfterWake?: boolean
  message: string
}

export interface RelayStatusSnapshot {
  enabled: boolean
  url?: string
  connected: boolean
  connectedAt?: number
  reconnectAttempts: number
  onlinePeersViaRelay: string[]
  lastError?: string
}
