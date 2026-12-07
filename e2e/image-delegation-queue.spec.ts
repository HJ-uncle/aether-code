/** Enqueue under one image connection, edit the model catalog, then dispatch on the real main-process queue path. */
import { expect, test } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import type { EngineQueueGateway } from '../src/main/next-turn-engine-gateway'
import type { NextTurnQueueScope } from '../src/shared/next-turn-queue'
import { prepareRemoteChatBody } from '../src/main/engine/remote-workspace'
import { dispatchChatRequest } from '../src/renderer/src/core/engine/chat-send-request'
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

test('排队后保留原出图连接；同名连接、移除连接和引擎降级均不会改投', async () => {
  const bundle = test.info().outputPath('queue.cjs')
  mkdirSync(dirname(bundle), { recursive: true })
  await build({
    stdin: {
      contents: `export { EngineQueueGateway } from './src/main/next-turn-engine-gateway';export { queueSubmission } from './src/renderer/src/core/engine/session-queue-entry'`,
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    external: ['react'],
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
            contents: 'export function assertAllowed(){ throw Error("unexpected file") }'
          }))
        }
      }
    ]
  })
  const { EngineQueueGateway: Gateway, queueSubmission } = createRequire(__filename)(bundle) as {
    EngineQueueGateway: new (p: unknown) => EngineQueueGateway
    queueSubmission: typeof draft
  }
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
    options,
    true
  )
  expect(direct).toMatchObject({
    videoGenerationModelRef: 'video-1',
    audioTtsModelRef: 'tts-1',
    audioTranscriptionModelRef: 'stt-1',
    audioMusicModelRef: 'music-1'
  })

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
    await expect(
      prepareRemoteChatBody({ ...direct, videoGenerationModelRef: 'bad ref' }, context)
    ).rejects.toThrow(/视频模型连接无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, audioTtsModelRef: 123 }, context)
    ).rejects.toThrow(/配音模型连接无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, audioTranscriptionModelRef: '' }, context)
    ).rejects.toThrow(/音频转写模型连接无效/)
    await expect(
      prepareRemoteChatBody({ ...direct, audioMusicModelRef: 'bad ref' }, context)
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
