/**
 * 渲染层引擎客户端
 *
 * 所有引擎访问都经 window.aether（preload 暴露），不直接 fetch localhost：
 *   - 引擎未启用 CORS，渲染进程直连会被拦截
 *   - 主进程统一处理路径归一化与 200-错误码契约
 *   - 远程模式下渲染层代码完全不用改
 */
import type {
  AppSettings,
  EngineFileChange,
  EngineUploadInput,
  EngineRequestInput,
  EngineRequestResult,
  EngineLogEntry,
  EngineResultImageInput,
  EngineWorkspaceImageThumbnailInput,
  EngineSnapshot,
  ImageThumbnailResult,
  RemoteAttachmentInput,
  RemoteAttachmentResult,
  RemoteAuthCredential,
  StreamEvent,
  StreamStartInput,
  StreamStartResult
} from '@shared/ipc'
import type {
  SubagentRun, SubagentRunsPage, SubagentToolsPage, SubagentToolDetailPage, SubagentEventsPage,
  SubagentCapabilities, SubagentDiscoveryPage, SubagentResultPage
} from '@shared/subagent'
import { getExpectedEngine, getEngineSource } from './source'
import { parseSubagentDiscoveryPage } from './subagent-discovery'
import { withSubagentReadPermit, type SubagentReadPriority } from './subagent-refresh'
import { registerStreamOwner } from './stream-owner'
import { parseSubagentResultPage } from './subagent-result'

function bridge(): Window['aether'] {
  const api = window.aether
  if (!api) {
    throw new Error('IPC 桥未就绪：preload 未加载')
  }
  return api
}

// ==================== 引擎生命周期 ====================

export function getSnapshot(): Promise<EngineSnapshot> {
  return bridge().engine.getSnapshot()
}

export function getEngineLogHistory(): Promise<readonly EngineLogEntry[]> {
  return bridge().engine.getLogHistory()
}

export function startEngine(): Promise<EngineSnapshot> {
  return bridge().engine.start()
}

export function stopEngine(): Promise<EngineSnapshot> {
  return bridge().engine.stop()
}

export function restartEngine(): Promise<EngineSnapshot> {
  return bridge().engine.restart()
}

export function onSnapshot(listener: (snapshot: EngineSnapshot) => void): () => void {
  return bridge().engine.onSnapshot(listener)
}

export function onEngineLog(
  listener: (entry: { level: 'info' | 'warn' | 'error'; line: string; ts: number }) => void
): () => void {
  return bridge().engine.onLog(listener)
}

// ==================== 业务请求 ====================

/**
 * 发起引擎请求。
 *
 * 注意：这里**不抛异常**。引擎把业务错误放在 body.code 里，
 * 调用方需要显式判断 ok，避免把「模型未配置」这类可预期错误当成崩溃。
 */
export async function getChange(sessionId: string, id: string): Promise<EngineFileChange> {
  const change = await requestOrThrow<EngineFileChange>({ method: 'GET', path: `/changes/${encodeURIComponent(id)}`, query: { sessionId } })
  if (!change || change.id !== id || change.deferredContent || (change.sessionId && change.sessionId !== sessionId)) throw new Error('文件变更与当前会话不匹配')
  return change
}

export async function getMessageBody(sessionId: string, messageId: string): Promise<import('./chat-history').EngineHistoryRow> {
  const row = await requestOrThrow<import('./chat-history').EngineHistoryRow>({ method: 'GET', path: '/conversation/message-body', query: { sessionId, messageId } })
  if (!row || row.id !== messageId || !['user', 'assistant', 'tool'].includes(row.role ?? '') || row.deferredBody || row.deferredContent || row.content == null) {
    throw new Error('未能取得完整历史正文')
  }
  return row
}

export function request<T = unknown>(input: EngineRequestInput): Promise<EngineRequestResult<T>> {
  return bridge().engine.request<T>({
    ...input,
    // Work is the only mounted desktop surface; callers that need a distinct
    // engine profile must opt in explicitly rather than inheriting a retired
    // application mode.
    toolProfile: input.toolProfile ?? 'general',
    expectedEngine: input.expectedEngine ?? getExpectedEngine()
  })
}

export function readResultImage(input: Omit<EngineResultImageInput, 'expectedEngine'>): Promise<Uint8Array<ArrayBuffer>> {
  return bridge().engine.readResultImage({ ...input, expectedEngine: getExpectedEngine() })
}

