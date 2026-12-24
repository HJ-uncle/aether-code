/** Model import and the manual settings form must agree on output modality, even on legacy records and aliases. */
import { expect, test } from 'vitest'
import { readCodexModelCatalog } from '../codex-model-catalog'
import { groupModelsByKind, isImageModel } from '../model-kind'
import { buildModelGatewayImportRequest, parseCodexGatewayConfig, parseModelGatewayDraft } from '../../renderer/src/core/engine/model-gateway-import'
import { gatewayModelKey, imageHostProblem } from '../../renderer/src/core/engine/image-model-routing'
import { buildModelUpdate, initialModelForm, newModelCredentials, newModelOverrides } from '../../renderer/src/core/engine/model-form'
import type { EngineModel } from '../../renderer/src/core/engine/models'

const toml = `model_provider = 'team'
model = 'vision-assistant'
model_catalog_json = 'models.json'
[model_providers.team]
name = 'Drawing gateway'
base_url = 'https://fixture.invalid/v1'
experimental_bearer_token = 'temporary-test-credential'`
const imageIds = ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']

test('能看图不等于能出图：四个历史图像 ID 和自定义图片输出在导入、保存请求中保持正确分类', () => {
  const records = [
    ...['vision-assistant', ...imageIds].map(slug => ({ slug, input_modalities: ['text', 'image'] })),
    { slug: 'studio-draw', output_modalities: ['image'] },
    { slug: 'gpt-image-test-conversation', output_modalities: ['text'], input_modalities: ['image'] }
  ]
  const { document, credentials } = parseCodexGatewayConfig(toml, readCodexModelCatalog(JSON.stringify({ models: records })))
  const { models, key } = document.gateways[0]
  expect(groupModelsByKind(models).map(group => [group.kind, group.models.map(m => m.modelId)])).toEqual([
    ['chat', ['vision-assistant', 'gpt-image-test-conversation']], ['image', [...imageIds, 'studio-draw']]
  ])
  const request = buildModelGatewayImportRequest(document, credentials, { [key]: ['studio-draw'] })
  expect(request.document.gateways[0].models.find(row => row.modelId === 'studio-draw')?.modelKind).toBe('image')
  expect(request.models[key]).toEqual(['studio-draw'])
  const malformed = { ...document, gateways: [{ ...document.gateways[0], models: [{ modelId: 'unknown', modelKind: '3d' }] }] }
  expect(() => parseModelGatewayDraft(malformed)).toThrow(/modelKind.*chat、image、video 或 audio/)
})

test('手动改成出图模型不提交对话预算或能力，无法从名字推断的别名和显式对话修正不丢失', () => {
  const saved: EngineModel = { id: 'record', modelId: 'custom-studio', provider: 'custom', tenantId: 'test', baseUrl: 'https://fixture.invalid/v1', apiKey: '...1234', isEnabled: true, createdAt: 1, updatedAt: 1 }
  const imageForm = { ...initialModelForm(saved), modelKind: 'image' as const, contextWindow: 'bad hidden field', vision: true }
  expect(newModelOverrides(imageForm)).toBeUndefined()
  expect(buildModelUpdate(saved, imageForm)).toEqual({ modelKind: 'image' })
  const known = { ...saved, modelId: imageIds[0] }
  expect(isImageModel(initialModelForm(known))).toBe(true)
  expect(buildModelUpdate(known, { ...initialModelForm(known), modelKind: 'chat' })).toEqual({
    modelKind: 'chat',
    capabilityOverrides: { vision: true, thinking: true, toolCalling: true }
  })
  expect(buildModelUpdate({ ...saved, modelKind: 'image' }, { ...imageForm, displayName: 'Updated name' })).toEqual({ displayName: 'Updated name' })
})


