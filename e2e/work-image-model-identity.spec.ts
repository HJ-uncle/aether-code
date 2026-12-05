/** Desktop picker, restored draft and real main-process queue preparation for colliding image slugs. No Electron. */
import { expect, test, type TestInfo } from '@playwright/test'
import { NextTurnDispatcher } from '../src/main/next-turn-dispatcher'
import { NextTurnQueueMutationService } from '../src/main/next-turn-queue-service'
import { NextTurnQueueStore } from '../src/main/next-turn-queue-store'
import { assertFrozenQueueRequest, freezeQueueRequest } from '../src/main/next-turn-admission-protocol'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { EngineQueueGateway as Queue } from '../src/main/next-turn-engine-gateway'
import { dispatchChatRequest } from '../src/renderer/src/core/engine/chat-send-request'
import { resolveSubmissionModel, selectionValue, requestModelFields } from '../src/renderer/src/core/engine/model-selection'
import { resolveSessionComposerModel } from '../src/renderer/src/features/conversation/shared/session-model-store'
import type { queueSubmission as QueueDraft } from '../src/renderer/src/core/engine/session-queue-entry'
import type { EngineModel } from '../src/renderer/src/core/engine/models'
import type { NextTurnQueueScope } from '../src/shared/next-turn-queue'
import type { NextTurnDispatcher as Dispatcher } from '../src/main/next-turn-dispatcher'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'

const root = resolve(__dirname, '..'), slug = 'studio-render'
const scope: NextTurnQueueScope = { owner: 'work', taskId: 'queued-image-session', tenantId: 'fixture', namespace: { id: 'test-db', generation: 'one' }, source: { mode: 'embedded', endpoint: '', accountId: null } }
const predecessor = { runId: 'preceding', version: 1, attemptId: 'attempt' }
function row(id: string, modelId: string, provider: string, modelKind?: 'image' | 'chat'): EngineModel {
  return { id, modelId, provider, modelKind, tenantId: 'fixture', displayName: id, baseUrl: `https://${id}.invalid/v1`, apiKey: '...mask', createdAt: 1, updatedAt: 1, isEnabled: true }
}

async function loadQueueTools(info: TestInfo) {
  // Bundle only the desktop defaults that require Electron out of the pure gateway test. Inject the real catalog transport below.
  const file = info.outputPath('queue-test.cjs'); mkdirSync(dirname(file), { recursive: true })
  await build({ stdin: { contents: "export { EngineQueueGateway } from './src/main/next-turn-engine-gateway'; export { NextTurnDispatcher } from './src/main/next-turn-dispatcher'; export { queueSubmission } from './src/renderer/src/core/engine/session-queue-entry'", resolveDir: root, loader: 'ts' },
    outfile: file, bundle: true, platform: 'node', format: 'cjs', external: ['react'], alias: { '@shared': resolve(root, 'src/shared'), '@renderer': resolve(root, 'src/renderer/src') },
    plugins: [{ name: 'isolate-desktop-host', setup(builder) {
      builder.onLoad({ filter: /[/\\]engine[/\\]host\.ts$/ }, () => ({ contents: 'export const engineHost = {}' }))
      builder.onLoad({ filter: /[/\\]fs[/\\]file-service\.ts$/ }, () => ({ contents: 'export function assertAllowed() { throw new Error("unexpected filesystem access") }' }))
    } }] })
  return createRequire(__filename)(file) as {
    EngineQueueGateway: new (fixture: unknown) => Queue
    NextTurnDispatcher: typeof Dispatcher
    queueSubmission: typeof QueueDraft
  }
}

