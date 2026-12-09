/**
 * 四类模型目录（对话 / 图像 / 视频 / 音频）与能力反馈纯函数契约测试。
 */
import { test, expect } from '@playwright/test'
import { groupModelsByKind, isChatModel, isMediaModel, modelKindOf } from '../src/shared/model-kind'
import { matchCatalogConnection, selectionValue } from '../src/shared/model-catalog-identity'
import { buildMediaConfigFromForm, buildModelUpdate, initialModelForm, newModelOverrides } from '../src/renderer/src/core/engine/model-form'
import { imageSettingsProtocol } from '../src/renderer/src/core/engine/model-settings-request'
import { resolveSubmissionModel, UnavailableSessionModelError } from '../src/renderer/src/core/engine/model-selection'
import { GATEWAY_BATCH_TEST_CONCURRENCY, modelConnectionFeedback, runWithConcurrency } from '../src/renderer/src/features/models/model-connection-feedback'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

function stubModel(overrides: Partial<EngineModel>): EngineModel {
  return {
    id: 'm-1',
    tenantId: 'default',
    provider: 'openai',
    modelId: 'gpt-4o',
    apiKey: '...1234',
    baseUrl: 'https://api.openai.com/v1',
    isEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

test('四类模型分组、身份寻址与聊天路由隔离保持严格边界', () => {
  const chat = stubModel({ id: 'chat-1', modelId: 'gpt-4o', modelKind: 'chat' })
  const image = stubModel({ id: 'img-1', modelId: 'gpt-image-1', modelKind: 'image' })
  const video = stubModel({ id: 'vid-1', provider: 'fal', modelId: 'fal-ai/veo3.1/image-to-video', modelKind: 'video' })
  const audio = stubModel({ id: 'aud-1', provider: 'elevenlabs', modelId: 'eleven_multilingual_v2', modelKind: 'audio' })
  const all = [chat, image, video, audio]

  expect(groupModelsByKind(all).map(g => [g.kind, g.label, g.models.length])).toEqual([
    ['chat', '对话模型', 1],
    ['image', '图像模型', 1],
    ['video', '视频模型', 1],
    ['audio', '音频模型', 1]
  ])

  expect(isChatModel(chat)).toBe(true)
  expect(isMediaModel(video)).toBe(true)
  expect(isMediaModel(audio)).toBe(true)
  expect(modelKindOf(video)).toBe('video')
  expect(modelKindOf(audio)).toBe('audio')

  // 视频/音频连接始终使用保存记录 ID 寻址，不按裸 modelId 匹配
  expect(selectionValue(video, all)).toBe('vid-1')
  expect(selectionValue(audio, all)).toBe('aud-1')
  expect(matchCatalogConnection(all, 'fal-ai/veo3.1/image-to-video')).toEqual({ needsSelection: true })
  expect(matchCatalogConnection(all, 'vid-1')).toEqual({ model: video, needsSelection: false })

  // 聊天提交拒绝视频/音频模型
  expect(() => resolveSubmissionModel({ models: all, loaded: true }, 'vid-1')).toThrow(UnavailableSessionModelError)
  expect(() => resolveSubmissionModel({ models: all, loaded: true }, 'aud-1')).toThrow(UnavailableSessionModelError)
})

test('视频与音频表单构建 mediaConfig、支持自定义手填/留空/extraParams，且协议门禁归入 multimodal', () => {
  const videoForm = {
    ...initialModelForm(),
    modelKind: 'video' as const,
    provider: 'fal',
    modelId: 'fal-ai/veo3.1/image-to-video',
    baseUrl: 'https://queue.fal.run',
    apiKey: 'fal-key-1234567890',
    videoDuration: '5s',
    videoAspectRatio: '21:9',
    videoResolution: '480p',
    mediaExtraParams: '{"cfg_scale": 0.7}'
  }
  expect(newModelOverrides(videoForm)).toBeUndefined()
  // 未指定的 generateAudio / seed 不自动回填默认值，避免污染不支持这些字段的网关
  expect(buildMediaConfigFromForm(videoForm)).toEqual({
    protocol: 'fal-queue',
    operation: 'image-to-video',
    duration: '5s',
    aspectRatio: '21:9',
    resolution: '480p',
    extraParams: { cfg_scale: 0.7 }
  })
  expect(imageSettingsProtocol('video')).toBe('multimodal')
  expect(imageSettingsProtocol('audio')).toBe('multimodal')

  // 全部可选参数留空时仅保留协议与任务
  expect(buildMediaConfigFromForm({
    ...initialModelForm(),
    modelKind: 'video' as const,
    provider: 'fal',
    modelId: 'fal-ai/veo3.1/image-to-video'
  })).toEqual({
    protocol: 'fal-queue',
    operation: 'image-to-video'
  })

  // extraParams 拒绝保留/鉴权字段或非法 JSON
  expect(() => buildMediaConfigFromForm({ ...videoForm, mediaExtraParams: '{"api_key": "leak"}' })).toThrow(/不允许覆盖保留字段/)
  expect(() => buildMediaConfigFromForm({ ...videoForm, mediaExtraParams: '[1,2,3]' })).toThrow(/JSON 对象/)

  const savedAudio = stubModel({
    id: 'aud-1',
    provider: 'elevenlabs',
    modelId: 'eleven_multilingual_v2',
    modelKind: 'audio',
    baseUrl: 'https://api.elevenlabs.io/v1',
    mediaConfig: {
      protocol: 'elevenlabs-tts',
      operation: 'text-to-speech',
      voiceId: 'v-old',
      outputFormat: 'mp3_44100_128'
    }
  })
  const audioForm = {
    ...initialModelForm(savedAudio),
    audioVoiceId: 'v-new',
    audioOutputFormat: 'pcm_44100',
    audioLanguageCode: 'zh',
    audioSpeed: '1.5',
    mediaExtraParams: '{"voice_settings": {"stability": 0.5}}'
  }
  const update = buildModelUpdate(savedAudio, audioForm)
  expect(update.capabilityOverrides).toBeUndefined()
  expect(update.mediaConfig).toEqual({
    protocol: 'elevenlabs-tts',
    operation: 'text-to-speech',
    voiceId: 'v-new',
    outputFormat: 'pcm_44100',
    languageCode: 'zh',
    speed: 1.5,
    extraParams: { voice_settings: { stability: 0.5 } }
  })

  expect(() => buildMediaConfigFromForm({ ...audioForm, audioSpeed: '5.5' })).toThrow(/0\.1 至 4\.0/)

  const savedMusic = stubModel({
    id: 'mus-1',
    provider: 'openai',
    modelId: 'minimax/music-3',
    modelKind: 'audio',
    baseUrl: 'http://127.0.0.1:8189',
    mediaConfig: {
      protocol: 'openai-audio-transcription',
      operation: 'audio-transcription'
    }
  })
  const musicForm = {
    ...initialModelForm(savedMusic),
    audioProtocol: 'fal-queue' as const,
    audioDuration: '10s',
    audioOutputFormat: 'mp3',
    audioSeed: '7'
  }
  const musicUpdate = buildModelUpdate(savedMusic, musicForm)
  expect(musicUpdate.mediaConfig).toEqual({
    protocol: 'fal-queue',
    operation: 'text-to-music',
    duration: '10s',
    outputFormat: 'mp3',
    seed: 7
  })
})

test('fal 预设端点不能保存为其他视频任务，自定义端点保留手选任务', () => {
  const preset = stubModel({ provider: 'fal', modelKind: 'video', modelId: 'fal-ai/veo3.1' })
  const form = initialModelForm(preset)
  expect(form.videoOperation).toBe('text-to-video')
  expect(buildMediaConfigFromForm(form)).toEqual({ protocol: 'fal-queue', operation: 'text-to-video' })
  const wrongTask = { ...form, videoOperation: 'first-last-frame-to-video' as const }
  expect(() => buildModelUpdate(preset, wrongTask)).toThrow('视频端点与所选任务不匹配')
  expect(buildMediaConfigFromForm({ ...wrongTask, modelId: 'studio/custom-video' })).toEqual({
    protocol: 'fal-queue', operation: 'first-last-frame-to-video'
  })
  expect(buildMediaConfigFromForm({ ...wrongTask, provider: 'custom' })).toEqual({
    protocol: 'fal-queue', operation: 'first-last-frame-to-video'
  })
})

test('连接探活反馈区分只读音色拉取、端点资料核验与未核验状态', () => {
  expect(modelConnectionFeedback({
    success: true,
    verification: 'voices-list',
    latency: 88,
    voices: [{ voiceId: 'v1', name: '中文旁白' }]
  }, 'audio')).toEqual({
    kind: 'ok',
    message: '连接已核验（88 ms）：已读取 1 个可用音色，尚未实际生成语音。'
  })

  expect(modelConnectionFeedback({
    success: true,
    verification: 'media-metadata',
    latency: 42
  }, 'video')).toEqual({
    kind: 'ok',
    message: '连接已核验（42 ms）：已读取模型信息，尚未实际发起视频生成。'
  })

  expect(modelConnectionFeedback({
    success: false,
    verification: 'unverified',
    error: '该视频端点无只读模型探测接口'
  }, 'video')).toEqual({
    kind: 'info',
    message: '该视频端点无只读模型探测接口'
  })
})

test('一键测试滑动并发池：最多 10 并发，完成一个立即补位，中止后停止派发', async () => {
  expect(GATEWAY_BATCH_TEST_CONCURRENCY).toBe(10)

  const items = Array.from({ length: 13 }, (_, index) => index + 1)
  const resolvers = new Map<number, () => void>()
  const started: number[] = []
  let active = 0
  let maxActive = 0

  const pending = runWithConcurrency(items, GATEWAY_BATCH_TEST_CONCURRENCY, item => new Promise<number>(resolve => {
    started.push(item)
    active += 1
    maxActive = Math.max(maxActive, active)
    resolvers.set(item, () => {
      active -= 1
      resolve(item * 10)
    })
  }))

  await expect.poll(() => started.length).toBe(10)
  expect(active).toBe(10)
  expect(maxActive).toBe(10)
  expect(started).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

  // Finish just one slow/fast item; the 11th must start immediately while the other 9 stay in flight.
  resolvers.get(3)?.()
  await expect.poll(() => started.length).toBe(11)
  expect(started[10]).toBe(11)
  expect(active).toBe(10)
  expect(maxActive).toBe(10)

  // Finish two more; items 12 and 13 backfill immediately without waiting for the remaining ones.
  resolvers.get(1)?.()
  resolvers.get(11)?.()
  await expect.poll(() => started.length).toBe(13)
  expect(started.slice(11)).toEqual([12, 13])
  expect(active).toBe(10)
  expect(maxActive).toBe(10)

  for (const [id, finish] of resolvers) {
    if (id !== 1 && id !== 3 && id !== 11) finish()
  }
  const results = await pending
  expect(results.sort((a, b) => a - b)).toEqual(items.map(item => item * 10))
  expect(active).toBe(0)

  // Stopping mid-run prevents dispatching queued items.
  let keepGoing = true
  const abortedStarted: number[] = []
  const abortedResolvers: Array<() => void> = []
  const abortedRun = runWithConcurrency(
    [1, 2, 3, 4, 5],
    2,
    item => new Promise<number>(resolve => {
      abortedStarted.push(item)
      abortedResolvers.push(() => resolve(item))
    }),
    () => keepGoing
  )
  await expect.poll(() => abortedStarted.length).toBe(2)
  keepGoing = false
  for (const finish of abortedResolvers) finish()
  expect(await abortedRun).toEqual([1, 2])
  expect(abortedStarted).toEqual([1, 2])
})
