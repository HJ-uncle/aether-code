export type CommandJobStatus = 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted'

export type CommandSandboxMode = 'none' | 'read-only' | 'restricted' | 'workspace-write'

export type OsSandboxMechanism =
  | 'none'
  | 'windows-restricted-token-low-il-job'
  | 'windows-appcontainer'
  | 'macos-seatbelt'
  | 'linux-bwrap'
  | 'linux-landlock-seccomp'

export interface CommandSandboxStatus {
  requestedMode: CommandSandboxMode
  effectiveMode: CommandSandboxMode
  enforced: boolean
  mechanism: OsSandboxMechanism
  fsMode?: 'none' | 'read-only' | 'workspace-write'
  networkMode?: 'none' | 'proxy-only' | 'full'
  networkIsolated?: boolean
  integrityLevel?: 'low'
  integritySid?: string
  fallbackReason?: string
}

/** Engine-owned identity and status; accepting dispatch or cancel is not process completion. */
export interface CommandJobSnapshot {
  sandbox?: CommandSandboxStatus
  changes?: import('./ipc').EngineFileChange[]
  changeTracking?: {
    status: 'observing' | 'complete' | 'partial' | 'unavailable'
    root: string
    recordedCount?: number
    skippedCount?: number
    concurrentChangesExcluded?: number
    note?: string
  }
  schemaVersion: 1
  jobId: string
  sessionId: string
  ownerSessionId: string
  runId?: string
  ownerRunId?: string
  turnId?: string
  toolCallId?: string
  version: number
  status: CommandJobStatus
  command: string
  args: string[]
  cwd: string
  background: boolean
  createdAt: number
  updatedAt: number
  finishedAt?: number
  exitCode: number | null
  signal: string | null
  error?: { code: string; message: string }
  cursor: number
  earliestCursor: number
}

export interface CommandOutputEntry { seq: number; stream: 'stdout' | 'stderr'; text: string }
export interface CommandJobOutput {
  job: CommandJobSnapshot
  entries: CommandOutputEntry[]
  nextCursor: number
  /** UTF-8 bytes consumed in the first entry after nextCursor; pass back unchanged. */
  nextOffset?: number
  earliestCursor: number
  truncated: boolean
  hasMore: boolean
  /** A bounded recent view; omitted earlier logs remain on disk. */
  tail?: boolean
}