test('同名图片连接的用途保留至直接发送、重载和冻结请求重试；旧聊天记录不改变', async ({}, info) => {
  const { EngineQueueGateway, queueSubmission } = await loadQueueTools(info)
  const ordinary = row('manual-connection', slug, 'custom', 'image'), imported = { ...row('gateway-connection', slug, 'gateway:studio', 'image'), imageHostModel: 'catalog-host' }, legacy = row('old-configuration', 'legacy-chat-model', 'custom')
  let list = [imported, legacy, ordinary]; const signal = new AbortController().signal
  const submitted: string[] = []
  let supportsResponses = true
  const engine = new EngineQueueGateway({ snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:12345', instanceId: 'fixture-engine', phase: 'ready' }), signal: () => signal,
    headers: async () => ({}), fetch: async (_url: string, init: RequestInit) => { submitted.push(String(init.body)); return new Response(null, { status: 200 }) },
    request: async ({ path }: { path: string }) => {
      if (path === '/models') return { ok: true, data: list }
      if (path === '/model-gateways/capabilities') return { ok: true, data: { standaloneImageGeneration: true, responsesImageGeneration: supportsResponses } }
      if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
        predecessor, root: { ...predecessor, status: 'succeeded', workspacePaths: [] }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } } }
      throw new Error(`Unexpected engine request: ${path}`)
    } })
  const context = await engine.context(scope)
  for (const [model, persisted, wire] of [
    [ordinary, ordinary.id, { model: ordinary.id }], [imported, imported.id, { model: slug, modelRef: imported.id }], [legacy, legacy.modelId, { model: legacy.modelId }],
  ] as const) {
    expect(selectionValue(model)).toBe(persisted)
    const resumed = resolveSessionComposerModel({ configuredModelId: persisted, runId: predecessor.runId, defaultModelId: imported.id })
    const selected = resolveSubmissionModel({ models: list, loaded: true }, resumed); expect(selected.model?.id).toBe(model.id)
    const fields = requestModelFields(selected), draft = queueSubmission('Draw or reply', { ...fields, sessionId: scope.taskId })
    const expectedKind = model === legacy ? {} : { requiredModelKind: 'image', ...(model.id === imported.id ? { requiredImageHostModel: imported.imageHostModel } : {}) }
    expect(draft.model).toEqual({ kind: 'explicit', modelId: persisted, ...expectedKind }); expect(fields).toEqual({ ...wire, ...expectedKind })
    let direct: Record<string, unknown> = {}; await dispatchChatRequest(async b => { direct = b }, 'Draw or reply', { ...fields, sessionId: scope.taskId }, false)
    const frozen = JSON.parse(JSON.stringify(await engine.envelope(scope, draft))); list = [...list].reverse()
    const queued = await engine.prepare(scope, frozen, context)
    for (const body of [direct, queued]) {
      expect(body.model).toBe(wire.model); expect(body.modelRef).toBe('modelRef' in wire ? wire.modelRef : undefined)
      expect(body.requiredImageHostModel).toBe(model.id === imported.id ? imported.imageHostModel : undefined)
      expect(body.requiredModelKind).toBe(model === legacy ? undefined : 'image'); expect(body).not.toHaveProperty('apiKey'); expect(body).not.toHaveProperty('baseUrl')
    }
    const claim = freezeQueueRequest(scope, queued, 1, predecessor), exactWire = assertFrozenQueueRequest(scope, claim)
    const sentBefore = submitted.length
    if (model !== legacy) {
      const all = list, others = list.filter(candidate => candidate.id !== model.id)
      // Even a new record whose *slug* matches the deleted record ID cannot replace the selected connection.
      list = [...others, row('impostor', model.id, 'custom', 'image')]
      await expect(engine.prepare(scope, frozen, context)).rejects.toThrow(/模型已不可用/)
      await expect(engine.submit(scope, exactWire, signal)).rejects.toThrow(/模型已不可用/)
      for (const nextKind of [undefined, 'chat'] as const) {
        list = [...others, { ...model, modelKind: nextKind }]
        const reason = nextKind ? /对话模型|不再用于出图/ : /更新配套引擎/
        expect(() => resolveSubmissionModel({ models: list, loaded: true }, model.id, '', 'image')).toThrow(reason)
        await expect(engine.prepare(scope, frozen, context)).rejects.toThrow(reason)
        await expect(engine.submit(scope, exactWire, signal)).rejects.toThrow(reason)
      }
      if (model.id === imported.id) {
        for (const changedHost of [undefined, null, 'other-host']) {
          list = [...others, { ...imported, imageHostModel: changedHost }]
          expect(() => resolveSubmissionModel({ models: list, loaded: true }, model.id, '', 'image', imported.imageHostModel)).toThrow(/调用模型已变更/)
          await expect(engine.prepare(scope, frozen, context)).rejects.toThrow(/调用模型已变更/)
          await expect(engine.submit(scope, exactWire, signal)).rejects.toThrow(/调用模型已变更/)
        }
        list = all; supportsResponses = false
        await expect(engine.prepare(scope, frozen, context)).rejects.toThrow(/Responses 出图工具/)
        await expect(engine.submit(scope, exactWire, signal)).rejects.toThrow(/Responses 出图工具/)
        supportsResponses = true
      }
      expect(submitted).toHaveLength(sentBefore)
      const tampered = JSON.parse(exactWire); delete tampered.requiredModelKind
      expect(() => assertFrozenQueueRequest(scope, { ...claim, wireBody: JSON.stringify(tampered) })).toThrow(/integrity/)
      list = all
    } else {
      // This is the shape of an already committed chat journal from before output requirements existed.
      expect(frozen.model).toEqual({ kind: 'explicit', modelId: legacy.modelId })
      expect(JSON.parse(exactWire)).not.toHaveProperty('requiredModelKind')
    }
    await engine.submit(scope, exactWire, signal); expect(submitted.slice(sentBefore)).toEqual([exactWire])
  }
  // A restored queue may dispatch after reconnecting to an earlier engine, even when the picker admitted it on a new engine.
  for (const provider of ['custom', 'gateway:reconnected']) {
    const id = provider === 'custom' ? 'ordinary-old-id' : 'gateway-old-id'
    const migrated = row(id, 'gpt-image-1', provider, 'image'), oldHost = row(id, 'gpt-image-1', provider)
    list = [migrated]
    const accepted = requestModelFields(resolveSubmissionModel({ models: list, loaded: true }, id))
    const frozen = await engine.envelope(scope, queueSubmission('Draw', { ...accepted, sessionId: scope.taskId }))
    expect((await engine.prepare(scope, frozen, context)).model).toBe(provider === 'custom' ? id : migrated.modelId)
    list = [oldHost]
    expect(() => resolveSubmissionModel({ models: list, loaded: true }, id)).toThrow(/更新配套引擎/)
    await expect(engine.prepare(scope, frozen, context)).rejects.toThrow(/更新配套引擎/)
  }
})


