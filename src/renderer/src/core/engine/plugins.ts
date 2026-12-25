import { abortStream, acknowledgeStream, EngineRequestError, onStreamEvent, requestOrThrow, startStream } from './client'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from './source'
import type { PluginContributions } from '@shared/plugin-contributions'
import type { RootPending } from '@shared/root-run'

export interface PluginTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  kind?: 'node' | 'http'
  entry?: string
  exportName?: string
  executionMode?: 'ephemeral' | 'persistent'
}
export interface PluginSettingPropertyMeta {
  type: 'string' | 'number' | 'integer' | 'boolean'
  title?: string
  description?: string
  default?: string | number | boolean
  enum?: Array<string | number>
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  'x-secret'?: boolean
  'x-hotReload'?: boolean
  'x-placeholder'?: string
  'x-multiline'?: boolean
}
export interface PluginSettingsSchema {
  type: 'object'
  properties: Record<string, PluginSettingPropertyMeta>
  required?: string[]
  additionalProperties?: false
}
export interface PluginSettingsSnapshot {
  pluginId: string
  revision: number
  settingsVersion: number
  schema: PluginSettingsSchema | null
  values: Record<string, unknown>
  secretKeysConfigured: string[]
}
export interface UpdatePluginSettingsInput {
  expectedSettingsVersion?: number
  mode?: 'patch' | 'replace'
  values?: Record<string, unknown>
  secrets?: Record<string, string>
  clearSecrets?: string[]
}
export interface UpdatePluginSettingsResult extends PluginSettingsSnapshot {
  changedKeys: string[]
  hotReloaded: boolean
  restartedKeys: string[]
}
export interface PluginSettingsChangeEvent {
  pluginId: string
  settingsVersion: number
  changedKeys: string[]
  hotReload: boolean
}
export interface PluginManifest {
  apiVersion: 1; id: string; name: string; version: string; description: string; runtime: 'node'
  executionMode?: 'ephemeral' | 'persistent'
  engines?: { aether?: string }
  network?: { allowHosts?: string[] }
  tools: PluginTool[]; contributes?: PluginContributions
  settingsSchema?: PluginSettingsSchema
  permissions?: { requested: string[] }
}
export interface PluginPermissionDiff { retained: string[]; added: string[]; removed: string[] }
export interface PluginImportUpgradeInfo { existingVersion: string; existingRevision: number; sameOrigin: boolean; diff: PluginPermissionDiff }
export interface PluginInstallOptions {
  mode?: 'draft' | 'enable'
  grantedPermissions?: string[]
  allowAiAutoInvoke?: boolean
  allowUpgrade?: boolean
  confirmOriginChange?: boolean
}
export interface PluginRecord {
  id: string; name: string; description: string; enabled: boolean; revision: number; publishedRevision?: number
  manifest: PluginManifest; files?: Record<string, string>; revisions: Array<{ revision: number; hash: string; createdAt: number }>
  source?: unknown; createdAt: number; updatedAt: number
  permissionGrants?: string[]
  permissionRevision?: number
  reviewedRequestedPermissions?: string[]
  allowAiAutoInvoke?: boolean
  originFingerprint?: string
  agentDisabledTools?: string[]
}
export interface PluginImport { jobId: string; status: string; manifest?: PluginManifest; source?: unknown; requirements?: unknown; upgradeInfo?: PluginImportUpgradeInfo; error?: string; failureStage?: 'prepare' | 'install' }
export interface PluginTemplateSummary { id: string; name: string; description: string }
export interface PluginProtocol { apiVersion: 1; runtime: 'node'; [key: string]: string | number }
export interface PluginTemplate extends PluginTemplateSummary { manifest: PluginManifest; files: Record<string, string>; protocol: PluginProtocol }
export interface PluginApplication {
  id: string; name: string; description: string; revision: number; hash: string; manifest: PluginManifest
  examples: Array<{ name: string; tool: string; args: Record<string, unknown> }>
  execution: { allowed: boolean; reason?: string }
  uiDocuments?: Record<string, string>
}
export interface PluginCapabilityTraceEntry {
  capability: string
  method: string
  durationMs: number
  ok: boolean
  error?: string
}
export interface PluginInvocation {
  result: unknown; artifacts: Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }>; stderr: string; stderrTruncated?: boolean; durationMs: number
  plugin: { id: string; revision: number; hash: string }
  capabilityTrace?: PluginCapabilityTraceEntry[]
}
/** A transient source directory opened in developer mode. It is intentionally
 * separate from PluginRecord: editing the directory must never create or
 * delete an installed plugin until the user explicitly imports it. */
