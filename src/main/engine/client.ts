/** Main-process HTTP bridge: shared transport identity and strict response envelopes. */
import { createHash } from 'node:crypto'
import { engineHost, type EngineHost } from './host'
import { EngineRpcError, type EngineRpcClient } from './rpc-client'
import type { EngineRpcHttpRequestResult } from '../../shared/engine-rpc'
import { engineIdentityOf, engineTargetError, isAccountRequestPath, isChatSubmission, normalizeEnginePath, remoteRequestError, remoteWorkspacePathError, subagentProtocolHeaders } from './protocol'
import { prepareRemoteChatBody } from './remote-workspace'
import { verifyChatMediaTurnOverrides } from './verify-media-turn-overrides'
import { verifyChatDirectMedia } from './verify-direct-media'
import { responseBytes, verifyChatImageEditBase } from './read-workspace-attachment'
import { managementRequestSignal } from './request-timeout'
import { engineTransportFailure } from './request-error'
import { generateMainImageThumbnail, MAX_THUMBNAIL_OUTPUT_BYTES } from '../image-thumbnail'
import { MAX_FINAL_RESULT_ASSET_BYTES } from '../../shared/final-result'
import { RESULT_IMAGE_UNAVAILABLE_MESSAGE } from '../../shared/ipc'
import type { EngineRequestInput, EngineRequestResult, EngineResultImageInput, EngineUploadInput, ImageThumbnailResult } from '../../shared/ipc'

async function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason
  return await new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) })
  })
}

function buildQuery(query: EngineRequestInput['query']): string {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

function sanitizeRpcQuery(
  query: EngineRequestInput['query']
): Record<string, string | number | boolean> | undefined {
  if (!query) return undefined
  const out: Record<string, string | number | boolean> = {}
  let hasAny = false
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    out[key] = value
    hasAny = true
  }
  return hasAny ? out : undefined
}

const SSE_OR_STREAM_PATH_RE = /(?:^|\/)(?:chat\/stream|events|stream)(?:\/|$)/i

export function isRpcEligibleRequest(
  mode: 'embedded' | 'remote',
  method: string,
  normalizedPath: string,
  headers: Record<string, string>
): boolean {
  if (mode !== 'embedded') return false
  if (SSE_OR_STREAM_PATH_RE.test(normalizedPath)) return false
  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase()
    const lowerVal = value.toLowerCase()
    if (lowerKey === 'accept' && lowerVal.includes('text/event-stream')) return false
    if (lowerKey === 'content-type' && lowerVal.includes('multipart/form-data')) return false
  }
  return Boolean(method)
}

export function canFallbackRpcFailureToHttp(method: string, error: unknown): boolean {
  if (!(error instanceof EngineRpcError)) return false
  if (error.code === 'RPC_ABORTED') return false
  if (error.code === 'RPC_REMOTE_ERROR') {
    // Older engine versions without engine.request (-32601 Method not found) never executed the route.
    return error.rpcCode === -32601
  }
  // Safe to fall back for any method if no bytes were written to the RPC pipe.
  if (!error.sent) return true
  // Once sent over the pipe, only idempotent GET/HEAD may fall back to HTTP on disconnect.
  const upper = method.toUpperCase()
  return (upper === 'GET' || upper === 'HEAD') && error.code === 'RPC_DISCONNECTED'
}

function decodeRpcJsonBody(result: EngineRpcHttpRequestResult): unknown {
  if (result.encoding === 'json') {
    if (typeof result.body === 'string') {
      return JSON.parse(result.body)
    }
    return result.body
  }
  if (result.encoding === 'base64') {
    const decoded = Buffer.from(typeof result.body === 'string' ? result.body : String(result.body ?? ''), 'base64').toString('utf8')
    return JSON.parse(decoded)
  }
  const text = typeof result.body === 'string' ? result.body : String(result.body ?? '')
  return JSON.parse(text)
}

