/** Pure directMediaV1 composer draft projection, validation and primary-model retention. */
import { expect, test } from '@playwright/test'
import type { DirectMediaRequest, DirectMediaSlot } from '../src/shared/direct-media-contract'
import { DIRECT_MEDIA_OPERATIONS } from '../src/shared/direct-media-contract'
import {
  directMediaFromDraft,
  mediaTurnDraftFromDirectMedia,
  mediaTurnDraftForHistory,
  mediaTurnDraftFromOverrides,
  mediaTurnOverridesFromDraft,
  mediaTurnDraftIssue,
  retainMediaTurnPrimary,
  selectedMediaTurnModels,
  type MediaTurnDraft
} from '../src/renderer/src/core/engine/media-turn-draft'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

function model(id: string, slot: DirectMediaSlot, enabled = true): EngineModel {
  return {
    id, tenantId: 'test', provider: slot === 'audioTts' ? 'elevenlabs' : 'fal', modelId: id, isEnabled: enabled,
    modelKind: slot === 'video' ? 'video' : 'audio',
    mediaConfig: slot === 'video' ? { protocol: 'fal-queue', operation: 'text-to-video' } : {
      protocol: slot === 'audioTts' ? 'elevenlabs-tts' : 'fal-queue', operation: DIRECT_MEDIA_OPERATIONS[slot]
    },
    apiKey: '', baseUrl: 'https://example.invalid', createdAt: 1, updatedAt: 1
  }
}

function request(model: EngineModel, slot: DirectMediaSlot): DirectMediaRequest {
  return { version: 1, slot, connectionId: model.id, operation: DIRECT_MEDIA_OPERATIONS[slot], params: {} }
}

const video = model('video-main', 'video')
const tts = model('tts-main', 'audioTts')
const music = model('music-main', 'audioMusic')

const videoDraft: MediaTurnDraft = {
  video: { connectionId: video.id, values: { aspectRatio: '16:9', resolution: '1080p', duration: '6s' } },
  audioMusic: { connectionId: music.id, values: { duration: '60s' } },
  image: { connectionId: 'image-main', values: { size: '1024x1024' } }
}

test('direct request uses only the primary slot and retains model defaults without a draft', () => {
  expect(directMediaFromDraft(undefined, request(video, 'video'))).toEqual(request(video, 'video'))
  expect(directMediaFromDraft(videoDraft, request(video, 'video'))).toEqual({
    ...request(video, 'video'), params: { aspectRatio: '16:9', resolution: '1080p', duration: '6s' }
  })
  expect(directMediaFromDraft({ video: { connectionId: 'another', values: { duration: '8s' } } }, request(video, 'video')).params).toEqual({})
})

test('direct TTS converts numeric speed and accepts configured default voice', () => {
  const draft = { audioTts: { connectionId: tts.id, values: { voiceId: ' narrator ', speed: '1.15' } } }
  expect(directMediaFromDraft(draft, request(tts, 'audioTts')).params).toEqual({ voiceId: 'narrator', speed: 1.15 })
  expect(mediaTurnDraftIssue(undefined, { audioTts: tts }, true)).toContain('请选择配音音色')
  const configured = { ...tts, mediaConfig: { protocol: 'elevenlabs-tts' as const, operation: 'text-to-speech' as const, voiceId: 'default-voice' } }
  expect(mediaTurnDraftIssue(undefined, { audioTts: configured }, true)).toBe('')
  const invalidDefaultSpeed = { ...configured, mediaConfig: { ...configured.mediaConfig, speed: 1.5 } }
  expect(mediaTurnDraftIssue(undefined, { audioTts: invalidDefaultSpeed }, true)).toContain('0.7 至 1.2')
  expect(mediaTurnDraftIssue({ audioTts: { connectionId: tts.id, values: { speed: '1.1' } } }, { audioTts: invalidDefaultSpeed }, true)).toBe('')
  expect(() => directMediaFromDraft({ audioTts: { connectionId: tts.id, values: { speed: '1.21' } } }, request(tts, 'audioTts'))).toThrow()
})

