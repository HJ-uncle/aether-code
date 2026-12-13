import { dialog, protocol, type BrowserWindow, type WebContents } from 'electron'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createWriteStream, linkSync, lstatSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import '../protocol-schemes'
import type {
  EngineFileSaveResult,
  EngineMediaAuthorizeInput,
  EngineMediaAuthorizeResult,
  EngineMediaSaveInput
} from '../../shared/ipc'
import { engineHost } from './host'
import { engineTargetError, type EngineIdentity } from './protocol'

export const MEDIA_STREAM_SCHEME = 'aether-media'
const MAX_MEDIA_SAVE_BYTES = 512 * 1024 * 1024
const MAX_GRANTS_PER_OWNER = 256
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,160}$/

interface MediaGrant {
  token: string
  ownerId: number
  sessionId: string
  assetId: string
  expectedEngine: EngineIdentity
}

const grants = new Map<string, MediaGrant>()
const owners = new Map<number, WebContents>()
const saves = new Set<number>()
let protocolRegistered = false

function releaseOwnerGrants(ownerId: number, destroyed = false): void {
  for (const [token, grant] of grants) {
    if (grant.ownerId === ownerId) grants.delete(token)
  }
  if (destroyed) owners.delete(ownerId)
}

function trackOwner(owner: WebContents): void {
  if (owners.has(owner.id)) return
  const ownerId = owner.id
  owners.set(ownerId, owner)
  owner.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) releaseOwnerGrants(ownerId, false)
  })
  owner.on('render-process-gone', () => releaseOwnerGrants(ownerId, false))
  owner.once('destroyed', () => releaseOwnerGrants(ownerId, true))
}

