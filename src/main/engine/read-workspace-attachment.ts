import * as fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, posix, relative, sep, win32 } from 'node:path'
import { imageEditBaseForChat, imageFeatureUnavailable, INVALID_IMAGE_EDIT_BASE, isImageReferenceMime, requireImageEditBaseAttachment } from '../../shared/model-kind'
import type { EngineWorkspaceAttachmentInput, EngineWorkspaceImageThumbnailInput, ImageThumbnailResult } from '../../shared/ipc'
import { hasEncodedPathTraversal } from '../../shared/path-safety'
import { assertAllowed, MAX_BINARY_BYTES } from '../fs/file-service'
import { generateMainImageThumbnail, MAX_THUMBNAIL_OUTPUT_BYTES, readLocalFileThumbnail, thumbnailMimeForPath } from '../image-thumbnail'
import { engineHost } from './host'
import { engineIdentityOf, engineTargetError, normalizeEnginePath, remoteRequestError } from './protocol'
import { validateRemoteWorkspaceRoot } from './remote-workspace'

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_BINDING_BYTES = 4 * 1024 * 1024

function relativeAttachmentPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 ||
      /[\u0000-\u001f\u007f:]/.test(value) || /^(?:\/|\\)/.test(value) || hasEncodedPathTraversal(value))
    throw new Error('资料路径无效')
  const normalized = value.replace(/\\/g, '/')
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('资料路径必须属于原工作区')
  return normalized
}

function sameRoot(left: string, right: string): boolean {
  const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const a = normalize(left), b = normalize(right)
  return /^(?:[a-z]:\/|\/\/)/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b
}

function sessionAttachmentPath(root: string, candidate: string): string {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalized = candidate.replace(/\\/g, '/')
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(normalizedRoot)
  const rootForCompare = windows ? normalizedRoot.toLowerCase() : normalizedRoot
  const candidateForCompare = windows ? normalized.toLowerCase() : normalized
  if (candidateForCompare.startsWith(`${rootForCompare}/`)) return normalized.slice(normalizedRoot.length + 1)
  if (/^(?:[A-Za-z]:|\/)/.test(normalized)) throw new Error('资料不属于原工作区')
  return candidate
}

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(value => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason); else resolve(value)
    }, error => { signal.removeEventListener('abort', abort); reject(error) })
    if (signal.aborted) abort()
  })
}

