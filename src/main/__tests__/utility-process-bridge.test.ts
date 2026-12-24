import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import http, { type Server } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { MessageChannel as NodeMessageChannel } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  MessageChannelMain: class MockElectronMessageChannel {},
  utilityProcess: {
    fork: vi.fn()
  }
}))

import { IPC, type StreamEvent } from '../../shared/ipc'
import * as nativeDiagnostics from '../native-diagnostics'
import { EngineStreamBridge } from '../utility/engine-stream-bridge'
import { SubagentAggregator } from '../utility/subagent-aggregator'
import {
  attachBackgroundUtilityRuntime,
  type UtilityParentPort,
  type UtilityParentPortEvent
} from '../utility/background-utility'
import type {
  MainToUtilityMessage,
  UtilityPortToRendererMessage,
  UtilityToMainMessage
} from '../utility/protocol'
import {
  BackgroundUtilitySupervisor,
  resolveBackgroundUtilityPath,
  verifyBackgroundUtilityBundle,
  type UtilityMessageChannelLike,
  type UtilityProcessLike,
  type UtilityWebContentsLike
} from '../utility/supervisor'
import { resolveRipgrepExecutable, rgProcessEnvironment } from '../search/rg-resolver'

class FakeParentPort extends EventEmitter implements UtilityParentPort {
  readonly sentToMain: UtilityToMainMessage[] = []

  postMessage(message: UtilityToMainMessage): void {
    this.sentToMain.push(message)
    this.emit('to-main', message)
  }

  sendFromMain(data: MainToUtilityMessage, ports?: UtilityParentPortEvent['ports']): void {
    this.emit('message', { data, ports })
  }

  waitForMainMessage<T extends UtilityToMainMessage['type']>(
    type: T,
    predicate?: (msg: Extract<UtilityToMainMessage, { type: T }>) => boolean,
    timeoutMs = 5000
  ): Promise<Extract<UtilityToMainMessage, { type: T }>> {
    const existing = this.sentToMain.find(
      (msg): msg is Extract<UtilityToMainMessage, { type: T }> =>
        msg.type === type && (!predicate || predicate(msg as Extract<UtilityToMainMessage, { type: T }>))
    )
    if (existing) return Promise.resolve(existing)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener('to-main', listener)
        reject(new Error(`Timed out waiting for utility->main message "${type}"`))
      }, timeoutMs)
      const listener = (msg: UtilityToMainMessage): void => {
        if (msg.type !== type) return
        const typed = msg as Extract<UtilityToMainMessage, { type: T }>
        if (predicate && !predicate(typed)) return
        clearTimeout(timer)
        this.removeListener('to-main', listener)
        resolve(typed)
      }
      this.on('to-main', listener)
    })
  }
}

class FakeUtilityChild extends EventEmitter implements UtilityProcessLike {
  readonly posted: Array<{ message: MainToUtilityMessage; ports: unknown[] }> = []
  killed = false
  autoExit = true

  postMessage(message: MainToUtilityMessage, transfer?: unknown[]): void {
    this.posted.push({ message, ports: transfer ?? [] })
    if (message.type === 'shutdown' && this.autoExit) this.emitExit(0)
  }

  kill(): boolean {
    this.killed = true
    return true
  }

  emitExit(code: number): void {
    this.emit('exit', code)
  }

  emitFromUtility(message: UtilityToMainMessage): void {
    this.emit('message', message)
  }
}

class FakeWebContents extends EventEmitter implements UtilityWebContentsLike {
  readonly id: number
  destroyed = false
  readonly portTransfers: Array<{ channel: string; ports: unknown[] }> = []
  readonly sentEvents: Array<{ channel: string; args: unknown[] }> = []

  constructor(id: number) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  postMessage(channel: string, _message: unknown, transfer?: unknown[]): void {
    this.portTransfers.push({ channel, ports: transfer ?? [] })
  }