function sanitizeFileName(raw: string | undefined, fallback: string): string {
  const base = basename((raw || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim()
  if (!base || base === '.' || base === '..') return fallback
  return base.slice(0, 180)
}

function destinationVersion(destination: string): string {
  try {
    const stat = lstatSync(destination, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('另存位置必须是普通文件')
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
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

/** Issue a window- and engine-bound playback URL backed by HTTP Range streaming. */
export function authorizeMediaAsset(input: EngineMediaAuthorizeInput, owner: BrowserWindow): EngineMediaAuthorizeResult {
  if (!input || typeof input !== 'object' || !input.expectedEngine ||
      typeof input.sessionId !== 'string' || !ID_PATTERN.test(input.sessionId) ||
      typeof input.assetId !== 'string' || !ID_PATTERN.test(input.assetId)) {
    throw new Error('媒体播放授权参数无效')
  }
  const snapshot = engineHost.getSnapshot()
  const changed = engineTargetError(snapshot, input.expectedEngine)
  if (changed || snapshot.phase !== 'ready') throw new Error(changed || '引擎未就绪，无法播放媒体')

  const wc = owner.webContents
  trackOwner(wc)

  // Reuse an existing grant for the same window + engine + session + asset to keep <video> stable.
  for (const existing of grants.values()) {
    if (
      existing.ownerId === wc.id &&
      existing.sessionId === input.sessionId &&
      existing.assetId === input.assetId &&
      !engineTargetError(snapshot, existing.expectedEngine)
    ) {
      return { url: `${MEDIA_STREAM_SCHEME}://asset/${existing.token}` }
    }
  }

  // Bound per-window grant table size by evicting oldest entry for this owner.
  const ownerTokens = [...grants.values()].filter(g => g.ownerId === wc.id).map(g => g.token)
  while (ownerTokens.length >= MAX_GRANTS_PER_OWNER) {
    const oldest = ownerTokens.shift()
    if (oldest) grants.delete(oldest)
  }

  const token = randomBytes(24).toString('hex')
  grants.set(token, {
    token,
    ownerId: wc.id,
    sessionId: input.sessionId,
    assetId: input.assetId,
    expectedEngine: {
      mode: snapshot.mode,
      baseUrl: snapshot.baseUrl,
      instanceId: snapshot.instanceId,
      accountId: snapshot.accountId ?? null
    }
  })
  return { url: `${MEDIA_STREAM_SCHEME}://asset/${token}` }
}

/** Register the streaming aether-media:// protocol handler once after app.whenReady(). */
export function registerMediaStreamProtocol(): void {
  if (protocolRegistered) return
  protocolRegistered = true
  protocol.handle(MEDIA_STREAM_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 })
    }
    let token = ''
    try {
      const parsed = new URL(request.url)
      if (parsed.hostname !== 'asset') return new Response('Not Found', { status: 404 })
      token = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? ''
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    const grant = grants.get(token)
    if (!grant) return new Response('Not Found', { status: 404 })
    const owner = owners.get(grant.ownerId)
    if (!owner || owner.isDestroyed()) {
      grants.delete(token)
      return new Response('Forbidden', { status: 403 })
    }

    const snapshot = engineHost.getSnapshot()
    if (snapshot.phase !== 'ready' || engineTargetError(snapshot, grant.expectedEngine)) {
      return new Response('Engine context changed', { status: 403 })
    }

    try {
      const headers = await engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general')
      const afterHeaders = engineHost.getSnapshot()
      if (afterHeaders.phase !== 'ready' || engineTargetError(afterHeaders, grant.expectedEngine)) {
        return new Response('Engine context changed', { status: 403 })
      }
      const range = request.headers.get('range')
      if (range) headers['Range'] = range
      const upstreamUrl = `${afterHeaders.baseUrl}/api/v1/media/assets/${encodeURIComponent(grant.assetId)}/stream?sessionId=${encodeURIComponent(grant.sessionId)}`
      const upstreamSignal = request.signal
        ? AbortSignal.any([engineHost.requestSignal, request.signal])
        : engineHost.requestSignal
      const upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        redirect: 'error',
        signal: upstreamSignal
      })
      const responseHeaders = new Headers()
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'x-content-sha256']) {
        const value = upstream.headers.get(name)
        if (value) responseHeaders.set(name, value)
      }
      responseHeaders.set('cache-control', 'private, no-store')
      responseHeaders.set('x-content-type-options', 'nosniff')
      // The unguessable, window-bound grant remains the access check. Anonymous
      // CORS lets the player inspect decoded frames without disabling web security.
      responseHeaders.set('access-control-allow-origin', '*')
      responseHeaders.set('access-control-expose-headers', 'content-range, accept-ranges, etag, x-content-sha256')
      return new Response(request.method === 'HEAD' ? null : upstream.body, {
        status: upstream.status,
        headers: responseHeaders
      })
    } catch (error) {
      // Removing a player releases its request; do not report that lifecycle
      // cancellation as a server failure or leak the authorization token.
      if (request.signal.aborted) {
        console.info('[media-stream] request cancelled by renderer')
        return new Response(null, { status: 204 })
      }
      console.error('[media-stream] upstream request failed ' + JSON.stringify({
        name: error instanceof Error ? error.name : typeof error,
        code: error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? String(error.cause.code) : undefined,
        message: error instanceof Error ? error.message : String(error),
        rendererAborted: request.signal.aborted,
        engineAborted: engineHost.requestSignal.aborted
      }))
      return new Response('Media stream unavailable', { status: 502 })
    }
  })
}

