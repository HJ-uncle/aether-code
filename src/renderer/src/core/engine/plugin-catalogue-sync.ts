import { abortStream, onStreamEvent, startStream } from './client'
import { getEngineSource, isEngineReady, subscribeEngineReadiness, subscribeEngineSource } from './source'
import { notifyResourceCatalogueChanged, type ResourceCatalogueChange } from './resource-catalogue'
import { notifyPluginSettingsChanged, type PluginSettingsChangeEvent } from './plugins'

function terminalResponse(value: { status?: number; code?: number } | undefined): boolean {
  const status = value?.status ?? (value?.code && value.code >= 10_000 ? Math.floor(value.code / 100) : value?.code)
  return status === 200 || status === 401 || status === 403 || status === 404 || status === 405
}

/** Only the dedicated, authenticated catalogue stream can invalidate all plugins. */
export function parsePluginCatalogueChange(payload: unknown): ResourceCatalogueChange | null {
  if (!payload || typeof payload !== 'object' || !('pluginCatalogueChange' in payload)) return null
  const change = payload.pluginCatalogueChange
  if (!change || typeof change !== 'object' || !('kind' in change) || change.kind !== 'plugin' ||
    !('action' in change) || !('id' in change) || typeof change.id !== 'string') return null
  if (change.action === 'refresh' && change.id === '*') return { kind: 'plugin', action: 'refresh', id: '*' }
  if (change.action === 'update' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(change.id)) return { kind: 'plugin', action: 'update', id: change.id }
  return null
}

/** Targeted settings hot-reload frames avoid full plugin catalogue rebuilds and webview eviction. */
export function parsePluginSettingsChange(payload: unknown): PluginSettingsChangeEvent | null {
  if (!payload || typeof payload !== 'object' || !('pluginCatalogueChange' in payload)) return null
  const change = (payload as { pluginCatalogueChange?: unknown }).pluginCatalogueChange
  if (!change || typeof change !== 'object') return null
  const record = change as Record<string, unknown>
  if (record.kind !== 'plugin' || record.action !== 'settings' || typeof record.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(record.id)) return null
  const settingsVersion = typeof record.settingsVersion === 'number' && Number.isInteger(record.settingsVersion) ? record.settingsVersion : 0
  const changedKeys = Array.isArray(record.changedKeys) ? record.changedKeys.filter((k): k is string => typeof k === 'string') : []
  const hotReload = record.hotReload !== false
  return { pluginId: record.id, settingsVersion, changedKeys, hotReload }
}

/** App lifetime subscription: mutations from any session/window reach every surface. */
export function startPluginCatalogueSync(): () => void {
  let disposed = false, streamId: string | undefined, reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectAttempt = 0, source = getEngineSource(), connectedOnce = false
  const clearTimer = (): void => { if (reconnectTimer) clearTimeout(reconnectTimer); reconnectTimer = undefined }
  const disconnect = (): void => {
    clearTimer()
    const previous = streamId; streamId = undefined
    if (previous) void abortStream(previous).catch(() => {})
  }
  const retry = (id: string, unsupported = false): void => {
    if (disposed || streamId !== id || source !== getEngineSource()) return
    disconnect()
    if (unsupported || !isEngineReady()) return
    // Reconnect the notification channel only; no catalogue reads while idle.
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempt++, 5))
    reconnectTimer = setTimeout(() => { reconnectTimer = undefined; connect(true) }, delay)
  }
  const connect = (isReconnect = false): void => {
    if (disposed || streamId || !isEngineReady()) return
    source = getEngineSource()
    const id = `plugin-catalogue-${crypto.randomUUID()}`; streamId = id
    // Initial boot already triggers a single catalogue reconciliation in host.ts;
    // only reconnects request an initial refresh frame to catch missed mutations.
    const skipInitial = !isReconnect && !connectedOnce
    connectedOnce = true
    const path = skipInitial ? '/plugins/runtime/changes?initial=0' : '/plugins/runtime/changes'
    void startStream({ streamId: id, method: 'GET', path, body: null }).then(result => {
      if (!result.ok) retry(id, terminalResponse(result.rejection))
    }).catch(() => retry(id))
  }
  const eventsOff = onStreamEvent(event => {
    if (disposed || event.streamId !== streamId || source !== getEngineSource()) return
    if (event.type === 'payload') {
      const settingsChange = parsePluginSettingsChange(event.payload)
      if (settingsChange) { reconnectAttempt = 0; notifyPluginSettingsChanged(settingsChange); return }
      const change = parsePluginCatalogueChange(event.payload)
      if (change) { reconnectAttempt = 0; notifyResourceCatalogueChanged(change, source) }
    } else if (event.type === 'error') {
      // Older engines may answer with a non-streaming 200; do not keep probing them.
      retry(event.streamId, terminalResponse(event))
    } else retry(event.streamId)
  })
  const reconnect = (): void => { disconnect(); reconnectAttempt = 0; connectedOnce = false; connect(false) }
  const sourceOff = subscribeEngineSource(reconnect), readyOff = subscribeEngineReadiness(() => { if (!isEngineReady()) disconnect(); else connect() })
  // React effect cleanup is not guaranteed when Chromium replaces the document.
  const stop = (): void => { disposed = true; disconnect(); eventsOff(); sourceOff(); readyOff(); window.removeEventListener('pagehide', stop) }
  window.addEventListener('pagehide', stop)
  connect()
  return stop
}
