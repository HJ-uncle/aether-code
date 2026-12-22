import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import http, { type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

  postMessage(message: MainToUtilityMessage, transfer?: unknown[]): void {
    this.posted.push({ message, ports: transfer ?? [] })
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
      mode: 'local'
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
            : m.events.some((e) => e.type === 'done')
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
      else events.push(msg.event)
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
      mode: 'local'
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
      else flattened.push(msg.event)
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
      mode: 'local'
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
      mode: 'local'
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
})

describe('background-utility protocol: WorkspaceSearchRunner', () => {
  it('executes workspace search and replace preview over the utility channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aether-utility-search-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))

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

    const dir = mkdtempSync(join(tmpdir(), 'aether-utility-verify-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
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

    const dir = mkdtempSync(join(tmpdir(), 'aether-utility-sup-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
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
        mode: 'local'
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

  it('tracks utility stream bridge runtime stats across direct batches, port fallbacks, and main fallbacks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aether-utility-stats-'))
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
    const scriptPath = join(dir, 'background-utility.cjs')
    const content = 'module.exports = {}\n'
    writeFileSync(scriptPath, content, 'utf8')
    const validSha = createHash('sha256').update(content).digest('hex')

    const child = new FakeUtilityChild()
    const supervisor = new BackgroundUtilitySupervisor({
      descriptor: {
        relativePath: 'background-utility.cjs',
        sha256: validSha,
        byteLength: Buffer.byteLength(content, 'utf8')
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
          mode: 'local'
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
})
