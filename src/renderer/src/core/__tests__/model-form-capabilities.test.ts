import { describe, expect, test } from 'vitest'
import {
  buildChatCapabilityPatch,
  buildGatewayModelUpdate,
  canDiscoverCatalog,
  catalogFormDefaults,
  initialModelForm,
  newModelOverrides
} from '../engine/model-form'
import type { EngineModel } from '../engine/models'

function stubModel(overrides: Partial<EngineModel> = {}): EngineModel {
  return {
    id: 'm-1',
    tenantId: 'default',
    provider: 'custom',
    modelId: 'gemini-helium',
    apiKey: '...1234',
    baseUrl: 'https://example.invalid/v1',
    isEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('model form capability switches stay aligned with saved overrides', () => {
  test('new chat model defaults all three switches on and persists them explicitly', () => {
    const form = initialModelForm()
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([true, true, true])
    expect(newModelOverrides(form)).toEqual({
      vision: true,
      thinking: true,
      toolCalling: true,
      contextWindow: 256_000
    })
    expect(newModelOverrides({ ...form, thinking: false })).toEqual({
      vision: true,
      thinking: false,
      toolCalling: true,
      contextWindow: 256_000
    })
  })

  test('unknown existing model (like gemini-helium) displays on and saves true without toggling', () => {
    const model = stubModel({
      resolvedCapabilities: {},
      capabilityOverrides: null
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([true, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({
      vision: true,
      thinking: true,
      toolCalling: true
    })
    expect(buildChatCapabilityPatch(model, { ...form, vision: false })).toEqual({
      vision: false,
      thinking: true,
      toolCalling: true
    })
  })

  test('existing model with engine-reported true capabilities omits unchanged switches', () => {
    const model = stubModel({
      modelId: 'gpt-5.2',
      resolvedCapabilities: { vision: true, thinking: true, toolCalling: true },
      capabilityOverrides: { contextWindow: 128_000 }
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([true, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({})
    expect(buildChatCapabilityPatch(model, { ...form, toolCalling: false })).toEqual({
      toolCalling: false
    })
  })

  test('existing model with engine-reported false vision displays off and never silently enables it', () => {
    const model = stubModel({
      modelId: 'deepseek-chat',
      resolvedCapabilities: { vision: false, toolCalling: true },
      capabilityOverrides: null
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([false, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({ thinking: true })
    expect(buildChatCapabilityPatch(model, { ...form, vision: true })).toEqual({
      vision: true,
      thinking: true
    })
  })

  test('explicit false override wins over engine-reported true capability', () => {
    const model = stubModel({
      modelId: 'gpt-4o',
      resolvedCapabilities: { vision: false, thinking: true, toolCalling: true },
      capabilityOverrides: { vision: false }
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([false, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({})
    expect(buildChatCapabilityPatch(model, { ...form, vision: true })).toEqual({ vision: true })
  })

  test('copying an existing model preserves its displayed effective states on create', () => {
    const source = stubModel({
      modelId: 'deepseek-chat',
      resolvedCapabilities: { vision: false, toolCalling: true },
      capabilityOverrides: null
    })
    const copyForm = initialModelForm(source)
    expect([copyForm.vision, copyForm.thinking, copyForm.toolCalling]).toEqual([false, true, true])
    expect(newModelOverrides(copyForm)).toMatchObject({
      vision: false,
      thinking: true,
      toolCalling: true
    })
  })
})

describe('DeepSeek catalog form', () => {
  test('does not opt in other families on a shared endpoint, native transports or older saved connections', () => {
    const draft = { ...initialModelForm(), provider: 'custom', modelId: 'team/deepseek-chat' }
    expect(canDiscoverCatalog(draft)).toBe(true)
    expect(canDiscoverCatalog({ ...draft, modelId: 'qwen-max', provider: 'deepseek' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, modelId: 'gpt-5', baseUrl: 'https://deepseek.example.invalid/v1' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, provider: 'ollama' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, apiFormat: 'google' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, modelKind: 'image' })).toBe(false)
    expect(canDiscoverCatalog(draft, stubModel({ modelId: draft.modelId }))).toBe(false)
  })

  test('copies explicit choices but never turns the source catalog into manual settings', () => {
    const source = stubModel({ modelId: 'deepseek-flash', supportsCatalogDiscovery: true,
      capabilityOverrides: { toolCalling: false }, resolvedCapabilities: { vision: true, thinking: false, contextWindow: 64000 } })
    const form = catalogFormDefaults(initialModelForm(source), source, new Set())
    expect(newModelOverrides(form)).toEqual({ toolCalling: false })
    expect(buildChatCapabilityPatch(source, form)).toEqual({})
    expect(buildChatCapabilityPatch(source, { ...form, vision: true, toolCalling: null })).toEqual({ vision: true, toolCalling: null })
    const manual = catalogFormDefaults({ ...initialModelForm(), vision: false, contextWindow: '96' }, undefined, new Set(['vision', 'contextWindow']))
    expect(newModelOverrides(manual)).toEqual({ vision: false, contextWindow: 96000 })
  })
})

describe('buildGatewayModelUpdate exposes model-level parameters without touching gateway credentials', () => {
  test('builds image gateway patch with displayName, imageHostModel reset, and mediaConfig', () => {
    const model = stubModel({
      provider: 'gateway:codex-custom',
      modelId: 'gpt-image-2.6-flare',
      displayName: 'gpt-image-2.6-flare',
      modelKind: 'image',
      imageHostModel: 'gpt-6.3-astra',
      mediaConfig: { aspectRatio: '1:1', size: '1024x1024' }
    })
    const form = initialModelForm(model)
    expect(buildGatewayModelUpdate(model, form)).toEqual({})
    expect(buildGatewayModelUpdate(model, {
      ...form,
      displayName: 'Flare 图像',
      imageHostModel: null,
      imageAspectRatio: '16:9',
      imageSize: '1280x720',
      imageQuality: 'high',
      imageSeed: '42'
    })).toEqual({
      displayName: 'Flare 图像',
      imageHostModel: null,
      mediaConfig: { aspectRatio: '16:9', size: '1280x720', quality: 'high', seed: 42 }
    })
  })

  test('builds video and audio gateway patches cleanly', () => {
    const video = stubModel({
      provider: 'gateway:media',
      modelId: 'veo-video',
      displayName: 'veo-video',
      modelKind: 'video',
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '4s' }
    })
    const videoForm = initialModelForm(video)
    expect(buildGatewayModelUpdate(video, { ...videoForm, videoDuration: '8s', videoResolution: '1080p' })).toEqual({
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '8s', resolution: '1080p' }
    })

    const audio = stubModel({
      provider: 'gateway:media',
      modelId: 'tts-voice',
      displayName: 'tts-voice',
      modelKind: 'audio',
      mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-a' }
    })
    const audioForm = initialModelForm(audio)
    expect(buildGatewayModelUpdate(audio, { ...audioForm, audioVoiceId: 'voice-b', audioSpeed: '1.2' })).toEqual({
      mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-b', speed: 1.2 }
    })
  })

  test('includes displayName and capabilityOverrides for gateway chat models', () => {
    const chat = stubModel({
      provider: 'gateway:work',
      modelId: 'gpt-6.3-astra',
      displayName: 'gpt-6.3-astra',
      modelKind: 'chat',
      resolvedCapabilities: { vision: true, thinking: true, toolCalling: true },
      capabilityOverrides: { contextWindow: 128_000 }
    })
    const form = initialModelForm(chat)
    expect(buildGatewayModelUpdate(chat, { ...form, displayName: 'Astra', contextWindow: '256' })).toEqual({
      displayName: 'Astra',
      capabilityOverrides: { contextWindow: 256_000 }
    })
  })
})
