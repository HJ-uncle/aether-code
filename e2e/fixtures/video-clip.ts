import type { Page } from '@playwright/test'

export const VIDEO_CLIP_MIME = 'video/mp4;codecs=avc1.42001f'

export async function recordVideoClip(page: Page, width = 64, height = 64): Promise<Buffer> {
  return Buffer.from(await page.evaluate(async ({ width, height, mimeType }) => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height
    const ctx = canvas.getContext('2d')!
    const stream = canvas.captureStream(0), track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
    const chunks: Blob[] = []
    try {
      const recorder = new MediaRecorder(stream, { mimeType })
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
      const stopped = new Promise<void>((done, fail) => {
        recorder.addEventListener('stop', () => done(), { once: true })
        recorder.addEventListener('error', () => fail(new Error('MP4 fixture recording failed')), { once: true })
      })
      recorder.start()
      await Promise.all([stopped, (async () => {
        for (let frame = 0; frame < 24; frame++) {
          track.requestFrame()
          ctx.fillStyle = frame < 12 ? '#f00' : '#00f'
          ctx.fillRect(0, 0, width, height)
          await new Promise(done => setTimeout(done, 50))
        }
        recorder.stop()
      })()])
      return [...new Uint8Array(await new Blob(chunks, { type: 'video/mp4' }).arrayBuffer())]
    } finally { track.stop() }
  }, { width, height, mimeType: VIDEO_CLIP_MIME }))
}