export function readResultImageThumbnail(input: Omit<EngineResultImageInput, 'expectedEngine'>): Promise<ImageThumbnailResult> {
  return bridge().engine.readResultImageThumbnail({ ...input, expectedEngine: getExpectedEngine() })
}

export function cancelResultImageThumbnail(requestId: string): Promise<{ cancelled: boolean }> {
  return bridge().engine.cancelResultImageThumbnail(requestId)
}

export function readWorkspaceImageThumbnail(input: Omit<EngineWorkspaceImageThumbnailInput, 'expectedEngine'>): Promise<ImageThumbnailResult> {
  return bridge().engine.readWorkspaceImageThumbnail({
    ...input,
    ...(input.sessionId ? { expectedEngine: getExpectedEngine() } : {})
  })
}

export function cancelWorkspaceImageThumbnail(requestId: string): Promise<{ cancelled: boolean }> {
  return bridge().engine.cancelWorkspaceImageThumbnail(requestId)
}

export function upload<T = unknown>(input: Omit<EngineUploadInput, 'expectedEngine'>): Promise<EngineRequestResult<T>> {
  return bridge().engine.upload<T>({ ...input, expectedEngine: getExpectedEngine() })
}

/** 上传附件到远程引擎当前会话工作区。 */
export function uploadAttachment(input: Omit<RemoteAttachmentInput, 'expectedEngine'>): Promise<RemoteAttachmentResult> {
  return bridge().engine.uploadAttachment({ ...input, expectedEngine: getExpectedEngine() })
}

export function cancelAttachmentUpload(requestId: string): Promise<void> {
  return bridge().engine.cancelAttachmentUpload(requestId)
}

/** 带结构化错误码的引擎请求异常，保持与 Error 的完全向后兼容。 */
export class EngineRequestError extends Error {
  readonly code: number
  readonly errorCode?: string
  readonly details?: Record<string, unknown>
  readonly data: unknown
  constructor(result: Pick<EngineRequestResult<unknown>, 'code' | 'message' | 'data'>) {
    super(result.message || `请求失败（code ${result.code}）`)
    this.name = 'EngineRequestError'
    this.code = result.code
    this.data = result.data
    if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
      const payload = result.data as Record<string, unknown>
      if (typeof payload.errorCode === 'string' && payload.errorCode) this.errorCode = payload.errorCode
      if (payload.details && typeof payload.details === 'object' && !Array.isArray(payload.details)) {
        this.details = payload.details as Record<string, unknown>
      }
    }
  }
}

/** 发起请求并在业务失败时抛错，适合「失败即中断」的调用场景 */
export async function requestOrThrow<T = unknown>(input: EngineRequestInput): Promise<T> {
  const result = await request<T>(input)
  if (!result.ok) throw new EngineRequestError(result)
  return result.data as T
}

/** 单独停止一个正在运行的子代理（不影响主会话与其余并行子代理） */
export function stopSubagent(input: { sessionId: string; toolCallId: string }): Promise<EngineRequestResult<{ sessionId: string; toolCallId: string; cancelled: boolean }>> {
  return request<{ sessionId: string; toolCallId: string; cancelled: boolean }>({
    method: 'POST',
    path: '/subagent/cancel',
    body: input
  })
}

export interface SubagentConnection {
  source: number
  expectedEngine: EngineRequestInput['expectedEngine']
}
type SubagentScope = { parentSessionId?: string; rootSessionId?: string; parentConversationId?: string }
type SubagentPageOptions = { cursor?: string; limit?: number }
let subagentCapabilities: { key: string; promise: Promise<SubagentCapabilities> } | undefined

export function captureSubagentConnection(): SubagentConnection {
  return { source: getEngineSource(), expectedEngine: getExpectedEngine() }
}
export function assertSubagentConnection(connection: SubagentConnection): void {
  if (connection.source !== getEngineSource() || JSON.stringify(connection.expectedEngine) !== JSON.stringify(getExpectedEngine()))
    throw new Error('引擎连接已变化，请在当前会话重试')
}

/** Recovery distinguishes an expired login from a transient connection failure. */
export class SubagentCapabilityError extends Error {
  readonly status: number
  constructor(message: string, readonly code: number) {
    super(message)
    this.name = 'SubagentCapabilityError'
    this.status = code >= 10_000 ? Math.floor(code / 100) : code
  }
}

function subagentSourceKey(connection = captureSubagentConnection()): string {
  return JSON.stringify([connection.source, connection.expectedEngine])
}

