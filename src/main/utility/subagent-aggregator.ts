/**
 * Resident subagent state aggregator running inside Electron `utilityProcess`.
 *
 * Responsibilities:
 * 1. Consume raw `subagentEvent` frames straight from `EngineStreamBridge` (zero
 *    main-process relay, zero renderer-side JSON/reducer churn).
 * 2. Run authoritative `reduceSubagentEvent` / `reduceSubagentRun` with bounded
 *    LRU resident-byte eviction.
 * 3. Silently recover sequence gaps (`gap`) and handle `subagent.lifecycle` RPC
 *    notifications by fetching authoritative run summaries in the utility process.
 * 4. Run 5s directory reconciliation polling per watched session and diff against
 *    cached runs so the renderer receives only minimal incremental `subagent-patch`
 *    frames over its direct `MessagePort` (0 messages when nothing changed).
 *
 * IMPORTANT: Never import `electron` here or in transitive imports.
 */
import type { SubagentPatchPayload, SubagentPatchSource, StreamEvent } from '../../shared/ipc'
import type { SubagentRun } from '../../shared/subagent'
import {
  SUBAGENT_CACHE_MAX_BYTES,
  isSubagentActive,
  reduceSubagentEvent,
  reduceSubagentRun,
  subagentResidentBytes
} from '../../shared/subagent-reducer'
import type { UtilityClientPort } from './engine-stream-bridge'
import type {
  UtilitySubagentLifecycleMessage,
  UtilitySubagentWatchMessage
} from './protocol'

const DEFAULT_PATCH_WINDOW_MS = 60
const DEFAULT_WATCH_INTERVAL_MS = 5000
const MAX_RUNS_PER_CLIENT = 512

export interface SubagentAggregatorOptions {
  fetchImpl?: typeof fetch
  /** Coalescing window (ms) for same-status streaming updates. Default: 60ms. */
  patchWindowMs?: number
  /** Default directory reconciliation polling interval (ms). Default: 5000ms. */
  defaultWatchIntervalMs?: number
}

export interface SubagentStreamEndpointHint {
  url: string
  headers: Record<string, string>
}

interface EndpointCredentials {
  baseUrl: string
  headers: Record<string, string>
  protocol: 1 | 2
}

interface ActiveSessionWatch {
  sessionId: string
  selectedRunId?: string
  baseUrl: string
  headers: Record<string, string>
  protocol: 1 | 2
  intervalMs: number
  timer: ReturnType<typeof setInterval> | null
  inFlight: boolean
  controller: AbortController
}

interface ClientAggregatorState {
  clientId: number
  port: UtilityClientPort
  runs: Map<string, SubagentRun>
  residentSizes: Map<string, number>
  residentBytes: number
  dirtyRuns: Map<string, SubagentRun>
  dirtyRemovals: Set<string>
  dirtySource: SubagentPatchSource
  dirtySessionId?: string
  flushTimer: ReturnType<typeof setTimeout> | null
  watches: Map<string, ActiveSessionWatch>
  latestEndpoint?: EndpointCredentials
  inFlightRecoveries: Set<string>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function extractSubagentRunId(raw: unknown): string | undefined {
  const obj = record(raw)
  if (!obj) return undefined
  if (typeof obj.runId === 'string' && obj.runId) return obj.runId
  const snap = record(obj.snapshot) ?? record(obj.view)
  return typeof snap?.runId === 'string' && snap.runId ? snap.runId : undefined
}

function extractOriginBaseUrl(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

function sanitizeEndpointHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'accept' || lower === 'content-type' || lower === 'content-length') continue
    if (typeof value === 'string' && value.length > 0) {
      out[key] = value
    }
  }
  return out
}

function detectProtocolFromHeaders(headers: Record<string, string>): 1 | 2 {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'x-aether-subagent-protocol' && value.trim() === '2') {
      return 2
    }
  }
  return 2
}

