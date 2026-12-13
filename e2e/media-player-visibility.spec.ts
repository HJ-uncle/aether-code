/** Pure state contract for viewport-gated stream players: no browser or engine is required. */
import { expect, test } from '@playwright/test'
import {
  initialMediaPlayerLifecycle,
  mediaPlayerShouldAuthorize,
  mediaPlayerShouldMount,
  rememberMediaPlayerPosition,
  restoredMediaPlayerPosition,
  transitionMediaPlayer
} from '../src/renderer/src/features/artifacts/media-player-visibility'

test('大量视口外音视频只保留元数据，近区也不提前授权或创建播放器', () => {
  expect(initialMediaPlayerLifecycle).toEqual({ phase: 'idle', currentTime: 0 })
  for (const zone of ['outside', 'near'] as const) {
    const state = transitionMediaPlayer(initialMediaPlayerLifecycle, zone)
    expect(state.phase).toBe(zone === 'near' ? 'near' : 'idle')
    expect(mediaPlayerShouldAuthorize(state.phase)).toBe(false)
    expect(mediaPlayerShouldMount(state.phase, false)).toBe(false)
  }
  const visible = transitionMediaPlayer(initialMediaPlayerLifecycle, 'visible')
  expect(visible.phase).toBe('active')
  expect(mediaPlayerShouldAuthorize(visible.phase)).toBe(true)
  expect(mediaPlayerShouldMount(visible.phase, true)).toBe(true)
})

test('离开视口默认暂停并在近区保留，离屏播放不能自行恢复', () => {
  const visible = transitionMediaPlayer(initialMediaPlayerLifecycle, 'visible')
  const near = transitionMediaPlayer(visible, 'near')
  expect(near.phase).toBe('retained')
  expect(mediaPlayerShouldAuthorize(near.phase)).toBe(false)
  expect(mediaPlayerShouldMount(near.phase, true)).toBe(true)
  expect(mediaPlayerShouldMount(near.phase, false)).toBe(false)
  expect(transitionMediaPlayer(near, 'near').phase).toBe('retained')
  expect(transitionMediaPlayer(near, 'visible').phase).toBe('active')
})

test('离开保留区清除播放器与 URL 后仍保存并恢复有效播放位置', () => {
  const visible = transitionMediaPlayer(initialMediaPlayerLifecycle, 'visible')
  const remembered = rememberMediaPlayerPosition(visible, 42.75)
  const unloaded = transitionMediaPlayer(remembered, 'outside')
  expect(unloaded).toEqual({ phase: 'idle', currentTime: 42.75 })
  expect(mediaPlayerShouldAuthorize(unloaded.phase)).toBe(false)
  expect(mediaPlayerShouldMount(unloaded.phase, false)).toBe(false)
  const restored = transitionMediaPlayer(unloaded, 'visible')
  expect(restored.currentTime).toBe(42.75)
  expect(mediaPlayerShouldAuthorize(restored.phase)).toBe(true)
  expect(restoredMediaPlayerPosition(restored.currentTime, 120)).toBe(42.75)
  expect(restoredMediaPlayerPosition(restored.currentTime, 20)).toBe(20)
  expect(restoredMediaPlayerPosition(restored.currentTime, Number.NaN)).toBe(42.75)
})

test('用户操作可在近区显式加载；非法位置不会覆盖已保存位置', () => {
  const near = transitionMediaPlayer(initialMediaPlayerLifecycle, 'near')
  expect(transitionMediaPlayer(near, 'near', true).phase).toBe('active')
  const remembered = rememberMediaPlayerPosition(near, 12)
  expect(rememberMediaPlayerPosition(remembered, -1).currentTime).toBe(12)
  expect(rememberMediaPlayerPosition(remembered, Number.NaN).currentTime).toBe(12)
  expect(restoredMediaPlayerPosition(-1, 100)).toBe(0)
  expect(restoredMediaPlayerPosition(Number.POSITIVE_INFINITY, 100)).toBe(0)
})
