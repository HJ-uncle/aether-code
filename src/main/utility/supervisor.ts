import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import {
  app,
  MessageChannelMain,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
  type WebContents
} from 'electron'
import {
  IPC,
  type EngineSnapshot,
  type FilesExclude,
  type NextStepCacheItem,
  type NextStepCacheReadResult,
  type NextStepCacheTarget,
  type ReplacePreviewOutcome,
  type SearchOptions,
  type SearchOutcome,
  type StreamEvent
} from '../../shared/ipc'
import { CanvasBoardValidationError } from '../canvas-board-store'
import { recordNativeDiagnostic } from '../native-diagnostics'
import type {
  BackgroundUtilityBundleDescriptor,
  MainToUtilityMessage,
  SerializedSearchTools,
  StreamHttpRejectedDiagnostic,
  StreamRejectionSummary,
  UtilityStreamBridgeStats,
  UtilityStreamEndDiagnostic,
  UtilityStreamStartMessage,
  UtilityToMainMessage
} from './protocol'

const CRASH_WINDOW_MS = 60_000
const MAX_CRASHES_IN_WINDOW = 3
const DEFAULT_BASE_RESTART_DELAY_MS = 500
const DEFAULT_COOLDOWN_MS = 60_000
const DEFAULT_SEARCH_TIMEOUT_MS = 60_000

export interface UtilityProcessLike {
  postMessage(message: MainToUtilityMessage, transfer?: MessagePortMain[]): void
  on(event: 'message', listener: (message: UtilityToMainMessage) => void): this
  on(event: 'exit', listener: (code: number) => void): this
  kill(): boolean
}

export interface UtilityMessageChannelLike {
  port1: MessagePortMain
  port2: MessagePortMain
}

