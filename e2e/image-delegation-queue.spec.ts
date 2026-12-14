/** Media routing, one-turn overrides and frozen requests on the application queue and chat paths. */
import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import type { EngineQueueGateway } from '../src/main/next-turn-engine-gateway'
import type { NextTurnDispatcher } from '../src/main/next-turn-dispatcher'
import type { NextTurnQueueMutationService } from '../src/main/next-turn-queue-service'
import type { NextTurnQueueStore } from '../src/main/next-turn-queue-store'
import type { NextTurnQueueScope } from '../src/shared/next-turn-queue'
import type { MediaTurnOverrides } from '../src/shared/media-turn-overrides-contract'
import { applyNextTurnQueueMutation } from '../src/shared/next-turn-queue-state'
import { prepareRemoteChatBody } from '../src/main/engine/remote-workspace'
import { dispatchChatRequest } from '../src/renderer/src/core/engine/chat-send-request'
import { stripOriginalDeliveryGuidance } from '../src/shared/delivery-fallback-contract'
import type { queueSubmission as draft } from '../src/renderer/src/core/engine/session-queue-entry'
import { normalizeFinalResult } from '../src/shared/final-result'
import { streamMediaDeliverableKind } from '../src/renderer/src/features/artifacts/final-result-preview-format'
import { mimeFor, previewKindFor } from '../src/renderer/src/core/editor/preview'
import { PREVIEW_FORMATS } from '../src/renderer/src/core/workbench/capabilities'

const root = resolve(__dirname, '..')
const scope: NextTurnQueueScope = {
  source: { mode: 'embedded', endpoint: '', accountId: null },
  owner: 'work',
  tenantId: 'fixture',
  namespace: { id: 'fixtures', generation: 'v1' },
  taskId: 'work-reference'
}

async function loadQueueFixture() {
  const bundle = test.info().outputPath('queue.cjs')
  mkdirSync(dirname(bundle), { recursive: true })
  await build({
    stdin: {
      contents: `
        export { EngineQueueGateway } from './src/main/next-turn-engine-gateway';
        export { NextTurnDispatcher } from './src/main/next-turn-dispatcher';
        export { NextTurnQueueMutationService } from './src/main/next-turn-queue-service';
        export { NextTurnQueueStore } from './src/main/next-turn-queue-store';
        export { queueSubmission } from './src/renderer/src/core/engine/session-queue-entry';
      `,
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    external: ['electron', 'react', '@napi-rs/canvas'],
    alias: {
      '@shared': resolve(root, 'src/shared'),
      '@renderer': resolve(root, 'src/renderer/src')
    },
    plugins: [
      {
        name: 'inject-queue-host',
        setup(b) {
          b.onLoad({ filter: /[/\\]engine[/\\]host\.ts$/ }, () => ({
            contents: 'export const engineHost = {}'
          }))
          b.onLoad({ filter: /[/\\]fs[/\\]file-service\.ts$/ }, () => ({
            contents: 'export const MAX_BINARY_BYTES = 32 * 1024 * 1024; export function assertAllowed(){ throw Error("unexpected file") }'
          }))
        }
      }
    ]
  })
  return createRequire(__filename)(bundle) as {
    EngineQueueGateway: new (p: unknown) => EngineQueueGateway
    NextTurnDispatcher: typeof NextTurnDispatcher
    NextTurnQueueMutationService: typeof NextTurnQueueMutationService
    NextTurnQueueStore: typeof NextTurnQueueStore
    queueSubmission: typeof draft
  }
}

test('排队后保留原出图连接；同名连接、移除连接和引擎降级均不会改投', async () => {
  const { EngineQueueGateway: Gateway, queueSubmission } = await loadQueueFixture()
  const image = {
    id: 'image-A',
    modelId: 'identical-image',
    provider: 'gateway:studio',
    modelKind: 'image',
    isEnabled: true
  }
  const alt = { ...image, id: 'image-B' },
    chat = { id: 'chat-id', modelId: 'writing', modelKind: 'chat', provider: 'custom' }
  let rows = [image, alt, chat],
    supported = true
  const sent: string[] = [],
    signal = new AbortController().signal,
    predecessor = { runId: 'earlier', version: 1, attemptId: 'original' }
  const gateway = new Gateway({
    snapshot: () => ({
      mode: 'embedded',
      baseUrl: 'http://127.0.0.1:12345',
      instanceId: 'fixture',
      phase: 'ready'
    }),
    signal: () => signal,
    headers: async () => ({}),
    fetch: async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return new Response(null, { status: 200 })
    },
    request: async ({ path }: { path: string }) => {
      if (path === '/models') return { ok: true, data: rows }
      if (path === '/model-gateways/capabilities')
        return {
          ok: true,
          data: { standaloneImageGeneration: true, delegatedImageGeneration: supported }
        }
      if (path === '/chat/admission/context')
        return {
          ok: true,
          data: {
            protocolVersion: 1,
            tenantId: scope.tenantId,
            sessionId: scope.taskId,
            namespace: scope.namespace,
            predecessor,
            root: { ...predecessor, status: 'succeeded', workspacePaths: [] },
            transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 }
          }
        }
      throw Error(path)
    }
  })
  const options = {
    sessionId: scope.taskId,
    model: chat.modelId,
    imageGenerationModelRef: image.id
  }
  try {
    const context = await gateway.context(scope),
      envelope = await gateway.envelope(scope, queueSubmission('把瓶子放在小猫旁边', options))
    options.imageGenerationModelRef = alt.id
    const wire = JSON.stringify(await gateway.prepare(scope, envelope, context))
    await gateway.submit(scope, wire, signal)
    expect(sent.map((text) => JSON.parse(text))).toEqual([
      expect.objectContaining({ model: chat.modelId, imageGenerationModelRef: image.id })
    ])
    rows = [alt, chat]
    await expect(gateway.prepare(scope, envelope, context)).rejects.toThrow(/不可用/)
    await expect(gateway.submit(scope, wire, signal)).rejects.toThrow(/不可用/)
    rows = [image, alt, chat]
    supported = false
    await expect(gateway.submit(scope, wire, signal)).rejects.toThrow(/当前引擎不支持/)
    expect(sent).toHaveLength(1)
  } finally {
    gateway.close()
  }
})