export async function responseBytes(response: Response, maximum: number, assertLive: () => void, resource = '原始资料'): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`无法读取${resource}（HTTP ${response.status}）`)
  }
  const length = response.headers.get('content-length')
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  const declared = (!encoding || encoding === 'identity') && length !== null && /^\d+$/.test(length) ? Number(length) : undefined
  if (declared !== undefined && (!Number.isSafeInteger(declared) || declared > maximum)) {
    await response.body.cancel()
    throw new Error(`${resource}超过读取容量限制`)
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const part = await reader.read()
      assertLive()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > maximum) throw new Error(`${resource}超过读取容量限制`)
      chunks.push(part.value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  if (declared !== undefined && declared !== bytes) throw new Error(`${resource}传输不完整`)
  const result = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

/** Preserve raw bytes for draft migration; preview reads decode/truncate text.
 * Never grant paths or rebind a session as a side effect of this read. */
export async function readWorkspaceAttachment(input: EngineWorkspaceAttachmentInput, callerSignal?: AbortSignal): Promise<Uint8Array> {
  if (!input || typeof input !== 'object') throw new Error('资料读取请求无效')
  const imagePreview = input.purpose === 'image-preview'
  const localPreview = imagePreview && input.sessionId === undefined
  if (!localPreview && (typeof input.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.sessionId)))
    throw new Error('资料所属会话无效')
  const path = relativeAttachmentPath(input.path)
  if (input.workspaceRoot !== undefined && (typeof input.workspaceRoot !== 'string' || !input.workspaceRoot.trim())) throw new Error('资料工作区无效')
  if (input.bindingEpoch !== undefined && (typeof input.bindingEpoch !== 'string' || !input.bindingEpoch.trim() || input.bindingEpoch.length > 512))
    throw new Error('资料工作区版本无效')
  const snapshot = engineHost.getSnapshot(), expected = input.expectedEngine ?? engineIdentityOf(snapshot)
  if (localPreview && (snapshot.mode !== 'embedded' || !input.workspaceRoot || input.bindingEpoch !== undefined)) throw new Error('图片没有关联本地项目')
  const maximum = imagePreview ? MAX_BINARY_BYTES : MAX_ATTACHMENT_BYTES
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(localPreview ? [] : [engineHost.requestSignal]), ...(callerSignal ? [callerSignal] : [])])
  const assertLive = (): void => {
    signal.throwIfAborted()
    const current = engineHost.getSnapshot()
    const changed = engineTargetError(current, expected)
    if (changed || (!localPreview && current.phase !== 'ready')) throw new Error(changed || '引擎尚未就绪，未读取资料')
  }
  assertLive()
  // An embedded session can own a private scratch root. Only an unbound preview or an explicit draft migration reads the local project.
  if (snapshot.mode === 'embedded' && input.workspaceRoot !== undefined && (!imagePreview || localPreview)) {
    if (!isAbsolute(input.workspaceRoot)) throw new Error('本地工作区必须是绝对目录')
    const root = await fs.realpath(assertAllowed(input.workspaceRoot))
    const candidate = join(root, path), safe = await fs.realpath(assertAllowed(candidate))
    const contained = relative(root, safe)
    if (!contained || contained === '..' || contained.startsWith(`..${sep}`) || isAbsolute(contained)) throw new Error('资料不属于原工作区')
    assertLive()
    const handle = await fs.open(safe, 'r')
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.size > maximum) throw new Error(`资料必须是至多 ${maximum / 1024 / 1024} MiB 的普通文件`)
      const bytes = Buffer.alloc(before.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        assertLive()
        const read = await untilAborted(handle.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset), signal)
        if (!read.bytesRead) break
        offset += read.bytesRead
      }
      const after = await handle.stat(), current = await fs.stat(safe)
      const real = await fs.realpath(assertAllowed(candidate))
      assertLive()
      if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
          current.dev !== before.dev || current.ino !== before.ino || !sameRoot(real, safe)) throw new Error('资料在读取时已变化，请重试')
      return Uint8Array.from(bytes.subarray(0, offset))
    } finally { await handle.close() }
  }
  if (!input.sessionId) throw new Error('资料所属会话无效')
  const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
  assertLive()
  const result = await readBoundAttachment({ ...input, sessionId: input.sessionId, path }, { baseUrl: snapshot.baseUrl, headers, signal }, assertLive)
  return result.bytes
}

const WORKSPACE_THUMB_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg'])

function parseHeaderPositiveInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined
  const parsed = Number(value.trim())
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function isLegacyMissingWorkspaceThumbRoute(status: number, contentType: string, text: string): boolean {
  if (status === 404) {
    try {
      const parsed = JSON.parse(text) as { code?: unknown } | null
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.code === 'number') return false
    } catch { /* plain text 404 */ }
    return true
  }
  if (status === 200 && contentType.includes('application/json')) {
    // Real thumbnail routes return binary image bytes on HTTP 200, never JSON.
    // A 200 JSON envelope with code 200/0 or without an error code indicates a fallback route on an older host/mock.
    try {
      const parsed = JSON.parse(text) as { code?: unknown } | null
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
      if (typeof parsed.code !== 'number' || parsed.code === 200 || parsed.code === 0) return true
    } catch { return true }
  }
  return false
}

