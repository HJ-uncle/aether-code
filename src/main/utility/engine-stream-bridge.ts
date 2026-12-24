import type { StreamEvent } from '../../shared/ipc'
import { isExplicitRequestRejection } from '../../shared/stream-event'
import { parseSseBlock } from '../engine/sse'
import { StreamAcknowledgement } from '../engine/stream-acknowledgement'
import type {
  RendererPortStreamAckMessage,
  StreamHttpRejectedDiagnostic,
  StreamRejectionSummary,
  UtilityPortToRendererMessage,
  UtilityStreamEndDiagnostic,
  UtilityStreamMetrics,
  UtilityStreamStartMessage,
  UtilityToMainMessage
} from './protocol'

/**
 * Minimal MessagePort contract satisfied by both Electron's `MessagePortMain`
 * inside `utilityProcess` and Node `worker_threads.MessagePort` / test doubles.
 */
export interface UtilityClientPort {
  postMessage(message: UtilityPortToRendererMessage): void
  on(event: 'message', listener: (ev: unknown) => void): void
  removeListener?(event: 'message', listener: (ev: unknown) => void): void
  start?: () => void
  close?: () => void
}

interface AttachedClient {
  port: UtilityClientPort
  onMessage: (ev: unknown) => void
}

interface ActiveUtilityStream {
  routeId: string
  streamId: string
  clientId: number
  endpoint: { url: string; headers: Record<string, string> }
  controller: AbortController
  acknowledgement: StreamAcknowledgement | null
  pendingBatch: StreamEvent[]
  batchTimer: ReturnType<typeof setTimeout> | null
  metrics: UtilityStreamMetrics
}

export interface EngineStreamBridgeOptions {
  postToMain: (message: UtilityToMainMessage) => void
  fetchImpl?: typeof fetch
  /** Coalescing window (ms) for non-ack high-throughput SSE frames. Default: 16ms (~1 frame). */
  batchWindowMs?: number
  /** Max events coalesced into a single `stream-batch` postMessage. Default: 64. */
  maxBatchSize?: number
  /** Optional hook invoked synchronously before posting each parsed event to the renderer port. */
  onStreamEvent?: (
    clientId: number,
    event: StreamEvent,
    endpoint: { url: string; headers: Record<string, string> }
  ) => unknown
  /** Optional diagnostic hook when `onStreamEvent` throws or rejects. */
  onStreamEventError?: (
    error: unknown,
    context: {
      clientId: number
      routeId: string
      streamId: string
      eventType: StreamEvent['type']
    }
  ) => void
}

const DEFAULT_BATCH_WINDOW_MS = 16
const DEFAULT_MAX_BATCH_SIZE = 64

const REQUEST_ID_PATTERN = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?:req|request)[_-][a-z0-9_-]{8,64})$/i
const MAX_DIAGNOSTIC_ERROR_LENGTH = 240

function extractSafePathname(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

function extractSafeRequestId(headers: Headers): string | undefined {
  const requestId = headers.get('x-request-id')
  return requestId && REQUEST_ID_PATTERN.test(requestId) ? requestId : undefined
}

function truncateDiagnosticMessage(message: string): string {
  return message.length > MAX_DIAGNOSTIC_ERROR_LENGTH
    ? `${message.slice(0, MAX_DIAGNOSTIC_ERROR_LENGTH)}…`
    : message
}

function extractPortPayload(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && 'data' in raw) {
    return (raw as { data: unknown }).data
  }
  return raw
}

function isRendererAckMessage(value: unknown): value is RendererPortStreamAckMessage {
  if (!value || typeof value !== 'object') return false
  const msg = value as Partial<RendererPortStreamAckMessage>
  return (
    msg.type === 'stream-ack' &&
    typeof msg.streamId === 'string' &&
    typeof msg.ackId === 'string' &&
    msg.ackId.length > 0
  )
}

function clientStreamKey(clientId: number, streamId: string): string {
  return `${clientId}:${streamId}`
}

/**
 * Runs inside the Electron utilityProcess (zero `electron` imports).
 * Executes engine SSE `fetch()` + UTF-8 decoding + `parseSseBlock` and pushes
 * frames straight onto the renderer Preload `MessagePort`, bypassing main-process IPC.
 */
export class EngineStreamBridge {
  private readonly postToMain: (message: UtilityToMainMessage) => void
  private readonly fetchImpl: typeof fetch
  private readonly batchWindowMs: number
  private readonly maxBatchSize: number
  private readonly onStreamEvent?: EngineStreamBridgeOptions['onStreamEvent']
  private readonly onStreamEventError?: EngineStreamBridgeOptions['onStreamEventError']
  private readonly clients = new Map<number, AttachedClient>()
  private readonly streams = new Map<string, ActiveUtilityStream>()
  private readonly clientStreamRoutes = new Map<string, string>()

