/** Direct media V1: main-process verification, remote forwarding and queue mutation guards. No Electron or provider calls. */
import { expect, test } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { TestInfo } from '@playwright/test'
import type { EngineQueueGateway } from '../src/main/next-turn-engine-gateway'
import { assertFrozenQueueRequest, freezeQueueRequest } from '../src/main/next-turn-admission-protocol'
import { prepareRemoteChatBody } from '../src/main/engine/remote-workspace'
import { verifyChatDirectMedia } from '../src/main/engine/verify-direct-media'
import { DIRECT_MEDIA_UNAVAILABLE, directMediaForChat, type DirectMediaRequest } from '../src/shared/direct-media-contract'
import { applyNextTurnQueueMutation, emptyNextTurnQueue } from '../src/shared/next-turn-queue-state'
import type { NextTurnQueueEnvelope, NextTurnQueueScope, NextTurnQueueState } from '../src/shared/next-turn-queue'
import { queuedRootFollowupLimitation } from '../src/renderer/src/features/conversation/next-turn-queue'
import { extractCompletedNextStepContext } from '../src/renderer/src/features/conversation/next-step-recommendations'
import { continuationTarget, sessionTaskRestart } from '../src/renderer/src/features/sessions/task-restart'
import type { RootRun } from '../src/shared/root-run'
import type { ChatMessage } from '../src/renderer/src/core/engine/useChat'

const video: DirectMediaRequest<'video'> = {
  version: 1,
  slot: 'video',
  connectionId: 'video-A',
  operation: 'text-to-video',
  params: { aspectRatio: '16:9', resolution: '720p', duration: '4s' }
}
const scope: NextTurnQueueScope = {
  source: { mode: 'embedded', endpoint: '', accountId: null },
  owner: 'work', tenantId: 'fixture', namespace: { id: 'direct-media', generation: 'v1' }, taskId: 'work-direct-media'
}

function directBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId: scope.taskId, message: '生成一段四秒的视频', model: video.connectionId, directMedia: video, ...overrides }
}

