import { describe, expect, it } from 'vitest'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import {
  extractMediaToolProgress,
  formatAudioMetaTag,
  normalizeDurationLabel,
  parseAspectRatioString,
  selectPendingMediaItems
} from '@renderer/features/artifacts/media-tool-progress'

function tool(overrides: Partial<ToolActivity> & Pick<ToolActivity, 'id' | 'name'>): ToolActivity {
  return {
    args: '{}',
    result: '',
    state: 'running',
    ...overrides
  }
}

describe('media-tool-progress', () => {
  it('extracts video, tts, and music calls while ignoring transcribe_audio and duplicates', () => {
    const video = tool({
      id: 'v1',
      name: 'generate_video',
      args: JSON.stringify({
        prompt: '海浪拍打沙滩',
        duration: '5',
        aspectRatio: '9:16',
        resolution: '1080p',
        useLastImage: true
      }),
      startedAt: 1000
    })
    const tts = tool({
      id: 'a1',
      name: 'generate_audio',
      state: 'done',
      args: JSON.stringify({ text: '欢迎来到新世界。', voiceId: 'warm_zh', languageCode: 'zh', speed: 1.1 })
    })
    const music = tool({
      id: 'm1',
      name: 'generate_music',
      state: 'error',
      error: '上游限流',
      args: JSON.stringify({ prompt: 'Lo-fi 钢琴雨声', duration: '30s', outputFormat: 'mp3' })
    })
    const stt = tool({
      id: 's1',
      name: 'transcribe_audio',
      args: JSON.stringify({ path: 'a.mp3' })
    })

    const extracted = extractMediaToolProgress([video, video, tts, music, stt])
    expect(extracted.videos).toHaveLength(1)
    expect(extracted.videos[0]).toMatchObject({
      id: 'v1',
      index: 1,
      kind: 'video',
      subtype: 'video',
      state: 'running',
      prompt: '海浪拍打沙滩',
      duration: '5s',
      aspectLabel: '9:16',
      resolution: '1080p',
      usesReferenceImage: true,
      startedAt: 1000
    })
    expect(extracted.videos[0].aspectRatio).toBeCloseTo(9 / 16, 4)

    expect(extracted.audios).toHaveLength(2)
    expect(extracted.audios[0]).toMatchObject({
      id: 'a1',
      index: 1,
      subtype: 'tts',
      state: 'succeeded',
      prompt: '欢迎来到新世界。',
      voiceId: 'warm_zh',
      languageCode: 'zh',
      speed: 1.1
    })
    expect(extracted.audios[1]).toMatchObject({
      id: 'm1',
      index: 2,
      subtype: 'music',
      state: 'failed',
      error: '上游限流',
      duration: '30s',
      outputFormat: 'MP3'
    })
  })

  it('recovers common fields from partial streaming JSON args', () => {
    const partial = tool({
      id: 'v-partial',
      name: 'generate_video',
      args: '{"prompt":"竹林晨雾缓慢推镜","duration":"6s","aspect_ratio":"16:9"'
    })
    const { videos } = extractMediaToolProgress([partial])
    expect(videos[0]).toMatchObject({
      prompt: '竹林晨雾缓慢推镜',
      duration: '6s',
      aspectLabel: '16:9'
    })
  })

  it('selects only active/stopped items and respects turnRunning for unknown state', () => {
    const { audios } = extractMediaToolProgress([
      tool({ id: '1', name: 'generate_audio', state: 'done', args: '{"text":"done"}' }),
      tool({ id: '2', name: 'generate_audio', state: 'running', args: '{"text":"run"}' }),
      tool({ id: '3', name: 'generate_audio', state: 'error', args: '{"text":"err"}' }),
      tool({ id: '4', name: 'generate_audio', state: 'unknown', args: '{"text":"unk"}' }),
      tool({ id: '5', name: 'generate_audio', state: 'cancelled', args: '{"text":"can"}' })
    ])
    expect(selectPendingMediaItems(audios, true).map(i => i.id)).toEqual(['2', '3', '4', '5'])
    expect(selectPendingMediaItems(audios, false).map(i => i.id)).toEqual(['2', '3', '5'])
  })

  it('formats aspect ratios, durations, and audio meta tags', () => {
    expect(parseAspectRatioString('16:9')).toEqual({ ratio: 16 / 9, label: '16:9' })
    expect(parseAspectRatioString('bad')).toBeUndefined()
    expect(normalizeDurationLabel('12')).toBe('12s')
    expect(normalizeDurationLabel('8s')).toBe('8s')
    expect(formatAudioMetaTag({
      id: 'm1', index: 1, toolName: 'generate_music', kind: 'audio', subtype: 'music', state: 'running', prompt: 'p', duration: '30s', outputFormat: 'WAV'
    })).toBe('30s · WAV')
    expect(formatAudioMetaTag({
      id: 'a1', index: 1, toolName: 'generate_audio', kind: 'audio', subtype: 'tts', state: 'running', prompt: 'p', languageCode: 'zh', speed: 1.25
    })).toBe('默认音色 · ZH · 1.25×')
  })
})