  constructor(options: EngineStreamBridgeOptions) {
    this.postToMain = options.postToMain
    this.fetchImpl = options.fetchImpl ?? fetch
    this.batchWindowMs =
      typeof options.batchWindowMs === 'number' && options.batchWindowMs >= 0
        ? options.batchWindowMs
        : DEFAULT_BATCH_WINDOW_MS
    this.maxBatchSize =
      typeof options.maxBatchSize === 'number' && options.maxBatchSize >= 1
        ? options.maxBatchSize
        : DEFAULT_MAX_BATCH_SIZE
    this.onStreamEvent = options.onStreamEvent
    this.onStreamEventError = options.onStreamEventError
  }

  attachClient(clientId: number, port: UtilityClientPort): void {
    const existing = this.clients.get(clientId)
    if (existing) {
      existing.port.removeListener?.('message', existing.onMessage)
      try {
        existing.port.close?.()
      } catch {
        // Ignore close errors on already-closed ports.
      }
      this.clients.delete(clientId)
    }

    const onMessage = (raw: unknown): void => {
      const payload = extractPortPayload(raw)
      if (!isRendererAckMessage(payload)) return
      const routeId =
        typeof payload.routeId === 'string' && payload.routeId
          ? payload.routeId
          : this.clientStreamRoutes.get(clientStreamKey(clientId, payload.streamId))
      if (!routeId) return
      const active = this.streams.get(routeId)
      if (!active || active.clientId !== clientId) return
      active.acknowledgement?.acknowledge(payload.ackId)
    }

    port.on('message', onMessage)
    port.start?.()
    this.clients.set(clientId, { port, onMessage })
  }

  detachClient(clientId: number): void {
    const existing = this.clients.get(clientId)
    if (existing) {
      existing.port.removeListener?.('message', existing.onMessage)
      try {
        existing.port.close?.()
      } catch {
        // Ignore close errors on detached ports.
      }
      this.clients.delete(clientId)
    }
    for (const active of this.streams.values()) {
      if (active.clientId === clientId) {
        this.clearBatchTimer(active)
        active.controller.abort()
      }
    }
  }

  acknowledgeStream(routeId: string, ackId: string): boolean {
    const active = this.streams.get(routeId)
    return active?.acknowledgement?.acknowledge(ackId) ?? false
  }

  abortStream(routeId: string): void {
    const active = this.streams.get(routeId)
    if (!active) return
    this.clearBatchTimer(active)
    active.controller.abort()
  }

  abortAll(): void {
    for (const active of this.streams.values()) {
      this.clearBatchTimer(active)
      active.controller.abort()
    }
    for (const [clientId, attached] of this.clients) {
      attached.port.removeListener?.('message', attached.onMessage)
      try {
        attached.port.close?.()
      } catch {
        // Ignore close errors during shutdown.
      }
      this.clients.delete(clientId)
    }
  }

  startStream(req: UtilityStreamStartMessage): void {
    const previous = this.streams.get(req.routeId)
    if (previous) {
      previous.controller.abort()
    }

    const controller = new AbortController()
    const acknowledgement = req.flowControl === 'ack' ? new StreamAcknowledgement() : null
    const active: ActiveUtilityStream = {
      routeId: req.routeId,
      streamId: req.streamId,
      clientId: req.clientId,
      endpoint: { url: req.url, headers: req.headers },
      controller,
      acknowledgement,
      pendingBatch: [],
      batchTimer: null,
      metrics: {
        directPortMessages: 0,
        directPortEvents: 0,
        batchMessages: 0,
        fallbackEvents: 0
      }
    }
    this.streams.set(req.routeId, active)
    this.clientStreamRoutes.set(clientStreamKey(req.clientId, req.streamId), req.routeId)

    void this.runStream(req, active)
  }

  private clearBatchTimer(active: ActiveUtilityStream): void {
    if (active.batchTimer !== null) {
      clearTimeout(active.batchTimer)
      active.batchTimer = null
    }
  }

  private sendBatchNow(active: ActiveUtilityStream, events: StreamEvent[]): void {
    if (events.length === 0) return
    const client = this.clients.get(active.clientId)
    if (client) {
      try {
        if (events.length === 1) {
          client.port.postMessage({
            type: 'stream-event',
            routeId: active.routeId,
            streamId: active.streamId,
            event: events[0]
          })
          active.metrics.directPortMessages += 1
          active.metrics.directPortEvents += 1
        } else {
          client.port.postMessage({
            type: 'stream-batch',
            routeId: active.routeId,
            streamId: active.streamId,
            events
          })
          active.metrics.directPortMessages += 1
          active.metrics.directPortEvents += events.length
          active.metrics.batchMessages += 1
        }
        return
      } catch {
        // Fall through to control-channel fallback if the port closed mid-flight.
      }
    }
    for (const event of events) {
      active.metrics.fallbackEvents += 1
      this.postToMain({
        type: 'stream-fallback-event',
        routeId: active.routeId,
        streamId: active.streamId,
        clientId: active.clientId,
        event
      })
    }
  }