async function withModelServer(
  handler: (path: string) => { status?: number; body: unknown },
  run: (baseUrl: string, paths: string[]) => Promise<void>
): Promise<void> {
  const paths: string[] = []
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://fixture').pathname
    paths.push(path)
    const result = handler(path)
    response.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(result.body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP fixture')
  try { await run(`http://127.0.0.1:${address.port}`, paths) }
  finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
}

test('directMedia 保留在普通与远端请求中，非媒体字段仍按远端白名单剥离', async () => {
  await withModelServer((path) => {
    expect(path).toBe('/api/v1/chat/runs')
    return { body: { code: 200, data: { runs: [{ workspacePaths: ['/srv/frozen-project'] }] } } }
  }, async (baseUrl) => {
    const ordinary = directBody()
    const result = await prepareRemoteChatBody({ ...ordinary,
      workspaceRoot: 'C:\\private', imageApiKey: 'not-forwarded', localOnly: { secret: true }
    }, { baseUrl, headers: {}, signal: new AbortController().signal, configuredRoot: 'C:\\private' })
    expect(result).toEqual({ ...ordinary, workspacePaths: ['/srv/frozen-project'] })
    expect(result).not.toHaveProperty('workspaceRoot')
    expect(result).not.toHaveProperty('imageApiKey')
    expect(result).not.toHaveProperty('localOnly')
  })
})

test('主进程核实能力、精确连接、用途和 wire model，不接受同名或用途漂移', async () => {
  const gatewayVideo = { id: 'video-A', modelId: 'shared-video-slug', provider: 'gateway:studio', modelKind: 'video', isEnabled: true,
    mediaConfig: { operation: 'text-to-video' } }
  const directVideo = { id: 'video-direct', modelId: 'video-direct', provider: 'custom', modelKind: 'video', isEnabled: true,
    mediaConfig: { operation: 'text-to-video' } }
  const rows: Record<string, unknown>[] = [gatewayVideo, { ...gatewayVideo, id: 'video-B' }, directVideo]
  let capability = true
  await withModelServer((path) => {
    if (path === '/api/v1/model-gateways/capabilities') return { body: { code: 200, data: capability ? { directMediaV1: true } : {} } }
    if (path === '/api/v1/models') return { body: { code: 200, data: rows } }
    return { status: 404, body: { code: 404 } }
  }, async (baseUrl, paths) => {
    let assertions = 0
    const target = { baseUrl, headers: { Authorization: 'Bearer fixture' }, signal: new AbortController().signal,
      assertCurrent: () => { assertions++ } }
    const gatewayBody = directBody({ model: gatewayVideo.modelId, modelRef: gatewayVideo.id })
    await expect(verifyChatDirectMedia(gatewayBody, target)).resolves.toEqual(gatewayBody)
    expect(assertions).toBe(2)

    const directOnly = directBody({ model: directVideo.id, directMedia: { ...video, connectionId: directVideo.id } })
    await expect(verifyChatDirectMedia(directOnly, target)).resolves.toEqual(directOnly)
    expect(paths).toEqual([
      '/api/v1/model-gateways/capabilities', '/api/v1/models',
      '/api/v1/model-gateways/capabilities', '/api/v1/models'
    ])

    capability = false
    await expect(verifyChatDirectMedia(gatewayBody, target)).rejects.toThrow(DIRECT_MEDIA_UNAVAILABLE)
    capability = true
    rows.push({ ...gatewayVideo })
    await expect(verifyChatDirectMedia(gatewayBody, target)).rejects.toThrow(DIRECT_MEDIA_UNAVAILABLE)
    rows.pop()
    rows[0] = { ...gatewayVideo, isEnabled: false }
    await expect(verifyChatDirectMedia(gatewayBody, target)).rejects.toThrow(DIRECT_MEDIA_UNAVAILABLE)
    rows[0] = gatewayVideo
    await expect(verifyChatDirectMedia({ ...gatewayBody, modelRef: 'video-B' }, target)).rejects.toThrow('直接媒体模型连接与主模型不一致')
    await expect(verifyChatDirectMedia({ ...gatewayBody, model: 'another-slug' }, target)).rejects.toThrow('直接媒体模型连接与主模型不一致')
    rows[0] = { ...gatewayVideo, modelKind: 'audio', mediaConfig: { operation: 'text-to-speech' } }
    await expect(verifyChatDirectMedia(gatewayBody, target)).rejects.toThrow('直接媒体模型连接与主模型不一致')
    rows[0] = { ...gatewayVideo, mediaConfig: { operation: 'text-to-music' } }
    await expect(verifyChatDirectMedia(gatewayBody, target)).rejects.toThrow('直接媒体生成请求无效')

    const before = paths.length
    const ordinary = { sessionId: scope.taskId, message: '普通聊天', model: 'chat', localOnly: true }
    await expect(verifyChatDirectMedia(ordinary, target)).resolves.toBe(ordinary)
    expect(paths).toHaveLength(before)
  })
})

function envelope(overrides: Partial<NextTurnQueueEnvelope> = {}): NextTurnQueueEnvelope {
  return {
    draft: { text: '生成一段四秒的视频', revision: 1, mentions: [] },
    model: { kind: 'explicit', modelId: video.connectionId },
    workspace: { kind: 'local-scratch', identity: `session:${scope.taskId}` },
    agent: { primaryAgentId: null, collaborators: [] },
    resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' } },
    thinking: { kind: 'inherit' }, memory: { kind: 'inherit' }, security: { policy: 'engine-session' },
    directMedia: structuredClone(video), attachments: [], ...overrides
  }
}

function queued(value = envelope()): NextTurnQueueState {
  return applyNextTurnQueueMutation(emptyNextTurnQueue(scope), 0, { kind: 'enqueue', id: 'direct-entry', envelope: value, at: 1 })
}

test('队列要求 directMedia 与 model 精确一致，并拒绝附件、引用、资源和委派工具混用', () => {
  expect(queued().entries[0].envelope.directMedia).toEqual(video)
  const mismatches = [
    { model: { kind: 'explicit', modelId: 'video-B' } },
    { model: { kind: 'explicit', modelId: video.connectionId, requiredModelKind: 'image' } },
    { directMedia: { ...video, connectionId: 'video-B' } },
    { directMedia: { ...video, slot: 'audioMusic', operation: 'text-to-music' } }
  ] as Partial<NextTurnQueueEnvelope>[]
  for (const change of mismatches) expect(() => queued(envelope(change))).toThrow('直接媒体')

  const mixed: [string, Partial<NextTurnQueueEnvelope>][] = [
    ['附件', { attachments: [{ kind: 'local-scratch', scope, path: 'attachment.png', name: 'attachment.png', mime: 'image/png', bytes: 1, receiptId: 'receipt', sha256: 'a'.repeat(64) }] }],
    ['文件引用', { draft: { text: '参考 @note.txt', revision: 1, mentions: [{ source: 'file', displayText: 'note.txt', textOffset: 3, path: 'note.txt' }] } }],
    ['Agent 委派', { agent: { primaryAgentId: 'agent-A', collaborators: [] } }],
    ['技能', { resources: { ...envelope().resources, skills: { kind: 'override', ids: ['skill-A'] } } }],
    ['知识库', { resources: { ...envelope().resources, knowledgeBases: { kind: 'none' } } }],
    ['工具包', { resources: { ...envelope().resources, toolkits: { kind: 'none' } } }],
    ['图像委派', { imageGenerationModelRef: 'image-A' }],
    ['视频委派', { videoGenerationModelRef: video.connectionId }],
    ['配音委派', { audioTtsModelRef: 'tts-A' }],
    ['音乐委派', { audioMusicModelRef: 'music-A' }],
    ['转写委派', { audioTranscriptionModelRef: 'stt-A' }],
    ['本轮媒体参数', { videoGenerationModelRef: video.connectionId, mediaTurnOverrides: { version: 1, video: { connectionId: video.connectionId, aspectRatio: '16:9' } } }]
  ]
  for (const [label, change] of mixed) expect(() => queued(envelope(change)), label).toThrow('直接媒体')
})

async function loadGateway(info: TestInfo): Promise<new (port: unknown) => EngineQueueGateway> {
  const file = info.outputPath('direct-media-gateway.cjs')
  mkdirSync(dirname(file), { recursive: true })
  await build({ stdin: { contents: "export { EngineQueueGateway } from './src/main/next-turn-engine-gateway'", resolveDir: resolve(__dirname, '..'), loader: 'ts' },
    outfile: file, bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'react', '@napi-rs/canvas'],
    alias: { '@shared': resolve(__dirname, '../src/shared'), '@renderer': resolve(__dirname, '../src/renderer/src') },
    plugins: [{ name: 'direct-media-gateway-fixture', setup(builder) {
      builder.onLoad({ filter: /[/\\]engine[/\\]host\.ts$/ }, () => ({ contents: 'export const engineHost = {}' }))
      builder.onLoad({ filter: /[/\\]fs[/\\]file-service\.ts$/ }, () => ({ contents: 'export const MAX_BINARY_BYTES = 32 * 1024 * 1024; export function assertAllowed() { throw new Error("unexpected filesystem access") }' }))
    } }] })
  return (createRequire(__filename)(file) as { EngineQueueGateway: new (port: unknown) => EngineQueueGateway }).EngineQueueGateway
}