/**
 * Lightweight structural diff check for directory polling so unchanged runs
 * never trigger redundant MessagePort traffic or renderer re-renders.
 */
function hasMeaningfulRunChange(previous: SubagentRun | undefined, next: SubagentRun): boolean {
  if (!previous) return true
  if (previous.schemaVersion !== next.schemaVersion) return true
  if (previous.lastSeq !== next.lastSeq) return true
  if (previous.status !== next.status) return true
  if (previous.updatedAt !== next.updatedAt) return true
  if (previous.finishedAt !== next.finishedAt) return true
  if (previous.stopReason !== next.stopReason) return true
  if (previous.waitingFor !== next.waitingFor) return true
  if (previous.resultRef !== next.resultRef) {
    return true
  }
  if (previous.error?.message !== next.error?.message || previous.error?.code !== next.error?.code) {
    return true
  }
  if (previous.schemaVersion === 2 && next.schemaVersion === 2) {
    if (previous.resultHash !== next.resultHash) return true
    if (previous.coverage.toolCount !== next.coverage.toolCount) return true
    if (previous.coverage.activeToolCount !== next.coverage.activeToolCount) return true
    if (previous.latestActivity?.id !== next.latestActivity?.id) return true
    if (previous.latestActivity?.status !== next.latestActivity?.status) return true
    if (previous.latestActivity?.revisionSeq !== next.latestActivity?.revisionSeq) return true
  } else if (previous.schemaVersion === 1 && next.schemaVersion === 1) {
    if (previous.toolCalls.length !== next.toolCalls.length) return true
  }
  return false
}

export class SubagentAggregator {
  private readonly fetchImpl: typeof fetch
  private readonly patchWindowMs: number
  private readonly defaultWatchIntervalMs: number
  private readonly clients = new Map<number, ClientAggregatorState>()

  constructor(options: SubagentAggregatorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.patchWindowMs =
      typeof options.patchWindowMs === 'number' && options.patchWindowMs >= 0
        ? options.patchWindowMs
        : DEFAULT_PATCH_WINDOW_MS
    this.defaultWatchIntervalMs =
      typeof options.defaultWatchIntervalMs === 'number' && options.defaultWatchIntervalMs >= 100
        ? options.defaultWatchIntervalMs
        : DEFAULT_WATCH_INTERVAL_MS
  }

  attachClient(clientId: number, port: UtilityClientPort): void {
    const existing = this.clients.get(clientId)
    if (existing) {
      // Preserve cached runs & active watches across port rebinds, just swap the port.
      existing.port = port
      return
    }
    this.clients.set(clientId, {
      clientId,
      port,
      runs: new Map(),
      residentSizes: new Map(),
      residentBytes: 0,
      dirtyRuns: new Map(),
      dirtyRemovals: new Set(),
      dirtySource: 'stream',
      flushTimer: null,
      watches: new Map(),
      inFlightRecoveries: new Set()
    })
  }

  detachClient(clientId: number): void {
    const client = this.clients.get(clientId)
    if (!client) return
    this.clearFlushTimer(client)
    for (const watch of client.watches.values()) {
      this.disposeWatch(watch)
    }
    client.watches.clear()
    client.runs.clear()
    client.residentSizes.clear()
    client.dirtyRuns.clear()
    client.dirtyRemovals.clear()
    client.inFlightRecoveries.clear()
    this.clients.delete(clientId)
  }

  hasAttachedClient(clientId: number): boolean {
    return this.clients.has(clientId)
  }

  resetAll(): void {
    for (const client of this.clients.values()) {
      this.clearFlushTimer(client)
      for (const watch of client.watches.values()) {
        this.disposeWatch(watch)
      }
      client.watches.clear()
      client.runs.clear()
      client.residentSizes.clear()
      client.residentBytes = 0
      client.dirtyRuns.clear()
      client.dirtyRemovals.clear()
      client.inFlightRecoveries.clear()
      client.latestEndpoint = undefined
    }
  }