test('前一任务运行或等待时不投递；磁盘重载和类型变更不让同名出图请求转到聊天连接', async ({}, info) => {
  const { EngineQueueGateway, queueSubmission } = await loadQueueTools(info)
  const manual = row('manual-image', slug, 'custom', 'image'), imported = row('import-image', slug, 'gateway:draw', 'image')
  const signal = new AbortController().signal, payloads: { model?: string; modelRef?: string; requiredModelKind?: string }[] = []
  let type: 'image' | 'chat' | undefined = 'image', status: 'running' | 'waiting' | 'succeeded' = 'running'
  const directory = info.outputPath('queue-journal')
  const start = () => {
    const gateway = new EngineQueueGateway({
      snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:12345', instanceId: 'test-server', phase: 'ready' }), signal: () => signal, headers: async () => ({}),
      request: async ({ path }: { path: string }) => {
        if (path === '/models') return { ok: true, data: [manual, { ...imported, modelKind: type }] }
        if (path === '/model-gateways/capabilities') return { ok: true, data: { standaloneImageGeneration: true, responsesImageGeneration: true } }
        if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, sessionId: scope.taskId, tenantId: scope.tenantId, namespace: scope.namespace,
          predecessor, root: { ...predecessor, status, modelId: manual.id, workspacePaths: [] }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } } }
        throw new Error('Unexpected queue metadata call: ' + path)
      },
      fetch: async (_url: string, init: RequestInit) => { payloads.push(JSON.parse(String(init.body))); return new Response(null) }
    })
    gateway.receipt = async () => ({ status: 'accepted', root: { status: 'succeeded', runId: 'draw-run', version: 2, workspacePaths: [], modelId: imported.id },
      receipt: { runId: 'draw-run', turnId: 'draw-turn', userMessageId: 'draw-user', assistantMessageId: 'draw-assistant' } })
    return new NextTurnDispatcher(new NextTurnQueueMutationService(new NextTurnQueueStore(directory), gateway), gateway)
  }
  const choice = requestModelFields(resolveSubmissionModel({ models: [imported, manual], loaded: true }, imported.id))
  const message = queueSubmission('Draw the queued picture', { ...choice, sessionId: scope.taskId })
  let dispatcher = start()
  try {
    await dispatcher.enqueue(scope.taskId, 0, 'enqueue-image', 'next-image', message)
    let snapshot = await dispatcher.reconcile(scope.taskId)
    expect(snapshot.state.entries[0]).toMatchObject({ phase: 'pending', envelope: { model: { modelId: imported.id, requiredModelKind: 'image' } } }); expect(payloads).toEqual([])
    await dispatcher.close(); dispatcher = start(); status = 'waiting'
    expect((await dispatcher.reconcile(scope.taskId)).state.entries[0].phase).toBe('pending'); expect(payloads).toEqual([])
    status = 'succeeded'
    for (const unsupportedKind of [undefined, 'chat'] as const) {
      type = unsupportedKind
      snapshot = await dispatcher.reconcile(scope.taskId)
      expect(snapshot.dispatchError).toMatch(unsupportedKind ? /对话模型/ : /更新配套引擎/)
      expect(snapshot.state.entries[0].phase).toBe('pending'); expect(payloads).toEqual([])
    }
    type = 'image'; snapshot = await dispatcher.reconcile(scope.taskId)
    expect(snapshot.dispatchError).toBeUndefined(); expect(snapshot.state.entries[0]).toMatchObject({ phase: 'terminal', outcome: 'succeeded' })
    expect(payloads).toHaveLength(1); expect(payloads[0]).toMatchObject({ model: slug, modelRef: imported.id, requiredModelKind: 'image' })
    await dispatcher.close(); dispatcher = start(); await dispatcher.reconcile(scope.taskId); expect(payloads).toHaveLength(1)
  } finally { await dispatcher.close() }
})

