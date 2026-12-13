/** Real Electron and paired engine with isolated state; only the gateway and OS chooser are fixtures.
 * A manual image connection calls Images, while an imported Codex connection forces the image tool
 * on Responses. Check both wire contracts, durable pixels, replay, queue, bad data and cancellation.
 * Then pin real published assets to the Work canvas, draft a third image from a note, and reopen
 * the actual Electron profile to verify isolation, restored camera geometry and the original files. */
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deflateSync } from 'node:zlib'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { activeCanvas, board, canvasLayout, chooseCameraToRestore, compareCamera, compareLayout, nodeId, showCanvas, tile, tiles, tryBoardGestures } from './fixtures/work-ai-canvas'
import { engine, entry, filePicker, gatewayModels, initializeProfile, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'

const cwd = join(root, '.e2e-tmp', 'work-image-generation', 'fixtures')
const gatewayName = '本机图片测试', dialogModel = 'vision-reads-images', gatewayImage = 'gpt-image-2.6-flare', customModel = 'studio-local-v3', customName = '本地画板'
const remainingAliases = [
  { prompt: 'alias25Flare', model: 'gpt-image-2.5-flare' },
  { prompt: 'alias25Sunburst', model: 'gpt-image-2.5-sunburst' },
  { prompt: 'alias26Sunburst', model: 'gpt-image-2.6-sunburst' }
] as const
const imageIds = [gatewayImage, ...remainingAliases.map(row => row.model)].sort()
const width = 240, height = 160

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
function responsesPrompt(input: unknown): string | undefined {
  if (typeof input === 'string') return input
  if (!Array.isArray(input) || input.length !== 1) return undefined
  const message: unknown = input[0]
  if (!object(message) || message.role !== 'user') return undefined
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content) || message.content.length !== 1) return undefined
  const part: unknown = message.content[0]
  return object(part) && part.type === 'input_text' && typeof part.text === 'string' ? part.text : undefined
}

const imagesApi = '/v1/images/generations', responsesApi = '/v1/responses'
const serverEvent = (type: string, sequence: number, fields: Record<string, unknown>): string =>
  'event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence, ...fields }) + '\n\n'
function finishResponsesImage(res: ServerResponse, label: string, bytes: Buffer, format: 'json' | 'sse'): void {
  const item = { id: 'ig_' + label, type: 'image_generation_call', status: 'completed', result: bytes.toString('base64') }
  const response = { id: 'resp_' + label, object: 'response', created_at: Math.floor(Date.now() / 1000), model: dialogModel, status: 'completed', output: [item], error: null }
  if (format === 'json') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response)); return }
  // The same result appears twice in a provider stream. The user should see exactly one publication.
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  res.write(serverEvent('response.created', 0, { response: { ...response, status: 'in_progress', output: [] } }))
  res.write(serverEvent('response.output_item.done', 1, { output_index: 0, item }))
  res.end(serverEvent('response.completed', 2, { response }))
}

/** Produce a visible, deterministic two-colour PNG with valid CRCs and IDAT bytes. */
type RGB = readonly [number, number, number]
// Three distinguishable fixture originals make swapped previews observable after a restart.
const landscapes: (readonly RGB[])[] = [
  [[210,235,220],[255,233,169],[150,198,170],[95,157,144],[47,112,112],[23,77,81]],
  [[206,224,248],[255,249,221],[156,184,222],[113,152,205],[75,108,167],[43,68,113]],
  [[79,75,127],[255,207,142],[217,157,168],[170,116,154],[112,86,138],[56,62,111]]
]
function landscapePixel(index: number, x: number, y: number): RGB {
  const colors = landscapes[index], shift = index * 0.8
  for (let level=3; level>=0; --level) {
    const base = 79 + level * 17, wave = Math.sin(x/(32+level*8) + shift+level*1.4)*16 + Math.cos(x/19+level)*7
    if (y >= base + wave) return colors[level+2]
  }
  return (x-(172-index*22))**2 + (y-(46+index*2))**2 < 19**2 ? colors[1] : colors[0]
}
function png(landscape?: number): Buffer {
  function chunk(name: string, content: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(name, 'ascii'), content]); let crc = 0xffffffff
    for (const byte of body) { crc ^= byte; for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }
    const length = Buffer.alloc(4), trailer = Buffer.alloc(4); length.writeUInt32BE(content.length); trailer.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([length, body, trailer])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  const stride = width * 3 + 1, raster = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const light = (Math.floor(x / 40) + Math.floor(y / 40)) % 2 === 0, p = y * stride + 1 + x * 3
    if (landscape !== undefined) { const rgb = landscapePixel(landscape,x,y); raster.set(rgb,p); continue }
    raster[p] = light ? 214 : 28; raster[p + 1] = light ? 243 : 78; raster[p + 2] = light ? 218 : 80
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raster)), chunk('IEND', Buffer.alloc(0))])
}

interface Snapshot { run?: { status: string; actualModelId?: string; modelId?: string; requestConfig?: { modelKind?: string; mediaTurnOverrides?: unknown } }; history: { metadata?: { finalResult?: FinalResult } }[] }
async function removeTestFixture(fixture: string): Promise<void> {
  if (lstatSync(fixture).isSymbolicLink() || dirname(realpathSync(fixture)) !== realpathSync(cwd) || !basename(fixture).startsWith('run-')) throw new Error('Unexpected fixture directory')
  await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
}
async function fetchEngine<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async path => {
    const response = await window.aether.engine.request<T>({ method: 'GET', path, expectedEngine: await window.aether.engine.getSnapshot() })
    if (!response.ok || response.data == null) throw new Error(`Cannot read acceptance state (${response.code})`)
    return response.data
  }, path)
}
const snapshot = (p: Page, id: string): Promise<Snapshot> => fetchEngine<Snapshot>(p, `/chat/snapshot?sessionId=${encodeURIComponent(id)}`)
const manifests = (state: Snapshot): FinalResult[] => state.history.flatMap(row => row.metadata?.finalResult ? [row.metadata.finalResult] : [])
function inside(parent: string, child: string): boolean { const rel = relative(parent, child); return Boolean(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) }
const work = (p: Page): Locator => p.locator('.work-view')
const modelMenu = (p: Page): Locator => p.getByRole('menu', { name: '使用的模型', exact: true })
const editor = (p: Page): Locator => work(p).getByRole('textbox', { name: /^(任务目标|继续对话)$/ })
const finalImages = (scope: Locator): Locator => scope.getByRole('region', { name: '最终交付物', exact: true }).locator('figure[data-final-result-kind="image"]')
const imageCards = (p: Page): Locator => finalImages(work(p))
const modelOption = (p: Page, group: Locator, name: string): Locator => group.getByRole('menuitem').filter({ has: p.getByText(name, { exact: true }) })