  dispose(): void {
    for (const clientId of [...this.clients.keys()]) {
      this.detachClient(clientId)
    }
  }

  /**
   * Consume a parsed SSE event straight from `EngineStreamBridge`.
   * Returns `true` when the event carried a `subagentEvent` handled by this aggregator.
   */
  ingestStreamEvent(
    clientId: number,
    event: StreamEvent,
    endpointHint?: SubagentStreamEndpointHint
  ): boolean {
    if (event.type !== 'payload') return false
    const payload = record(event.payload)
    if (!payload || !payload.subagentEvent) return false
    const client = this.clients.get(clientId)
    if (!client) return false

    if (endpointHint) {
      const baseUrl = extractOriginBaseUrl(endpointHint.url)
      if (baseUrl) {
        client.latestEndpoint = {
          baseUrl,
          headers: sanitizeEndpointHeaders(endpointHint.headers),
          protocol: detectProtocolFromHeaders(endpointHint.headers)
        }
      }
    }

    this.ingestWireSubagentEvent(client, payload.subagentEvent)
    return true
  }

  startWatch(req: UtilitySubagentWatchMessage): void {
    const client = this.clients.get(req.clientId)
    if (!client) return

    const headers = sanitizeEndpointHeaders(req.headers)
    const intervalMs =
      typeof req.intervalMs === 'number' && req.intervalMs >= 100
        ? req.intervalMs
        : this.defaultWatchIntervalMs

    client.latestEndpoint = {
      baseUrl: req.baseUrl,
      headers,
      protocol: req.protocol
    }

    const existing = client.watches.get(req.sessionId)
    if (existing) {
      const sameConfig =
        existing.baseUrl === req.baseUrl &&
        existing.protocol === req.protocol &&
        existing.intervalMs === intervalMs
      existing.selectedRunId = req.selectedRunId
      existing.headers = headers
      if (sameConfig) {
        void this.pollSessionWatch(client, existing)
        return
      }
      this.disposeWatch(existing)
      client.watches.delete(req.sessionId)
    }

    const watch: ActiveSessionWatch = {
      sessionId: req.sessionId,
      selectedRunId: req.selectedRunId,
      baseUrl: req.baseUrl,
      headers,
      protocol: req.protocol,
      intervalMs,
      timer: null,
      inFlight: false,
      controller: new AbortController()
    }
    watch.timer = setInterval(() => {
      void this.pollSessionWatch(client, watch)
    }, intervalMs)
    if (typeof watch.timer === 'object' && 'unref' in watch.timer) {
      watch.timer.unref()
    }
    client.watches.set(req.sessionId, watch)
    void this.pollSessionWatch(client, watch)
  }

  stopWatch(clientId: number, sessionId?: string): void {
    const client = this.clients.get(clientId)
    if (!client) return
    if (sessionId) {
      const watch = client.watches.get(sessionId)
      if (!watch) return
      this.disposeWatch(watch)
      client.watches.delete(sessionId)
      return
    }
    for (const watch of client.watches.values()) {
      this.disposeWatch(watch)
    }
    client.watches.clear()
  }

  handleLifecycleNotification(msg: UtilitySubagentLifecycleMessage): void {
    const runId = msg.runId.trim()
    if (!runId) return
    for (const client of this.clients.values()) {
      const watch = msg.parentSessionId ? client.watches.get(msg.parentSessionId) : undefined
      const endpoint: EndpointCredentials | undefined =
        msg.baseUrl && msg.headers
          ? {
              baseUrl: msg.baseUrl,
              headers: sanitizeEndpointHeaders(msg.headers),
              protocol: msg.protocol ?? 2
            }
          : watch
            ? { baseUrl: watch.baseUrl, headers: watch.headers, protocol: watch.protocol }
            : client.latestEndpoint
      if (!endpoint) continue
      void this.fetchAndMergeSingleRun(client, runId, endpoint, 'lifecycle')
    }
  }