test('文字模型与出图连接使用同一上游名称时，目录重排和删除都不能把文字会话改投出图网关', () => {
  const chat = row('selected-chat-id', slug, 'custom', 'chat'), otherChat = row('second-chat', slug, 'ollama', 'chat')
  const manual = row('manual-image-id', slug, 'openai', 'image'), alpha = row('image-alpha', slug, 'gateway:alpha', 'image'), beta = row('image-beta', slug, 'gateway:beta', 'image')
  const previousValue = selectionValue(chat, [chat])
  // The picker may remember a name while the initial catalog is loading, but a send cannot guess its endpoint.
  const loading = resolveSubmissionModel({ models: [], loaded: false }, previousValue)
  expect(loading.value).toBe(previousValue); expect(() => requestModelFields(loading)).toThrow(/列表尚未就绪/)
  expect(previousValue).toBe(slug)
  for (const models of [[chat, alpha, beta, manual], [beta, manual, alpha, chat]]) {
    const catalog = { models, loaded: true }, selected = resolveSubmissionModel(catalog, previousValue)
    expect(selected.model?.id).toBe(chat.id); expect(requestModelFields(selected)).toEqual({ model: chat.id })
    expect(new Set(models.map(m => selectionValue(m, models))).size).toBe(models.length)
    for (const model of models) expect(resolveSubmissionModel(catalog, selectionValue(model, models)).model?.id).toBe(model.id)
  }
  for (const models of [[alpha], [manual], [alpha, beta], [chat, otherChat, alpha]]) {
    const catalog = { models, loaded: true }
    expect(() => resolveSubmissionModel(catalog, previousValue)).toThrow(/重新选择/)
    expect(() => resolveSubmissionModel(catalog, '', previousValue)).toThrow(/重新选择/)
    for (const model of models) expect(resolveSubmissionModel(catalog, model.id).model?.id).toBe(model.id)
  }
  const oldGatewayText = row('ordinary-gateway', slug, 'gateway:one', 'chat')
  expect(requestModelFields(resolveSubmissionModel({ models: [oldGatewayText], loaded: true }, slug))).toEqual({ model: slug, modelRef: oldGatewayText.id })
  expect(() => resolveSubmissionModel({ models: [oldGatewayText, alpha], loaded: true }, slug)).toThrow(/重新选择/)
  const locked = { ...chat, credentialStatus: 'unavailable' as const }
  expect(() => resolveSubmissionModel({ models: [manual, locked], loaded: true }, slug)).toThrow(/密钥/)
})