export interface PluginDevelopmentSession {
  devSessionId: string
  path: string
  manifest: PluginManifest
  revision: number
  hash: string
  files?: string[]
  changedAt?: number
  permissionGrants?: string[]
  agentDisabledTools?: string[]
}
export interface PluginDevelopmentOpenResult {
  session: PluginDevelopmentSession
  examples?: Array<{ name: string; tool: string; args: Record<string, unknown> }>
  application?: PluginApplication
}
function validatePluginDevelopment(value: PluginDevelopmentOpenResult): PluginDevelopmentOpenResult {
  const session = value?.session, application = value?.application
  if (!session?.devSessionId || !session.manifest?.id || !Array.isArray(session.manifest.tools) ||
    !Number.isInteger(session.revision) || session.revision < 1 || typeof session.hash !== 'string' || !session.hash || typeof session.path !== 'string')
    throw new Error('开发模式返回的数据无效，请检查引擎版本。')
  if (application && (application.id !== session.manifest.id || application.manifest?.id !== session.manifest.id ||
    application.hash !== session.hash || application.revision !== session.revision || typeof application.execution?.allowed !== 'boolean'))
    throw new Error('开发页面与当前源码版本不一致，请重新打开工程。')
  return value
}
export const pluginDevelopmentPath = (devSessionId: string): string => `/plugins/dev/${encodeURIComponent(devSessionId)}`
export async function openPluginDevelopment(path: string, options: { watch?: boolean } = {}): Promise<PluginDevelopmentOpenResult> {
  const value = await requestOrThrow<PluginDevelopmentOpenResult>({ method: 'POST', path: '/plugins/dev/open', body: { path: path.trim(), watch: options.watch ?? true } })
  return validatePluginDevelopment(value)
}
export function subscribePluginDevelopmentEvents(
  devSessionId: string,
  handlers: {
    onReloaded: (value: PluginDevelopmentOpenResult) => void
    onSettingsChanged?: (event: { settingsVersion: number; changedKeys: string[]; hotReload: boolean }) => void
    onError?: (message: string) => void
    onClosed?: () => void
  },
): () => void {
  const streamId = `plugin-dev-${crypto.randomUUID()}`, source = getEngineSource(), expectedEngine = getExpectedEngine()
  let disposed = false
  const stop = (): void => {
    if (disposed) return
    disposed = true
    eventsOff(); sourceOff()
    void abortStream(streamId).catch(() => {})
  }
  const eventsOff = onStreamEvent(event => {
    if (disposed || event.streamId !== streamId || source !== getEngineSource()) return
    if (event.type !== 'payload' || !event.payload || typeof event.payload !== 'object' || !('devPluginEvent' in event.payload)) return
    const payload = (event.payload as { devPluginEvent?: unknown }).devPluginEvent
    if (!payload || typeof payload !== 'object' || !('type' in payload)) return
    const item = payload as { type: string; message?: unknown; session?: unknown; examples?: unknown; application?: unknown; settingsVersion?: unknown; changedKeys?: unknown; hotReload?: unknown }
    if (item.type === 'reloaded') {
      try { handlers.onReloaded(validatePluginDevelopment(item as unknown as PluginDevelopmentOpenResult)) }
      catch (cause) { handlers.onError?.(cause instanceof Error ? cause.message : String(cause)) }
    } else if (item.type === 'settings-changed') {
      handlers.onSettingsChanged?.({
        settingsVersion: typeof item.settingsVersion === 'number' ? item.settingsVersion : 0,
        changedKeys: Array.isArray(item.changedKeys) ? item.changedKeys.filter((k): k is string => typeof k === 'string') : [],
        hotReload: item.hotReload !== false,
      })
    } else if (item.type === 'error' && typeof item.message === 'string') {
      handlers.onError?.(item.message)
    } else if (item.type === 'closed') {
      stop()
      handlers.onClosed?.()
    }
  })
  const sourceOff = subscribeEngineSource(stop)
  void startStream({ streamId, method: 'GET', path: `${pluginDevelopmentPath(devSessionId)}/events`, expectedEngine, body: null }).then(result => {
    if (!result.ok && !disposed) stop()
  }).catch(() => { if (!disposed) stop() })
  return stop
}
export async function refreshPluginDevelopment(session: PluginDevelopmentSession): Promise<PluginDevelopmentOpenResult> {
  const value = await requestOrThrow<PluginDevelopmentOpenResult>({ method: 'POST', path: `${pluginDevelopmentPath(session.devSessionId)}/refresh`, body: {} })
  if (!value?.session || value.session.devSessionId !== session.devSessionId) throw new Error('开发模式会话已失效，请重新打开目录。')
  return validatePluginDevelopment(value)
}
export async function invokePluginDevelopment(session: PluginDevelopmentSession, tool: string, args: Record<string, unknown>, sessionId?: string | null, hostContext?: Record<string, string>): Promise<PluginInvocation> {
  const value = await requestOrThrow<PluginInvocation>({ method: 'POST', path: `${pluginDevelopmentPath(session.devSessionId)}/invoke`, body: { tool, args, revision: session.revision, hash: session.hash, ...(sessionId ? { sessionId } : {}), ...(hostContext && Object.keys(hostContext).length ? { hostContext } : {}) } })
  if (!value?.plugin || value.plugin.id !== session.manifest.id || value.plugin.revision !== session.revision || value.plugin.hash !== session.hash) throw new Error('开发模式运行回执与当前目录版本不一致，请先刷新。')
  return value
}
export async function closePluginDevelopment(session: PluginDevelopmentSession): Promise<void> {
  await requestOrThrow({ method: 'POST', path: `${pluginDevelopmentPath(session.devSessionId)}/close`, body: {} })
}
export interface PluginCapabilityInput { pluginId: string; revision: number; hash?: string; devSessionId?: string; sessionId?: string | null; capability: string; method: string; args: Record<string, unknown> }
export async function invokePluginCapability(input: PluginCapabilityInput): Promise<unknown> {
  const base = input.devSessionId ? pluginDevelopmentPath(input.devSessionId) : pluginPath(input.pluginId)
  const value = await requestOrThrow<{ result: unknown }>({ method: 'POST', path: `${base}/capabilities/invoke`, body: { capability: input.capability, method: input.method, args: input.args, expectedRevision: input.revision, ...(input.devSessionId ? { hash: input.hash } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}) } })
  return value.result
}
export type PluginCapabilityStreamEvent =
  | { type: 'started'; runId?: string; childSessionId?: string; model?: string }
  | { type: 'text-delta'; text: string; runId?: string }
  | { type: 'tool-start' | 'tool-end'; toolName: string; toolCallId?: string; runId?: string; success?: boolean; durationMs?: number }
  | { type: 'pending'; runId: string; childSessionId?: string; pending: Omit<RootPending, 'pendingAction'> }
  | { type: 'complete'; result: unknown }
  | { type: 'error'; error: { code: string; message: string } }