test('Codex 只使用活动配置明确指定且能对话的模型作为 Responses 调用模型，勾选项与调用模型独立', () => {
  const records = [{ slug: 'first-listed-chat', output_modalities: ['text'] }, ...imageIds.map(slug => ({ slug })),
    { slug: 'vision-assistant', input_modalities: ['image'], output_modalities: ['text'], visibility: 'hide' },
    { slug: 'speech-studio', output_modalities: ['audio'] }, { slug: 'disabled-chat', supported_in_api: false }]
  const catalog = readCodexModelCatalog(JSON.stringify({ models: records }))
  const rows = (config: string) => parseCodexGatewayConfig(config, catalog).document.gateways[0].models
  const explicit = toml + '\nwire_api = "responses"'
  expect(rows(explicit).filter(isImageModel).map(model => model.imageHostModel)).toEqual(imageIds.map(() => 'vision-assistant'))
  const { document, credentials } = parseCodexGatewayConfig(explicit, catalog), key = document.gateways[0].key
  expect(buildModelGatewayImportRequest(document, credentials, { [key]: [imageIds[2]] }).document.gateways[0].models)
    .toEqual([{ modelId: imageIds[2], modelKind: 'image', imageHostModel: 'vision-assistant' }])
  for (const source of [toml, explicit.replace("model = 'vision-assistant'", ''), ...[imageIds[0], 'speech-studio', 'disabled-chat', 'whisper-1'].map(id => explicit.replace("'vision-assistant'", `'${id}'`))]) {
    expect(rows(source).filter(isImageModel).map(model => model.imageHostModel)).toEqual(imageIds.map(() => undefined))
  }
  expect(rows(explicit.replace("'vision-assistant'", "'custom-active-chat'")).filter(isImageModel).map(model => model.imageHostModel)).toEqual(imageIds.map(() => 'custom-active-chat'))
  const profile = explicit + '\n[profiles.studio]\nmodel = "chat-for-profile"'
  expect(rows('profile = "studio"\n' + profile).filter(isImageModel).map(model => model.imageHostModel)).toEqual(imageIds.map(() => 'chat-for-profile'))
})

test('Aether 图像模型逐行选择协议，允许重新导入显式清空，未勾选的空调用模型不影响确认', () => {
  const base = parseCodexGatewayConfig(toml, [{ slug: 'vision-assistant' }, ...imageIds.map(slug => ({ slug }))]).document
  const gateway = base.gateways[0], keyed = (id: string) => gatewayModelKey(gateway.key, id)
  const file = parseModelGatewayDraft({ ...base, gateways: [{ ...gateway, models: [
    { modelId: imageIds[0], imageHostModel: 'host-one' }, { modelId: imageIds[1], imageHostModel: 'host-two' }, { modelId: imageIds[2], imageHostModel: null }, { modelId: imageIds[3] }
  ] }] })
  const edits = new Map<string, string | null>([[keyed(imageIds[1]), null], [keyed(imageIds[2]), 'host-three'], [keyed(imageIds[3]), '']])
  expect(buildModelGatewayImportRequest(file, {}, { [gateway.key]: imageIds.slice(0, 3) }, {}, 'embedded', edits).document.gateways[0].models.map(row => [row.modelId, row.imageHostModel])).toEqual([[imageIds[0], 'host-one'], [imageIds[1], null], [imageIds[2], 'host-three']])
  expect(() => buildModelGatewayImportRequest(file, {}, { [gateway.key]: imageIds }, {}, 'embedded', edits)).toThrow(/填写.*对话模型 ID/)
  for (const invalid of ['', 'has space', imageIds[0], imageIds[1], 'a'.repeat(257), 42]) {
    expect(() => parseModelGatewayDraft({ ...base, gateways: [{ ...gateway, models: [{ modelId: imageIds[0], imageHostModel: invalid }, { modelId: imageIds[1] }] }] })).toThrow(/imageHostModel/)
  }
  expect(() => parseModelGatewayDraft({ ...base, gateways: [{ ...gateway, models: [{ modelId: 'chat-id', modelKind: 'chat', imageHostModel: 'host-one' }] }] })).toThrow(/仅图像模型/)
})

