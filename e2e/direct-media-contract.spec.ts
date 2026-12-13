/** Frozen direct-media V1 validation and history compatibility; no engine or UI is started. */
import { test, expect } from '@playwright/test'
import { DIRECT_MEDIA_INVALID, directMediaForChat, readDirectMedia, sameDirectMedia, type DirectMediaRequest } from '../src/shared/direct-media-contract'
import { normalizeRootRun } from '../src/renderer/src/core/engine/root-run-state'

const video = (): DirectMediaRequest<'video'> => ({
  version: 1,
  slot: 'video',
  connectionId: 'video-connection',
  operation: 'text-to-video',
  params: { aspectRatio: '16:9', resolution: '1920x1080', duration: '5' }
})
const tts = (): DirectMediaRequest<'audioTts'> => ({
  version: 1,
  slot: 'audioTts',
  connectionId: 'tts-connection',
  operation: 'text-to-speech',
  params: { voiceId: 'voice-1', speed: 1.15 }
})
const music = (): DirectMediaRequest<'audioMusic'> => ({
  version: 1,
  slot: 'audioMusic',
  connectionId: 'music-connection',
  operation: 'text-to-music',
  params: { duration: '30', outputFormat: 'mp3' }
})
const chat = (directMedia: unknown = video()) => ({ message: '生成一段视频', model: 'video-connection', directMedia })

test('accepts the three frozen direct-media operations and preserves valid parameters', () => {
  expect(readDirectMedia(video())).toEqual(video())
  expect(readDirectMedia(tts(), { model: 'tts-connection', mediaConfig: { operation: 'text-to-speech', voiceId: 'default-voice' } })).toEqual(tts())
  expect(readDirectMedia(music(), { modelRef: 'music-connection', mediaConfig: { operation: 'text-to-music' } })).toEqual(music())
})

test('retains model defaults with empty parameters and rejects unknown fields', () => {
  expect(readDirectMedia({ ...video(), params: {} }).params).toEqual({})
  expect(() => readDirectMedia({ ...video(), unknown: true })).toThrow(DIRECT_MEDIA_INVALID)
  expect(() => readDirectMedia({ ...video(), params: { ...video().params, prompt: '不能混入提示词' } })).toThrow(DIRECT_MEDIA_INVALID)
  expect(() => readDirectMedia({ ...tts(), params: { duration: '30' } })).toThrow(DIRECT_MEDIA_INVALID)
})

test('rejects mismatched slot, operation and media configuration', () => {
  expect(() => readDirectMedia({ ...video(), slot: 'image' })).toThrow(DIRECT_MEDIA_INVALID)
  expect(() => readDirectMedia({ ...video(), operation: 'text-to-image' })).toThrow(DIRECT_MEDIA_INVALID)
  expect(() => readDirectMedia({ ...tts(), operation: 'text-to-music' })).toThrow(DIRECT_MEDIA_INVALID)
  expect(() => readDirectMedia(music(), { model: 'music-connection', mediaConfig: { operation: 'text-to-speech' } })).toThrow(DIRECT_MEDIA_INVALID)
})

test('requires the exact current main-model connection, including explicit route expectations', () => {
  expect(() => readDirectMedia(video(), { model: 'another-video-connection' })).toThrow('直接媒体模型连接与主模型不一致，请重新选择。')
  expect(() => readDirectMedia(video(), { model: 'video-connection', expectedModel: 'another-video-connection' })).toThrow('直接媒体模型连接与主模型不一致，请重新选择。')
  expect(() => readDirectMedia(video(), { modelRef: 'video-connection', expectedModelRef: 'another-video-connection' })).toThrow('直接媒体模型连接与主模型不一致，请重新选择。')
  expect(() => readDirectMedia(video(), { model: 'video-connection', videoGenerationModelRef: 'video-connection' })).toThrow(DIRECT_MEDIA_INVALID)
})

test('requires a TTS voice unless a nonblank default exists', () => {
  const withoutVoice = { ...tts(), params: { speed: 1 } }
  expect(() => readDirectMedia(withoutVoice, { model: 'tts-connection', mediaConfig: { operation: 'text-to-speech' } })).toThrow('请选择配音音色，或在模型设置中配置默认音色。')
  expect(() => readDirectMedia(withoutVoice, { model: 'tts-connection', mediaConfig: { operation: 'text-to-speech', voiceId: '  ' } })).toThrow('请选择配音音色，或在模型设置中配置默认音色。')
  expect(readDirectMedia(withoutVoice, { model: 'tts-connection', mediaConfig: { operation: 'text-to-speech', voiceId: 'default-voice' } }).params).toEqual({ speed: 1 })
  const defaultSpeed = { model: 'tts-connection', mediaConfig: { operation: 'text-to-speech', voiceId: 'default-voice', speed: 1.5 } }
  expect(() => readDirectMedia({ ...tts(), params: {} }, defaultSpeed)).toThrow('0.7 至 1.2')
  expect(readDirectMedia(withoutVoice, defaultSpeed).params).toEqual({ speed: 1 })
})

