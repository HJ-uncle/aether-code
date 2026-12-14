import type { RootRun } from '@shared/root-run'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { finalAnswerForMessage } from '@renderer/core/engine/final-result'
import { sessionMessagePresentation, sessionMessageTimeline } from './message-timeline'
import { estimateVisibleTokens, TURN_OUTPUT_METRICS_SCHEMA_VERSION, TURN_OUTPUT_SAMPLE_INTERVAL_MS, type LegacyTurnOutputMetrics, type TurnOutputIdentity, type TurnOutputMetrics as Measurement, type TurnOutputPresentation } from './turn-output-contract'
import { deleteSessionTurnOutputMetrics, deleteTurnOutputMetrics, loadTurnOutputMetrics, putTurnOutputMetrics } from './turn-output-store'
import { submitTurnOutputMetrics } from './turn-output-engine'

export type { TurnOutputIdentity, TurnOutputPresentation } from './turn-output-contract'
export type TurnOutputMetrics = Measurement | LegacyTurnOutputMetrics
export interface LiveTurnOutputIdentity extends TurnOutputIdentity { runId: string }
export interface TurnOutputStorage {
  load(identity: TurnOutputIdentity): Promise<TurnOutputMetrics | undefined>
  put(metrics: Measurement): Promise<Measurement>
  delete(identity: TurnOutputIdentity): Promise<void>
  deleteSession(source: string, sessionId: string): Promise<void>
}
const storage: TurnOutputStorage = {
  load: loadTurnOutputMetrics,
  put: async metrics => {
    // Both writes settle before a queued delete may run. The engine remains
    // preferred, while an older/offline engine retains the local measurement.
    const local = putTurnOutputMetrics(metrics).then(() => metrics).catch(() => metrics)
    const [synced] = await Promise.allSettled([submitTurnOutputMetrics(metrics), local])
    return synced.status === 'fulfilled' ? synced.value : local
  },
  delete: deleteTurnOutputMetrics,
  deleteSession: deleteSessionTurnOutputMetrics
}

interface OutputInterval { at: number; tokens: number; elapsed: number }
interface LiveTurnOutput {
  runId: string
  requestStartedAt?: number
  firstOutputAt?: number
  hasQueuedSubmission?: boolean
  firstOutputMs?: number
  firstOutputMissed?: boolean
  previousText: string
  lastOutputAt?: number
  intervals: OutputInterval[]
  sampleTokens: number
  sampleDurationMs: number
  liveTokensPerSecond?: number
  averageTokensPerSecond?: number
  finished: boolean
  revision: number
}

function key(identity: TurnOutputIdentity): string {
  return JSON.stringify([identity.source, identity.sessionId, identity.turnId])
}

// Settled assistant messages within a multi-message turn do not mutate while
// the trailing message streams. Cache their extracted visible text segments by
// message object identity so streaming deltas skip re-running timeline analysis.
const settledVisibleCache = new WeakMap<ChatMessage, { sessionId: string; chunks: string[] }>()

function visibleTurnCharacters(messages: ChatMessage[], sessionId: string): string[] {
  const chunks: string[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const running = ['streaming', 'waiting'].includes(message.status)
    if (!running) {
      const cached = settledVisibleCache.get(message)
      if (cached && cached.sessionId === sessionId) {
        for (const chunk of cached.chunks) chunks.push(chunk)
        continue
      }
    }
    const extracted = sessionMessagePresentation(sessionMessageTimeline(message), undefined,
      finalAnswerForMessage(message, sessionId), running).flatMap(segment => {
      if (segment.kind === 'process') return segment.segments.flatMap(item =>
        item.kind === 'content' && item.text.trim() ? [item.text] : [])
      return (segment.kind === 'answer' || segment.kind === 'content') && segment.text.trim() ? [segment.text] : []
    })
    if (!running) settledVisibleCache.set(message, { sessionId, chunks: extracted })
    for (const chunk of extracted) chunks.push(chunk)
  }
  return chunks
}

export class TurnOutputMetricsRecorder {
  private readonly turns = new Map<string, LiveTurnOutput>()
  private readonly pending = new Map<string, { requestedAt: number }>()
  private readonly restored = new Map<string, Promise<TurnOutputMetrics | undefined>>()
  private readonly writes = new Map<string, Promise<unknown>>()
  private readonly sessionWrites = new Map<string, Promise<unknown>>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private revision = 0

