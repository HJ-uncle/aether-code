// Exercise the user-visible default, the connection used on the wire, and optional-tool compatibility without a provider.
import { expect, test } from '@playwright/test'
import {
  canDelegateAudioMusic,
  canDelegateAudioTranscription,
  canDelegateAudioTts,
  canDelegateVideo,
  resolveAudioMusicDelegate,
  resolveAudioTranscriptionDelegate,
  resolveAudioTtsDelegate,
  resolveDefaultAudioMusicModel,
  resolveDefaultAudioTranscriptionModel,
  resolveDefaultAudioTtsModel,
  resolveDefaultImageModel,
  resolveDefaultVideoModel,
  resolveImageDelegate,
  resolveVideoDelegate
} from '../src/renderer/src/core/engine/image-delegate'
import {
  canOfferImageDelegation,
  requireImageFeature
} from '../src/renderer/src/core/engine/model-settings-request'
import { getEngineSource, publishEngineSource } from '../src/renderer/src/core/engine/source'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

const row = (id: string, createdAt: number, patch: Partial<EngineModel> = {}): EngineModel => ({
  id,
  createdAt,
  updatedAt: createdAt,
  tenantId: 'owner',
  provider: 'local',
  modelId: 'image-studio',
  modelKind: 'image',
  isEnabled: true,
  apiKey: '',
  baseUrl: '',
  ...patch
})
const settings = (preferred?: string): { imageDelegates: Record<string, string> } => ({
  imageDelegates: preferred ? { remote: preferred } : {}
})
const first = row('old', 1),
  second = row('new', 2),
  chat = row('chat', 0, { modelKind: 'chat' })

test('默认出图连接：零配置、第一条、追加、调序、批量同一时间和重启都稳定', () => {
  expect(resolveDefaultImageModel(settings(), 'remote', [chat])).toBeUndefined()
  for (const catalog of [[first], [second, first, chat], [chat, first, second]]) {
    expect(resolveDefaultImageModel(settings(), 'remote', catalog)?.id).toBe('old')
    expect(resolveImageDelegate(settings(), 'remote', catalog)?.id).toBe('old')
  }
  const cohort = [
    row('x2', 8, { modelId: 'a', provider: 'b' }),
    row('x1', 8, { modelId: 'a', provider: 'a' }),
    row('x0', 8, { modelId: 'b', provider: 'a' })
  ]
  for (const catalog of [cohort, [...cohort].reverse()])
    expect(resolveImageDelegate(settings(), 'remote', catalog)?.id).toBe('x1')
})

test('手选的同名连接优先；不可用、改为对话或删除后回退，不窜到另一账户', () => {
  const pref = settings('new')
  expect(resolveImageDelegate(pref, 'remote', [chat, first, second])?.id).toBe('new')
  expect(resolveImageDelegate(pref, 'another-account', [chat, first, second])?.id).toBe('old')
  for (const replacement of [
    { ...second, isEnabled: false },
    { ...second, credentialStatus: 'unavailable' as const },
    { ...second, modelKind: 'chat' as const }
  ]) {
    expect(resolveDefaultImageModel(pref, 'remote', [replacement, first])?.id).toBe('old')
    expect(resolveImageDelegate(pref, 'remote', [replacement, first])?.id).toBe('old')
  }
  expect(resolveImageDelegate(pref, 'remote', [first])?.id).toBe('old')
})

test('列表非空但全部停用仍标一个默认，调用为空；删掉最后一个时不造默认', () => {
  const off = { ...first, isEnabled: false },
    broken = { ...second, credentialStatus: 'unavailable' as const }
  for (const [preference, expected] of [
    [undefined, 'old'],
    ['new', 'new']
  ] as const) {
    expect(resolveDefaultImageModel(settings(preference), 'remote', [chat, broken, off])?.id).toBe(
      expected
    )
    expect(
      resolveImageDelegate(settings(preference), 'remote', [chat, broken, off])
    ).toBeUndefined()
  }
  const legacy = row('legacy', 0, { modelId: 'gpt-image-legacy', modelKind: undefined })
  expect(resolveDefaultImageModel(settings(), 'remote', [legacy])?.id).toBe('legacy')
  expect(resolveImageDelegate(settings(), 'remote', [legacy])).toBeUndefined()
  expect(resolveDefaultImageModel(settings('old'), 'remote', [])).toBeUndefined()
})

