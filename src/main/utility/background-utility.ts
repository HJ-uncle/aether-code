/**
 * Single resident Electron `utilityProcess` entry (bundled to `out/main/background-utility.cjs`).
 * IMPORTANT: Never import `electron` in this file or any of its transitive dependencies.
 * Communicates with the main process strictly through `process.parentPort` and directly
 * with trusted renderer Preload scripts through transferred `MessagePort` channels.
 */
import { EngineStreamBridge, type UtilityClientPort } from './engine-stream-bridge'
import { UtilityKvStore } from './kv-store'
import { SubagentAggregator } from './subagent-aggregator'
import type { MainToUtilityMessage, UtilityGitExecSerializedError, UtilityToMainMessage } from './protocol'
import { NextStepCacheStore } from '../next-step-cache'
import {
  isCanvasBoardValidationError,
  validateAndSerializeCanvasBoard,
  writeCanvasBoardAtomically
} from '../canvas-board-store'
import { createRepositoryProcessScope } from '../git/repository-process'
import {
  createStaticSearchToolResolver,
  runReplacePreview,
  runWorkspaceSearch
} from './workspace-search-runner'

export interface UtilityParentPortEvent {
  data: MainToUtilityMessage
  ports?: ReadonlyArray<UtilityClientPort>
}

export interface UtilityParentPort {
  postMessage(message: UtilityToMainMessage): void
  on(event: 'message', listener: (ev: UtilityParentPortEvent) => void): void
  removeListener?(event: 'message', listener: (ev: UtilityParentPortEvent) => void): void
}

export interface UtilityRuntimeOptions {
  fetchImpl?: typeof fetch
  batchWindowMs?: number
  maxBatchSize?: number
  subagentPatchWindowMs?: number
  subagentWatchIntervalMs?: number
  kvBaseDir?: string
  kvDebounceMs?: number
  /** Optional diagnostic callback invoked when a side-channel stream observer fails. */
  onStreamObserverError?: (
    error: unknown,
    context: { clientId: number; eventType: string }
  ) => void
  onShutdown?: () => void
}

export interface UtilityRuntimeHandle {
  dispose: () => void
}