  send(channel: string, ...args: unknown[]): void {
    this.sentEvents.push({ channel, args })
  }
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: Server; baseUrl: string }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server')
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}` }
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

const cleanupFns: Array<() => Promise<void> | void> = []

function utilityFixture(label: string): string {
  const base = resolve('.e2e-tmp', 'utility-process-bridge')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, label + '-'))
  cleanupFns.push(() => {
    if (dirname(dir) !== base) throw new Error('Invalid utility fixture directory')
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn()
  }
  vi.useRealTimers()
})

describe('background-utility protocol: EngineStreamBridge', () => {
  it('streams SSE frames directly over MessagePort with ack backpressure and zero main-process relay', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      })
      res.write('event: delta\ndata: {"chunk":"first"}\n\n')
      res.write('event: delta\ndata: {"chunk":"second"}\n\n')
      res.write('event: done\ndata: [DONE]\n\n')
      res.end()
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort)
    cleanupFns.push(() => runtime.dispose())

    expect(parentPort.sentToMain[0]).toEqual({ type: 'ready' })

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    const receivedOnRendererPort: UtilityPortToRendererMessage[] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      receivedOnRendererPort.push(msg)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 11 }, [channel.port2])

    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-1',
      streamId: 'chat-1',
      clientId: 11,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: 'hello' }),
      flowControl: 'ack',
      mode: 'embedded'
    })

    // Wait for first frame on renderer MessagePort; second frame must stay paused until acked.
    await vi.waitFor(() => {
      expect(receivedOnRendererPort.length).toBe(1)
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(receivedOnRendererPort.length).toBe(1)

    const first = receivedOnRendererPort[0]
    expect(first.type).toBe('stream-event')
    if (first.type !== 'stream-event') throw new Error('Expected single ack-gated stream-event')
    expect(first.streamId).toBe('chat-1')
    expect(first.event.type).toBe('payload')
    if (first.event.type !== 'payload') throw new Error('Expected SSE payload frame')
    expect(first.event.eventName).toBe('delta')
    expect(first.event.payload).toEqual({ chunk: 'first' })
    expect(typeof first.event.ackId).toBe('string')

    // Acknowledge frame #1 directly through MessagePort (zero main-process IPC).
    channel.port1.postMessage({
      type: 'stream-ack',
      streamId: 'chat-1',
      routeId: 'route-1',
      ackId: first.event.ackId!
    })

    await vi.waitFor(() => {
      expect(receivedOnRendererPort.length).toBe(2)
    })
    const second = receivedOnRendererPort[1]
    if (second.type !== 'stream-event' || second.event.type !== 'payload') {
      throw new Error('Expected second SSE payload frame')
    }
    expect(second.event.payload).toEqual({ chunk: 'second' })
    expect(typeof second.event.ackId).toBe('string')

    channel.port1.postMessage({
      type: 'stream-ack',
      streamId: 'chat-1',
      routeId: 'route-1',
      ackId: second.event.ackId!
    })

    const endMsg = await parentPort.waitForMainMessage('stream-end', (m) => m.routeId === 'route-1')
    expect(endMsg.rejection).toBeUndefined()
    expect(endMsg.metrics).toEqual({
      directPortMessages: 3,
      directPortEvents: 3,
      batchMessages: 0,
      fallbackEvents: 0
    })

    await vi.waitFor(() => {
      expect(
        receivedOnRendererPort.some((m) =>
          m.type === 'stream-event'
            ? m.event.type === 'done'
            : m.type === 'stream-batch' && m.events.some((e) => e.type === 'done')
        )
      ).toBe(true)
    })

    // Main control channel never received per-frame SSE fallback events.
    expect(parentPort.sentToMain.filter((m) => m.type === 'stream-fallback-event')).toHaveLength(0)
  })

  it('aborts an in-flight SSE stream cleanly on stream-abort without emitting an error event', async () => {
    let serverClosed = false
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('event: delta\ndata: {"chunk":"open"}\n\n')
      res.on('close', () => {
        serverClosed = true
      })
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort)
    cleanupFns.push(() => runtime.dispose())

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    const events: StreamEvent[] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      if (msg.type === 'stream-batch') events.push(...msg.events)
      else if (msg.type === 'stream-event') events.push(msg.event)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 22 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-abort',
      streamId: 'chat-abort',
      clientId: 22,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: '{}',
      mode: 'embedded'
    })

    await vi.waitFor(() => {
      expect(events.length).toBe(1)
    })

    parentPort.sendFromMain({ type: 'stream-abort', routeId: 'route-abort' })
    await parentPort.waitForMainMessage('stream-end', (m) => m.routeId === 'route-abort')
    await vi.waitFor(() => {
      expect(serverClosed).toBe(true)
    })

    expect(events.some((e) => e.type === 'error')).toBe(false)
  })

  it('coalesces high-frequency non-ack SSE payloads into stream-batch frames in strict order', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      })
      let chunk = ''
      for (let i = 1; i <= 10; i += 1) {
        chunk += `event: delta\ndata: {"seq":${i}}\n\n`
      }
      chunk += 'event: done\ndata: [DONE]\n\n'
      res.end(chunk)
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort)
    cleanupFns.push(() => runtime.dispose())

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    const portMessages: UtilityPortToRendererMessage[] = []
    const flattened: StreamEvent[] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      portMessages.push(msg)
      if (msg.type === 'stream-batch') flattened.push(...msg.events)
      else if (msg.type === 'stream-event') flattened.push(msg.event)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 33 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-batch',
      streamId: 'chat-batch',
      clientId: 33,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: '{}',
      mode: 'embedded'
    })

    const endMsg = await parentPort.waitForMainMessage('stream-end', (m) => m.routeId === 'route-batch')
    await vi.waitFor(() => {
      expect(flattened).toHaveLength(11)
    })

    // Coalesced into stream-batch message(s) rather than 11 individual IPC/port posts.
    expect(portMessages.length).toBeLessThan(11)
    expect(portMessages.some((m) => m.type === 'stream-batch')).toBe(true)
    expect(parentPort.sentToMain.filter((m) => m.type === 'stream-fallback-event')).toHaveLength(0)

    const seqs = flattened
      .filter((e): e is Extract<StreamEvent, { type: 'payload' }> => e.type === 'payload')
      .map((e) => (e.payload as { seq: number }).seq)
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(flattened[10]).toEqual({ streamId: 'chat-batch', type: 'done' })
    expect(endMsg.metrics).toMatchObject({
      directPortEvents: 11,
      fallbackEvents: 0
    })
    expect(endMsg.metrics!.directPortMessages).toBeLessThan(11)
    expect(endMsg.metrics!.batchMessages).toBeGreaterThanOrEqual(1)
  })

  it('flushes stream-batch immediately when maxBatchSize is reached without waiting for batchWindowMs', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'event: delta\ndata: {"i":1}\n\n' +
          'event: delta\ndata: {"i":2}\n\n' +
          'event: delta\ndata: {"i":3}\n\n'
      )
      // Keep connection open so only maxBatchSize can trigger immediate flush before 5000ms timer.
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort, {
      batchWindowMs: 5000,
      maxBatchSize: 3
    })
    cleanupFns.push(() => runtime.dispose())

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    const portMessages: UtilityPortToRendererMessage[] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      portMessages.push(msg)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 44 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-max-batch',
      streamId: 'chat-max-batch',
      clientId: 44,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: '{}',
      mode: 'embedded'
    })

    await vi.waitFor(() => {
      expect(portMessages).toHaveLength(1)
    })
    expect(portMessages[0].type).toBe('stream-batch')
    if (portMessages[0].type === 'stream-batch') {
      expect(portMessages[0].events).toHaveLength(3)
    }

    parentPort.sendFromMain({ type: 'stream-abort', routeId: 'route-max-batch' })
    await parentPort.waitForMainMessage('stream-end', (m) => m.routeId === 'route-max-batch')
  })

  it('isolates synchronous and async onStreamEvent failures without interrupting SSE delivery', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      })
      res.write('event: delta\ndata: {"chunk":"first"}\n\n')
      res.write('event: delta\ndata: {"chunk":"second"}\n\n')
      res.write('event: done\ndata: [DONE]\n\n')
      res.end()
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const reported: Array<{ message: string; eventType: StreamEvent['type'] }> = []
    const mainMessages: UtilityToMainMessage[] = []
    const bridge = new EngineStreamBridge({
      postToMain: (msg) => mainMessages.push(msg),
      batchWindowMs: 0,
      onStreamEvent: (_clientId, event) => {
        if (event.type === 'payload') {
          const chunk = (event.payload as { chunk?: string }).chunk
          if (chunk === 'first') throw new Error('sync observer boom')
          if (chunk === 'second') return Promise.reject(new Error('async observer boom'))
        }
        return undefined
      },
      onStreamEventError: (error, context) => {
        reported.push({
          message: error instanceof Error ? error.message : String(error),
          eventType: context.eventType
        })
        throw new Error('diagnostic hook boom')
      }
    })

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      bridge.abortAll()
      channel.port1.close()
      channel.port2.close()
    })

    const events: StreamEvent[] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      if (msg.type === 'stream-event') events.push(msg.event)
      if (msg.type === 'stream-batch') events.push(...msg.events)
    })

    bridge.attachClient(55, channel.port2)
    bridge.startStream({
      type: 'stream-start',
      routeId: 'route-observer-error',
      streamId: 'chat-observer-error',
      clientId: 55,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: '{}',
      mode: 'embedded'
    })

    await vi.waitFor(() => {
      expect(mainMessages.some((m) => m.type === 'stream-end' && m.routeId === 'route-observer-error')).toBe(true)
      expect(reported).toHaveLength(2)
    })

    expect(events.filter((e) => e.type === 'error')).toHaveLength(0)
    expect(events.filter((e) => e.type === 'payload').map((e) => e.payload)).toEqual([
      { chunk: 'first' },
      { chunk: 'second' }
    ])
    expect(events.at(-1)?.type).toBe('done')
    expect(reported).toEqual([
      { message: 'sync observer boom', eventType: 'payload' },
      { message: 'async observer boom', eventType: 'payload' }
    ])
  })

  it('isolates SubagentAggregator.ingestStreamEvent throws inside attachBackgroundUtilityRuntime', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache'
      })
      res.write('event: delta\ndata: {"chunk":"alive-1"}\n\n')
      res.write('event: delta\ndata: {"chunk":"alive-2"}\n\n')
      res.write('event: done\ndata: [DONE]\n\n')
      res.end()
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const spy = vi.spyOn(SubagentAggregator.prototype, 'ingestStreamEvent').mockImplementation(() => {
      throw new Error('aggregator crash')
    })
    cleanupFns.push(() => spy.mockRestore())

    const observerErrors: Array<{ clientId: number; eventType: string; message: string }> = []
    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort, {
      batchWindowMs: 0,
      onStreamObserverError: (error, context) => {
        observerErrors.push({
          clientId: context.clientId,
          eventType: context.eventType,
          message: error instanceof Error ? error.message : String(error)
        })
      }
    })
    cleanupFns.push(() => runtime.dispose())

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    const events: StreamEvent[] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      if (msg.type === 'stream-event') events.push(msg.event)
      if (msg.type === 'stream-batch') events.push(...msg.events)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 66 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-runtime-isolate',
      streamId: 'chat-runtime-isolate',
      clientId: 66,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
      body: '{}',
      mode: 'embedded'
    })

    await parentPort.waitForMainMessage('stream-end', (m) => m.routeId === 'route-runtime-isolate')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'done')).toBe(true)
    })

    expect(events.filter((e) => e.type === 'error')).toHaveLength(0)
    expect(events.filter((e) => e.type === 'payload').map((e) => e.payload)).toEqual([
      { chunk: 'alive-1' },
      { chunk: 'alive-2' }
    ])
    expect(observerErrors.length).toBeGreaterThanOrEqual(3)
    expect(observerErrors.every((e) => e.clientId === 66 && e.message === 'aggregator crash')).toBe(true)
  })
})

describe('background-utility protocol: WorkspaceSearchRunner', () => {
  it('executes workspace search and replace preview over the utility channel', async () => {
    const dir = utilityFixture('search')

    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'ignored_dir'), { recursive: true })
    writeFileSync(
      join(dir, 'src', 'sample.ts'),
      'const greeting = "你好 targetToken"\nconst second = "targetToken again"\n',
      'utf8'
    )
    writeFileSync(join(dir, 'ignored_dir', 'skip.ts'), 'const ignored = "targetToken"\n', 'utf8')

    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort)
    cleanupFns.push(() => runtime.dispose())

    const rg = resolveRipgrepExecutable()
    const tools = {
      rg: rg
        ? {
            path: rg.path,
            supportsPcre2: rg.supportsPcre2,
            env: toStringEnv(rgProcessEnvironment())
          }
        : null,
      git: null
    }

    const searchOptions = {
      caseSensitive: true,
      wholeWord: false,
      useRegex: false,
      include: '',
      exclude: ''
    }

    parentPort.sendFromMain({
      type: 'search-workspace',
      requestId: 'req-search-1',
      root: dir,
      query: 'targetToken',
      options: searchOptions,
      excludes: { ignored_dir: true },
      tools
    })

    const searchReply = await parentPort.waitForMainMessage(
      'search-result',
      (m) => m.requestId === 'req-search-1'
    )
    expect(searchReply.error).toBeUndefined()
    expect(searchReply.outcome?.hits).toHaveLength(2)
    expect(searchReply.outcome?.hits.map((h) => h.path)).toEqual(['src/sample.ts', 'src/sample.ts'])
    expect(['rg', 'scan']).toContain(searchReply.outcome?.strategy)
    if (searchReply.outcome?.strategy === 'rg') {
      // Verify UTF-8 -> UTF-16 column conversion after multi-byte Chinese characters "你好 "
      expect(searchReply.outcome.hits[0].column).toBe('const greeting = "你好 '.length + 1)
      expect(searchReply.outcome.hits[0].length).toBe('targetToken'.length)
    }

    parentPort.sendFromMain({
      type: 'preview-replace',
      requestId: 'req-preview-1',
      root: dir,
      query: 'targetToken',
      replaceText: 'renamedToken',
      options: searchOptions,
      excludes: { ignored_dir: true },
      tools
    })

    const previewReply = await parentPort.waitForMainMessage(
      'preview-replace-result',
      (m) => m.requestId === 'req-preview-1'
    )
    expect(previewReply.error).toBeUndefined()
    expect(previewReply.outcome?.total).toBe(2)
    expect(previewReply.outcome?.files).toHaveLength(1)
    expect(previewReply.outcome?.files[0].path).toBe('src/sample.ts')
    expect(previewReply.outcome?.files[0].lines[0].after).toContain('你好 renamedToken')
  })
})

describe('BackgroundUtilitySupervisor: security, crash backoff, port rebind & fallback', () => {
  it('resolves unpacked path in packaged mode and rejects tampered or non-regular files', () => {
    const packagedPath = resolveBackgroundUtilityPath(
      { relativePath: 'background-utility.cjs', sha256: 'deadbeef' },
      'C:\\Program Files\\Aether\\resources\\app.asar\\out\\main',
      true
    )
    expect(packagedPath).toContain('app.asar.unpacked')
    expect(packagedPath).toContain('background-utility.cjs')

    const dir = utilityFixture('verify')
    const scriptPath = join(dir, 'background-utility.cjs')
    writeFileSync(scriptPath, 'console.log("ok")\n', 'utf8')
    const validSha = createHash('sha256').update('console.log("ok")\n', 'utf8').digest('hex')

    expect(() => verifyBackgroundUtilityBundle(scriptPath, validSha)).not.toThrow()
    expect(() => verifyBackgroundUtilityBundle(scriptPath, '0'.repeat(64))).toThrow(/SHA-256 mismatch/)
    expect(() => verifyBackgroundUtilityBundle(dir, validSha)).toThrow(/regular non-symlink file/)

    const forkSpy = vi.fn()
    const errorLogger = vi.fn()
    const supervisor = new BackgroundUtilitySupervisor({
      descriptor: { relativePath: 'background-utility.cjs', sha256: '0'.repeat(64) },
      baseDir: dir,
      isPackaged: () => false,
      fork: forkSpy,
      logger: { warn: vi.fn(), error: errorLogger }
    })

    expect(supervisor.ensureStarted()).toBeNull()
    expect(forkSpy).not.toHaveBeenCalled()
    expect(errorLogger).toHaveBeenCalled()
  })

  it('restarts with exponential backoff, rebinds WebContents ports, cleans up in-flight streams, and enters cooldown after >3 crashes in 60s', () => {
    vi.useFakeTimers()

    const dir = utilityFixture('sup')
    const scriptPath = join(dir, 'background-utility.cjs')
    const content = '/* fake bundle */\n'
    writeFileSync(scriptPath, content, 'utf8')
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex')

    let now = 10_000
    const spawnedChildren: FakeUtilityChild[] = []
    const warnLogs: unknown[][] = []

    const supervisor = new BackgroundUtilitySupervisor({
      descriptor: { relativePath: 'background-utility.cjs', sha256 },
      baseDir: dir,
      isPackaged: () => false,
      now: () => now,
      baseRestartDelayMs: 100,
      cooldownMs: 60_000,
      fork: () => {
        const child = new FakeUtilityChild()
        spawnedChildren.push(child)
        return child
      },
      createMessageChannel: () =>
        ({
          port1: { kind: 'port1' },
          port2: { kind: 'port2' }
        }) as unknown as UtilityMessageChannelLike,
      logger: {
        warn: (...args) => warnLogs.push(args),
        error: vi.fn()
      }
    })
    cleanupFns.push(() => supervisor.dispose())

    const wc = new FakeWebContents(7)
    expect(supervisor.attachClient(wc)).toBe(true)
    expect(spawnedChildren).toHaveLength(1)
    expect(wc.portTransfers).toHaveLength(1)
    expect(wc.portTransfers[0].channel).toBe(IPC.event.utilityPort)

    // Register an in-flight stream and simulate crash #1 -> backoff 100ms.
    const onCrash = vi.fn()
    const started = supervisor.startStream(
      wc,
      {
        routeId: 'route-crash',
        streamId: 'chat-crash',
        url: 'http://127.0.0.1:9999/api/v1/chat',
        method: 'POST',
        headers: {},
        body: '{}',
        mode: 'embedded'
      },
      {
        onEnd: vi.fn(),
        onFallbackEvent: vi.fn(),
        onCrash
      }
    )
    expect(started).toBe(true)

    spawnedChildren[0].emitExit(1)
    expect(onCrash).toHaveBeenCalledTimes(1)
    expect(supervisor.isRunning()).toBe(false)

    // Advance 99ms -> not restarted yet; at 100ms -> restarted & port rebound.
    now += 99
    vi.advanceTimersByTime(99)
    expect(spawnedChildren).toHaveLength(1)
    now += 1
    vi.advanceTimersByTime(1)
    expect(spawnedChildren).toHaveLength(2)
    expect(wc.portTransfers).toHaveLength(2)
    expect(
      spawnedChildren[1].posted.some(
        (p) => p.message.type === 'attach-client' && p.message.clientId === 7 && p.ports.length === 1
      )
    ).toBe(true)

    // Crash #2 -> backoff 300ms.
    spawnedChildren[1].emitExit(1)
    now += 299
    vi.advanceTimersByTime(299)
    expect(spawnedChildren).toHaveLength(2)
    now += 1
    vi.advanceTimersByTime(1)
    expect(spawnedChildren).toHaveLength(3)
    expect(wc.portTransfers).toHaveLength(3)

    // Crash #3 -> backoff 900ms.
    spawnedChildren[2].emitExit(1)
    now += 899
    vi.advanceTimersByTime(899)
    expect(spawnedChildren).toHaveLength(3)
    now += 1
    vi.advanceTimersByTime(1)
    expect(spawnedChildren).toHaveLength(4)
    expect(wc.portTransfers).toHaveLength(4)

    // Crash #4 within 60s window -> exceeds limit (3), enters cooldown and falls back cleanly.
    spawnedChildren[3].emitExit(1)
    expect(supervisor.isInCooldown()).toBe(true)
    expect(supervisor.ensureStarted()).toBeNull()
    expect(
      supervisor.searchWorkspace(
        dir,
        'test',
        { caseSensitive: false, wholeWord: false, useRegex: false, include: '', exclude: '' },
        {},
        {}
      )
    ).toBeNull()
    expect(warnLogs.some((args) => String(args[0]).includes('cooldown'))).toBe(true)

    // Advancing past cooldown recovers cleanly on next call.
    now += 60_001
    expect(supervisor.isInCooldown()).toBe(false)
    expect(supervisor.ensureStarted()).not.toBeNull()
    expect(spawnedChildren).toHaveLength(5)
  })

  function pendingShutdown() {
    const dir = utilityFixture('shutdown')
    const content = '/* isolated shutdown fixture */'
    writeFileSync(join(dir, 'background-utility.cjs'), content)
    const child = new FakeUtilityChild()
    child.autoExit = false
    const supervisor = new BackgroundUtilitySupervisor({
      descriptor: { relativePath: 'background-utility.cjs', sha256: createHash('sha256').update(content).digest('hex') },
      baseDir: dir, isPackaged: () => false, fork: () => child
    })
    expect(supervisor.ensureStarted()).toBe(child)
    return { child, supervisor }
  }

  it('waits for the utility to flush session edits before exiting, without killing it', async () => {
    const { child, supervisor } = pendingShutdown()
    const closing = supervisor.dispose()
    expect(child.posted.at(-1)?.message.type).toBe('shutdown')
    expect(child.killed).toBe(false)
    expect(supervisor.dispose()).toBe(closing)
    expect(supervisor.ensureStarted()).toBeNull()
    const done = vi.fn()
    void closing.then(done)
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    child.emitExit(0)
    await closing
    expect(done).toHaveBeenCalledOnce()
    expect(child.killed).toBe(false)
  })

  it('rejects failed shutdown delivery or an abnormal exit rather than reporting a clean save', async () => {
    const delivery = pendingShutdown()
    vi.spyOn(delivery.child, 'postMessage').mockImplementationOnce(() => { throw new Error('channel closed') })
    await expect(delivery.supervisor.dispose()).rejects.toThrow('channel closed')
    expect(delivery.child.killed).toBe(true)
    const crashed = pendingShutdown()
    const closing = crashed.supervisor.dispose()
    crashed.child.emitExit(1)
    await expect(closing).rejects.toThrow('exited during shutdown: 1')
    expect(crashed.child.killed).toBe(false)
  })

  it('bounds shutdown if the utility cannot acknowledge its final write', async () => {
    vi.useFakeTimers()
    const { child, supervisor } = pendingShutdown()
    const failed = expect(supervisor.dispose()).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(3000)
    await failed
    expect(child.killed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('tracks utility stream bridge runtime stats across direct batches, port fallbacks, and main fallbacks', () => {
    const dir = utilityFixture('stats')
    const scriptPath = join(dir, 'background-utility.cjs')
    const content = 'module.exports = {}\n'
    writeFileSync(scriptPath, content, 'utf8')
    const validSha = createHash('sha256').update(content).digest('hex')

    const child = new FakeUtilityChild()
    const supervisor = new BackgroundUtilitySupervisor({
      descriptor: {
        relativePath: 'background-utility.cjs',
        sha256: validSha
      },
      baseDir: dir,
      isPackaged: () => false,
      fork: () => child,
      createMessageChannel: () =>
        ({
          port1: { kind: 'port1' },
          port2: { kind: 'port2' }
        }) as unknown as UtilityMessageChannelLike
    })
    cleanupFns.push(() => supervisor.dispose())

    const wc = new FakeWebContents(9)
    const onFallback = vi.fn()
    const onEnd = vi.fn()
    expect(
      supervisor.startStream(
        wc,
        {
          routeId: 'route-stats-1',
          streamId: 'stream-stats-1',
          url: 'http://127.0.0.1:9999/api/v1/chat',
          method: 'POST',
          headers: {},
          body: '{}',
          mode: 'embedded'
        },
        { onEnd, onFallbackEvent: onFallback, onCrash: vi.fn() }
      )
    ).toBe(true)

    expect(supervisor.getStreamBridgeStats()).toMatchObject({
      utilityRunning: true,
      inCooldown: false,
      boundClients: 1,
      utilityActiveStreams: 1,
      utilityStreamsStarted: 1,
      mainFallbackStreamsStarted: 0
    })

    child.emitFromUtility({
      type: 'stream-fallback-event',
      routeId: 'route-stats-1',
      streamId: 'stream-stats-1',
      clientId: 9,
      event: { streamId: 'stream-stats-1', type: 'done' }
    })
    child.emitFromUtility({
      type: 'stream-end',
      routeId: 'route-stats-1',
      streamId: 'stream-stats-1',
      clientId: 9,
      metrics: {
        directPortMessages: 4,
        directPortEvents: 25,
        batchMessages: 3,
        fallbackEvents: 1
      }
    })
    supervisor.recordMainFallbackStream()

    expect(onFallback).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(supervisor.getStreamBridgeStats()).toEqual({
      utilityRunning: true,
      inCooldown: false,
      boundClients: 1,
      utilityActiveStreams: 0,
      utilityStreamsStarted: 1,
      mainFallbackStreamsStarted: 1,
      directPortMessages: 4,
      directPortEvents: 25,
      batchMessages: 3,
      portFallbackEvents: 1
    })
  })

  it('records native diagnostics for 40902, premature EOF, and SSE snapshot-required stream endings', async () => {
    const requestId = '11111111-2222-3333-4444-555555555555'
    const { server, baseUrl } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/chat/stream-40902') {
        res.writeHead(409, { 'Content-Type': 'application/json', 'x-request-id': requestId })
        res.end(JSON.stringify({ code: 40902, message: 'snapshot_required' }))
        return
      }
      if (url.pathname === '/chat/stream-eof') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.write('event: delta\ndata: {"chunk":"partial"}\n\n')
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write('data: {"code":"snapshot_required"}\n\n')
      res.end()
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const mainMessages: UtilityToMainMessage[] = []
    const bridge = new EngineStreamBridge({
      postToMain: (msg) => mainMessages.push(msg),
      batchWindowMs: 0
    })
    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      bridge.abortAll()
      channel.port1.close()
      channel.port2.close()
    })
    bridge.attachClient(77, channel.port2)

    const cases = [
      { routeId: 'r-40902', path: '/chat/stream-40902?sessionId=secret-session' },
      { routeId: 'r-eof', path: '/chat/stream-eof?sessionId=secret-session' },
      { routeId: 'r-sse-snap', path: '/chat/stream-snap?sessionId=secret-session' }
    ]
    for (const item of cases) {
      bridge.startStream({
        type: 'stream-start',
        routeId: item.routeId,
        streamId: `s-${item.routeId}`,
        clientId: 77,
        url: `${baseUrl}${item.path}`,
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        mode: 'embedded'
      })
    }

    await vi.waitFor(() => {
      expect(mainMessages.filter((m) => m.type === 'stream-end')).toHaveLength(3)
    })

    const ends = mainMessages.filter((m) => m.type === 'stream-end')
    expect(ends.find((m) => m.routeId === 'r-40902')?.diagnostic).toMatchObject({
      mode: 'embedded',
      method: 'GET',
      path: '/chat/stream-40902',
      outcome: 'snapshot-required-http',
      status: 409,
      code: 40902,
      reason: 'retention-gap',
      requestId,
      eventCount: 0
    })
    expect(ends.find((m) => m.routeId === 'r-eof')?.diagnostic).toMatchObject({
      mode: 'embedded',
      method: 'GET',
      path: '/chat/stream-eof',
      outcome: 'premature-eof',
      eventCount: 1
    })
    expect(ends.find((m) => m.routeId === 'r-sse-snap')?.diagnostic).toMatchObject({
      mode: 'embedded',
      method: 'GET',
      path: '/chat/stream-snap',
      outcome: 'snapshot-required-sse',
      reason: 'retention-gap',
      eventCount: 0
    })

    const diagSpy = vi.spyOn(nativeDiagnostics, 'recordNativeDiagnostic').mockImplementation(() => undefined)
    cleanupFns.push(() => diagSpy.mockRestore())

    const dir = utilityFixture('diag')
    const scriptPath = join(dir, 'background-utility.cjs')
    const content = 'module.exports = {}\n'
    writeFileSync(scriptPath, content, 'utf8')
    const validSha = createHash('sha256').update(content).digest('hex')

    const child = new FakeUtilityChild()
    const supervisor = new BackgroundUtilitySupervisor({
      descriptor: {
        relativePath: 'background-utility.cjs',
        sha256: validSha
      },
      baseDir: dir,
      fork: () => child,
      createMessageChannel: () =>
        ({
          port1: { id: 'p1' },
          port2: { id: 'p2' }
        }) as unknown as UtilityMessageChannelLike,
      isPackaged: () => false,
      baseRestartDelayMs: 60_000,
      logger: { warn: vi.fn(), error: vi.fn() }
    })
    cleanupFns.push(() => supervisor.dispose())

    const wc = new FakeWebContents(10)
    expect(
      supervisor.startStream(
        wc,
        {
          routeId: 'r-diag-sup',
          streamId: 's-diag-sup',
          url: 'http://127.0.0.1:9999/chat/stream',
          method: 'GET',
          headers: {},
          mode: 'embedded'
        },
        { onEnd: vi.fn(), onFallbackEvent: vi.fn(), onCrash: vi.fn() }
      )
    ).toBe(true)

    for (const end of ends) {
      child.emitFromUtility({ ...end, routeId: 'r-unknown-after-end' })
    }
    child.emitExit(137)

    const events = diagSpy.mock.calls.map(([event, details]) => ({ event, details }))
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'engine-stream-snapshot-required',
          details: expect.objectContaining({ source: 'http', status: 409, code: 40902, requestId })
        }),
        expect.objectContaining({
          event: 'engine-stream-premature-eof',
          details: expect.objectContaining({ path: '/chat/stream-eof', eventCount: 1 })
        }),
        expect.objectContaining({
          event: 'engine-stream-snapshot-required',
          details: expect.objectContaining({ source: 'sse', path: '/chat/stream-snap' })
        }),
        expect.objectContaining({
          event: 'background-utility-exit',
          details: expect.objectContaining({ code: 137, activeStreams: 1 })
        }),
        expect.objectContaining({
          event: 'background-utility-restart-scheduled',
          details: expect.objectContaining({ crashCount: 1, lastCode: 137 })
        })
      ])
    )
  })
})
