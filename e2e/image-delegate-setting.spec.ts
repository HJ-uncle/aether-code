// The scoped preference deliberately stores connection identifiers only; it must survive unrelated account writes and old/corrupt data.
import { expect, test } from '@playwright/test'
import { mergeImageDelegateSettings, mergeMediaDelegateSettings } from '../src/shared/image-delegate-setting'
import { imageDelegateRef, canDelegateImages, mediaDelegateRef } from '../src/renderer/src/core/engine/image-delegate'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

test('两个账户和本机分别设置当前出图连接，重启后仍可按身份读取，只清除当前账户', () => {
  const alice = engineStorageKey({
    mode: 'remote',
    baseUrl: 'https://example.test/v1/',
    accountId: 'alice'
  })
  const bob = engineStorageKey({
    mode: 'remote',
    baseUrl: 'https://example.test/v1',
    accountId: 'bob'
  })
  let saved = mergeImageDelegateSettings({ [alice]: 'id-from-a', '': 'embedded-id' })
  saved = mergeImageDelegateSettings({ [bob]: 'id-from-b' }, saved)
  expect(imageDelegateRef({ imageDelegates: saved }, alice)).toBe('id-from-a')
  saved = mergeImageDelegateSettings({ [alice]: '' }, saved)
  const restored = {
    imageDelegates: mergeImageDelegateSettings(JSON.parse(JSON.stringify(saved)), {}, false)
  }
  expect(imageDelegateRef(restored, alice)).toBeUndefined()
  expect(imageDelegateRef(restored, bob)).toBe('id-from-b')
  expect(imageDelegateRef(restored, '')).toBe('embedded-id')
})

test('不能把旧引擎猜出的种类、停用、无密钥和对话连接显示为可用出图选择', () => {
  expect(canDelegateImages({ isEnabled: true })).toBe(false)
  expect(canDelegateImages({ modelKind: 'chat', isEnabled: true })).toBe(false)
  expect(canDelegateImages({ modelKind: 'image', isEnabled: false })).toBe(false)
  expect(
    canDelegateImages({ modelKind: 'image', isEnabled: true, credentialStatus: 'unavailable' })
  ).toBe(false)
  expect(canDelegateImages({ modelKind: 'image', isEnabled: true })).toBe(true)
})

test('无效记录不能覆盖合法账户。启动可恢复其他有效设置，运行时拒绝错误写入', () => {
  const supplied = { wrong: { id: 'other' }, alice: 'id-a', bob: 'id-b\u0000' }
  expect(mergeImageDelegateSettings(supplied, {}, false)).toEqual({ alice: 'id-a' })
  expect(() => mergeImageDelegateSettings(supplied, { valid: 'retain-me' })).toThrow(/标识无效/)
  expect(mergeImageDelegateSettings(undefined, {}, false)).toEqual({})
})

test('视频、配音、转写与音乐默认设置复用同套隔离合并与校验规则', () => {
  const videoSaved = mergeMediaDelegateSettings({ '': 'vid-local', remote: 'vid-remote' }, {}, true, '视频模型')
  const ttsSaved = mergeMediaDelegateSettings({ remote: 'tts-1' }, {}, true, '配音模型')
  const sttSaved = mergeMediaDelegateSettings({ remote: 'stt-1' }, {}, true, '转写模型')
  const musicSaved = mergeMediaDelegateSettings({ remote: 'music-1' }, {}, true, '音乐模型')
  const pref = {
    videoDelegates: videoSaved,
    audioTtsDelegates: ttsSaved,
    audioTranscriptionDelegates: sttSaved,
    audioMusicDelegates: musicSaved
  }
  expect(mediaDelegateRef('video', pref, '')).toBe('vid-local')
  expect(mediaDelegateRef('video', pref, 'remote')).toBe('vid-remote')
  expect(mediaDelegateRef('audio-tts', pref, 'remote')).toBe('tts-1')
  expect(mediaDelegateRef('audio-transcription', pref, 'remote')).toBe('stt-1')
  expect(mediaDelegateRef('audio-music', pref, 'remote')).toBe('music-1')
  expect(() => mergeMediaDelegateSettings('bad', {}, true, '视频模型')).toThrow(/视频模型设置格式无效/)
  expect(() => mergeMediaDelegateSettings({ remote: 'id\u0000' }, {}, true, '配音模型')).toThrow(/配音模型连接标识无效/)
  expect(() => mergeMediaDelegateSettings({ remote: 'id\u0000' }, {}, true, '音乐模型')).toThrow(/音乐模型连接标识无效/)
})