function streamEvent(value: unknown): PluginCapabilityStreamEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('插件流式事件格式无效。')
  const event = value as Record<string, unknown>
  const runId = typeof event.runId === 'string' ? event.runId : undefined
  if (event.type === 'pending' && runId && event.pending && typeof event.pending === 'object' && !Array.isArray(event.pending)) {
    const pending = event.pending as Record<string, unknown>
    if (typeof pending.requestId !== 'string' || !pending.requestId || typeof pending.toolCallId !== 'string' || !pending.toolCallId || typeof pending.toolName !== 'string' || !['ask', 'permission'].includes(String(pending.kind))) throw new Error('插件待确认事件格式无效。')
    return { type: 'pending', runId, ...(typeof event.childSessionId === 'string' ? { childSessionId: event.childSessionId } : {}), pending: {
      requestId: pending.requestId, kind: pending.kind as 'ask' | 'permission', toolCallId: pending.toolCallId, toolName: pending.toolName,
      args: pending.args && typeof pending.args === 'object' && !Array.isArray(pending.args) ? pending.args as Record<string, unknown> : {}, status: 'pending',
      ...(typeof pending.question === 'string' ? { question: pending.question } : {}), ...(typeof pending.description === 'string' ? { description: pending.description } : {}),
      ...(Array.isArray(pending.options) ? { options: pending.options } : {}),
      ...(pending.sourceChangeWait && typeof pending.sourceChangeWait === 'object' && !Array.isArray(pending.sourceChangeWait) ? { sourceChangeWait: pending.sourceChangeWait as Record<string, unknown> } : {})
    } }
  }
  if (event.type === 'started') return { type: 'started', ...(runId ? { runId } : {}), ...(typeof event.childSessionId === 'string' ? { childSessionId: event.childSessionId } : {}), ...(typeof event.model === 'string' ? { model: event.model } : {}) }
  if (event.type === 'text-delta' && typeof event.text === 'string') return { type: event.type, text: event.text, ...(runId ? { runId } : {}) }
  if ((event.type === 'tool-start' || event.type === 'tool-end') && typeof event.toolName === 'string')
    return { type: event.type, toolName: event.toolName, ...(typeof event.toolCallId === 'string' ? { toolCallId: event.toolCallId } : {}), ...(runId ? { runId } : {}),
      ...(event.type === 'tool-end' && typeof event.success === 'boolean' ? { success: event.success } : {}), ...(event.type === 'tool-end' && typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0 ? { durationMs: event.durationMs } : {}) }
  if (event.type === 'complete' && Object.hasOwn(event, 'result')) return { type: event.type, result: event.result }
  if (event.type === 'error' && event.error && typeof event.error === 'object' && 'code' in event.error && 'message' in event.error && typeof event.error.code === 'string' && typeof event.error.message === 'string')
    return { type: event.type, error: { code: event.error.code, message: event.error.message } }
  throw new Error('插件流式事件格式无效。')
}