test('Responses 与 Images 网关均允许声明标准鉴权与传输头，只做键名格式校验', () => {
  const gateway = { key: 'legacy', name: 'Legacy gateway', apiFormat: 'openai-responses', baseUrl: 'https://fixture.invalid/v1',
    auth: { type: 'bearer', requiredHeaders: ['Content-Type'] }, models: [{ modelId: 'draw', modelKind: 'image' }] }
  const source = { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [gateway] }
  const type = 'application/json; charset=utf-8'
  const request = buildModelGatewayImportRequest(parseModelGatewayDraft(source), { legacy: { extraHeaders: { 'content-type': type } } }, { legacy: ['draw'] })
  expect(request.document.gateways[0].auth.requiredHeaders).toEqual(['content-type'])
  expect(request.credentials.legacy.extraHeaders).toEqual({ 'content-type': type })
  const images = parseModelGatewayDraft({ ...source, gateways: [{ ...gateway, apiFormat: 'openai', auth: { type: 'bearer', requiredHeaders: ['Authorization'] } }] })
  expect(images.gateways[0].auth.requiredHeaders).toEqual(['authorization'])
  expect(() => parseModelGatewayDraft({ ...source, gateways: [{ ...gateway, auth: { type: 'bearer', requiredHeaders: ['bad name'] } }] })).toThrow('请求头名称')
})

test('手填 Images 可仅用请求头，编辑时不回填值且显式移除旧凭据', () => {
  const image: EngineModel = { id: 'header-model', tenantId: 't', provider: 'custom', modelId: 'draw', modelKind: 'image', apiKey: '...1234', baseUrl: 'https://fixture.invalid/v1', isEnabled: true, createdAt: 1, updatedAt: 1, extraHeaderNames: ['x-project', 'x-old'] }
  const entered = { id: 2, name: 'X-New', value: 'fixture-new-value' }
  const draft = { ...initialModelForm(), modelKind: 'image' as const, modelId: image.modelId, baseUrl: image.baseUrl, requestHeaders: [entered] }
  expect(newModelCredentials({ ...draft, headersOnly: true })).toEqual({ extraHeaders: { 'x-new': entered.value } })
  expect(newModelCredentials({ ...draft, apiKey: 'fixture-image-key' })).toEqual({ apiKey: 'fixture-image-key', extraHeaders: { 'x-new': entered.value } })
  expect(() => newModelCredentials(draft)).toThrow('请填写 API Key')
  expect(() => newModelCredentials({ ...draft, headersOnly: true, requestHeaders: [] })).toThrow('至少要配置一个请求头')
  const edit = initialModelForm(image)
  expect(edit.requestHeaders.map(({ name, value }) => [name, value])).toEqual([['x-project', ''], ['x-old', '']])
  expect(buildModelUpdate(image, edit)).toEqual({})
  expect(buildModelUpdate(image, { ...edit, headersOnly: true, requestHeaders: [edit.requestHeaders[0], entered] }))
    .toEqual({ apiKey: null, extraHeaders: { 'x-new': entered.value, 'x-old': null } })
  expect(() => buildModelUpdate(image, { ...edit, modelKind: 'chat' })).toThrow('请先移除')
  expect(() => buildModelUpdate(image, { ...edit, baseUrl: 'https://other.invalid/v1' })).toThrow('重新填写或移除')
})

test('手动添加默认 Images；修改调用模型和切回 Images 各写其真实意图，对话用途不会携带调用模型', () => {
  const image: EngineModel = { id: 'fixture', tenantId: 't', provider: 'custom', modelId: 'draw', modelKind: 'image', apiKey: '...1234', baseUrl: 'https://fixture.invalid/v1', isEnabled: true, createdAt: 1, updatedAt: 1 }
  expect(initialModelForm().imageHostModel).toBeNull(); expect(buildModelUpdate(image, initialModelForm(image))).toEqual({})
  const responses = { ...image, imageHostModel: 'host-a' }
  expect(initialModelForm(responses).imageHostModel).toBe('host-a')
  expect(buildModelUpdate(responses, { ...initialModelForm(responses), imageHostModel: 'host-b' })).toEqual({ imageHostModel: 'host-b' })
  expect(buildModelUpdate(responses, { ...initialModelForm(responses), imageHostModel: null })).toEqual({ imageHostModel: null })
  expect(buildModelUpdate(responses, { ...initialModelForm(responses), modelKind: 'chat' })).not.toHaveProperty('imageHostModel')
  expect(imageHostProblem('draw', 'draw')).toContain('必须是对话模型'); expect(imageHostProblem('draw', '')).toContain('请填写')
})