export function attachBackgroundUtilityRuntime(
  parentPort: UtilityParentPort,
  options: UtilityRuntimeOptions = {}
): UtilityRuntimeHandle {
  const postToMain = (message: UtilityToMainMessage): void => {
    parentPort.postMessage(message)
  }

  const kvStore = new UtilityKvStore({
    baseDir: options.kvBaseDir,
    debounceMs: options.kvDebounceMs
  })
  let nextStepCachePath: string | null = null
  let nextStepCache: NextStepCacheStore | null = null
  const ensureNextStepCache = (): NextStepCacheStore | null => {
    if (nextStepCache) return nextStepCache
    if (!nextStepCachePath) return null
    nextStepCache = new NextStepCacheStore(nextStepCachePath)
    return nextStepCache
  }
  const closeNextStepCache = (): void => {
    if (!nextStepCache) return
    nextStepCache.close()
    nextStepCache = null
  }
  const gitReadScope = createRepositoryProcessScope()
  const serializeGitError = (error: unknown): UtilityGitExecSerializedError => {
    const err = error as {
      message?: string
      code?: string | number
      killed?: boolean
      stdout?: string
      stderr?: string
      cmd?: string
    } | null
    return {
      message: err?.message ?? String(error),
      ...(err?.code !== undefined ? { code: err.code } : {}),
      ...(err?.killed !== undefined ? { killed: err.killed } : {}),
      ...(typeof err?.stdout === 'string' ? { stdout: err.stdout } : {}),
      ...(typeof err?.stderr === 'string' ? { stderr: err.stderr } : {}),
      ...(typeof err?.cmd === 'string' ? { cmd: err.cmd } : {})
    }
  }
  const kvPortListeners = new Map<number, { port: UtilityClientPort; handler: (event: unknown) => void }>()

  const detachKvPort = (clientId: number): void => {
    const existing = kvPortListeners.get(clientId)
    if (!existing) return
    kvPortListeners.delete(clientId)
    const removable = existing.port as UtilityClientPort & {
      removeListener?: (event: 'message', listener: (ev: unknown) => void) => void
    }
    removable.removeListener?.('message', existing.handler)
  }

  const attachKvPort = (clientId: number, port: UtilityClientPort): void => {
    detachKvPort(clientId)
    const handler = (rawEvent: unknown): void => {
      const data =
        rawEvent && typeof rawEvent === 'object' && 'data' in rawEvent
          ? (rawEvent as { data?: unknown }).data
          : rawEvent
      if (!data || typeof data !== 'object') return
      const msg = data as { type?: unknown; key?: unknown; value?: unknown }
      if (msg.type === 'kv-set' && typeof msg.key === 'string') {
        kvStore.set(msg.key, msg.value)
      } else if (msg.type === 'kv-delete' && typeof msg.key === 'string') {
        kvStore.delete(msg.key)
      } else if (msg.type === 'kv-flush') {
        void kvStore.flush()
      }
    }
    port.on?.('message', handler)
    kvPortListeners.set(clientId, { port, handler })
  }

  const subagentAggregator = new SubagentAggregator({
    fetchImpl: options.fetchImpl,
    patchWindowMs: options.subagentPatchWindowMs,
    defaultWatchIntervalMs: options.subagentWatchIntervalMs
  })

  const OBSERVER_ERROR_LOG_INTERVAL_MS = 5000
  let lastObserverErrorLogAt = 0
  let suppressedObserverErrors = 0
  const reportStreamObserverError = (
    error: unknown,
    context: { clientId: number; eventType: string }
  ): void => {
    try {
      if (options.onStreamObserverError) {
        options.onStreamObserverError(error, context)
        return
      }
      const now = Date.now()
      if (now - lastObserverErrorLogAt < OBSERVER_ERROR_LOG_INTERVAL_MS) {
        suppressedObserverErrors += 1
        return
      }
      const suppressed = suppressedObserverErrors
      suppressedObserverErrors = 0
      lastObserverErrorLogAt = now
      const detail = error instanceof Error ? error.message : String(error)
      const suffix = suppressed > 0 ? ` (suppressed ${suppressed} similar errors)` : ''
      console.warn(
        `[background-utility] stream observer failed (client=${context.clientId}, event=${context.eventType}): ${detail}${suffix}`
      )
    } catch {
      // Observer diagnostics must never interrupt live SSE delivery.
    }
  }

  const streamBridge = new EngineStreamBridge({
    postToMain,
    fetchImpl: options.fetchImpl,
    batchWindowMs: options.batchWindowMs,
    maxBatchSize: options.maxBatchSize,
    onStreamEvent: (clientId, event, endpoint) => {
      try {
        subagentAggregator.ingestStreamEvent(clientId, event, endpoint)
      } catch (error) {
        reportStreamObserverError(error, { clientId, eventType: event.type })
      }
    },
    onStreamEventError: (error, context) => {
      reportStreamObserverError(error, {
        clientId: context.clientId,
        eventType: context.eventType
      })
    }
  })

  const onMessage = (event: UtilityParentPortEvent): void => {
    const msg = event?.data
    if (!msg || typeof msg !== 'object') return

    switch (msg.type) {
      case 'attach-client': {
        const port = event.ports?.[0]
        if (port) {
          streamBridge.attachClient(msg.clientId, port)
          subagentAggregator.attachClient(msg.clientId, port)
          attachKvPort(msg.clientId, port)
        }
        return
      }
      case 'detach-client': {
        streamBridge.detachClient(msg.clientId)
        subagentAggregator.detachClient(msg.clientId)
        detachKvPort(msg.clientId)
        return
      }
      case 'stream-start': {
        streamBridge.startStream(msg)
        return
      }
      case 'stream-abort': {
        streamBridge.abortStream(msg.routeId)
        return
      }
      case 'stream-ack': {
        streamBridge.acknowledgeStream(msg.routeId, msg.ackId)
        return
      }
      case 'search-workspace': {
        const resolver = createStaticSearchToolResolver(msg.root, msg.tools)
        void runWorkspaceSearch(msg.root, msg.query, msg.options, msg.excludes, resolver)
          .then((outcome) => {
            postToMain({ type: 'search-result', requestId: msg.requestId, outcome })
          })
          .catch((error) => {
            postToMain({
              type: 'search-result',
              requestId: msg.requestId,
              error: error instanceof Error ? error.message : String(error)
            })
          })
        return
      }
      case 'preview-replace': {
        const resolver = createStaticSearchToolResolver(msg.root, msg.tools)
        void runReplacePreview(
          msg.root,
          msg.query,
          msg.options,
          msg.replaceText,
          msg.excludes,
          resolver
        )
          .then((outcome) => {
            postToMain({ type: 'preview-replace-result', requestId: msg.requestId, outcome })
          })
          .catch((error) => {
            postToMain({
              type: 'preview-replace-result',
              requestId: msg.requestId,
              error: error instanceof Error ? error.message : String(error)
            })
          })
        return
      }
      case 'subagent-watch': {
        subagentAggregator.startWatch(msg)
        return
      }
      case 'subagent-unwatch': {
        subagentAggregator.stopWatch(msg.clientId, msg.sessionId)
        return
      }
      case 'subagent-lifecycle': {
        subagentAggregator.handleLifecycleNotification(msg)
        return
      }
      case 'subagent-reset': {
        subagentAggregator.resetAll()
        return
      }
      case 'kv-init': {
        kvStore.configure(msg.baseDir)
        return
      }
      case 'kv-get-all': {
        void kvStore
          .getAll()
          .then((entries) => {
            postToMain({ type: 'kv-get-all-result', requestId: msg.requestId, entries })
          })
          .catch((error) => {
            postToMain({
              type: 'kv-get-all-result',
              requestId: msg.requestId,
              error: error instanceof Error ? error.message : String(error)
            })
          })
        return
      }
      case 'kv-flush': {
        void kvStore
          .flush()
          .then(() => {
            postToMain({ type: 'kv-flush-result', requestId: msg.requestId, ok: true })
          })
          .catch((error) => {
            postToMain({
              type: 'kv-flush-result',
              requestId: msg.requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          })
        return
      }
      case 'next-step-cache-init': {
        const trimmed = msg.dbPath.trim()
        if (!trimmed) return
        if (nextStepCachePath !== trimmed) {
          closeNextStepCache()
          nextStepCachePath = trimmed
        }
        return
      }
      case 'next-step-cache-read': {
        try {
          const store = ensureNextStepCache()
          const result = store ? store.read(msg.target) : { hit: false as const }
          postToMain({ type: 'next-step-cache-read-result', requestId: msg.requestId, result })
        } catch (error) {
          postToMain({
            type: 'next-step-cache-read-result',
            requestId: msg.requestId,
            error: error instanceof Error ? error.message : String(error)
          })
        }
        return
      }
      case 'next-step-cache-write': {
        ensureNextStepCache()?.write(msg.target, msg.items)
        return
      }
      case 'next-step-cache-invalidate': {
        ensureNextStepCache()?.invalidate(msg.target)
        return
      }
      case 'next-step-cache-delete-session': {
        ensureNextStepCache()?.deleteSession(msg.engineScope, msg.sessionId)
        return
      }
      case 'git-exec': {
        void gitReadScope
          .run(msg.file, msg.args, {
            cwd: msg.cwd,
            env: msg.env,
            timeoutMs: msg.timeoutMs,
            maxBytes: msg.maxBytes
          })
          .then(
            (stdout) => {
              postToMain({ type: 'git-exec-result', requestId: msg.requestId, stdout })
            },
            (error) => {
              postToMain({
                type: 'git-exec-result',
                requestId: msg.requestId,
                error: serializeGitError(error)
              })
            }
          )
        return
      }
      case 'canvas-write': {
        void Promise.resolve()
          .then(async () => {
            const serialized = validateAndSerializeCanvasBoard(msg.payload)
            await writeCanvasBoardAtomically(msg.directory, msg.key, serialized)
          })
          .then(
            () => {
              postToMain({ type: 'canvas-write-result', requestId: msg.requestId, ok: true })
            },
            (error) => {
              postToMain({
                type: 'canvas-write-result',
                requestId: msg.requestId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                validationError: isCanvasBoardValidationError(error)
              })
            }
          )
        return
      }
      case 'shutdown': {
        subagentAggregator.dispose()
        streamBridge.abortAll()
        closeNextStepCache()
        void gitReadScope.close()
        for (const clientId of [...kvPortListeners.keys()]) detachKvPort(clientId)
        void kvStore.dispose().finally(() => {
          options.onShutdown?.()
        })
        return
      }
    }
  }

  parentPort.on('message', onMessage)
  postToMain({ type: 'ready' })

  return {
    dispose: () => {
      parentPort.removeListener?.('message', onMessage)
      subagentAggregator.dispose()
      streamBridge.abortAll()
      closeNextStepCache()
      void gitReadScope.close()
      for (const clientId of [...kvPortListeners.keys()]) detachKvPort(clientId)
      void kvStore.dispose()
    }
  }
}

const nativeParentPort = (process as NodeJS.Process & { parentPort?: UtilityParentPort }).parentPort
if (nativeParentPort) {
  attachBackgroundUtilityRuntime(nativeParentPort, {
    onShutdown: () => {
      process.exit(0)
    }
  })
}
