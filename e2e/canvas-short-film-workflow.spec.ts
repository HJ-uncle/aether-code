/**
 * Real Electron + paired engine end-to-end acceptance for all four model kinds
 * (chat, image, video, audio) and the executable short-film canvas workflow.
 * Only external vendor HTTP endpoints are mocked; FFmpeg/FFprobe encoding,
 * HTTP Range streaming (aether-media://), native streaming Save-As, SQLite
 * persistence, and app reopen all run against the real built desktop and engine.
 */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { ExportJobRecord, MediaAssetRecord, MediaNodeKind, SessionMediaGraph } from '../src/renderer/src/core/engine/media'
import type { MediaModelConfig } from '../src/shared/model-kind'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { engine, entry, filePicker, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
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

async function addNode(workflow: Locator, kind: MediaNodeKind, count: number): Promise<{ card: Locator; id: string }> {
  const nodes = workflow.locator(`[data-workflow-node-kind="${kind}"]`)
  await workflow.getByTestId(`add-node-${kind}`).click()
  await expect(nodes).toHaveCount(count)
  const id = await nodes.nth(count - 1).getAttribute('data-workflow-node-id')
  if (!id) throw Error(`Missing ${kind} node identity`)
  return { card: workflow.locator(`[data-workflow-node-id=${JSON.stringify(id)}]`), id }
}

async function connect(workflow: Locator, from: string, output: string, to: string, input: string, count: number): Promise<void> {
  await workflow.getByTestId('edge-from-node').selectOption(from)
  await workflow.getByTestId('edge-from-port').selectOption(output)
  await workflow.getByTestId('edge-to-node').selectOption(to)
  await workflow.getByTestId('edge-to-port').selectOption(input)
  await workflow.getByTestId('add-media-edge').click()
  await expect(workflow.locator('[data-workflow-edge-id]')).toHaveCount(count)
}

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
): Promise<{ redMp4: Buffer; blueMp4: Buffer; toneWav: Buffer; redPng: Buffer; bluePng: Buffer }> {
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

  const frame = async (video: string, file: string): Promise<Buffer> => {
    await execFileAsync(ffmpegPath, ['-y', '-hide_banner', '-loglevel', 'error', '-i', video, '-frames:v', '1', '-threads', '1', '-update', '1', file], { windowsHide: true })
    return readFileSync(file)
  }
  return {
    redMp4: readFileSync(redPath),
    blueMp4: readFileSync(bluePath),
    toneWav: readFileSync(tonePath),
    redPng: await frame(redPath, join(dir, 'shot1-origin.png')),
    bluePng: await frame(bluePath, join(dir, 'shot2-origin.png')),
  }
}

