import { EventEmitter } from 'node:events'
import http, { type Server } from 'node:http'
import { MessageChannel as NodeMessageChannel } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SubagentRunView } from '../../shared/subagent'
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

class FakeParentPort extends EventEmitter implements UtilityParentPort {
  readonly sentToMain: UtilityToMainMessage[] = []

  postMessage(message: UtilityToMainMessage): void {
    this.sentToMain.push(message)
    this.emit('to-main', message)
  }

  sendFromMain(data: MainToUtilityMessage, ports?: UtilityParentPortEvent['ports']): void {
    this.emit('message', { data, ports })
  }
}

function makeSummaryView(
  runId: string,
  seq: number,
  status: SubagentRunView['status'] = 'running',
  sessionId = 'session-p1'
): SubagentRunView {
  return {
    schemaVersion: 2,
    view: 'summary',
    runId,
    tenantId: 'tenant-1',
    rootSessionId: sessionId,
    parentSessionId: sessionId,
    parentConversationId: 'turn-1',
    parentMessageId: 'msg-1',
    parentToolCallId: `tool-${runId}`,
    childSessionId: `child-${runId}`,
    agentId: 'research',
    agentName: 'research',
    task: `task ${runId}`,
    description: `desc ${runId}`,
    modelId: 'test-model',
    usage: {},
    status,
    createdAt: 1000,
    startedAt: 1000,
    updatedAt: 1000 + seq * 10,
    lastSeq: seq,
    toolCalls: [],
    toolCount: 0,
    activeToolCount: 0,
    coverage: {
      asOfSeq: seq,
      toolCount: 0,
      includedToolCount: 0,
      activeToolCount: 0,
      includedActiveToolCount: 0,
      ids: [],
      hasMore: false,
      truncated: false,
      completeness: 'complete'
    }
  }
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: Server; baseUrl: string }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind test HTTP server')
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}` }
}

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn()
  }
})

describe('P1 Stage 2: SubagentAggregator in utilityProcess', () => {
  it('reduces stream subagentEvent frames, coalesces same-status deltas, and flushes terminal transitions immediately', async () => {
    const { server, baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      // seq 1 creates the run -> immediate patch
      res.write(
        `event: subagent\ndata: ${JSON.stringify({
          subagentEvent: {
            schemaVersion: 2,
            kind: 'snapshot',
            runId: 'run-stream-1',
            seq: 1,
            view: makeSummaryView('run-stream-1', 1, 'running')
          }
        })}\n\n`
      )
      // seq 2..4 same-status running updates -> coalesced
      for (const seq of [2, 3, 4]) {
        res.write(
          `event: subagent\ndata: ${JSON.stringify({
            subagentEvent: {
              schemaVersion: 2,
              kind: 'snapshot',
              runId: 'run-stream-1',
              seq,
              view: makeSummaryView('run-stream-1', seq, 'running')
            }
          })}\n\n`
        )
      }
      // seq 5 terminal transition -> flushes immediately
      res.write(
        `event: subagent\ndata: ${JSON.stringify({
          subagentEvent: {
            schemaVersion: 2,
            kind: 'snapshot',
            runId: 'run-stream-1',
            seq: 5,
            view: makeSummaryView('run-stream-1', 5, 'succeeded')
          }
        })}\n\n`
      )
      res.write('event: done\ndata: [DONE]\n\n')
      res.end()
    })
    cleanupFns.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const parentPort = new FakeParentPort()
    const runtime = attachBackgroundUtilityRuntime(parentPort, {
      subagentPatchWindowMs: 80
    })
    cleanupFns.push(() => runtime.dispose())

    const channel = new NodeMessageChannel()
    cleanupFns.push(() => {
      channel.port1.close()
      channel.port2.close()
    })

    const patches: Extract<UtilityPortToRendererMessage, { type: 'subagent-patch' }>['patch'][] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      if (msg.type === 'subagent-patch') patches.push(msg.patch)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 101 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-sub-1',
      streamId: 'chat-sub-1',
      clientId: 101,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream', 'x-aether-subagent-protocol': '2' },
      body: '{}',
      mode: 'local'
    })

    await vi.waitFor(() => {
      expect(patches.some((p) => p.updatedRuns.some((r) => r.status === 'succeeded' && r.lastSeq === 5))).toBe(true)
    })

    // 5 wire events should have been coalesced into <= 2 patches (creation + coalesced terminal flush).
    expect(patches.length).toBeLessThanOrEqual(2)
    expect(patches.at(-1)?.source).toBe('stream')
    expect(patches.at(-1)?.updatedRuns[0].lastSeq).toBe(5)
    expect(patches.at(-1)?.updatedRuns[0].status).toBe('succeeded')
  })

  it('silently recovers sequence gaps in utilityProcess and pushes reconciled summary patch', async () => {
    let summaryRequests = 0
    const { server, baseUrl } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/v1/subagent/runs/run-gap-1')) {
        summaryRequests += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: makeSummaryView('run-gap-1', 6, 'running') }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      // seq 1 establishes baseline, then delta with baseSeq=5 triggers a gap!
      res.write(
        `event: subagent\ndata: ${JSON.stringify({
          subagentEvent: {
            schemaVersion: 2,
            kind: 'snapshot',
            runId: 'run-gap-1',
            seq: 1,
            view: makeSummaryView('run-gap-1', 1, 'running')
          }
        })}\n\n`
      )
      res.write(
        `event: subagent\ndata: ${JSON.stringify({
          subagentEvent: {
            schemaVersion: 2,
            kind: 'usage.updated',
            runId: 'run-gap-1',
            seq: 6,
            baseSeq: 5,
            identity: {
              tenantId: 'tenant-1',
              rootSessionId: 'session-p1',
              parentSessionId: 'session-p1',
              parentConversationId: 'turn-1',
              parentMessageId: 'msg-1',
              parentToolCallId: 'tool-run-gap-1',
              childSessionId: 'child-run-gap-1'
            },
            headerPatch: { updatedAt: 1060 }
          }
        })}\n\n`
      )
      res.write('event: done\ndata: [DONE]\n\n')
      res.end()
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

    const patches: Extract<UtilityPortToRendererMessage, { type: 'subagent-patch' }>['patch'][] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      if (msg.type === 'subagent-patch') patches.push(msg.patch)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 102 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'stream-start',
      routeId: 'route-gap',
      streamId: 'chat-gap',
      clientId: 102,
      url: `${baseUrl}/api/v1/chat`,
      method: 'POST',
      headers: { Accept: 'text/event-stream', 'x-aether-subagent-protocol': '2' },
      body: '{}',
      mode: 'local'
    })

    await vi.waitFor(() => {
      expect(patches.some((p) => p.source === 'recovery' && p.updatedRuns[0]?.lastSeq === 6)).toBe(true)
    })
    expect(summaryRequests).toBe(1)
  })

  it('polls watched session directory, sends minimal diff patches only on changes, and stops cleanly on unwatch', async () => {
    let pollCount = 0
    const { server, baseUrl } = await startServer((req, res) => {
      if (req.url?.startsWith('/api/v1/subagent/runs?')) {
        pollCount += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        // Poll 1: run-1 seq 1 & run-2 seq 1
        // Poll 2: identical data -> must emit ZERO patches
        // Poll 3+: run-2 advances to seq 2 succeeded -> must emit ONLY run-2
        const runs =
          pollCount <= 2
            ? [makeSummaryView('run-1', 1, 'running'), makeSummaryView('run-2', 1, 'running')]
            : [makeSummaryView('run-1', 1, 'running'), makeSummaryView('run-2', 2, 'succeeded')]
        res.end(
          JSON.stringify({
            data: {
              schemaVersion: 2,
              runs,
              listComplete: true,
              hasMore: false
            }
          })
        )
        return
      }
      if (req.url?.startsWith('/api/v1/subagent/runs/run-lifecycle')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: makeSummaryView('run-lifecycle', 3, 'succeeded') }))
        return
      }
      res.writeHead(404)
      res.end()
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

    const patches: Extract<UtilityPortToRendererMessage, { type: 'subagent-patch' }>['patch'][] = []
    channel.port1.on('message', (msg: UtilityPortToRendererMessage) => {
      if (msg.type === 'subagent-patch') patches.push(msg.patch)
    })

    parentPort.sendFromMain({ type: 'attach-client', clientId: 103 }, [channel.port2])
    parentPort.sendFromMain({
      type: 'subagent-watch',
      clientId: 103,
      sessionId: 'session-p1',
      baseUrl,
      headers: { Authorization: 'Bearer test-token' },
      protocol: 2,
      intervalMs: 120
    })

    // Wait until poll #3 has delivered the diff patch for run-2 only.
    await vi.waitFor(() => {
      expect(pollCount).toBeGreaterThanOrEqual(3)
      expect(patches.length).toBeGreaterThanOrEqual(2)
    })

    // First patch contains both initial runs; second patch contains ONLY changed run-2 (poll #2 emitted 0 patches).
    expect(patches[0].source).toBe('poll')
    expect(patches[0].updatedRuns.map((r) => r.runId).sort()).toEqual(['run-1', 'run-2'])
    expect(patches[1].source).toBe('poll')
    expect(patches[1].updatedRuns.map((r) => r.runId)).toEqual(['run-2'])
    expect(patches[1].updatedRuns[0].status).toBe('succeeded')

    // Lifecycle RPC notification triggers background fetch & patch push.
    parentPort.sendFromMain({
      type: 'subagent-lifecycle',
      runId: 'run-lifecycle',
      parentSessionId: 'session-p1',
      baseUrl,
      headers: { Authorization: 'Bearer test-token' },
      protocol: 2
    })
    await vi.waitFor(() => {
      expect(patches.some((p) => p.source === 'lifecycle' && p.updatedRuns[0]?.runId === 'run-lifecycle')).toBe(true)
    })

    // Unwatch stops polling cleanly.
    parentPort.sendFromMain({ type: 'subagent-unwatch', clientId: 103, sessionId: 'session-p1' })
    const countAfterUnwatch = pollCount
    await new Promise((r) => setTimeout(r, 260))
    expect(pollCount).toBe(countAfterUnwatch)
  })
})
