import type { EngineSnapshot } from './ipc'

export type ExpectedEngineTarget = Pick<EngineSnapshot, 'mode' | 'baseUrl' | 'instanceId' | 'accountId'>

export type SessionBundleWorkspaceMode = 'auto' | 'direct-ref' | 'materialize' | 'skip'

export type SessionBundleWorkspaceKind = 'project' | 'scratch' | 'none'

export type SessionBundleWorkspacePlanKind =
  | 'local-direct-ref'
  | 'smart-relink'
  | 'materialize'
  | 'scratch-only'
  | 'skip'

export interface SessionBundleWorkspaceReference {
  originalPath: string
  platform: string
  gitRemote?: string
  gitBranch?: string
  gitHeadCommit?: string
  dirFingerprint?: string
}

export interface SessionBundleWorkspacePlan {
  kind: SessionBundleWorkspacePlanKind
  reason: string
  targetPath: string | null
  willOverwriteFiles: boolean
  fileCount: number
  totalBytes: number
}

/**
 * Lightweight portable UI shell metadata owned by aether-code renderer.
 * Stored inside the bundle's `clientMetadata` slot so pins, color labels,
 * titles, drafts, canvas boards and selected resources survive cross-machine moves.
 */
export interface ClientSessionShellMetadata {
  schemaVersion: 1
  title?: string
  pinned?: boolean
  labelColor?: 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple'
  archived?: boolean
  archivedAt?: number
  draft?: string
  modelId?: string
  agentId?: string
  agentLocked?: boolean
  resources?: {
    skills: string[]
    mcpServers: string[]
    knowledgeBases: string[]
    knowledgeBaseMentionsConsumed?: string[]
    resourceOverrides?: Array<'skills' | 'mcpServers' | 'knowledgeBases'>
    toolkits?: string[]
  }
  thinkingMode?: string
  canvasBoardSerialized?: string | null
  projectName?: string
  forkedFrom?: {
    sourceSessionId: string
    sourceTitle: string
    sourceTurnId?: string
    sourceRunId?: string
    sourceAssistantMessageId?: string
    mappedTurnId?: string
    mappedRunId?: string
    mappedAssistantMessageId?: string
    inheritedSeqWatermark?: number
    inheritedTurnCount?: number
    forkedAt: number
  }
}

export interface SessionExportEstimateInput {
  expectedEngine: ExpectedEngineTarget
  sessionId: string
  includeWorkspace?: boolean
  includeScratch?: boolean
  includeSubagents?: boolean
  includeMedia?: boolean
  includeDeliverables?: boolean
  includeFileSnapshots?: boolean
  includeSessionMemory?: boolean
  workspaceExcludeGlobs?: string[]
}

export interface SessionExportEstimate {
  sessionId: string
  title?: string
  contextBytes: number
  messageCount: number
  subagentCount: number
  artifactCount: number
  mediaCount: number
  scratchBytes: number
  scratchFileCount: number
  workspaceKind: SessionBundleWorkspaceKind
  workspacePath: string | null
  workspaceBytes: number
  workspaceFileCount: number
  estimatedBundleBytes: number
  warnings: string[]
}

export interface SessionExportBundleInput {
  expectedEngine: ExpectedEngineTarget
  sessionId: string
  suggestedTitle?: string
  includeWorkspace?: boolean
  includeScratch?: boolean
  includeSubagents?: boolean
  includeMedia?: boolean
  includeDeliverables?: boolean
  includeFileSnapshots?: boolean
  includeSessionMemory?: boolean
  workspaceExcludeGlobs?: string[]
  passphrase?: string
  clientMetadata?: ClientSessionShellMetadata
}

export interface SessionExportBundleResult {
  exported: boolean
  filePath?: string
  sizeBytes?: number
  sha256?: string
  warnings?: string[]
}

export interface SessionImportPickResult {
  canceled: boolean
  filePath?: string
  fileName?: string
  sizeBytes?: number
}

export interface SessionImportInspectInput {
  expectedEngine: ExpectedEngineTarget
  filePath: string
  passphrase?: string
  workspaceMode?: SessionBundleWorkspaceMode
  targetWorkspaceDir?: string
  overwriteWorkspaceFiles?: boolean
  registeredProjectPaths?: string[]
}

export interface SessionBundleInspection {
  schemaVersion: number
  bundleId: string
  exportedAt: string
  encrypted: boolean
  needsPassphrase?: boolean
  source: {
    nodeId: string
    machineFingerprint: string
    hostname?: string
    platform: string
    arch: string
    engineVersion: string
  }
  session: {
    sessionId: string
    title?: string
    messageCount: number
    subagentCount: number
    artifactCount: number
    mediaCount: number
    createdAt?: string
    updatedAt?: string
  }
  existingSession: {
    exists: boolean
    isRunning: boolean
    messageCount?: number
    updatedAt?: string
    workspacePath?: string | null
  }
  workspace: {
    kind: SessionBundleWorkspaceKind
    included: boolean
    fileCount: number
    totalBytes: number
    reference?: SessionBundleWorkspaceReference
  }
  workspacePlan: SessionBundleWorkspacePlan
  clientMetadata?: ClientSessionShellMetadata | Record<string, unknown>
  warnings: string[]
}

export interface SessionImportBundleInput {
  expectedEngine: ExpectedEngineTarget
  filePath: string
  passphrase?: string
  workspaceMode?: SessionBundleWorkspaceMode
  targetWorkspaceDir?: string
  overwriteWorkspaceFiles?: boolean
  asCopy?: boolean
  forceOverwriteRunning?: boolean
  registeredProjectPaths?: string[]
}

export interface SessionImportResult {
  txId: string
  sessionId: string
  originalSessionId: string
  overwroteExisting: boolean
  workspacePlan: SessionBundleWorkspacePlan
  workspacePath: string | null
  restoredMessages: number
  restoredSubagents: number
  restoredArtifacts: number
  restoredWorkspaceFiles: number
  clientMetadata?: ClientSessionShellMetadata | Record<string, unknown>
  backupAvailable: boolean
  warnings: string[]
}

export interface SessionImportRollbackInput {
  expectedEngine: ExpectedEngineTarget
  txId: string
}

export interface SessionImportRollbackResult {
  txId: string
  sessionId: string
  restoredPreviousSession: boolean
  restoredWorkspaceFiles: number
}