test('自动出图不阻断旧引擎的纯文字回合；切源重新确认，短暂故障可恢复', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let calls = 0,
    response: { ok: boolean; code: number; data?: Record<string, boolean> } = {
      ok: false,
      code: 404
    }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      aether: {
        engine: {
          request: async () => {
            calls++
            return response
          }
        }
      }
    }
  })
  const source = (instanceId: string): number => {
    publishEngineSource({
      mode: 'embedded',
      phase: 'ready',
      baseUrl: 'http://localhost',
      instanceId
    })
    return getEngineSource()
  }
  try {
    const old = source('default-policy-old')
    expect(await Promise.all([canOfferImageDelegation(old), canOfferImageDelegation(old)])).toEqual(
      [false, false]
    )
    await expect(requireImageFeature('imageReferenceEditing', old)).rejects.toThrow(
      /不支持参考图编辑/
    )
    expect(calls).toBe(1)
    response = { ok: false, code: 503 }
    const updated = source('default-policy-new')
    expect(await canOfferImageDelegation(updated)).toBe(false)
    response = {
      ok: true,
      code: 0,
      data: { delegatedImageGeneration: true, imageReferenceEditing: true }
    }
    expect(await canOfferImageDelegation(updated)).toBe(true)
    expect(calls).toBe(3)
    await expect(canOfferImageDelegation(old)).rejects.toThrow(/引擎连接已变化/)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
    publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle' })
  }
})