test('真实队列网关保留直接媒体身份；能力或连接变化时在 POST 前停止', async ({}, info) => {
  const Gateway = await loadGateway(info)
  const direct = { id: 'video-A', modelId: 'video-A', provider: 'custom', modelKind: 'video', isEnabled: true, mediaConfig: { operation: 'text-to-video' } }
  const imported = { ...direct, id: 'video-B', modelId: 'shared-video-slug', provider: 'gateway:studio' }
  const predecessor = { runId: 'earlier', version: 1, attemptId: 'original' }
  const signal = new AbortController().signal, sent: string[] = []
  let rows = [direct, imported], capability = true
  const gateway = new Gateway({
    snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:12345', instanceId: 'fixture', phase: 'ready' }),
    signal: () => signal, headers: async () => ({}),
    fetch: async (_url: string, init: RequestInit) => { sent.push(String(init.body)); return new Response(null, { status: 200 }) },
    request: async ({ path }: { path: string }) => {
      if (path === '/models') return { ok: true, data: rows }
      if (path === '/model-gateways/capabilities') return { ok: true, data: capability ? { directMediaV1: true } : {} }
      if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
        predecessor, root: { ...predecessor, status: 'succeeded', agentId: 'bound-agent', workspacePaths: [] }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } } }
      throw new Error(`Unexpected engine request: ${path}`)
    }
  })
  try {
    const context = await gateway.context(scope)
    const submission = {
      draft: { text: '生成一段四秒的视频', revision: 1, mentions: [] },
      model: { kind: 'explicit' as const, modelId: direct.id },
      resources: { skills: { kind: 'inherit' as const }, mcpServers: { kind: 'inherit' as const }, knowledgeBases: { kind: 'inherit' as const }, toolkits: { kind: 'inherit' as const } },
      thinking: { kind: 'effort' as const, effort: 'high' as const }, directMedia: video,
      subagentModel: 'subagent', utilityModel: 'utility', attachments: []
    }
    const queuedDirect = await gateway.envelope(scope, submission)
    expect(queuedDirect.agent).toEqual({ primaryAgentId: null, collaborators: [] })
    const editedDirect = await gateway.editDraft(queuedDirect, { text: '只改正文', revision: 2, mentions: [] })
    expect(editedDirect.directMedia).toEqual(video)
    expect(editedDirect.agent.primaryAgentId).toBeNull()
    const ordinary = envelope({ directMedia: undefined, model: { kind: 'engine-default' },
      agent: { primaryAgentId: 'bound-agent', collaborators: [] } })
    expect(await gateway.prepare(scope, ordinary, context)).toMatchObject({ agentId: 'bound-agent' })
    await expect(gateway.prepare(scope, envelope({ directMedia: undefined }), context)).rejects.toThrow('任务的 Agent 或工作区绑定已变化')
    for (const row of [direct, imported]) {
      const request = { ...video, connectionId: row.id }
      const frozen = envelope({ directMedia: request, model: { kind: 'explicit', modelId: row.id },
        thinking: { kind: 'effort', effort: 'high' }, subagentModel: 'subagent', utilityModel: 'utility' })
      const prepared = await gateway.prepare(scope, frozen, context)
      expect(prepared).toEqual({ sessionId: scope.taskId, message: frozen.draft.text, directMedia: request,
        model: row.modelId, ...(row.provider.startsWith('gateway:') ? { modelRef: row.id } : {}) })
      expect(directMediaForChat(prepared)).toEqual(request)
      for (const field of ['agentId', 'collaborators', 'skills', 'mcpServers', 'knowledgeBases', 'toolkits', 'thinkingMode', 'memoryScope', 'subagentModel', 'utilityModel'])
        expect(prepared).not.toHaveProperty(field)
      const wire = assertFrozenQueueRequest(scope, freezeQueueRequest(scope, prepared, 1, predecessor))
      await gateway.submit(scope, wire, signal, frozen)
      expect(sent.at(-1)).toBe(wire)

      capability = false
      await expect(gateway.prepare(scope, frozen, context)).rejects.toThrow(DIRECT_MEDIA_UNAVAILABLE)
      await expect(gateway.submit(scope, wire, signal, frozen)).rejects.toThrow(DIRECT_MEDIA_UNAVAILABLE)
      capability = true
      rows = [row === direct ? imported : direct]
      await expect(gateway.prepare(scope, frozen, context)).rejects.toThrow('直接媒体模型已不可用')
      await expect(gateway.submit(scope, wire, signal, frozen)).rejects.toThrow('直接媒体模型已不可用')
      expect(sent).toHaveLength(row === direct ? 1 : 2)
      rows = [direct, imported]
    }
  } finally { gateway.close() }
})