/** A capability miss on an older engine is different from an authentication or transport failure. */
export function getSubagentCapabilities(
  connection = captureSubagentConnection(),
  priority: SubagentReadPriority = 'foreground'
): Promise<SubagentCapabilities> {
  assertSubagentConnection(connection)
  const key = subagentSourceKey(connection)
  if (subagentCapabilities?.key === key) return subagentCapabilities.promise
  const operation: { key: string; promise: Promise<SubagentCapabilities> } = { key, promise: Promise.resolve({ protocol: 1, discovery: false }) }
  const promise = (async (): Promise<SubagentCapabilities> => {
    const response = await withSubagentReadPermit(() => {
      assertSubagentConnection(connection)
      return request<unknown>({ method: 'GET', path: '/subagent/capabilities',
        expectedEngine: connection.expectedEngine })
    }, priority)
    assertSubagentConnection(connection)
    if (!response.ok) {
      if ([404, 40400, 501, 50100].includes(response.code)) return { protocol: 1, discovery: false }
      throw new SubagentCapabilityError(response.message || `子代理协议协商失败（code ${response.code}）`, response.code)
    }
    const value = response.data
    if (!record(value) || value.schemaVersion !== 2 || !Array.isArray(value.eventVersions)
      || !value.eventVersions.includes(2) || !Array.isArray(value.views) || !value.views.includes('summary')
      || value.toolPagination !== true || value.eventPagination !== true || value.detailChunks !== true || value.exactWatermarks !== true) {
      throw new Error('子代理能力协议无效')
    }
    const discovery = value.activeDiscovery === true && value.lifecycleChanges === true && value.discoveryProtocol === 1
    if (['activeDiscovery', 'lifecycleChanges'].some(field => value[field] !== undefined && typeof value[field] !== 'boolean') ||
      value.discoveryProtocol !== undefined && (!Number.isSafeInteger(value.discoveryProtocol) || (value.discoveryProtocol as number) < 1))
      throw new Error('子代理发现能力协议无效')
    const fields = ['boundedSnapshotChildren', 'publishedChildRecovery', 'authoritativeChildUsage'] as const
    if (fields.some(field => value[field] !== undefined && value[field] !== false && value[field] !== 0 && value[field] !== 1)) throw new Error('子代理恢复能力协议无效')
    return { protocol: 2, discovery, childRecovery: fields.every(field => value[field] === 1) }
  })().catch((error: unknown) => {
    if (subagentCapabilities === operation) subagentCapabilities = undefined
    throw error
  })
  operation.promise = promise
  subagentCapabilities = operation
  return promise
}

export async function getSubagentProtocol(): Promise<1 | 2> {
  return (await getSubagentCapabilities()).protocol
}

export class SubagentDiscoveryError extends Error {
  readonly status: number
  constructor(message: string, readonly code: number, readonly discoveryRequired = false, readonly reason?: string) {
    super(message)
    this.name = 'SubagentDiscoveryError'
    this.status = code >= 10000 ? Math.floor(code / 100) : code
  }
}

export async function listSubagentDiscovery(scope: { parentSessionId: string; rootSessionId?: string; parentConversationId?: string },
  options: { mode: 'active' | 'changes'; cursor?: string; afterRevision?: number; limit?: number; priority?: SubagentReadPriority },
  connection = captureSubagentConnection()): Promise<SubagentDiscoveryPage> {
  const { priority = 'foreground', ...queryOptions } = options
  const limit = queryOptions.limit ?? 64
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('子代理发现分页预算无效')
  assertSubagentConnection(connection)
  if (!(await getSubagentCapabilities(connection, priority)).discovery) throw new Error('当前引擎不支持活跃子代理发现')
  assertSubagentConnection(connection)
  const response = await withSubagentReadPermit(() => {
    assertSubagentConnection(connection)
    return request<unknown>({ method: 'GET', path: '/subagent/discovery', query: { ...scope, ...queryOptions },
      expectedEngine: connection.expectedEngine, subagentProtocol: 2 })
  }, priority)
  assertSubagentConnection(connection)
  if (!response.ok) {
    const recovery = record(response.data) ? response.data : undefined
    throw new SubagentDiscoveryError(response.message || '子代理发现失败', response.code,
      recovery?.discoveryRequired === true, typeof recovery?.reason === 'string' ? recovery.reason : undefined)
  }
  const page = parseSubagentDiscoveryPage(response.data)
  if (page.includedCount > limit || page.scannedCount > limit) throw new Error('子代理发现响应超过请求分页预算')
  if (page.mode !== options.mode || page.scope.parentSessionId !== scope.parentSessionId ||
    page.scope.rootSessionId !== scope.rootSessionId || page.scope.parentConversationId !== scope.parentConversationId)
    throw new Error('子代理发现响应归属不一致')
  return page
}

