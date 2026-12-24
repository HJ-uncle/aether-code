import type {
  EngineSnapshot,
  FilesExclude,
  NextStepCacheItem,
  NextStepCacheReadResult,
  NextStepCacheTarget,
  ReplacePreviewOutcome,
  SearchOptions,
  SearchOutcome,
  StreamEvent,
  SubagentPatchPayload
} from '../../shared/ipc'

export interface BackgroundUtilityBundleDescriptor {
  readonly relativePath: string
  readonly sha256: string
}

export interface SerializedSearchTools {
  rg?: {
    path: string
    supportsPcre2: boolean
    env: Record<string, string>
  } | null
  git?: {
    path: string
    env: Record<string, string>
  } | null
}

export interface StreamRejectionSummary {
  message: string
  status?: number
  code?: number
}

export interface StreamHttpRejectedDiagnostic {
  mode: EngineSnapshot['mode']
  status: number
  requestId?: string
}

export interface UtilityStreamStartMessage {
  type: 'stream-start'
  routeId: string
  streamId: string
  clientId: number
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  flowControl?: 'ack'
  mode: EngineSnapshot['mode']
}

export interface UtilityStreamAbortMessage {
  type: 'stream-abort'
  routeId: string
}

export interface UtilityStreamAckControlMessage {
  type: 'stream-ack'
  routeId: string
  ackId: string
}

export interface UtilityAttachClientMessage {
  type: 'attach-client'
  clientId: number
}

export interface UtilityDetachClientMessage {
  type: 'detach-client'
  clientId: number
}

export interface UtilitySearchWorkspaceMessage {
  type: 'search-workspace'
  requestId: string
  root: string
  query: string
  options: SearchOptions
  excludes: FilesExclude
  tools: SerializedSearchTools
}

export interface UtilityPreviewReplaceMessage {
  type: 'preview-replace'
  requestId: string
  root: string
  query: string
  replaceText: string
  options: SearchOptions
  excludes: FilesExclude
  tools: SerializedSearchTools
}

export interface UtilitySubagentWatchMessage {
  type: 'subagent-watch'
  clientId: number
  sessionId: string
  selectedRunId?: string
  baseUrl: string
  headers: Record<string, string>
  protocol: 1 | 2
  intervalMs?: number
}

export interface UtilitySubagentUnwatchMessage {
  type: 'subagent-unwatch'
  clientId: number
  sessionId?: string
}

export interface UtilitySubagentLifecycleMessage {
  type: 'subagent-lifecycle'
  runId: string
  parentSessionId?: string
  baseUrl?: string
  headers?: Record<string, string>
  protocol?: 1 | 2
}

export interface UtilitySubagentResetMessage {
  type: 'subagent-reset'
}

export interface UtilityKvInitMessage {
  type: 'kv-init'
  baseDir: string
}

export interface UtilityKvGetAllMessage {
  type: 'kv-get-all'
  requestId: string
}

export interface UtilityKvFlushMessage {
  type: 'kv-flush'
  requestId: string
}

export interface UtilityNextStepCacheInitMessage {
  type: 'next-step-cache-init'
  dbPath: string
}

export interface UtilityNextStepCacheReadMessage {
  type: 'next-step-cache-read'
  requestId: string
  target: NextStepCacheTarget
}

export interface UtilityNextStepCacheWriteMessage {
  type: 'next-step-cache-write'
  target: NextStepCacheTarget
  items: NextStepCacheItem[]
}

export interface UtilityNextStepCacheInvalidateMessage {
  type: 'next-step-cache-invalidate'
  target: NextStepCacheTarget
}

export interface UtilityNextStepCacheDeleteSessionMessage {
  type: 'next-step-cache-delete-session'
  engineScope: string
  sessionId: string
}

export interface UtilityGitExecMessage {
  type: 'git-exec'
  requestId: string
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
}

export interface UtilityCanvasWriteMessage {
  type: 'canvas-write'
  requestId: string
  directory: string
  key: string
  payload: string
}

export interface UtilityShutdownMessage {
  type: 'shutdown'
}

export type MainToUtilityMessage =
  | UtilityAttachClientMessage
  | UtilityDetachClientMessage
  | UtilityStreamStartMessage
  | UtilityStreamAbortMessage
  | UtilityStreamAckControlMessage
  | UtilitySearchWorkspaceMessage
  | UtilityPreviewReplaceMessage
  | UtilitySubagentWatchMessage
  | UtilitySubagentUnwatchMessage
  | UtilitySubagentLifecycleMessage
  | UtilitySubagentResetMessage
  | UtilityKvInitMessage
  | UtilityKvGetAllMessage
  | UtilityKvFlushMessage
  | UtilityNextStepCacheInitMessage
  | UtilityNextStepCacheReadMessage
  | UtilityNextStepCacheWriteMessage
  | UtilityNextStepCacheInvalidateMessage
  | UtilityNextStepCacheDeleteSessionMessage
  | UtilityGitExecMessage
  | UtilityCanvasWriteMessage
  | UtilityShutdownMessage