// The jump pauses live following. A programmatic scroll by itself does not express reading intent:
// when the next preview finishes loading, the conversation would follow the latest turn again.
async function readTurnImage(p: Page, prompt: string): Promise<Locator> {
  const caption = prompt.replace(/\s+/g, ' ').trim()
  const marker = work(p).getByRole('navigation', { name: '消息导航', exact: true }).getByRole('button', { name: `跳转到：${caption}`, exact: true })
  await marker.click(); await expect(marker).toHaveAttribute('aria-current', 'true')
  const turn = work(p).locator('section[data-turn-id]').filter({ has: p.getByRole('article', { name: '用户消息', exact: true }).filter({ hasText: prompt.split('\n')[0] }) })
  const card = finalImages(turn)
  await expect(card).toHaveCount(1); await card.scrollIntoViewIfNeeded(); await expect(card).toBeInViewport({ ratio: 0.2 })
  await expect(card.getByRole('button', { name: /^查看原图/ })).toBeEnabled()
  return card
}
const generated = (p: Page): Locator => work(p).getByRole('img', { name: /^生成的图片/ })
const selectedSession = async (p: Page): Promise<string> => { const id = await work(p).locator('.work-sidebar__task-row[data-selected=true]').getAttribute('data-task-id'); if (!id) throw new Error('No selected Work session'); return id }
async function chooseProject(app: ElectronApplication, page: Page, project: string): Promise<void> {
  // Substitute the OS choice only; the grant, workspace association and output write remain real.
  await app.evaluate(({ dialog }, folder) => {
    const original = dialog.showOpenDialog
    dialog.showOpenDialog = async (...args: unknown[]) => {
      dialog.showOpenDialog = original; const options = args.at(-1)
      if (!options || typeof options !== 'object' || !('properties' in options) || !Array.isArray(options.properties) || !options.properties.includes('openDirectory')) throw new Error('Expected folder picker')
      return { canceled: false, filePaths: [folder] }
    }
  }, project)
  await work(page).getByRole('button', { name: /^当前工作区：/ }).click()
  await page.getByRole('button', { name: /选择其他文件夹/ }).click()
  await expect(work(page).getByRole('button', { name: `当前工作区：${project}` })).toBeVisible()
}
async function imageStats(image: Locator): Promise<{ width: number; height: number; samples: number[][] }> {
  return image.evaluate(async element => {
    if (!(element instanceof HTMLImageElement)) throw new Error('Expected a decoded image')
    await element.decode()
    // Blob URLs are deliberately not fetchable under the renderer's connect-src. Check what the
    // user actually sees, then independently verify all original file bytes against the manifest.
    const canvas = document.createElement('canvas'); canvas.width = element.naturalWidth; canvas.height = element.naturalHeight
    const ctx = canvas.getContext('2d', { willReadFrequently: true }); if (!ctx) throw new Error('Cannot sample rendered image')
    ctx.drawImage(element, 0, 0)
    return { width: canvas.width, height: canvas.height, samples: [[4, 4], [44, 4], [44, 44]].map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data)) }
  })
}