/** The existing IPC transport owns authentication and remote routing. No event history is retained here. */
export interface PluginStreamOptions { onEvent?: (event: PluginCapabilityStreamEvent) => void | Promise<void>; signal?: AbortSignal }
export function streamPluginCapability(input: PluginCapabilityInput, options: PluginStreamOptions = {}): Promise<unknown> {
  const base = input.devSessionId ? pluginDevelopmentPath(input.devSessionId) : pluginPath(input.pluginId)
  return streamPluginRequest(`${base}/capabilities/stream`, { capability: input.capability, method: 'stream', args: input.args, expectedRevision: input.revision,
    ...(input.devSessionId ? { hash: input.hash } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}) }, options)
}
/** Host UI only. Never expose this operation through the page/Node capability catalogue. */
export function respondPluginAgent(input: Pick<PluginCapabilityInput, 'pluginId' | 'revision' | 'hash' | 'devSessionId' | 'sessionId'> & { runId: string; requestId: string; toolCallId: string; output: string }, options: PluginStreamOptions): Promise<unknown> {
  const base = input.devSessionId ? pluginDevelopmentPath(input.devSessionId) : pluginPath(input.pluginId)
  return streamPluginRequest(`${base}/agents/${encodeURIComponent(input.runId)}/respond`, {
    ...(input.devSessionId ? { revision: input.revision, hash: input.hash } : { expectedRevision: input.revision }),
    requestId: input.requestId, toolCallId: input.toolCallId, output: input.output, sessionId: input.sessionId
  }, options)
}
function streamPluginRequest(path: string, body: Record<string, unknown>, options: PluginStreamOptions): Promise<unknown> {
  const streamId = `plugin-capability-${crypto.randomUUID()}`, source = getEngineSource(), expectedEngine = getExpectedEngine()
  return new Promise((resolve, reject) => {
    let settled = false, started = false, completing = false, eventsOff = (): void => {}, sourceOff = (): void => {}
    const stopTransport = (): void => { if (started) void abortStream(streamId).catch(() => {}) }
    const finish = (error?: Error, result?: unknown): void => {
      if (settled) return
      settled = true; eventsOff(); sourceOff(); options.signal?.removeEventListener('abort', cancelled); window.removeEventListener('pagehide', unloaded)
      if (error) { stopTransport(); reject(error) } else resolve(result)
    }
    const cancelled = (): void => { const error = new Error('插件任务已取消。'); error.name = 'AbortError'; finish(error) }
    const unloaded = (): void => finish(new Error('插件页面已关闭。'))
    if (options.signal?.aborted) { cancelled(); return }
    eventsOff = onStreamEvent(event => { void (async () => {
      if (settled || completing || event.streamId !== streamId) return
      if (source !== getEngineSource()) { finish(new Error('引擎连接已变化。')); return }
      if (event.type !== 'payload') { finish(new Error(event.type === 'error' ? event.message : '插件连接已结束，未收到完整结果。')); return }
      try {
        const value = streamEvent(event.payload)
        await options.onEvent?.(value)
        if (settled) return
        completing = value.type === 'complete'
        if (event.ackId && !(await acknowledgeStream(streamId, event.ackId)).ok) throw new Error('插件流式消费确认已失效。')
        if (settled) return
        if (value.type === 'complete') finish(undefined, value.result)
        else if (value.type === 'error') finish(new Error(value.error.message))
      } catch (error) { finish(error instanceof Error ? error : new Error('插件事件处理失败。')) }
    })() })
    sourceOff = subscribeEngineSource(() => finish(new Error('引擎连接已变化。')))
    options.signal?.addEventListener('abort', cancelled, { once: true }); window.addEventListener('pagehide', unloaded, { once: true })
    started = true
    try { void startStream({ streamId, method: 'POST', flowControl: 'ack', path, expectedEngine, body
    }).then(result => { if (!result.ok) finish(new Error(result.rejection?.message || '插件流式请求未被接受。')) }).catch(error => finish(error instanceof Error ? error : new Error('插件连接失败。'))) }
    catch (error) { finish(error instanceof Error ? error : new Error('插件连接失败。')) }
  })
}
export const pluginApplicationPath = (id: string): string => `/plugins/runtime/apps/${encodeURIComponent(id)}`
export async function getPluginApplication(id: string, revision: number, options?: { includeDocuments?: boolean }): Promise<PluginApplication> {
  const query = options?.includeDocuments === false ? `revision=${revision}&includeDocuments=0` : `revision=${revision}`
  const data = await requestOrThrow<{ application: PluginApplication }>({ method: 'GET', path: `${pluginApplicationPath(id)}?${query}` })
  const application = data?.application
  if (!application || application.id !== id || application.revision !== revision || application.manifest?.id !== id ||
    !Array.isArray(application.manifest.tools) || !Array.isArray(application.examples) || typeof application.execution?.allowed !== 'boolean')
    throw new Error('插件运行信息无效，请刷新插件列表后重试。')
  return application
}

