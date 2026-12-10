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
  requestStartedAt: number
  firstOutputMs?: number
  previousText: string
  previousTokens: number
  lastOutputAt?: number
  intervals: OutputInterval[]
  sampleTokens: number
  sampleDurationMs: number
  liveTokensPerSecond?: number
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

export function visibleTurnCharacters(messages: ChatMessage[], sessionId: string, terminalRun?: RootRun): string[] {
  const assistants = messages.filter(message => message.role === 'assistant')
  const last = assistants.at(-1)
  if (!last) return []
  const settled = terminalRun && !['running', 'waiting'].includes(terminalRun.status) ? terminalRun : undefined
  const chunks: string[] = []
  for (let index = 0; index < assistants.length; index++) {
    const message = assistants[index]
    const override = index === assistants.length - 1 && settled
    const current = override
      ? { ...message, run: settled, status: settled.status === 'succeeded' ? 'done' as const : message.status }
      : message
    const running = ['streaming', 'waiting'].includes(current.status)
    if (!override && !running) {
      const cached = settledVisibleCache.get(message)
      if (cached && cached.sessionId === sessionId) {
        for (const chunk of cached.chunks) chunks.push(chunk)
        continue
      }
    }
    const extracted = sessionMessagePresentation(sessionMessageTimeline(current), undefined,
      finalAnswerForMessage(current, sessionId), running).flatMap(segment => {
      if (segment.kind === 'process') return segment.segments.flatMap(item =>
        item.kind === 'content' && item.text.trim() ? [item.text] : [])
      return (segment.kind === 'answer' || segment.kind === 'content') && segment.text.trim() ? [segment.text] : []
    })
    if (!override && !running) {
      settledVisibleCache.set(message, { sessionId, chunks: extracted })
    }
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
    if (source && sessionId) this.pending.set(key({ source, sessionId, turnId: '' }), { requestedAt })
  }

  /** Optimistic rows and resumed runs never start a fresh measurement. */
  bind(source: string, run: RootRun): boolean {
    const pendingKey = key({ source, sessionId: run.sessionId, turnId: '' })
    const pending = this.pending.get(pendingKey)
    if (pending) this.pending.delete(pendingKey)
    if (!pending || !run.runId || !run.turnId) return false
    const id = key({ source, sessionId: run.sessionId, turnId: run.turnId })
    this.turns.set(id, {
      runId: run.runId, requestStartedAt: pending.requestedAt, previousText: '', previousTokens: 0, intervals: [],
      sampleTokens: 0, sampleDurationMs: 0, finished: false, revision: 0
    })
    this.restored.set(id, Promise.resolve(undefined))
    this.changed(id)
    return true
  }

  invalidate(): void {
    this.pending.clear()
    for (const [id, live] of this.turns) {
      live.lastOutputAt = undefined
      live.intervals = []
      if (live.liveTokensPerSecond === undefined) continue
      live.liveTokensPerSecond = undefined
      this.changed(id)
    }
  }

  private refreshLiveRate(id: string, live: LiveTurnOutput, now: number): void {
    live.intervals = live.intervals.filter(interval => now - interval.at <= TURN_OUTPUT_SAMPLE_INTERVAL_MS)
    const tokens = live.intervals.reduce((sum, interval) => sum + interval.tokens, 0)
    const elapsed = live.intervals.reduce((sum, interval) => sum + interval.elapsed, 0)
    const next = tokens > 0 && elapsed > 0 ? tokens * 1000 / elapsed : undefined
    if (next !== live.liveTokensPerSecond) { live.liveTokensPerSecond = next; this.changed(id) }
  }

  update(identity: LiveTurnOutputIdentity, messages: ChatMessage[], now: number, terminalRun?: RootRun): void {
    const id = key(identity)
    const live = this.turns.get(id)
    if (!live || live.finished || live.runId !== identity.runId) return
    const text = visibleTurnCharacters(messages, identity.sessionId, terminalRun).join('')
    if (live.firstOutputMs === undefined && text.trim()) {
      live.firstOutputMs = Math.max(0, now - live.requestStartedAt)
      live.previousText = text
      live.previousTokens = estimateVisibleTokens(text)
      live.lastOutputAt = now
      this.persist({ schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION, reporter: 'aether-renderer', ...identity,
        firstOutputMs: live.firstOutputMs, measuredAt: Date.now() })
      this.changed(id)
      return
    }
    const previousTokens = live.previousTokens
    const appended = text.startsWith(live.previousText)
    // Token estimation is additive over concatenated strings, so appending
    // frames only scan the newly arrived delta instead of the whole turn.
    const tokens = appended
      ? previousTokens + estimateVisibleTokens(text.slice(live.previousText.length))
      : estimateVisibleTokens(text)
    if (tokens < previousTokens || !appended) {
      // Reclassified process prose starts a fresh window, never a negative delta.
      live.lastOutputAt = undefined
      live.intervals = []
    } else if (tokens > previousTokens) {
      const elapsed = live.lastOutputAt === undefined ? 0 : now - live.lastOutputAt
      // Tool, approval and other long pauses are not generation throughput.
      if (elapsed > 0 && elapsed <= TURN_OUTPUT_SAMPLE_INTERVAL_MS) {
        const delta = tokens - previousTokens
        live.intervals.push({ at: now, tokens: delta, elapsed })
        live.sampleTokens += delta
        live.sampleDurationMs += elapsed
      }
      live.lastOutputAt = now
    }
    live.previousText = text
    live.previousTokens = tokens
    this.refreshLiveRate(id, live, now)
  }

  sampleAll(now: number): void {
    for (const [id, live] of this.turns) if (!live.finished) this.refreshLiveRate(id, live, now)
  }

  /** Observe committed projections, never run storage work in a React updater. */
  observe(messages: ChatMessage[], runs: readonly RootRun[], now: number): void {
    for (const [id, live] of this.turns) {
      if (live.finished) continue
      const [source, sessionId, turnId] = JSON.parse(id) as [string, string, string]
      const identity = { source, sessionId, turnId, runId: live.runId }
      const turn = messages.filter(message => message.conversationId === turnId || message.runId === live.runId)
      const run = runs.find(candidate => candidate.runId === live.runId) ?? turn.find(message => message.run?.runId === live.runId)?.run
      if (run && !['running', 'waiting'].includes(run.status)) this.finish(identity, turn, now, run)
      else if (turn.length) this.update(identity, turn, now)
    }
  }

  finish(identity: LiveTurnOutputIdentity, messages: ChatMessage[], now: number, run?: RootRun): void {
    const id = key(identity)
    const live = this.turns.get(id)
    if (!live || live.finished || live.runId !== identity.runId) return
    this.update(identity, messages, now, run)
    live.finished = true
    live.previousText = ''
    live.previousTokens = 0
    live.liveTokensPerSecond = undefined
    if (live.firstOutputMs !== undefined) this.persist({
      schemaVersion: TURN_OUTPUT_METRICS_SCHEMA_VERSION, reporter: 'aether-renderer', ...identity,
      firstOutputMs: live.firstOutputMs,
      ...(live.sampleTokens > 0 && live.sampleDurationMs > 0
        ? { sampleTokens: Math.ceil(live.sampleTokens), sampleDurationMs: live.sampleDurationMs } : {}),
      measuredAt: Date.now()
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
    if (live && live.runId === identity.runId) {
      const average = live.sampleTokens > 0 && live.sampleDurationMs > 0 ? live.sampleTokens * 1000 / live.sampleDurationMs : undefined
      return {
        ...(live.firstOutputMs === undefined ? {} : { firstOutputMs: live.firstOutputMs }),
        ...(!live.finished && live.liveTokensPerSecond !== undefined ? { liveTokensPerSecond: live.liveTokensPerSecond } : {}),
        ...(live.finished && average !== undefined ? { averageTokensPerSecond: average } : {})
      }
    }
    return {
      ...(stored?.firstOutputMs === undefined ? {} : { firstOutputMs: stored.firstOutputMs }),
      ...(stored && 'sampleTokens' in stored && stored.sampleTokens && stored.sampleDurationMs
        ? { averageTokensPerSecond: stored.sampleTokens * 1000 / stored.sampleDurationMs } : {})
    }
  }
}