test('直接媒体只能排到下一轮，完成后不推荐普通续聊或普通续跑', () => {
  const entry = queued().entries[0]
  expect(queuedRootFollowupLimitation(entry)).toBe('直接媒体生成只能排到下一轮。')
  expect(queuedRootFollowupLimitation(entry, { run: { requestConfig: { directMedia: video } } })).toBe('直接媒体生成只能排到下一轮。')
  const run: RootRun = { schemaVersion: 1, runId: 'direct-run', attemptId: 'direct-attempt', sessionId: scope.taskId,
    turnId: 'direct-turn', userMessageId: 'direct-user', assistantMessageId: 'direct-assistant', status: 'cancelled',
    seq: 1, version: 1, createdAt: 1, updatedAt: 2, finishedAt: 2, workspacePaths: [], pending: [], requestConfig: { directMedia: video } }
  expect(continuationTarget(run)).toBeNull()
  expect(sessionTaskRestart(scope.taskId, run, null, []).status).toBe('unavailable')
  expect(sessionTaskRestart(scope.taskId, run, { state: queued(), dispatchError: undefined }, []).status).toBe('unavailable')
  const succeeded = { ...run, status: 'succeeded' as const }
  const messages: ChatMessage[] = [
    { id: 'direct-user', role: 'user', content: '生成一段四秒的视频', thinking: '', tools: [], items: [], status: 'done', createdAt: 1, conversationId: 'direct-turn', runId: run.runId },
    { id: 'direct-assistant', role: 'assistant', content: '视频已生成', thinking: '', tools: [], items: [], status: 'done', createdAt: 2, conversationId: 'direct-turn', runId: run.runId, run: succeeded }
  ]
  expect(extractCompletedNextStepContext(messages, scope.taskId)).toBeNull()
})

