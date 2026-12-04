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