test('可靠队列冻结本轮参数，降级阻止重发，显式重试沿用原请求', async () => {
  const { EngineQueueGateway: Gateway, NextTurnDispatcher: Dispatcher,
    NextTurnQueueMutationService: Service, NextTurnQueueStore: Store, queueSubmission } = await loadQueueFixture()
  const image = { id: 'image-A', modelId: 'same-image-slug', provider: 'gateway:studio', modelKind: 'image', isEnabled: true,
    mediaConfig: { size: '2560x1536' } }
  const predecessor = { runId: 'prior-run', attemptId: 'prior-attempt', version: 1 }
  let rootStatus: 'running' | 'succeeded' = 'running', supported = true
  const sent: string[] = [], events: string[] = [], signal = new AbortController().signal
  const gateway = new Gateway({
    snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:12345', instanceId: 'fixture', phase: 'ready' }),
    signal: () => signal,
    headers: async () => ({}),
    fetch: async (url: string, init: RequestInit) => {
      expect(new URL(url).pathname).toBe('/api/v1/chat')
      expect(init.method).toBe('POST')
      events.push('post'); sent.push(String(init.body))
      return new Response(null, { status: 200 })
    },
    request: async ({ path, body }: { path: string; body?: { sessionId: string; requestKey: string; namespace: NextTurnQueueScope['namespace'] } }) => {
      if (path === '/models') return { ok: true, data: [image, { ...image, id: 'image-B' }] }
      if (path === '/model-gateways/capabilities') return { ok: true,
        data: { standaloneImageGeneration: true, ...(supported ? { mediaTurnOverridesV1: true } : {}) } }
      if (path === '/chat/admission/context') return { ok: true, data: {
        protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace, predecessor,
        root: { ...predecessor, status: rootStatus, workspacePaths: [] },
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 }
      } }
      if (path === '/chat/admission/receipt' && body) {
        events.push('receipt')
        return { ok: true, data: { protocolVersion: 1, status: 'absent', sessionId: body.sessionId, namespace: body.namespace, requestKey: body.requestKey } }
      }
      throw Error(path)
    }
  })
  const store = new Store(test.info().outputPath('journal'))
  const dispatcher = new Dispatcher(new Service(store, gateway), gateway)
  const overrides: MediaTurnOverrides = { version: 1, image: { connectionId: image.id, aspectRatio: '9:16', size: '1152x2048' } }
  const submission = queueSubmission('给海报画一只猫', { sessionId: scope.taskId, model: image.modelId,
    modelRef: image.id, requiredModelKind: 'image', mediaTurnOverrides: overrides })
  try {
    const { state: empty } = await dispatcher.read(scope.taskId)
    supported = false
    await expect(dispatcher.enqueue(scope.taskId, empty.revision, 'rejected-enqueue', 'media-1', submission)).rejects.toThrow(/未确认支持本轮媒体参数/)
    expect((await dispatcher.read(scope.taskId)).state.entries).toEqual([])
    supported = true
    const { state: saved } = await dispatcher.enqueue(scope.taskId, empty.revision, 'enqueue', 'media-1', submission)
    const pending = saved.entries[0]
    expect(pending.phase).toBe('pending')
    expect(pending.envelope.mediaTurnOverrides).toEqual(overrides)
    const changed: MediaTurnOverrides = { version: 1, image: { connectionId: image.id, quality: 'high' } }
    expect(() => applyNextTurnQueueMutation(saved, saved.revision, { kind: 'edit', id: pending.id, entryRevision: pending.revision,
      envelope: { ...pending.envelope, mediaTurnOverrides: changed }, at: Date.now() })).toThrow(/媒体参数已固定/)
    const { state: edited } = await dispatcher.editDraft(scope.taskId, saved.revision, 'edit-text', pending.id, pending.revision,
      { ...pending.envelope.draft, text: '给竖屏海报画一只猫', revision: pending.envelope.draft.revision + 1 })
    expect(edited.entries[0].envelope.mediaTurnOverrides).toEqual(overrides)
    submission.mediaTurnOverrides = changed
    image.mediaConfig.size = '4096x2304'
    rootStatus = 'succeeded'
    const first = (await dispatcher.reconcile(scope.taskId)).state.entries[0]
    expect(first.phase).toBe('admission-unknown')
    if (first.phase !== 'admission-unknown') throw new Error('Expected an unconfirmed, frozen request')
    expect(sent).toEqual([first.frozen.wireBody])
    expect(JSON.parse(sent[0])).toMatchObject({ message: '给竖屏海报画一只猫', modelRef: image.id, mediaTurnOverrides: overrides })
    await dispatcher.reconcile(scope.taskId)
    expect(sent).toHaveLength(1)
    supported = false
    const blocked = await dispatcher.reconcile(scope.taskId, true)
    expect(blocked.dispatchError).toContain('未确认支持本轮媒体参数')
    expect(blocked.state.entries[0]).toEqual(first)
    expect(sent).toHaveLength(1)
    supported = true
    events.length = 0
    const retried = await dispatcher.reconcile(scope.taskId, true)
    expect(events.slice(0, 3)).toEqual(['receipt', 'post', 'receipt'])
    expect(sent).toEqual([first.frozen.wireBody, first.frozen.wireBody])
    expect(retried.state.entries[0]).toEqual(first)
  } finally { await dispatcher.close() }
})

