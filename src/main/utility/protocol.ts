import type {
  EngineSnapshot,
  FilesExclude,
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

export interface UtilityStreamEndMessage {
  type: 'stream-end'
  routeId: string
  streamId: string
  clientId: number
  rejection?: StreamRejectionSummary
  httpRejected?: StreamHttpRejectedDiagnostic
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

export type UtilityToMainMessage =
  | UtilityReadyMessage
  | UtilityStreamEndMessage
  | UtilityStreamFallbackEventMessage
  | UtilitySearchResultMessage
  | UtilityPreviewReplaceResultMessage
  | UtilityKvGetAllResultMessage
  | UtilityKvFlushResultMessage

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