/** Read a bounded thumbnail for a local or session-scoped workspace image attachment. */
export async function readWorkspaceImageThumbnail(
  input: EngineWorkspaceImageThumbnailInput,
  callerSignal?: AbortSignal
): Promise<ImageThumbnailResult> {
  if (!input || typeof input !== 'object' || typeof input.path !== 'string' || !input.path.trim()) {
    throw new Error('图片路径无效')
  }
  const signal = AbortSignal.any([
    engineHost.requestSignal,
    AbortSignal.timeout(30_000),
    ...(callerSignal ? [callerSignal] : [])
  ])

  // Pure local file read (no sessionId): resolve inside allowed local roots and cache under userData.
  if (!input.sessionId) {
    signal.throwIfAborted()
    const target = isAbsolute(input.path)
      ? input.path
      : input.workspaceRoot && isAbsolute(input.workspaceRoot)
        ? join(input.workspaceRoot, relativeAttachmentPath(input.path))
        : ''
    if (!target) throw new Error('图片路径无法解析')
    const canonical = await fs.realpath(assertAllowed(target))
    if (input.workspaceRoot && isAbsolute(input.workspaceRoot)) {
      const root = await fs.realpath(assertAllowed(input.workspaceRoot))
      const rel = relative(root, canonical)
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('资料不属于原工作区')
      }
    }
    return await readLocalFileThumbnail(canonical, signal)
  }

  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(input.sessionId)) {
    throw new Error('资料所属会话无效')
  }
  const snapshot = engineHost.getSnapshot()
  const expected = input.expectedEngine ?? engineIdentityOf(snapshot)
  const assertLive = (): void => {
    signal.throwIfAborted()
    const current = engineHost.getSnapshot()
    const changed = engineTargetError(current, expected)
    if (changed || current.phase !== 'ready') throw new Error(changed || '引擎尚未就绪，未读取缩略图')
  }
  assertLive()

  const baseUrl = engineHost.baseUrl
  const routePath = normalizeEnginePath('/workspace/file/thumbnail')
  if (!baseUrl || remoteRequestError(expected.mode, 'GET', routePath)) {
    throw new Error('无法连接图片所属引擎')
  }

  const headers = await untilAborted(engineHost.prepareRequestHeaders(baseUrl, 'general'), signal)
  assertLive()
  const context: AttachmentReadContext = { baseUrl, headers, signal }
  const boundInput = { ...input, sessionId: input.sessionId }
  const { result } = await withBoundAttachment(boundInput, context, assertLive, async query => {
    const response = await fetch(`${baseUrl}${routePath}?${query}`, {
      headers: { ...headers, Accept: 'image/webp, image/png, image/jpeg, application/json' },
      signal,
      redirect: 'error'
    })
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (response.ok && WORKSPACE_THUMB_MIMES.has(contentType)) {
      const bytes = await responseBytes(response, MAX_THUMBNAIL_OUTPUT_BYTES, assertLive, '图片缩略图')
      const width = parseHeaderPositiveInt(response.headers.get('x-image-width'))
      const height = parseHeaderPositiveInt(response.headers.get('x-image-height'))
      const thumbWidth = parseHeaderPositiveInt(response.headers.get('x-thumb-width')) ?? width ?? 0
      const thumbHeight = parseHeaderPositiveInt(response.headers.get('x-thumb-height')) ?? height ?? 0
      if (!bytes.byteLength || !width || !height) throw new Error('缩略图响应不完整，请重试')
      assertLive()
      return { bytes, mimeType: contentType, width, height, thumbWidth, thumbHeight }
    }

    const errorText = await response.text().catch(() => '')
    assertLive()
    if (isLegacyMissingWorkspaceThumbRoute(response.status, contentType, errorText)) {
      // Only an absent thumbnail route may reuse the guarded original-image read.
      const mimeType = thumbnailMimeForPath(query.get('path')!)
      if (!mimeType) throw new Error('此图片格式暂不支持生成缩略图，可选择查看原图')
      const legacy = await fetch(`${baseUrl}/api/v1/workspace/file/content?${query}`, {
        headers: { ...headers, Accept: 'application/json' },
        signal,
        redirect: 'error'
      })
      const bytes = await readLegacyImageContent(legacy, query, assertLive)
      return await generateMainImageThumbnail(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), mimeType, signal)
    }

    let message = ''
    try {
      const parsed = JSON.parse(errorText) as { message?: unknown } | null
      if (typeof parsed?.message === 'string' && parsed.message.trim()) message = parsed.message.trim()
    } catch { /* The HTTP status below still reports non-JSON engine failures. */ }
    if (response.status === 404) throw new Error('图片附件不可用')
    throw new Error(message || `缩略图加载失败（HTTP ${response.status}）`)
  })
  return result
}

interface AttachmentReadContext { baseUrl: string; headers: Record<string, string>; signal: AbortSignal; fetch?: typeof fetch }

const DOWNLOAD_ROUTE = '/api/v1/workspace/file/download'