test('恢复有本轮参数的原执行：降级不重投，重启后仍按原请求恢复', async () => {
  const { EngineQueueGateway: Gateway, NextTurnDispatcher: Dispatcher,
    NextTurnQueueMutationService: Service, NextTurnQueueStore: Store } = await loadQueueFixture()
  const predecessor = { runId: 'original-root', attemptId: 'original-attempt', version: 3 }
  const target = { ...predecessor, turnId: 'original-turn' }
  const root = { ...target, sessionId: scope.taskId, status: 'interrupted', modelId: 'image-A', workspacePaths: [] }
  const overrides: MediaTurnOverrides = { version: 1, image: { connectionId: root.modelId, aspectRatio: '9:16', size: '1152x2048' } }
  const continued = { ...root, attemptId: 'continued-attempt', version: 4, status: 'succeeded', userMessageId: 'original-user', assistantMessageId: 'continued-assistant' }
  const journal = test.info().outputPath('recovery-journal')
  const sent: string[] = [], receiptQueries: unknown[] = []
  let supported = false
  function start() {
    const signal = new AbortController().signal
    const gateway = new Gateway({
      snapshot: () => ({ mode: 'embedded', baseUrl: 'http://127.0.0.1:12345', instanceId: 'fixture', phase: 'ready' }),
      signal: () => signal,
      headers: async () => ({}),
      fetch: async (url: string, init: RequestInit) => {
        expect(new URL(url).pathname).toBe('/api/v1/chat')
        expect(init.method).toBe('POST')
        sent.push(String(init.body))
        return new Response(null, { status: 200 })
      },
      request: async ({ path, body, query }: { path: string; body?: { requestKey: string }; query?: Record<string, string> }) => {
        if (path === '/model-gateways/capabilities') return { ok: true, data: supported ? { mediaTurnOverridesV1: true } : {} }
        if (path === '/chat/admission/context') {
          const current = sent.length < 2 ? root : continued
          return { ok: true, data: { protocolVersion: 1, tenantId: scope.tenantId, sessionId: scope.taskId, namespace: scope.namespace,
            root: current, predecessor: { runId: current.runId, attemptId: current.attemptId, version: current.version },
            transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 } } }
        }
        if (path === '/chat/runs') {
          expect(query).toEqual({ sessionId: scope.taskId })
          return { ok: true, data: { runs: [{ ...root, requestConfig: { mediaTurnOverrides: overrides } }] } }
        }
        if (path === '/chat/continuation/receipt' && body) {
          receiptQueries.push(body)
          if (sent.length < 2) return { ok: true, data: { protocolVersion: 1, status: 'absent', sessionId: scope.taskId,
            namespace: scope.namespace, requestKey: body.requestKey } }
          return { ok: true, data: { protocolVersion: 1, status: 'accepted', run: continued,
            receipt: { ...JSON.parse(sent[1]).continuation, sessionId: scope.taskId, rootRunId: root.runId,
              previousAttemptId: predecessor.attemptId, attemptId: continued.attemptId, rootVersion: continued.version,
              assistantIdentityKind: 'continuation-segment', assistantAnchorId: 'original-assistant',
              userMessageId: continued.userMessageId, assistantMessageId: continued.assistantMessageId } } }
        }
        throw Error(path)
      }
    })
    return new Dispatcher(new Service(new Store(journal), gateway), gateway)
  }
  let dispatcher = start()
  try {
    await expect(dispatcher.restart(scope.taskId, target)).rejects.toThrow(/未确认支持本轮媒体参数/)
    expect((await dispatcher.read(scope.taskId)).state.entries).toEqual([])
    expect(sent).toEqual([])
    supported = true
    const first = (await dispatcher.restart(scope.taskId, target)).state.entries[0]
    expect(first?.phase).toBe('admission-unknown')
    if (first?.phase !== 'admission-unknown') throw new Error('Expected a frozen continuation')
    expect(first.envelope.recovery).toEqual({ ...target, mediaTurnOverridesVersion: 1 })
    expect(first.envelope).not.toHaveProperty('mediaTurnOverrides')
    const { wireBody, requestKey, bodyDigest } = first.frozen
    expect(sent).toEqual([wireBody])
    expect(JSON.parse(sent[0])).toEqual({ sessionId: scope.taskId, continuation: { protocolVersion: 1,
      namespace: scope.namespace, owner: scope.owner, predecessor, turnId: target.turnId, requestKey, bodyDigest } })

    await dispatcher.close()
    dispatcher = start()
    supported = false
    const blocked = await dispatcher.restart(scope.taskId, target)
    expect(blocked.dispatchError).toContain('未确认支持本轮媒体参数')
    expect(blocked.state.entries).toEqual([first])
    expect(sent).toEqual([wireBody])
    supported = true
    const completed = await dispatcher.restart(scope.taskId, target)
    expect(completed.state.entries).toEqual([expect.objectContaining({ id: first.id, phase: 'terminal', outcome: 'succeeded', frozen: first.frozen })])
    const exactQuery = { sessionId: scope.taskId, namespace: scope.namespace, requestKey, bodyDigest }
    expect(receiptQueries).toEqual([exactQuery, exactQuery, exactQuery, exactQuery])
    const observed = await dispatcher.restart(scope.taskId, target)
    expect(observed.state.entries).toEqual(completed.state.entries)
    expect(receiptQueries.slice(4)).toEqual([exactQuery])
    expect(sent).toEqual([wireBody, wireBody])
  } finally { await dispatcher.close() }
})

