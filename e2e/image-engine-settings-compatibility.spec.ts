/** Settings must never give an old engine an image credential to be tested or stored as a chat model. */
import { expect, test } from '@playwright/test'
import type { EngineRequestInput, EngineRequestResult } from '../src/shared/ipc'
import { createModel, testModel, updateModel, type CreateModelInput } from '../src/renderer/src/core/engine/models'
import { buildModelGatewayImportRequest, type ModelGatewayDocument } from '../src/renderer/src/core/engine/model-gateway-import'
import { submitModelGatewayImport } from '../src/renderer/src/core/engine/model-settings-request'
import { modelConnectionError } from '../src/renderer/src/features/models/model-connection-feedback'
import { getExpectedEngine, getEngineSource, isEngineReady, publishEngineSource } from '../src/renderer/src/core/engine/source'

const path = '/model-gateways/capabilities'
const source = { mode: 'remote', baseUrl: 'https://engine.invalid', instanceId: 'original', accountId: 'fixture', phase: 'ready' } as const
const image: CreateModelInput = { provider: 'custom', modelId: 'studio-alias', modelKind: 'image', baseUrl: 'https://provider.invalid', apiKey: 'fixture-only' }
const ok = (data: unknown): EngineRequestResult => ({ ok: true, code: 200, message: '', data })
function host(capability: () => EngineRequestResult | Promise<EngineRequestResult>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), paths: string[] = [], probes: EngineRequestInput[] = [], writes: EngineRequestInput[] = []
  const before = { ...getExpectedEngine(), phase: isEngineReady() ? 'ready' as const : 'idle' as const }; publishEngineSource(source)
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { aether: { engine: { request: async (input: EngineRequestInput) => {
    paths.push(input.path)
    if (input.path === path) { probes.push(input); return capability() }
    if (input.path === '/models' && input.method === 'GET') return ok([])
    writes.push(input)
    if (input.path.endsWith('/test')) return ok({ success: true })
    return ok({ id: 'saved', isEnabled: true })
  } } } } })
  return { paths, probes, writes, close() {
    if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis, 'window')
    publishEngineSource(before)
  } }
}

test('空目录的旧引擎：首次添加或测试自定义图像别名不传密钥、不发聊天请求', async () => {
  const legacy = host(() => ok({ supported: true, formats: ['openai-responses'] }))
  try {
    await expect(createModel(image)).rejects.toThrow(/更新配套引擎/)
    await expect(testModel('new', image)).rejects.toThrow(/更新配套引擎/)
    expect(legacy.paths).toEqual([path, path]); expect(legacy.writes).toHaveLength(0)
    for (const probe of legacy.probes) { expect(probe.method).toBe('GET'); expect(probe.body).toBeUndefined() }
  } finally { legacy.close() }
})

const entries: ModelGatewayDocument = { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [{ key: 'studio', name: 'Studio', apiFormat: 'openai-responses', baseUrl: 'https://provider.invalid', auth: { type: 'bearer' }, models: [
  { modelId: 'ordinary', modelKind: 'chat', displayName: 'Assistant' }, { modelId: image.modelId, modelKind: 'image' }, { modelId: 'gpt-image-legacy' }
] }] }
const importRows = (selected: string[]) => submitModelGatewayImport(buildModelGatewayImportRequest(entries, { studio: { apiKey: 'fixture-only' } }, { studio: selected }), getExpectedEngine(), getEngineSource())