  constructor(private readonly store: TurnOutputStorage = storage) {}

  snapshot(identity: TurnOutputIdentity): number {
    return this.turns.get(key(identity))?.revision ?? 0
  }

  private changed(id: string): void {
    const live = this.turns.get(id)
    if (live) live.revision = ++this.revision
    for (const listener of this.listeners.get(id) ?? []) listener()
  }

  request(source: string, sessionId: string, requestedAt = performance.now()): void {
    if (sessionId) this.pending.set(key({ source, sessionId, turnId: '' }), { requestedAt })
  }

  bind(source: string, run: RootRun, options: { submittedAt?: number; continued?: boolean; recovered?: boolean } = {}): boolean {
    const pendingKey = key({ source, sessionId: run.sessionId, turnId: '' })
    const pending = this.pending.get(pendingKey)
    if (pending) this.pending.delete(pendingKey)
    if (!run.runId || !run.turnId || !pending && options.submittedAt === undefined && !options.continued && !options.recovered) return false
    const requestStartedAt = pending?.requestedAt ?? (options.submittedAt === undefined ? undefined : performance.now() - (Date.now() - options.submittedAt))
    const id = key({ source, sessionId: run.sessionId, turnId: run.turnId })
    const live = this.turns.get(id)
    if (live?.runId === run.runId) {
      if (options.submittedAt !== undefined) live.hasQueuedSubmission = true
      if (live.requestStartedAt === undefined) live.requestStartedAt = requestStartedAt
      // Queue state may hydrate after an empty recovery snapshot. Only an actually
      // observed stream frame supplies the arrival time; restored prose never does.
      if (!live.finished && live.firstOutputMs === undefined && !live.firstOutputMissed &&
        live.requestStartedAt !== undefined && live.firstOutputAt !== undefined) {
        live.firstOutputMs = Math.max(0, live.firstOutputAt - live.requestStartedAt)
        this.persist({ schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION, reporter: 'aether-renderer',
          source, sessionId: run.sessionId, turnId: run.turnId, runId: run.runId,
          firstOutputMs: live.firstOutputMs, measuredAt: Date.now() })
        this.changed(id)
      }
      if (options.continued) this.resume(id, live)
      return true
    }
    this.turns.set(id, {
      runId: run.runId, requestStartedAt,
      ...(options.submittedAt === undefined ? {} : { hasQueuedSubmission: true }),
      previousText: '', intervals: [],
      sampleTokens: 0, sampleDurationMs: 0, finished: false, revision: 0
    })
    this.restored.set(id, Promise.resolve(undefined))
    this.changed(id)
    return true
  }

  private resume(id: string, live: LiveTurnOutput): void {
    live.finished = false
    live.previousText = ''
    this.resetWindow(id, live)
  }

  invalidate(): void {
    this.pending.clear()
    for (const [id, live] of this.turns) if (!live.finished) this.resetWindow(id, live)
  }

  private resetWindow(id: string, live: LiveTurnOutput): void {
    live.lastOutputAt = undefined
    live.intervals = []
    if (live.liveTokensPerSecond === undefined) return
    live.liveTokensPerSecond = undefined
    this.changed(id)
  }

  pause(identity: LiveTurnOutputIdentity, disconnect = false): void {
    const id = key(identity)
    const live = this.turns.get(id)
    if (!live || live.finished || live.runId !== identity.runId) return
    if (disconnect) this.resetWindow(id, live)
    else live.lastOutputAt = undefined
  }

  observeFrame(identity: LiveTurnOutputIdentity, messages: ChatMessage[], receivedAt: number, published = false): void {
    const live = this.turns.get(key(identity))
    if (!live || live.finished || live.runId !== identity.runId) return
    this.update(identity, messages.filter(message => message.runId === identity.runId ||
      (!message.runId && message.conversationId === identity.turnId)), receivedAt, published)
  }