export interface UtilityWebContentsLike {
  readonly id: number
  isDestroyed(): boolean
  postMessage(channel: string, message: unknown, transfer?: MessagePortMain[]): void
  send(channel: string, ...args: unknown[]): void
  on(event: string, listener: (...args: unknown[]) => void): unknown
  once(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface UtilitySupervisorStreamCallbacks {
  onEnd: (result: {
    rejection?: StreamRejectionSummary
    httpRejected?: StreamHttpRejectedDiagnostic
  }) => void
  onFallbackEvent: (event: StreamEvent) => void
  onCrash: (message: string) => void
}

export interface BackgroundUtilitySupervisorOptions {
  descriptor?: BackgroundUtilityBundleDescriptor | null
  baseDir?: string
  isPackaged?: () => boolean
  fork?: (modulePath: string) => UtilityProcessLike
  createMessageChannel?: () => UtilityMessageChannelLike
  now?: () => number
  baseRestartDelayMs?: number
  cooldownMs?: number
  searchTimeoutMs?: number
  logger?: Pick<Console, 'warn' | 'error'>
}

interface TrackedClient {
  webContents: UtilityWebContentsLike
  boundChild: UtilityProcessLike | null
  cleanup: () => void
}

interface TrackedStream {
  routeId: string
  streamId: string
  clientId: number
  callbacks: UtilitySupervisorStreamCallbacks
}

interface PendingSearch<T> {
  resolve: (value: T) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function resolveBackgroundUtilityPath(
  descriptor: BackgroundUtilityBundleDescriptor,
  baseDir: string,
  isPackaged: boolean
): string {
  const raw = join(baseDir, descriptor.relativePath)
  if (!isPackaged) return raw
  const asarSegment = `${sep}app.asar${sep}`
  if (raw.includes(asarSegment)) {
    return raw.replace(asarSegment, `${sep}app.asar.unpacked${sep}`)
  }
  return raw.replace(/(?:^|[\\/])app\.asar(?=[\\/]|$)/, (match) => `${match}.unpacked`)
}

export function verifyBackgroundUtilityBundle(entryPath: string, expectedSha256: string): void {
  const stat = lstatSync(entryPath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Background utility entry must be a regular non-symlink file: ${entryPath}`)
  }
  const actualSha256 = createHash('sha256').update(readFileSync(entryPath)).digest('hex')
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Background utility SHA-256 mismatch for ${entryPath}: expected ${expectedSha256}, got ${actualSha256}`
    )
  }
}

export class BackgroundUtilitySupervisor {
  private descriptor: BackgroundUtilityBundleDescriptor | null
  private baseDir: string
  private readonly isPackagedFn: () => boolean
  private readonly forkFn: (modulePath: string) => UtilityProcessLike
  private readonly createChannelFn: () => UtilityMessageChannelLike
  private readonly nowFn: () => number
  private readonly baseRestartDelayMs: number
  private readonly cooldownMs: number
  private readonly searchTimeoutMs: number
  private readonly logger: Pick<Console, 'warn' | 'error'>

  private child: UtilityProcessLike | null = null
  private disposed = false
  private closing?: Promise<void>
  private intentionalExit = false
  private verificationFailed = false
  private crashTimestamps: number[] = []
  private cooldownUntil = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private requestCounter = 0

  private readonly clients = new Map<number, TrackedClient>()
  private readonly activeStreams = new Map<string, TrackedStream>()
  private readonly pendingSearches = new Map<string, PendingSearch<SearchOutcome>>()
  private readonly pendingReplacePreviews = new Map<string, PendingSearch<ReplacePreviewOutcome>>()
  private utilityStreamsStarted = 0
  private mainFallbackStreamsStarted = 0
  private directPortMessages = 0
  private directPortEvents = 0
  private batchMessages = 0
  private portFallbackEvents = 0

  constructor(options: BackgroundUtilitySupervisorOptions = {}) {
    this.descriptor = options.descriptor ?? null
    this.baseDir = options.baseDir ?? __dirname
    this.isPackagedFn = options.isPackaged ?? (() => Boolean(app?.isPackaged))
    this.forkFn =
      options.fork ??
      ((modulePath: string): UtilityProcess =>
        utilityProcess.fork(modulePath, [], { serviceName: 'aether-background-utility' }))
    this.createChannelFn =
      options.createMessageChannel ?? (() => new MessageChannelMain())
    this.nowFn = options.now ?? (() => Date.now())
    this.baseRestartDelayMs = options.baseRestartDelayMs ?? DEFAULT_BASE_RESTART_DELAY_MS
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.searchTimeoutMs = options.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
    this.logger = options.logger ?? console
  }

  private kvBaseDir: string | null = null
  private nextStepCachePath: string | null = null
  private kvRequestSeq = 0
  private readonly pendingKvGetAll = new Map<
    string,
    {
      resolve: (entries: Record<string, unknown>) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly pendingKvFlush = new Map<
    string,
    {
      resolve: (ok: boolean) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly pendingNextStepReads = new Map<
    string,
    {
      resolve: (result: NextStepCacheReadResult | null) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly pendingGitExecs = new Map<
    string,
    {
      resolve: (stdout: string) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly pendingCanvasWrites = new Map<
    string,
    {
      resolve: () => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  configureBundle(descriptor: BackgroundUtilityBundleDescriptor, baseDir: string): void {
    this.descriptor = descriptor
    this.baseDir = baseDir
    this.verificationFailed = false
  }

  configureKvDir(baseDir: string): void {
    const trimmed = baseDir.trim()
    if (!trimmed) return
    this.kvBaseDir = trimmed
    if (this.child) {
      try {
        this.child.postMessage({ type: 'kv-init', baseDir: trimmed })
      } catch {
        // Re-sent on next restart.
      }
    }
  }

  configureNextStepCachePath(dbPath: string): void {
    const trimmed = dbPath.trim()
    if (!trimmed) return
    this.nextStepCachePath = trimmed
    if (this.child) {
      try {
        this.child.postMessage({ type: 'next-step-cache-init', dbPath: trimmed })
      } catch {
        // Re-sent on next restart.
      }
    }
  }

  async readNextStepCache(
    target: NextStepCacheTarget,
    timeoutMs = 2000
  ): Promise<NextStepCacheReadResult | null> {
    if (!this.nextStepCachePath) return null
    const proc = this.ensureStarted()
    if (!proc) return null
    const requestId = `next-step-read-${++this.kvRequestSeq}`
    return await new Promise<NextStepCacheReadResult | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingNextStepReads.delete(requestId)
        resolve(null)
      }, timeoutMs)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      this.pendingNextStepReads.set(requestId, {
        resolve: (result) => resolve(result),
        reject: () => resolve(null),
        timer
      })
      try {
        proc.postMessage({ type: 'next-step-cache-read', requestId, target })
      } catch {
        clearTimeout(timer)
        this.pendingNextStepReads.delete(requestId)
        resolve(null)
      }
    })
  }

  writeNextStepCache(target: NextStepCacheTarget, items: readonly NextStepCacheItem[]): boolean {
    if (!this.nextStepCachePath) return false
    const proc = this.ensureStarted()
    if (!proc) return false
    try {
      proc.postMessage({ type: 'next-step-cache-write', target, items: [...items] })
      return true
    } catch {
      return false
    }
  }

  invalidateNextStepCache(target: NextStepCacheTarget): boolean {
    if (!this.nextStepCachePath) return false
    const proc = this.ensureStarted()
    if (!proc) return false
    try {
      proc.postMessage({ type: 'next-step-cache-invalidate', target })
      return true
    } catch {
      return false
    }
  }

  deleteNextStepCacheSession(engineScope: string, sessionId: string): boolean {
    if (!this.nextStepCachePath) return false
    const proc = this.ensureStarted()
    if (!proc) return false
    try {
      proc.postMessage({ type: 'next-step-cache-delete-session', engineScope, sessionId })
      return true
    } catch {
      return false
    }
  }

  /**
   * Offloads a read-only Git subprocess execution (already allowlist-checked and
   * hardened by main) onto the background utility process. Returns `null` when
   * the utility is unavailable so the caller transparently falls back to main.
   */
  execGitReadOnly(
    file: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number }
  ): Promise<string> | null {
    const proc = this.ensureStarted()
    if (!proc) return null
    const requestId = `git-exec-${++this.requestCounter}`
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(options.env)) {
      if (typeof v === 'string') env[k] = v
    }
    const waitMs = Math.max(5_000, (options.timeoutMs ?? 30_000) + 5_000)
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingGitExecs.delete(requestId)
        reject(Object.assign(new Error('Background utility Git read timed out'), { killed: true }))
      }, waitMs)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      this.pendingGitExecs.set(requestId, { resolve, reject, timer })
      try {
        proc.postMessage({
          type: 'git-exec',
          requestId,
          file,
          args,
          cwd: options.cwd,
          env,
          timeoutMs: options.timeoutMs,
          maxBytes: options.maxBytes
        })
      } catch (error) {
        clearTimeout(timer)
        this.pendingGitExecs.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  writeCanvasBoard(directory: string, key: string, payload: string, timeoutMs = 30_000): Promise<void> | null {
    const proc = this.ensureStarted()
    if (!proc) return null
    const requestId = `canvas-write-${++this.requestCounter}`
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCanvasWrites.delete(requestId)
        reject(new Error('Background utility canvas write timed out'))
      }, timeoutMs)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      this.pendingCanvasWrites.set(requestId, { resolve, reject, timer })
      try {
        proc.postMessage({
          type: 'canvas-write',
          requestId,
          directory,
          key,
          payload
        })
      } catch (error) {
        clearTimeout(timer)
        this.pendingCanvasWrites.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async loadAllKvEntries(timeoutMs = 5000): Promise<Record<string, unknown> | null> {
    const proc = this.ensureStarted()
    if (!proc) return null
    const requestId = `kv-get-all-${++this.kvRequestSeq}`
    return await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingKvGetAll.delete(requestId)
        resolve(null)
      }, timeoutMs)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      this.pendingKvGetAll.set(requestId, {
        resolve: (entries) => resolve(entries),
        reject: () => resolve(null),
        timer
      })
      try {
        proc.postMessage({ type: 'kv-get-all', requestId })
      } catch {
        clearTimeout(timer)
        this.pendingKvGetAll.delete(requestId)
        resolve(null)
      }
    })
  }

  async flushKvStore(timeoutMs = 3000): Promise<boolean> {
    const proc = this.child
    if (!proc) return false
    const requestId = `kv-flush-${++this.kvRequestSeq}`
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingKvFlush.delete(requestId)
        resolve(false)
      }, timeoutMs)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      this.pendingKvFlush.set(requestId, {
        resolve: (ok) => resolve(ok),
        reject: () => resolve(false),
        timer
      })
      try {
        proc.postMessage({ type: 'kv-flush', requestId })
      } catch {
        clearTimeout(timer)
        this.pendingKvFlush.delete(requestId)
        resolve(false)
      }
    })
  }

  isInCooldown(): boolean {
    return this.cooldownUntil > this.nowFn()
  }

  isRunning(): boolean {
    return this.child !== null
  }

  /**
   * Ensure the utilityProcess is running when permitted; returns `null` when
   * unavailable (unit-test environment without descriptor, verification failure,
   * cooldown, or disposed) so callers transparently fall back to main-process execution.
   */
  ensureStarted(): UtilityProcessLike | null {
    if (this.disposed || this.verificationFailed || !this.descriptor) return null
    if (this.child) return this.child
    if (this.isInCooldown()) return null
    if (this.restartTimer) return null

    const entryPath = resolveBackgroundUtilityPath(
      this.descriptor,
      this.baseDir,
      this.isPackagedFn()
    )
    try {
      verifyBackgroundUtilityBundle(entryPath, this.descriptor.sha256)
    } catch (error) {
      this.verificationFailed = true
      this.logger.error('[utility] Refusing to start background utility:', error)
      return null
    }

    let spawned: UtilityProcessLike
    try {
      spawned = this.forkFn(entryPath)
    } catch (error) {
      this.logger.warn('[utility] Failed to fork background utility, falling back to main process:', error)
      recordNativeDiagnostic('background-utility-fork-failed', {
        reason: error instanceof Error ? error.message : String(error)
      })
      this.recordFailureAndScheduleRestart()
      return null
    }

    this.child = spawned
    this.intentionalExit = false
    if (this.crashTimestamps.length > 0) {
      recordNativeDiagnostic('background-utility-restarted', {
        recentCrashes: this.crashTimestamps.length,
        boundClients: this.clients.size
      })
    }
    spawned.on('message', (message) => {
      if (this.child !== spawned) return
      this.handleUtilityMessage(message)
    })
    spawned.on('exit', (code) => {
      if (this.child !== spawned) return
      this.handleUtilityExit(spawned, code)
    })

    // Initialize off-thread KV directory before binding client ports so writes flush cleanly.
    if (this.kvBaseDir) {
      try {
        spawned.postMessage({ type: 'kv-init', baseDir: this.kvBaseDir })
      } catch {
        // Non-fatal; next restart or configureKvDir will retry.
      }
    }
    if (this.nextStepCachePath) {
      try {
        spawned.postMessage({ type: 'next-step-cache-init', dbPath: this.nextStepCachePath })
      } catch {
        // Non-fatal; next restart or configureNextStepCachePath will retry.
      }
    }

    // Re-attach all active trusted WebContents to the freshly started utilityProcess.
    this.rebindAllClients(spawned)
    return spawned
  }

  attachClient(webContents: UtilityWebContentsLike): boolean {
    if (this.disposed || webContents.isDestroyed()) return false
    const existing = this.clients.get(webContents.id)
    if (!existing) {
      const onDestroyed = (): void => {
        this.detachClient(webContents.id)
      }
      const onReloaded = (): void => {
        if (this.disposed || webContents.isDestroyed()) return
        const tracked = this.clients.get(webContents.id)
        if (!tracked) return
        tracked.boundChild = null
        const proc = this.ensureStarted()
        if (proc) this.bindClientPort(tracked, proc)
      }
      webContents.once('destroyed', onDestroyed)
      webContents.on('render-process-gone', onDestroyed)
      webContents.on('did-finish-load', onReloaded)
      const tracked: TrackedClient = {
        webContents,
        boundChild: null,
        cleanup: () => {
          webContents.removeListener('destroyed', onDestroyed)
          webContents.removeListener('render-process-gone', onDestroyed)
          webContents.removeListener('did-finish-load', onReloaded)
        }
      }
      this.clients.set(webContents.id, tracked)
    }

    const tracked = this.clients.get(webContents.id)!
    const proc = this.ensureStarted()
    if (!proc) return false
    if (tracked.boundChild === proc) return true
    return this.bindClientPort(tracked, proc)
  }

  detachClient(clientId: number): void {
    const tracked = this.clients.get(clientId)
    if (!tracked) return
    tracked.cleanup()
    this.clients.delete(clientId)
    if (this.child) {
      try {
        this.child.postMessage({ type: 'detach-client', clientId })
      } catch {
        // Ignore if utility process is already exiting.
      }
    }
  }

  startStream(
    webContents: UtilityWebContentsLike,
    request: Omit<UtilityStreamStartMessage, 'type' | 'clientId'>,
    callbacks: UtilitySupervisorStreamCallbacks
  ): boolean {
    if (!this.attachClient(webContents)) return false
    const proc = this.child
    if (!proc) return false

    this.activeStreams.set(request.routeId, {
      routeId: request.routeId,
      streamId: request.streamId,
      clientId: webContents.id,
      callbacks
    })

    try {
      proc.postMessage({
        type: 'stream-start',
        ...request,
        clientId: webContents.id
      })
      this.utilityStreamsStarted += 1
      return true
    } catch {
      this.activeStreams.delete(request.routeId)
      return false
    }
  }

  recordMainFallbackStream(): void {
    this.mainFallbackStreamsStarted += 1
  }

  getStreamBridgeStats(): UtilityStreamBridgeStats {
    let boundClients = 0
    for (const tracked of this.clients.values()) {
      if (tracked.boundChild !== null && tracked.boundChild === this.child) {
        boundClients += 1
      }
    }
    return {
      utilityRunning: this.child !== null,
      inCooldown: this.isInCooldown(),
      boundClients,
      utilityActiveStreams: this.activeStreams.size,
      utilityStreamsStarted: this.utilityStreamsStarted,
      mainFallbackStreamsStarted: this.mainFallbackStreamsStarted,
      directPortMessages: this.directPortMessages,
      directPortEvents: this.directPortEvents,
      batchMessages: this.batchMessages,
      portFallbackEvents: this.portFallbackEvents
    }
  }

  startSubagentWatch(
    webContents: UtilityWebContentsLike,
    input: {
      sessionId: string
      selectedRunId?: string
      baseUrl: string
      headers: Record<string, string>
      protocol: 1 | 2
      intervalMs?: number
    }
  ): boolean {
    if (!this.attachClient(webContents)) return false
    const proc = this.child
    if (!proc) return false
    try {
      proc.postMessage({
        type: 'subagent-watch',
        clientId: webContents.id,
        sessionId: input.sessionId,
        selectedRunId: input.selectedRunId,
        baseUrl: input.baseUrl,
        headers: input.headers,
        protocol: input.protocol,
        intervalMs: input.intervalMs
      })
      return true
    } catch {
      return false
    }
  }

  stopSubagentWatch(clientId: number, sessionId?: string): void {
    if (!this.child) return
    try {
      this.child.postMessage({
        type: 'subagent-unwatch',
        clientId,
        sessionId
      })
    } catch {
      // Ignore if utility process is exiting.
    }
  }

  notifySubagentLifecycle(input: {
    runId: string
    parentSessionId?: string
    baseUrl?: string
    headers?: Record<string, string>
    protocol?: 1 | 2
  }): boolean {
    if (!this.child) return false
    try {
      this.child.postMessage({
        type: 'subagent-lifecycle',
        ...input
      })
      return true
    } catch {
      return false
    }
  }

  resetSubagentAggregator(): void {
    if (!this.child) return
    try {
      this.child.postMessage({ type: 'subagent-reset' })
    } catch {
      // Ignore if utility process is exiting.
    }
  }

  abortStream(routeId: string): void {
    if (!this.child) return
    try {
      this.child.postMessage({ type: 'stream-abort', routeId })
    } catch {
      // Utility already exited; cleanup runs on exit handler.
    }
  }

  acknowledgeStream(routeId: string, ackId: string): boolean {
    if (!this.child || !this.activeStreams.has(routeId)) return false
    try {
      this.child.postMessage({ type: 'stream-ack', routeId, ackId })
      return true
    } catch {
      return false
    }
  }

  hasActiveStream(routeId: string): boolean {
    return this.activeStreams.has(routeId)
  }

  searchWorkspace(
    root: string,
    query: string,
    options: SearchOptions,
    excludes: FilesExclude,
    tools: SerializedSearchTools
  ): Promise<SearchOutcome> | null {
    const proc = this.ensureStarted()
    if (!proc) return null
    const requestId = `search-${++this.requestCounter}`
    return new Promise<SearchOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSearches.delete(requestId)
        reject(new Error('Background utility workspace search timed out'))
      }, this.searchTimeoutMs)
      this.pendingSearches.set(requestId, { resolve, reject, timer })
      try {
        proc.postMessage({
          type: 'search-workspace',
          requestId,
          root,
          query,
          options,
          excludes,
          tools
        })
      } catch (error) {
        clearTimeout(timer)
        this.pendingSearches.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  previewReplaceWorkspace(
    root: string,
    query: string,
    options: SearchOptions,
    replaceText: string,
    excludes: FilesExclude,
    tools: SerializedSearchTools
  ): Promise<ReplacePreviewOutcome> | null {
    const proc = this.ensureStarted()
    if (!proc) return null
    const requestId = `preview-${++this.requestCounter}`
    return new Promise<ReplacePreviewOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReplacePreviews.delete(requestId)
        reject(new Error('Background utility replace preview timed out'))
      }, this.searchTimeoutMs)
      this.pendingReplacePreviews.set(requestId, { resolve, reject, timer })
      try {
        proc.postMessage({
          type: 'preview-replace',
          requestId,
          root,
          query,
          replaceText,
          options,
          excludes,
          tools
        })
      } catch (error) {
        clearTimeout(timer)
        this.pendingReplacePreviews.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing
    this.disposed = true
    this.intentionalExit = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.failInFlightRequests('后台服务已关闭')
    for (const tracked of this.clients.values()) {
      tracked.cleanup()
    }
    this.clients.clear()
    const proc = this.child
    this.child = null
    if (!proc) return Promise.resolve()
    // The child exits only after kvStore.dispose() commits debounced writes.
    // Killing it immediately after posting shutdown can lose the last session list.
    this.closing = new Promise<void>((resolve, reject) => {
      const abort = (error: unknown): void => {
        clearTimeout(timer)
        reject(error)
        try { proc.kill() } catch { /* Already exited. */ }
      }
      const timer = setTimeout(() => abort(new Error('Background utility shutdown timed out')), 3000)
      proc.on('exit', code => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error('Background utility exited during shutdown: ' + code))
      })
      try {
        proc.postMessage({ type: 'shutdown' })
      } catch (error) {
        abort(error)
      }
    })
    return this.closing
  }

  private bindClientPort(tracked: TrackedClient, proc: UtilityProcessLike): boolean {
    if (tracked.webContents.isDestroyed()) {
      this.detachClient(tracked.webContents.id)
      return false
    }
    try {
      const { port1, port2 } = this.createChannelFn()
      proc.postMessage({ type: 'attach-client', clientId: tracked.webContents.id }, [port2])
      tracked.webContents.postMessage(IPC.event.utilityPort, null, [port1])
      tracked.boundChild = proc
      return true
    } catch (error) {
      this.logger.warn('[utility] Failed to bind MessagePort for renderer:', error)
      return false
    }
  }

  private rebindAllClients(proc: UtilityProcessLike): void {
    for (const tracked of [...this.clients.values()]) {
      if (tracked.webContents.isDestroyed()) {
        tracked.cleanup()
        this.clients.delete(tracked.webContents.id)
        continue
      }
      tracked.boundChild = null
      this.bindClientPort(tracked, proc)
    }
  }

  private handleUtilityMessage(message: UtilityToMainMessage): void {
    if (!message || typeof message !== 'object') return
    switch (message.type) {
      case 'ready':
        return
      case 'stream-fallback-event': {
        this.portFallbackEvents += 1
        const tracked = this.activeStreams.get(message.routeId)
        tracked?.callbacks.onFallbackEvent(message.event)
        return
      }
      case 'stream-end': {
        if (message.metrics) {
          this.directPortMessages += message.metrics.directPortMessages
          this.directPortEvents += message.metrics.directPortEvents
          this.batchMessages += message.metrics.batchMessages
        }
        if (message.diagnostic) {
          this.recordStreamEndDiagnostic(message.diagnostic)
        }
        const tracked = this.activeStreams.get(message.routeId)
        if (!tracked) return
        this.activeStreams.delete(message.routeId)
        tracked.callbacks.onEnd({
          rejection: message.rejection,
          httpRejected: message.httpRejected
        })
        return
      }
      case 'search-result': {
        const pending = this.pendingSearches.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingSearches.delete(message.requestId)
        if (message.error || !message.outcome) {
          pending.reject(new Error(message.error || 'Background utility search failed'))
        } else {
          pending.resolve(message.outcome)
        }
        return
      }
      case 'preview-replace-result': {
        const pending = this.pendingReplacePreviews.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingReplacePreviews.delete(message.requestId)
        if (message.error || !message.outcome) {
          pending.reject(new Error(message.error || 'Background utility replace preview failed'))
        } else {
          pending.resolve(message.outcome)
        }
        return
      }
      case 'kv-get-all-result': {
        const pending = this.pendingKvGetAll.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingKvGetAll.delete(message.requestId)
        if (message.error || !message.entries) {
          pending.reject(new Error(message.error || 'Background utility KV load failed'))
        } else {
          pending.resolve(message.entries)
        }
        return
      }
      case 'kv-flush-result': {
        const pending = this.pendingKvFlush.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingKvFlush.delete(message.requestId)
        if (message.error) {
          pending.reject(new Error(message.error))
        } else {
          pending.resolve(message.ok)
        }
        return
      }
      case 'next-step-cache-read-result': {
        const pending = this.pendingNextStepReads.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingNextStepReads.delete(message.requestId)
        if (message.error || !message.result) {
          pending.resolve(null)
        } else {
          pending.resolve(message.result)
        }
        return
      }
      case 'git-exec-result': {
        const pending = this.pendingGitExecs.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingGitExecs.delete(message.requestId)
        if (message.error || message.stdout === undefined) {
          const errInfo = message.error
          const err = Object.assign(new Error(errInfo?.message || 'Background utility Git read failed'), {
            ...(errInfo?.code !== undefined ? { code: errInfo.code } : {}),
            ...(errInfo?.killed !== undefined ? { killed: errInfo.killed } : {}),
            ...(errInfo?.stdout !== undefined ? { stdout: errInfo.stdout } : {}),
            ...(errInfo?.stderr !== undefined ? { stderr: errInfo.stderr } : {}),
            ...(errInfo?.cmd !== undefined ? { cmd: errInfo.cmd } : {})
          })
          pending.reject(err)
        } else {
          pending.resolve(message.stdout)
        }
        return
      }
      case 'canvas-write-result': {
        const pending = this.pendingCanvasWrites.get(message.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingCanvasWrites.delete(message.requestId)
        if (message.ok) {
          pending.resolve()
        } else if (message.validationError) {
          pending.reject(new CanvasBoardValidationError(message.error || '画布格式无效'))
        } else {
          pending.reject(new Error(message.error || 'Background utility canvas write failed'))
        }
        return
      }
    }
  }

  private recordStreamEndDiagnostic(diagnostic: UtilityStreamEndDiagnostic): void {
    const base = {
      mode: diagnostic.mode,
      method: diagnostic.method,
      path: diagnostic.path,
      durationMs: diagnostic.durationMs,
      eventCount: diagnostic.eventCount,
      ...(diagnostic.status !== undefined ? { status: diagnostic.status } : {}),
      ...(diagnostic.code !== undefined ? { code: diagnostic.code } : {}),
      ...(diagnostic.reason ? { reason: diagnostic.reason } : {}),
      ...(diagnostic.requestId ? { requestId: diagnostic.requestId } : {}),
      ...(diagnostic.errorMessage ? { errorMessage: diagnostic.errorMessage } : {})
    }
    switch (diagnostic.outcome) {
      case 'snapshot-required-http':
        recordNativeDiagnostic('engine-stream-snapshot-required', { source: 'http', ...base })
        return
      case 'snapshot-required-sse':
        recordNativeDiagnostic('engine-stream-snapshot-required', { source: 'sse', ...base })
        return
      case 'premature-eof':
        recordNativeDiagnostic('engine-stream-premature-eof', base)
        return
      case 'error':
        recordNativeDiagnostic('engine-stream-error', base)
        return
      case 'non-sse':
        recordNativeDiagnostic('engine-stream-non-sse', base)
        return
      case 'http-rejected':
        // `engine-stream-http-rejected` is already recorded by ipc.ts via `onEnd`.
        return
    }
  }

  private handleUtilityExit(exited: UtilityProcessLike, code: number): void {
    if (this.child === exited) {
      this.child = null
    }
    for (const tracked of this.clients.values()) {
      if (tracked.boundChild === exited) {
        tracked.boundChild = null
      }
    }

    if (this.disposed || this.intentionalExit) {
      return
    }

    recordNativeDiagnostic('background-utility-exit', {
      code,
      activeStreams: this.activeStreams.size,
      pendingSearches: this.pendingSearches.size,
      pendingReplacePreviews: this.pendingReplacePreviews.size,
      pendingGitExecs: this.pendingGitExecs.size,
      pendingCanvasWrites: this.pendingCanvasWrites.size
    })
    this.failInFlightRequests(`后台工作进程意外退出（退出码 ${code}）`)
    this.recordFailureAndScheduleRestart(code)
  }

  private failInFlightRequests(reason: string): void {
    for (const [routeId, tracked] of [...this.activeStreams]) {
      this.activeStreams.delete(routeId)
      try {
        tracked.callbacks.onCrash(reason)
      } catch {
        // Ignore callback errors during crash recovery.
      }
    }
    for (const [requestId, pending] of [...this.pendingSearches]) {
      clearTimeout(pending.timer)
      this.pendingSearches.delete(requestId)
      pending.reject(new Error(reason))
    }
    for (const [requestId, pending] of [...this.pendingReplacePreviews]) {
      clearTimeout(pending.timer)
      this.pendingReplacePreviews.delete(requestId)
      pending.reject(new Error(reason))
    }
    for (const [requestId, pending] of [...this.pendingKvGetAll]) {
      clearTimeout(pending.timer)
      this.pendingKvGetAll.delete(requestId)
      pending.reject(new Error(reason))
    }
    for (const [requestId, pending] of [...this.pendingKvFlush]) {
      clearTimeout(pending.timer)
      this.pendingKvFlush.delete(requestId)
      pending.reject(new Error(reason))
    }
    for (const [requestId, pending] of [...this.pendingNextStepReads]) {
      clearTimeout(pending.timer)
      this.pendingNextStepReads.delete(requestId)
      pending.reject(new Error(reason))
    }
    for (const [requestId, pending] of [...this.pendingGitExecs]) {
      clearTimeout(pending.timer)
      this.pendingGitExecs.delete(requestId)
      pending.reject(new Error(reason))
    }
    for (const [requestId, pending] of [...this.pendingCanvasWrites]) {
      clearTimeout(pending.timer)
      this.pendingCanvasWrites.delete(requestId)
      pending.reject(new Error(reason))
    }
  }

  private recordFailureAndScheduleRestart(code?: number): void {
    const now = this.nowFn()
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts <= CRASH_WINDOW_MS)
    this.crashTimestamps.push(now)

    const crashCount = this.crashTimestamps.length
    if (crashCount > MAX_CRASHES_IN_WINDOW) {
      this.cooldownUntil = now + this.cooldownMs
      recordNativeDiagnostic('background-utility-cooldown', {
        crashCount,
        windowMs: CRASH_WINDOW_MS,
        cooldownMs: this.cooldownMs,
        ...(code !== undefined ? { lastCode: code } : {})
      })
      this.logger.warn(
        `[utility] Background utility exited ${crashCount} times within ${CRASH_WINDOW_MS / 1000}s` +
          `${code !== undefined ? ` (last code ${code})` : ''}; entering ${this.cooldownMs / 1000}s cooldown and falling back to main process.`
      )
      return
    }

    const delayMs = this.baseRestartDelayMs * Math.pow(3, crashCount - 1)
    recordNativeDiagnostic('background-utility-restart-scheduled', {
      crashCount,
      delayMs,
      ...(code !== undefined ? { lastCode: code } : {})
    })
    this.logger.warn(
      `[utility] Background utility exited unexpectedly${code !== undefined ? ` (code ${code})` : ''}; scheduling restart #${crashCount} in ${delayMs}ms.`
    )
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
    }
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.disposed) return
      this.ensureStarted()
    }, delayMs)
    if (typeof this.restartTimer === 'object' && 'unref' in this.restartTimer) {
      this.restartTimer.unref()
    }
  }
}

export const backgroundUtilitySupervisor = new BackgroundUtilitySupervisor()

export function configureBackgroundUtilityBundle(
  descriptor: BackgroundUtilityBundleDescriptor,
  baseDir: string
): void {
  backgroundUtilitySupervisor.configureBundle(descriptor, baseDir)
}

export function attachUtilityClient(webContents: WebContents): boolean {
  return backgroundUtilitySupervisor.attachClient(webContents)
}

export function disposeBackgroundUtility(): Promise<void> {
  return backgroundUtilitySupervisor.dispose()
}

export function configureBackgroundUtilityKvDir(baseDir: string): void {
  backgroundUtilitySupervisor.configureKvDir(baseDir)
}

export function getBackgroundUtilityStreamStats(): UtilityStreamBridgeStats {
  return backgroundUtilitySupervisor.getStreamBridgeStats()
}

export type { EngineSnapshot }