test('设置列表中的图片行、编辑凭据和勾选图片的网关导入都被旧引擎拦截；普通聊天照常使用', async () => {
  const legacy = host(() => ok({ supported: true, formats: ['openai-responses'] }))
  try {
    const saved = { id: 'row', modelId: image.modelId, modelKind: 'image' as const }
    const feedback = await testModel({ id: 'from-gateway', modelId: 'gpt-image-legacy' }).catch(modelConnectionError)
    expect(feedback).toMatchObject({ kind: 'info', message: expect.stringContaining('更新配套引擎') })
    await expect(updateModel(saved, { apiKey: 'replacement-fixture' })).rejects.toThrow(/更新配套引擎/)
    for (const choice of [[image.modelId], ['ordinary', 'gpt-image-legacy']]) await expect(importRows(choice)).rejects.toThrow(/更新配套引擎/)
    expect(legacy.writes).toHaveLength(0)
    expect(legacy.probes).toHaveLength(4)
    const chat = { ...image, modelKind: 'chat' as const, modelId: 'ordinary' }
    await createModel(chat); await testModel('new', chat); await importRows(['ordinary'])
    expect(legacy.probes).toHaveLength(4)
    expect(legacy.writes.map(input => input.path)).toEqual(['/models', '/models/new/test', '/model-gateways/import'])
    expect(legacy.writes[2].body).toMatchObject({ document: { gateways: [{ models: [{ modelId: 'ordinary', displayName: 'Assistant' }] }] }, models: { studio: ['ordinary'] } })
    expect(JSON.stringify(legacy.writes[2].body)).not.toMatch(/modelKind|studio-alias|gpt-image-legacy/)
  } finally { legacy.close() }
})

test('只采信布尔真值，查不到端点时提示更新，暂时断线时不误判版本；核验后才向同一引擎发一次请求', async () => {
  const ready = ok({ standaloneImageGeneration: true })
  let answer: EngineRequestResult = ready
  const engine = host(() => answer)
  try {
    for (answer of [ok(null), ok({ standaloneImageGeneration: false }), ok({ standaloneImageGeneration: 'true' }), { ok: false, code: 40400, message: 'not found', data: null }]) {
      await expect(testModel('new', image)).rejects.toThrow(/更新配套引擎/)
    }
    answer = { ok: false, code: 503, message: 'unavailable', data: null }
    await expect(createModel(image)).rejects.toThrow(/检查引擎连接/)
    expect(engine.writes).toHaveLength(0)
    answer = ready
    await createModel(image); await testModel('new', image); await importRows([image.modelId])
    expect(engine.paths.slice(-6)).toEqual([path, '/models', path, '/models/new/test', path, '/model-gateways/import'])
    for (const probe of engine.probes) { expect(probe.body).toBeUndefined(); expect(probe.query).toBeUndefined() }
    for (const call of [...engine.writes, ...engine.probes]) expect(call.expectedEngine).toEqual(getExpectedEngine())
    // A downgrade on a later attempt is rechecked. Past success is not a permanent capability grant.
    answer = ok({ supported: true }); await expect(testModel('new', image)).rejects.toThrow(/更新配套引擎/)
    expect(engine.writes).toHaveLength(3)
  } finally { engine.close() }
})

test('能力检查途中换账户或引擎实例，即使旧响应为真也不转交凭据', async () => {
  for (const replacement of [{ ...source, accountId: 'replacement' }, { ...source, instanceId: 'upgraded' }]) {
    const engine = host(() => { publishEngineSource(replacement); return ok({ standaloneImageGeneration: true }) })
    try {
      await expect(importRows([image.modelId])).rejects.toThrow(/引擎连接已变化/)
      expect(engine.paths).toEqual([path]); expect(engine.writes).toHaveLength(0)
    } finally { engine.close() }
  }
})


