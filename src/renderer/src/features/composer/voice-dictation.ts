/**
 * Lightweight browser-side voice dictation recorder:
 * captures mono microphone audio via Web Audio API, supports incremental 16 kHz PCM-16 WAV
 * snapshots for live polling ("边录边出"), performs RMS silence detection to avoid sending
 * silent audio or misreporting muted mics, and always releases microphone tracks.
 */

export const MAX_VOICE_DICTATION_SECONDS = 120
export const TARGET_WAV_SAMPLE_RATE = 16_000
export const VOICE_REALTIME_INITIAL_DELAY_MS = 1_000
export const VOICE_REALTIME_POLL_INTERVAL_MS = 2_000
export const VOICE_MIN_SNAPSHOT_SAMPLES = 4_000 // ~0.25s at 16 kHz
export const VOICE_SILENCE_RMS_THRESHOLD = 0.0005

export function formatRecordingDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds))
  const minutes = Math.floor(safe / 60)
  const seconds = safe % 60
  return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`
}

export function computePcmRms(samples: Float32Array): number {
  if (!samples.length) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i]
  }
  return Math.sqrt(sum / samples.length)
}

export function isSilentPcm(samples: Float32Array, threshold = VOICE_SILENCE_RMS_THRESHOLD): boolean {
  return computePcmRms(samples) < threshold
}

export function downsampleTo16kHz(samples: Float32Array, inputSampleRate: number): Float32Array {
  if (!samples.length || inputSampleRate <= TARGET_WAV_SAMPLE_RATE) {
    return samples
  }
  const ratio = inputSampleRate / TARGET_WAV_SAMPLE_RATE
  const outputLength = Math.max(1, Math.round(samples.length / ratio))
  const result = new Float32Array(outputLength)
  let offsetBuffer = 0
  for (let i = 0; i < outputLength; i++) {
    const nextOffsetBuffer = Math.min(samples.length, Math.round((i + 1) * ratio))
    let sum = 0
    let count = 0
    for (let j = offsetBuffer; j < nextOffsetBuffer; j++) {
      sum += samples[j]
      count++
    }
    result[i] = count > 0 ? sum / count : 0
    offsetBuffer = nextOffsetBuffer
  }
  return result
}

export function encodePcm16MonoWav(samples: Float32Array, sampleRate = TARGET_WAV_SAMPLE_RATE): Uint8Array<ArrayBuffer> {
  const dataByteLength = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataByteLength)
  const view = new DataView(buffer)

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }

  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataByteLength, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // Linear PCM
  view.setUint16(22, 1, true) // Mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // Byte rate
  view.setUint16(32, 2, true) // Block align
  view.setUint16(34, 16, true) // Bits per sample
  writeAscii(36, 'data')
  view.setUint32(40, dataByteLength, true)

  let offset = 44
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
    offset += 2
  }
  return new Uint8Array(buffer)
}

export function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

export interface RecordedVoiceAudio {
  file: File
  silent: boolean
}

export interface VoiceRecorderSession {
  /** Non-destructively encodes the currently accumulated audio for live 2s polling. */
  snapshot: () => RecordedVoiceAudio | null
  /** Stops recording, releases the microphone, and encodes the complete WAV + silence flag. */
  stop: () => Promise<RecordedVoiceAudio>
  cancel: () => Promise<void>
}

export async function startVoiceRecording(): Promise<VoiceRecorderSession> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境不支持麦克风录音。')
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true
    },
    video: false
  })

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) {
    stream.getTracks().forEach((track) => track.stop())
    throw new Error('当前环境不支持音频采集。')
  }

  const context = new AudioCtx()
  const source = context.createMediaStreamSource(stream)
  const processor = context.createScriptProcessor(4096, 1, 1)
  const silentGain = context.createGain()
  silentGain.gain.value = 0

  const chunks: Float32Array[] = []
  let closed = false

  processor.onaudioprocess = (event) => {
    if (closed) return
    const channel = event.inputBuffer.getChannelData(0)
    if (channel.length) chunks.push(new Float32Array(channel))
  }

  source.connect(processor)
  processor.connect(silentGain)
  silentGain.connect(context.destination)

  const encodeCurrent = (sampleRate: number, minSamples: number, tag: 'live' | 'final'): RecordedVoiceAudio | null => {
    const merged = mergeFloat32Chunks(chunks)
    if (!merged.length) return null
    const resampled = downsampleTo16kHz(merged, sampleRate)
    if (resampled.length < minSamples) return null
    const silent = isSilentPcm(resampled)
    const wavBytes = encodePcm16MonoWav(resampled, Math.min(sampleRate, TARGET_WAV_SAMPLE_RATE))
    const file = new File([wavBytes], `voice-dictation-${tag}-${Date.now()}.wav`, { type: 'audio/wav' })
    return { file, silent }
  }

  const cleanup = async (): Promise<void> => {
    if (closed) return
    closed = true
    processor.onaudioprocess = null
    try { source.disconnect() } catch { /* ignore */ }
    try { processor.disconnect() } catch { /* ignore */ }
    try { silentGain.disconnect() } catch { /* ignore */ }
    stream.getTracks().forEach((track) => track.stop())
    try { await context.close() } catch { /* ignore */ }
  }

  return {
    snapshot: () => {
      if (closed) return null
      return encodeCurrent(context.sampleRate || 48_000, VOICE_MIN_SNAPSHOT_SAMPLES, 'live')
    },
    stop: async () => {
      const sampleRate = context.sampleRate || 48_000
      await cleanup()
      const encoded = encodeCurrent(sampleRate, 1, 'final')
      if (!encoded) {
        throw new Error('未采集到有效语音，请确认麦克风正常后再试。')
      }
      return encoded
    },
    cancel: cleanup
  }
}

export function appendDictatedText(currentDraft: string, dictatedText: string): string {
  const clean = dictatedText.trim()
  if (!clean) return currentDraft
  if (!currentDraft.trim()) return clean
  const needsSpace = !/[\s\n\r(（【「“'—\-:：,，.。!！?？;；]$/.test(currentDraft)
  return `${currentDraft}${needsSpace ? ' ' : ''}${clean}`
}