async function subagentV2Request() {
  if (await getSubagentProtocol() !== 2) throw new Error('当前引擎不支持子代理分页协议')
  return { subagentProtocol: 2 as const }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function wireRun(value: unknown): value is SubagentRun {
  return record(value) && (value.schemaVersion === 1 || value.schemaVersion === 2)
    && typeof value.runId === 'string'
    && (value.schemaVersion === 1 || value.view === 'summary')
}

/** A legacy array really is the old complete collection; a v2 page never inherits that claim. */
export function parseSubagentRunsPage(value: unknown): SubagentRunsPage {
  if (Array.isArray(value)) {
    if (!value.every((run) => wireRun(run) && run.schemaVersion === 1)) throw new Error('旧版子代理列表协议无效')
    return { schemaVersion: 1, runs: value, listComplete: true, hasMore: false }
  }
  if (!record(value) || value.schemaVersion !== 2 || !Array.isArray(value.runs)
    || !value.runs.every((run) => wireRun(run) && run.schemaVersion === 2)
    || typeof value.hasMore !== 'boolean' || typeof value.listComplete !== 'boolean'
    || (value.listComplete && value.hasMore)
    || (value.hasMore && (typeof value.nextCursor !== 'string' || !value.nextCursor.length || typeof value.revision !== 'string'))
    || (value.nextCursor !== undefined && typeof value.nextCursor !== 'string')
    || (value.revision !== undefined && typeof value.revision !== 'string')) {
    throw new Error('子代理分页协议无效')
  }
  return value as unknown as SubagentRunsPage
}

export async function listSubagentRuns(parentSessionId: string, options: SubagentPageOptions & { priority?: SubagentReadPriority } = {}): Promise<SubagentRunsPage> {
  const { priority = 'foreground', ...pageOptions } = options
  const connection = captureSubagentConnection()
  const protocol = (await getSubagentCapabilities(connection, priority)).protocol
  assertSubagentConnection(connection)
  if (protocol === 1 && (pageOptions.cursor !== undefined || pageOptions.limit !== undefined)) throw new Error('当前引擎不支持子代理分页协议')
  const page = parseSubagentRunsPage(await withSubagentReadPermit(() => {
    assertSubagentConnection(connection)
    return requestOrThrow<unknown>({
    ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}),
    method: 'GET', path: '/subagent/runs', query: { parentSessionId, view: protocol === 2 ? 'summary' : 'legacy', ...pageOptions },
    expectedEngine: connection.expectedEngine
  })
  }, priority))
  assertSubagentConnection(connection)
  if (page.schemaVersion !== protocol) throw new Error('子代理响应与协商协议不一致')
  return page
}

export const listSubagentRunsPage = listSubagentRuns

/** One bounded immutable result page; never caches a complete child answer in the run store. */
export async function getSubagentResultPage(run: SubagentRun, options: {
  offset?: number; limitBytes?: number; connection?: SubagentConnection; priority?: SubagentReadPriority
} = {}): Promise<SubagentResultPage> {
  const { connection = captureSubagentConnection(), offset = 0, limitBytes = 16 * 1024, priority = 'foreground' } = options
  if (!run.parentSessionId || !run.resultRef || !run.resultHash || !Number.isSafeInteger(run.resultBytes)
    || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limitBytes) || limitBytes < 4 || limitBytes > 65536)
    throw new Error('此记录未保存完整结果引用，或读取范围无效')
  assertSubagentConnection(connection)
  const data = await withSubagentReadPermit(() => {
    assertSubagentConnection(connection)
    return requestOrThrow<unknown>({ method: 'GET', path: `/subagent/runs/${encodeURIComponent(run.runId)}/result`,
      query: { parentSessionId: run.parentSessionId, offset, limitBytes },
      expectedEngine: connection.expectedEngine })
  }, priority)
  assertSubagentConnection(connection)
  return parseSubagentResultPage(data, { runId: run.runId, offset, limitBytes, resultRef: run.resultRef,
    resultHash: run.resultHash, totalBytes: run.resultBytes!, kind: run.resultKind })
}