test('四类模型配置、画布可执行连线、真实 FFmpeg 成片导出、流式拖播、原件另存与重开持久化', async ({}, info) => {
  test.setTimeout(480_000)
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
  let finishFirstShot = false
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
        const fields = Object.fromEntries(Array.from(bodyStr.matchAll(/name="(model|response_format|timestamp_granularities\[\])"\r\n\r\n([^\r\n]+)/g), ([, key, value]) => [key, value]))
        if (fields.model !== 'whisper-1' || fields.response_format !== 'verbose_json' || fields['timestamp_granularities[]'] !== 'segment') {
          observed.errors.push('Transcription request did not ask for verbose_json with segment timestamps')
          res.writeHead(400).end('Expected explicit transcription format and timestamps')
          return
        }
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
        if (new URL(req.url, 'http://127.0.0.1').pathname !== '/v1/text-to-speech/voice-zh-narrator') {
          observed.errors.push('TTS request used an unexpected voice')
          res.writeHead(404).end()
          return
        }
        try {
          const parsed = JSON.parse(bodyStr) as { text?: string }
          if (parsed.text) observed.narrationTexts.push(parsed.text)
        } catch { /* ignore */ }
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(synth.toneWav.length) }).end(synth.toneWav)
        return
      }

      // Hold the first shot so the test can exercise the live jobs panel before export.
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
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          status: finishFirstShot ? 'COMPLETED' : 'IN_PROGRESS',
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
  const desktopEvents: string[] = []
  const startDesktop = async (env: Record<string, string>): Promise<{ app: ElectronApplication; page: Page }> => {
    const launched = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), env)
    const page = await launched.firstWindow()
    const child = launched.process()
    page.on('crash', () => desktopEvents.push(`renderer crashed (Electron ${child.pid})`))
    child.once('exit', (code, signal) => desktopEvents.push(`Electron ${child.pid}: exit ${code}, signal ${signal}`))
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
    await videoDialog.getByRole('combobox', { name: '视频默认时长', exact: true }).fill('5s')
    await videoDialog.getByRole('combobox', { name: '视频默认画幅', exact: true }).fill('21:9')
    await videoDialog.getByRole('combobox', { name: '视频默认清晰度', exact: true }).fill('480p')
    await videoDialog.getByLabel('自定义额外参数 JSON').fill('{"cfg_scale": 0.7}')
    await videoDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(videoDialog).toBeHidden({ timeout: 15_000 })

    const videoRow = settings.getByRole('group', { name: '模型 Veo 3.1 测试视频', exact: true })
    await videoRow.getByRole('button', { name: '编辑', exact: true }).click()
    const editVideo = page.getByRole('dialog', { name: '编辑模型', exact: true })
    const videoTask = editVideo.getByRole('button', { name: '视频任务', exact: true })
    await expect(editVideo.getByLabel('模型 ID', { exact: true })).toBeDisabled()
    await videoTask.click()
    await page.getByRole('menuitem', { name: 'fal 队列 · 文生视频', exact: true }).click()
    await expect(videoTask).toHaveAttribute('aria-invalid', 'true')
    await expect(editVideo).toContainText('视频端点与所选任务不匹配')
    await expect(editVideo.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
    await expect(editVideo.getByRole('button', { name: '测试连接', exact: true })).toBeDisabled()
    await videoTask.click()
    await page.getByRole('menuitem', { name: 'fal 队列 · 图生视频', exact: true }).click()
    await expect(editVideo.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
    await editVideo.getByRole('button', { name: '取消', exact: true }).click()
    await expect(editVideo).toBeHidden()

    // 2d. Audio model (ElevenLabs TTS) + read-only 「测试连接」 voice discovery & selection
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const audioDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await audioDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '音频', exact: true }).click()
    await audioDialog.getByLabel('显示名称').fill('ElevenLabs 测试旁白')
    await audioDialog.getByLabel('模型 ID').fill('eleven_multilingual_v2')
    await audioDialog.getByLabel('接口地址').fill(`${upstreamOrigin}/v1`)
    await audioDialog.getByLabel('API Key').fill('el-secret-key-e2e')
    await audioDialog.getByRole('button', { name: '测试连接', exact: true }).click()
    await expect(audioDialog.getByRole('status')).toContainText('2 个可用音色')
    expect(observed.voicesProbed).toBe(1)
    expect(observed.ttsSubmitCount).toBe(0)
    const newVoiceId = audioDialog.getByLabel('默认音色 ID', { exact: true })
    await expect(newVoiceId).toHaveValue('')
    await expect(newVoiceId).toHaveAttribute('role', 'combobox')
    await audioDialog.getByRole('button', { name: '选择默认音色 ID预设', exact: true }).click()
    const voices = page.getByRole('listbox', { name: '默认音色 ID预设', exact: true })
    await expect(voices.getByRole('option', { name: '中文旁白女声 (premade)', exact: true })).toBeVisible()
    await voices.getByRole('option', { name: '中文旁白男声 (premade)', exact: true }).click()
    await expect(newVoiceId).toHaveValue('voice-zh-narrator')
    await audioDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(audioDialog).toBeHidden({ timeout: 15_000 })

    const readNarrationModel = async () => (await api<Array<{
      id: string; modelId: string; mediaConfig?: MediaModelConfig | null
    }>>(page, '/models')).find(model => model.modelId === 'eleven_multilingual_v2')
    const savedNarrationModel = await readNarrationModel()
    expect(savedNarrationModel?.mediaConfig).toMatchObject({ voiceId: 'voice-zh-narrator' })
    const audioRow = settings.getByRole('group', { name: '模型 ElevenLabs 测试旁白', exact: true })
    const audioEditButton = audioRow.getByRole('button', { name: '编辑', exact: true })
    const editAudio = page.getByRole('dialog', { name: '编辑模型', exact: true })
    const editVoiceId = editAudio.getByLabel('默认音色 ID', { exact: true })
    const saveVoice = async () => {
      await editAudio.getByRole('button', { name: '保存', exact: true }).click()
      await expect(editAudio).toBeHidden({ timeout: 15_000 })
    }
    await audioEditButton.click()
    await expect(editVoiceId).toHaveValue('voice-zh-narrator')
    await editVoiceId.fill('')
    await editAudio.getByRole('button', { name: '测试连接', exact: true }).click()
    await expect(editAudio.getByRole('status')).toContainText('2 个可用音色')
    await expect(editVoiceId).toHaveValue('')
    expect(observed.voicesProbed).toBe(2)
    expect(observed.ttsSubmitCount).toBe(0)
    await saveVoice()
    const clearedNarrationModel = await readNarrationModel()
    expect(clearedNarrationModel?.id).toBe(savedNarrationModel?.id)
    expect(clearedNarrationModel?.mediaConfig).toMatchObject({ protocol: 'elevenlabs-tts', operation: 'text-to-speech' })
    expect(clearedNarrationModel?.mediaConfig).not.toHaveProperty('voiceId')

    await audioEditButton.click()
    await expect(editVoiceId).toHaveValue('')
    await editVoiceId.fill('voice-zh-narrator')
    await saveVoice()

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
    await sttDialog.getByRole('combobox', { name: '转写返回格式', exact: true }).fill('verbose_json')
    await sttDialog.getByRole('radiogroup', { name: '分段时间戳' }).getByRole('radio', { name: '开启', exact: true }).click()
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
    const primaryModelGroups = menu.getByRole('group', { name: /对话模型|图像模型/ })
    await expect(primaryModelGroups.getByText('Veo 3.1 测试视频')).toHaveCount(0)
    await expect(primaryModelGroups.getByText('ElevenLabs 测试旁白')).toHaveCount(0)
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

    const toggle = page.getByTestId('toggle-canvas-workflow')
    const graphTab = workflow.getByTestId('workflow-tab-graph')
    const timelineTab = workflow.getByTestId('workflow-tab-timeline')
    const exportsTab = workflow.getByTestId('workflow-tab-exports')
    const storedGraph = (): Promise<SessionMediaGraph> => api(page, `/media/graph?sessionId=${encodeURIComponent(sessionId)}`)
    await expect(workflow).toBeFocused()
    await graphTab.press('ArrowRight')
    await expect(timelineTab).toBeFocused()
    await expect(workflow.getByRole('tabpanel', { name: /时间线/ })).toBeVisible()
    await timelineTab.press('End')
    await expect(exportsTab).toBeFocused()
    await expect(workflow.getByRole('tabpanel', { name: /成片与资产/ })).toContainText('尚未导出成片')
    await exportsTab.press('Home')
    await expect(graphTab).toBeFocused()

    const sb1 = await addNode(workflow, 'storyboard', 1)
    const sb2 = await addNode(workflow, 'storyboard', 2)
    await sb1.card.getByLabel('分镜文本', { exact: true }).fill('FIRST_SHOT 红色开场镜头')
    await sb2.card.getByLabel('分镜文本', { exact: true }).fill('SECOND_SHOT 蓝色主镜头')
    const img1 = await addNode(workflow, 'image', 1)
    const img2 = await addNode(workflow, 'image', 2)
    for (const [node, index, buffer] of [[img1, 1, synth.redPng], [img2, 2, synth.bluePng]] as const) {
      const chooser = await filePicker(page, node.card.getByRole('button', { name: '上传本地图片', exact: true }))
      await chooser.setFiles({ name: `shot${index}-origin.png`, mimeType: 'image/png', buffer })
      await expect(node.card.getByRole('img', { name: `shot${index}-origin.png` })).toBeVisible()
    }
    const vid1 = await addNode(workflow, 'video', 1)
    const vid2 = await addNode(workflow, 'video', 2)
    for (const { card } of [vid1, vid2]) {
      await card.getByLabel(/视频模型$/).selectOption(videoRec!.id)
      await card.getByLabel(/视频任务$/).selectOption('image-to-video')
    }
    const nar = await addNode(workflow, 'narration', 1)
    await nar.card.getByLabel(/音频模型$/).selectOption(audioRec!.id)
    await nar.card.getByLabel(/旁白文案/).fill('这是端到端短片中文旁白。')
    const stt = await addNode(workflow, 'transcription', 1)
    await stt.card.getByLabel(/转写模型$/).selectOption(sttRec!.id)
    const film = await addNode(workflow, 'film', 1)
    const spare = await addNode(workflow, 'film', 2)
    await spare.card.getByRole('button', { name: /删除/ }).click()
    await expect(workflow.locator(`[data-workflow-node-id="${spare.id}"]`)).toHaveCount(0)

    await workflow.getByTestId('edge-from-node').selectOption(sb1.id)
    await workflow.getByTestId('edge-to-node').selectOption(vid1.id)
    await expect(workflow.getByTestId('edge-to-port').locator('option[value="first_frame"][disabled]')).toHaveText(/不兼容/)
    await connect(workflow, sb1.id, 'storyboard_text', vid1.id, 'prompt', 1)
    await connect(workflow, img1.id, 'still_frame', vid1.id, 'first_frame', 2)
    await connect(workflow, sb2.id, 'storyboard_text', vid2.id, 'prompt', 3)
    await connect(workflow, img2.id, 'still_frame', vid2.id, 'first_frame', 4)
    await connect(workflow, vid1.id, 'video_clip', film.id, 'video_clips', 5)
    await connect(workflow, vid2.id, 'video_clip', film.id, 'video_clips', 6)
    await connect(workflow, nar.id, 'audio_track', film.id, 'audio_tracks', 7)
    await connect(workflow, nar.id, 'audio_track', stt.id, 'audio_source', 8)
    const edges = workflow.locator('[data-workflow-edge-id]')
    await edges.filter({ hasText: 'audio_source' }).getByRole('button', { name: '移除连线' }).click()
    await expect(edges).toHaveCount(7)
    await connect(workflow, nar.id, 'audio_track', stt.id, 'audio_source', 8)

    const summary = vid2.card.locator('summary').filter({ hasText: '高级参数与自定义 JSON' })
    const json = vid2.card.getByRole('textbox', { name: /自定义额外参数/ })
    await expect(json).toBeHidden()
    await summary.click(); await expect(json).toBeVisible()
    await summary.click(); await expect(json).toBeHidden()
    await summary.click()
    const duration = vid2.card.getByLabel(/时长$/)
    const durationPresets = vid2.card.getByRole('button', { name: /时长预设$/ })
    await durationPresets.press('ArrowDown')
    const presetMenu = page.getByRole('menu', { name: /时长预设$/ })
    await expect(presetMenu).toBeVisible()
    await presetMenu.getByRole('menuitem', { name: '10s', exact: true }).click()
    await expect(duration).toHaveValue('10s')
    await expect(durationPresets).toBeFocused()
    await durationPresets.click()
    await presetMenu.getByRole('menuitem', { name: '跟随模型', exact: true }).click()
    await expect(duration).toHaveValue('')
    await duration.fill('10s')
    const beforeInvalid = await storedGraph()
    await json.fill('{')
    await workflow.getByTestId('save-media-graph').click()
    await expect(workflow.locator('.canvas-workflow__error-bar')).toContainText('JSON')
    expect((await storedGraph()).revision).toBe(beforeInvalid.revision)
    await workflow.getByRole('button', { name: '关闭短片工作流', exact: true }).click()
    await expect(workflow).toBeHidden()
    await expect(toggle).toBeFocused()
    await toggle.press('Enter')
    await expect(json).toHaveValue('{')
    await workflow.getByRole('button', { name: '刷新工作流', exact: true }).click()
    const discard = page.getByRole('dialog', { name: '放弃未保存的工作流修改？' })
    await discard.getByRole('button', { name: '取消', exact: true }).click()
    await expect(json).toHaveValue('{')
    await json.fill('{"motion_bucket_id":127}')
    await workflow.getByTestId('save-media-graph').click()
    await expect.poll(async () => (await storedGraph()).nodes.find(n => n.id === vid2.id)?.params)
      .toMatchObject({ duration: '10s', extraParams: { motion_bucket_id: 127 } })

    await timelineTab.click()
    const clipRows = workflow.getByTestId('timeline-clips-list').locator('[data-timeline-slot-id]')
    await expect(clipRows).toHaveCount(2)
    const clipSource = (index: number): Locator => workflow.getByLabel(`槽位 ${index} 视频来源`, { exact: true })
    await expect(clipSource(1)).toHaveValue(`node:${vid1.id}`)
    await clipRows.nth(1).locator('[draggable="true"]').dragTo(clipRows.first(), { targetPosition: { x: 45, y: 14 } })
    await expect(clipSource(1)).toHaveValue(`node:${vid2.id}`)
    await workflow.getByRole('button', { name: '下移镜头 1', exact: true }).click()
    await expect(clipSource(1)).toHaveValue(`node:${vid1.id}`)
    const clipOrder = async () => (await storedGraph()).timeline.clips.map(clip => clip.nodeId)
    await expect.poll(clipOrder).toEqual([vid1.id, vid2.id])
    const beforeInvalidJson = await storedGraph()
    await graphTab.click()
    await json.fill('{')
    await timelineTab.click()
    await workflow.getByRole('button', { name: '上移镜头 2', exact: true }).click()
    await expect(clipSource(1)).toHaveValue(`node:${vid2.id}`)
    await expect(workflow.locator('.canvas-workflow__error-bar')).toContainText('JSON')
    expect(await storedGraph()).toEqual(beforeInvalidJson)
    await graphTab.click()
    await expect(json).toHaveValue('{')
    await json.fill('{"motion_bucket_id":127}')
    await timelineTab.click()
    const saveTimeline = workflow.getByRole('button', { name: '保存时间线', exact: true })
    await saveTimeline.click()
    await expect.poll(clipOrder).toEqual([vid2.id, vid1.id])
    const beforeEmptySlot = await storedGraph()
    await workflow.getByRole('button', { name: '+ 添加镜头槽位', exact: true }).click()
    await expect(clipRows).toHaveCount(3)
    await expect(clipSource(3)).toHaveValue('')
    const newSlotId = await clipRows.nth(2).getAttribute('data-timeline-slot-id')
    const timelineError = workflow.locator('.canvas-workflow__error-bar')
    const exportTimeline = workflow.getByTestId('export-timeline-mp4')
    await saveTimeline.click()
    await expect(timelineError).toContainText('请为镜头 #3 选择视频来源')
    await exportTimeline.click()
    await expect(timelineError).toContainText('尚未生成或未选择视频')
    expect(await storedGraph()).toEqual(beforeEmptySlot)
    await workflow.getByRole('button', { name: '上移镜头 3', exact: true }).click()
    await expect(clipRows.nth(1)).toHaveAttribute('data-timeline-slot-id', newSlotId!)
    await clipSource(2).selectOption(`node:${vid1.id}`)
    await saveTimeline.click()
    await expect.poll(async () => (await storedGraph()).timeline.clips[1]).toMatchObject({ slotId: newSlotId, nodeId: vid1.id })
    await clipRows.nth(1).getByRole('button', { name: '移除', exact: true }).click()
    await expect(clipRows).toHaveCount(2)

    await workflow.getByLabel('宽度 (px)', { exact: true }).fill('640')
    await workflow.getByLabel('高度 (px)', { exact: true }).fill('360')
    await workflow.getByLabel('帧率 (fps)', { exact: true }).fill('30')
    await workflow.getByLabel('导出文件名', { exact: true }).fill('e2e-short-film.mp4')
    const includeSound = workflow.getByRole('checkbox', { name: '混入视频原声', exact: true })
    await includeSound.check(); await expect(includeSound).toBeChecked(); await includeSound.uncheck()
    await clipRows.nth(1).getByLabel('入点(ms)', { exact: true }).fill('500')
    await clipRows.nth(1).getByLabel('出点(ms)', { exact: true }).fill('400')
    const beforeInvalidTimeline = await storedGraph()
    await workflow.getByTestId('export-timeline-mp4').click()
    await expect(workflow.locator('.canvas-workflow__error-bar')).toContainText('镜头 #2 的出点必须大于入点')
    expect(await storedGraph()).toEqual(beforeInvalidTimeline)
    await workflow.getByRole('button', { name: '清除错误提示', exact: true }).click()
    await clipRows.first().getByLabel('出点(ms)', { exact: true }).fill('2000')
    await clipRows.nth(1).getByLabel('出点(ms)', { exact: true }).fill('2500')
    const bars = workflow.locator('.canvas-workflow__track-bar')
    await expect(bars.first()).toHaveAttribute('title', /2\.0s$/)
    await expect(bars.nth(1)).toHaveAttribute('title', /2\.0s$/)
    const barWidths = await bars.evaluateAll(items => items.map(el => el.getBoundingClientRect().width))
    expect(Math.abs(barWidths[0] - barWidths[1])).toBeLessThan(2)
    await expect(workflow.getByText('约 4.0 秒', { exact: true })).toBeVisible()
    const audioTracks = workflow.getByTestId('timeline-audio-list').locator('[data-timeline-track-id]')
    await audioTracks.first().getByLabel('偏移(ms)', { exact: true }).fill('1000')
    await audioTracks.first().getByLabel('入点(ms)', { exact: true }).fill('0')
    await audioTracks.first().getByLabel('出点(ms)', { exact: true }).fill('1500')
    await audioTracks.first().getByLabel('音量', { exact: true }).fill('1')
    await workflow.getByRole('button', { name: '保存时间线', exact: true }).click()
    await expect.poll(async () => (await storedGraph()).timeline).toMatchObject({
      width: 640, height: 360, fps: 30, includeClipAudio: false, outputName: 'e2e-short-film.mp4',
      clips: [{ nodeId: vid2.id, trimEndMs: 2000 }, { nodeId: vid1.id, trimStartMs: 500, trimEndMs: 2500 }],
      audioTracks: [{ nodeId: nar.id, offsetMs: 1000, trimEndMs: 1500, volume: 1 }],
    })
    const bgmChooser = await filePicker(page, workflow.getByTestId('import-bgm-button'))
    await bgmChooser.setFiles({ name: '背景音.wav', mimeType: 'audio/wav', buffer: synth.toneWav })
    await expect(audioTracks).toHaveCount(2)
    await expect(audioTracks.nth(1)).toContainText('背景音')
    await audioTracks.nth(1).getByRole('button', { name: '移除', exact: true }).click()
    await expect(audioTracks).toHaveCount(1)

    await graphTab.click()
    await workflow.getByTestId(`run-node-${film.id}`).click()
    const activeJobsPanel = workflow.getByTestId('active-media-jobs-panel')
    await expect(activeJobsPanel).toContainText('供应商处理中', { timeout: 30_000 })
    await expect(vid1.card.getByLabel('节点名称', { exact: true })).toBeDisabled()
    await activeJobsPanel.getByRole('button', { name: '刷新状态', exact: true }).click()
    await expect(activeJobsPanel.getByRole('button', { name: '取消作业', exact: true }).first()).toBeEnabled()
    finishFirstShot = true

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

    // The original stills follow their edges, independently of the timeline order.
    expect(observed.falSubmitCount).toBe(2)
    expect(observed.ttsSubmitCount).toBe(1)
    expect(observed.imageShaByReq['fal-shot-1']).toBe(sha256Hex(synth.redPng))
    expect(observed.imageShaByReq['fal-shot-2']).toBe(sha256Hex(synth.bluePng))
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
    await workflow.getByTestId(`run-node-${stt.id}`).click()
    const sttOut = workflow.getByTestId(`transcription-output-${stt.id}`)
    await expect(sttOut).toBeVisible({ timeout: 30_000 })
    await expect(sttOut).toContainText('这是端到端短片中文旁白。')
    await expect(sttOut).toContainText('-->')
    expect(observed.transcriptionCalls).toBe(1)

    const upgradedModels = await api<Array<{ id: string; verificationLevel?: string }>>(page, '/models')
    expect(upgradedModels.find(m => m.id === videoRec!.id)?.verificationLevel).toBe('live_tested')
    expect(upgradedModels.find(m => m.id === audioRec!.id)?.verificationLevel).toBe('live_tested')
    expect(upgradedModels.find(m => m.id === sttRec!.id)?.verificationLevel).toBe('live_tested')

    await timelineTab.click()
    const narratorSource = workflow.getByLabel('音轨 1 来源', { exact: true })
    const beforeEmptyTrack = await storedGraph()
    const exportsPath = `/media/exports?sessionId=${encodeURIComponent(sessionId)}`
    const beforeDirectExport = await api<ExportJobRecord[]>(page, exportsPath)
    await narratorSource.selectOption('')
    await saveTimeline.click()
    await expect(timelineError).toContainText('请为音轨 #1 选择音频来源')
    await exportTimeline.click()
    await expect(timelineError).toContainText('尚未生成或未选择音频')
    expect(await storedGraph()).toEqual(beforeEmptyTrack)
    expect(await api<ExportJobRecord[]>(page, exportsPath)).toEqual(beforeDirectExport)
    await narratorSource.selectOption(`node:${nar.id}`)
    await workflow.getByLabel('导出文件名', { exact: true }).fill('e2e-timeline-export.mp4')
    await exportTimeline.click()
    await expect(exportsTab).toHaveAttribute('aria-selected', 'true', { timeout: 60_000 })
    const directExport = workflow.locator('[data-media-asset-kind="video"]').filter({ hasText: 'e2e-timeline-export.mp4' })
    await expect(directExport).toHaveCount(1)
    const directAssetId = await directExport.getAttribute('data-media-asset-id')
    expect(directAssetId).not.toBe(exportAssetId)
    expect(await api<ExportJobRecord[]>(page, exportsPath)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'succeeded', outputAssetId: directAssetId }),
    ]))
    expect(observed.falSubmitCount).toBe(2)
    expect(observed.ttsSubmitCount).toBe(1)
    expect(observed.errors).toEqual([])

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
    await page3.getByTestId('workflow-tab-timeline').click()
    await expect(page3.getByTestId('export-timeline-mp4')).toBeDisabled()
  } catch (error) {
    await info.attach('short-film-diagnostics', {
      body: JSON.stringify({ desktopEvents, upstreamErrors: observed.errors, falSubmits: observed.falSubmitCount, ttsSubmits: observed.ttsSubmitCount }),
      contentType: 'application/json',
    })
    throw error
  } finally {
    await closeUpstream().catch(() => {})
    if (app) await app.close().catch(() => {})
    if (existsSync(fixture)) removeFixture(fixture, fixturesDir)
  }
})
