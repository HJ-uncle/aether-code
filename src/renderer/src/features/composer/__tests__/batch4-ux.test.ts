import { describe, expect, it } from 'vitest'
import { selectAutoArchiveCandidateIds } from '../../sessions/auto-archive'
import type { SessionTask } from '../../sessions/state'
import {
  appendDictatedText,
  computePcmRms,
  downsampleTo16kHz,
  encodePcm16MonoWav,
  formatRecordingDuration,
  isSilentPcm
} from '../voice-dictation'

const DAY = 86_400_000

function makeTask(id: string, overrides: Partial<SessionTask> = {}): SessionTask {
  return {
    id,
    title: id,
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    draft: '',
    status: 'done',
    workspacePath: null,
    modelId: '',
    attachments: [],
    sources: [],
    ...overrides
  }
}

describe('Batch 4 helpers (#13 auto-archive / #14 voice dictation)', () => {
  it('selects only truly inactive unpinned/read/draftless sessions for auto-archive (#13)', () => {
    const now = 100 * DAY
    const stale = now - 31 * DAY
    const recent = now - 5 * DAY
    const tasks: SessionTask[] = [
      makeTask('eligible', { updatedAt: stale }),
      makeTask('active', { updatedAt: stale }),
      makeTask('pinned', { updatedAt: stale, pinned: true }),
      makeTask('unread', { updatedAt: stale, completionUnread: true }),
      makeTask('running', { updatedAt: stale, status: 'running' }),
      makeTask('waiting', { updatedAt: stale, status: 'waiting' }),
      makeTask('with-draft', { updatedAt: stale, draft: '未发出的草稿' }),
      makeTask('already-archived', { updatedAt: stale, archived: true }),
      makeTask('recent', { updatedAt: recent })
    ]

    expect(selectAutoArchiveCandidateIds(tasks, 'active', 0, now)).toEqual([])
    expect(selectAutoArchiveCandidateIds(tasks, 'active', 30, now)).toEqual(['eligible'])
  })

  it('encodes valid 16kHz mono RIFF/WAVE headers, formats durations, and appends dictated text cleanly (#14)', () => {
    const samples48k = new Float32Array(4800)
    for (let i = 0; i < samples48k.length; i++) samples48k[i] = Math.sin((i / 4800) * Math.PI * 2) * 0.5
    const downsampled = downsampleTo16kHz(samples48k, 48_000)
    expect(downsampled.length).toBe(1600)

    const wav = encodePcm16MonoWav(downsampled, 16_000)
    expect(wav.byteLength).toBe(44 + 1600 * 2)
    expect(String.fromCharCode(wav[0], wav[1], wav[2], wav[3])).toBe('RIFF')
    expect(String.fromCharCode(wav[8], wav[9], wav[10], wav[11])).toBe('WAVE')
    const view = new DataView(wav.buffer)
    expect(view.getUint16(22, true)).toBe(1) // mono
    expect(view.getUint32(24, true)).toBe(16_000) // sample rate
    expect(view.getUint16(34, true)).toBe(16) // 16-bit PCM

    expect(formatRecordingDuration(0)).toBe('0:00')
    expect(formatRecordingDuration(68)).toBe('1:08')

    expect(appendDictatedText('', '  你好世界  ')).toBe('你好世界')
    expect(appendDictatedText('请帮我检查', '性能瓶颈')).toBe('请帮我检查 性能瓶颈')
    expect(appendDictatedText('请帮我检查：', '性能瓶颈')).toBe('请帮我检查：性能瓶颈')

    // RMS silence detection (#14)
    expect(computePcmRms(new Float32Array(0))).toBe(0)
    expect(isSilentPcm(new Float32Array(1600))).toBe(true)
    expect(isSilentPcm(new Float32Array(1600).fill(0.0001))).toBe(true)
    expect(isSilentPcm(downsampled)).toBe(false)
    expect(computePcmRms(downsampled)).toBeGreaterThan(0.1)
  })
})