export async function getSubagentRun(runId: string, options: SubagentScope & { atSeq?: number; connection?: SubagentConnection; verify?: () => void; priority?: SubagentReadPriority } = {}): Promise<SubagentRun> {
  const { connection = captureSubagentConnection(), verify, priority = 'foreground', ...query } = options
  assertSubagentConnection(connection)
  const protocol = (await getSubagentCapabilities(connection, priority)).protocol
  assertSubagentConnection(connection)
  verify?.()
  if (protocol === 1 && options.atSeq !== undefined) throw new Error('当前引擎不支持子代理准确水位协议')
  const run = await withSubagentReadPermit(() => {
    assertSubagentConnection(connection)
    verify?.()
    return requestOrThrow<unknown>({ ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}),
    method: 'GET', path: `/subagent/runs/${encodeURIComponent(runId)}`, query: { view: protocol === 2 ? 'summary' : 'legacy', ...query },
    expectedEngine: connection.expectedEngine })
  }, priority)
  assertSubagentConnection(connection)
  if (!wireRun(run) || run.schemaVersion !== protocol || run.runId !== runId || (options.atSeq !== undefined && run.lastSeq !== options.atSeq)
    || (options.parentSessionId && run.parentSessionId !== options.parentSessionId)
    || (options.rootSessionId && run.rootSessionId !== options.rootSessionId)
    || (options.parentConversationId && run.parentConversationId !== options.parentConversationId)) throw new Error('子代理摘要协议无效')
  return run
}

/** Acknowledgement contains the real current state; accepting cancel does not mean it has finished. */
export async function cancelSubagentRun(runId: string, options: SubagentScope & { connection?: SubagentConnection; verify?: () => void } = {}): Promise<SubagentRun> {
  const { connection = captureSubagentConnection(), verify, ...query } = options
  assertSubagentConnection(connection)
  const protocol = (await getSubagentCapabilities(connection)).protocol
  assertSubagentConnection(connection)
  verify?.()
  const run = await requestOrThrow<unknown>({ ...(protocol === 2 ? { subagentProtocol: 2 as const } : {}),
    method: 'POST', path: `/subagent/runs/${encodeURIComponent(runId)}/cancel`, query: { view: protocol === 2 ? 'summary' : 'legacy', ...query }, body: {},
    expectedEngine: connection.expectedEngine })
  assertSubagentConnection(connection)
  if (!wireRun(run) || run.schemaVersion !== protocol || run.runId !== runId || (options.parentSessionId && run.parentSessionId !== options.parentSessionId)
    || (options.rootSessionId && run.rootSessionId !== options.rootSessionId)
    || (options.parentConversationId && run.parentConversationId !== options.parentConversationId)) throw new Error('子代理取消响应协议无效')
  return run
}

/** Pages remain at the caller's published watermark even while the child keeps working. */
export async function listSubagentToolCalls(runId: string, options: SubagentScope & SubagentPageOptions & { atSeq: number }): Promise<SubagentToolsPage> {
  const page = await requestOrThrow<SubagentToolsPage>({
    ...await subagentV2Request(),
    method: 'GET', path: `/subagent/runs/${encodeURIComponent(runId)}/tools`, query: options
  })
  if (!page || page.schemaVersion !== 2 || page.runId !== runId || page.asOfSeq !== options.atSeq
    || !Array.isArray(page.items) || !Number.isSafeInteger(page.totalCount) || page.totalCount < page.items.length
    || typeof page.hasMore !== 'boolean' || (page.hasMore && !page.nextCursor)) throw new Error('子代理工具分页协议无效')
  return page
}

/** Full arguments/output are explicit UTF-8 detail chunks, never the resident activity sample. */
export async function getSubagentToolDetail(runId: string, toolCallId: string,
  options: SubagentScope & { atSeq: number; offset?: number; limitBytes?: number }): Promise<SubagentToolDetailPage> {
  const page = await requestOrThrow<SubagentToolDetailPage>({
    ...await subagentV2Request(),
    method: 'GET', path: `/subagent/runs/${encodeURIComponent(runId)}/tools/${encodeURIComponent(toolCallId)}`, query: options
  })
  const detail = page?.detail
  const chunkBytes = typeof detail?.text === 'string' ? new TextEncoder().encode(detail.text).byteLength : 0
  if (!page || page.schemaVersion !== 2 || page.runId !== runId || page.asOfSeq !== options.atSeq || page.tool?.id !== toolCallId
    || !detail || detail.encoding !== 'json-utf8' || typeof detail.text !== 'string'
    || detail.offset !== (options.offset ?? 0) || !Number.isSafeInteger(detail.totalBytes) || detail.totalBytes < detail.offset
    || chunkBytes > (options.limitBytes ?? 128 * 1024) || detail.offset + chunkBytes > detail.totalBytes
    || typeof detail.hasMore !== 'boolean'
    || (detail.hasMore && (!Number.isSafeInteger(detail.nextOffset) || chunkBytes === 0 || detail.nextOffset !== detail.offset + chunkBytes))
    || (!detail.hasMore && detail.offset + chunkBytes !== detail.totalBytes)) {
    throw new Error('子代理工具详情分页协议无效')
  }
  return page
}