  private flushPendingBatch(active: ActiveUtilityStream): void {
    this.clearBatchTimer(active)
    if (active.pendingBatch.length === 0) return
    const batch = active.pendingBatch
    active.pendingBatch = []
    this.sendBatchNow(active, batch)
  }

  private emitPayloadEvent(active: ActiveUtilityStream, event: StreamEvent): void {
    if (active.acknowledgement || this.batchWindowMs <= 0) {
      this.flushPendingBatch(active)
      this.sendBatchNow(active, [event])
      return
    }
    active.pendingBatch.push(event)
    if (active.pendingBatch.length >= this.maxBatchSize) {
      this.flushPendingBatch(active)
      return
    }
    if (active.batchTimer === null) {
      active.batchTimer = setTimeout(() => {
        active.batchTimer = null
        this.flushPendingBatch(active)
      }, this.batchWindowMs)
    }
  }

  private reportStreamEventError(
    error: unknown,
    active: ActiveUtilityStream,
    event: StreamEvent
  ): void {
    try {
      this.onStreamEventError?.(error, {
        clientId: active.clientId,
        routeId: active.routeId,
        streamId: active.streamId,
        eventType: event.type
      })
    } catch {
      // Diagnostic hooks must never interrupt live SSE delivery.
    }
  }

  private notifyStreamEventObserver(active: ActiveUtilityStream, event: StreamEvent): void {
    if (!this.onStreamEvent) return
    try {
      const result = this.onStreamEvent(active.clientId, event, active.endpoint)
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch((error) => {
          this.reportStreamEventError(error, active, event)
        })
      }
    } catch (error) {
      this.reportStreamEventError(error, active, event)
    }
  }

  private emitToRenderer(active: ActiveUtilityStream, event: StreamEvent): void {
    this.notifyStreamEventObserver(active, event)
    if (event.type === 'payload' && !active.acknowledgement) {
      this.emitPayloadEvent(active, event)
      return
    }
    // Terminal/control frames and ack-gated payloads flush immediately in strict order.
    if (active.pendingBatch.length > 0 && !active.acknowledgement) {
      active.pendingBatch.push(event)
      this.flushPendingBatch(active)
      return
    }
    this.flushPendingBatch(active)
    this.sendBatchNow(active, [event])
  }

  private async runStream(req: UtilityStreamStartMessage, active: ActiveUtilityStream): Promise<void> {
    const startedAt = Date.now()
    const safePath = extractSafePathname(req.url)
    let eventCount = 0
    let rejection: StreamRejectionSummary | undefined
    let httpRejected: StreamHttpRejectedDiagnostic | undefined
    let diagnostic: UtilityStreamEndDiagnostic | undefined
    const makeDiagnostic = (
      outcome: UtilityStreamEndDiagnostic['outcome'],
      extra: Partial<Omit<UtilityStreamEndDiagnostic, 'mode' | 'method' | 'path' | 'outcome' | 'durationMs' | 'eventCount'>> = {}
    ): UtilityStreamEndDiagnostic => ({
      mode: req.mode,
      method: req.method,
      path: safePath,
      outcome,
      durationMs: Math.max(0, Date.now() - startedAt),
      eventCount,
      ...extra
    })

    try {
      const res = await this.fetchImpl(req.url, {
        redirect: 'error',
        method: req.method,
        headers: req.headers,
        body: req.method === 'POST' ? req.body : undefined,
        signal: active.controller.signal
      })

      if (!res.ok || !res.body) {
        const safeRequestId = extractSafeRequestId(res.headers)
        const envelope = (await res.json().catch(() => ({}))) as { code?: number; message?: string }
        if (res.status === 409 && envelope.code === 40902) {
          diagnostic = makeDiagnostic('snapshot-required-http', {
            status: res.status,
            code: envelope.code,
            reason: 'retention-gap',
            requestId: safeRequestId
          })
          this.emitToRenderer(active, {
            streamId: req.streamId,
            type: 'snapshot-required',
            reason: 'retention-gap'
          })
          return
        }
        httpRejected = { mode: req.mode, status: res.status, requestId: safeRequestId }
        diagnostic = makeDiagnostic('http-rejected', {
          status: res.status,
          code: envelope.code,
          requestId: safeRequestId
        })
        const baseMessage = envelope.message || `引擎流式请求失败：HTTP ${res.status}`
        const message = safeRequestId
          ? `${baseMessage}\n引擎响应请求 ID：${safeRequestId}`
          : baseMessage
        const requestRejected = isExplicitRequestRejection(res.status, envelope.code)
        if (requestRejected) {
          rejection = { message, status: res.status, code: envelope.code }
        }
        this.emitToRenderer(active, {
          streamId: req.streamId,
          type: 'error',
          status: res.status,
          code: envelope.code,
          message,
          requestRejected
        })
        return
      }

      const contentType = res.headers.get('content-type') ?? ''
      if (!contentType.includes('text/event-stream')) {
        const safeRequestId = extractSafeRequestId(res.headers)
        const text = await res.text()
        let message = `引擎返回了非流式响应（HTTP ${res.status}）`
        let code: number | undefined
        try {
          const parsed = JSON.parse(text) as { code?: number; message?: string }
          if (typeof parsed.message === 'string' && parsed.message) message = parsed.message
          if (typeof parsed.code === 'number') code = parsed.code
        } catch {
          // Non-JSON payload keeps default error message.
        }
        diagnostic = makeDiagnostic('non-sse', {
          status: res.status,
          code,
          requestId: safeRequestId
        })
        const requestRejected = isExplicitRequestRejection(res.status, code)
        if (requestRejected) {
          rejection = { message, status: res.status, code }
        }
        this.emitToRenderer(active, {
          streamId: req.streamId,
          type: 'error',
          status: res.status,
          code,
          message,
          requestRejected
        })
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { value, done } = await reader.read()
        active.controller.signal.throwIfAborted()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const blocks = buffer.split(/\r?\n\r?\n/)
        buffer = blocks.pop() ?? ''
        for (const block of blocks) {
          const parsed = parseSseBlock(block)
          if (!parsed) continue
          if (parsed.type === 'payload') eventCount += 1
          if (parsed.type === 'payload' && active.acknowledgement) {
            await active.acknowledgement.deliver((ackId) => {
              this.emitToRenderer(active, {
                streamId: req.streamId,
                ...parsed,
                ackId
              } satisfies StreamEvent)
            }, active.controller.signal)
          } else {
            this.emitToRenderer(active, {
              streamId: req.streamId,
              ...parsed
            } satisfies StreamEvent)
          }
          if (parsed.type === 'snapshot-required') {
            diagnostic = makeDiagnostic('snapshot-required-sse', {
              reason: parsed.reason
            })
            void reader.cancel().catch(() => {})
            return
          }
          if (parsed.type === 'done') return
        }
      }

      buffer += decoder.decode()
      if (buffer.trim()) {
        const parsed = parseSseBlock(buffer)
        if (parsed) {
          if (parsed.type === 'payload') eventCount += 1
          if (parsed.type === 'payload' && active.acknowledgement) {
            await active.acknowledgement.deliver((ackId) => {
              this.emitToRenderer(active, {
                streamId: req.streamId,
                ...parsed,
                ackId
              } satisfies StreamEvent)
            }, active.controller.signal)
          } else {
            this.emitToRenderer(active, {
              streamId: req.streamId,
              ...parsed
            } satisfies StreamEvent)
          }
          if (parsed.type === 'snapshot-required') {
            diagnostic = makeDiagnostic('snapshot-required-sse', {
              reason: parsed.reason
            })
            return
          }
          if (parsed.type === 'done') return
        }
      }

      diagnostic = makeDiagnostic('premature-eof')
      this.emitToRenderer(active, {
        streamId: req.streamId,
        type: 'error',
        message: '连接在终止帧之前结束，正在恢复会话'
      })
    } catch (error) {
      if (active.controller.signal.aborted) {
        this.emitToRenderer(active, { streamId: req.streamId, type: 'done' })
        return
      }
      const raw = error instanceof Error ? error.message : String(error)
      diagnostic = makeDiagnostic('error', {
        errorMessage: truncateDiagnosticMessage(raw)
      })
      const message = /terminated/i.test(raw)
        ? '生成中断：与引擎的连接被意外断开，请点击「继续」恢复'
        : raw
      this.emitToRenderer(active, {
        streamId: req.streamId,
        type: 'error',
        message
      })
    } finally {
      this.flushPendingBatch(active)
      this.clearBatchTimer(active)
      if (this.streams.get(req.routeId) === active) {
        this.streams.delete(req.routeId)
      }
      const key = clientStreamKey(req.clientId, req.streamId)
      if (this.clientStreamRoutes.get(key) === req.routeId) {
        this.clientStreamRoutes.delete(key)
      }
      this.postToMain({
        type: 'stream-end',
        routeId: req.routeId,
        streamId: req.streamId,
        clientId: req.clientId,
        ...(rejection ? { rejection } : {}),
        ...(httpRejected ? { httpRejected } : {}),
        ...(diagnostic ? { diagnostic } : {}),
        metrics: { ...active.metrics }
      })
    }
  }
}
