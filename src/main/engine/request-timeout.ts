import type { EngineRequestInput } from '../../shared/ipc'
import { normalizeEnginePath } from './protocol'

const DEFAULT_MANAGEMENT_TIMEOUT_MS = 120000
const SESSION_STATUS_TIMEOUT_MS = 5000
const HISTORY_OBSERVATION_TIMEOUT_MS = 15000
const SUBAGENT_OBSERVATION_TIMEOUT_MS = 5000
const STEER_TIMEOUT_MS = 10000
const CANCEL_TIMEOUT_MS = 10000
const MAX_TIMEOUT_MS = 2147483647
const MCP_RESPONSE_GRACE_MS = 5000
// Initialize/version retry, notification, discovery and compatibility fallbacks.
const MCP_CONNECT_PHASES = 6

/** MCP owns its request deadline; the bridge allows time for the result envelope. */
export function managementRequestTimeout(
  input: Pick<EngineRequestInput, 'method' | 'path' | 'query' | 'timeoutMs'>
): number | null {
  const path = normalizeEnginePath(input.path).split('?')[0]
  // Plugin jobs and media graph/export runs have their own server-side job/FFmpeg
  // deadlines; their lifetime is bound to the connection signal, not the 120s management cap.
  if (input.method === 'POST' && (
    path.startsWith('/api/v1/plugins/') ||
    path === '/api/v1/media/graph/execute' ||
    path === '/api/v1/media/exports'
  )) return null
  // A hung status probe must not block every task's next reconciliation cycle.
  if (input.method === 'GET' && path === '/api/v1/chat/status') return SESSION_STATUS_TIMEOUT_MS
  if (input.method === 'GET' && path === '/api/v1/performance/runtime') return SESSION_STATUS_TIMEOUT_MS
  // History maintenance may delay a snapshot while the durable run continues.
  // Cancel the real fetch promptly so observation cannot monopolize recovery.
  if (input.method === 'GET' && (path === '/api/v1/chat/snapshot' ||
    /^\/api\/v1\/conversations\/[^/?#]+$/.test(path))) return HISTORY_OBSERVATION_TIMEOUT_MS
  // Observation shares two real transport slots; a stalled child read must
  // release its fetch before another discovery or selected run can proceed.
  if (input.method === 'GET' && (path === '/api/v1/subagent/discovery' ||
    /^\/api\/v1\/subagent\/runs\/[^/?#]+$/.test(path) && input.query?.view === 'summary'))
    return SUBAGENT_OBSERVATION_TIMEOUT_MS
  // In-flight steer requests enqueue into memory; fail promptly instead of waiting 120s.
  if (input.method === 'POST' && /^\/api\/v1\/sessions\/[^/?#]+\/steer$/.test(path)) return STEER_TIMEOUT_MS
  // User cancellation interrupts immediately and must never hang for the 120s management cap.
  if (input.method === 'POST' && path === '/api/v1/chat/cancel') return CANCEL_TIMEOUT_MS
  const isMcpTest = input.method === 'POST' && /^\/api\/v1\/mcp\/servers\/[^/]+\/test$/.test(path)
  if (!isMcpTest || input.timeoutMs === undefined) return DEFAULT_MANAGEMENT_TIMEOUT_MS
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 0 || input.timeoutMs > MAX_TIMEOUT_MS)
    throw new Error('MCP 请求超时必须是 0 到 2147483647 之间的整数毫秒')
  if (input.timeoutMs === 0) return null
  const connectBudget = input.timeoutMs * MCP_CONNECT_PHASES + MCP_RESPONSE_GRACE_MS
  // Server phase deadlines remain active when the aggregate exceeds a Node timer.
  return connectBudget > MAX_TIMEOUT_MS ? null : connectBudget
}

export function managementRequestSignal(
  input: Pick<EngineRequestInput, 'method' | 'path' | 'query' | 'timeoutMs'>,
  connectionSignal: AbortSignal
): AbortSignal {
  const timeoutMs = managementRequestTimeout(input)
  // Unlimited requests still end immediately when the connection is switched or closed.
  return timeoutMs === null
    ? connectionSignal
    : AbortSignal.any([connectionSignal, AbortSignal.timeout(timeoutMs)])
}