test('只有明确支持图像自定义头的同一引擎才能收到其配置', async () => {
  let imageRequestHeaders: unknown
  const engine = host(() => ok({ standaloneImageGeneration: true, imageRequestHeaders }))
  const { apiKey: _ignored, ...manual } = { ...image, extraHeaders: { 'x-fixture': 'header-fixture-value' } }
  const document: ModelGatewayDocument = { ...entries, gateways: [{ ...entries.gateways[0], apiFormat: 'openai',
    auth: { type: 'none', requiredHeaders: ['x-fixture'] }, models: [{ modelId: image.modelId, modelKind: 'image' }] }] }
  const body = buildModelGatewayImportRequest(document, { studio: { extraHeaders: manual.extraHeaders } }, { studio: [image.modelId] })
  const send = () => submitModelGatewayImport(body, getExpectedEngine(), getEngineSource())
  try {
    for (imageRequestHeaders of [undefined, false, 'true']) {
      await expect(createModel(manual)).rejects.toThrow(/不支持此图像请求头/)
      await expect(testModel('new', manual)).rejects.toThrow(/不支持此图像请求头/)
      await expect(send()).rejects.toThrow(/不支持此图像请求头/)
    }
    expect(engine.writes).toEqual([])
    imageRequestHeaders = true
    await createModel(manual); await testModel('new', manual); await send()
    expect(engine.writes.map(call => call.path)).toEqual(['/models', '/models/new/test', '/model-gateways/import'])
    for (const call of engine.writes.slice(0, 2)) {
      expect(call.body).toMatchObject({ extraHeaders: manual.extraHeaders })
      expect(call.body).not.toHaveProperty('apiKey')
    }
    expect(engine.writes[2].body).toEqual(body)
    for (const probe of engine.probes) expect(probe.body).toBeUndefined()
  } finally { engine.close() }
})

test('独立核对 Responses 工具标记：手动、列表与重导入在旧引擎上不提交密钥，新引擎保留两个真实 ID', async () => {
  let responses: unknown = false
  const engine = host(() => ok({ standaloneImageGeneration: true, formats: ['openai-responses'], responsesImageGeneration: responses }))
  const saved = { id: 'row', modelKind: 'image' as const, provider: 'gateway:studio', modelId: image.modelId, imageHostModel: 'host-chat' }
  const item = { ...image, imageHostModel: saved.imageHostModel }
  const reimport = (host: string | null | undefined, existing: typeof saved[] = []) => {
    const doc = { ...entries, gateways: [{ ...entries.gateways[0], models: [{ modelId: image.modelId, modelKind: 'image' as const, ...(host !== undefined ? { imageHostModel: host } : {}) }] }] }
    return submitModelGatewayImport(buildModelGatewayImportRequest(doc, { studio: { apiKey: 'fixture-only' } }, { studio: [image.modelId] }), getExpectedEngine(), getEngineSource(), existing)
  }
  try {
    for (responses of [undefined, 'true', false]) await expect(createModel(item)).rejects.toThrow(/Responses 出图工具/)
    await expect(testModel('new', item)).rejects.toThrow(/Responses 出图工具/)
    await expect(testModel(saved)).rejects.toThrow(/Responses 出图工具/)
    await expect(updateModel(saved, { apiKey: 'fixture' })).rejects.toThrow(/Responses 出图工具/)
    await expect(updateModel(saved, { imageHostModel: null })).rejects.toThrow(/Responses 出图工具/)
    await expect(reimport('host-chat')).rejects.toThrow(/Responses 出图工具/)
    await expect(reimport(undefined, [saved])).rejects.toThrow(/Responses 出图工具/)
    await expect(reimport(null, [saved])).rejects.toThrow(/Responses 出图工具/)
    expect(engine.writes).toHaveLength(0); for (const probe of engine.probes) { expect(probe.body).toBeUndefined(); expect(probe.query).toBeUndefined() }
    await reimport(null); expect(JSON.stringify(engine.writes.at(-1)?.body)).not.toContain('imageHostModel')
    responses = true; await createModel(item); await testModel('new', item); await updateModel(saved, { imageHostModel: null }); await reimport('other-host'); await reimport(null, [saved]); await reimport(undefined, [saved])
    expect(engine.writes[1].body).toMatchObject({ modelId: image.modelId, imageHostModel: 'host-chat' }); expect(engine.writes[2].body).toMatchObject({ modelId: image.modelId, imageHostModel: 'host-chat' })
    expect(engine.writes[3].body).toEqual({ imageHostModel: null }); expect(engine.writes[4].body).toMatchObject({ document: { gateways: [{ models: [{ modelId: image.modelId, imageHostModel: 'other-host' }] }] } })
    expect(engine.writes[5].body).toMatchObject({ document: { gateways: [{ models: [{ modelId: image.modelId, imageHostModel: null }] }] } }); expect(JSON.stringify(engine.writes[6].body)).not.toContain('imageHostModel')
  } finally { engine.close() }
})
