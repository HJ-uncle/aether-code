import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { resolveEngineGlobalDir } from './ffmpeg-paths'

export interface MeshBridgeTarget {
  nodeId: string
  displayName: string
  endpoints: string[]
}

interface LocalNodeIdentity {
  nodeId: string
  privateKey: string
}

const PROXY_PREFIX = '/api/v1/mesh/engine-proxy'
const TOKEN_PREFIX = 'Aether-Node '

function readLocalNodeIdentity(globalDirOverride?: string): LocalNodeIdentity {
  const dir = globalDirOverride ? path.resolve(globalDirOverride) : resolveEngineGlobalDir()
  const identityPath = path.join(dir, 'node-identity.json')
  if (!fs.existsSync(identityPath)) {
    throw new Error('本机尚未初始化设备协同身份，请先在「设备协同」中开启并完成配对。')
  }
  const parsed = JSON.parse(fs.readFileSync(identityPath, 'utf8')) as Partial<LocalNodeIdentity>
  if (typeof parsed.nodeId !== 'string' || !parsed.nodeId || typeof parsed.privateKey !== 'string' || !parsed.privateKey) {
    throw new Error('本机设备协同密钥文件无效，请重新开启设备协同后再试。')
  }
  return { nodeId: parsed.nodeId, privateKey: parsed.privateKey }
}

export function createMeshBridgeAuthHeader(params: {
  identity: LocalNodeIdentity
  targetNodeId: string
  method: string
  urlPath: string
  ttlMs?: number
}): string {
  const now = Date.now()
  const claims = {
    iss: params.identity.nodeId,
    aud: params.targetNodeId,
    iat: now,
    exp: now + (params.ttlMs ?? 60_000),
    jti: crypto.randomBytes(12).toString('base64url'),
    m: params.method.toUpperCase(),
    p: params.urlPath.split('?')[0]
  }
  const encodedClaims = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const key = crypto.createPrivateKey({
    key: Buffer.from(params.identity.privateKey, 'base64url'),
    format: 'der',
    type: 'pkcs8'
  })
  const signature = crypto.sign(null, Buffer.from(encodedClaims, 'utf8'), key).toString('base64url')
  return `${TOKEN_PREFIX}${encodedClaims}.${signature}`
}

function normalizeEndpoints(raw: readonly string[]): URL[] {
  const urls: URL[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue
    try {
      const parsed = new URL(item.trim().replace(/\/+$/, ''))
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      if (parsed.username || parsed.password) continue
      const key = `${parsed.protocol}//${parsed.host}`
      if (!seen.has(key)) {
        seen.add(key)
        urls.push(parsed)
      }
    } catch {
      /* ignore malformed endpoint */
    }
  }
  return urls
}

/**
 * Localhost-only (127.0.0.1) signing proxy that transparently bridges Aether's
 * standard remote engine HTTP / SSE / WebSocket terminal traffic onto a paired
 * host's Ed25519-authenticated Mesh port (`/api/v1/mesh/engine-proxy/*`).
 */
export class MeshEngineBridgeInstance {
  private server: http.Server | null = null
  private readonly sockets = new Set<net.Socket>()
  private endpoints: URL[] = []
  private identity: LocalNodeIdentity | null = null
  private target: MeshBridgeTarget | null = null
  private localUrl = ''

  constructor(private readonly globalDirOverride?: string) {}

  get baseUrl(): string {
    return this.localUrl
  }

  get peer(): { nodeId: string; displayName: string } | null {
    return this.target ? { nodeId: this.target.nodeId, displayName: this.target.displayName } : null
  }