async function readLegacyImageContent(response: Response, query: URLSearchParams, assertLive: () => void): Promise<Uint8Array> {
  const wire = await responseBytes(response, 4 * Math.ceil(MAX_BINARY_BYTES / 3) + 128 * 1024, assertLive, '工作区图片')
  const result = JSON.parse(new TextDecoder().decode(wire)) as { code?: number; data?: { root?: string; bindingEpoch?: string;
    isBinary?: boolean; encoding?: string; content?: string; totalSize?: number; tooLarge?: boolean; truncated?: boolean } }
  const file = result?.data
  if ((result?.code !== 0 && result?.code !== 200) || !file || typeof file.content !== 'string' || file.tooLarge || file.truncated ||
      typeof file.totalSize !== 'number' || !Number.isSafeInteger(file.totalSize) || file.totalSize <= 0 || file.totalSize > MAX_BINARY_BYTES ||
      (file.root !== undefined && !sameRoot(file.root, query.get('expectedRoot')!)) ||
      (file.bindingEpoch !== undefined && file.bindingEpoch !== query.get('bindingEpoch'))) throw new Error('工作区图片响应无效或已变化')
  const binary = file.isBinary === true || file.encoding === 'base64'
  if (binary ? file.content.length !== 4 * Math.ceil(file.totalSize / 3) : file.isBinary !== false || !/\.svg$/i.test(query.get('path')!)) throw new Error('工作区图片内容不完整')
  const bytes = Buffer.from(file.content, binary ? 'base64' : 'utf8')
  if (bytes.byteLength !== file.totalSize) throw new Error('工作区图片长度不符')
  assertLive()
  return bytes
}

async function readImageDownload(response: Response, query: URLSearchParams, { baseUrl, headers, signal, fetch: send = fetch }: AttachmentReadContext,
  assertLive: () => void): Promise<Uint8Array> {
  if (response.status !== 404) {
    if (response.ok && response.headers.get('content-type')?.toLowerCase().includes('json')) {
      await response.body?.cancel()
      throw new Error('工作区未返回图片原件')
    }
    return responseBytes(response, MAX_BINARY_BYTES, assertLive, '工作区图片')
  }

  // Fastify names the unregistered method and route; a file 404 must never retry through another endpoint.
  const missing = '无法读取工作区图片（HTTP 404）'
  if (!response.body) throw new Error(missing)
  const text = new TextDecoder().decode(await responseBytes(new Response(response.body, { headers: response.headers }), 64 * 1024, assertLive, '工作区图片')).trim()
  if (text === 'File not found') throw new Error('工作区图片文件不存在')
  let detail: { statusCode?: number; code?: number; error?: string; message?: string } | null
  try { detail = JSON.parse(text) } catch { throw new Error(missing) }
  if (detail?.code === 40400 && detail.message === 'File not found') throw new Error('工作区图片文件不存在')
  if (!detail || detail.statusCode !== 404 || detail.error !== 'Not Found' || detail.code !== undefined ||
      ![`Route GET:${DOWNLOAD_ROUTE} not found`, `Route GET:${DOWNLOAD_ROUTE}?${query} not found`].includes(detail.message ?? '')) throw new Error(missing)

  assertLive()
  const legacy = await send(`${baseUrl}/api/v1/workspace/file/content?${query}`, { headers: { ...headers, Accept: 'application/json' }, signal, redirect: 'error' })
  return readLegacyImageContent(legacy, query, assertLive)
}

async function withBoundAttachment<T>(
  input: Pick<EngineWorkspaceAttachmentInput, 'path' | 'workspaceRoot' | 'bindingEpoch'> & { sessionId: string },
  { baseUrl, headers, signal, fetch: send = fetch }: AttachmentReadContext,
  assertLive: () => void,
  read: (query: URLSearchParams) => Promise<T>,
  resolvePath: (root: string, path: string) => string = sessionAttachmentPath
): Promise<{ result: T; binding: { root: string; epoch: string } }> {
  const requiredRoot = input.workspaceRoot === undefined ? undefined : validateRemoteWorkspaceRoot(input.workspaceRoot)
  const binding = async (): Promise<{ root: string; epoch: string }> => {
    const query = new URLSearchParams({ sessionId: input.sessionId, path: '.' })
    const response = await send(`${baseUrl}/api/v1/workspace/directory?${query}`, { headers, signal, redirect: 'error' })
    const result = JSON.parse(new TextDecoder().decode(await responseBytes(response, MAX_BINDING_BYTES, assertLive))) as {
      code?: number; data?: { root?: unknown; bindingEpoch?: unknown }
    }
    assertLive()
    if ((result.code !== 0 && result.code !== 200) || typeof result.data?.root !== 'string' ||
        typeof result.data.bindingEpoch !== 'string' || !result.data.bindingEpoch.trim()) throw new Error('引擎未返回有效的资料工作区版本')
    const root = validateRemoteWorkspaceRoot(result.data.root)
    if (!root || requiredRoot && !sameRoot(root, requiredRoot) || input.bindingEpoch && input.bindingEpoch !== result.data.bindingEpoch)
      throw new Error('资料工作区已变化，请重新选择目录')
    return { root, epoch: result.data.bindingEpoch }
  }
  const before = await binding()
  const path = relativeAttachmentPath(resolvePath(before.root, input.path))
  const query = new URLSearchParams({ sessionId: input.sessionId, path, expectedRoot: before.root, bindingEpoch: before.epoch })
  const result = await read(query)
  const after = await binding()
  assertLive()
  if (!sameRoot(before.root, after.root) || before.epoch !== after.epoch) throw new Error('资料工作区在读取时已变化，原草稿保持不变')
  return { result, binding: before }
}