export type EngineRequestHostLike = Pick<
  EngineHost,
  | 'getSnapshot'
  | 'baseUrl'
  | 'requestSignal'
  | 'prepareRequestHeaders'
  | 'ownedAdminAccess'
  | 'remoteWorkspaceRoot'
> & {
  isRpcReady?: () => boolean
  getRpcClient?: () => EngineRpcClient | null
}

export async function executeEngineRequest<T = unknown>(
  host: EngineRequestHostLike,
  input: EngineRequestInput,
  ownedSignal?: AbortSignal
): Promise<EngineRequestResult<T>> {
  let protocolHeaders: Record<string, string>
  try { protocolHeaders = subagentProtocolHeaders(input.subagentProtocol) }
  catch { return { ok: false, code: 400, message: '子 Agent 协议版本无效', data: null } }
  if (isAccountRequestPath(input.path)) return { ok: false, code: 403, message: '请通过账号入口操作认证。', data: null }
  const snapshot = host.getSnapshot()
  // Bind even legacy callers that omitted expectedEngine to the instance that
  // was current when this request entered the main process.  This closes the
  // delayed-request gap while preserving the existing renderer API shape.
  const expectedEngine = input.expectedEngine ?? engineIdentityOf(snapshot)
  // Keep this check local to the transport as a defense in depth: callers
  // must never be able to send a client-local absolute path to a remote
  // workspace endpoint, even if a future route is added to the allowlist.
  if (snapshot.mode === 'remote' && input.method === 'POST' && /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(String((input.body as Record<string, unknown> | undefined)?.path ?? '')) && /\/workspace\/file(?:\/|$)/.test(input.path)) {
    return { ok: false, code: 409, message: '远端工作区请求必须使用相对路径，不能携带本机绝对路径', data: null }
  }
  const unsupported = engineTargetError(snapshot, expectedEngine) ?? remoteRequestError(snapshot.mode, input.method, input.path, input.body) ?? remoteWorkspacePathError(snapshot.mode, input.method, input.path, input.body)
  if (unsupported) return { ok: false, code: 409, message: unsupported, data: null }
  const baseUrl = host.baseUrl
  if (!baseUrl) return { ok: false, code: -1, message: '引擎未就绪', data: null }
  const path = normalizeEnginePath(input.path)
  const url = `${baseUrl}${path}${buildQuery(input.query)}`
  const managementSignal = managementRequestSignal(input, host.requestSignal)
  const signal = ownedSignal ? AbortSignal.any([managementSignal, ownedSignal]) : managementSignal
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...protocolHeaders,
    ...await host.prepareRequestHeaders(baseUrl, input.toolProfile)
  }
  let requestBody = input.body
  try {
    if (input.method === 'POST' && requestBody && typeof requestBody === 'object' && 'importSource' in requestBody &&
      new URL(url).pathname === new URL(`${baseUrl}/api/v1/model-gateways/import`).pathname) {
      const { importSource, ...body } = requestBody
      requestBody = body
      if (importSource === 'codex-toml' && snapshot.mode === 'embedded' && host.ownedAdminAccess()?.token()) {
        headers['X-Aether-Import-Source'] = importSource
      }
    }
    if (isChatSubmission(input.method, url, baseUrl, requestBody)) {
      if (snapshot.mode === 'remote') requestBody = await prepareRemoteChatBody(requestBody, { baseUrl, headers, signal, configuredRoot: host.remoteWorkspaceRoot, target: snapshot })
      requestBody = await verifyChatImageEditBase(requestBody, { baseUrl, headers, signal })
      requestBody = await verifyChatMediaTurnOverrides(requestBody, { baseUrl, headers, signal, assertCurrent: () => {
        const stale = engineTargetError(host.getSnapshot(), expectedEngine)
        if (stale) throw new Error(stale)
      } })
      requestBody = await verifyChatDirectMedia(requestBody, { baseUrl, headers, signal, assertCurrent: () => {
        const stale = engineTargetError(host.getSnapshot(), expectedEngine)
        if (stale) throw new Error(stale)
      } })
    }
  } catch (error) {
    return { ok: false, code: 409, message: error instanceof Error ? error.message : '无法确认聊天请求，消息尚未发送。', data: null }
  }
  // An empty DELETE with application/json is rejected by Fastify before it reaches the route.
  if (requestBody !== undefined) headers['Content-Type'] = 'application/json'
  const transportFailure = (error: unknown): EngineRequestResult<never> =>
    engineTransportFailure(error, signal, input.method, engineTargetError(host.getSnapshot(), expectedEngine))

  let responseStatus = 0
  let responseOk = false
  let payload: unknown
  let handledByRpc = false

  const rpcClient = snapshot.mode === 'embedded' ? (host.getRpcClient?.() ?? null) : null
  if (
    rpcClient &&
    rpcClient.isReady() &&
    isRpcEligibleRequest(snapshot.mode, input.method, path, headers)
  ) {
    try {
      signal.throwIfAborted()
      const rpcResult = await rpcClient.call(
        'engine.request',
        {
          method: input.method,
          path,
          query: sanitizeRpcQuery(input.query),
          headers,
          body: requestBody,
          responseEncoding: 'json'
        },
        { signal, timeoutMs: 0 }
      )
      responseStatus = typeof rpcResult?.status === 'number' ? rpcResult.status : 500
      responseOk = responseStatus >= 200 && responseStatus < 300
      try {
        payload = decodeRpcJsonBody(rpcResult)
      } catch (error) {
        if (signal.aborted || !(error instanceof SyntaxError)) return transportFailure(error)
        return {
          ok: false,
          code: responseOk ? -1 : responseStatus,
          message: `响应不是合法 JSON（HTTP ${responseStatus}）${input.method === 'GET' ? '' : '，操作结果尚未确认，请先检查当前状态。'}`,
          data: null
        }
      }
      handledByRpc = true
    } catch (error) {
      if (!canFallbackRpcFailureToHttp(input.method, error)) {
        return transportFailure(error)
      }
      // Fall through to transparent local HTTP request below.
    }
  }

  if (!handledByRpc) {
    let res: Response
    try {
      signal.throwIfAborted()
      res = await fetch(url, {
        redirect: 'error',
        method: input.method,
        headers,
        body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
        signal
      })
    } catch (error) { return transportFailure(error) }
    responseStatus = res.status
    responseOk = res.ok
    try {
      payload = await res.json()
    } catch (error) {
      // A severed response body is a transport failure, not invalid JSON. For a
      // mutation its outcome remains unknown even after HTTP headers arrived.
      if (signal.aborted || !(error instanceof SyntaxError)) return transportFailure(error)
      return {
        ok: false,
        code: res.ok ? -1 : res.status,
        message: `响应不是合法 JSON（HTTP ${res.status}）${input.method === 'GET' ? '' : '，操作结果尚未确认，请先检查当前状态。'}`,
        data: null
      }
    }
  }

  const staleResponse = engineTargetError(host.getSnapshot(), expectedEngine)
  if (staleResponse) return { ok: false, code: 409, message: staleResponse, data: null }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      code: responseOk ? -1 : responseStatus,
      message: `引擎响应信封无效（HTTP ${responseStatus}）`,
      data: null
    }
  }
  const body = payload as {
    code?: unknown
    message?: unknown
    data?: T
    pagination?: EngineRequestResult<T>['pagination']
    metadata?: EngineRequestResult<T>['metadata']
  }
  if (typeof body.code !== 'number') {
    return {
      ok: false,
      code: responseOk ? -1 : responseStatus,
      message:
        typeof body.message === 'string'
          ? body.message
          : `引擎响应缺少状态码（HTTP ${responseStatus}）`,
      data: null
    }
  }
  return {
    ok: responseOk && (body.code === 200 || body.code === 0),
    code: responseOk ? body.code : responseStatus,
    message: typeof body.message === 'string' ? body.message : responseOk ? '' : `HTTP ${responseStatus}`,
    data: body.data ?? null,
    pagination: body.pagination,
    metadata: body.metadata
  }
}