test('旧文字队列冻结后新增同名出图模型会拒绝旧请求，重新准备时固定文字连接，删除后不改投', async ({}, info) => {
  const { EngineQueueGateway, queueSubmission } = await loadQueueTools(info)
  const chat = row('older-chat', slug, 'custom', 'chat'), manual = row('new-image', slug, 'openai', 'image')
  let list = [chat]; const sent: string[] = [], signal = new AbortController().signal
  const engine = new EngineQueueGateway({ snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:12345', instanceId: 'test-engine', phase: 'ready' }), signal: () => signal,
    headers: async () => ({}), fetch: async (_url: string, init: RequestInit) => { sent.push(String(init.body)); return new Response(null) },
    request: async ({ path }: { path: string }) => {
      if (path === '/models') return { ok: true, data: list }
      if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
        predecessor, root: { ...predecessor, status: 'succeeded', workspacePaths: [] }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } } }
      throw new Error('Unexpected metadata lookup: ' + path)
    } })
  const context = await engine.context(scope), draft = queueSubmission('Reply in text', { model: slug, sessionId: scope.taskId }), envelope = await engine.envelope(scope, draft)
  const frozen = async () => assertFrozenQueueRequest(scope, freezeQueueRequest(scope, await engine.prepare(scope, envelope, context), 1, predecessor))
  const old = await frozen(); expect(JSON.parse(old).model).toBe(slug)
  list = [manual, chat]; await expect(engine.submit(scope, old, signal)).rejects.toThrow(/连接已变化/); expect(sent).toEqual([])
  const pinned = await frozen(); expect(JSON.parse(pinned).model).toBe(chat.id)
  list = [chat]; await engine.submit(scope, pinned, signal); expect(sent).toEqual([pinned])
  list = [manual]; await expect(frozen()).rejects.toThrow(/重新选择/); await expect(engine.submit(scope, old, signal)).rejects.toThrow(/重新选择/)
  await expect(engine.submit(scope, pinned, signal)).rejects.toThrow(/模型已不可用/); expect(sent).toEqual([pinned])
})