/** Stream an immutable session media asset directly to a user-chosen file with SHA-256 verification. */
export async function saveMediaAsset(input: EngineMediaSaveInput, owner: BrowserWindow): Promise<EngineFileSaveResult> {
  if (!input || typeof input !== 'object' || !input.expectedEngine ||
      typeof input.sessionId !== 'string' || !ID_PATTERN.test(input.sessionId) ||
      typeof input.assetId !== 'string' || !ID_PATTERN.test(input.assetId)) {
    throw new Error('媒体另存参数无效')
  }
  const snapshot = engineHost.getSnapshot()
  const controller = new AbortController()
  const transportSignal = engineHost.requestSignal
  const assertCurrent = (): void => {
    if (owner.isDestroyed() || owner.webContents.isDestroyed()) throw new Error('发起保存的窗口已关闭')
    const current = engineHost.getSnapshot()
    const changed = engineTargetError(current, input.expectedEngine)
    if (changed || current.phase !== 'ready' || transportSignal.aborted) {
      throw new Error(changed || '引擎连接已变化，请重新保存')
    }
  }
  assertCurrent()
  const ownerId = owner.id
  if (saves.has(ownerId)) throw new Error('当前窗口已有文件正在另存')
  saves.add(ownerId)
  const abort = (): void => controller.abort(new Error('保存窗口已关闭'))
  owner.once('closed', abort)

  let temporary: string | undefined
  try {
    const defaultName = sanitizeFileName(input.suggestedName, `${input.assetId}.mp4`)
    const picked = await dialog.showSaveDialog(owner, {
      title: '另存媒体原件',
      defaultPath: defaultName,
      buttonLabel: '保存',
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    if (picked.canceled || !picked.filePath) return { saved: false }
    assertCurrent()

    const destination = picked.filePath
    const original = destinationVersion(destination)
    temporary = join(dirname(destination), `.aether-media-save-${randomUUID()}.tmp`)

    const signal = AbortSignal.any([controller.signal, transportSignal, AbortSignal.timeout(300_000)])
    const headers = await untilAborted(engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general'), signal)
    signal.throwIfAborted()
    assertCurrent()

    const upstreamUrl = `${snapshot.baseUrl}/api/v1/media/assets/${encodeURIComponent(input.assetId)}/stream?sessionId=${encodeURIComponent(input.sessionId)}`
    const response = await fetch(upstreamUrl, { headers, redirect: 'error', signal })
    assertCurrent()
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`媒体原件下载失败（HTTP ${response.status}）`)
    }
    if (!response.body) throw new Error('引擎未返回媒体数据流')

    const lengthHeader = response.headers.get('content-length')
    const declared = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : undefined
    if (declared !== undefined && (!Number.isSafeInteger(declared) || declared > MAX_MEDIA_SAVE_BYTES)) {
      await response.body.cancel()
      throw new Error('媒体文件超过允许的保存上限')
    }
    const headerSha = response.headers.get('x-content-sha256')?.replace(/^sha256:/i, '').toLowerCase()
    const expectedSha = input.expectedSha256?.replace(/^sha256:/i, '').toLowerCase()

    let bytes = 0
    const hash = createHash('sha256')
    const body = response.body
    async function* chunks(): AsyncGenerator<Uint8Array> {
      const reader = body.getReader()
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          signal.throwIfAborted()
          assertCurrent()
          bytes += chunk.value.byteLength
          if (bytes > MAX_MEDIA_SAVE_BYTES) throw new Error('媒体文件超过保存上限，已停止下载')
          hash.update(chunk.value)
          yield chunk.value
        }
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }

    await pipeline(Readable.from(chunks()), createWriteStream(temporary, { flags: 'wx' }), { signal })
    if (declared !== undefined && bytes !== declared) throw new Error('媒体文件传输不完整，未保存文件')
    const actualSha = hash.digest('hex')
    if (headerSha && actualSha !== headerSha) throw new Error('媒体文件哈希校验失败，未保存文件')
    if (expectedSha && actualSha !== expectedSha) throw new Error('媒体文件与预期版本不一致，未保存文件')

    assertCurrent()
    if (destinationVersion(destination) !== original) throw new Error('另存位置的文件已变化，已保留现有文件')
    if (original === 'missing') {
      // linkSync creates a second directory entry for the same inode; keep `temporary` set so finally unlinks it.
      linkSync(temporary, destination)
    } else {
      renameSync(temporary, destination)
      temporary = undefined
    }
    return { saved: true, path: destination, bytes, sha256: `sha256:${actualSha}` }
  } finally {
    if (temporary) {
      try { rmSync(temporary, { force: true }) } catch { /* ignore cleanup error */ }
    }
    if (!owner.isDestroyed()) owner.removeListener('closed', abort)
    saves.delete(ownerId)
  }
}