async function readBoundAttachment(input: Pick<EngineWorkspaceAttachmentInput, 'path' | 'workspaceRoot' | 'bindingEpoch'> & { sessionId: string; purpose?: EngineWorkspaceAttachmentInput['purpose'] },
  context: AttachmentReadContext, assertLive: () => void, resolvePath: (root: string, path: string) => string = sessionAttachmentPath) {
  const { baseUrl, headers, signal } = context
  const send = context.fetch ?? fetch
  const { result: bytes, binding } = await withBoundAttachment(input, context, assertLive, async query => {
    const response = await send(`${baseUrl}${DOWNLOAD_ROUTE}?${query}`, { headers, signal, redirect: 'error' })
    return input.purpose === 'image-preview'
      ? await readImageDownload(response, query, context, assertLive)
      : await responseBytes(response, MAX_ATTACHMENT_BYTES, assertLive)
  }, resolvePath)
  return { bytes, binding }
}

export function verifyChatImageEditBase(body: Record<string, unknown>, context: AttachmentReadContext): Promise<Record<string, unknown>>
export function verifyChatImageEditBase(body: unknown, context: AttachmentReadContext): Promise<unknown>
export async function verifyChatImageEditBase(body: unknown, context: AttachmentReadContext): Promise<unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body
  const input = body as Record<string, unknown>
  const base = imageEditBaseForChat(input)
  if (!base) return body
  const file = requireImageEditBaseAttachment(base, input.attachments as readonly unknown[])
  if (typeof input.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.sessionId) ||
      typeof file.name !== 'string' || !isImageReferenceMime(file.type) || typeof file.size !== 'number' ||
      !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) throw new Error(INVALID_IMAGE_EDIT_BASE)
  const epoch = input.workspaceBindingEpoch
  const workspaceRoot = input.workspaceRoot === undefined ? undefined : validateRemoteWorkspaceRoot(input.workspaceRoot)
  if ((workspaceRoot !== undefined || epoch !== undefined) && (!workspaceRoot || typeof epoch !== 'string' || !epoch.trim() || epoch.length > 512))
    throw new Error('底图所属工作区版本无效，消息尚未发送。')
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(30_000)])
  const headers = { ...context.headers, Accept: 'application/json' }
  const send = context.fetch ?? fetch
  signal.throwIfAborted()
  const response = await send(`${context.baseUrl}/api/v1/model-gateways/capabilities`, { headers, signal, redirect: 'error' })
  if ([404, 405, 501].includes(response.status)) {
    await response.body?.cancel()
    throw new Error(imageFeatureUnavailable.imageEditBase)
  }
  const capability = JSON.parse(new TextDecoder().decode(await responseBytes(response, MAX_BINDING_BYTES, () => signal.throwIfAborted()))) as {
    code?: number; data?: { imageEditBase?: unknown }
  } | null
  if ((capability?.code !== 200 && capability?.code !== 0) || capability?.data?.imageEditBase !== true)
    throw new Error(imageFeatureUnavailable.imageEditBase)
  const { bytes, binding } = await readBoundAttachment({ sessionId: input.sessionId, path: file.name, workspaceRoot,
    bindingEpoch: typeof epoch === 'string' ? epoch : undefined }, { ...context, headers, signal }, () => signal.throwIfAborted(), (root, name) => {
    const primary = Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : undefined
    if (primary !== undefined && (typeof primary !== 'string' || !sameRoot(root, primary)))
      throw new Error('底图所属工作区已变化，消息尚未发送。')
    if (hasEncodedPathTraversal(name) || name.split(/[\\/]/).some(part => part === '..' || part === '.')) throw new Error(INVALID_IMAGE_EDIT_BASE)
    const dialect = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(root) ? win32 : posix
    return dialect.isAbsolute(name) ? dialect.relative(root, name) : name
  })
  if (bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== base.sha256) throw new Error(INVALID_IMAGE_EDIT_BASE)
  return { ...input, workspaceRoot: binding.root, workspaceBindingEpoch: binding.epoch }
}
