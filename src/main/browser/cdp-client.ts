import WebSocket from 'ws'
import { ExternalBrowserError, validateLoopbackCdpUrl } from './validation'

export interface CdpVersionProbe {
  httpOrigin: string
  wsUrl: string
  browser?: string
  protocolVersion?: string
  userAgent?: string
  v8Version?: string
  webKitVersion?: string
}

export interface CdpEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

export interface CdpSendOptions {
  sessionId?: string
  timeoutMs?: number
  signal?: AbortSignal
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  cleanup: () => void
}

function createAbortError(message = '外部浏览器操作已取消'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function combineTimeoutAndSignal(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const onAbort = (): void => {
    controller.abort(signal?.reason ?? createAbortError())
  }
  if (signal) {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }
  if (!controller.signal.aborted && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new Error(`CDP 请求超时 (${timeoutMs}ms)`))
    }, timeoutMs)
  }
  return {
    signal: controller.signal,
    dispose: () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Probes a local loopback CDP HTTP endpoint (`/json/version`) with strict SSRF defenses:
 * 1. Validates the input HTTP URL is loopback-only, unprivileged port, and credential-free.
 * 2. Disables HTTP redirects (`redirect: 'error'`) so a local server cannot bounce requests elsewhere.
 * 3. Re-validates the returned `webSocketDebuggerUrl` against `validateLoopbackCdpUrl` before returning.
 */
export async function probeCdpEndpoint(
  cdpUrl: string,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<CdpVersionProbe> {
  const validatedHttp = validateLoopbackCdpUrl(cdpUrl, { allowedProtocols: ['http:'] })
  const timeoutMs = options?.timeoutMs ?? 4000
  const { signal, dispose } = combineTimeoutAndSignal(timeoutMs, options?.signal)
  try {
    const response = await fetch(`${validatedHttp.origin}/json/version`, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal
    })
    if (!response.ok) {
      throw new ExternalBrowserError(
        'EXTERNAL_BROWSER_UNREACHABLE',
        `无法连接到外部浏览器调试端口（HTTP ${response.status}）`
      )
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      throw new ExternalBrowserError(
        'EXTERNAL_BROWSER_UNREACHABLE',
        '外部浏览器调试端点返回的 /json/version 不是有效 JSON',
        { cause }
      )
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ExternalBrowserError('EXTERNAL_BROWSER_UNREACHABLE', '外部浏览器 /json/version 响应格式无效')
    }
    const record = payload as Record<string, unknown>
    const rawWsUrl = record.webSocketDebuggerUrl
    if (typeof rawWsUrl !== 'string' || !rawWsUrl.trim()) {
      throw new ExternalBrowserError(
        'EXTERNAL_BROWSER_UNREACHABLE',
        '外部浏览器调试端点未返回 webSocketDebuggerUrl'
      )
    }
    // Second mandatory loopback validation on the server-supplied WebSocket URL.
    const validatedWs = validateLoopbackCdpUrl(rawWsUrl, { allowedProtocols: ['ws:'] })
    return {
      httpOrigin: validatedHttp.origin,
      wsUrl: validatedWs.href,
      browser: typeof record.Browser === 'string' ? record.Browser : undefined,
      protocolVersion: typeof record['Protocol-Version'] === 'string' ? record['Protocol-Version'] : undefined,
      userAgent: typeof record['User-Agent'] === 'string' ? record['User-Agent'] : undefined,
      v8Version: typeof record['V8-Version'] === 'string' ? record['V8-Version'] : undefined,
      webKitVersion: typeof record['WebKit-Version'] === 'string' ? record['WebKit-Version'] : undefined
    }
  } catch (error) {
    if (error instanceof ExternalBrowserError) throw error
    if (options?.signal?.aborted) throw createAbortError()
    const message = error instanceof Error ? error.message : String(error)
    throw new ExternalBrowserError(
      'EXTERNAL_BROWSER_UNREACHABLE',
      `无法连接到外部浏览器 CDP 端点 (${validatedHttp.origin})：${message}`,
      { cause: error }
    )
  } finally {
    dispose()
  }
}

/**
 * Lightweight native Chrome DevTools Protocol client built directly on `ws`.
 * Supports flat-mode multi-target `sessionId` routing, per-request `AbortSignal`,
 * and safe non-destructive disconnection (only detaches targets and closes the WebSocket).
 */
export class CdpClient {
  private readonly ws: WebSocket
  private nextId = 1
  private closed = false
  private disconnecting = false
  private readonly pending = new Map<number, PendingRequest>()
  private readonly attachedSessions = new Set<string>()
  private readonly eventListeners = new Set<(event: CdpEvent) => void>()
  private readonly sessionListeners = new Map<string, Set<(method: string, params: Record<string, unknown>) => void>>()
  private readonly closeListeners = new Set<() => void>()

  private constructor(ws: WebSocket, readonly wsUrl: string) {
    this.ws = ws
    this.ws.on('message', (data) => this.handleMessage(data))
    this.ws.on('close', () => this.handleSocketClosed('外部浏览器 CDP 连接已关闭'))
    this.ws.on('error', (error) => {
      const detail = error instanceof Error ? error.message : String(error)
      this.handleSocketClosed(`外部浏览器 CDP 连接异常：${detail}`)
    })
  }

  static async connect(
    wsUrl: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<CdpClient> {
    const validated = validateLoopbackCdpUrl(wsUrl, { allowedProtocols: ['ws:'] })
    const timeoutMs = options?.timeoutMs ?? 6000
    if (options?.signal?.aborted) throw createAbortError()

    return await new Promise<CdpClient>((resolve, reject) => {
      const ws = new WebSocket(validated.href, {
        followRedirects: false,
        handshakeTimeout: timeoutMs
      })
      let settled = false
      let timer: NodeJS.Timeout | undefined

      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        if (options?.signal) options.signal.removeEventListener('abort', onAbort)
        ws.removeListener('open', onOpen)
        ws.removeListener('error', onError)
        ws.removeListener('close', onClose)
      }

      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        try { ws.close() } catch { /* ignore */ }
        reject(error)
      }

      const onAbort = (): void => fail(createAbortError('连接外部浏览器已取消'))
      const onOpen = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(new CdpClient(ws, validated.href))
      }
      const onError = (err: Error): void => {
        fail(
          new ExternalBrowserError(
            'EXTERNAL_BROWSER_UNREACHABLE',
            `无法建立外部浏览器 WebSocket 连接：${err.message}`,
            { cause: err }
          )
        )
      }
      const onClose = (code: number): void => {
        fail(
          new ExternalBrowserError(
            'EXTERNAL_BROWSER_UNREACHABLE',
            `外部浏览器 WebSocket 握手前关闭 (code=${code})`
          )
        )
      }

      timer = setTimeout(() => {
        fail(new ExternalBrowserError('EXTERNAL_BROWSER_UNREACHABLE', `连接外部浏览器超时 (${timeoutMs}ms)`))
      }, timeoutMs)

      if (options?.signal) options.signal.addEventListener('abort', onAbort, { once: true })
      ws.once('open', onOpen)
      ws.once('error', onError)
      ws.once('close', onClose)
    })
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN
  }

  getAttachedSessionIds(): string[] {
    return [...this.attachedSessions]
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => { this.eventListeners.delete(listener) }
  }

  onSessionEvent(
    sessionId: string,
    listener: (method: string, params: Record<string, unknown>) => void
  ): () => void {
    let listeners = this.sessionListeners.get(sessionId)
    if (!listeners) {
      listeners = new Set()
      this.sessionListeners.set(sessionId, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.sessionListeners.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.sessionListeners.delete(sessionId)
    }
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: CdpSendOptions
  ): Promise<T> {
    if (!this.isOpen()) {
      throw new ExternalBrowserError('EXTERNAL_BROWSER_UNREACHABLE', '外部浏览器调试连接已断开')
    }
    if (options?.signal?.aborted) {
      throw createAbortError()
    }
    const id = this.nextId++
    const timeoutMs = options?.timeoutMs ?? 12000
    const payload: Record<string, unknown> = { id, method }
    if (params !== undefined) payload.params = params
    if (options?.sessionId) payload.sessionId = options.sessionId

    return await new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanup()
        reject(createAbortError(`外部浏览器命令已取消：${method}`))
      }
      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        if (options?.signal) options.signal.removeEventListener('abort', onAbort)
      }

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          entry.cleanup()
          reject(new Error(`外部浏览器命令超时：${method}`))
        }, timeoutMs)
      }
      if (options?.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        cleanup
      })

      try {
        this.ws.send(JSON.stringify(payload), (sendError) => {
          if (!sendError) return
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          entry.cleanup()
          reject(
            new ExternalBrowserError(
              'EXTERNAL_BROWSER_UNREACHABLE',
              `发送 CDP 命令失败 (${method})：${sendError.message}`,
              { cause: sendError }
            )
          )
        })
      } catch (error) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          entry.cleanup()
        }
        reject(
          new ExternalBrowserError(
            'EXTERNAL_BROWSER_UNREACHABLE',
            `发送 CDP 命令失败 (${method})：${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
          )
        )
      }
    })
  }

  async attachToTarget(targetId: string, signal?: AbortSignal): Promise<string> {
    const result = await this.send<{ sessionId?: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
      { signal }
    )
    if (!result.sessionId || typeof result.sessionId !== 'string') {
      throw new Error(`附加外部标签失败：未返回 sessionId (${targetId})`)
    }
    this.attachedSessions.add(result.sessionId)
    return result.sessionId
  }

  async detachFromTarget(sessionId: string): Promise<void> {
    this.attachedSessions.delete(sessionId)
    this.sessionListeners.delete(sessionId)
    if (!this.isOpen()) return
    try {
      await this.send('Target.detachFromTarget', { sessionId }, { timeoutMs: 1500 })
    } catch {
      /* Target may already be closed or detached; keep disconnect safe and non-fatal. */
    }
  }

  /**
   * Safely disconnects from the external browser without closing any user windows or tabs.
   * Performs only `Target.detachFromTarget` for attached sessions followed by `ws.close()`.
   */
  async disconnect(): Promise<void> {
    if (this.disconnecting || this.closed) return
    this.disconnecting = true
    const sessions = [...this.attachedSessions]
    this.attachedSessions.clear()
    this.sessionListeners.clear()
    if (this.ws.readyState === WebSocket.OPEN && sessions.length > 0) {
      await Promise.allSettled(
        sessions.map((sessionId) =>
          this.send('Target.detachFromTarget', { sessionId }, { timeoutMs: 1000 }).catch(() => undefined)
        )
      )
    }

    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          this.ws.removeListener('close', finish)
          resolve()
        }
        const timer = setTimeout(finish, 800)
        this.ws.once('close', finish)
        try {
          this.ws.close()
        } catch {
          finish()
        }
      })
    }

    this.handleSocketClosed('已断开外部浏览器调试连接')
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let text: string
    if (typeof raw === 'string') text = raw
    else if (Buffer.isBuffer(raw)) text = raw.toString('utf8')
    else if (Array.isArray(raw)) text = Buffer.concat(raw).toString('utf8')
    else text = Buffer.from(raw).toString('utf8')

    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      message = parsed as Record<string, unknown>
    } catch {
      return
    }

    if (typeof message.id === 'number') {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      entry.cleanup()
      if (message.error && typeof message.error === 'object') {
        const errObj = message.error as { message?: string; code?: number; data?: string }
        const detail = [errObj.message, errObj.data].filter(Boolean).join(' - ') || `CDP 命令失败 (${entry.method})`
        entry.reject(new Error(detail))
      } else {
        entry.resolve(message.result ?? {})
      }
      return
    }

    if (typeof message.method === 'string') {
      const params =
        message.params && typeof message.params === 'object' && !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : {}
      const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined

      if (message.method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
        this.attachedSessions.delete(params.sessionId)
        this.sessionListeners.delete(params.sessionId)
      }

      if (sessionId) {
        const scoped = this.sessionListeners.get(sessionId)
        if (scoped) {
          for (const listener of [...scoped]) {
            try { listener(message.method, params) } catch { /* isolate listener failures */ }
          }
        }
      }

      const event: CdpEvent = { method: message.method, params, ...(sessionId ? { sessionId } : {}) }
      for (const listener of [...this.eventListeners]) {
        try { listener(event) } catch { /* isolate listener failures */ }
      }
    }
  }

  private handleSocketClosed(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.attachedSessions.clear()
    this.sessionListeners.clear()
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(new ExternalBrowserError('EXTERNAL_BROWSER_UNREACHABLE', reason))
    }
    for (const listener of [...this.closeListeners]) {
      try { listener() } catch { /* isolate listener failures */ }
    }
    this.closeListeners.clear()
    this.eventListeners.clear()
  }
}
