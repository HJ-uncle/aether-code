/**
 * Real Electron + paired engine end-to-end acceptance for all four model kinds
 * (chat, image, video, audio) and the executable short-film canvas workflow.
 * Only external vendor HTTP endpoints are mocked; FFmpeg/FFprobe encoding,
 * HTTP Range streaming (aether-media://), native streaming Save-As, SQLite
 * persistence, and app reopen all run against the real built desktop and engine.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { engine, entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import {
  api,
  initializeImageProfile,
  nextRun,
  picker,
  removeFixture,
  send,
  work
} from './fixtures/work-image-session'
import { showCanvas } from './fixtures/work-ai-canvas'

const execFileAsync = promisify(execFile)
const caseRoot = join(root, '.e2e-tmp', 'canvas-short-film')

const FAKE_PNG_A = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from('SHOT_ONE_RED_ORIGIN_FRAME_BYTES'),
  Buffer.alloc(64, 0x31),
])
const FAKE_PNG_B = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from('SHOT_TWO_BLUE_ORIGIN_FRAME_BYTES'),
  Buffer.alloc(64, 0x62),
])

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function findHostFfmpeg(): { ffmpegPath: string; ffprobePath: string } | null {
  const envFfmpeg = process.env.AETHER_FFMPEG_PATH?.trim()
  const envFfprobe = process.env.AETHER_FFPROBE_PATH?.trim()
  if (envFfmpeg && envFfprobe && existsSync(envFfmpeg) && existsSync(envFfprobe)) {
    return { ffmpegPath: envFfmpeg, ffprobePath: envFfprobe }
  }
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const cacheBase = join(localAppData, 'mh', 'cache-v2', 'runtime')
    if (existsSync(cacheBase)) {
      for (const entryName of readdirSync(cacheBase)) {
        const ff = join(cacheBase, entryName, 'media', 'ffmpeg.exe')
        const fp = join(cacheBase, entryName, 'media', 'ffprobe.exe')
        if (existsSync(ff) && existsSync(fp)) {
          return { ffmpegPath: ff, ffprobePath: fp }
        }
      }
    }
  }
  return null
}

async function synthesizeFixtureMedia(
  ffmpegPath: string,
  dir: string
): Promise<{ redMp4: Buffer; blueMp4: Buffer; toneWav: Buffer }> {
  const encoders = (await execFileAsync(ffmpegPath, ['-hide_banner', '-encoders'], { windowsHide: true })).stdout
  const vCodecArgs = /\blibx264\b/.test(encoders)
    ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20']
    : ['-c:v', 'h264_mf', '-b:v', '2000k']

  const redPath = join(dir, 'clip-red-24fps.mp4')
  const bluePath = join(dir, 'clip-blue-25fps.mp4')
  const tonePath = join(dir, 'narration-880hz.wav')

  // Heterogeneous sources: 4:3 @ 24fps RED vs 1:1 @ 25fps BLUE
  await execFileAsync(ffmpegPath, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0xe02020:s=640x480:r=24:d=3',
    ...vCodecArgs, '-pix_fmt', 'yuv420p', redPath,
  ], { windowsHide: true })

  await execFileAsync(ffmpegPath, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x2040e0:s=720x720:r=25:d=3',
    ...vCodecArgs, '-pix_fmt', 'yuv420p', bluePath,
  ], { windowsHide: true })

  await execFileAsync(ffmpegPath, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=1.5',
    '-c:a', 'pcm_s16le', tonePath,
  ], { windowsHide: true })

  return {
    redMp4: readFileSync(redPath),
    blueMp4: readFileSync(bluePath),
    toneWav: readFileSync(tonePath),
  }
}

test('四类模型配置、画布可执行连线、真实 FFmpeg 成片导出、流式拖播、原件另存与重开持久化', async () => {
  test.setTimeout(240_000)
  expect(existsSync(engine) && existsSync(entry), '请先构建引擎与桌面客户端').toBe(true)

  const ffBins = findHostFfmpeg()
  test.skip(!ffBins, '当前环境未检测到可用 FFmpeg/FFprobe（可设置 AETHER_FFMPEG_PATH / AETHER_FFPROBE_PATH）')
  if (!ffBins) return

  const fixturesDir = join(caseRoot, 'fixtures')
  mkdirSync(fixturesDir, { recursive: true })
  const fixture = mkdtempSync(join(fixturesDir, 'run-'))
  const mediaWorkDir = join(fixture, 'synth')
  mkdirSync(mediaWorkDir, { recursive: true })

  const synth = await synthesizeFixtureMedia(ffBins.ffmpegPath, mediaWorkDir)

  // Mock external vendor endpoints only (OpenAI chat storyboard + OpenAI transcription + fal.ai Veo 3.1 I2V + ElevenLabs TTS)
  const observed = {
    chatCalls: 0,
    transcriptionCalls: 0,
    imageShaByReq: {} as Record<string, string>,
    falPayloadsByReq: {} as Record<string, Record<string, unknown>>,
    narrationTexts: [] as string[],
    cdnAuthHeaders: [] as Array<string | undefined>,
    falSubmitCount: 0,
    ttsSubmitCount: 0,
    voicesProbed: 0,
    errors: [] as string[],
  }
  let shot1Polls = 0
  const upstream: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const port = (upstream.address() as { port: number }).port
      const bodyStr = Buffer.concat(chunks).toString('utf8')

      // OpenAI-compatible Chat Completions (returns structured 2-shot storyboard)
      if (req.method === 'POST' && req.url === '/openai/v1/chat/completions') {
        observed.chatCalls++
        const storyboard = JSON.stringify({
          title: '端到端短片',
          scenes: [
            { index: 1, title: '开场日出', prompt: 'FIRST_SHOT 红色日出空镜', narration: '第一镜旁白。' },
            { index: 2, title: '海面俯拍', prompt: 'SECOND_SHOT 蓝色海洋俯拍', narration: '第二镜旁白。' },
          ],
          narration: '这是端到端短片中文旁白。',
        })
        let wantsStream = true
        try {
          const parsed = JSON.parse(bodyStr) as { stream?: boolean }
          if (parsed.stream === false) wantsStream = false
        } catch { /* ignore */ }
        if (wantsStream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-sb-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'storyboard-chat-v1',
            choices: [{ index: 0, delta: { role: 'assistant', content: storyboard }, finish_reason: null }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-sb-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'storyboard-chat-v1',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 24, completion_tokens: 48, total_tokens: 72 },
          })}\n\n`)
          res.end('data: [DONE]\n\n')
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            id: 'chatcmpl-sb-1',
            object: 'chat.completion',
            created: 1700000000,
            model: 'storyboard-chat-v1',
            choices: [{ index: 0, message: { role: 'assistant', content: storyboard }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 24, completion_tokens: 48, total_tokens: 72 },
          }))
        }
        return
      }

      // OpenAI-compatible Audio Transcriptions (verbose_json with timestamps)
      if (req.method === 'POST' && req.url === '/openai/v1/audio/transcriptions') {
        observed.transcriptionCalls++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          text: '这是端到端短片中文旁白。',
          language: 'zh',
          duration: 1.5,
          segments: [
            { id: 0, start: 0, end: 1.5, text: '这是端到端短片中文旁白。' },
          ],
        }))
        return
      }

      // ElevenLabs read-only voices probe
      if (req.method === 'GET' && req.url === '/v1/voices') {
        observed.voicesProbed++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          voices: [
            { voice_id: 'voice-zh-narrator', name: '中文旁白男声', category: 'premade' },
            { voice_id: 'voice-zh-female', name: '中文旁白女声', category: 'premade' },
          ],
        }))
        return
      }

      // ElevenLabs TTS generation
      if (req.method === 'POST' && req.url?.startsWith('/v1/text-to-speech/')) {
        observed.ttsSubmitCount++
        try {
          const parsed = JSON.parse(bodyStr) as { text?: string }
          if (parsed.text) observed.narrationTexts.push(parsed.text)
        } catch { /* ignore */ }
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(synth.toneWav.length) }).end(synth.toneWav)
        return
      }

      // fal.ai Veo 3.1 queue submit (Shot 2 completes immediately; Shot 1 completes on poll #2)
      if (req.method === 'POST' && req.url === '/fal-ai/veo3.1/image-to-video') {
        observed.falSubmitCount++
        const parsed = JSON.parse(bodyStr) as Record<string, unknown> & { prompt?: string; image_url?: string }
        const reqId = parsed.prompt?.includes('SECOND_SHOT') ? 'fal-shot-2' : 'fal-shot-1'
        observed.falPayloadsByReq[reqId] = parsed
        if (parsed.image_url?.startsWith('data:')) {
          const b64 = parsed.image_url.split(',')[1] ?? ''
          observed.imageShaByReq[reqId] = sha256Hex(Buffer.from(b64, 'base64'))
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          request_id: reqId,
          status: 'IN_QUEUE',
          status_url: `http://127.0.0.1:${port}/status/${reqId}`,
          response_url: `http://127.0.0.1:${port}/result/${reqId}`,
        }))
        return
      }

      if (req.method === 'GET' && req.url === '/status/fal-shot-2') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'COMPLETED' }))
        return
      }
      if (req.method === 'GET' && req.url === '/status/fal-shot-1') {
        shot1Polls++
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          status: shot1Polls >= 2 ? 'COMPLETED' : 'IN_PROGRESS',
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/fal-shot-1') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `http://127.0.0.1:${port}/cdn/shot1-red.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && req.url === '/result/fal-shot-2') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          video: { url: `http://127.0.0.1:${port}/cdn/shot2-blue.mp4` },
        }))
        return
      }
      if (req.method === 'GET' && (req.url === '/cdn/shot1-red.mp4' || req.url === '/cdn/shot2-blue.mp4')) {
        observed.cdnAuthHeaders.push(req.headers.authorization || (req.headers['xi-api-key'] as string | undefined))
        const payload = req.url.includes('shot1') ? synth.redMp4 : synth.blueMp4
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) }).end(payload)
        return
      }

      observed.errors.push(`Unexpected upstream request: ${req.method} ${req.url}`)
      res.writeHead(404).end()
    })
  })
  await new Promise<void>((done, reject) => upstream.once('error', reject).listen(0, '127.0.0.1', done))
  const upstreamPort = (upstream.address() as { port: number }).port
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`

  const envWithFfmpeg: Record<string, string> = {
    ...isolatedEnv(fixture, 'sqlite'),
    AETHER_FFMPEG_PATH: ffBins.ffmpegPath,
    AETHER_FFPROBE_PATH: ffBins.ffprobePath,
  }

  let app: ElectronApplication | undefined
  const startDesktop = async (env: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> => {
    const launched = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), env)
    const page = await launched.firstWindow()
    await page.setViewportSize({ width: 1440, height: 930 })
    await expect.poll(
      () => page.evaluate(async () => {
        const s = await window.aether?.engine.getSnapshot()
        return s?.phase === 'ready' && s.mode === 'embedded' && !!s.pid && !s.adopted
      }),
      { timeout: 90_000 }
    ).toBe(true)
    return { app: launched, page }
  }

  const closeUpstream = async () => {
    if (!upstream.listening) return
    upstream.closeAllConnections()
    await new Promise<void>((done, reject) => upstream.close(err => err ? reject(err) : done()))
  }

  try {
    await initializeImageProfile(fixture)
    const first = await startDesktop(envWithFfmpeg)
    app = first.app
    const page = first.page

    // 1. Verify paired engine capabilities include full multimodal & media graph/export support
    const caps = await api<Record<string, boolean>>(page, '/model-gateways/capabilities')
    expect(caps.multimodalCatalog).toBe(true)
    expect(caps.mediaJobs).toBe(true)
    expect(caps.mediaAssetsStream).toBe(true)
    expect(caps.mediaGraph).toBe(true)
    expect(caps.mediaExport).toBe(true)

    // 2. Configure ALL FOUR model kinds (Chat, Image, Video, Audio) via the unified 「添加模型」 UI
    const settings = await settingsPage(page)

    // 2a. Chat model
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const chatDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await chatDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '对话', exact: true }).click()
    await chatDialog.getByRole('button', { name: '供应商', exact: true }).click()
    await page.getByRole('menu', { name: '供应商', exact: true }).getByRole('menuitem', { name: 'OpenAI 兼容', exact: true }).click()
    await chatDialog.getByLabel('显示名称').fill('分镜对话模型')
    await chatDialog.getByLabel('模型 ID').fill('storyboard-chat-v1')
    await chatDialog.getByLabel('接口地址').fill(`${upstreamOrigin}/openai/v1`)
    await chatDialog.getByLabel('API Key').fill('chat-secret-key-e2e')
    await chatDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(chatDialog).toBeHidden({ timeout: 15_000 })

    // 2b. Image model
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const imgDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await imgDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '图像', exact: true }).click()
    await imgDialog.getByRole('button', { name: '供应商', exact: true }).click()
    await page.getByRole('menu', { name: '供应商', exact: true }).getByRole('menuitem', { name: 'OpenAI 兼容', exact: true }).click()
    await imgDialog.getByLabel('显示名称').fill('分镜出图模型')
    await imgDialog.getByLabel('模型 ID').fill('gpt-image-1')
    await imgDialog.getByLabel('接口地址').fill(`${upstreamOrigin}/openai/v1`)
    await imgDialog.getByLabel('API Key').fill('img-secret-key-e2e')
    await imgDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(imgDialog).toBeHidden({ timeout: 15_000 })

    // 2c. Video model (fal Veo 3.1 I2V) with custom free-form parameters & extraParams JSON
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const videoDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await videoDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '视频', exact: true }).click()
    await videoDialog.getByLabel('显示名称').fill('Veo 3.1 测试视频')
    await videoDialog.getByLabel('模型 ID').fill('fal-ai/veo3.1/image-to-video')
    await videoDialog.getByLabel('接口地址').fill(upstreamOrigin)
    await videoDialog.getByLabel('API Key').fill('fal-secret-key-e2e')
    await videoDialog.getByLabel('视频默认时长').fill('5s')
    await videoDialog.getByLabel('视频默认画幅').fill('21:9')
    await videoDialog.getByLabel('视频默认清晰度').fill('480p')
    await videoDialog.getByLabel('自定义额外参数 JSON').fill('{"cfg_scale": 0.7}')
    await videoDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(videoDialog).toBeHidden({ timeout: 15_000 })

    // 2d. Audio model (ElevenLabs TTS) + read-only 「测试连接」 voice discovery & selection
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const audioDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await audioDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '音频', exact: true }).click()
    await audioDialog.getByLabel('显示名称').fill('ElevenLabs 测试旁白')
    await audioDialog.getByLabel('模型 ID').fill('eleven_multilingual_v2')
    await audioDialog.getByLabel('接口地址').fill(`${upstreamOrigin}/v1`)
    await audioDialog.getByLabel('API Key').fill('el-secret-key-e2e')
    await audioDialog.getByRole('button', { name: '测试连接', exact: true }).click()
    await expect.poll(() => observed.voicesProbed, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    await expect(audioDialog.getByRole('status')).toContainText('2 个可用音色')
    await expect(audioDialog.getByRole('button', { name: '默认音色', exact: true })).toContainText('中文旁白男声')
    await audioDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(audioDialog).toBeHidden({ timeout: 15_000 })

    // 2e. Audio transcription model (OpenAI STT with timestamps)
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const sttDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await sttDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '音频', exact: true }).click()
    await sttDialog.getByRole('button', { name: '音频协议', exact: true }).click()
    await page.getByRole('menu', { name: '音频协议', exact: true }).getByRole('menuitem', { name: /OpenAI.*音频转写/ }).click()
    await sttDialog.getByLabel('显示名称').fill('Whisper 测试转写')
    await sttDialog.getByLabel('模型 ID').fill('whisper-1')
    await sttDialog.getByLabel('接口地址').fill(`${upstreamOrigin}/openai/v1`)
    await sttDialog.getByLabel('API Key').fill('stt-secret-key-e2e')
    await sttDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(sttDialog).toBeHidden({ timeout: 15_000 })

    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(settings).toBeHidden()

    // Confirm all 4 model kinds persisted cleanly & chat picker excludes video/audio models
    const allModels = await api<Array<{ id: string; modelKind: string; modelId: string; verificationLevel?: string }>>(page, '/models')
    expect(allModels.some(m => m.modelKind === 'chat' && m.modelId === 'storyboard-chat-v1')).toBe(true)
    expect(allModels.some(m => m.modelKind === 'image' && m.modelId === 'gpt-image-1')).toBe(true)
    const videoRec = allModels.find(m => m.modelKind === 'video' && m.modelId === 'fal-ai/veo3.1/image-to-video')
    const audioRec = allModels.find(m => m.modelKind === 'audio' && m.modelId === 'eleven_multilingual_v2')
    const sttRec = allModels.find(m => m.modelKind === 'audio' && m.modelId === 'whisper-1')
    expect(videoRec).toBeTruthy()
    expect(audioRec).toBeTruthy()
    expect(sttRec).toBeTruthy()
    expect(videoRec?.verificationLevel).toBe('inferred')

    // Verify video & audio models are NOT mixed into the ordinary chat model picker
    await picker(page).click()
    const menu = page.getByRole('menu', { name: '使用的模型', exact: true })
    await expect(menu.getByText('Veo 3.1 测试视频')).toHaveCount(0)
    await expect(menu.getByText('ElevenLabs 测试旁白')).toHaveCount(0)
    await menu.getByRole('menuitem', { name: /分镜对话模型|storyboard-chat-v1/ }).click()

    // 3. Start a real Work session with the chat model generating the structured storyboard
    await send(page, '请生成两段短片分镜与中文旁白脚本', true)
    const activeTask = work(page).locator('.work-sidebar__task-row[data-selected="true"]')
    await expect(activeTask).toHaveCount(1, { timeout: 15_000 })
    const sessionId = (await activeTask.getAttribute('data-task-id'))!
    expect(sessionId).toBeTruthy()
    await nextRun(page, sessionId, undefined, () => observed.errors)
    expect(observed.chatCalls).toBeGreaterThanOrEqual(1)

    // 4. Open AI Canvas and launch 「短片工作流」 drawer
    await showCanvas(page)
    await page.getByTestId('toggle-canvas-workflow').click()
    const workflow = page.getByTestId('canvas-media-workflow')
    await expect(workflow).toBeVisible()
    await expect(workflow.getByTestId('ffmpeg-capability-badge')).toContainText('FFmpeg 就绪')

    // Upload the two distinct original images into the active session media store via authorized IPC upload
    const uploadPng = async (name: string, bytes: Buffer): Promise<{ assetId: string; sha256: string }> => {
      return page.evaluate(async ({ sid, fileName, dataArr }) => {
        const snap = await window.aether.engine.getSnapshot()
        const res = await window.aether.engine.upload<{ assetId: string; sha256: string }>({
          expectedEngine: snap,
          path: `/media/assets/upload?sessionId=${encodeURIComponent(sid)}&kind=image&role=uploaded&name=${encodeURIComponent(fileName)}`,
          fileName,
          type: 'image/png',
          data: new Uint8Array(dataArr),
          fields: { sessionId: sid, kind: 'image', role: 'uploaded' },
        })
        if (!res.ok || !res.data) throw new Error(res.message || 'upload failed')
        return res.data
      }, { sid: sessionId, fileName: name, dataArr: [...bytes] })
    }

    const img1 = await uploadPng('shot1-origin.png', FAKE_PNG_A)
    const img2 = await uploadPng('shot2-origin.png', FAKE_PNG_B)

    // Save the 8-node executable graph with explicit timeline order:
    // Slot 0 = vid2 (BLUE, 0..2000ms), Slot 1 = vid1 (RED, 500..2500ms); narration offset = 1000ms
    const savedGraph = await api<{ revision: number }>(page, '/media/graph', 'PUT', {
      sessionId,
      expectedRevision: 0,
      nodes: [
        { id: 'sb1', kind: 'storyboard', label: '分镜 1', text: 'FIRST_SHOT 红色开场镜头' },
        { id: 'sb2', kind: 'storyboard', label: '分镜 2', text: 'SECOND_SHOT 蓝色主镜头' },
        { id: 'img1', kind: 'image', label: '静帧 1', assetId: img1.assetId },
        { id: 'img2', kind: 'image', label: '静帧 2', assetId: img2.assetId },
        { id: 'vid1', kind: 'video', label: '视频 1', modelRecordId: videoRec!.id, operation: 'image-to-video' },
        { id: 'vid2', kind: 'video', label: '视频 2', modelRecordId: videoRec!.id, operation: 'image-to-video', params: { duration: '10s', extraParams: { motion_bucket_id: 127 } } },
        { id: 'nar1', kind: 'narration', label: '中文旁白', modelRecordId: audioRec!.id, operation: 'text-to-speech', text: '这是端到端短片中文旁白。' },
        { id: 'stt1', kind: 'transcription', label: '旁白转写', modelRecordId: sttRec!.id, operation: 'audio-transcription' },
        { id: 'film1', kind: 'film', label: '最终短片' },
      ],
      edges: [
        { id: 'e1', fromNodeId: 'sb1', fromPort: 'storyboard_text', toNodeId: 'vid1', toPort: 'prompt' },
        { id: 'e2', fromNodeId: 'img1', fromPort: 'still_frame', toNodeId: 'vid1', toPort: 'first_frame' },
        { id: 'e3', fromNodeId: 'sb2', fromPort: 'storyboard_text', toNodeId: 'vid2', toPort: 'prompt' },
        { id: 'e4', fromNodeId: 'img2', fromPort: 'still_frame', toNodeId: 'vid2', toPort: 'first_frame' },
        { id: 'e5', fromNodeId: 'vid1', fromPort: 'video_clip', toNodeId: 'film1', toPort: 'video_clips' },
        { id: 'e6', fromNodeId: 'vid2', fromPort: 'video_clip', toNodeId: 'film1', toPort: 'video_clips' },
        { id: 'e7', fromNodeId: 'nar1', fromPort: 'audio_track', toNodeId: 'film1', toPort: 'audio_tracks' },
        { id: 'e8', fromNodeId: 'nar1', fromPort: 'audio_track', toNodeId: 'stt1', toPort: 'audio_source' },
      ],
      timeline: {
        width: 640,
        height: 360,
        fps: 30,
        includeClipAudio: false,
        outputName: 'e2e-short-film.mp4',
        clips: [
          { slotId: 'slot-blue-first', nodeId: 'vid2', assetId: '', trimStartMs: 0, trimEndMs: 2000 },
          { slotId: 'slot-red-second', nodeId: 'vid1', assetId: '', trimStartMs: 500, trimEndMs: 2500 },
        ],
        audioTracks: [
          { trackId: 'tr-nar', nodeId: 'nar1', assetId: '', role: 'narration', offsetMs: 1000, volume: 1.0 },
        ],
      },
    })
    expect(savedGraph.revision).toBe(1)

    // Re-open the workflow drawer so UI loads the saved graph and click 「执行依赖并导出成片」
    await page.getByTestId('toggle-canvas-workflow').click()
    await page.getByTestId('toggle-canvas-workflow').click()
    await expect(workflow.getByTestId('run-node-film1')).toBeVisible({ timeout: 15_000 })
    await workflow.getByTestId('run-node-film1').click()

    // Wait for automatic switch to 「成片与资产」 tab and fail fast if a workflow error banner appears
    await expect.poll(async () => {
      const errBanner = workflow.locator('.canvas-workflow__error')
      if (await errBanner.count() > 0) {
        const text = (await errBanner.first().textContent())?.trim()
        if (text) throw new Error(`Canvas workflow error: ${text}`)
      }
      return workflow.getByTestId('workflow-tab-exports').getAttribute('aria-selected')
    }, { timeout: 60_000 }).toBe('true')
    const exportPlayer = workflow.locator('[data-media-asset-kind="video"]').first()
    await expect(exportPlayer).toBeVisible({ timeout: 15_000 })
    const exportAssetId = (await exportPlayer.getAttribute('data-media-asset-id'))!
    const exportSha256 = (await exportPlayer.getAttribute('data-media-asset-sha256'))!
    expect(exportAssetId).toBeTruthy()
    expect(exportSha256).toHaveLength(64)

    // Verify upstream received exact image SHA-256 bindings, Chinese narration text, and ZERO credentials on CDN download
    expect(observed.falSubmitCount).toBe(2)
    expect(observed.ttsSubmitCount).toBe(1)
    expect(observed.imageShaByReq['fal-shot-1']).toBe(sha256Hex(FAKE_PNG_A))
    expect(observed.imageShaByReq['fal-shot-2']).toBe(sha256Hex(FAKE_PNG_B))
    // Verify custom free-form parameters & extraParams merged and passed through without injecting unset generate_audio
    expect(observed.falPayloadsByReq['fal-shot-1']).toMatchObject({
      duration: '5s',
      aspect_ratio: '21:9',
      resolution: '480p',
      cfg_scale: 0.7,
    })
    expect('generate_audio' in (observed.falPayloadsByReq['fal-shot-1'] ?? {})).toBe(false)
    expect(observed.falPayloadsByReq['fal-shot-2']).toMatchObject({
      duration: '10s',
      aspect_ratio: '21:9',
      resolution: '480p',
      cfg_scale: 0.7,
      motion_bucket_id: 127,
    })
    expect(observed.narrationTexts).toEqual(['这是端到端短片中文旁白。'])
    expect(observed.cdnAuthHeaders).toEqual([undefined, undefined])

    // Run transcription node on the generated narration audio & verify SRT subtitle output + live_tested upgrade
    await workflow.getByTestId('workflow-tab-graph').click()
    await workflow.getByTestId('run-node-stt1').click()
    const sttOut = workflow.getByTestId('transcription-output-stt1')
    await expect(sttOut).toBeVisible({ timeout: 30_000 })
    await expect(sttOut).toContainText('这是端到端短片中文旁白。')
    await expect(sttOut).toContainText('-->')
    expect(observed.transcriptionCalls).toBe(1)

    const upgradedModels = await api<Array<{ id: string; verificationLevel?: string }>>(page, '/models')
    expect(upgradedModels.find(m => m.id === videoRec!.id)?.verificationLevel).toBe('live_tested')
    expect(upgradedModels.find(m => m.id === audioRec!.id)?.verificationLevel).toBe('live_tested')
    expect(upgradedModels.find(m => m.id === sttRec!.id)?.verificationLevel).toBe('live_tested')

    await workflow.getByTestId('workflow-tab-exports').click()

    // Verify aether-media:// streaming playback + seeking on the real HTMLVideoElement
    const videoEl = workflow.getByTestId(`media-video-${exportAssetId}`)
    await expect(videoEl).toBeVisible()
    const streamSrc = await videoEl.getAttribute('src')
    expect(streamSrc?.startsWith('aether-media://asset/')).toBe(true)

    const playbackCheck = await videoEl.evaluate(async (node) => {
      const v = node as HTMLVideoElement
      if (v.readyState < 1) {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('video metadata timeout')), 15_000)
          v.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolveReady() }, { once: true })
          v.addEventListener('error', () => { clearTimeout(timer); rejectReady(new Error(`video error ${v.error?.code}`)) }, { once: true })
        })
      }
      await new Promise<void>((resolveSeek, rejectSeek) => {
        const timer = setTimeout(() => rejectSeek(new Error('video seek timeout')), 15_000)
        v.addEventListener('seeked', () => { clearTimeout(timer); resolveSeek() }, { once: true })
        v.currentTime = 2.5
      })
      return {
        duration: v.duration,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        currentTime: v.currentTime,
      }
    })
    expect(playbackCheck.videoWidth).toBe(640)
    expect(playbackCheck.videoHeight).toBe(360)
    expect(playbackCheck.duration).toBeGreaterThanOrEqual(3.9)
    expect(playbackCheck.duration).toBeLessThanOrEqual(4.15)
    expect(playbackCheck.currentTime).toBeGreaterThanOrEqual(2.4)

    // 5. Test verified streaming native Save-As via 「另存原件」 button and decode the saved MP4 with FFmpeg
    const savedMp4Path = join(fixture, 'user-saved-short-film.mp4')
    await app.evaluate(({ dialog }, dest) => {
      const orig = dialog.showSaveDialog
      Object.assign(globalThis, { __mediaSaveOrig: orig })
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: dest })
    }, savedMp4Path)
    try {
      await workflow.getByTestId(`save-media-asset-${exportAssetId}`).click()
      await expect.poll(() => existsSync(savedMp4Path), { timeout: 15_000 }).toBe(true)
    } finally {
      await app.evaluate(({ dialog }) => {
        const orig = (globalThis as unknown as { __mediaSaveOrig?: typeof dialog.showSaveDialog }).__mediaSaveOrig
        if (orig) dialog.showSaveDialog = orig
      })
    }

    const savedBytes = readFileSync(savedMp4Path)
    expect(sha256Hex(savedBytes)).toBe(exportSha256)
    // Verify streaming Save-As cleaned up its temporary hardlink file (zero .aether-media-save-*.tmp residue)
    const leftoverTmp = readdirSync(fixture).filter(name => name.startsWith('.aether-media-save-'))
    expect(leftoverTmp).toEqual([])

    // Decode user-saved MP4 to raw RGB frames: frame 59 = BLUE (Slot 0), frame 60 = RED (Slot 1)
    const decodedRgb = join(fixture, 'saved-decoded.rgb')
    await execFileAsync(ffBins.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', savedMp4Path,
      '-vf', 'scale=16:16:flags=area',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24',
      decodedRgb,
    ], { windowsHide: true })
    const rgb = readFileSync(decodedRgb)
    const frameBytes = 16 * 16 * 3
    const center = (idx: number) => {
      const off = idx * frameBytes + (8 * 16 + 8) * 3
      return { r: rgb[off], g: rgb[off + 1], b: rgb[off + 2] }
    }
    expect(center(59).b).toBeGreaterThan(center(59).r + 100)
    expect(center(60).r).toBeGreaterThan(center(60).b + 100)

    // Decode user-saved MP4 audio to 48kHz mono PCM: silence -> active 880Hz tone at 1.0s -> silence
    const decodedPcm = join(fixture, 'saved-decoded.pcm')
    await execFileAsync(ffBins.ffmpegPath, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', savedMp4Path,
      '-ac', '1', '-ar', '48000',
      '-f', 's16le', decodedPcm,
    ], { windowsHide: true })
    const pcm = readFileSync(decodedPcm)
    const rms = (s0: number, s1: number) => {
      const i0 = Math.floor(s0 * 48000), i1 = Math.min(Math.floor(s1 * 48000), Math.floor(pcm.length / 2))
      let acc = 0, n = 0
      for (let i = i0; i < i1; i++) { const v = pcm.readInt16LE(i * 2) / 32768; acc += v * v; n++ }
      return n ? Math.sqrt(acc / n) : 0
    }
    expect(rms(0.1, 0.9)).toBeLessThan(0.005)
    expect(rms(1.15, 2.3)).toBeGreaterThan(0.04)
    expect(rms(2.7, 3.8)).toBeLessThan(0.005)

    // 6. Verify > 32 MiB (34 MiB) asset Range 206 streaming through Electron's aether-media:// protocol handler
    const bigSize = 34 * 1024 * 1024
    const tailOffset = 33 * 1024 * 1024
    const bigUpload = await page.evaluate(async ({ sid, totalBytes, offset }) => {
      const snap = await window.aether.engine.getSnapshot()
      const buf = new Uint8Array(totalBytes)
      buf.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0)
      for (let i = 0; i < 64; i++) buf[offset + i] = (i * 7 + 13) & 0xff
      const res = await window.aether.engine.upload<{ assetId: string; sizeBytes: number }>({
        expectedEngine: snap,
        path: `/media/assets/upload?sessionId=${encodeURIComponent(sid)}&kind=video&role=uploaded&name=large-34mib.mp4`,
        fileName: 'large-34mib.mp4',
        type: 'video/mp4',
        data: buf,
        fields: { sessionId: sid, kind: 'video', role: 'uploaded' },
      })
      if (!res.ok || !res.data) throw new Error(res.message || 'big upload failed')
      const grant = await window.aether.engine.authorizeMediaAsset({
        expectedEngine: snap,
        sessionId: sid,
        assetId: res.data.assetId,
      })
      return { sizeBytes: res.data.sizeBytes, grantUrl: grant.url }
    }, { sid: sessionId, totalBytes: bigSize, offset: tailOffset })

    const bigRange = await app.evaluate(async ({ session }, { url, start, end }) => {
      const rangeResp = await session.defaultSession.fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
      })
      const chunk = new Uint8Array(await rangeResp.arrayBuffer())
      return {
        status: rangeResp.status,
        contentRange: rangeResp.headers.get('content-range'),
        chunk: [...chunk],
      }
    }, { url: bigUpload.grantUrl, start: tailOffset, end: tailOffset + 63 })

    expect(bigUpload.sizeBytes).toBe(bigSize)
    expect(bigRange.status).toBe(206)
    expect(bigRange.contentRange).toBe(`bytes ${tailOffset}-${tailOffset + 63}/${bigSize}`)
    expect(bigRange.chunk).toEqual(Array.from({ length: 64 }, (_, i) => (i * 7 + 13) & 0xff))

    // 7. Shut down upstream completely and restart desktop + paired engine: verify reopen playback & Save-As
    await closeUpstream()
    await app.close()
    app = undefined

    const reopened = await startDesktop(envWithFfmpeg)
    app = reopened.app
    const page2 = reopened.page

    const savedRow = work(page2).locator(`.work-sidebar__task-row[data-task-id="${sessionId}"]`)
    await expect(savedRow).toHaveCount(1, { timeout: 15_000 })
    await savedRow.locator('.work-sidebar__task').click()

    await showCanvas(page2)
    await page2.getByTestId('toggle-canvas-workflow').click()
    const workflow2 = page2.getByTestId('canvas-media-workflow')
    await expect(workflow2).toBeVisible({ timeout: 15_000 })
    await workflow2.getByTestId('workflow-tab-exports').click()

    const reopenedVideo = workflow2.getByTestId(`media-video-${exportAssetId}`)
    await expect(reopenedVideo).toBeVisible({ timeout: 15_000 })
    const reopenedDuration = await reopenedVideo.evaluate(async (node) => {
      const v = node as HTMLVideoElement
      if (v.readyState < 1) {
        await new Promise<void>((res, rej) => {
          const t = setTimeout(() => rej(new Error('reopen metadata timeout')), 15_000)
          v.addEventListener('loadedmetadata', () => { clearTimeout(t); res() }, { once: true })
          v.addEventListener('error', () => { clearTimeout(t); rej(new Error('reopen video error')) }, { once: true })
        })
      }
      return v.duration
    })
    expect(reopenedDuration).toBeGreaterThanOrEqual(3.9)

    const reopenedSavePath = join(fixture, 'reopened-saved.mp4')
    await app.evaluate(({ dialog }, dest) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: dest })
    }, reopenedSavePath)
    await workflow2.getByTestId(`save-media-asset-${exportAssetId}`).click()
    await expect.poll(() => existsSync(reopenedSavePath), { timeout: 15_000 }).toBe(true)
    expect(statSync(reopenedSavePath).size).toBe(savedBytes.length)
    expect(sha256Hex(readFileSync(reopenedSavePath))).toBe(exportSha256)

    // Also verify session Deliverables (「成果」) tab surfaces the exported MP4 via 「音视频成果」 toggle
    const artifactsTab = page2
      .getByRole('tablist', { name: '已打开的工作区', exact: true })
      .getByRole('tab', { name: '成果', exact: true })
    if (await artifactsTab.isVisible()) {
      await artifactsTab.click()
      const toggleMedia = page2.getByTestId('toggle-media-deliverables')
      if (await toggleMedia.isVisible()) await toggleMedia.click()
      await expect(page2.getByTestId(`media-video-${exportAssetId}`)).toBeVisible({ timeout: 15_000 })
    }

    // 8. Restart WITHOUT FFmpeg configured: verify explicit FFMPEG_UNAVAILABLE reporting (no silent fallback)
    await app.close()
    app = undefined
    const noFfmpegEnv: Record<string, string> = {
      ...isolatedEnv(fixture, 'sqlite'),
      AETHER_FFMPEG_PATH: join(fixture, 'nonexistent-ffmpeg.exe'),
      AETHER_FFPROBE_PATH: join(fixture, 'nonexistent-ffprobe.exe'),
    }
    const third = await startDesktop(noFfmpegEnv)
    app = third.app
    const page3 = third.page

    const noFfCaps = await api<{ available: boolean; missingReasons: string[] }>(page3, '/media/export/capabilities')
    expect(noFfCaps.available).toBe(false)
    expect(noFfCaps.missingReasons.length).toBeGreaterThanOrEqual(2)

    const savedRow3 = work(page3).locator(`.work-sidebar__task-row[data-task-id="${sessionId}"]`)
    await expect(savedRow3).toHaveCount(1, { timeout: 15_000 })
    await savedRow3.locator('.work-sidebar__task').click()
    await showCanvas(page3)
    await page3.getByTestId('toggle-canvas-workflow').click()
    await expect(page3.getByTestId('ffmpeg-capability-badge')).toContainText('FFmpeg 未就绪')
  } finally {
    await closeUpstream().catch(() => {})
    if (app) await app.close().catch(() => {})
    if (existsSync(fixture)) removeFixture(fixture, fixturesDir)
  }
})