  update(identity: LiveTurnOutputIdentity, messages: ChatMessage[], now: number, published = false): void {
    const id = key(identity)
    const live = this.turns.get(id)
    if (!live || live.finished || live.runId !== identity.runId) return
    const text = visibleTurnCharacters(messages, identity.sessionId).join('')
    // Queue state may hydrate after several stream frames. Retain the first
    // frame's own arrival time so its later receipt can still supply the clock.
    if (live.requestStartedAt === undefined && live.firstOutputAt === undefined && text.length > 0)
      live.firstOutputAt = now
    const requestStartedAt = live.requestStartedAt
    const first = live.firstOutputMs === undefined && requestStartedAt !== undefined && !live.firstOutputMissed && text.length > 0
    if (first) {
      live.firstOutputMs = Math.max(0, now - requestStartedAt)
      this.persist({ schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION, reporter: 'aether-renderer', ...identity,
        firstOutputMs: live.firstOutputMs, measuredAt: Date.now() })
    }
    const appended = text.startsWith(live.previousText)
    // Only count additions from streamed prose. The final publication can
    // repeat or replace the transcript; it is not a timed burst of tokens.
    if (!appended || published) {
      live.lastOutputAt = undefined
    } else if (text.length > live.previousText.length) {
      const elapsed = live.lastOutputAt === undefined ? 0 : now - live.lastOutputAt
      if (elapsed > 0) {
        const delta = estimateVisibleTokens(text.slice(live.previousText.length))
        live.intervals.push({ at: now, tokens: delta, elapsed })
        live.sampleTokens += delta
        live.sampleDurationMs += elapsed
      }
      live.lastOutputAt = now
    }
    live.previousText = text
    if (first) this.changed(id)
  }

  sampleAll(now: number): void {
    for (const [id, live] of this.turns) {
      if (live.finished) continue
      live.intervals = live.intervals.filter(interval => now - interval.at <= TURN_OUTPUT_SAMPLE_INTERVAL_MS)
      const tokens = live.intervals.reduce((sum, interval) => sum + interval.tokens, 0)
      const elapsed = live.intervals.reduce((sum, interval) => sum + interval.elapsed, 0)
      const rate = elapsed > 0 ? tokens * 1000 / elapsed : undefined
      const average = live.sampleDurationMs > 0 ? live.sampleTokens * 1000 / live.sampleDurationMs : undefined
      if (rate === live.liveTokensPerSecond && average === live.averageTokensPerSecond) continue
      live.liveTokensPerSecond = rate
      live.averageTokensPerSecond = average
      this.changed(id)
    }
  }

  restoreProjection(source: string, runs: Iterable<RootRun>, messages: ChatMessage[], activeRunId?: string, previousActiveRunId?: string): void {
    for (const run of runs) {
      if (run.runId !== activeRunId && run.runId !== previousActiveRunId) continue
      const identity = { source, sessionId: run.sessionId, turnId: run.turnId, runId: run.runId }
      if (run.status !== 'running' && run.status !== 'waiting') {
        this.finish(identity)
        continue
      }
      // A new root owns subsequent unlabelled stream frames. The previous root
      // may only finish from its terminal snapshot, never restart its window.
      if (run.runId !== activeRunId) continue
      const id = key(identity)
      let live = this.turns.get(id)
      const restoredText = visibleTurnCharacters(messages.filter(message => message.runId === run.runId ||
        (!message.runId && message.conversationId === run.turnId)), run.sessionId).join('')
      // A duplicate snapshot may carry a newer cursor but exactly the prose
      // already observed on the attached stream. Re-basing it would erase samples.
      if (live?.runId === run.runId && !live.finished && live.previousText === restoredText) continue
      if (!live || live.runId !== run.runId) {
        if (!this.bind(source, run, { recovered: true })) continue
        live = this.turns.get(id)!
      }
      // A recovered transcript has no original SSE arrival timestamps. Bind its
      // text as the baseline and measure only frames actually received afterwards.
      this.resume(id, live)
      live.previousText = restoredText
      // A durable queue receipt supplies the original request clock after a reload.
      // Ordinary recovery has no request timestamp, so restored prose never invents one.
      if (live.firstOutputMs === undefined && live.previousText && !live.hasQueuedSubmission) live.firstOutputMissed = true
    }
  }

