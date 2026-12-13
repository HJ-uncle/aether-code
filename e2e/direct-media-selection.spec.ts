/** Direct media selection: supported operations, explicit-only admission and restored picker state. */
import { expect, test } from '@playwright/test'
import { directMediaSlotOf } from '../src/shared/model-kind'
import { resolveSubmissionModel, UnavailableSessionModelError } from '../src/renderer/src/core/engine/model-selection'
import { resolveComposerMediaCandidate } from '../src/renderer/src/core/engine/image-delegate'
import { modelPickerHint, modelPickerTrigger } from '../src/renderer/src/features/models/model-picker-state'
import { loadSessionModelSelection, saveSessionModelSelection } from '../src/renderer/src/features/conversation/shared/session-model-store'
import { normalizeSessionState } from '../src/renderer/src/features/sessions/state'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

function mediaModel(id: string, modelKind: 'video' | 'audio', operation: string): EngineModel {
  return {
    id, modelId: id, modelKind, provider: modelKind === 'video' ? 'fal' : 'elevenlabs',
    tenantId: 'fixture', apiKey: 'redacted', baseUrl: 'https://example.invalid', isEnabled: true,
    createdAt: 1, updatedAt: 1,
    mediaConfig: modelKind === 'video'
      ? { protocol: 'fal-queue', operation: operation as 'text-to-video' }
      : { protocol: 'elevenlabs-tts', operation: operation as 'text-to-speech' }
  }
}

const video = mediaModel('video-id', 'video', 'text-to-video')
const tts = mediaModel('tts-id', 'audio', 'text-to-speech')
const music = mediaModel('music-id', 'audio', 'text-to-music')

for (const [model, slot, operation] of [
  [video, 'video', 'text-to-video'],
  [tts, 'audioTts', 'text-to-speech'],
  [music, 'audioMusic', 'text-to-music']
] as const) {
  test(`${slot} 主模型构造空参数 directMediaV1 请求`, () => {
    expect(directMediaSlotOf(model)).toBe(slot)
    const resolved = resolveSubmissionModel({ models: [model], loaded: true }, model.id, '', undefined, undefined, { directMedia: true })
    expect(resolved.directMedia).toEqual({ version: 1, slot, connectionId: model.id, operation, params: {} })
  })
}

test('仅显式且已启用的支持用途可直发，继承默认与普通聊天仍拒绝媒体模型', () => {
  const catalog = { models: [video, tts, music], loaded: true }
  for (const model of catalog.models) {
    expect(() => resolveSubmissionModel(catalog, model.id)).toThrow(UnavailableSessionModelError)
    expect(() => resolveSubmissionModel(catalog, '', model.id, undefined, undefined, { directMedia: true })).toThrow(UnavailableSessionModelError)
    expect(() => resolveSubmissionModel(catalog, model.id, '', undefined, undefined, { directMedia: true })).not.toThrow()
  }
  const disabled = { ...video, isEnabled: false }
  expect(() => resolveSubmissionModel({ models: [disabled], loaded: true }, disabled.id, '', undefined, undefined, { directMedia: true })).toThrow(UnavailableSessionModelError)
})

test('图生视频、首尾帧视频和转写不进入直接主模型', () => {
  for (const model of [
    mediaModel('image-video', 'video', 'image-to-video'),
    mediaModel('frames-video', 'video', 'first-last-frame-to-video'),
    mediaModel('transcription', 'audio', 'audio-transcription')
  ]) {
    expect(directMediaSlotOf(model)).toBeNull()
    expect(() => resolveSubmissionModel({ models: [model], loaded: true }, model.id, '', undefined, undefined, { directMedia: true }))
      .toThrow(/文生视频、文本配音和文生音乐/)
  }
})

test('直接媒体主模型使委派候选省略，不改变对话主模型的委派行为', () => {
  const input = {
    slot: 'video' as const, selection: { kind: 'explicit' as const, connectionId: video.id },
    settings: {}, source: 'fixture', catalog: { models: [video], loaded: true }, isImageMainModel: false, canCallTools: true
  }
  expect(resolveComposerMediaCandidate({ ...input, isDirectMediaMainModel: true })).toEqual({ mode: 'omitted' })
  expect(resolveComposerMediaCandidate(input)).toEqual({ mode: 'explicit', model: video })
})

test('触发器区分配音与音乐，旧引擎保留委派并给升级提示', () => {
  expect(modelPickerTrigger(video)).toEqual({ icon: 'video', compactLabel: '视频' })
  expect(modelPickerTrigger(tts)).toEqual({ icon: 'volume-high', compactLabel: '配音' })
  expect(modelPickerTrigger(music)).toEqual({ icon: 'music', compactLabel: '音乐' })
  expect(modelPickerHint({ loading: false, loaded: true, error: null, missingSelection: false, modelCount: 0, directMediaAvailable: false, directMediaCandidateCount: 3 }))
    .toContain('直接设为主模型需要配套新版引擎')
  expect(modelPickerHint({ loading: false, loaded: true, error: null, missingSelection: false, modelCount: 1, directMediaAvailable: true, directMediaCandidateCount: 3 }))
    .toBeUndefined()
})

test('显式直发标记随会话与首页选择恢复，且必须与当前模型一致', () => {
  const values = new Map<string, string>()
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }
  } })
  try {
    saveSessionModelSelection('work-direct', { modelId: video.id, anchorRunId: 'run-1', explicitDirectMedia: true }, 'fixture')
    expect(loadSessionModelSelection('work-direct', 'fixture')).toEqual({ modelId: video.id, anchorRunId: 'run-1', explicitDirectMedia: true })
  } finally {
    if (prior) Object.defineProperty(globalThis, 'localStorage', prior)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
  const state = normalizeSessionState({ homeModelId: video.id, homeDirectMediaChoice: video.id })
  expect(state.homeDirectMediaChoice).toBe(video.id)
  expect(normalizeSessionState({ homeModelId: 'other', homeDirectMediaChoice: video.id }).homeDirectMediaChoice).toBeUndefined()
})