test('待发正文允许编辑；directMedia、model 与替换合并不能改写冻结身份', () => {
  const state = queued(), entry = state.entries[0]
  const edited = applyNextTurnQueueMutation(state, state.revision, { kind: 'edit', id: entry.id, entryRevision: entry.revision,
    envelope: { ...entry.envelope, draft: { text: '改成八秒以外的另一段文案', revision: 2, mentions: [] } }, at: 2 })
  expect(edited.entries[0].envelope.draft.text).toBe('改成八秒以外的另一段文案')
  expect(edited.entries[0].envelope.directMedia).toEqual(video)
  expect(edited.entries[0].envelope.model).toEqual(entry.envelope.model)

  const changes: Partial<NextTurnQueueEnvelope>[] = [
    { directMedia: { ...video, params: { ...video.params, duration: '8s' } } },
    { directMedia: undefined },
    { model: { kind: 'explicit', modelId: 'video-B' } }
  ]
  for (const change of changes) {
    const replacement = { ...entry.envelope, ...change }
    if (change.model) {
      // Give the replacement a valid direct-media route so the edit reaches the identity guard.
      replacement.directMedia = { ...video, connectionId: 'video-B' }
    }
    expect(() => applyNextTurnQueueMutation(state, state.revision, { kind: 'edit', id: entry.id, entryRevision: entry.revision,
      envelope: replacement, at: 2 })).toThrow('直接媒体身份和参数已固定')
    expect(() => applyNextTurnQueueMutation(state, state.revision, { kind: 'replace-pending',
      entries: [{ id: entry.id, entryRevision: entry.revision }], replacements: [{ id: entry.id, envelope: replacement }], at: 2 }))
      .toThrow('直接媒体身份和参数已固定')
  }
  expect(() => applyNextTurnQueueMutation(state, state.revision, { kind: 'replace-pending',
    entries: [{ id: entry.id, entryRevision: entry.revision }], replacements: [{ id: 'merged', envelope: entry.envelope }], at: 2 }))
    .toThrow('直接媒体身份和参数已固定')
})