const UI_DOCUMENT_CACHE_LIMIT = 32
const uiDocumentCache = new Map<string, string>()
const uiDocumentPending = new Map<string, Promise<string>>()
const uiDocumentCacheKey = (source: number, id: string, revision: number, hash: string, pageId: string): string => JSON.stringify([source, id, revision, hash, pageId])

export function clearPluginUiDocumentCache(pluginId?: string): void {
  if (!pluginId) { uiDocumentCache.clear(); uiDocumentPending.clear(); return }
  for (const key of uiDocumentCache.keys()) {
    try { if ((JSON.parse(key) as [number, string])[1] === pluginId) uiDocumentCache.delete(key) } catch { /* ignore */ }
  }
  for (const key of uiDocumentPending.keys()) {
    try { if ((JSON.parse(key) as [number, string])[1] === pluginId) uiDocumentPending.delete(key) } catch { /* ignore */ }
  }
}

/** Lazily fetch and LRU-cache a single UI document for a pinned published revision. */
export async function getPluginUiDocument(id: string, revision: number, hash: string, pageId: string): Promise<string> {
  const source = getEngineSource()
  const key = uiDocumentCacheKey(source, id, revision, hash, pageId)
  const cached = uiDocumentCache.get(key)
  if (cached !== undefined) {
    uiDocumentCache.delete(key)
    uiDocumentCache.set(key, cached)
    return cached
  }
  const inflight = uiDocumentPending.get(key)
  if (inflight) return inflight
  const load = (async (): Promise<string> => {
    try {
      const data = await requestOrThrow<{ pluginId: string; revision: number; hash: string; pageId: string; document: string }>({
        method: 'GET',
        path: `${pluginApplicationPath(id)}/documents/${encodeURIComponent(pageId)}?revision=${revision}`,
      })
      if (data.pluginId !== id || data.revision !== revision || data.hash !== hash || data.pageId !== pageId || typeof data.document !== 'string')
        throw new Error('插件页面文档与当前版本不一致，请重新打开插件。')
      return data.document
    } catch (error) {
      // Backward compatibility: older engines without /documents/:pageId fall back to full application read.
      if (error instanceof EngineRequestError && (error.code === 404 || error.code === 405)) {
        const full = await getPluginApplication(id, revision, { includeDocuments: true })
        const doc = full.uiDocuments?.[pageId]
        if (typeof doc === 'string') return doc
      }
      throw error
    }
  })().then(document => {
    if (source === getEngineSource()) {
      uiDocumentCache.delete(key)
      uiDocumentCache.set(key, document)
      while (uiDocumentCache.size > UI_DOCUMENT_CACHE_LIMIT) {
        const oldest = uiDocumentCache.keys().next().value
        if (oldest !== undefined) uiDocumentCache.delete(oldest)
      }
    }
    return document
  }).finally(() => {
    if (uiDocumentPending.get(key) === load) uiDocumentPending.delete(key)
  })
  uiDocumentPending.set(key, load)
  return load
}
export async function invokePluginApplication(application: PluginApplication, tool: string, args: Record<string, unknown>, sessionId?: string | null, hostContext?: Record<string, string>): Promise<PluginInvocation> {
  const result = await requestOrThrow<PluginInvocation>({ method: 'POST', path: `${pluginApplicationPath(application.id)}/invoke`, body: { revision: application.revision, tool, args, ...(sessionId ? { sessionId } : {}), ...(hostContext && Object.keys(hostContext).length ? { hostContext } : {}) } })
  if (!result?.plugin || result.plugin.id !== application.id || result.plugin.revision !== application.revision || result.plugin.hash !== application.hash)
    throw new Error('插件运行回执与打开的版本不一致，请重新打开插件。')
  return result
}
export const pluginPath = (id: string): string => `/plugins/${encodeURIComponent(id)}`
export async function grantPluginSessionPermission(
  pluginId: string,
  expectedRevision: number,
  sessionId: string,
  capability: string,
): Promise<void> {
  await requestOrThrow({
    method: 'POST',
    path: `${pluginPath(pluginId)}/permissions/session`,
    body: { sessionId, expectedRevision, capability },
  })
}
export async function setPluginAllowAiAutoInvoke(pluginId: string, allowAiAutoInvoke: boolean): Promise<PluginRecord> {
  const data = await requestOrThrow<{ plugin: PluginRecord }>({
    method: 'PATCH',
    path: pluginPath(pluginId),
    body: { allowAiAutoInvoke },
  })
  return data.plugin
}
export async function installPluginImport(jobId: string, options?: PluginInstallOptions): Promise<PluginRecord> {
  const hasOptions = Boolean(options && Object.values(options).some(v => v !== undefined))
  const data = await requestOrThrow<{ plugin: PluginRecord }>({
    method: 'POST',
    path: `/plugins/imports/${encodeURIComponent(jobId)}/install`,
    ...(hasOptions ? { body: options } : {}),
  })
  return data.plugin
}
export interface PluginExportArchive {
  fileName: string
  base64: string
  sha256: string
  revision: number
}
export async function exportPluginArchiveZip(pluginId: string, revision?: number): Promise<PluginExportArchive> {
  const query = revision ? `?revision=${revision}` : ''
  const data = await requestOrThrow<{ archive: PluginExportArchive }>({
    method: 'GET',
    path: `/plugins/project/exports/${encodeURIComponent(pluginId)}${query}`,
  })
  return data.archive
}
export interface PluginMarketSource {
  id: string
  name: string
  url: string
  enabled: boolean
  allowInsecureLocal?: boolean
}
export interface PluginMarketItem {
  id: string
  name: string
  version: string
  description: string
  author?: string
  homepage?: string
  tags?: string[]
  uiKind?: 'native' | 'webview' | 'tool' | 'none'
  engines?: { aether?: string }
  requestedPermissions?: string[]
  sourceId: string
  sourceName: string
  status: 'not_installed' | 'installed' | 'update_available' | 'incompatible'
  installedVersion?: string
  compatible: boolean
  incompatibilityReason?: string
}
export interface PluginMarketCatalogue {
  items: PluginMarketItem[]
  sources: PluginMarketSource[]
  errors: Array<{ sourceId: string; sourceName: string; message: string }>
  fetchedAt: number
}
export async function listPluginMarketSources(): Promise<PluginMarketSource[]> {
  const data = await requestOrThrow<{ sources: PluginMarketSource[] }>({ method: 'GET', path: '/plugins/market/sources' })
  return data.sources ?? []
}
export async function savePluginMarketSources(sources: PluginMarketSource[]): Promise<PluginMarketSource[]> {
  const data = await requestOrThrow<{ sources: PluginMarketSource[] }>({
    method: 'PUT',
    path: '/plugins/market/sources',
    body: { sources },
  })
  return data.sources ?? []
}
export async function listPluginMarketCatalogue(options: { hostVersion?: string; refresh?: boolean } = {}): Promise<PluginMarketCatalogue> {
  const params = new URLSearchParams()
  if (options.hostVersion) params.set('hostVersion', options.hostVersion)
  if (options.refresh) params.set('refresh', '1')
  const qs = params.toString()
  return await requestOrThrow<PluginMarketCatalogue>({
    method: 'GET',
    path: `/plugins/market/catalogue${qs ? `?${qs}` : ''}`,
  })
}
export async function previewMarketPlugin(input: {
  sourceId: string
  pluginId: string
  hostVersion?: string
  ignoreCompatibility?: boolean
}): Promise<PluginImport> {
  const data = await requestOrThrow<{ import: PluginImport }>({
    method: 'POST',
    path: '/plugins/market/preview',
    body: input,
  })
  return data.import
}
export async function rollbackPluginRevision(
  pluginId: string,
  targetRevision: number,
  expectedRevision?: number,
): Promise<PluginRecord> {
  const data = await requestOrThrow<{ plugin: PluginRecord }>({
    method: 'POST',
    path: `${pluginPath(pluginId)}/rollback`,
    body: { targetRevision, ...(expectedRevision !== undefined ? { expectedRevision } : {}) },
  })
  return data.plugin
}
export interface PluginConnectorSecretStatus {
  pluginId: string
  connectorId: string
  configuredKeys: string[]
  authStatus: 'ready' | 'needs_auth'
}
export async function getPluginConnectorSecretStatus(pluginId: string, connectorId: string): Promise<PluginConnectorSecretStatus> {
  return await requestOrThrow<PluginConnectorSecretStatus>({
    method: 'GET',
    path: `${pluginPath(pluginId)}/connectors/${encodeURIComponent(connectorId)}/secret`,
  })
}
export async function setPluginConnectorSecret(pluginId: string, connectorId: string, secretKey: string, value: string): Promise<PluginConnectorSecretStatus> {
  const data = await requestOrThrow<{ status: PluginConnectorSecretStatus }>({
    method: 'PUT',
    path: `${pluginPath(pluginId)}/connectors/${encodeURIComponent(connectorId)}/secret`,
    body: { secretKey, value },
  })
  return data.status
}
export async function deletePluginConnectorSecret(pluginId: string, connectorId: string, secretKey?: string): Promise<void> {
  const qs = secretKey ? `?secretKey=${encodeURIComponent(secretKey)}` : ''
  await requestOrThrow({
    method: 'DELETE',
    path: `${pluginPath(pluginId)}/connectors/${encodeURIComponent(connectorId)}/secret${qs}`,
  })
}
export interface PluginRuntimeDiagnostics {
  workerPool: {
    activeWorkers: number
    maxWorkers: number
    hitCount: number
    coldStartCount: number
    workers: Array<{ tenantId: string; pluginId: string; revision: number; pid?: number }>
  }
  background: unknown[]
}
export async function getPluginRuntimeDiagnostics(): Promise<PluginRuntimeDiagnostics> {
  return await requestOrThrow<PluginRuntimeDiagnostics>({
    method: 'GET',
    path: '/plugins/runtime/diagnostics',
  })
}
export async function resetPluginDiagnostics(pluginId: string): Promise<void> {
  await requestOrThrow({
    method: 'POST',
    path: `${pluginPath(pluginId)}/diagnostics/reset`,
  })
}
export interface PluginHostStreamEvent {
  id: string
  type: string
  sessionId: string | null
  payload: Record<string, unknown>
  timestamp: number
  sequence: number
}
export function subscribePluginHostEvents(
  options: { sessionId?: string | null; cursor?: number },
  handlers: {
    onEvent: (event: PluginHostStreamEvent) => void
    onUnsupported?: () => void
    onError?: (message: string) => void
  },
): () => void {
  const streamId = `plugin-host-events-${crypto.randomUUID()}`
  const source = getEngineSource()
  const expectedEngine = getExpectedEngine()
  let disposed = false
  const stop = (): void => {
    if (disposed) return
    disposed = true
    eventsOff()
    sourceOff()
    void abortStream(streamId).catch(() => {})
  }
  const eventsOff = onStreamEvent(event => {
    if (disposed || event.streamId !== streamId || source !== getEngineSource()) return
    if (event.type === 'error') {
      if (event.code === 404 || event.code === 405) {
        stop()
        handlers.onUnsupported?.()
        return
      }
      handlers.onError?.(event.message)
      return
    }
    if (event.type !== 'payload' || !event.payload || typeof event.payload !== 'object' || !('hostEvent' in event.payload)) return
    const hostEvent = (event.payload as { hostEvent?: unknown }).hostEvent
    if (!hostEvent || typeof hostEvent !== 'object') return
    const item = hostEvent as Partial<PluginHostStreamEvent>
    if (typeof item.sequence === 'number' && typeof item.type === 'string') {
      handlers.onEvent(item as PluginHostStreamEvent)
    }
  })
  const sourceOff = subscribeEngineSource(stop)
  const params = new URLSearchParams()
  if (options.sessionId) params.set('sessionId', options.sessionId)
  if (typeof options.cursor === 'number' && options.cursor > 0) params.set('cursor', String(options.cursor))
  const qs = params.toString()
  void startStream({
    streamId,
    method: 'GET',
    path: `/plugins/runtime/host-events${qs ? `?${qs}` : ''}`,
    expectedEngine,
    body: null,
  }).then(result => {
    if (!result.ok && !disposed) {
      stop()
      handlers.onUnsupported?.()
    }
  }).catch(() => {
    if (!disposed) {
      stop()
      handlers.onUnsupported?.()
    }
  })
  return stop
}
const settingsChangeListeners = new Set<(event: PluginSettingsChangeEvent) => void>()
export function subscribePluginSettingsChanges(listener: (event: PluginSettingsChangeEvent) => void): () => void {
  settingsChangeListeners.add(listener)
  return () => { settingsChangeListeners.delete(listener) }
}
export function notifyPluginSettingsChanged(event: PluginSettingsChangeEvent): void {
  for (const listener of [...settingsChangeListeners]) {
    try { listener(event) } catch { /* Isolate listener errors */ }
  }
}
export async function getPluginSettings(pluginId: string): Promise<PluginSettingsSnapshot> {
  const data = await requestOrThrow<{ settings: PluginSettingsSnapshot }>({ method: 'GET', path: `${pluginPath(pluginId)}/settings` })
  return data.settings
}
export async function updatePluginSettings(pluginId: string, input: UpdatePluginSettingsInput): Promise<UpdatePluginSettingsResult> {
  const data = await requestOrThrow<{ settings: UpdatePluginSettingsResult }>({ method: 'PUT', path: `${pluginPath(pluginId)}/settings`, body: input })
  return data.settings
}
export async function getDevPluginSettings(devSessionId: string): Promise<PluginSettingsSnapshot> {
  const data = await requestOrThrow<{ settings: PluginSettingsSnapshot }>({ method: 'GET', path: `${pluginDevelopmentPath(devSessionId)}/settings` })
  return data.settings
}
export async function updateDevPluginSettings(devSessionId: string, input: UpdatePluginSettingsInput): Promise<UpdatePluginSettingsResult> {
  const data = await requestOrThrow<{ settings: UpdatePluginSettingsResult }>({ method: 'PUT', path: `${pluginDevelopmentPath(devSessionId)}/settings`, body: input })
  return data.settings
}
export async function listPlugins(): Promise<PluginRecord[]> {
  const data = await requestOrThrow<{ plugins: PluginRecord[] }>({ method: 'GET', path: '/plugins' })
  if (!Array.isArray(data?.plugins)) throw new Error('插件目录格式无效，请检查引擎版本。')
  return data.plugins
}
export async function listPluginTemplates(): Promise<PluginTemplateSummary[]> {
  const data = await requestOrThrow<{ templates: PluginTemplateSummary[] }>({ method: 'GET', path: '/plugins/project/templates' })
  if (!Array.isArray(data?.templates) || !data.templates.length) throw new Error('引擎没有可用的插件模板，请更新引擎后重试。')
  return data.templates
}
export async function getPluginTemplate(id: string): Promise<PluginTemplate> {
  const data = await requestOrThrow<{ template: PluginTemplate }>({ method: 'GET', path: `/plugins/project/templates/${encodeURIComponent(id)}` })
  if (!data?.template?.manifest || !data.template.files || !data.template.protocol) throw new Error('插件模板格式无效，请检查引擎版本。')
  return data.template
}
/** Keep editor JSON as authored; syntax errors remain visible without discarding buffers. */
export function parsePluginDraft(manifest: string, files: Record<string, string>): { manifest: PluginManifest; files: Record<string, string> } {
  const value: unknown = JSON.parse(manifest)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('插件清单必须为 JSON 对象。')
  const item = value as Record<string, unknown>
  if (item.apiVersion !== 1 || item.runtime !== 'node' || typeof item.id !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(item.id) ||
    typeof item.name !== 'string' || !item.name.trim() || typeof item.version !== 'string' || typeof item.description !== 'string' || !Array.isArray(item.tools))
    throw new Error('请检查清单中的标识、名称、版本、用途与工具列表。')
  if (!Object.keys(files).length || Object.entries(files).some(([path, content]) => !path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') || typeof content !== 'string'))
    throw new Error('插件文件必须使用安全的相对路径。')
  return { manifest: value as PluginManifest, files: { ...files } }
}

/** Examples are authored files; malformed/incomplete drafts remain editable. */
export function pluginExampleArgs(files: Record<string, string>, tool: string): string {
  try {
    const value: unknown = JSON.parse(files['examples/cases.json'] ?? '{}')
    if (!value || typeof value !== 'object' || !('cases' in value) || !Array.isArray(value.cases)) return '{}'
    const example = value.cases.find(item => item && typeof item === 'object' && item.tool === tool && item.args && typeof item.args === 'object' && !Array.isArray(item.args))
    return example ? JSON.stringify(example.args, null, 2) : '{}'
  } catch { return '{}' }
}