for (const scenario of ['binding changed before POST', 'receipt lost after POST'] as const) {
  test(`明确底图队列保持原件和来源：${scenario}`, async ({}, info) => {
    const { EngineQueueGateway, NextTurnDispatcher: BoundDispatcher, queueSubmission } = await loadQueueTools(info)
    const model = row('edit-connection', slug, 'custom', 'image')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVQIHWP4DwABAQEAG7buVgAAAABJRU5ErkJggg==', 'base64')
    const sourceImage = { runId: 'older-image-run', assetId: 'chosen-original' }
    const imageEditBase = { attachmentId: 'chosen-image', sha256: createHash('sha256').update(png).digest('hex') }
    const originalPath = '.ae/attachments/chosen.png', workspaceRoot = '/fixture'
    const files = new Map([[originalPath, png]])
    const posts: string[] = [], boundReads: string[] = [], receiptQueries: unknown[] = []
    const capabilities = { standaloneImageGeneration: true, imageReferenceEditing: true, imageEditBase: true }
    const signal = new AbortController().signal
    let epoch = 'original-binding', status: 'running' | 'succeeded' = 'running', receiptAvailable = false
    let dispatcher: Dispatcher | undefined
    const server = createServer((request, response) => { void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/api/v1/model-gateways/capabilities') {
        const bytes = gzipSync(JSON.stringify({ code: 0, data: capabilities }))
        response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': bytes.length }).end(bytes)
        return
      }
      if (url.pathname === '/api/v1/chat' && request.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        posts.push(Buffer.concat(chunks).toString('utf8'))
        if (posts.length === 1) response.destroy()
        else response.writeHead(200, { 'content-type': 'text/event-stream' }).end()
        return
      }
      if (url.searchParams.get('sessionId') !== scope.taskId) { response.writeHead(403).end(); return }
      if (url.pathname === '/api/v1/workspace/directory' && url.searchParams.get('path') === '.') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0, data: { root: workspaceRoot, bindingEpoch: epoch } }))
        return
      }
      const path = url.searchParams.get('path') ?? '', bytes = files.get(path)
      if (url.pathname !== '/api/v1/workspace/file/download' || !bytes) { response.writeHead(404).end(); return }
      const bound = url.searchParams.has('expectedRoot') || url.searchParams.has('bindingEpoch')
      if (bound && (url.searchParams.get('expectedRoot') !== workspaceRoot || url.searchParams.get('bindingEpoch') !== epoch)) {
        response.writeHead(409).end(); return
      }
      if (bound) boundReads.push(path)
      const encoded = gzipSync(bytes)
      response.writeHead(200, { 'content-type': 'image/png', 'content-encoding': 'gzip', 'content-length': encoded.length }).end(encoded)
    })().catch(error => response.destroy(error instanceof Error ? error : new Error(String(error)))) })
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Queue fixture did not bind a TCP port')
      const baseUrl = `http://127.0.0.1:${address.port}`, directory = info.outputPath('queue-base-journal')
      const start = () => {
        const gateway = new EngineQueueGateway({
          snapshot: () => ({ mode: 'embedded', baseUrl, instanceId: 'base-queue-fixture', phase: 'ready' }),
          signal: () => signal, headers: async () => ({}), fetch,
          request: async ({ path, body }: { path: string; body?: unknown }) => {
            if (path === '/models') return { ok: true, data: [model] }
            if (path === '/model-gateways/capabilities') return { ok: true, data: capabilities }
            if (path === '/chat/admission/context') return { ok: true, data: { protocolVersion: 1, sessionId: scope.taskId, tenantId: scope.tenantId,
              namespace: scope.namespace, predecessor, root: { ...predecessor, status, modelId: model.id, workspacePaths: [] },
              transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } } }
            if (path === '/workspace/file') {
              const file = body as { sessionId: string; path: string; content: string; encoding: string }
              expect(file).toMatchObject({ sessionId: scope.taskId, encoding: 'base64' })
              files.set(file.path, Buffer.from(file.content, 'base64'))
              return { ok: true, data: {} }
            }
            if (path === '/chat/admission/receipt') {
              receiptQueries.push(body)
              if (!receiptAvailable) return { ok: false, message: 'Fixture receipt temporarily unavailable' }
              const query = body as { requestKey: string; bodyDigest: string }
              if (posts.length < 2) return { ok: true, data: { protocolVersion: 1, status: 'absent', sessionId: scope.taskId, namespace: scope.namespace, requestKey: query.requestKey } }
              const sent = JSON.parse(posts[1]).admission
              const run = { ...predecessor, runId: 'next-image-run', status: 'succeeded', version: 2, sessionId: scope.taskId, workspacePaths: [],
                turnId: 'next-image-turn', userMessageId: 'next-image-user', assistantMessageId: 'next-image-assistant' }
              return { ok: true, data: { protocolVersion: 1, status: 'accepted', run,
                receipt: { ...sent, sessionId: scope.taskId, rootRunId: run.runId, turnId: run.turnId, userMessageId: run.userMessageId, assistantMessageId: run.assistantMessageId },
                projection: { rootVersion: run.version, rootAttemptId: run.attemptId,
                  user: { messageId: run.userMessageId, state: 'projected' },
                  assistant: { anchorMessageId: run.assistantMessageId, state: 'persisted', messageId: run.assistantMessageId } } } }
            }
            throw new Error(`Unexpected queue request: ${path}`)
          }
        })
        if (scenario === 'binding changed before POST') {
          const submit = gateway.submit.bind(gateway)
          gateway.submit = async (scope, wire, signal) => { epoch = 'changed-after-claim'; await submit(scope, wire, signal) }
        }
        return new BoundDispatcher(new NextTurnQueueMutationService(new NextTurnQueueStore(directory), gateway), gateway)
      }
      dispatcher = start()
      const submission = queueSubmission('以选中的较早图片作为底图', { sessionId: scope.taskId, model: model.id, requiredModelKind: 'image', imageEditBase,
        attachments: [{ path: originalPath, name: '旧原图.png', size: png.length, type: 'image/png', attachmentId: imageEditBase.attachmentId, sourceImage }] })
      const queued = await dispatcher.enqueue(scope.taskId, 0, 'enqueue-explicit-base', 'next-image', submission)
      const pending = queued.state.entries[0]
      expect(pending.envelope).toMatchObject({ imageEditBase, attachments: [expect.objectContaining({ sourceImage, sha256: imageEditBase.sha256 })] })
      const [staged] = pending.envelope.attachments
      expect(staged.path).not.toBe(originalPath)
      expect(files.get(staged.path)).toEqual(png)
      const edited = await dispatcher.editDraft(scope.taskId, queued.state.revision, 'edit-explicit-base', pending.id, pending.revision,
        { ...pending.envelope.draft, text: '只调整这张底图的背景', revision: pending.envelope.draft.revision + 1 })
      expect(edited.state.entries[0].envelope).toEqual({ ...pending.envelope, draft: { ...pending.envelope.draft, text: '只调整这张底图的背景', revision: pending.envelope.draft.revision + 1 } })
      expect(posts).toEqual([])

      status = 'succeeded'
      const result = await dispatcher.reconcile(scope.taskId)
      const entry = result.state.entries[0]
      if (scenario === 'binding changed before POST') {
        expect(epoch).toBe('changed-after-claim')
        expect(result).toMatchObject({ state: { paused: true, pauseReason: expect.stringMatching(/工作区已变化/) } })
        expect(entry).toMatchObject({ phase: 'pending', envelope: edited.state.entries[0].envelope })
        expect(entry).not.toHaveProperty('frozen')
        expect(boundReads).toEqual([staged.path])
        await dispatcher.close(); dispatcher = start()
        expect((await dispatcher.reconcile(scope.taskId, true)).state).toMatchObject({ paused: true, entries: [expect.objectContaining({ phase: 'pending' })] })
        expect(posts).toEqual([]); expect(receiptQueries).toEqual([])
      } else {
        expect(entry.phase).toBe('admission-unknown')
        if (entry.phase !== 'admission-unknown') throw new Error('Missing frozen queue request after transmission')
        const frozen = entry.frozen
        expect(posts).toEqual([frozen.wireBody])
        expect(JSON.parse(frozen.wireBody)).toMatchObject({ imageEditBase, model: model.id, message: '只调整这张底图的背景', workspaceBindingEpoch: epoch,
          attachments: [{ attachmentId: imageEditBase.attachmentId, name: staged.path, sourceImage, size: png.length }] })
        expect(boundReads).toEqual([staged.path, staged.path])
        await dispatcher.close(); dispatcher = start()
        const exactQuery = { sessionId: scope.taskId, namespace: scope.namespace, requestKey: frozen.requestKey, bodyDigest: frozen.bodyDigest }
        expect((await dispatcher.reconcile(scope.taskId)).state.entries[0]).toMatchObject({ phase: 'admission-unknown', frozen })
        expect(receiptQueries).toContainEqual(exactQuery)
        await dispatcher.reconcile(scope.taskId, true)
        expect(posts).toEqual([frozen.wireBody])
        receiptAvailable = true
        expect((await dispatcher.reconcile(scope.taskId)).state.entries[0]).toMatchObject({ phase: 'admission-unknown', frozen })
        epoch = 'temporarily-changed'
        expect((await dispatcher.reconcile(scope.taskId, true)).state.entries[0]).toMatchObject({ phase: 'admission-unknown', frozen })
        expect(posts).toEqual([frozen.wireBody])
        epoch = 'original-binding'
        const retried = await dispatcher.reconcile(scope.taskId, true)
        expect(retried.state.entries[0]).toMatchObject({ phase: 'terminal', outcome: 'succeeded' })
        expect(posts).toEqual([frozen.wireBody, frozen.wireBody])
        expect(receiptQueries).not.toContainEqual(expect.not.objectContaining(exactQuery))
      }
    } finally {
      await dispatcher?.close()
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
    }
  })
}