test('合法 directMedia 恢复保持原身份；POST 前确定未发送可回到 pending 并保留参数', () => {
  const recovery = envelope({
    recovery: { runId: 'original-run', attemptId: 'original-attempt', version: 3, turnId: 'original-turn', directMediaVersion: 1 },
    directMedia: undefined,
    draft: { text: '', revision: 1, mentions: [] }
  })
  const state = applyNextTurnQueueMutation(emptyNextTurnQueue(scope), 0, { kind: 'enqueue-recovery', id: 'recovery-entry', envelope: recovery, at: 1 })
  expect(state.entries[0].envelope.recovery).toEqual(recovery.recovery)
  const claimed = applyNextTurnQueueMutation(state, state.revision, { kind: 'claim', id: 'recovery-entry', entryRevision: 1,
    frozen: { requestKey: 'request-key', bodyDigest: 'b'.repeat(64), entryRevision: 1, anchor: null,
      wireBody: JSON.stringify({ sessionId: scope.taskId, continuation: { turnId: 'original-turn' } }) }, at: 2 })
  const attempted = { ...claimed, entries: [{ ...claimed.entries[0], submittedAt: 20 as number | undefined }] }
  const returned = applyNextTurnQueueMutation(attempted, attempted.revision, { kind: 'not-submitted', id: 'recovery-entry', reason: 'POST 前能力核实失败', at: 3 })
  expect(returned.entries[0].phase).toBe('pending')
  expect(returned.entries[0]).not.toHaveProperty('submittedAt')
  expect(returned.entries[0]).not.toHaveProperty('frozen')
  expect(returned.entries[0].envelope.recovery).toEqual(recovery.recovery)
  expect(returned.paused).toBe(true)
  expect(returned.pauseReason).toBe('POST 前能力核实失败')

  const normal = queued(), entry = normal.entries[0]
  const dispatching = applyNextTurnQueueMutation(normal, normal.revision, { kind: 'claim', id: entry.id, entryRevision: entry.revision,
    frozen: { requestKey: 'direct-request', bodyDigest: 'c'.repeat(64), entryRevision: entry.revision, anchor: null,
      wireBody: JSON.stringify(directBody()) }, at: 2 })
  const unsent = applyNextTurnQueueMutation(dispatching, dispatching.revision, { kind: 'not-submitted', id: entry.id, reason: 'POST 前连接已变化', at: 3 })
  expect(unsent.paused).toBe(true)
  expect(unsent.pauseReason).toBe('POST 前连接已变化')
  expect(unsent.entries[0].phase).toBe('pending')
  expect(unsent.entries[0].envelope.directMedia).toEqual(video)
  expect(unsent.entries[0].envelope.model).toEqual(entry.envelope.model)
})

test('队列发送时间独立于创建与执行开始时间，旧记录可缺省且 pending 不可携带', () => {
  const state = applyNextTurnQueueMutation(queued(), 1, { kind: 'claim', id: 'direct-entry', entryRevision: 1,
    frozen: { requestKey: 'submission-time', bodyDigest: 'd'.repeat(64), entryRevision: 1, anchor: null,
      wireBody: JSON.stringify(directBody()) }, at: 10 })
  const unknown = applyNextTurnQueueMutation(state, state.revision, { kind: 'admission-unknown', id: 'direct-entry',
    reason: '回执未知', submittedAt: 20, at: 21 })
  expect(unknown.entries[0].submittedAt).toBe(20)
  expect(unknown.entries[0].createdAt).toBe(1)
  const accepted = applyNextTurnQueueMutation(unknown, unknown.revision, { kind: 'accepted', id: 'direct-entry',
    receipt: { runId: 'run', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'assistant' }, startedAt: 30, at: 31 })
  expect(accepted.entries[0]).toMatchObject({ phase: 'accepted', submittedAt: 20, startedAt: 30, createdAt: 1,
    frozen: unknown.entries[0].frozen, reason: '回执未知' })
  expect(accepted.entries[0].submittedAt).not.toBe(accepted.entries[0].createdAt)
  expect(accepted.entries[0].submittedAt).not.toBe(accepted.entries[0].startedAt)
  const legacy = applyNextTurnQueueMutation(state, state.revision, { kind: 'accepted', id: 'direct-entry',
    receipt: { runId: 'run', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'assistant' }, at: 20 })
  expect(legacy.entries[0]).not.toHaveProperty('submittedAt')
  for (const submittedAt of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => applyNextTurnQueueMutation(state, state.revision, { kind: 'accepted', id: 'direct-entry', submittedAt,
      receipt: { runId: 'run', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'assistant' }, at: 20 }))
      .toThrow('submission attempt time is invalid')
  }
  expect(() => applyNextTurnQueueMutation({ ...queued(), entries: [{ ...queued().entries[0], submittedAt: 20 } as NextTurnQueueState['entries'][number]] }, 1,
    { kind: 'remove', id: 'direct-entry', entryRevision: 1, at: 20 })).toThrow('Pending entry cannot claim delivery')
})
