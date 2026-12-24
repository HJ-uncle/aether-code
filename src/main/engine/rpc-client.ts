import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  ENGINE_RPC_DEFAULT_SUBSCRIPTIONS,
  ENGINE_RPC_ENV,
  type EngineRpcAuthResult,
  type EngineRpcMethod,
  type EngineRpcMethodMap,
  type EngineRpcNotification,
  type EngineRpcSubscription,
  type JsonRpcErrorObject
} from '../../shared/engine-rpc'

export const DEFAULT_RPC_RECONNECT_DELAYS_MS = [100, 200, 500, 1000, 2000] as const
const DEFAULT_CALL_TIMEOUT_MS = 30_000
const DEFAULT_AUTH_TIMEOUT_MS = 5_000
const MAX_LINE_BUFFER_BYTES = 64 * 1024 * 1024

export type EngineRpcErrorCode =
  | 'RPC_NOT_READY'
  | 'RPC_DISCONNECTED'
  | 'RPC_TIMEOUT'
  | 'RPC_ABORTED'
  | 'RPC_AUTH_FAILED'
  | 'RPC_REMOTE_ERROR'
  | 'RPC_PROTOCOL_ERROR'
  | 'RPC_DISPOSED'

export class EngineRpcError extends Error {
  readonly code: EngineRpcErrorCode
  /** Whether the JSON-RPC frame was already written to the underlying socket. */
  readonly sent: boolean
  readonly rpcCode?: number
  readonly rpcData?: unknown

  constructor(
    code: EngineRpcErrorCode,
    message: string,
    options?: {
      sent?: boolean
      rpcCode?: number
      rpcData?: unknown
      cause?: unknown
    }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'EngineRpcError'
    this.code = code
    this.sent = options?.sent ?? false
    this.rpcCode = options?.rpcCode
    this.rpcData = options?.rpcData
  }
}

export interface LocalRpcCredentials {
  pipePath: string
  token: string
}

export function isLocalRpcDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ENGINE_RPC_ENV.disable] === '1'
}

export function createLocalRpcCredentials(
  pid: number = process.pid,
  platform: NodeJS.Platform = process.platform,
  tmpDir: string = os.tmpdir()
): LocalRpcCredentials {
  const suffix = randomBytes(8).toString('hex')
  const token = randomBytes(32).toString('hex')
  const pipePath =
    platform === 'win32'
      ? `\\\\.\\pipe\\aether-rpc-${pid}-${suffix}`
      : path.join(tmpDir, `aether-rpc-${pid}-${suffix}.sock`)
  return { pipePath, token }
}

export interface EngineRpcClientOptions {
  pipePath: string
  token: string
  subscriptions?: readonly EngineRpcSubscription[]
  authTimeoutMs?: number
  defaultTimeoutMs?: number
  reconnectDelaysMs?: readonly number[]
  autoReconnect?: boolean
  onLog?: (level: 'debug' | 'warn' | 'error', message: string) => void
}

export interface EngineRpcCallOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

interface PendingRequest {
  method: string
  written: boolean
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  signal?: AbortSignal
  onAbort?: () => void
}

interface PendingConnect {
  resolve: (auth: EngineRpcAuthResult) => void
  reject: (reason: Error) => void
}

export class EngineRpcClient extends EventEmitter {
  private readonly pipePath: string
  private readonly token: string
  private readonly subscriptions: readonly EngineRpcSubscription[]
  private readonly authTimeoutMs: number
  private readonly defaultTimeoutMs: number
  private readonly reconnectDelaysMs: readonly number[]
  private readonly autoReconnect: boolean
  private readonly onLog?: (level: 'debug' | 'warn' | 'error', message: string) => void

  private socket: net.Socket | null = null
  private ready = false
  private disposed = false
  private authInfo: EngineRpcAuthResult | null = null
  private nextId = 0
  private connectionGeneration = 0
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly receiveParts: Buffer[] = []
  private receiveBytes = 0
  private readonly pending = new Map<number, PendingRequest>()
  private readonly notificationListeners = new Set<(notification: EngineRpcNotification) => void>()
  private connectWaiters: PendingConnect[] = []