export async function engineRequest<T = unknown>(
  input: EngineRequestInput,
  ownedSignal?: AbortSignal
): Promise<EngineRequestResult<T>> {
  return executeEngineRequest<T>(engineHost, input, ownedSignal)
}

export async function readResultImage(input: EngineResultImageInput, ownerSignal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (!input?.expectedEngine || ![input.sessionId, input.runId, input.assetId].every(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value)) ||
    typeof input.mimeType !== 'string' || !/^image\/[a-z\d.+-]+$/i.test(input.mimeType) ||
    typeof input.sha256 !== 'string' || !/^(?:sha256:)?[a-f\d]{64}$/i.test(input.sha256) ||
    !Number.isSafeInteger(input.size) || input.size < 0 || input.size > MAX_FINAL_RESULT_ASSET_BYTES) {
    throw new Error('成果图片标识或大小无效')
  }
  const signal = AbortSignal.any([ownerSignal, engineHost.requestSignal, AbortSignal.timeout(30_000)])
  const assertLive = (): void => {
    signal.throwIfAborted()
    const current = engineHost.getSnapshot()
    const changed = engineTargetError(current, input.expectedEngine)
    if (changed || current.phase !== 'ready') throw new Error(changed || '引擎尚未就绪，未读取成果图片')
  }
  assertLive()
  const baseUrl = engineHost.baseUrl
  const path = normalizeEnginePath('/conversation/result-asset')
  if (!baseUrl || remoteRequestError(input.expectedEngine.mode, 'GET', path)) throw new Error('无法连接图片所属引擎')
  const headers = await engineHost.prepareRequestHeaders(baseUrl, 'general')
  assertLive()
  const query = new URLSearchParams({ sessionId: input.sessionId, runId: input.runId, assetId: input.assetId })
  const response = await fetch(`${baseUrl}${path}?${query}`, { headers: { ...headers, Accept: 'application/json' }, signal, redirect: 'error' })
  const encodedSize = Math.ceil(input.size / 3) * 4
  const wire = await responseBytes(response, encodedSize + 128 * 1024, assertLive, '成果图片')
  const payload = JSON.parse(Buffer.from(wire.buffer, wire.byteOffset, wire.byteLength).toString('utf8')) as {
    code?: number
    data?: { content?: unknown; encoding?: unknown; isBinary?: unknown; totalSize?: unknown; mimeType?: unknown; truncated?: unknown; tooLarge?: unknown }
  } | null
  const data = payload?.data
  if ((payload?.code !== 0 && payload?.code !== 200) || !data) throw new Error('成果图片不可用或已撤回')
  const { content } = data
  if (typeof content !== 'string' || typeof data.isBinary !== 'boolean' || data.totalSize !== input.size ||
    data.mimeType !== input.mimeType || data.truncated !== false || data.tooLarge !== false) {
    throw new Error('成果图片不完整或与发布记录不一致')
  }
  let bytes: Buffer
  if (data.encoding === 'base64') {
    const padding = (3 - input.size % 3) % 3
    const end = content.length - padding
    if (content.length !== encodedSize || content.slice(end) !== '='.repeat(padding) || /[^A-Za-z0-9+/]/.test(content.slice(0, end))) throw new Error('成果图片编码无效')
    bytes = Buffer.from(content, 'base64')
  } else if (data.encoding === 'utf8' && !data.isBinary && content.length <= input.size) {
    bytes = Buffer.from(content, 'utf8')
  } else throw new Error('成果图片编码无效')
  if (bytes.length !== input.size || createHash('sha256').update(bytes).digest('hex') !== input.sha256.replace(/^sha256:/i, '').toLowerCase()) {
    throw new Error('成果图片校验失败，请重新加载')
  }
  assertLive()
  return Uint8Array.from(bytes)
}