  async start(target: MeshBridgeTarget): Promise<string> {
    const endpoints = normalizeEndpoints(target.endpoints)
    if (!target.nodeId?.trim() || endpoints.length === 0) {
      throw new Error('目标主机没有可用的协同地址，请刷新设备状态后重试。')
    }
    const identity = readLocalNodeIdentity(this.globalDirOverride)
    this.identity = identity
    this.endpoints = endpoints
    this.target = { nodeId: target.nodeId.trim(), displayName: target.displayName.trim() || target.nodeId.trim(), endpoints: endpoints.map(u => u.origin) }

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
    })
    server.on('upgrade', (req, clientSocket, head) => {
      this.handleUpgrade(req, clientSocket as net.Socket, head)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr !== 'object') {
      await new Promise<void>(r => server.close(() => r()))
      throw new Error('无法分配本地桥接端口。')
    }
    this.server = server
    this.localUrl = `http://127.0.0.1:${addr.port}`
    return this.localUrl
  }

  async stop(): Promise<void> {
    const srv = this.server
    this.server = null
    this.localUrl = ''
    this.target = null
    this.identity = null
    this.endpoints = []
    for (const sock of Array.from(this.sockets)) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    this.sockets.clear()
    if (srv) {
      await new Promise<void>(resolve => {
        try { srv.close(() => resolve()) } catch { resolve() }
      })
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const target = this.target
    const identity = this.identity
    if (!target || !identity || this.endpoints.length === 0) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ code: 503, message: '设备桥接已断开。' }))
      return
    }

    const reqPath = req.url && req.url.startsWith('/') ? req.url : `/${req.url ?? ''}`
    const proxyPath = `${PROXY_PREFIX}${reqPath}`
    const method = (req.method ?? 'GET').toUpperCase()

    // Buffer small/medium request bodies so endpoint fallback can safely retry if primary IP fails.
    const bodyChunks: Buffer[] = []
    if (method !== 'GET' && method !== 'HEAD') {
      await new Promise<void>((resolve, reject) => {
        req.on('data', chunk => bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        req.once('end', resolve)
        req.once('error', reject)
      }).catch(() => undefined)
    }
    const bodyBuf = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined

    let lastErrMessage = ''
    for (let i = 0; i < this.endpoints.length; i++) {
      const ep = this.endpoints[i]
      const host = ep.hostname.replace(/^\[|\]$/g, '')
      const port = ep.port ? Number(ep.port) : (ep.protocol === 'https:' ? 443 : 80)
      const authHeader = createMeshBridgeAuthHeader({
        identity,
        targetNodeId: target.nodeId,
        method,
        urlPath: proxyPath
      })

      const forwardHeaders: Record<string, string | string[]> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue
        const lower = k.toLowerCase()
        if (
          lower === 'host'
          || lower === 'connection'
          || lower === 'keep-alive'
          || lower === 'transfer-encoding'
          || lower === 'te'
          || lower === 'trailer'
          || lower === 'upgrade'
          || lower === 'content-length'
          || lower === 'x-aether-instance-token'
          || lower === 'x-aether-mesh-auth'
        ) continue
        forwardHeaders[k] = v
      }
      forwardHeaders['x-aether-mesh-auth'] = authHeader
      if (bodyBuf && bodyBuf.byteLength > 0) {
        forwardHeaders['content-length'] = String(bodyBuf.byteLength)
      }

      const outcome = await new Promise<'ok' | 'retry'>((resolve) => {
        let settled = false
        let headersReceived = false
        const done = (status: 'ok' | 'retry') => {
          if (!settled) {
            settled = true
            resolve(status)
          }
        }
        const upstreamReq = http.request({
          host,
          port,
          method,
          path: proxyPath,
          headers: forwardHeaders
        }, (upstreamRes) => {
          headersReceived = true
          // Promote reachable endpoint to primary position
          if (i > 0) {
            this.endpoints.splice(i, 1)
            this.endpoints.unshift(ep)
          }
          const outHeaders: Record<string, string | string[]> = {}
          for (const [hk, hv] of Object.entries(upstreamRes.headers)) {
            if (hv === undefined || hk.toLowerCase() === 'connection') continue
            outHeaders[hk] = hv
          }
          if (!res.headersSent) {
            res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
          }
          upstreamRes.pipe(res)
          upstreamRes.on('end', () => done('ok'))
          upstreamRes.on('error', () => {
            try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
            done('ok')
          })
        })

        upstreamReq.on('error', (err) => {
          lastErrMessage = err.message
          if (!headersReceived) {
            done('retry')
          } else {
            try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
            done('ok')
          }
        })

        res.on('close', () => {
          if (!res.writableEnded) upstreamReq.destroy()
          done('ok')
        })

        if (bodyBuf && bodyBuf.byteLength > 0) upstreamReq.write(bodyBuf)
        upstreamReq.end()
      })

      if (outcome === 'ok') return
    }

    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        code: 502,
        message: `无法通过设备协同桥接连接到「${target.displayName}」：${lastErrMessage || '主机当前不可达'}`
      }))
    }
  }

  private handleUpgrade(req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer): void {
    const target = this.target
    const identity = this.identity
    const ep = this.endpoints[0]
    if (!target || !identity || !ep) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
      return
    }
    const reqPath = req.url && req.url.startsWith('/') ? req.url : `/${req.url ?? ''}`
    const proxyPath = `${PROXY_PREFIX}${reqPath}`
    const authHeader = createMeshBridgeAuthHeader({
      identity,
      targetNodeId: target.nodeId,
      method: 'GET',
      urlPath: proxyPath
    })
    const host = ep.hostname.replace(/^\[|\]$/g, '')
    const port = ep.port ? Number(ep.port) : (ep.protocol === 'https:' ? 443 : 80)

    const upstream = net.connect(port, host, () => {
      const lines: string[] = [
        `GET ${proxyPath} HTTP/1.1`,
        `Host: ${host}:${port}`,
        `x-aether-mesh-auth: ${authHeader}`
      ]
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue
        const lower = k.toLowerCase()
        if (lower === 'host' || lower === 'x-aether-instance-token' || lower === 'x-aether-mesh-auth') continue
        const vals = Array.isArray(v) ? v : [v]
        for (const val of vals) lines.push(`${k}: ${val}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head && head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    const teardown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }
    upstream.on('error', teardown)
    clientSocket.on('error', teardown)
    upstream.on('close', teardown)
    clientSocket.on('close', teardown)
  }
}

let activeBridge: MeshEngineBridgeInstance | null = null

export function getActiveMeshBridge(): MeshEngineBridgeInstance | null {
  return activeBridge
}

export async function replaceActiveMeshBridge(next: MeshEngineBridgeInstance | null): Promise<void> {
  const prev = activeBridge
  activeBridge = next
  if (prev && prev !== next) {
    await prev.stop().catch(() => undefined)
  }
}

export async function stopActiveMeshBridge(): Promise<void> {
  await replaceActiveMeshBridge(null)
}