test.use({ trace: 'off' }) // Credentials are disposable, but should never escape in Playwright traces.
test('Work Images 自定义请求头：手填和导入都能出图，任务导出不含凭据', async () => {
  test.setTimeout(180_000)
  if (!existsSync(entry) || !existsSync(engine) || existsSync(join(dirname(engine), '.env'))) throw new Error('Build the desktop and paired engine without an adjacent private .env.')
  const manual = { modelId: 'manual-header-draw', name: '手填配图' }, gateway = { modelId: 'gateway-header-draw', name: '网关配图' }
  const key = randomBytes(24).toString('hex'), manualHeader = randomBytes(24).toString('hex'), gatewayHeader = randomBytes(24).toString('hex')
  const pixels = png()
  const seen: Array<{ images: boolean; slot: string; headersMatch: boolean; authMatches: boolean }> = []
  const serve = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk.toString()
    const data = JSON.parse(raw || '{}')
    const slot = data.model === manual.modelId ? 'manual' : data.model === gateway.modelId ? 'gateway' : 'unknown'
    const call = { images: req.method === 'POST' && req.url === imagesApi, slot,
      headersMatch: req.headers['x-work-project'] === (slot === 'manual' ? manualHeader : gatewayHeader),
      authMatches: !req.headers['x-api-key'] && req.headers.authorization === (slot === 'manual' ? `Bearer ${key}` : undefined) }
    seen.push(call)
    const accepted = call.images && call.headersMatch && call.authMatches && slot !== 'unknown' && data.n === 1
    res.writeHead(accepted ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify(accepted ? { data: [{ b64_json: pixels.toString('base64') }] } : { error: 'Fixture authentication failed' }))
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })
  mkdirSync(cwd, { recursive: true }); const fixture = mkdtempSync(join(cwd, 'run-'))
  let app: ElectronApplication | undefined
  try {
    await initializeProfile(fixture)
    await new Promise<void>((done, fail) => serve.once('error', fail).listen(0, '127.0.0.1', done))
    const address = serve.address(); if (!address || typeof address === 'string') throw new Error('No isolated image endpoint')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`, file = join(fixture, 'images-gateway.json')
    writeFileSync(file, JSON.stringify({ kind: 'aether-model-gateways', schemaVersion: 1, gateways: [{ key: 'images-only', name: gateway.name, baseUrl,
      apiFormat: 'openai', auth: { type: 'none' }, models: [{ modelId: gateway.modelId, modelKind: 'image', displayName: gateway.name }] }] }))
    app = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), isolatedEnv(fixture, 'file'))
    const page = await app.firstWindow()
    await expect.poll(() => page.evaluate(async () => { const state = await window.aether?.engine.getSnapshot(); return state?.phase === 'ready' && state.mode === 'embedded' && !!state.pid && !state.adopted }), { timeout: 90_000 }).toBe(true)
    const settings = await settingsPage(page)
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const add = page.getByRole('dialog', { name: '添加模型', exact: true })
    await add.getByRole('radio', { name: '图像', exact: true }).click()
    await add.getByRole('button', { name: '供应商', exact: true }).click(); await page.getByRole('menuitem', { name: '自定义', exact: true }).click()
    await add.getByRole('textbox', { name: '模型 ID' }).fill(manual.modelId); await add.getByRole('textbox', { name: '显示名称' }).fill(manual.name)
    await add.getByRole('textbox', { name: '接口地址' }).fill(baseUrl); await add.getByLabel('API Key', { exact: true }).fill(key)
    await add.getByRole('button', { name: '添加请求头', exact: true }).click()
    await add.getByLabel('请求头名称 1', { exact: true }).fill('X-Work-Project')
    const manualValue = add.getByLabel('请求头值 1', { exact: true })
    await expect(manualValue).toHaveAttribute('type', 'password'); await manualValue.fill(manualHeader)
    await add.getByRole('button', { name: '保存', exact: true }).click(); await expect(add).toHaveCount(0)
    await (await filePicker(page, settings.getByRole('button', { name: '导入网关', exact: true }))).setFiles(file)
    const preview = page.getByRole('dialog', { name: '导入网关', exact: true })
    await expect(preview.getByLabel(`${gateway.name} API Key`, { exact: true })).toHaveCount(0)
    await preview.getByRole('checkbox', { name: `允许 ${gateway.name} 使用明文内网连接`, exact: true }).check()
    await preview.getByRole('button', { name: '添加请求头', exact: true }).click()
    await preview.getByLabel(`${gateway.name} 请求头名称 1`, { exact: true }).fill('X-Work-Project')
    const gatewayValue = preview.getByLabel(`${gateway.name} 请求头值 1`, { exact: true })
    await expect(gatewayValue).toHaveAttribute('type', 'password'); await gatewayValue.fill(gatewayHeader)
    await preview.getByRole('button', { name: '导入所选模型', exact: true }).click(); await expect(preview).toHaveCount(0)
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    expect(seen).toEqual([])
    const project = join(fixture, 'workspace')
    await chooseProject(app, page, project)
    const safe = (text: string) => { for (const value of [key, manualHeader, gatewayHeader]) expect(text.includes(value)).toBe(false) }
    for (const [index, model] of [manual, gateway].entries()) {
      const select = work(page).getByRole('button', { name: '使用的模型', exact: true }); await select.click()
      const images = modelMenu(page).getByRole('group', { name: '图像模型', exact: true })
      await modelOption(page, images, model.name).click()
      await editor(page).fill(`画一张绿色方格图 ${index + 1}`)
      await work(page).getByRole('button', { name: '生成图片', exact: true }).click()
      await expect(imageCards(page)).toHaveCount(index + 1, { timeout: 45_000 })
      const session = await selectedSession(page)
      await expect.poll(async () => (await snapshot(page, session)).run).toMatchObject({ status: 'succeeded', actualModelId: model.modelId })
      const state = await snapshot(page, session)
      safe(JSON.stringify(state))
      const result = manifests(state).at(-1)!.items[0], output = resolve(project, result.path)
      expect(result.kind).toBe('image'); expect(inside(project, output)).toBe(true); expect(readFileSync(output).equals(pixels)).toBe(true)
    }
    expect(seen).toEqual(['manual', 'gateway'].map(slot => ({ images: true, slot, headersMatch: true, authMatches: true })))
    const exported = join(fixture, 'exported-work.json')
    await app.evaluate(({ BrowserWindow }, destination) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once('will-download', (_event, item) => item.setSavePath(destination))
    }, exported)
    const row = work(page).locator('.work-sidebar__task-row[data-selected=true] .work-sidebar__task')
    await row.click({ button: 'right' }); await page.getByRole('menuitem', { name: '导出任务', exact: true }).click()
    await expect.poll(() => existsSync(exported) && readFileSync(exported, 'utf8').endsWith('}')).toBe(true)
    const contents = readFileSync(exported, 'utf8'); safe(contents); expect(JSON.parse(contents).status).toBe('done')
    safe(readFileSync(file, 'utf8'))
  } finally {
    try { await app?.close() } finally {
      serve.closeAllConnections(); if (serve.listening) await new Promise<void>(done => serve.close(() => done()))
      await removeTestFixture(fixture)
    }
  }
})

test('Work 图像模型：导入 Responses、添加 Images、原图落盘、归档重启、排队与失败隔离', async () => {
  const info = test.info()
  test.setTimeout(600_000)
  if (!existsSync(entry) || !existsSync(engine) || existsSync(join(dirname(engine), '.env'))) throw new Error('Build the desktop and paired engine without an adjacent private .env.')
  const expectedRaster = { width, height, samples: [[214, 243, 218, 255], [28, 78, 80, 255], [214, 243, 218, 255]] }
  const pixels = png(), expectedHash = createHash('sha256').update(pixels).digest('hex')
  // A partly corrupted PNG still has a valid signature, IHDR, IDAT and IEND. It cannot be rendered.
  const art = landscapes.map((palette,index) => ({ bytes: png(index), stats: { width, height, samples: Array.from({length:3}, () => [...palette[0],255]) } }))
  const corrupt = Buffer.from(pixels); corrupt[corrupt.indexOf('IDAT') + 4] ^= 0xff
  const manualKey = randomBytes(24).toString('hex'), gatewayKey = randomBytes(24).toString('hex')
  const distinctive = (text: string): string => text + ' ' + randomBytes(5).toString('hex')
  const existingCanvasDraft = '请保留横幅构图。', noteText = '保留山谷的轮廓，把光线改成日落，远山用淡紫色。'
  const prompts = {
    manual: distinctive('绘制绿色方格'), gateway: distinctive('绘制绿色方格的第二稿'), bad: distinctive('验证错误图片响应'), scratch: distinctive('独立任务出图'),
    queueLead: distinctive('先画一张方格'), queueNext: distinctive('另画一张小方格'), cancel: distinctive('取消等待中的出图'),
    alias25Flare: distinctive('请画浅绿色棋盘'), alias25Sunburst: distinctive('请画深绿色棋盘'), alias26Sunburst: distinctive('请画双色棋盘'),
    canvasLeft: '山间清晨：画一张雾绿色的山谷插画。', canvasRight: '保留层叠山形，试一版清冷的蓝色。', canvasNote: [existingCanvasDraft, noteText].join('\n\n')
  }
  type Prompt = keyof typeof prompts
  const manualOverride = { aspectRatio: '9:16', size: '1152x2048', quality: 'high' } as const
  const queueOverride = { aspectRatio: '1:1', size: '1024x1024', quality: 'low' } as const
  const overrides = { manual: manualOverride, bad: manualOverride, queueNext: queueOverride } as const
  type Request = { prompt: Prompt | 'unexpected'; endpoint: string; post: boolean; matchedBearer: boolean; matchedCustomHeader: boolean;
    model: string | null; imageToolModel: string | null; forcedImageTool: boolean; singleImageRequest: boolean; media: Record<string, unknown> | undefined }
  const expected = (prompt: Prompt): Request => {
    const direct = prompt === 'manual' || prompt === 'queueNext'
    const requestedImage = remainingAliases.find(row => row.prompt === prompt)?.model ?? gatewayImage
    return { prompt, endpoint: direct ? imagesApi : responsesApi, post: true, matchedBearer: true, matchedCustomHeader: true,
      model: direct ? customModel : dialogModel, imageToolModel: direct ? null : requestedImage, forcedImageTool: !direct, singleImageRequest: true,
      media: prompt in overrides ? { size: overrides[prompt as keyof typeof overrides].size, quality: overrides[prompt as keyof typeof overrides].quality } : undefined }
  }
  const observed: Request[] = []
  const knownModel = (value: unknown): string | null => typeof value === 'string' && [customModel, dialogModel, ...imageIds].includes(value) ? value : null
  const previewedImageModels: string[] = [], importedImageModels: string[] = [], generatedImageModels = new Set<string>()
  let heldQueueLead: ServerResponse | undefined, pendingImage: ServerResponse | undefined, upstreamAborted = false, receivedRequests = 0
  const serve = createServer((req, res) => { void (async () => {
    receivedRequests++
    const data: Buffer[] = []; let size = 0
    for await (const bytes of req) { const part = Buffer.from(bytes); size += part.length; if (size > 65536) { res.writeHead(413).end(); return }; data.push(part) }
    const raw: unknown = JSON.parse(Buffer.concat(data).toString('utf8') || '{}'), body = object(raw) ? raw : {}
    const endpoint = req.url === responsesApi ? responsesApi : req.url === imagesApi ? imagesApi : 'unexpected'
    const text = endpoint === responsesApi ? responsesPrompt(body.input) : body.prompt
    const normalizedText = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : text
    const prompt = (Object.keys(prompts) as Prompt[]).find(name => prompts[name] === normalizedText), direct = prompt === 'manual' || prompt === 'queueNext'
    const tools: unknown[] = Array.isArray(body.tools) ? body.tools : [], imageTool = object(tools[0]) && tools[0].type === 'image_generation' ? tools[0] : undefined
    const forcedImageTool = tools.length === 1 && !!imageTool && (body.tool_choice === 'required' || object(body.tool_choice) && body.tool_choice.type === 'image_generation')
    // Only report known model identifiers and header matches. Never put credentials in a failure artifact.
    const call = { prompt: prompt ?? 'unexpected' as const, endpoint, post: req.method === 'POST', matchedBearer: req.headers.authorization === 'Bearer ' + (direct ? manualKey : gatewayKey),
      matchedCustomHeader: req.headers['x-image-fixture'] === (direct ? undefined : 'generated-output'), model: knownModel(body.model), imageToolModel: knownModel(imageTool?.model), forcedImageTool,
      singleImageRequest: endpoint === responsesApi ? tools.length === 1 && !!imageTool : body.n === 1 && !('tools' in body) && !('tool_choice' in body),
      media: prompt && prompt in overrides ? Object.fromEntries(Object.entries(endpoint === responsesApi ? imageTool ?? {} : body).filter(([key]) => key === 'size' || key === 'quality')) : undefined }
    observed.push(call)
    if (!prompt || !isDeepStrictEqual(call, expected(prompt))) { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unexpected fixture input, model, credentials or route' } })); return }
    if (direct) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ b64_json: pixels.toString('base64') }] })); return }
    if (prompt === 'queueLead') { heldQueueLead = res; return }
    if (prompt === 'cancel') {
      // Abort an actual open Responses stream, without completing it or letting a timer succeed.
      pendingImage = res; res.once('close', () => { upstreamAborted = !res.writableEnded })
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(serverEvent('response.image_generation_call.generating', 0, { item_id: 'ig_cancel', output_index: 0 })); return
    }
    finishResponsesImage(res, prompt, prompt === 'bad' ? corrupt : prompt === 'canvasLeft' ? art[0].bytes : prompt === 'canvasRight' ? art[1].bytes : prompt === 'canvasNote' ? art[2].bytes : pixels, prompt === 'gateway' ? 'sse' : 'json')
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })
  mkdirSync(cwd, { recursive: true }); const fixture = mkdtempSync(join(cwd, 'run-')), project = join(fixture, 'project'); mkdirSync(project)
  let app: ElectronApplication | undefined, page: Page | undefined, session = '', stage = 'setup', assertionsFailed = false
  const start = async (): Promise<Page> => {
    app = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), isolatedEnv(fixture, 'file'))
    page = await app.firstWindow()
    await expect.poll(() => page!.evaluate(async () => { const state = await window.aether?.engine.getSnapshot(); return state?.phase === 'ready' && state.mode === 'embedded' && !!state.pid && !state.adopted }), { timeout: 90_000 }).toBe(true)
    return page
  }
  const chooseImage = async (p: Page, label: string, captureMenu = false): Promise<void> => {
    await work(p).getByRole('button', { name: '使用的模型', exact: true }).click()
    const menu = modelMenu(p), chat = menu.getByRole('group', { name: '对话模型', exact: true }), images = menu.getByRole('group', { name: '图像模型', exact: true })
    await expect(modelOption(p, chat, dialogModel)).toHaveCount(1)
    await expect(modelOption(p, images, dialogModel)).toHaveCount(0)
    await expect(images.getByRole('menuitem')).toHaveCount(imageIds.length + 1)
    for (const name of [customName, ...imageIds]) {
      await expect(modelOption(p, images, name)).toHaveCount(1)
      await expect(modelOption(p, chat, name)).toHaveCount(0)
    }
    if (captureMenu) await menu.screenshot({ path: info.outputPath('work-model-menu.png') })
    await modelOption(p, images, label).click()
    await expect(work(p).getByRole('button', { name: '使用的模型', exact: true })).toContainText(label)
    const clear = work(p).getByRole('button', { name: '清空本轮参数', exact: true })
    if (await clear.count()) await clear.click()
  }
  const setImageTurn = async (p: Page, values: typeof manualOverride | typeof queueOverride): Promise<void> => {
    const group = work(p).getByRole('group', { name: '本轮图像参数', exact: true })
    await expect(group).toBeVisible()
    await group.getByRole('combobox', { name: '本轮图像画幅', exact: true }).fill(values.aspectRatio)
    await group.getByRole('combobox', { name: '本轮图像像素尺寸', exact: true }).fill(values.size)
    const more = group.getByRole('button', { name: '本轮图像更多参数', exact: true })
    if (await more.getAttribute('aria-expanded') !== 'true') await more.click()
    await p.getByRole('combobox', { name: '本轮图像画质', exact: true }).fill(values.quality)
    await p.getByRole('combobox', { name: '本轮图像画质', exact: true }).press('Escape')
    await expect(more).toContainText(`画质 ${values.quality}`)
  }
  const expectRestoredImageTurn = async (p: Page, values: typeof manualOverride | typeof queueOverride): Promise<void> => {
    const group = work(p).getByRole('group', { name: '本轮图像参数', exact: true })
    await expect(group.getByRole('combobox', { name: '本轮图像画幅', exact: true })).toHaveValue(values.aspectRatio)
    await expect(group.getByRole('combobox', { name: '本轮图像像素尺寸', exact: true })).toHaveValue(values.size)
    const more = group.getByRole('button', { name: '本轮图像更多参数', exact: true })
    await more.click()
    await expect(p.getByRole('combobox', { name: '本轮图像画质', exact: true })).toHaveValue(values.quality)
    await p.getByRole('combobox', { name: '本轮图像画质', exact: true }).press('Escape')
  }
  const newStandalone = async (p: Page): Promise<void> => {
    await work(p).getByRole('button', { name: '新任务', exact: true }).click()
    await expect(work(p).getByRole('textbox', { name: '任务目标', exact: true })).toBeVisible()
    const clear = work(p).getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true }); if (await clear.isVisible()) await clear.click()
  }
  const submit = async (p: Page, prompt: string): Promise<void> => {
    await editor(p).fill(prompt)
    const send = work(p).getByRole('button', { name: '生成图片', exact: true }); await expect(send).toBeEnabled(); await send.click()
  }
  const editImageDescription = async (p: Page, prompt: string): Promise<void> => {
    const reply = work(p).getByRole('article', { name: 'AI 回复' }).last()
    await expect(reply.getByRole('button', { name: /^(继续|继续任务|核对并继续)$/ })).toHaveCount(0)
    await reply.getByRole('button', { name: '任务恢复更多操作', exact: true }).click()
    await p.getByRole('menuitem', { name: '编辑原描述', exact: true }).click()
    await expect(editor(p)).toHaveText(prompt)
  }
  const checkProjectImage = (item: FinalResultItem, workspace = project, bytes = pixels): string => {
    expect(item.kind).toBe('image'); expect(item.mimeType).toBe('image/png'); expect(item.sha256.replace(/^sha256:/i, '')).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(item.size).toBe(bytes.length)
    const real = realpathSync(resolve(workspace, item.path)); expect(inside(realpathSync(workspace), real)).toBe(true)
    expect(readFileSync(real).equals(bytes)).toBe(true)
    return real
  }
  const opened = (p: Page): Locator => p.getByRole('dialog').filter({ has: p.getByRole('img') }).last()
  try {
    await initializeProfile(fixture)
    await new Promise<void>((done, fail) => serve.once('error', fail).listen(0, '127.0.0.1', done))
    const addr = serve.address(); if (!addr || typeof addr === 'string') throw new Error('No isolated image endpoint')
    const origin = `http://127.0.0.1:${addr.port}/v1`, config = join(fixture, 'config.toml'), catalog = 'image-models.json'
    writeFileSync(config, [`model = "${dialogModel}"`, 'model_provider = "images-test"', `model_catalog_json = "${catalog}"`, '[model_providers.images-test]', `name = "${gatewayName}"`, `base_url = "${origin}"`, 'wire_api = "responses"', `experimental_bearer_token = "${gatewayKey}"`, 'http_headers = { "X-Image-Fixture" = "generated-output" }'].join('\n'))
    // An input-image modality is a chat model that can read pictures, not proof that it generates them.
    writeFileSync(join(fixture, catalog), JSON.stringify({ models: [{ slug: dialogModel, input_modalities: ['text', 'image'], output_modalities: ['text'] }, ...imageIds.map(slug => ({ slug }))].map(row => ({ ...row, visibility: 'list', supported_in_api: true })) }))
    const p = await start(); const settings = await settingsPage(p)
    await test.step(stage = '从 Codex 配置勾选四个出图项，导入清单与保存结果都与可识图的对话模型分开', async () => {
      await (await filePicker(p, settings.getByRole('button', { name: '导入网关', exact: true }))).setFiles(config)
      const preview = p.getByRole('dialog', { name: '导入网关', exact: true }), chat = preview.getByRole('group', { name: '对话模型', exact: true }), images = preview.getByRole('group', { name: '图像模型', exact: true })
      await expect(chat.getByRole('checkbox')).toHaveCount(1); await expect(chat.getByRole('checkbox', { name: dialogModel, exact: true })).toBeChecked()
      await expect(images.getByRole('checkbox')).toHaveCount(4)
      for (const id of imageIds) {
        const checkbox = images.getByRole('checkbox', { name: id, exact: true })
        await expect(checkbox).toBeChecked(); previewedImageModels.push(id)
        // Exercise selection even when the local Codex catalog preselects every visible row.
        await checkbox.uncheck(); await checkbox.check(); await expect(checkbox).toBeChecked()
      }
      await preview.screenshot({ path: info.outputPath('catalog-categories.png') }); await preview.getByRole('checkbox', { name: `允许 ${gatewayName} 使用明文内网连接` }).check()
      await preview.getByRole('button', { name: '导入所选模型', exact: true }).click(); await expect(preview).toHaveCount(0)
      await expect(settings.getByRole('status').filter({ hasText: '已导入 5 个新模型' })).toBeVisible()
      const saved = (await gatewayModels(p)).map(row => row.modelId).filter(id => imageIds.includes(id)).sort()
      expect(saved).toEqual([...imageIds].sort()); importedImageModels.push(...saved)
    })
    await test.step(stage = '设置中单独添加不带 image 前缀的图像模型，保存前不向上游发请求', async () => {
      await settings.getByRole('button', { name: '添加模型', exact: true }).click()
      const add = p.getByRole('dialog', { name: '添加模型', exact: true })
      await add.getByRole('radiogroup', { name: '模型类型', exact: true }).getByRole('radio', { name: '图像', exact: true }).click()
      const provider = add.getByRole('button', { name: '供应商', exact: true }); await provider.click(); await p.getByRole('menuitem', { name: '自定义', exact: true }).click()
      await add.getByRole('textbox', { name: '模型 ID' }).fill(customModel); await add.getByRole('textbox', { name: '显示名称' }).fill(customName)
      await add.getByRole('textbox', { name: '接口地址' }).fill(origin); await add.getByLabel('API Key', { exact: true }).fill(manualKey)
      await add.getByRole('button', { name: '保存', exact: true }).click(); await expect(add).toHaveCount(0)
      const configured = settings.getByRole('region', { name: '图像模型', exact: true })
      const conversations = settings.getByRole('region', { name: '对话模型', exact: true })
      const gatewayRow = (region: Locator, id: string): Locator => region.getByRole('group', { name: `网关模型 ${id}（codex-images-test）`, exact: true })
      await expect(configured.getByRole('group')).toHaveCount(imageIds.length + 1)
      await expect(configured.getByRole('group', { name: `模型 ${customName}`, exact: true })).toContainText('Images API')
      await expect(gatewayRow(configured, dialogModel)).toHaveCount(0)
      await expect(gatewayRow(conversations, dialogModel)).toBeVisible()
      const preferred = gatewayRow(configured, gatewayImage).locator('[aria-pressed]')
      if (await preferred.getAttribute('aria-pressed') !== 'true') await preferred.click()
      await expect(preferred).toHaveAttribute('aria-pressed', 'true')
      // A route description can name a conversation model without listing it as an image model.
      for (const id of imageIds) {
        await expect(gatewayRow(configured, id)).toContainText(`Responses · 调用 ${dialogModel}`)
        await expect(gatewayRow(conversations, id)).toHaveCount(0)
      }
      await settings.getByRole('button', { name: '关闭', exact: true }).click(); expect(observed).toEqual([])
    })
    let firstImage: FinalResultItem | undefined, secondImage: FinalResultItem | undefined, queueSession = ''
    const queueFiles: string[] = [], catalogResults: Array<{ model: string; item: FinalResultItem; file: string }> = []
    await test.step(stage = 'Work 通过独立添加的模型出图；对话缩略图、打开原图和项目文件对得上上游字节', async () => {
      await chooseProject(app!, p, project); await chooseImage(p, customName, true); await setImageTurn(p, manualOverride); await submit(p, prompts.manual)
      await expect(generated(p)).toHaveCount(1, { timeout: 45_000 }); await expect.poll(() => imageStats(generated(p))).toEqual(expectedRaster); session = await selectedSession(p)
      await expect.poll(async () => (await snapshot(p, session)).run).toMatchObject({ status: 'succeeded', actualModelId: customModel, requestConfig: { modelKind: 'image', mediaTurnOverrides: { version: 1, image: manualOverride } } })
      const first = manifests(await snapshot(p, session)); expect(first).toHaveLength(1); expect(first[0].items).toHaveLength(1); firstImage = first[0].items[0]; checkProjectImage(firstImage)
      await p.screenshot({ path: info.outputPath('work-generated-image.png') });
      await generated(p).screenshot({ path: info.outputPath('generated-inline.png') }); await work(p).getByRole('button', { name: /^查看原图/ }).click()
      const dialog = opened(p); await expect(dialog).toBeVisible(); await expect.poll(() => imageStats(dialog.getByRole('img').first())).toEqual(expectedRaster)
      await dialog.screenshot({ path: info.outputPath('open-original.png') }); await dialog.getByRole('button', { name: '关闭', exact: true }).click()
      expect(observed).toEqual([expected('manual')]); generatedImageModels.add(customModel)
    })
    await test.step(stage = '切换到导入的 Responses 项，用配置的主模型强制调用所选出图工具；重复的 SSE 图片只落盘一次', async () => {
      await chooseImage(p, gatewayImage); await submit(p, prompts.gateway)
      await expect(imageCards(p)).toHaveCount(2, { timeout: 45_000 }); await imageCards(p).last().scrollIntoViewIfNeeded(); await expect.poll(() => imageStats(imageCards(p).last().getByRole('img'))).toEqual(expectedRaster)
      await expect.poll(async () => (await snapshot(p, session)).run).toMatchObject({ status: 'succeeded', actualModelId: gatewayImage })
      const state = manifests(await snapshot(p, session)); expect(state).toHaveLength(2); expect(state[1].items).toHaveLength(1); secondImage = state[1].items[0]
      const projectFiles = readdirSync(dirname(checkProjectImage(secondImage))).sort()
      expect(projectFiles).toEqual([basename(firstImage!.path), basename(secondImage.path)].sort())
      expect(secondImage.path).not.toBe(firstImage!.path); expect(state[0].runId).not.toBe(state[1].runId)
      expect(observed).toEqual([expected('manual'), expected('gateway')]); generatedImageModels.add(gatewayImage)
    })
    await test.step(stage = '完整重启后从原会话恢复两张图，回看历史不向上游重发', async () => {
      await app!.close(); app = undefined; const restarted = await start()
      const row = work(restarted).locator(`.work-sidebar__task-row[data-task-id="${session}"]`)
      await expect(row).toHaveCount(1); await row.locator('.work-sidebar__task').click()
      await expect(imageCards(restarted)).toHaveCount(2, { timeout: 45_000 }); for (const prompt of [prompts.manual, prompts.gateway]) { const card = await readTurnImage(restarted, prompt); await expect.poll(() => imageStats(card.getByRole('img'))).toEqual(expectedRaster) }
      const restored = manifests(await snapshot(restarted, session)); expect(restored.flatMap(result => result.items.map(item => [item.id, item.path]))).toEqual([firstImage, secondImage].map(item => [item!.id, item!.path]))
      expect(observed).toEqual([expected('manual'), expected('gateway')]); await work(restarted).getByRole('article', { name: 'AI 回复' }).last().screenshot({ path: info.outputPath('replayed-reply.png') })
    })
    await test.step(stage = '归档后仍可从侧栏查看两份原图，恢复后继续对话，不重新调用上游', async () => {
      const p = page!, body = work(p), taskSelector = '.work-sidebar__task-row[data-task-id="' + session + '"]'
      await body.locator(taskSelector).locator('.work-sidebar__task').click({ button: 'right' })
      await p.getByRole('menuitem', { name: '归档任务', exact: true }).click()
      await body.getByRole('tab', { name: '归档', exact: true }).click()
      const archived = body.getByRole('tabpanel', { name: '归档任务', exact: true }), row = archived.locator(taskSelector)
      const heading = archived.locator('.work-sidebar__project-group').filter({ has: p.locator(taskSelector) }).locator('button[aria-expanded]').first()
      if (await heading.getAttribute('aria-expanded') === 'false') await heading.click()
      await row.locator('.work-sidebar__task').click()
      const restore = body.getByRole('button', { name: '恢复会话', exact: true }); await expect(restore).toBeVisible()
      await expect(imageCards(p)).toHaveCount(2)
      for (const prompt of [prompts.manual, prompts.gateway]) { const card = await readTurnImage(p, prompt); await expect.poll(() => imageStats(card.getByRole('img'))).toEqual(expectedRaster) }
      await restore.click(); await expect(restore).toHaveCount(0); await expect(editor(p)).toBeVisible()
      await body.getByRole('tab', { name: '最近', exact: true }).click(); await expect(body.locator(taskSelector)).toHaveAttribute('data-selected', 'true')
      expect(observed).toEqual([expected('manual'), expected('gateway')])
    })
    await test.step(stage = '上游声称成功但没有合法图片时明确失败，不造第三份结果，也不转发给聊天模型', async () => {
      const restored = page!; await chooseImage(restored, gatewayImage); await setImageTurn(restored, manualOverride); await submit(restored, prompts.bad)
      await expect.poll(async () => (await snapshot(restored, session)).run, { timeout: 45_000 }).toMatchObject({ status: 'failed', requestConfig: { modelKind: 'image', mediaTurnOverrides: { version: 1, image: manualOverride } } })
      await expect(work(restored).getByRole('article', { name: 'AI 回复' }).last()).toContainText(/未返回|无法|失败|无效|损坏|不支持|不是完整|不是有效|未生成|没有返回|不可/)
      await expect(imageCards(restored)).toHaveCount(2); expect(manifests(await snapshot(restored, session))).toHaveLength(2)
      expect(readdirSync(dirname(checkProjectImage(firstImage!))).sort()).toEqual([basename(firstImage!.path), basename(secondImage!.path)].sort())
      await editImageDescription(restored, prompts.bad)
      await expectRestoredImageTurn(restored, manualOverride)
      const failedReply = work(restored).getByRole('article', { name: 'AI 回复' }).last()
      await failedReply.hover()
      await failedReply.getByRole('button', { name: '重新生成', exact: true }).click()
      await restored.getByRole('dialog', { name: '重新生成', exact: true }).getByRole('button', { name: '重新生成', exact: true }).click()
      await expect.poll(() => observed.length, { timeout: 45_000 }).toBe(4)
      await expect.poll(async () => (await snapshot(restored, session)).run, { timeout: 45_000 }).toMatchObject({ status: 'failed', requestConfig: { modelKind: 'image', mediaTurnOverrides: { version: 1, image: manualOverride } } })
      await expect(imageCards(restored)).toHaveCount(2)
      expect(observed).toEqual([expected('manual'), expected('gateway'), expected('bad'), expected('bad')])
    })
    await test.step(stage = '独立任务不选项目也能生成原图；停止下一次等待中的图片请求后不重试也不写文件', async () => {
      const p = page!
      await newStandalone(p)
      await chooseImage(p, gatewayImage); await submit(p, prompts.scratch)
      await expect(generated(p)).toHaveCount(1, { timeout: 45_000 }); const standalone = await selectedSession(p); expect(standalone).not.toBe(session); queueSession = standalone
      const ctx = await fetchEngine<{ bound: boolean; workspaceRoot: string }>(p, `/workspace/current?sessionId=${encodeURIComponent(standalone)}`)
      expect(ctx.bound).toBe(false); const scratchRoot = realpathSync(ctx.workspaceRoot); expect(inside(realpathSync(fixture), scratchRoot)).toBe(true); expect(scratchRoot).not.toBe(realpathSync(project))
      const delivered = manifests(await snapshot(p, standalone)); expect(delivered).toHaveLength(1)
      const folder = dirname(checkProjectImage(delivered[0].items[0], scratchRoot))
      await submit(p, prompts.queueLead); await expect.poll(() => Boolean(heldQueueLead)).toBe(true)
      await expect(work(p).getByRole('button', { name: '立即补充', exact: true })).toHaveCount(0)
      await chooseImage(p, customName); await setImageTurn(p, queueOverride); await editor(p).fill(prompts.queueNext)
      await expect(work(p).getByRole('button', { name: '发送方式', exact: true })).toHaveCount(0)
      await expect(work(p).getByRole('status', { name: 'Enter 排到下一轮 · Shift + Enter 换行', exact: true })).toBeVisible()
      await editor(p).press('Enter')
      await expect(editor(p)).toHaveText(''); expect(observed.map(row => row.prompt)).toEqual(['manual', 'gateway', 'bad', 'bad', 'scratch', 'queueLead'])
      await expect.poll(() => receivedRequests).toBe(observed.length)
      finishResponsesImage(heldQueueLead!, 'queueLead', pixels, 'json')
      await expect(imageCards(p)).toHaveCount(3, { timeout: 60_000 })
      const queued = manifests(await snapshot(p, standalone)); expect(queued).toHaveLength(3)
      const files = queued.map(result => checkProjectImage(result.items[0], scratchRoot)); expect(new Set(files).size).toBe(3); queueFiles.push(...files)
      expect(observed.slice(-2)).toEqual([expected('queueLead'), expected('queueNext')])
      const before = readdirSync(folder).sort(); await chooseImage(p, gatewayImage)
      await submit(p, prompts.cancel); await expect.poll(() => Boolean(pendingImage)).toBe(true)
      const stop = work(p).getByRole('button', { name: '停止任务', exact: true }).filter({ visible: true }).first(); await stop.click()
      await expect.poll(() => upstreamAborted, { timeout: 15_000 }).toBe(true)
      await expect.poll(async () => (await snapshot(p, standalone)).run, { timeout: 30_000 }).toMatchObject({ status: 'cancelled', requestConfig: { modelKind: 'image' } })
      await expect(work(p).getByRole('article', { name: 'AI 回复' }).last()).toContainText('已停止生成图片')
      await editImageDescription(p, prompts.cancel)
      expect(pendingImage!.destroyed).toBe(true); expect(manifests(await snapshot(p, standalone))).toHaveLength(3)
      await expect(imageCards(p)).toHaveCount(3); expect(readdirSync(folder).sort()).toEqual(before)
      expect(observed).toEqual([expected('manual'), expected('gateway'), expected('bad'), expected('bad'), expected('scratch'), expected('queueLead'), expected('queueNext'), expected('cancel')])
      expect(receivedRequests).toBe(observed.length)
    })
    await test.step(stage = '新独立会话逐一调用另外三个截图型号，核对各次 Responses、独立文件和历史原图', async () => {
      const p = page!, firstRequest = observed.length; await newStandalone(p)
      let catalogSession = '', catalogRoot = ''
      for (const [index, { model, prompt }] of remainingAliases.entries()) {
        await chooseImage(p, model); await submit(p, prompts[prompt]); await expect(imageCards(p)).toHaveCount(index + 1, { timeout: 45_000 })
        const selected = await selectedSession(p)
        if (!catalogSession) {
          expect([session, queueSession]).not.toContain(selected); catalogSession = selected
          const ctx = await fetchEngine<{ bound: boolean; workspaceRoot: string }>(p, '/workspace/current?sessionId=' + encodeURIComponent(selected))
          expect(ctx.bound).toBe(false); catalogRoot = realpathSync(ctx.workspaceRoot); expect(inside(realpathSync(fixture), catalogRoot)).toBe(true)
        }
        expect(selected).toBe(catalogSession)
        await expect.poll(async () => (await snapshot(p, selected)).run).toMatchObject({ status: 'succeeded', actualModelId: model, requestConfig: { modelKind: 'image' } })
        const history = manifests(await snapshot(p, selected)); expect(history).toHaveLength(index + 1); expect(history[index].items).toHaveLength(1)
        const item = history[index].items[0], file = checkProjectImage(item, catalogRoot)
        const card = imageCards(p).nth(index); await card.scrollIntoViewIfNeeded(); await expect.poll(() => imageStats(card.getByRole('img'))).toEqual(expectedRaster)
        await expect(card.locator('figcaption')).toHaveAttribute('title', item.path)
        expect([...queueFiles, ...catalogResults.map(previous => previous.file)]).not.toContain(file)
        expect(observed.slice(firstRequest)).toEqual(remainingAliases.slice(0, index + 1).map(alias => expected(alias.prompt)))
        expect(receivedRequests).toBe(firstRequest + index + 1)
        catalogResults.push({ model, item, file }); generatedImageModels.add(model)
      }
      const allFiles = catalogResults.map(row => row.file), folder = dirname(allFiles[0])
      expect(readdirSync(folder).sort()).toEqual(allFiles.map(file => basename(file)).sort())
      const openSessionRow = (id: string): Promise<void> => work(p).locator('.work-sidebar__task-row[data-task-id="' + id + '"] .work-sidebar__task').click()
      await openSessionRow(session); await expect(imageCards(p)).toHaveCount(2); await openSessionRow(catalogSession); await expect(imageCards(p)).toHaveCount(3)
      for (const [index, row] of catalogResults.entries()) {
        const card = await readTurnImage(p, prompts[remainingAliases[index].prompt]); await expect(card.locator('figcaption')).toHaveAttribute('title', row.item.path)
        await card.getByRole('button', { name: /^查看原图/ }).click()
        const dialog = opened(p); await expect.poll(() => imageStats(dialog.getByRole('img').first())).toEqual(expectedRaster)
        await dialog.getByRole('button', { name: '关闭', exact: true }).click(); expect(checkProjectImage(row.item, catalogRoot)).toBe(row.file)
      }
      expect([...generatedImageModels].sort()).toEqual([customModel, ...imageIds].sort())
      expect(receivedRequests).toBe(firstRequest + remainingAliases.length)
      writeFileSync(info.outputPath('image-generation-check.json'), JSON.stringify({
        upstream: 'isolated HTTP fixture on loopback', privateGatewayCalled: false,
        previewedImageModels, importedImageModels, manuallyAddedImageModels: [customModel], generatedImageModels: [...generatedImageModels],
        transports: [
          { endpoint: imagesApi, model: customModel, response: 'data[0].b64_json' },
          { endpoint: responsesApi, mainModel: dialogModel, imageToolModels: imageIds.filter(id => generatedImageModels.has(id)), forcedImageTool: true, responses: ['SSE: output_item.done + completed', 'JSON: image_generation_call.result'] }
        ],
        decodedImage: { width, height, sha256: expectedHash }, persistedProjectImages: readdirSync(dirname(checkProjectImage(firstImage!))).length,
        defaultWorkspaceImages: queueFiles.length, additionalCatalogSession: { generatedImages: catalogResults.length, upstreamRequests: observed.length - firstRequest,
          revisitedOriginals: catalogResults.map(({ model, file }) => ({ model, file: basename(file) })) },
        archiveAndRestartPreservedImagesWithoutRequest: true, queuedDescriptionWaitedForFirstImage: true,
        failedImagesPublished: 0, cancelledImagesPublished: 0, failureAndCancellationRestoreDraftWithoutRequest: true, upstreamAborted,
        totalUpstreamRequests: receivedRequests, upstreamRequests: observed
      }, null, 2))
    })
    await test.step(stage = 'AI 画布：自动显示真实回复、定位去重、并排、移动平移缩放、便签确认出图、跨会话隔离及重启恢复', async () => {
      const p = page!, firstRequest = receivedRequests, size = { width: 1600, height: 950 }
      const openTask = async (w: Page, id: string): Promise<void> => {
        const row = work(w).locator('.work-sidebar__task-row[data-task-id="' + id + '"]')
        await row.locator('.work-sidebar__task').click(); await expect(row).toHaveAttribute('data-selected', 'true')
      }
      const locate = async (w: Page, prompt: string): Promise<void> => {
        // The deliverable and assistant article are siblings within a conversation turn.
        const card = await readTurnImage(w, prompt); await card.hover()
        await card.getByRole('button', { name: '在画布中查看', exact: true }).click(); await activeCanvas(w)
      }
      await p.setViewportSize(size); await newStandalone(p); await chooseImage(p, gatewayImage)
      await submit(p, prompts.canvasLeft); await expect(imageCards(p)).toHaveCount(1, { timeout: 45_000 })
      const canvasSession = await selectedSession(p); expect([session, queueSession]).not.toContain(canvasSession)
      await submit(p, prompts.canvasRight); await expect(imageCards(p)).toHaveCount(2, { timeout: 45_000 })
      const ctx = await fetchEngine<{ bound: boolean; workspaceRoot: string }>(p, '/workspace/current?sessionId=' + encodeURIComponent(canvasSession))
      expect(ctx.bound).toBe(false); const canvasRoot = realpathSync(ctx.workspaceRoot); expect(inside(realpathSync(fixture), canvasRoot)).toBe(true)
      const initial = manifests(await snapshot(p, canvasSession))
      const originals = initial.map((result,index) => { expect(result.items).toHaveLength(1); return checkProjectImage(result.items[0], canvasRoot, art[index].bytes) })
      expect(new Set(originals).size).toBe(2); expect(observed.slice(firstRequest)).toEqual([expected('canvasLeft'), expected('canvasRight')])
      await showCanvas(p); await expect(tiles(p,'image')).toHaveCount(2)
      const [first, second] = await Promise.all(initial.map(r => nodeId(board(p).getByRole('group', { name: '图片：' + r.items[0].name, exact: true }))))
      await locate(p, prompts.canvasLeft); await locate(p, prompts.canvasLeft); await expect(tiles(p,'image')).toHaveCount(2)
      await expect(tile(p,first)).toHaveCount(1); expect(second).not.toBe(first)
      await board(p).getByRole('button',{name:'适应全部',exact:true}).click()
      for (const [index,id] of [first,second].entries()) await expect.poll(() => imageStats(tile(p,id).getByRole('img').first())).toEqual(art[index].stats)
      stage = 'AI 画布：并排、拖动卡片、拖动背景与滚轮缩放'
      await tryBoardGestures(p,first,second); await board(p).screenshot({ path: info.outputPath('canvas-paired-images.png') })
      stage = 'AI 画布：便签准备草稿，确认后生成第三张图'
      await board(p).getByRole('button', { name: '添加便签', exact: true }).click(); await expect(tiles(p,'note')).toHaveCount(1)
      const note = await nodeId(tiles(p,'note').first()), noteBody = tile(p,note).getByRole('textbox', { name: '便签内容', exact: true })
      await noteBody.fill(noteText)
      const picker = work(p).getByRole('button', { name: '使用的模型', exact: true }); await picker.click()
      await modelOption(p, modelMenu(p).getByRole('group', { name: '对话模型', exact: true }), dialogModel).click()
      await expect(picker).toContainText(dialogModel); await editor(p).fill(existingCanvasDraft)
      const prepare = board(p).getByRole('button', { name: '用便签准备出图', exact: true })
      await expect(noteBody).toHaveValue(noteText); await expect(editor(p)).toHaveText(existingCanvasDraft); expect(receivedRequests).toBe(firstRequest+2)
      await prepare.click(); await expect(p.getByRole('dialog', { name: '选择出图模型', exact: true })).toHaveCount(0)
      await expect(picker).toContainText(gatewayImage); await expect(editor(p)).toContainText(existingCanvasDraft); await expect(editor(p)).toContainText(noteText)
      const send = work(p).getByRole('button', { name: '生成图片', exact: true }); await expect(send).toBeEnabled()
      expect(receivedRequests).toBe(firstRequest+2); await expect(imageCards(p)).toHaveCount(2)
      await send.click(); await expect(imageCards(p)).toHaveCount(3, { timeout: 45_000 })
      expect(observed.slice(firstRequest)).toEqual([expected('canvasLeft'),expected('canvasRight'),expected('canvasNote')]); expect(receivedRequests).toBe(firstRequest+3)
      const finished = manifests(await snapshot(p,canvasSession)); expect(finished).toHaveLength(3); originals.push(checkProjectImage(finished[2].items[0],canvasRoot,art[2].bytes)); expect(new Set(originals).size).toBe(3)
      await expect(tiles(p,'image')).toHaveCount(3); const third = await nodeId(board(p).getByRole('group', { name: '图片：' + finished[2].items[0].name, exact: true })), ids = [first,second,third,note]
      expect(new Set(ids).size).toBe(4); await board(p).getByRole('button', {name:'适应全部',exact:true}).click()
      const camera = await chooseCameraToRestore(p,first), layout = await canvasLayout(p,ids); await board(p).screenshot({ path: info.outputPath('canvas-generated-from-note.png') })
      // Opening a different conversation restores its own published images without copying notes or images from this one.
      stage = 'AI 画布：切换会话时各自保存节点和视口'
      await openTask(p,session); await showCanvas(p); await expect(tiles(p,'image')).toHaveCount(2); await expect(tiles(p,'note')).toHaveCount(0)
      const otherId = await nodeId(board(p).getByRole('group', { name: '图片：' + firstImage!.name, exact: true })); expect(ids).not.toContain(otherId)
      await openTask(p,canvasSession); await showCanvas(p); await expect(tiles(p,'image')).toHaveCount(3); await expect(tiles(p,'note')).toHaveCount(1)
      await compareLayout(p,ids,layout); await compareCamera(p,first,camera); await expect(tile(p,note).getByRole('textbox',{name:'便签内容'})).toHaveValue(noteText)
      expect(receivedRequests).toBe(firstRequest+3)
      stage = 'AI 画布：真实重启恢复便签、原图、卡片位置和视口'
      await app!.close(); app = undefined; const restored = await start(); await restored.setViewportSize(size)
      await openTask(restored,canvasSession); await showCanvas(restored); await expect(tiles(restored,'image')).toHaveCount(3); await expect(tiles(restored,'note')).toHaveCount(1)
      for (const [index,id] of [first,second,third].entries()) await expect.poll(() => imageStats(tile(restored,id).getByRole('img').first())).toEqual(art[index].stats)
      await compareLayout(restored,ids,layout); await compareCamera(restored,first,camera); await expect(tile(restored,note).getByRole('textbox',{name:'便签内容'})).toHaveValue(noteText)
      // Capture the restored camera before fitting all nodes for pixel verification.
      await board(restored).screenshot({ path: info.outputPath('canvas-reopened.png') }); await restored.screenshot({ path: info.outputPath('canvas-full-window.png') })
      await board(restored).getByRole('button', { name: '适应全部', exact: true }).click()
      for (const [index,id] of [first,second,third].entries()) await expect.poll(() => imageStats(tile(restored,id).getByRole('img').first())).toEqual(art[index].stats)
      stage = 'AI 画布：移除节点但保留实际项目文件和原会话成果'
      const removedTile = tile(restored,first); await removedTile.click(); await removedTile.getByRole('button', {name:'从画布移除',exact:true}).click()
      await expect(tile(restored,first)).toHaveCount(0); await expect(tiles(restored,'image')).toHaveCount(2); await expect(tile(restored,note)).toHaveCount(1)
      expect(readdirSync(dirname(originals[0])).sort()).toEqual(originals.map(file => basename(file)).sort())
      const after = manifests(await snapshot(restored,canvasSession)); expect(after.map((result,index) => checkProjectImage(result.items[0],canvasRoot,art[index].bytes))).toEqual(originals)
      await openTask(restored,session); await showCanvas(restored); await expect(tiles(restored,'image')).toHaveCount(2); await expect(tile(restored,otherId)).toHaveCount(1)
      expect(receivedRequests).toBe(firstRequest+3)
      writeFileSync(info.outputPath('ai-canvas-check.json'), JSON.stringify({ upstream:'isolated HTTP fixture on loopback', privateGatewayCalled:false, generatedOriginals: originals.map(file => basename(file)),
        locatingSameResultTwiceKeptOneNode:true, distinctImagesBeforeRemoval:3, distinctPixelSamples:art.map(f=>f.stats.samples[0]), separateSessionImages:2, noteDraftRequiredConfirmation:true, existingDraftPreserved:true, noteUsedDefaultImageConnection:true, actualRestarts:1, positionsCameraAndNoteRestored:true,
        deletedNodeDidNotRemoveOriginal:true, removedOnlyFromBoard:true, upstreamRequests:observed.slice(firstRequest) },null,2))
    })
  } catch (error) {
    assertionsFailed = true
    mkdirSync(info.outputDir, { recursive: true })
    const activePage = page && !page.isClosed() ? page : undefined
    const current = activePage && session ? await snapshot(activePage, session).catch(() => undefined) : undefined
    if (activePage && (session || stage.startsWith('AI 画布'))) {
      await activePage.screenshot({ path: info.outputPath(stage.startsWith('AI 画布') ? 'ai-canvas-failure.png' : 'work-image-failure.png'), timeout: 4_000 }).catch(() => undefined)
      const visibleState = await work(activePage).locator('figure[data-final-result-kind="image"]').evaluateAll(cards => cards.map(card => {
        const scroller = card.closest('.work-conversation__scroll'), r = card.getBoundingClientRect(), v = scroller?.getBoundingClientRect()
        const button = card.querySelector<HTMLButtonElement>('button[aria-label^="查看原图"]'), img = card.querySelector('img')
        return { id: card.getAttribute('data-final-result-item'), turn: card.closest('[data-turn-id]')?.getAttribute('data-turn-id'),
          top: Math.round(r.top), height: Math.round(r.height), scrollTop: scroller?.scrollTop, viewport: v && [Math.round(v.top), Math.round(v.bottom)],
          openButton: button ? button.disabled ? 'disabled' : 'enabled' : 'absent', decodedWidth: img?.naturalWidth ?? null,
          status: card.querySelector('[role="status"]')?.textContent?.slice(0, 180) ?? null }
      })).catch(() => undefined)
      if (visibleState) writeFileSync(info.outputPath('work-history-images-state.json'), JSON.stringify(visibleState, null, 2))
    }
    writeFileSync(info.outputPath('image-generation-failure.json'), JSON.stringify({ stage, upstream: 'local fixture', receivedRequests, observed, run: current?.run?.status, publications: current ? manifests(current).length : undefined }, null, 2)); throw error
  } finally {
    try {
      try { await app?.close() } finally {
        serve.closeAllConnections(); if (serve.listening) await new Promise<void>(done => serve.close(() => done()))
      }
      await removeTestFixture(fixture)
    } catch (cleanupError) {
      if (!assertionsFailed) throw cleanupError
      await info.attach('fixture-cleanup-error', { body: String(cleanupError), contentType: 'text/plain' })
    }
  }
})