const THUMBNAIL_RESPONSE_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg'])

function parsePositiveHeaderInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined
  const parsed = Number(value.trim())
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function isLegacyMissingThumbnailRoute(status: number, contentType: string, text: string): boolean {
  if (status === 404) {
    try {
      const parsed = JSON.parse(text) as { code?: unknown } | null
      // Real engine returns structured code 40400 when the asset is revoked or unauthorized.
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.code === 'number') return false
    } catch {
      // Plain text or Fastify default 404 without our numeric business code.
    }
    return true
  }
  if (status === 200 && contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(text) as { code?: unknown } | null
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
      if (typeof parsed.code !== 'number' || parsed.code === 200 || parsed.code === 0) return true
    } catch {
      return true
    }
  }
  return false
}

/**
 * 成果被撤回后读取缩略图会稳定 404，这是预期状态而非故障。
 * IPC 层据此把异常转成返回值，避免 Electron 对每次 reject 打印堆栈。
 */
export function isResultImageUnavailable(error: unknown): error is Error {
  return error instanceof Error && error.message === RESULT_IMAGE_UNAVAILABLE_MESSAGE
}

export async function readResultImageThumbnail(input: EngineResultImageInput, ownerSignal: AbortSignal): Promise<ImageThumbnailResult> {
  if (!input?.expectedEngine || ![input.sessionId, input.runId, input.assetId].every(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value)) ||
    typeof input.mimeType !== 'string' || !/^image\/[a-z\d.+-]+$/i.test(input.mimeType) ||
    typeof input.sha256 !== 'string' || !/^(?:sha256:)?[a-f\d]{64}$/i.test(input.sha256) ||
    !Number.isSafeInteger(input.size) || input.size < 0 || input.size > MAX_FINAL_RESULT_ASSET_BYTES) {
    throw new Error('成果图片标识或大小无效')
  }
  const signal = AbortSignal.any([ownerSignal, engineHost.requestSignal, AbortSignal.timeout(30_000)])
  const assertLive = (): void => {
    signal.throwIfAborted()
    const current = engineHost.getSnapshot()
    const changed = engineTargetError(current, input.expectedEngine)
    if (changed || current.phase !== 'ready') throw new Error(changed || '引擎尚未就绪，未读取缩略图')
  }
  assertLive()
  const baseUrl = engineHost.baseUrl
  const routePath = normalizeEnginePath('/conversation/result-asset/thumbnail')
  if (!baseUrl || remoteRequestError(input.expectedEngine.mode, 'GET', routePath)) throw new Error('无法连接图片所属引擎')
  const headers = await untilAborted(engineHost.prepareRequestHeaders(baseUrl, 'general'), signal)
  assertLive()
  const query = new URLSearchParams({ sessionId: input.sessionId, runId: input.runId, assetId: input.assetId })
  const response = await fetch(`${baseUrl}${routePath}?${query}`, {
    headers: { ...headers, Accept: 'image/webp, image/png, image/jpeg, application/json' },
    signal,
    redirect: 'error'
  })
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (response.ok && THUMBNAIL_RESPONSE_MIMES.has(contentType)) {
    const bytes = await responseBytes(response, MAX_THUMBNAIL_OUTPUT_BYTES, assertLive, '图片缩略图')
    const width = parsePositiveHeaderInt(response.headers.get('x-image-width'))
    const height = parsePositiveHeaderInt(response.headers.get('x-image-height'))
    const thumbWidth = parsePositiveHeaderInt(response.headers.get('x-thumb-width')) ?? width ?? 0
    const thumbHeight = parsePositiveHeaderInt(response.headers.get('x-thumb-height')) ?? height ?? 0
    if (!bytes.byteLength || !width || !height) {
      throw new Error('缩略图响应不完整，请重试')
    }
    assertLive()
    return { bytes, mimeType: contentType, width, height, thumbWidth, thumbHeight }
  }
  const errorText = await response.text().catch(() => '')
  assertLive()
  if (isLegacyMissingThumbnailRoute(response.status, contentType, errorText)) {
    // Compatibility fallback only for legacy engines/mocks that have not implemented
    // the thumbnail route yet. The renderer still receives only a bounded thumbnail.
    const original = await readResultImage(input, ownerSignal)
    assertLive()
    return await generateMainImageThumbnail(Buffer.from(original.buffer, original.byteOffset, original.byteLength), input.mimeType, signal)
  }
  let message = ''
  try {
    const parsed = JSON.parse(errorText) as { message?: unknown } | null
    if (typeof parsed?.message === 'string' && parsed.message.trim()) message = parsed.message.trim()
  } catch { /* ignore */ }
  if (response.status === 404) throw new Error(RESULT_IMAGE_UNAVAILABLE_MESSAGE)
  throw new Error(message || `缩略图加载失败（HTTP ${response.status}）`)
}

