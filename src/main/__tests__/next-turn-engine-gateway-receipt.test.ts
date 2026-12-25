import { describe, expect, it } from 'vitest'
import type { NextTurnQueueEnvelope, NextTurnQueueScope } from '../../shared/next-turn-queue'
import { freezeQueueRequest } from '../next-turn-admission-protocol'
import { EngineQueueGateway, type QueueEnginePort } from '../next-turn-engine-gateway'

const scope: NextTurnQueueScope = {
  source: { mode: 'embedded', endpoint: '', accountId: null },
  tenantId: 'tenant-1',
  namespace: { id: 'ns-1', generation: 'gen-1' },
  owner: 'work',
  taskId: 'task-1'
}

const anchor = { runId: 'run-0', attemptId: 'att-0', version: 1 }

function makeEnvelope(): NextTurnQueueEnvelope {
  return {
    draft: { text: 'queued task', revision: 1, mentions: [] },
    model: { kind: 'engine-default' },
    workspace: { kind: 'local-workspace', identity: 'ws-1' },
    security: { policy: 'engine-session' },
    resources: {
      skills: { kind: 'inherit' },
      mcpServers: { kind: 'inherit' },
      knowledgeBases: { kind: 'inherit' }
    },
    thinking: { kind: 'inherit' },
    memory: { kind: 'inherit' },
    agent: { primaryAgentId: null, collaborators: [] },
    attachments: []
  }
}

function makeGateway(
  chatInlineData: unknown,
  onReceiptCall: () => void,
  authoritativeReceipt: unknown
) {
  const controller = new AbortController()
  const port: QueueEnginePort = {
    snapshot: () => ({
      mode: 'embedded',
      phase: 'ready',
      baseUrl: 'http://127.0.0.1:4321',
      instanceId: 'inst-1',
      accountId: null,
      error: null,
      port: 4321,
      pid: 1,
      startedAt: 1,
      engineVersion: '1.0.0'
    }) as ReturnType<QueueEnginePort['snapshot']>,
    signal: () => controller.signal,
    headers: async () => ({}),
    request: async (input) => {
      if (input.method === 'GET' && input.path === '/chat/admission/context') {
        return {
          ok: true,
          code: 200,
          message: '',
          data: {
            protocolVersion: 1,
            tenantId: scope.tenantId,
            sessionId: scope.taskId,
            namespace: scope.namespace,
            transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
            root: {
              runId: anchor.runId,
              attemptId: anchor.attemptId,
              version: anchor.version,
              status: 'succeeded',
              workspacePaths: ['D:/ws']
            },
            predecessor: anchor
          } as never
        }
      }
      if (input.method === 'POST' && input.path === '/chat/admission/receipt') {
        onReceiptCall()
        return { ok: true, code: 200, message: '', data: authoritativeReceipt as never }
      }
      throw new Error(`Unexpected request: ${input.method} ${input.path}`)
    },
    fetch: async () =>
      new Response(JSON.stringify({ ok: true, data: chatInlineData }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      }),
    remoteBody: async (body) => body,
    allowed: async (p) => p
  }
  return new EngineQueueGateway(port)
}

function makeAcceptedPayload(frozen: ReturnType<typeof freezeQueueRequest>, includeProjection: boolean) {
  const receipt = {
    protocolVersion: 1,
    owner: scope.owner,
    sessionId: scope.taskId,
    namespace: scope.namespace,
    predecessor: anchor,
    requestKey: frozen.requestKey,
    bodyDigest: frozen.bodyDigest,
    rootRunId: 'run-1',
    turnId: 'turn-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1'
  }
  const run = {
    runId: 'run-1',
    attemptId: 'att-1',
    version: 1,
    status: 'running',
    sessionId: scope.taskId,
    turnId: 'turn-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    workspacePaths: ['D:/ws'],
    startedAt: 123456
  }
  return {
    protocolVersion: 1,
    status: 'accepted',
    receipt,
    run,
    ...(includeProjection
      ? {
          projection: {
            rootVersion: 1,
            rootAttemptId: 'att-1',
            user: { messageId: 'user-1', state: 'projected' },
            assistant: { anchorMessageId: 'assistant-1', state: 'unwritten' }
          }
        }
      : {})
  }
}

describe('EngineQueueGateway inline admission receipt handling', () => {
  it('queries authoritative receipt when POST /chat JSON response omits projection', async () => {
    const frozen = freezeQueueRequest(scope, { sessionId: scope.taskId, message: 'queued task' }, 1, anchor)
    let receiptCalls = 0
    const authoritative = makeAcceptedPayload(frozen, true)
    const gateway = makeGateway(makeAcceptedPayload(frozen, false), () => { receiptCalls++ }, authoritative)

    await gateway.submit(scope, frozen.wireBody!, new AbortController().signal, makeEnvelope())
    const result = await gateway.receipt(scope, {
      id: 'entry-1',
      revision: 1,
      phase: 'dispatching',
      envelope: makeEnvelope(),
      frozen,
      createdAt: 1,
      updatedAt: 1
    })

    expect(receiptCalls).toBe(1)
    expect(result).toMatchObject({
      status: 'accepted',
      receipt: {
        runId: 'run-1',
        turnId: 'turn-1',
        userMessageId: 'user-1',
        assistantMessageId: 'assistant-1'
      }
    })
  })

  it('uses inline receipt directly when projection is present and valid', async () => {
    const frozen = freezeQueueRequest(scope, { sessionId: scope.taskId, message: 'queued task' }, 1, anchor)
    let receiptCalls = 0
    const complete = makeAcceptedPayload(frozen, true)
    const gateway = makeGateway(complete, () => { receiptCalls++ }, complete)

    await gateway.submit(scope, frozen.wireBody!, new AbortController().signal, makeEnvelope())
    const result = await gateway.receipt(scope, {
      id: 'entry-1',
      revision: 1,
      phase: 'dispatching',
      envelope: makeEnvelope(),
      frozen,
      createdAt: 1,
      updatedAt: 1
    })

    expect(receiptCalls).toBe(0)
    expect(result.status).toBe('accepted')
  })

  it('falls back to authoritative receipt when cached inline receipt fails validation', async () => {
    const frozen = freezeQueueRequest(scope, { sessionId: scope.taskId, message: 'queued task' }, 1, anchor)
    let receiptCalls = 0
    const malformedInline = { ...makeAcceptedPayload(frozen, true), projection: { broken: true } }
    const authoritative = makeAcceptedPayload(frozen, true)
    const gateway = makeGateway(malformedInline, () => { receiptCalls++ }, authoritative)

    await gateway.submit(scope, frozen.wireBody!, new AbortController().signal, makeEnvelope())
    const result = await gateway.receipt(scope, {
      id: 'entry-1',
      revision: 1,
      phase: 'dispatching',
      envelope: makeEnvelope(),
      frozen,
      createdAt: 1,
      updatedAt: 1
    })

    expect(receiptCalls).toBe(1)
    expect(result.status).toBe('accepted')
  })
})