test('direct retry restores only the frozen request, including numeric TTS speed', () => {
  const original: DirectMediaRequest = {
    version: 1, slot: 'audioMusic', connectionId: music.id, operation: 'text-to-music',
    params: { duration: '30s', outputFormat: 'mp3' }
  }
  expect(mediaTurnDraftFromDirectMedia(original)).toEqual({
    audioMusic: { connectionId: music.id, values: { duration: '30s', outputFormat: 'mp3' } }
  })
  expect(mediaTurnDraftFromDirectMedia({ ...original, params: {} })).toBeUndefined()
  expect(mediaTurnDraftFromDirectMedia({
    version: 1, slot: 'audioTts', connectionId: tts.id, operation: 'text-to-speech', params: { voiceId: 'voice', speed: 1.15 }
  })).toEqual({ audioTts: { connectionId: tts.id, values: { voiceId: 'voice', speed: '1.15' } } })
  expect(mediaTurnDraftFromDirectMedia({ ...original, connectionId: 'another' })).toEqual({
    audioMusic: { connectionId: 'another', values: { duration: '30s', outputFormat: 'mp3' } }
  })
  expect(directMediaFromDraft(mediaTurnDraftFromDirectMedia(original), original)).toEqual(original)
  expect(directMediaFromDraft({ audioMusic: { connectionId: 'another', values: { duration: '60s' } } }, original)).toEqual({ ...original, params: {} })
})

test('image history restores only the frozen turn values and accepts their original connection', () => {
  const original = { version: 1 as const, image: { connectionId: 'image-main', aspectRatio: '9:16', size: '1152x2048', quality: 'high' } }
  const draft = mediaTurnDraftFromOverrides(original)
  expect(draft).toEqual({ image: { connectionId: 'image-main', values: { aspectRatio: '9:16', size: '1152x2048', quality: 'high' } } })
  expect(mediaTurnOverridesFromDraft(draft)).toEqual(original)
  expect(mediaTurnDraftFromOverrides(undefined)).toBeUndefined()
  expect(mediaTurnDraftForHistory(null, original, videoDraft)).toEqual(draft)
  expect(mediaTurnDraftForHistory(null, null, videoDraft)).toBeUndefined()
  expect(mediaTurnDraftForHistory(undefined, undefined, videoDraft)).toBe(videoDraft)
})

test('history recovery chooses a real direct request without mixing ordinary image overrides', () => {
  const direct = request(music, 'audioMusic')
  expect(mediaTurnDraftForHistory({ ...direct, params: { duration: '30s' } }, {
    version: 1, image: { connectionId: 'image-main', size: '1024x1024' }
  })).toEqual({ audioMusic: { connectionId: music.id, values: { duration: '30s' } } })
  expect(mediaTurnDraftForHistory(direct, undefined, videoDraft)).toBeUndefined()
  expect(mediaTurnDraftForHistory(null, null, videoDraft)).toBeUndefined()
})

test('direct primary retains only its matching draft and requires enabled selection', () => {
  expect(retainMediaTurnPrimary(videoDraft, video)).toEqual({ video: videoDraft.video })
  expect(retainMediaTurnPrimary(videoDraft, music)).toEqual({ audioMusic: videoDraft.audioMusic })
  expect(retainMediaTurnPrimary(videoDraft, model('other-video', 'video'))).toBeUndefined()
  const catalog = { models: [video, tts, music], loaded: true }
  expect(selectedMediaTurnModels(catalog, video.id, undefined, undefined)).toEqual({ video })
  expect(selectedMediaTurnModels(catalog, model('disabled-video', 'video', false).id, undefined, undefined)).toEqual({})
})

test('direct media validation is not delegated media validation', () => {
  expect(mediaTurnDraftIssue({ video: videoDraft.video }, { video }, true)).toBe('')
  expect(mediaTurnDraftIssue({ audioTts: { connectionId: tts.id, values: { voiceId: 'voice', speed: '1.2' } } }, { audioTts: tts }, true)).toBe('')
  expect(mediaTurnDraftIssue({ audioTts: { connectionId: tts.id, values: { voiceId: 'voice', speed: '2' } } }, { audioTts: tts }, true)).not.toBe('')
})