  finish(identity: LiveTurnOutputIdentity): void {
    const id = key(identity)
    const live = this.turns.get(id)
    if (!live || live.finished || live.runId !== identity.runId) return
    live.finished = true
    live.previousText = ''
    live.lastOutputAt = undefined
    live.intervals = []
    live.liveTokensPerSecond = undefined
    const sampleTokens = Math.ceil(live.sampleTokens)
    const sample = sampleTokens > 0 && live.sampleDurationMs > 0
      ? { sampleTokens, sampleDurationMs: live.sampleDurationMs } : undefined
    live.averageTokensPerSecond = sample ? sample.sampleTokens * 1000 / sample.sampleDurationMs : undefined
    if (live.firstOutputMs !== undefined || sample) this.persist({
      schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION, reporter: 'aether-renderer', ...identity,
      ...(live.firstOutputMs !== undefined ? { firstOutputMs: live.firstOutputMs } : {}),
      ...sample, measuredAt: Date.now()
    })
    this.changed(id)
  }

  delete(identity: TurnOutputIdentity): Promise<void> {
    const id = key(identity)
    this.turns.delete(id)
    this.restored.delete(id)
    this.changed(id)
    return this.enqueue(id, () => this.store.delete(identity))
  }

  deleteSession(source: string, sessionId: string): Promise<void> {
    for (const id of new Set([...this.turns.keys(), ...this.restored.keys()])) {
      const [turnSource, turnSession] = JSON.parse(id) as [string, string, string]
      if (turnSource !== source || turnSession !== sessionId) continue
      this.turns.delete(id)
      this.restored.delete(id)
      this.changed(id)
    }
    return this.enqueue(key({ source, sessionId, turnId: '' }), () => this.store.deleteSession(source, sessionId))
  }

  read(identity: TurnOutputIdentity): Promise<TurnOutputMetrics | undefined> {
    const id = key(identity)
    if (!this.restored.has(id)) this.restored.set(id, this.store.load(identity).catch(() => undefined))
    return this.restored.get(id)!
  }

  private enqueue<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const [source, sessionId] = JSON.parse(id) as [string, string, string]
    const sessionIdKey = JSON.stringify([source, sessionId])
    const previous = Promise.all([this.writes.get(id) ?? Promise.resolve(), this.sessionWrites.get(sessionIdKey) ?? Promise.resolve()]).catch(() => {})
    const next = previous.then(operation)
    this.writes.set(id, next)
    this.sessionWrites.set(sessionIdKey, next)
    void next.finally(() => {
      if (this.writes.get(id) === next) this.writes.delete(id)
      if (this.sessionWrites.get(sessionIdKey) === next) this.sessionWrites.delete(sessionIdKey)
    }).catch(() => {})
    return next
  }

  private persist(metrics: Measurement): void {
    const id = key(metrics)
    const next = this.enqueue(id, () => this.store.put(metrics))
    this.restored.set(id, next.catch(() => undefined))
  }

  subscribe(identity: TurnOutputIdentity, listener: () => void): () => void {
    const id = key(identity)
    const listeners = this.listeners.get(id) ?? new Set<() => void>()
    listeners.add(listener)
    this.listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size && this.listeners.get(id) === listeners) this.listeners.delete(id)
    }
  }

  presentation(identity: LiveTurnOutputIdentity, stored: TurnOutputMetrics | undefined): TurnOutputPresentation {
    const live = this.turns.get(key(identity))
    const matches = stored?.source === identity.source && stored.sessionId === identity.sessionId && stored.turnId === identity.turnId &&
      (!('runId' in stored) || !stored.runId || stored.runId === identity.runId)
    const saved = matches ? stored : undefined
    const current = live?.runId === identity.runId ? live : undefined
    const firstOutputMs = current?.firstOutputMs ?? saved?.firstOutputMs
    const average = current?.averageTokensPerSecond ?? (saved && 'sampleTokens' in saved && saved.sampleTokens && saved.sampleDurationMs
      ? saved.sampleTokens * 1000 / saved.sampleDurationMs : undefined)
    return {
      ...(firstOutputMs === undefined ? {} : { firstOutputMs }),
      ...(current?.liveTokensPerSecond === undefined ? {} : { liveTokensPerSecond: current.liveTokensPerSecond }),
      ...(average === undefined ? {} : { averageTokensPerSecond: average })
    }
  }
}