/** Multipart bridge used by Skill/knowledge import UIs. */
export async function engineUpload<T = unknown>(input: EngineUploadInput, cancellation?: AbortSignal): Promise<EngineRequestResult<T>> {
  if (isAccountRequestPath(input.path)) return { ok: false, code: 403, message: '请通过账号入口操作认证。', data: null }
  const snapshot = engineHost.getSnapshot()
  const expectedEngine = input.expectedEngine ?? engineIdentityOf(snapshot)
  const unsupported = engineTargetError(snapshot, expectedEngine) ?? remoteRequestError(snapshot.mode, 'POST', input.path)
  if (unsupported) return { ok: false, code: 409, message: unsupported, data: null }
  const baseUrl = engineHost.baseUrl
  if (!baseUrl) return { ok: false, code: -1, message: '引擎未就绪', data: null }
  if (!(input.data instanceof Uint8Array) || (!input.data.byteLength && input.path !== '/attachments')) return { ok: false, code: 400, message: '上传文件为空', data: null }
  if (!input.fileName.trim() || input.fileName.includes('\\') || input.fileName.includes('/')) return { ok: false, code: 400, message: '文件名无效', data: null }
  const path = normalizeEnginePath(input.path)
  const form = new FormData()
  for (const [key, value] of Object.entries(input.fields ?? {})) form.set(key, value)
  form.set('file', new Blob([input.data.buffer instanceof ArrayBuffer ? new Uint8Array(input.data.buffer, input.data.byteOffset, input.data.byteLength) : Uint8Array.from(input.data)], { type: input.type || 'application/octet-stream' }), input.fileName)
  const signal = AbortSignal.any([engineHost.requestSignal, AbortSignal.timeout(120000), ...(cancellation ? [cancellation] : [])])
  let res: Response
  try {
    const headers = await engineHost.prepareRequestHeaders(baseUrl)
    const afterHeaders = engineHost.getSnapshot()
    const changed = engineTargetError(afterHeaders, expectedEngine) ?? remoteRequestError(afterHeaders.mode, 'POST', input.path)
    if (changed) return { ok: false, code: 409, message: changed, data: null }
    res = await fetch(`${afterHeaders.baseUrl}${path}`, { method: 'POST', headers, body: form, signal, redirect: 'error' })
  } catch (err) {
    const aborted = signal.aborted
    return {
      ok: false,
      code: aborted ? 408 : -1,
      message: err instanceof Error ? err.message : '上传请求失败',
      data: null
    }
  }
  let payload: unknown
  try { payload = await res.json() } catch { return { ok: false, code: res.status, message: `响应不是合法 JSON（HTTP ${res.status}）`, data: null } }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, code: res.status, message: '引擎响应信封无效', data: null }
  const body = payload as { code?: unknown; message?: unknown; data?: T; pagination?: EngineRequestResult<T>['pagination']; metadata?: EngineRequestResult<T>['metadata'] }
  const code = typeof body.code === 'number' ? body.code : res.status
  return { ok: res.ok && (code === 200 || code === 0), code, message: typeof body.message === 'string' ? body.message : '', data: body.data ?? null, pagination: body.pagination, metadata: body.metadata }
}