  private disposeWatch(watch: ActiveSessionWatch): void {
    if (watch.timer !== null) {
      clearInterval(watch.timer)
      watch.timer = null
    }
    watch.controller.abort()
  }

  private clearFlushTimer(client: ClientAggregatorState): void {
    if (client.flushTimer !== null) {
      clearTimeout(client.flushTimer)
      client.flushTimer = null
    }
  }

  private ingestWireSubagentEvent(client: ClientAggregatorState, raw: unknown): void {
    const runId = extractSubagentRunId(raw)
    const previous = runId ? client.runs.get(runId) : undefined
    const result = reduceSubagentEvent(previous, raw)

    if (result.status === 'gap') {
      const targetId = result.run?.runId ?? runId
      if (targetId && client.latestEndpoint) {
        void this.fetchAndMergeSingleRun(client, targetId, client.latestEndpoint, 'recovery')
      }
      return
    }

    if (result.status !== 'applied' || !result.run) {
      return
    }

    const next = result.run
    const immediate =
      !previous ||
      previous.status !== next.status ||
      !isSubagentActive(next.status)

    this.storeRunAndQueuePatch(client, next, 'stream', immediate, next.parentSessionId)
  }

  private storeRunAndQueuePatch(
    client: ClientAggregatorState,
    next: SubagentRun,
    source: SubagentPatchSource,
    immediate: boolean,
    sessionId?: string
  ): void {
    const existingSize = client.residentSizes.get(next.runId) ?? 0
    const nextSize = subagentResidentBytes(next)

    // Refresh LRU order.
    client.runs.delete(next.runId)
    client.runs.set(next.runId, next)
    client.residentSizes.set(next.runId, nextSize)
    client.residentBytes += nextSize - existingSize

    // Enforce bounded LRU memory budget without evicting active runs.
    if (client.runs.size > MAX_RUNS_PER_CLIENT || client.residentBytes > SUBAGENT_CACHE_MAX_BYTES) {
      for (const [candidateId, candidate] of client.runs) {
        if (client.runs.size <= MAX_RUNS_PER_CLIENT && client.residentBytes <= SUBAGENT_CACHE_MAX_BYTES) {
          break
        }
        if (candidateId === next.runId || isSubagentActive(candidate.status)) continue
        client.runs.delete(candidateId)
        const removedBytes = client.residentSizes.get(candidateId) ?? 0
        client.residentSizes.delete(candidateId)
        client.residentBytes = Math.max(0, client.residentBytes - removedBytes)
        client.dirtyRuns.delete(candidateId)
        client.dirtyRemovals.add(candidateId)
      }
    }

    client.dirtyRemovals.delete(next.runId)
    client.dirtyRuns.set(next.runId, next)
    client.dirtySource = source
    if (sessionId) client.dirtySessionId = sessionId

    if (immediate || this.patchWindowMs <= 0) {
      this.flushDirtyPatch(client)
      return
    }
    if (client.flushTimer === null) {
      client.flushTimer = setTimeout(() => {
        client.flushTimer = null
        this.flushDirtyPatch(client)
      }, this.patchWindowMs)
    }
  }

  private flushDirtyPatch(client: ClientAggregatorState): void {
    this.clearFlushTimer(client)
    if (client.dirtyRuns.size === 0 && client.dirtyRemovals.size === 0) return

    const updatedRuns = [...client.dirtyRuns.values()]
    const removedRunIds = client.dirtyRemovals.size > 0 ? [...client.dirtyRemovals] : undefined
    const patch: SubagentPatchPayload = {
      source: client.dirtySource,
      ...(client.dirtySessionId ? { sessionId: client.dirtySessionId } : {}),
      updatedRuns,
      ...(removedRunIds ? { removedRunIds } : {})
    }

    client.dirtyRuns.clear()
    client.dirtyRemovals.clear()
    client.dirtySessionId = undefined

    try {
      client.port.postMessage({
        type: 'subagent-patch',
        patch
      })
    } catch {
      // Port may close while window is tearing down; detachClient cleans up.
    }
  }