test('远端只接收当前出图的连接引用；直出请求不携带普通模型的工具配置', async () => {
  const options = { sessionId: scope.taskId, model: 'chat', imageGenerationModelRef: 'image-B' }
  let direct: Record<string, unknown> = {}
  await dispatchChatRequest(
    async (body) => {
      direct = body
    },
    '正常聊天',
    options,
    true
  )
  const context = {
    baseUrl: 'http://127.0.0.1',
    headers: {},
    signal: new AbortController().signal,
    configuredRoot: ''
  }
  const original = globalThis.fetch
  globalThis.fetch = async () => Response.json({ code: 200, data: { runs: [] } })
  try {
    const sanitized = await prepareRemoteChatBody(
      { ...direct, imageApiKey: 'fixture', imageBaseUrl: '/not-sent' },
      context
    )
    expect(sanitized).toMatchObject({ model: 'chat', imageGenerationModelRef: 'image-B' })
    expect(sanitized).not.toHaveProperty('imageApiKey')
    expect(sanitized).not.toHaveProperty('imageBaseUrl')
    await expect(
      prepareRemoteChatBody({ ...direct, imageGenerationModelRef: { model: 'text' } }, context)
    ).rejects.toThrow(/连接无效/)
    await dispatchChatRequest(
      async (body) => {
        direct = body
      },
      '直接生成',
      { ...options, model: 'image-A', requiredModelKind: 'image' },
      false
    )
    expect(direct).toHaveProperty('requiredModelKind', 'image')
    expect(direct).not.toHaveProperty('imageGenerationModelRef')
  } finally {
    globalThis.fetch = original
  }
})