test('视频与音频（配音/转写）默认模型：独立手选、按创建时间稳定回退、协议变更与全部停用语义一致', () => {
  const v1 = row('vid-1', 1, {
    provider: 'fal',
    modelId: 'minimax-h3-image-to-video',
    modelKind: 'video',
    mediaConfig: { protocol: 'fal-queue', operation: 'image-to-video' }
  })
  const v2 = row('vid-2', 2, {
    provider: 'fal',
    modelId: 'veo3.1-text-to-video',
    modelKind: 'video',
    mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video' }
  })
  const tts1 = row('tts-1', 1, {
    provider: 'elevenlabs',
    modelId: 'eleven_multilingual_v2',
    modelKind: 'audio',
    mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech' }
  })
  const tts2 = row('tts-2', 2, {
    provider: 'elevenlabs',
    modelId: 'eleven_flash_v2_5',
    modelKind: 'audio',
    mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech' }
  })
  const stt1 = row('stt-1', 1, {
    provider: 'openai',
    modelId: 'whisper-1',
    modelKind: 'audio',
    mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription' }
  })
  const stt2 = row('stt-2', 2, {
    provider: 'openai',
    modelId: 'gpt-4o-transcribe',
    modelKind: 'audio',
    mediaConfig: { protocol: 'openai-audio-transcription', operation: 'audio-transcription' }
  })
  const music1 = row('music-1', 1, {
    provider: 'openai',
    modelId: 'minimax/music-3',
    modelKind: 'audio',
    mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '10s' }
  })
  const music2 = row('music-2', 2, {
    provider: 'fal',
    modelId: 'minimax/music-3',
    modelKind: 'audio',
    mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music' }
  })
  const catalog = [chat, first, v2, v1, tts2, tts1, stt2, stt1, music2, music1]

  expect(canDelegateVideo(v1)).toBe(true)
  expect(canDelegateAudioTts(tts1)).toBe(true)
  expect(canDelegateAudioTts(stt1)).toBe(false)
  expect(canDelegateAudioTts(music1)).toBe(false)
  expect(canDelegateAudioTranscription(stt1)).toBe(true)
  expect(canDelegateAudioTranscription(tts1)).toBe(false)
  expect(canDelegateAudioTranscription(music1)).toBe(false)
  expect(canDelegateAudioMusic(music1)).toBe(true)
  expect(canDelegateAudioMusic(tts1)).toBe(false)
  expect(canDelegateAudioMusic(stt1)).toBe(false)

  // 未显式选择时按创建时间稳定选最早项，且视频/配音/转写/音乐互不干扰
  expect(resolveDefaultVideoModel({ videoDelegates: {} }, 'remote', catalog)?.id).toBe('vid-1')
  expect(resolveVideoDelegate({ videoDelegates: {} }, 'remote', catalog)?.id).toBe('vid-1')
  expect(resolveDefaultAudioTtsModel({ audioTtsDelegates: {} }, 'remote', catalog)?.id).toBe('tts-1')
  expect(resolveAudioTtsDelegate({ audioTtsDelegates: {} }, 'remote', catalog)?.id).toBe('tts-1')
  expect(
    resolveDefaultAudioTranscriptionModel({ audioTranscriptionDelegates: {} }, 'remote', catalog)?.id
  ).toBe('stt-1')
  expect(
    resolveAudioTranscriptionDelegate({ audioTranscriptionDelegates: {} }, 'remote', catalog)?.id
  ).toBe('stt-1')
  expect(resolveDefaultAudioMusicModel({ audioMusicDelegates: {} }, 'remote', catalog)?.id).toBe('music-1')
  expect(resolveAudioMusicDelegate({ audioMusicDelegates: {} }, 'remote', catalog)?.id).toBe('music-1')

  // 手选优先且按账户/引擎隔离
  expect(resolveVideoDelegate({ videoDelegates: { remote: 'vid-2' } }, 'remote', catalog)?.id).toBe('vid-2')
  expect(resolveVideoDelegate({ videoDelegates: { remote: 'vid-2' } }, 'other', catalog)?.id).toBe('vid-1')
  expect(resolveAudioTtsDelegate({ audioTtsDelegates: { remote: 'tts-2' } }, 'remote', catalog)?.id).toBe('tts-2')
  expect(
    resolveAudioTranscriptionDelegate({ audioTranscriptionDelegates: { remote: 'stt-2' } }, 'remote', catalog)?.id
  ).toBe('stt-2')
  expect(resolveAudioMusicDelegate({ audioMusicDelegates: { remote: 'music-2' } }, 'remote', catalog)?.id).toBe('music-2')
  expect(resolveAudioMusicDelegate({ audioMusicDelegates: { remote: 'music-2' } }, 'other', catalog)?.id).toBe('music-1')

  // 原先手选的配音模型被编辑改为转写协议后，TTS 默认自动回退，不能误用转写模型
  const convertedToStt = {
    ...tts2,
    mediaConfig: { protocol: 'openai-audio-transcription' as const, operation: 'audio-transcription' as const }
  }
  expect(
    resolveDefaultAudioTtsModel({ audioTtsDelegates: { remote: 'tts-2' } }, 'remote', [tts1, convertedToStt])?.id
  ).toBe('tts-1')
  expect(
    resolveAudioTtsDelegate({ audioTtsDelegates: { remote: 'tts-2' } }, 'remote', [tts1, convertedToStt])?.id
  ).toBe('tts-1')

  // 全部停用/密钥不可用时：设置页保留默认标记，画布调用解析返回 undefined
  const offV1 = { ...v1, isEnabled: false }
  const brokenV2 = { ...v2, credentialStatus: 'unavailable' as const }
  expect(resolveDefaultVideoModel({ videoDelegates: { remote: 'vid-2' } }, 'remote', [offV1, brokenV2])?.id).toBe('vid-2')
  expect(resolveVideoDelegate({ videoDelegates: { remote: 'vid-2' } }, 'remote', [offV1, brokenV2])).toBeUndefined()

  const offStt = { ...stt1, isEnabled: false }
  expect(resolveDefaultAudioTranscriptionModel({ audioTranscriptionDelegates: {} }, 'remote', [offStt])?.id).toBe('stt-1')
  expect(resolveAudioTranscriptionDelegate({ audioTranscriptionDelegates: {} }, 'remote', [offStt])).toBeUndefined()

  // 缺失 mediaConfig 的旧音频记录按 provider / modelId 兜底归类，与引擎 defaultAudioConfig 保持一致
  const legacyMusic = {
    id: 'music-legacy',
    provider: 'fal',
    modelId: 'minimax/music-3',
    modelKind: 'audio' as const,
    isEnabled: true,
    createdAt: 10
  }
  const legacyMusicByName = {
    id: 'music-legacy-custom',
    provider: 'custom',
    modelId: 'minimax-music-3',
    modelKind: 'audio' as const,
    isEnabled: true,
    createdAt: 11
  }
  const legacyStt = {
    id: 'stt-legacy',
    provider: 'openai',
    modelId: 'whisper-1',
    modelKind: 'audio' as const,
    isEnabled: true,
    createdAt: 12
  }
  expect(canDelegateAudioMusic(legacyMusic)).toBe(true)
  expect(canDelegateAudioMusic(legacyMusicByName)).toBe(true)
  expect(canDelegateAudioTts(legacyMusic)).toBe(false)
  expect(canDelegateAudioTranscription(legacyStt)).toBe(true)
  expect(resolveAudioMusicDelegate({ audioMusicDelegates: {} }, 'remote', [legacyMusicByName, legacyMusic, legacyStt])?.id).toBe('music-legacy')
  expect(resolveAudioTranscriptionDelegate({ audioTranscriptionDelegates: {} }, 'remote', [legacyMusic, legacyStt])?.id).toBe('stt-legacy')
})
