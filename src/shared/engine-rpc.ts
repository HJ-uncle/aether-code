/**
 * Shared JSON-RPC 2.0 local control-plane contract between Aether Desktop (client)
 * and ai-agent-engine (local embedded server).
 *
 * Transport: Named Pipe on Windows (`\\.\pipe\aether-rpc-<pid>-<16hex>`),
 * Unix Domain Socket on POSIX (`<tmpdir>/aether-rpc-<pid>-<16hex>.sock`),
 * framed as UTF-8 NDJSON (one JSON-RPC 2.0 message per `\n`).
 */

export const ENGINE_RPC_ENV = {
  pipe: 'AETHER_RPC_PIPE',
  token: 'AETHER_RPC_TOKEN',
  disable: 'AETHER_RPC_DISABLE'
} as const

export const ENGINE_RPC_PROTOCOL_VERSION = 1 as const

export const ENGINE_RPC_DEFAULT_SUBSCRIPTIONS = [
  'subagent.lifecycle',
  'mcp.elicitation.request',
  'mcp.server.event',
  'command.output.delta',
  'cron.run.updated',
  'cron.notification.created'
] as const

export type EngineRpcSubscription = (typeof ENGINE_RPC_DEFAULT_SUBSCRIPTIONS)[number]

export type EngineRpcId = number | string

export interface JsonRpcRequest<M extends string = string, P = unknown> {
  jsonrpc: '2.0'
  id: EngineRpcId
  method: M
  params?: P
}

export interface JsonRpcNotification<M extends string = string, P = unknown> {
  jsonrpc: '2.0'
  method: M
  params?: P
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcSuccessResponse<R = unknown> {
  jsonrpc: '2.0'
  id: EngineRpcId
  result: R
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  id: EngineRpcId | null
  error: JsonRpcErrorObject
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccessResponse<R> | JsonRpcErrorResponse

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse

// ─── Client → Engine RPC Methods ─────────────────────────────────────────────

export interface EngineRpcAuthParams {
  token: string
  role: 'control'
  subscriptions: readonly EngineRpcSubscription[]
}

export interface EngineRpcAuthResult {
  ok: true
  protocolVersion: typeof ENGINE_RPC_PROTOCOL_VERSION | number
  instanceId: string
  capabilities: string[] | Record<string, unknown>
}

export interface EngineRpcHealthResult {
  ok?: boolean
  status?: string
  version?: string
  instanceId?: string
  buildId?: string
  protocolVersion?: number
  uptimeMs?: number
  [key: string]: unknown
}

export type EngineRpcResponseEncoding = 'json' | 'text' | 'base64'

export interface EngineRpcHttpRequestParams {
  method: string
  path: string
  query?: Record<string, string | number | boolean | undefined>
  headers?: Record<string, string>
  body?: unknown
  responseEncoding?: EngineRpcResponseEncoding
}

export interface EngineRpcHttpRequestResult {
  status: number
  headers?: Record<string, string>
  body: unknown
  encoding: EngineRpcResponseEncoding
}

export interface EngineRpcChatStreamCancelParams {
  streamId?: string
  requestId?: string
  sessionId?: string
  [key: string]: unknown
}

export interface EngineRpcMcpElicitationRespondParams {
  requestId: string
  action: 'accept' | 'decline' | 'cancel' | string
  content?: Record<string, unknown>
  [key: string]: unknown
}

export interface EngineRpcCommandJobStdinParams {
  jobId: string
  data: string
  eof?: boolean
}

export interface EngineRpcCommandJobCancelParams {
  jobId: string
  reason?: string
}

export interface EngineRpcCommandJobSubscriptionParams {
  jobId: string
}

export interface EngineRpcAckResult {
  ok?: boolean
  [key: string]: unknown
}

export interface EngineRpcMethodMap {
  'rpc.authenticate': {
    params: EngineRpcAuthParams
    result: EngineRpcAuthResult
  }
  'engine.health': {
    params: Record<string, never> | undefined
    result: EngineRpcHealthResult
  }
  'engine.request': {
    params: EngineRpcHttpRequestParams
    result: EngineRpcHttpRequestResult
  }
  'chat.stream.cancel': {
    params: EngineRpcChatStreamCancelParams
    result: EngineRpcAckResult
  }
  'mcp.elicitation.respond': {
    params: EngineRpcMcpElicitationRespondParams
    result: EngineRpcAckResult
  }
  'command.job.stdin': {
    params: EngineRpcCommandJobStdinParams
    result: EngineRpcAckResult
  }
  'command.job.cancel': {
    params: EngineRpcCommandJobCancelParams
    result: EngineRpcAckResult
  }
  'command.job.subscribe': {
    params: EngineRpcCommandJobSubscriptionParams
    result: EngineRpcAckResult
  }
  'command.job.unsubscribe': {
    params: EngineRpcCommandJobSubscriptionParams
    result: EngineRpcAckResult
  }
}

export type EngineRpcMethod = keyof EngineRpcMethodMap

// ─── Engine → Client Active Notifications ────────────────────────────────────

export interface SubagentLifecycleNotificationParams {
  runId: string
  sessionId?: string
  parentSessionId?: string
  status?: string
  event?: string
  phase?: string
  updatedAt?: number
  [key: string]: unknown
}

export interface McpElicitationRequestNotificationParams {
  requestId: string
  serverName?: string
  message?: string
  requestedSchema?: Record<string, unknown>
  [key: string]: unknown
}

export interface McpServerEventNotificationParams {
  serverName?: string
  event?: string
  status?: string
  payload?: unknown
  [key: string]: unknown
}

export interface CommandOutputDeltaNotificationParams {
  jobId: string
  stream?: 'stdout' | 'stderr' | string
  chunk?: string
  data?: string
  seq?: number
  done?: boolean
  [key: string]: unknown
}

export interface EngineRpcNotificationMap {
  'subagent.lifecycle': SubagentLifecycleNotificationParams
  'mcp.elicitation.request': McpElicitationRequestNotificationParams
  'mcp.server.event': McpServerEventNotificationParams
  'command.output.delta': CommandOutputDeltaNotificationParams
}

export type EngineRpcKnownNotification = {
  [K in keyof EngineRpcNotificationMap]: {
    method: K
    params: EngineRpcNotificationMap[K]
  }
}[keyof EngineRpcNotificationMap]

export interface EngineRpcGenericNotification {
  method: string
  params?: Record<string, unknown> | unknown
}

export type EngineRpcNotification = EngineRpcKnownNotification | EngineRpcGenericNotification