test('视频与音频（配音/转写/音乐）委派引用：直发、远端白名单、流式媒体交付物和音频预览识别', async () => {
  const mediaTurnOverrides: MediaTurnOverrides = {
    version: 1,
    video: { connectionId: 'video-1', aspectRatio: '9:16', resolution: '720p', duration: '4s' },
    audioTts: { connectionId: 'tts-1', voiceId: 'voice-2', speed: 1.25 },
    audioMusic: { connectionId: 'music-1', outputFormat: 'wav' }
  }
  const options = {
    sessionId: scope.taskId,
    model: 'chat',
    videoGenerationModelRef: 'video-1',
    audioTtsModelRef: 'tts-1',
    audioTranscriptionModelRef: 'stt-1',
    audioMusicModelRef: 'music-1'
  }
  let direct: Record<string, unknown> = {}
  await dispatchChatRequest(
    async (body) => {
      direct = body
    },
    '帮我做一段视频并配音和背景音乐',
    { ...options, mediaTurnOverrides },
    true
  )
  expect(stripOriginalDeliveryGuidance(String(direct.message))).toBe('帮我做一段视频并配音和背景音乐')
  expect(direct).toMatchObject({
    videoGenerationModelRef: 'video-1',
    audioTtsModelRef: 'tts-1',
    audioTranscriptionModelRef: 'stt-1',
    audioMusicModelRef: 'music-1'
  })
  expect(direct.mediaTurnOverrides).toEqual(mediaTurnOverrides)

  const context = {
    baseUrl: 'http://127.0.0.1',
    headers: {},
    signal: new AbortController().signal,
    configuredRoot: ''
  }
  const original = globalThis.fetch
  globalThis.fetch = async () => Response.json({ code: 200, data: { runs: [] } })
  try {
    const sanitized = await prepareRemoteChatBody(direct, context)
    expect(sanitized).toMatchObject({
      videoGenerationModelRef: 'video-1',
      audioTtsModelRef: 'tts-1',
      audioTranscriptionModelRef: 'stt-1',
      audioMusicModelRef: 'music-1'
    })
    expect(sanitized.mediaTurnOverrides).toEqual(mediaTurnOverrides)
    await expect(
      prepareRemoteChatBody({ ...direct, videoGenerationModelRef: 'another-video' }, context)
    ).rejects.toThrow(/与所选模型连接不匹配/)
    await expect(
      prepareRemoteChatBody({ ...direct, toolResponse: { requestId: 'approval-1' } }, context)
    ).rejects.toThrow(/只能用于发送新一轮/)
    await expect(
      prepareRemoteChatBody({ ...direct, mediaTurnOverrides: { ...mediaTurnOverrides, apiKey: 'fixture' } }, context)
    ).rejects.toThrow(/本轮媒体参数无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, videoGenerationModelRef: 'bad ref', mediaTurnOverrides: undefined }, context)
    ).rejects.toThrow(/视频模型连接无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, audioTtsModelRef: 123, mediaTurnOverrides: undefined }, context)
    ).rejects.toThrow(/配音模型连接无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, audioTranscriptionModelRef: '' }, context)
    ).rejects.toThrow(/音频转写模型连接无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, audioMusicModelRef: 'bad ref', mediaTurnOverrides: undefined }, context)
    ).rejects.toThrow(/音乐模型连接无效/)

    await dispatchChatRequest(
      async (body) => {
        direct = body
      },
      '直出图像',
      { ...options, model: 'image-A', requiredModelKind: 'image' },
      false
    )
    expect(direct).not.toHaveProperty('videoGenerationModelRef')
    expect(direct).not.toHaveProperty('audioTtsModelRef')
    expect(direct).not.toHaveProperty('audioTranscriptionModelRef')
    expect(direct).not.toHaveProperty('audioMusicModelRef')
  } finally {
    globalThis.fetch = original
  }

  const normalized = normalizeFinalResult({
    schemaVersion: 1,
    sessionId: 'sess-media',
    turnId: 'turn-1',
    runId: 'run-1',
    assistantMessageId: 'msg-1',
    text: '已生成视频和配音',
    publishedAt: 1700000000000,
    items: [
      {
        id: 'item-video',
        name: 'clip.mp4',
        path: '生成视频/clip.mp4',
        mimeType: 'video/mp4',
        size: 40 * 1024 * 1024,
        sha256: 'a'.repeat(64),
        assetId: 'asset-video-1',
        mediaAssetId: 'media-video-1',
        mediaJobId: 'job-video-1',
        durationMs: 5000,
        width: 1280,
        height: 720,
        kind: 'file'
      },
      {
        id: 'item-audio',
        name: 'voice.mp3',
        path: '生成音频/voice.mp3',
        mimeType: 'audio/mpeg',
        size: 120000,
        sha256: 'b'.repeat(64),
        assetId: 'asset-audio-1',
        mediaAssetId: 'media-audio-1',
        kind: 'file'
      }
    ]
  })
  expect(normalized?.items).toHaveLength(2)
  expect(normalized?.items[0]).toMatchObject({
    mediaAssetId: 'media-video-1',
    mediaJobId: 'job-video-1',
    durationMs: 5000,
    width: 1280,
    height: 720
  })
  expect(streamMediaDeliverableKind(normalized!.items[0])).toBe('video')
  expect(streamMediaDeliverableKind(normalized!.items[1])).toBe('audio')
  expect(mimeFor('narration.mp3')).toBe('audio/mpeg')
  expect(previewKindFor('narration.mp3')).toBe('audio')
  expect(previewKindFor('clip.ogg')).toBe('audio')
  expect(previewKindFor('clip.m4a')).toBe('audio')
  expect(PREVIEW_FORMATS).toContain('mp3')
  expect(PREVIEW_FORMATS).toContain('wav')
})