export async function listSubagentEvents(runId: string, options: SubagentScope & { afterSeq?: number; limit?: number } = {}): Promise<SubagentEventsPage> {
  const page = await requestOrThrow<SubagentEventsPage>({
    ...await subagentV2Request(),
    method: 'GET', path: `/subagent/runs/${encodeURIComponent(runId)}/events`, query: { format: 'delta', ...options }
  })
  if (!page || page.schemaVersion !== 2 || page.runId !== runId || !Array.isArray(page.events)
    || !Number.isSafeInteger(page.nextSeq) || page.nextSeq < (options.afterSeq ?? 0)
    || typeof page.hasMore !== 'boolean' || typeof page.checkpointRequired !== 'boolean'
    || page.events.some((event) => (event.schemaVersion !== 1 && event.schemaVersion !== 2) || event.runId !== runId)) {
    throw new Error('子代理增量分页协议无效')
  }
  return page
}

// ==================== MCP 交互与资源/提示查询 ====================

export interface McpElicitationRespondInput {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, unknown>
}

export interface McpElicitationRespondResult {
  requestId?: string
  accepted?: boolean
  action?: 'accept' | 'decline' | 'cancel'
}

export interface McpResourceItem {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

export interface McpPromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface McpPromptItem {
  name: string
  description?: string
  arguments?: McpPromptArgument[]
}

export function respondMcpElicitation(
  requestId: string,
  body: McpElicitationRespondInput
): Promise<EngineRequestResult<McpElicitationRespondResult>> {
  return request<McpElicitationRespondResult>({
    method: 'POST',
    path: `/mcp/elicitations/${encodeURIComponent(requestId)}/respond`,
    body
  })
}

export function listMcpServerResources(
  serverId: string,
  query?: Record<string, string | number | boolean | undefined>
): Promise<EngineRequestResult<{ resources: McpResourceItem[]; count?: number }>> {
  return request<{ resources: McpResourceItem[]; count?: number }>({
    method: 'GET',
    path: `/mcp/servers/${encodeURIComponent(serverId)}/resources`,
    query
  })
}

export function listMcpServerPrompts(
  serverId: string,
  query?: Record<string, string | number | boolean | undefined>
): Promise<EngineRequestResult<{ prompts: McpPromptItem[]; count?: number }>> {
  return request<{ prompts: McpPromptItem[]; count?: number }>({
    method: 'GET',
    path: `/mcp/servers/${encodeURIComponent(serverId)}/prompts`,
    query
  })
}

// ==================== 流式 ====================

export function startStream(input: StreamStartInput): Promise<StreamStartResult> {
  const profile = input.toolProfile ?? 'general'
  const body = input.body
  const sessionId = input.query?.sessionId ?? (body && typeof body === 'object' && 'sessionId' in body && typeof body.sessionId === 'string' ? body.sessionId : '')
  if (sessionId) registerStreamOwner(input.streamId, { source: getEngineSource(), sessionId, profile })
  return bridge().engine.stream.start({
    ...input,
    toolProfile: profile,
    expectedEngine: input.expectedEngine ?? getExpectedEngine()
  })
}

export function abortStream(streamId: string): Promise<{ ok: boolean }> {
  return bridge().engine.stream.abort(streamId)
}

export function acknowledgeStream(streamId: string, ackId: string): Promise<{ ok: boolean }> {
  return bridge().engine.stream.ack(streamId, ackId)
}

export function onStreamEvent(listener: (event: StreamEvent) => void): () => void {
  return bridge().engine.onStreamEvent(listener)
}

// ==================== 设置 ====================

export function getSettings(): Promise<AppSettings> {
  return bridge().settings.get()
}

export function updateSettings(patch: Partial<AppSettings>, remoteToken?: string, remoteAuth?: RemoteAuthCredential | null): Promise<AppSettings> {
  return remoteToken === undefined && remoteAuth === undefined
    ? bridge().settings.update(patch)
    : bridge().settings.saveEngine(patch, remoteToken, remoteAuth)
}
