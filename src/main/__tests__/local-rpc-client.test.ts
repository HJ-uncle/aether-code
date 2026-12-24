import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ENGINE_RPC_DEFAULT_SUBSCRIPTIONS,
  ENGINE_RPC_ENV,
  type EngineRpcNotification
} from '../../shared/engine-rpc'
import type { EngineSnapshot } from '../../shared/ipc'
import {
  createLocalRpcCredentials,
  DEFAULT_RPC_RECONNECT_DELAYS_MS,
  EngineRpcClient,
  EngineRpcError,
  isLocalRpcDisabled
} from '../engine/rpc-client'
import {
  canFallbackRpcFailureToHttp,
  executeEngineRequest,
  isRpcEligibleRequest,
  type EngineRequestHostLike
} from '../engine/client'

interface RpcServerContext {
  pipePath: string
  token: string
  server: net.Server
  sockets: Set<net.Socket>
  authCalls: Array<Record<string, unknown>>
  close: () => Promise<void>
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    try {
      await fn?.()
    } catch {
      // ignore teardown errors
    }
  }
})

async function createMockRpcServer(
  onMessage: (socket: net.Socket, msg: Record<string, unknown>, ctx: RpcServerContext) => void
): Promise<RpcServerContext> {
  const creds = createLocalRpcCredentials(process.pid, process.platform, os.tmpdir())
  const sockets = new Set<net.Socket>()
  const authCalls: Array<Record<string, unknown>> = []

  const server = net.createServer((socket) => {
    sockets.add(socket)
    let buf: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      let nl = buf.indexOf(0x0a)
      while (nl !== -1) {
        const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '')
        buf = buf.subarray(nl + 1)
        if (line.length > 0) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if (parsed.method === 'rpc.authenticate') {
            authCalls.push((parsed.params ?? {}) as Record<string, unknown>)
          }
          onMessage(socket, parsed, ctx)
        }
        nl = buf.indexOf(0x0a)
      }
    })
    socket.on('close', () => sockets.delete(socket))
  })

  const ctx: RpcServerContext = {
    pipePath: creds.pipePath,
    token: creds.token,
    server,
    sockets,
    authCalls,
    close: async () => {
      for (const s of sockets) s.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      if (process.platform !== 'win32' && fs.existsSync(creds.pipePath)) {
        try { fs.unlinkSync(creds.pipePath) } catch { /* ignore */ }
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(creds.pipePath, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  cleanups.push(() => ctx.close())
  return ctx
}

function sendFrame(socket: net.Socket, payload: unknown): void {
  socket.write(Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8'))
}

function makeSnapshot(mode: 'embedded' | 'remote', baseUrl: string): EngineSnapshot {
  return {
    phase: 'ready',
    mode,
    baseUrl,
    port: 12345,
    preferredPort: null,
    attemptedPort: null,
    portFallbackReason: null,
    startupStage: null,
    pid: mode === 'embedded' ? 4321 : null,
    adopted: false,
    version: '1.0.0',
    instanceId: 'inst-test-1',
    buildId: 'sha256:' + 'a'.repeat(64),
    protocolVersion: 1,
    entryPath: null,
    runtimeSource: mode === 'embedded' ? 'dev' : null,
    dataDir: null,
    remoteUrl: mode === 'remote' ? baseUrl : '',
    remoteWorkspaceRoot: '',
    accountId: null,
    error: null,
    installProgress: null,
    connectionIssue: null,
    reconnectAttempt: 0,
    updatedAt: Date.now()
  }
}

async function createMockHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ baseUrl: string; hits: Array<{ method: string; url: string; body: string }> }> {
  const hits: Array<{ method: string; url: string; body: string }> = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      hits.push({ method: req.method ?? 'GET', url: req.url ?? '/', body })
      handler(req, body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { baseUrl: `http://127.0.0.1:${port}`, hits }
}

describe('EngineRpcClient & dual-mode local RPC transport', () => {
  it('generates platform-compliant credentials and honors AETHER_RPC_DISABLE=1', () => {
    const winCreds = createLocalRpcCredentials(4242, 'win32', 'C:\\Temp')
    expect(winCreds.pipePath).toMatch(/^\\\\\.\\pipe\\aether-rpc-4242-[a-f0-9]{16}$/)
    expect(winCreds.token).toMatch(/^[a-f0-9]{64}$/)

    const posixCreds = createLocalRpcCredentials(4242, 'linux', '/tmp')
    expect(posixCreds.pipePath.startsWith(path.join('/tmp', 'aether-rpc-4242-'))).toBe(true)
    expect(posixCreds.pipePath.endsWith('.sock')).toBe(true)
    expect(posixCreds.token).toMatch(/^[a-f0-9]{64}$/)

    expect(isLocalRpcDisabled({})).toBe(false)
    expect(isLocalRpcDisabled({ [ENGINE_RPC_ENV.disable]: '1' })).toBe(true)
    expect(DEFAULT_RPC_RECONNECT_DELAYS_MS).toEqual([100, 200, 500, 1000, 2000])
  })

  it('authenticates on first frame and rejects invalid tokens', async () => {
    const server = await createMockRpcServer((socket, msg, ctx) => {
      if (msg.method === 'rpc.authenticate') {
        const params = (msg.params ?? {}) as { token?: string }
        if (params.token === ctx.token) {
          sendFrame(socket, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { ok: true, protocolVersion: 1, instanceId: 'inst-auth-ok', capabilities: ['engine.request'] }
          })
        } else {
          sendFrame(socket, {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'invalid rpc token' }
          })
        }
      }
    })

    const badClient = new EngineRpcClient({
      pipePath: server.pipePath,
      token: '0'.repeat(64),
      autoReconnect: false
    })
    cleanups.push(() => badClient.dispose())
    await expect(badClient.connect()).rejects.toMatchObject({
      name: 'EngineRpcError',
      code: 'RPC_AUTH_FAILED'
    })
    expect(badClient.isReady()).toBe(false)

    const goodClient = new EngineRpcClient({
      pipePath: server.pipePath,
      token: server.token,
      autoReconnect: false
    })
    cleanups.push(() => goodClient.dispose())
    const auth = await goodClient.connect()
    expect(auth).toEqual({
      ok: true,
      protocolVersion: 1,
      instanceId: 'inst-auth-ok',
      capabilities: ['engine.request']
    })
    expect(goodClient.isReady()).toBe(true)
    expect(server.authCalls[server.authCalls.length - 1]).toEqual({
      token: server.token,
      role: 'control',
      subscriptions: [...ENGINE_RPC_DEFAULT_SUBSCRIPTIONS]
    })
  })

  it('multiplexes out-of-order concurrent requests and cleans up timed-out entries', async () => {
    const server = await createMockRpcServer((socket, msg, ctx) => {
      if (msg.method === 'rpc.authenticate') {
        sendFrame(socket, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { ok: true, protocolVersion: 1, instanceId: 'inst-mux', capabilities: [] }
        })
        return
      }
      if (msg.method === 'engine.request') {
        const params = msg.params as { path: string; body?: { delayMs?: number; hang?: boolean } }
        if (params.body?.hang) return
        const delayMs = params.body?.delayMs ?? 0
        setTimeout(() => {
          sendFrame(socket, {
            jsonrpc: '2.0',
            id: msg.id,
            result: { status: 200, encoding: 'json', body: { path: params.path, delayMs } }
          })
        }, delayMs)
      }
    })

    const client = new EngineRpcClient({ pipePath: server.pipePath, token: server.token, autoReconnect: false })
    cleanups.push(() => client.dispose())
    await client.connect()

    const results = await Promise.all([
      client.call('engine.request', { method: 'GET', path: '/slow', body: { delayMs: 45 } }),
      client.call('engine.request', { method: 'GET', path: '/fast', body: { delayMs: 5 } }),
      client.call('engine.request', { method: 'GET', path: '/mid', body: { delayMs: 20 } })
    ])
    expect(results.map((r) => (r.body as { path: string }).path)).toEqual(['/slow', '/fast', '/mid'])
    expect(client.getPendingCount()).toBe(0)

    await expect(
      client.call('engine.request', { method: 'GET', path: '/hang', body: { hang: true } }, { timeoutMs: 40 })
    ).rejects.toMatchObject({ code: 'RPC_TIMEOUT', sent: true })
    expect(client.getPendingCount()).toBe(0)
  })

  it('reassembles split multi-byte UTF-8 Chinese NDJSON frames and dispatches notifications', async () => {
    const chinesePayload = '子代理状态已更新：中文多字节拆包完整性验证 🚀'
    const server = await createMockRpcServer((socket, msg) => {
      if (msg.method === 'rpc.authenticate') {
        sendFrame(socket, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { ok: true, protocolVersion: 1, instanceId: 'inst-utf8', capabilities: [] }
        })
        return
      }
      if (msg.method === 'engine.health') {
        const notif = Buffer.from(
          `${JSON.stringify({
            jsonrpc: '2.0',
            method: 'subagent.lifecycle',
            params: { runId: 'run-zh-1', status: 'completed', note: chinesePayload }
          })}\r\n`,
          'utf8'
        )
        const resp = Buffer.from(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { ok: true, status: 'ok', message: chinesePayload }
          })}\n`,
          'utf8'
        )
        const combined = Buffer.concat([notif, resp])
        // Deliberately slice in 2-byte chunks to split 3-byte Chinese UTF-8 characters across packets.
        for (let offset = 0; offset < combined.length; offset += 2) {
          socket.write(combined.subarray(offset, offset + 2))
        }
      }
    })

    const client = new EngineRpcClient({ pipePath: server.pipePath, token: server.token, autoReconnect: false })
    cleanups.push(() => client.dispose())
    await client.connect()

    const received: EngineRpcNotification[] = []
    const unsub = client.onNotification((n) => received.push(n))
    const health = await client.call('engine.health')
    expect(health.message).toBe(chinesePayload)
    expect(received).toHaveLength(1)
    expect(received[0]).toEqual({
      method: 'subagent.lifecycle',
      params: { runId: 'run-zh-1', status: 'completed', note: chinesePayload }
    })
    unsub()
  })

  it('assembles a large snapshot without repeatedly copying the received prefix', async () => {
    const answer = '任务结果🚀'.repeat(128 * 1024)
    const server = await createMockRpcServer((socket, msg) => {
      if (msg.method === 'rpc.authenticate') {
        sendFrame(socket, { jsonrpc: '2.0', id: msg.id, result: { ok: true, protocolVersion: 1, instanceId: 'test', capabilities: [] } })
        return
      }
      sendFrame(socket, { jsonrpc: '2.0', id: msg.id, result: { status: 200, encoding: 'json', body: answer } })
    })
    const client = new EngineRpcClient({ pipePath: server.pipePath, token: server.token, autoReconnect: false })
    cleanups.push(() => client.dispose())
    await client.connect()
    // Measure copies rather than wall time: a fragmented reply used to copy O(n²) bytes.
    const concat = vi.spyOn(Buffer, 'concat')
    try {
      const result = await client.call('engine.request', { method: 'GET', path: '/api/v1/chat/snapshot' })
      expect(result.body).toBe(answer)
      const copied = concat.mock.results.reduce((sum, result) =>
        sum + (result.type === 'return' ? result.value.length : 0), 0)
      expect(copied).toBeLessThan(Buffer.byteLength(answer) * 2)
    } finally {
      concat.mockRestore()
    }
  })

  it('reconnects with exponential backoff after disconnect and restores subscriptions', async () => {
    let serverSocket: net.Socket | null = null
    const server = await createMockRpcServer((socket, msg) => {
      serverSocket = socket
      if (msg.method === 'rpc.authenticate') {
        sendFrame(socket, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { ok: true, protocolVersion: 1, instanceId: 'inst-reconn', capabilities: [] }
        })
      } else if (msg.method === 'engine.health') {
        sendFrame(socket, { jsonrpc: '2.0', id: msg.id, result: { ok: true, status: 'ok' } })
      }
    })

    const client = new EngineRpcClient({
      pipePath: server.pipePath,
      token: server.token,
      reconnectDelaysMs: [20, 40, 80, 160, 320]
    })
    cleanups.push(() => client.dispose())
    await client.connect()
    expect(server.authCalls).toHaveLength(1)

    const reconnected = new Promise<void>((resolve) => {
      client.once('ready', () => resolve())
    })
    const disconnected = new Promise<void>((resolve) => {
      client.once('disconnected', () => resolve())
    })

    serverSocket!.destroy()
    await disconnected
    expect(client.isReady()).toBe(false)

    await reconnected
    expect(client.isReady()).toBe(true)
    expect(server.authCalls).toHaveLength(2)
    expect(server.authCalls[1].subscriptions).toEqual([...ENGINE_RPC_DEFAULT_SUBSCRIPTIONS])

    const notes: EngineRpcNotification[] = []
    client.onNotification((n) => notes.push(n))
    sendFrame(serverSocket!, {
      jsonrpc: '2.0',
      method: 'command.output.delta',
      params: { jobId: 'job-1', chunk: 'hello' }
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(notes).toEqual([{ method: 'command.output.delta', params: { jobId: 'job-1', chunk: 'hello' } }])

    client.dispose()
    expect(client.isReady()).toBe(false)
    expect(client.isDisposed()).toBe(true)
  })

  it('routes embedded requests via RPC, falls back to HTTP when not ready or GET drops, never resends sent POST, and disables RPC in remote mode', async () => {
    let dropNextRequest = false
    let rpcHits = 0
    const rpcServer = await createMockRpcServer((socket, msg) => {
      if (msg.method === 'rpc.authenticate') {
        sendFrame(socket, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { ok: true, protocolVersion: 1, instanceId: 'inst-test-1', capabilities: ['engine.request'] }
        })
        return
      }
      if (msg.method === 'engine.request') {
        rpcHits += 1
        if (dropNextRequest) {
          dropNextRequest = false
          socket.destroy()
          return
        }
        sendFrame(socket, {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            status: 200,
            encoding: 'json',
            body: { code: 200, message: 'ok', data: { via: 'rpc' } }
          }
        })
      }
    })

    const httpServer = await createMockHttpServer((_req, _body, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code: 200, message: 'ok', data: { via: 'http' } }))
    })

    const rpcClient = new EngineRpcClient({
      pipePath: rpcServer.pipePath,
      token: rpcServer.token,
      reconnectDelaysMs: [20, 40, 80]
    })
    cleanups.push(() => rpcClient.dispose())

    const abortController = new AbortController()
    let currentMode: 'embedded' | 'remote' = 'embedded'
    const host: EngineRequestHostLike = {
      getSnapshot: () => makeSnapshot(currentMode, httpServer.baseUrl),
      get baseUrl() { return httpServer.baseUrl },
      get requestSignal() { return abortController.signal },
      prepareRequestHeaders: async () => ({}),
      ownedAdminAccess: () => null,
      get remoteWorkspaceRoot() { return '' },
      isRpcReady: () => currentMode === 'embedded' && rpcClient.isReady(),
      getRpcClient: () => (currentMode === 'embedded' ? rpcClient : null)
    }

    // 1. Before RPC connects: seamlessly falls back to HTTP
    const preReady = await executeEngineRequest<{ via: string }>(host, { method: 'GET', path: '/sessions' })
    expect(preReady.ok).toBe(true)
    expect(preReady.data).toEqual({ via: 'http' })
    expect(httpServer.hits).toHaveLength(1)
    expect(rpcHits).toBe(0)

    // 2. Once RPC is ready: embedded REST goes via RPC (0 extra HTTP hits)
    await rpcClient.connect()
    const viaRpc = await executeEngineRequest<{ via: string }>(host, { method: 'GET', path: '/sessions' })
    expect(viaRpc.ok).toBe(true)
    expect(viaRpc.data).toEqual({ via: 'rpc' })
    expect(rpcHits).toBe(1)
    expect(httpServer.hits).toHaveLength(1)

    // 3. GET interrupted mid-flight over RPC: transparently falls back to HTTP
    dropNextRequest = true
    const reconnectedForPost = new Promise<void>((resolve) => rpcClient.once('ready', () => resolve()))
    const getFallback = await executeEngineRequest<{ via: string }>(host, { method: 'GET', path: '/sessions' })
    expect(getFallback.ok).toBe(true)
    expect(getFallback.data).toEqual({ via: 'http' })
    expect(httpServer.hits).toHaveLength(2)

    // 4. Non-idempotent POST interrupted AFTER sending over RPC: must NOT blindly resend to HTTP
    await reconnectedForPost
    dropNextRequest = true
    const postInterrupted = await executeEngineRequest<{ via: string }>(host, {
      method: 'POST',
      path: '/sessions',
      body: { title: 'new' }
    })
    expect(postInterrupted.ok).toBe(false)
    expect(httpServer.hits).toHaveLength(2)

    // 5. Remote mode: completely bypasses RPC even if client is ready
    await new Promise<void>((resolve) => {
      if (rpcClient.isReady()) resolve()
      else rpcClient.once('ready', () => resolve())
    })
    currentMode = 'remote'
    const rpcHitsBeforeRemote = rpcHits
    const remoteRes = await executeEngineRequest<{ via: string }>(host, { method: 'GET', path: '/conversation/sessions' })
    expect(remoteRes.ok).toBe(true)
    expect(remoteRes.data).toEqual({ via: 'http' })
    expect(rpcHits).toBe(rpcHitsBeforeRemote)
    expect(httpServer.hits).toHaveLength(3)

    // 6. Eligibility & fallback helper guards
    expect(isRpcEligibleRequest('embedded', 'GET', '/api/v1/chat/stream', {})).toBe(false)
    expect(isRpcEligibleRequest('embedded', 'GET', '/api/v1/sessions', { Accept: 'text/event-stream' })).toBe(false)
    expect(isRpcEligibleRequest('embedded', 'POST', '/api/v1/files', { 'Content-Type': 'multipart/form-data; boundary=x' })).toBe(false)
    expect(isRpcEligibleRequest('remote', 'GET', '/api/v1/sessions', {})).toBe(false)
    expect(canFallbackRpcFailureToHttp('POST', new EngineRpcError('RPC_NOT_READY', 'not ready', { sent: false }))).toBe(true)
    expect(canFallbackRpcFailureToHttp('POST', new EngineRpcError('RPC_DISCONNECTED', 'drop', { sent: true }))).toBe(false)
    expect(canFallbackRpcFailureToHttp('GET', new EngineRpcError('RPC_DISCONNECTED', 'drop', { sent: true }))).toBe(true)
  })
})