test('a chat wire body retains stored TTS defaults without embedding model configuration', () => {
  expect(directMediaForChat({ ...chat({ ...tts(), params: { speed: 1.1 } }), model: 'tts-connection' })).toEqual({ ...tts(), params: { speed: 1.1 } })
  expect(directMediaForChat({ ...chat({ ...tts(), params: {} }), model: 'tts-connection' })).toEqual({ ...tts(), params: {} })
})

test('rejects invalid aspect ratios, pixel sizes and inconsistent video geometry', () => {
  for (const params of [
    { aspectRatio: '0:9' },
    { aspectRatio: '16:9:1' },
    { resolution: '0x1080' },
    { resolution: '1920x1080x1' },
    { aspectRatio: '4:3', resolution: '1920x1080' }
  ]) expect(() => readDirectMedia({ ...video(), params })).toThrow(/画幅|像素/u)
})

test('compares routes through their normalized field order', () => {
  expect(readDirectMedia(video())).toEqual(video())
  expect(sameDirectMedia({ ...video(), params: { duration: '5', resolution: '1920x1080', aspectRatio: '16:9' } }, video())).toBe(true)
  expect(sameDirectMedia(video(), { ...video(), connectionId: 'different-connection' })).toBe(false)
  expect(sameDirectMedia(video(), undefined)).toBe(false)
  expect(sameDirectMedia(undefined, undefined)).toBe(true)
})

test('admits a direct chat request but never mixes attachments, knowledge, skills or delegated tools', () => {
  expect(directMediaForChat(chat())).toEqual(video())
  for (const [field, value] of [
    ['attachments', []],
    ['knowledgeBases', ['kb']],
    ['skills', ['skill']],
    ['mcpServers', ['mcp']],
    ['toolkits', ['toolkit']],
    ['imageGenerationModelRef', 'image-connection'],
    ['mediaTurnOverrides', {}],
    ['agentId', 'agent-A'],
    ['collaborators', []]
  ]) expect(() => directMediaForChat({ ...chat(), [field]: value })).toThrow(DIRECT_MEDIA_INVALID)
})

test('rejects direct media on continuation and tool-response turns and on another run', () => {
  for (const field of ['continuation', 'toolResponse', 'runId']) {
    expect(() => directMediaForChat({ ...chat(), [field]: null })).toThrow(DIRECT_MEDIA_INVALID)
  }
  expect(directMediaForChat({ message: '普通对话', model: 'video-connection' })).toBeUndefined()
})

test('keeps legacy root runs readable and discards malformed direct-media history', () => {
  const legacy = {
    schemaVersion: 1,
    runId: 'run-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    userMessageId: 'user-1',
    status: 'succeeded',
    version: 1,
    pending: [],
    requestConfig: { agentId: 'agent-1' }
  }
  expect(normalizeRootRun(legacy)?.requestConfig).toEqual({ agentId: 'agent-1' })
  expect(normalizeRootRun({ ...legacy, requestConfig: { directMedia: video() } })?.requestConfig?.directMedia).toEqual(video())
  expect(normalizeRootRun({ ...legacy, requestConfig: { agentId: 'agent-1', directMedia: { ...video(), params: {} } } })?.requestConfig).toEqual({ agentId: 'agent-1' })
  expect(normalizeRootRun({ ...legacy, requestConfig: { directMedia: { ...video(), params: {} } } })?.requestConfig).toEqual({ directMedia: { ...video(), params: {} } })
  expect(normalizeRootRun({ ...legacy, requestConfig: { agentId: 'agent-1', directMedia: 'damaged' } })?.requestConfig).toEqual({ agentId: 'agent-1' })
  const mediaTurnOverrides = { version: 1, image: { connectionId: 'image-connection', aspectRatio: '9:16', size: '1152x2048', quality: 'high' } }
  expect(normalizeRootRun({ ...legacy, requestConfig: { modelKind: 'image', mediaTurnOverrides } })?.requestConfig).toEqual({ modelKind: 'image', mediaTurnOverrides })
  expect(normalizeRootRun({ ...legacy, requestConfig: { mediaTurnOverrides } })?.requestConfig).toEqual({ mediaTurnOverrides })
  expect(normalizeRootRun({ ...legacy, requestConfig: { modelKind: 'image', mediaTurnOverrides: { ...mediaTurnOverrides, image: { ...mediaTurnOverrides.image, quality: 'ultra' } } } })?.requestConfig).toEqual({ modelKind: 'image' })
  expect(normalizeRootRun({ ...legacy, requestConfig: { directMedia: video(), mediaTurnOverrides } })?.requestConfig).toEqual({ directMedia: video() })
})
