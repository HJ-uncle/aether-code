/** Main-process HTTP bridge: shared transport identity and strict response envelopes. */
import { createHash } from 'node:crypto'
import { engineHost } from './host'
import { engineIdentityOf, engineTargetError, isAccountRequestPath, isChatSubmission, normalizeEnginePath, remoteRequestError, remoteWorkspacePathError, subagentProtocolHeaders } from './protocol'
import { prepareRemoteChatBody } from './remote-workspace'
import { responseBytes, verifyChatImageEditBase } from './read-workspace-attachment'
import { managementRequestSignal } from './request-timeout'
import { engineTransportFailure } from './request-error'
import { MAX_FINAL_RESULT_ASSET_BYTES } from '../../shared/final-result'
import type { EngineRequestInput, EngineRequestResult, EngineResultImageInput, EngineUploadInput } from '../../shared/ipc'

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

export async function engineRequest<T = unknown>(
  input: EngineRequestInput,
  ownedSignal?: AbortSignal
): Promise<EngineRequestResult<T>> {
  let protocolHeaders: Record<string, string>
  try { protocolHeaders = subagentProtocolHeaders(input.subagentProtocol) }
  catch { return { ok: false, code: 400, message: '子 Agent 协议版本无效', data: null } }
  if (isAccountRequestPath(input.path)) return { ok: false, code: 403, message: '请通过账号入口操作认证。', data: null }
  const snapshot = engineHost.getSnapshot()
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
  const baseUrl = engineHost.baseUrl
  if (!baseUrl) return { ok: false, code: -1, message: '引擎未就绪', data: null }
  const path = normalizeEnginePath(input.path)
  const url = `${baseUrl}${path}${buildQuery(input.query)}`
  const managementSignal = managementRequestSignal(input, engineHost.requestSignal)
  const signal = ownedSignal ? AbortSignal.any([managementSignal, ownedSignal]) : managementSignal
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...protocolHeaders,
    ...await engineHost.prepareRequestHeaders(baseUrl, input.toolProfile)
  }
  let requestBody = input.body
  try {
    if (isChatSubmission(input.method, url, baseUrl, requestBody)) {
      if (snapshot.mode === 'remote') requestBody = await prepareRemoteChatBody(requestBody, { baseUrl, headers, signal, configuredRoot: engineHost.remoteWorkspaceRoot, target: snapshot })
      requestBody = await verifyChatImageEditBase(requestBody, { baseUrl, headers, signal })
    }
  } catch (error) {
    return { ok: false, code: 409, message: error instanceof Error ? error.message : '无法确认聊天请求，消息尚未发送。', data: null }
  }
  // An empty DELETE with application/json is rejected by Fastify before it reaches the route.
  if (requestBody !== undefined) headers['Content-Type'] = 'application/json'
  const transportFailure = (error: unknown): EngineRequestResult<never> =>
    engineTransportFailure(error, signal, input.method, engineTargetError(engineHost.getSnapshot(), expectedEngine))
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
  let payload: unknown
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
  const staleResponse = engineTargetError(engineHost.getSnapshot(), expectedEngine)
  if (staleResponse) return { ok: false, code: 409, message: staleResponse, data: null }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      code: res.ok ? -1 : res.status,
      message: `引擎响应信封无效（HTTP ${res.status}）`,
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
      code: res.ok ? -1 : res.status,
      message:
        typeof body.message === 'string'
          ? body.message
          : `引擎响应缺少状态码（HTTP ${res.status}）`,
      data: null
    }
  }
  return {
    ok: res.ok && (body.code === 200 || body.code === 0),
    code: res.ok ? body.code : res.status,
    message: typeof body.message === 'string' ? body.message : res.ok ? '' : `HTTP ${res.status}`,
    data: body.data ?? null,
    pagination: body.pagination,
    metadata: body.metadata
  }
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

/** Multipart bridge used by Skill/knowledge import UIs. */
export async function engineUpload<T = unknown>(input: EngineUploadInput): Promise<EngineRequestResult<T>> {
  if (isAccountRequestPath(input.path)) return { ok: false, code: 403, message: '请通过账号入口操作认证。', data: null }
  const snapshot = engineHost.getSnapshot()
  const expectedEngine = input.expectedEngine ?? engineIdentityOf(snapshot)
  const unsupported = engineTargetError(snapshot, expectedEngine) ?? remoteRequestError(snapshot.mode, 'POST', input.path)
  if (unsupported) return { ok: false, code: 409, message: unsupported, data: null }
  const baseUrl = engineHost.baseUrl
  if (!baseUrl) return { ok: false, code: -1, message: '引擎未就绪', data: null }
  if (!(input.data instanceof Uint8Array) || input.data.byteLength === 0) return { ok: false, code: 400, message: '上传文件为空', data: null }
  if (!input.fileName.trim() || input.fileName.includes('\\') || input.fileName.includes('/')) return { ok: false, code: 400, message: '文件名无效', data: null }
  const path = normalizeEnginePath(input.path)
  const form = new FormData()
  for (const [key, value] of Object.entries(input.fields ?? {})) form.set(key, value)
  form.set('file', new Blob([Uint8Array.from(input.data)], { type: input.type || 'application/octet-stream' }), input.fileName)
  const signal = AbortSignal.any([engineHost.requestSignal, AbortSignal.timeout(120000)])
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