  private async fetchAndMergeSingleRun(
    client: ClientAggregatorState,
    runId: string,
    endpoint: EndpointCredentials,
    source: 'recovery' | 'lifecycle' | 'poll'
  ): Promise<void> {
    if (!this.clients.has(client.clientId)) return
    if (client.inFlightRecoveries.has(runId)) return
    client.inFlightRecoveries.add(runId)

    try {
      const view = endpoint.protocol === 2 ? 'summary' : 'legacy'
      const url = `${endpoint.baseUrl}/api/v1/subagent/runs/${encodeURIComponent(runId)}?view=${view}`
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...endpoint.headers,
        ...(endpoint.protocol === 2 ? { 'x-aether-subagent-protocol': '2' } : {})
      }
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'error'
      })
      if (!res.ok) return
      const json: unknown = await res.json()
      const jsonObj = record(json)
      const rawRun = jsonObj && 'data' in jsonObj ? jsonObj.data : json
      if (!this.clients.has(client.clientId)) return

      const previous = client.runs.get(runId)
      const reduced = reduceSubagentRun(previous, rawRun)
      if (reduced.status !== 'applied' || !reduced.run) return
      if (!hasMeaningfulRunChange(previous, reduced.run)) return

      this.storeRunAndQueuePatch(client, reduced.run, source, true, reduced.run.parentSessionId)
    } catch {
      // Non-fatal; next poll or stream event will reconcile.
    } finally {
      client.inFlightRecoveries.delete(runId)
    }
  }

  private async pollSessionWatch(
    client: ClientAggregatorState,
    watch: ActiveSessionWatch
  ): Promise<void> {
    if (!this.clients.has(client.clientId)) return
    if (watch.inFlight || watch.controller.signal.aborted) return
    watch.inFlight = true

    try {
      const view = watch.protocol === 2 ? 'summary' : 'legacy'
      const qs = new URLSearchParams({
        parentSessionId: watch.sessionId,
        view
      })
      const url = `${watch.baseUrl}/api/v1/subagent/runs?${qs.toString()}`
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...watch.headers,
        ...(watch.protocol === 2 ? { 'x-aether-subagent-protocol': '2' } : {})
      }

      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: watch.controller.signal,
        redirect: 'error'
      })
      if (!res.ok) return
      const json: unknown = await res.json()
      const jsonObj = record(json)
      const payload = jsonObj && 'data' in jsonObj ? jsonObj.data : json
      if (!this.clients.has(client.clientId) || watch.controller.signal.aborted) return

      const rawRuns: unknown[] = Array.isArray(payload)
        ? payload
        : Array.isArray(record(payload)?.runs)
          ? (record(payload)!.runs as unknown[])
          : []

      let changed = false
      let sawSelected = false
      for (const rawRun of rawRuns) {
        const runId = extractSubagentRunId(rawRun)
        if (!runId) continue
        if (watch.selectedRunId && runId === watch.selectedRunId) sawSelected = true
        const previous = client.runs.get(runId)
        const reduced = reduceSubagentRun(previous, rawRun)
        if (reduced.status !== 'applied' || !reduced.run) continue
        if (!hasMeaningfulRunChange(previous, reduced.run)) continue

        // Queue all changed runs from this poll cycle into one minimal patch.
        this.storeRunAndQueuePatch(client, reduced.run, 'poll', false, watch.sessionId)
        changed = true
      }

      if (changed) {
        this.flushDirtyPatch(client)
      }

      // If the user has selected a run outside the first page, keep it live too.
      if (watch.selectedRunId && !sawSelected) {
        void this.fetchAndMergeSingleRun(
          client,
          watch.selectedRunId,
          { baseUrl: watch.baseUrl, headers: watch.headers, protocol: watch.protocol },
          'poll'
        )
      }
    } catch {
      // Non-fatal background poll error; next interval will retry.
    } finally {
      watch.inFlight = false
    }
  }
}