export interface UtilityReadyMessage {
  type: 'ready'
}

export interface UtilityStreamMetrics {
  directPortMessages: number
  directPortEvents: number
  batchMessages: number
  fallbackEvents: number
}

export interface UtilityStreamEndDiagnostic {
  mode: EngineSnapshot['mode']
  method: 'GET' | 'POST'
  path: string
  outcome:
    | 'snapshot-required-http'
    | 'snapshot-required-sse'
    | 'premature-eof'
    | 'error'
    | 'http-rejected'
    | 'non-sse'
  status?: number
  code?: number
  reason?: string
  requestId?: string
  durationMs: number
  eventCount: number
  errorMessage?: string
}

export interface UtilityStreamEndMessage {
  type: 'stream-end'
  routeId: string
  streamId: string
  clientId: number
  rejection?: StreamRejectionSummary
  httpRejected?: StreamHttpRejectedDiagnostic
  diagnostic?: UtilityStreamEndDiagnostic
  metrics?: UtilityStreamMetrics
}

export interface UtilityStreamFallbackEventMessage {
  type: 'stream-fallback-event'
  routeId: string
  streamId: string
  clientId: number
  event: StreamEvent
}

export interface UtilitySearchResultMessage {
  type: 'search-result'
  requestId: string
  outcome?: SearchOutcome
  error?: string
}

export interface UtilityPreviewReplaceResultMessage {
  type: 'preview-replace-result'
  requestId: string
  outcome?: ReplacePreviewOutcome
  error?: string
}

export interface UtilityKvGetAllResultMessage {
  type: 'kv-get-all-result'
  requestId: string
  entries?: Record<string, unknown>
  error?: string
}

export interface UtilityKvFlushResultMessage {
  type: 'kv-flush-result'
  requestId: string
  ok: boolean
  error?: string
}

export interface UtilityNextStepCacheReadResultMessage {
  type: 'next-step-cache-read-result'
  requestId: string
  result?: NextStepCacheReadResult
  error?: string
}

export interface UtilityGitExecSerializedError {
  message: string
  code?: string | number
  killed?: boolean
  stdout?: string
  stderr?: string
  cmd?: string
}

export interface UtilityGitExecResultMessage {
  type: 'git-exec-result'
  requestId: string
  stdout?: string
  error?: UtilityGitExecSerializedError
}

export interface UtilityCanvasWriteResultMessage {
  type: 'canvas-write-result'
  requestId: string
  ok: boolean
  error?: string
  validationError?: boolean
}

export type UtilityToMainMessage =
  | UtilityReadyMessage
  | UtilityStreamEndMessage
  | UtilityStreamFallbackEventMessage
  | UtilitySearchResultMessage
  | UtilityPreviewReplaceResultMessage
  | UtilityKvGetAllResultMessage
  | UtilityKvFlushResultMessage
  | UtilityNextStepCacheReadResultMessage
  | UtilityGitExecResultMessage
  | UtilityCanvasWriteResultMessage

export interface UtilityPortStreamEventMessage {
  type: 'stream-event'
  routeId: string
  streamId: string
  event: StreamEvent
}

export interface UtilityPortStreamBatchMessage {
  type: 'stream-batch'
  routeId: string
  streamId: string
  events: StreamEvent[]
}

export interface UtilityPortSubagentPatchMessage {
  type: 'subagent-patch'
  patch: SubagentPatchPayload
}

export type UtilityPortToRendererMessage =
  | UtilityPortStreamEventMessage
  | UtilityPortStreamBatchMessage
  | UtilityPortSubagentPatchMessage

export interface UtilityStreamBridgeStats {
  utilityRunning: boolean
  inCooldown: boolean
  boundClients: number
  utilityActiveStreams: number
  utilityStreamsStarted: number
  mainFallbackStreamsStarted: number
  directPortMessages: number
  directPortEvents: number
  batchMessages: number
  portFallbackEvents: number
}

export interface RendererPortStreamAckMessage {
  type: 'stream-ack'
  streamId: string
  routeId?: string
  ackId: string
}

export interface RendererPortKvSetMessage {
  type: 'kv-set'
  key: string
  value: unknown
}

export interface RendererPortKvDeleteMessage {
  type: 'kv-delete'
  key: string
}

export interface RendererPortKvFlushMessage {
  type: 'kv-flush'
}

export type RendererPortToUtilityMessage =
  | RendererPortStreamAckMessage
  | RendererPortKvSetMessage
  | RendererPortKvDeleteMessage
  | RendererPortKvFlushMessage
