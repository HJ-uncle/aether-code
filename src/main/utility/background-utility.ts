/**
 * Single resident Electron `utilityProcess` entry (bundled to `out/main/background-utility.cjs`).
 * IMPORTANT: Never import `electron` in this file or any of its transitive dependencies.
 * Communicates with the main process strictly through `process.parentPort` and directly
 * with trusted renderer Preload scripts through transferred `MessagePort` channels.
 */
import { EngineStreamBridge, type UtilityClientPort } from './engine-stream-bridge'
import { UtilityKvStore } from './kv-store'
import { SubagentAggregator } from './subagent-aggregator'
import type { MainToUtilityMessage, UtilityToMainMessage } from './protocol'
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

  const streamBridge = new EngineStreamBridge({
    postToMain,
    fetchImpl: options.fetchImpl,
    batchWindowMs: options.batchWindowMs,
    maxBatchSize: options.maxBatchSize,
    onStreamEvent: (clientId, event, endpoint) => {
      subagentAggregator.ingestStreamEvent(clientId, event, endpoint)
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
      case 'shutdown': {
        subagentAggregator.dispose()
        streamBridge.abortAll()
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