  constructor(options: EngineRpcClientOptions) {
    super()
    this.pipePath = options.pipePath
    this.token = options.token
    this.subscriptions = options.subscriptions ?? ENGINE_RPC_DEFAULT_SUBSCRIPTIONS
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    this.reconnectDelaysMs =
      options.reconnectDelaysMs && options.reconnectDelaysMs.length > 0
        ? options.reconnectDelaysMs
        : DEFAULT_RPC_RECONNECT_DELAYS_MS
    this.autoReconnect = options.autoReconnect ?? true
    this.onLog = options.onLog
  }

  isReady(): boolean {
    return this.ready && !this.disposed && this.socket !== null && !this.socket.destroyed
  }

  isDisposed(): boolean {
    return this.disposed
  }

  getAuthInfo(): EngineRpcAuthResult | null {
    return this.authInfo
  }

  getPipePath(): string {
    return this.pipePath
  }

  getPendingCount(): number {
    return this.pending.size
  }

  onNotification(listener: (notification: EngineRpcNotification) => void): () => void {
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  connect(): Promise<EngineRpcAuthResult> {
    if (this.disposed) {
      return Promise.reject(new EngineRpcError('RPC_DISPOSED', 'Local RPC client has been disposed'))
    }
    if (this.ready && this.authInfo) {
      return Promise.resolve(this.authInfo)
    }
    return new Promise<EngineRpcAuthResult>((resolve, reject) => {
      this.connectWaiters.push({ resolve, reject })
      if (!this.socket) {
        this.clearReconnectTimer()
        this.openSocket()
      }
    })
  }

  call<M extends EngineRpcMethod>(
    method: M,
    params?: EngineRpcMethodMap[M]['params'],
    options?: EngineRpcCallOptions
  ): Promise<EngineRpcMethodMap[M]['result']>
  call<R = unknown>(
    method: string,
    params?: unknown,
    options?: EngineRpcCallOptions
  ): Promise<R>
  call(method: string, params?: unknown, options?: EngineRpcCallOptions): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new EngineRpcError('RPC_DISPOSED', 'Local RPC client has been disposed', { sent: false }))
    }
    if (!this.ready || !this.socket || this.socket.destroyed) {
      return Promise.reject(new EngineRpcError('RPC_NOT_READY', 'Local RPC client is not ready', { sent: false }))
    }
    return this.sendRequest(this.socket, method, params, options)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.ready = false
    this.authInfo = null
    this.connectionGeneration += 1
    this.clearReconnectTimer()
    this.resetFrame()

    const socket = this.socket
    this.socket = null
    if (socket) {
      socket.removeAllListeners()
      socket.destroy()
    }

    const error = new EngineRpcError('RPC_DISPOSED', 'Local RPC client disposed', { sent: true })
    this.rejectAllPending(error)
    this.rejectConnectWaiters(new EngineRpcError('RPC_DISPOSED', 'Local RPC client disposed', { sent: false }))
    this.notificationListeners.clear()
  }

  private openSocket(): void {
    if (this.disposed) return
    const generation = ++this.connectionGeneration
    this.ready = false
    this.authInfo = null
    this.resetFrame()

    const socket = net.createConnection(this.pipePath)
    this.socket = socket
    let authRejected = false

    socket.on('connect', () => {
      if (this.disposed || this.connectionGeneration !== generation || this.socket !== socket) {
        socket.destroy()
        return
      }
      void this.authenticate(generation, socket).catch((err) => {
        if (this.disposed || this.connectionGeneration !== generation || this.socket !== socket) return
        const authError =
          err instanceof EngineRpcError
            ? err
            : new EngineRpcError('RPC_AUTH_FAILED', err instanceof Error ? err.message : String(err), {
                sent: true,
                cause: err
              })
        authRejected = authError.code === 'RPC_AUTH_FAILED' || authError.code === 'RPC_REMOTE_ERROR'
        this.onLog?.('warn', `[rpc-client] authentication failed: ${authError.message}`)
        this.emit('authError', authError)
        this.rejectConnectWaiters(authError)
        socket.destroy()
      })
    })

    socket.on('data', (chunk: Buffer) => {
      if (this.disposed || this.connectionGeneration !== generation || this.socket !== socket) return
      this.handleData(chunk, generation, socket)
    })

    socket.on('error', (err: Error) => {
      if (this.disposed || this.connectionGeneration !== generation || this.socket !== socket) return
      this.onLog?.('debug', `[rpc-client] socket error: ${err.message}`)
      this.rejectConnectWaiters(
        new EngineRpcError('RPC_DISCONNECTED', `Local RPC socket error: ${err.message}`, {
          sent: false,
          cause: err
        })
      )
    })

    socket.on('close', () => {
      if (this.disposed || this.connectionGeneration !== generation) return
      if (this.socket === socket) {
        this.socket = null
      }
      const wasReady = this.ready
      this.ready = false
      this.authInfo = null
      this.resetFrame()

      const disconnectErr = new EngineRpcError('RPC_DISCONNECTED', 'Local RPC connection closed', { sent: true })
      this.rejectAllPending(disconnectErr)
      this.rejectConnectWaiters(new EngineRpcError('RPC_DISCONNECTED', 'Local RPC connection closed', { sent: false }))

      if (wasReady) {
        this.emit('disconnected')
      }

      if (this.autoReconnect && !authRejected && !this.disposed) {
        this.scheduleReconnect()
      }
    })
  }

  private async authenticate(generation: number, socket: net.Socket): Promise<void> {
    const rawResult = await this.sendRequest(
      socket,
      'rpc.authenticate',
      {
        token: this.token,
        role: 'control',
        subscriptions: [...this.subscriptions]
      },
      { timeoutMs: this.authTimeoutMs }
    )

    if (this.disposed || this.connectionGeneration !== generation || this.socket !== socket) {
      return
    }

    const result = rawResult as Partial<EngineRpcAuthResult> | null | undefined
    if (!result || result.ok !== true) {
      throw new EngineRpcError('RPC_AUTH_FAILED', 'Engine rejected rpc.authenticate handshake', {
        sent: true,
        rpcData: rawResult
      })
    }

    const authResult: EngineRpcAuthResult = {
      ok: true,
      protocolVersion: typeof result.protocolVersion === 'number' ? result.protocolVersion : 1,
      instanceId: typeof result.instanceId === 'string' ? result.instanceId : '',
      capabilities: result.capabilities ?? []
    }

    this.ready = true
    this.authInfo = authResult
    this.reconnectAttempt = 0
    this.resolveConnectWaiters(authResult)
    this.emit('ready', authResult)
  }

  private sendRequest(
    socket: net.Socket,
    method: string,
    params: unknown,
    options?: EngineRpcCallOptions
  ): Promise<unknown> {
    const signal = options?.signal
    if (signal?.aborted) {
      return Promise.reject(
        new EngineRpcError('RPC_ABORTED', `Local RPC request ${method} was aborted`, {
          sent: false,
          cause: signal.reason
        })
      )
    }

    if (socket.destroyed || !socket.writable) {
      return Promise.reject(new EngineRpcError('RPC_NOT_READY', 'Local RPC socket is not writable', { sent: false }))
    }

    const id = ++this.nextId
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs
    const payload =
      params === undefined
        ? { jsonrpc: '2.0' as const, id, method }
        : { jsonrpc: '2.0' as const, id, method, params }
    const frame = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')

    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = {
        method,
        written: false,
        resolve,
        reject,
        timer: null,
        signal
      }

      const cleanup = (): void => {
        if (entry.timer) {
          clearTimeout(entry.timer)
          entry.timer = null
        }
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener('abort', entry.onAbort)
          entry.onAbort = undefined
        }
      }

      entry.resolve = (value: unknown) => {
        cleanup()
        resolve(value)
      }
      entry.reject = (err: Error) => {
        cleanup()
        reject(err)
      }

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          entry.reject(
            new EngineRpcError('RPC_TIMEOUT', `Local RPC request ${method} timed out after ${timeoutMs}ms`, {
              sent: entry.written
            })
          )
        }, timeoutMs)
      }

      if (signal) {
        entry.onAbort = () => {
          if (!this.pending.delete(id)) return
          entry.reject(
            new EngineRpcError('RPC_ABORTED', `Local RPC request ${method} was aborted`, {
              sent: entry.written,
              cause: signal.reason
            })
          )
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }

      this.pending.set(id, entry)

      try {
        entry.written = true
        socket.write(frame, (err) => {
          if (!err) return
          if (!this.pending.delete(id)) return
          entry.reject(
            new EngineRpcError('RPC_DISCONNECTED', `Local RPC write failed for ${method}: ${err.message}`, {
              sent: true,
              cause: err
            })
          )
        })
      } catch (err) {
        this.pending.delete(id)
        entry.reject(
          new EngineRpcError(
            'RPC_DISCONNECTED',
            `Local RPC write threw for ${method}: ${err instanceof Error ? err.message : String(err)}`,
            { sent: false, cause: err }
          )
        )
      }
    })
  }

  private resetFrame(): void {
    this.receiveParts.length = 0
    this.receiveBytes = 0
  }

  private handleData(chunk: Buffer, generation: number, socket: net.Socket): void {
    // A history snapshot can span hundreds of pipe reads. Scan each byte once
    // and join only a complete frame, never the growing prefix on every read.
    let offset = 0
    while (offset < chunk.length) {
      if (this.disposed || this.connectionGeneration !== generation || this.socket !== socket) return
      const newline = chunk.indexOf(0x0a, offset)
      const end = newline === -1 ? chunk.length : newline
      const bytes = this.receiveBytes + end - offset
      if (bytes > MAX_LINE_BUFFER_BYTES) {
        this.onLog?.('error', '[rpc-client] NDJSON frame exceeded maximum buffer size; closing socket')
        this.resetFrame()
        socket.destroy(new EngineRpcError('RPC_PROTOCOL_ERROR', 'NDJSON frame too large'))
        return
      }
      const part = chunk.subarray(offset, end)
      if (newline === -1) {
        this.receiveParts.push(part)
        this.receiveBytes = bytes
        return
      }
      let line = part
      if (this.receiveBytes) {
        this.receiveParts.push(part)
        line = Buffer.concat(this.receiveParts, bytes)
        this.resetFrame()
      }
      const length = line.at(-1) === 0x0d ? line.length - 1 : line.length
      if (length) this.handleLine(line.toString('utf8', 0, length))
      offset = newline + 1
    }
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>
    try {
      const value = JSON.parse(line)
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        this.onLog?.('warn', '[rpc-client] ignored non-object JSON-RPC frame')
        return
      }
      parsed = value as Record<string, unknown>
    } catch (error) {
      this.onLog?.(
        'warn',
        `[rpc-client] failed to parse NDJSON line: ${error instanceof Error ? error.message : String(error)}`
      )
      return
    }

    const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined && parsed.id !== null
    const method = typeof parsed.method === 'string' ? parsed.method : null

    // Server → Client active notification (has method, no id)
    if (method && !hasId) {
      const notification: EngineRpcNotification = {
        method,
        params: parsed.params
      }
      for (const listener of this.notificationListeners) {
        try {
          listener(notification)
        } catch (err) {
          this.onLog?.(
            'warn',
            `[rpc-client] notification listener error for ${method}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      this.emit('notification', notification)
      return
    }

    // Response to a pending client request
    if (hasId && typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id)
      if (!entry) return
      this.pending.delete(parsed.id)

      if (parsed.error && typeof parsed.error === 'object') {
        const rpcErr = parsed.error as Partial<JsonRpcErrorObject>
        const errorCode: EngineRpcErrorCode =
          entry.method === 'rpc.authenticate' ? 'RPC_AUTH_FAILED' : 'RPC_REMOTE_ERROR'
        entry.reject(
          new EngineRpcError(
            errorCode,
            typeof rpcErr.message === 'string' ? rpcErr.message : `JSON-RPC error on ${entry.method}`,
            {
              sent: true,
              rpcCode: typeof rpcErr.code === 'number' ? rpcErr.code : undefined,
              rpcData: rpcErr.data
            }
          )
        )
        return
      }

      entry.resolve(parsed.result)
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return
    const index = Math.min(this.reconnectAttempt, this.reconnectDelaysMs.length - 1)
    const delayMs = this.reconnectDelaysMs[index]
    this.reconnectAttempt += 1
    this.onLog?.('debug', `[rpc-client] scheduling reconnect attempt ${this.reconnectAttempt} in ${delayMs}ms`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.socket) return
      this.openSocket()
    }, delayMs)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private rejectAllPending(error: EngineRpcError): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      entry.reject(
        new EngineRpcError(error.code, error.message, {
          sent: entry.written,
          cause: error
        })
      )
    }
  }

  private resolveConnectWaiters(auth: EngineRpcAuthResult): void {
    if (this.connectWaiters.length === 0) return
    const waiters = this.connectWaiters
    this.connectWaiters = []
    for (const waiter of waiters) {
      waiter.resolve(auth)
    }
  }

  private rejectConnectWaiters(error: Error): void {
    if (this.connectWaiters.length === 0) return
    const waiters = this.connectWaiters
    this.connectWaiters = []
    for (const waiter of waiters) {
      waiter.reject(error)
    }
  }
}