test('四类模型高级参数与端点约束：图像尺寸、视频端点画幅/seed 校验、音频转写格式与时间戳', () => {
  const imageSaved: EngineModel = {
    id: 'img-adv',
    tenantId: 't',
    provider: 'custom',
    modelId: 'gpt-image-1',
    modelKind: 'image',
    apiKey: '...1234',
    baseUrl: 'https://fixture.invalid/v1',
    isEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    mediaConfig: { aspectRatio: '16:9', size: '1536x1024', quality: 'high' },
  }
  const imgForm = initialModelForm(imageSaved)
  expect(imgForm.imageSize).toBe('1536x1024')
  expect(imgForm.imageAspectRatio).toBe('16:9')
  expect(imgForm.imageQuality).toBe('high')
  expect(buildModelUpdate(imageSaved, {
    ...imgForm,
    imageSize: '2048x1152',
    imageQuality: 'hd',
    imageSeed: '7',
    mediaExtraParams: '{"style": "vivid"}'
  })).toEqual({
    mediaConfig: {
      aspectRatio: '16:9',
      size: '2048x1152',
      quality: 'hd',
      seed: 7,
      extraParams: { style: 'vivid' }
    },
  })

  const videoSaved: EngineModel = {
    id: 'vid-adv',
    tenantId: 't',
    provider: 'fal',
    modelId: 'fal-ai/veo3.1/image-to-video',
    modelKind: 'video',
    apiKey: '...1234',
    baseUrl: 'https://queue.fal.run',
    isEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video', aspectRatio: 'auto', duration: '4s', resolution: '720p', generateAudio: false },
  }
  expect(() => buildModelUpdate(videoSaved, { ...initialModelForm(videoSaved), videoOperation: 'text-to-video' })).toThrow(/视频端点与所选任务不匹配/)
  const customVideo: EngineModel = { ...videoSaved, provider: 'custom', modelId: 'custom-video' }
  const t2vUpdate = buildModelUpdate(customVideo, {
    ...initialModelForm(customVideo),
    videoOperation: 'text-to-video',
    videoAspectRatio: '21:9',
    videoDuration: '10s',
    videoResolution: '480p',
    videoGenerateAudio: null,
    videoSeed: '42',
    mediaExtraParams: '{"cfg_scale": 0.6}',
  })
  // Custom free-form values are preserved verbatim without forced enum clamping; null generateAudio omits the field
  expect(t2vUpdate.mediaConfig).toEqual({
    protocol: 'fal-queue',
    operation: 'text-to-video',
    aspectRatio: '21:9',
    duration: '10s',
    resolution: '480p',
    seed: 42,
    extraParams: { cfg_scale: 0.6 },
  })
  expect(() => buildModelUpdate(videoSaved, { ...initialModelForm(videoSaved), videoSeed: '-5' })).toThrow(/随机种子/)

  const audioSaved: EngineModel = {
    id: 'aud-stt',
    tenantId: 't',
    provider: 'openai',
    modelId: 'whisper-1',
    modelKind: 'audio',
    apiKey: '...1234',
    baseUrl: 'https://api.openai.com/v1',
    isEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription', responseFormat: 'verbose_json', timestamps: true },
  }
  const sttForm = initialModelForm(audioSaved)
  expect(sttForm.audioProtocol).toBe('openai-audio-transcription')
  expect(sttForm.audioResponseFormat).toBe('verbose_json')
  expect(sttForm.audioTimestamps).toBe(true)
  expect(buildModelUpdate(audioSaved, { ...sttForm, audioResponseFormat: 'srt', audioTimestamps: false })).toEqual({
    mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription', responseFormat: 'srt', timestamps: false },
  })
})
