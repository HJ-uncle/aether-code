/** Real Electron: Office/PDF and MP4 cards, video playback and seeking, byte-exact downloads, and a large image gallery.
 * Other incidental files remain in the immutable manifest without becoming delivery cards. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import pptxgen from 'pptxgenjs'
import mdiIcons from '@iconify-json/mdi/icons.json'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { RootRun } from '../src/shared/root-run'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { activeCanvas, board as canvasRegion, showCanvas } from './fixtures/work-ai-canvas'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp')
const token = 'disposable-final-delivery-token', sessionId = 'work-final-delivery-ui', modelId = 'final-delivery-fixture'
const title = '最终交付附件列表', now = Date.now() - 10_000
const names = { tiny: '透明像素.png', landscape: '横向设计稿.png', portrait: '竖向长图.png', broken: '损坏图片.png',
  xlsx: '项目明细.xlsx', docx: '项目说明.docx', pptx: '项目汇报.pptx', pdf: '交付摘要.pdf', mp4: '分镜样片', brokenMp4: '损坏的分镜.mp4',
  canvasMp4: '最终镜头.mp4', canvasWav: '分镜旁白.wav' }
const otherSession = { sessionId: 'work-media-neighbor', title: '另一个会话', lastAt: now - 1000, messageCount: 1 }
const officeIds = ['xlsx', 'docx', 'pptx', 'pdf'] as const
const nonOfficeIds = ['tiny', 'landscape', 'portrait', 'broken'] as const
type AssetId = keyof typeof names
type Asset = { name: string; bytes: Buffer; mimeType: string; kind: 'file' | 'image' }
const assets = new Map<string, Asset>()
const errors: string[] = [], reads: string[] = [], mutations: string[] = []
const run: RootRun = { schemaVersion: 1, runId: 'final-delivery-run', sessionId, turnId: 'final-delivery-turn',
  userMessageId: 'final-delivery-user', assistantMessageId: 'final-delivery-answer', seq: 1, version: 2,
  status: 'succeeded', modelId, pending: [], workspacePaths: [], createdAt: now, updatedAt: now + 100, finishedAt: now + 100 }
let result: FinalResult, app: ElectronApplication | undefined, page: Page, fixture = '', downloadDirectory = ''
const hash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })

// Generate real PNG pixels in Node so dimensions/transparency are independent
// of browser rendering, network images and any installed image tooling.
function png(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]), prefix = Buffer.alloc(4), suffix = Buffer.alloc(4)
    prefix.writeUInt32BE(data.length)
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    suffix.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([prefix, body, suffix])
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6
  const row = Buffer.alloc(1 + width * 4)
  for (let index = 1; index < row.length; index += 4) row.set(rgba, index)
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}
async function createAssets(): Promise<void> {
  const image = (id: AssetId, bytes: Buffer): void => { assets.set(id, { name: names[id], bytes, mimeType: 'image/png', kind: 'image' }) }
  image('tiny', png(1, 1, [0, 0, 0, 0])); image('landscape', png(640, 360, [90, 132, 156, 255])); image('portrait', png(240, 960, [128, 146, 114, 255]))
  image('broken', Buffer.from('This immutable asset has a valid checksum but is not a PNG.'))
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('交付明细')
  sheet.getCell('A1').value = 'DELIVERY_SHEET_READY'; sheet.getColumn(1).width = 32; sheet.getCell('B1').value = 2048
  assets.set('xlsx', { name: names.xlsx, bytes: Buffer.from(await workbook.xlsx.writeBuffer()), kind: 'file',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>DELIVERY_DOCX_READY</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>')
  assets.set('docx', { name: names.docx, bytes: await zip.generateAsync({ type: 'nodebuffer' }), kind: 'file',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  const presentation = new pptxgen(); presentation.layout = 'LAYOUT_WIDE'
  presentation.addSlide().addText('DELIVERY_PPTX_READY', { x: 0.5, y: 0.5, w: 10, h: 1, fontSize: 24 })
  assets.set('pptx', { name: names.pptx, bytes: await presentation.write({ outputType: 'nodebuffer' }) as Buffer, kind: 'file',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' })
  const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([600, 800]).drawText('DELIVERY_PDF_READY', { x: 50, y: 720, size: 18, font })
  assets.set('pdf', { name: names.pdf, bytes: Buffer.from(await pdf.save()), mimeType: 'application/pdf', kind: 'file' })
  result = { schemaVersion: 1, sessionId, runId: run.runId, turnId: run.turnId, assistantMessageId: run.assistantMessageId,
    text: '文件已准备好，可直接预览或下载。', publishedAt: now + 100,
    items: [...assets].map(([id, asset]) => ({ id, assetId: id, name: asset.name, path: `交付/${asset.name}`,
      mimeType: asset.mimeType, size: asset.bytes.length, sha256: hash(asset.bytes), kind: asset.kind })) }
}
function history(id: string): EngineHistoryRow[] {
  if (id === otherSession.sessionId) return [{ id: 'other-request', role: 'user', content: otherSession.title, createdAt: otherSession.lastAt, conversationId: 'other-turn' }]
  return id !== sessionId ? [] : [
    { id: run.userMessageId, role: 'user', content: title, createdAt: now, conversationId: run.turnId, metadata: { rootRunId: run.runId } },
    { id: run.assistantMessageId, role: 'assistant', content: result.text, createdAt: now + 100,
      conversationId: run.turnId, metadata: { rootRunId: run.runId, finalResult: result } }
  ]
}
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method !== 'GET' && !['/api/v1/workspace/bind', '/api/v1/chat/admission/receipt'].includes(path)) {
    mutations.push(`${request.method} ${path}`); throw new Error(`Preview must not mutate ${path}`)
  }
  if (path === '/api/v1/conversation/result-asset') {
    const assetId = url.searchParams.get('assetId') ?? '', asset = assets.get(assetId)
    if (!asset || id !== sessionId || url.searchParams.get('runId') !== run.runId) throw new Error('Foreign or unknown result asset')
    reads.push(assetId)
    response.end(envelope({ content: asset.bytes.toString('base64'), isBinary: true, encoding: 'base64', totalSize: asset.bytes.length,
      mimeType: asset.mimeType, tooLarge: false, truncated: false })); return
  }
  if (path === '/api/v1/workspace/file/content') throw new Error('Published assets must not read mutable workspace files')
  const rows = history(id), matching = id === sessionId ? run : null
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows,
      loadedTurnIds: users.map(row => row.id), revision: 'final-delivery-history', mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'f'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'final-delivery-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '交付测试模型', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: true,
      history: rows, projection: [], run: matching, runs: matching ? [matching] : [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run: matching, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: matching ? [matching] : [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [{ sessionId, title, lastAt: now, messageCount: 2 }, otherSession]
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'final-delivery', sessionId: id,
      namespace: { id: 'final-delivery-db', generation: 'one' }, transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 }, root: null, predecessor: null }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
    : path === '/api/v1/workspace/directory' ? { root: '/remote/final-delivery', entries: [], bindingEpoch: 'one' }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot: '/remote/final-delivery' }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const deliveries = (): Locator => page.locator('.work-view').getByRole('region', { name: '最终交付物', exact: true })
const row = (id: AssetId): Locator => deliveries().locator(`article[data-final-result-item="${id}"]`)
const preview = (): Locator => page.locator('.work-final-result:visible')
async function openAsset(id: AssetId, keyboard = false): Promise<void> {
  const button = row(id).getByRole('button', { name: `预览 ${names[id]}`, exact: true })
  if (keyboard) { await button.focus(); await expect(button).toBeFocused(); await button.press('Enter') }
  else await button.click()
  await expect(preview()).toHaveAttribute('data-final-result-item', id)
}
async function closeWorkspace(): Promise<void> {
  const close = page.locator('.work-view').getByRole('button', { name: '收起工作区', exact: true })
  if (await close.isVisible()) await close.click()
}
async function actionRects(id: AssetId): Promise<Array<{ x: number; y: number; width: number; height: number }>> {
  return row(id).evaluate(element => {
    const card = element.getBoundingClientRect()
    return Array.from(element.querySelectorAll('.work-final-deliverable__actions > button')).map(button => {
      const rect = button.getBoundingClientRect()
      return { x: rect.left - card.left, y: rect.top - card.top, width: rect.width, height: rect.height }
    })
  })
}
async function verifyDocumentGlyphs(): Promise<void> {
  const generic = [...mdiIcons.icons['file-outline'].body.matchAll(/\bd="([^"]+)"/g)].map(match => match[1]).join('|')
  const paths: string[] = []
  for (const id of ['xlsx', 'docx', 'pptx', 'pdf'] as const) {
    const icon = row(id).locator('.work-final-deliverable__thumbnail svg')
    await expect(icon).toHaveCount(1)
    const glyph = await icon.evaluate(element => ({
      path: Array.from(element.querySelectorAll('path')).map(path => path.getAttribute('d')).join('|'),
      color: getComputedStyle(element).color,
      inherited: element.parentElement ? getComputedStyle(element.parentElement).color : ''
    }))
    expect(glyph.path.length).toBeGreaterThan(0); expect(glyph.path).not.toBe(generic)
    expect(glyph.color).not.toBe(glyph.inherited)
    paths.push(glyph.path)
  }
  expect(new Set(paths).size).toBe(4)
}
async function waitForTileLayout(viewport?: { width: number; height: number }): Promise<void> {
  let previous = ''
  // Electron's resize acknowledgement precedes renderer layout and sidebar
  // transitions. Wait for actual geometry, not an arbitrary resize delay.
  await expect.poll(async () => {
    const snapshot = await deliveries().evaluate(element => {
      const rectangles = [element, ...element.querySelectorAll('article')].map(item => {
        const rect = item.getBoundingClientRect()
        return [rect.left, rect.top, rect.width, rect.height]
      })
      const animating = document.getAnimations().some(animation =>
        (animation.playState === 'running' || animation.pending) && animation.effect?.getComputedTiming().endTime !== Infinity)
      return { width: innerWidth, height: innerHeight, animating, signature: JSON.stringify(rectangles), count: rectangles.length - 1 }
    })
    const stable = snapshot.signature === previous
    previous = snapshot.signature
    return stable && !snapshot.animating && snapshot.count === officeIds.length && (!viewport ||
      snapshot.width === viewport.width && snapshot.height === viewport.height)
  }, { message: 'Wait for the requested viewport and settled attachment geometry' }).toBe(true)
}

async function verifyCompactTiles(viewport?: { width: number; height: number }): Promise<void> {
  await expect(deliveries().locator('article')).toHaveCount(officeIds.length)
  await waitForTileLayout(viewport)
  const heights: number[] = []
  for (const id of officeIds) {
    const asset = assets.get(id)!
    for (const action of ['预览', '下载']) {
      const button = row(id).getByRole('button', { name: `${action} ${asset.name}`, exact: true })
      await expect(button).toBeEnabled(); await expect(button).toHaveText(action)
      await expect(button).toHaveCSS('border-radius', '0px')
    }
    const bar = row(id).locator('.work-final-deliverable__actions')
    await expect(bar.locator(':scope > button')).toHaveCount(2)
    await expect(bar).toHaveCSS('border-top-style', 'solid')
    // Every relative-edge assertion must use the same layout sample. Comparing
    // separate boundingBox calls can mistake moving cards for detached footers.
    const { border, rect, controls, bounds, overflow } = await row(id).evaluate(element => {
      const actions = element.querySelector('.work-final-deliverable__actions')
      if (!actions) throw new Error('Missing integrated action bar')
      const card = element.getBoundingClientRect(), bar = actions.getBoundingClientRect()
      return { border: parseFloat(getComputedStyle(actions).borderTopWidth),
        bounds: { x: card.left, y: card.top, width: card.width, height: card.height },
        rect: { x: bar.left, y: bar.top, width: bar.width, height: bar.height },
        controls: Array.from(actions.querySelectorAll(':scope > button')).map(button => {
          const bounds = button.getBoundingClientRect()
          return { left: bounds.left, right: bounds.right, top: bounds.top, width: bounds.width }
        }), overflow: element.scrollWidth - element.clientWidth }
    })
    expect(border).toBeGreaterThan(0); expect(border).toBeLessThanOrEqual(2)
    expect(controls).toHaveLength(2)
    expect(Math.abs(controls[0].left - rect.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(controls[0].right - controls[1].left)).toBeLessThanOrEqual(1)
    expect(Math.abs(controls[1].right - rect.x - rect.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(controls[0].width - controls[1].width)).toBeLessThanOrEqual(2)
    expect(Math.abs(controls[0].top - controls[1].top)).toBeLessThanOrEqual(1)
    if (id !== 'broken') {
      await expect(row(id)).toContainText(asset.name.split('.').at(-1)!.toUpperCase())
      await expect(row(id)).toContainText(/\b(?:B|KB|MB)\b/)
    }
    expect(Math.abs(rect.x - bounds.x)).toBeLessThanOrEqual(2)
    expect(Math.abs(rect.width - bounds.width)).toBeLessThanOrEqual(4)
    expect(bounds.height).toBeGreaterThanOrEqual(48)
    expect(bounds.height).toBeLessThanOrEqual(104)
    heights.push(bounds.height)
    expect(overflow).toBeLessThanOrEqual(2)
  }
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(4)
  await verifyDocumentGlyphs()
}

async function launchDesktop(): Promise<void> {
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow, session }, downloads) => {
    const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 1000); window.show(); window.focus()
    session.defaultSession.on('will-download', (_event, item) => item.setSavePath(`${downloads}/${item.getFilename()}`))
  }, downloadDirectory)
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
}

async function recordStoryClip(): Promise<Buffer> {
  return Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')!
    const stream = canvas.captureStream(0), track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
    const chunks: Blob[] = []
    try {
      const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4;codecs=avc1.42001f' })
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
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          await new Promise(done => setTimeout(done, 50))
        }
        recorder.stop()
      })()])
      return [...new Uint8Array(await new Blob(chunks, { type: 'video/mp4' }).arrayBuffer())]
    } finally { track.stop() }
  }))
}

function wavClip(): Buffer {
  const sampleRate = 8000
  const bytes = Buffer.alloc(44 + 2 * sampleRate * 2)
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  for (let i = 0; i < sampleRate * 2; i++)
    bytes.writeInt16LE(Math.round(5000 * Math.sin(2 * Math.PI * 440 * i / sampleRate)), 44 + 2 * i)
  return bytes
}

function mediaItem(id: 'mp4' | 'brokenMp4' | 'canvasMp4' | 'canvasWav', bytes: Buffer): FinalResultItem {
  const name = names[id], mimeType = id === 'canvasWav' ? 'audio/x-wav' : 'video/mp4', kind = 'file'
  assets.set(id, { name, bytes, mimeType, kind })
  return { id, assetId: id, name, kind, mimeType,
    path: `交付/${id}.${id === 'canvasWav' ? 'bin' : 'mp4'}`, size: bytes.length, sha256: hash(bytes) }
}

function publishOnlyVideo(id: 'mp4' | 'brokenMp4', bytes: Buffer): void {
  result = { ...result, presentation: undefined, items: [mediaItem(id, bytes)] }
}

async function videoFrameAt(video: Locator, fraction: number): Promise<{ positionError: number; rgba: number[] }> {
  return video.evaluate(async (element, fraction) => {
    const player = element as HTMLVideoElement
    const target = player.duration * fraction
    player.pause()
    await new Promise<void>((done, fail) => {
      const onSeek = (): void => { clearTimeout(timeout); done() }
      const timeout = setTimeout(() => {
        player.removeEventListener('seeked', onSeek)
        fail(new Error('Published video failed to seek'))
      }, 5_000)
      player.addEventListener('seeked', onSeek, { once: true })
      player.currentTime = target
    })
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(player, 0, 0, 1, 1)
    return { positionError: Math.abs(player.currentTime - target), rgba: [...ctx.getImageData(0, 0, 1, 1).data] }
  }, fraction)
}

function expectClipColor(frame: Awaited<ReturnType<typeof videoFrameAt>>, color: 'red' | 'blue'): void {
  const [red, green, blue, alpha] = frame.rgba
  expect(frame.positionError).toBeLessThan(0.03)
  expect(green).toBeLessThan(30)
  expect(alpha).toBe(255)
  expect(color === 'red' ? red : blue).toBeGreaterThan(220)
  expect(color === 'red' ? blue : red).toBeLessThan(30)
}

test.describe.serial('Work 最终交付附件列表', () => {
  test.beforeAll(async () => {
    await createAssets()
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    mkdirSync(fixtures, { recursive: true }); fixture = mkdtempSync(join(fixtures, 'final-deliverables-profile-'))
    downloadDirectory = join(fixture, 'downloads'); mkdirSync(downloadDirectory)
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, autoStartEngine: true,
      remoteWorkspaceRoot: '/remote/final-delivery', lastSessionId: '', lastFolder: '', lastModelId: modelId, appearance: 'light', thinkingMode: 'off' }))
    await launchDesktop()
    await page.evaluate(({ key, sessions, activeTaskId, modelId }) => {
      const tasks = sessions.map(({ sessionId, title, lastAt }) => ({ id: sessionId, title, status: 'done', draft: '', createdAt: lastAt,
        updatedAt: lastAt, workspacePath: null, modelId, attachments: [], sources: [] }))
      localStorage.setItem(key, JSON.stringify({ tasks, activeTaskId }))
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 44 }))
    }, { key: 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin })),
      sessions: [{ sessionId, title, lastAt: now }, otherSession], activeTaskId: sessionId, modelId })
    await page.reload(); await expect(deliveries()).toBeVisible()
  })
  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus && page && !page.isClosed()) {
      const path = info.outputPath('final-deliverables-failure.png'); await page.screenshot({ path }); await info.attach('失败时页面', { path, contentType: 'image/png' })
    }
    await info.attach('delivery-http', { body: JSON.stringify({ errors, reads, mutations }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([]); expect(mutations).toEqual([])
  })
  test.afterAll(async () => {
    try { await app?.close() } finally {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtures || !basename(target).startsWith('final-deliverables-profile-')) throw new Error(`Unsafe cleanup ${target}`)
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('只显示办公文档卡片，隐藏图片等非办公文件且保留右键操作', async ({}, info) => {
    for (const id of nonOfficeIds) await expect(row(id)).toHaveCount(0)
    expect(reads.filter(id => nonOfficeIds.includes(id as typeof nonOfficeIds[number]))).toEqual([])
    await verifyCompactTiles()
    const information = row('xlsx').getByRole('group', { name: names.xlsx, exact: true })
    const menu = page.locator('.context-menu:not(.context-menu--submenu):not([aria-hidden="true"])')
    await information.focus(); await information.press('Shift+F10')
    await expect(menu.getByRole('menuitem', { name: '复制文件路径', exact: true })).toBeEnabled()
    await expect(menu.getByRole('menuitem', { name: '下载', exact: true })).toBeEnabled()
    await page.keyboard.press('Escape'); await expect(menu).toHaveCount(0); await expect(information).toBeFocused()
    await information.click({ button: 'right' })
    await expect(menu.getByRole('menuitem', { name: '下载', exact: true })).toBeEnabled()
    await page.keyboard.press('Escape'); await expect(menu).toHaveCount(0)
    const path = info.outputPath('final-deliverables-light-wide.png')
    await page.screenshot({ path, animations: 'disabled' }); await info.attach('浅色附件列表', { path, contentType: 'image/png' })
  })

  test('图片等非办公文件不进入卡片区，也不会因隐藏而读取资产', async () => {
    for (const id of nonOfficeIds) {
      await expect(row(id)).toHaveCount(0)
      await expect(page.getByRole('button', { name: `预览 ${names[id]}`, exact: true })).toHaveCount(0)
    }
    expect(reads.filter(id => nonOfficeIds.includes(id as typeof nonOfficeIds[number]))).toEqual([])
  })

  test('办公附件进入共享Excel、Word、PowerPoint与PDF预览', async () => {
    await openAsset('xlsx')
    await expect(preview().getByRole('cell', { name: 'DELIVERY_SHEET_READY', exact: true })).toBeVisible({ timeout: 60_000 })
    for (const id of officeIds) {
      const item = page.locator('.work-artifacts-workspace__files > button').filter({ hasText: names[id] })
      await expect(item).toHaveCount(1)
      const icon = item.locator('svg')
      await expect(icon).toHaveCount(1)
      const source = await row(id).locator('.work-final-deliverable__thumbnail svg').evaluate(element =>
        Array.from(element.querySelectorAll('path')).map(path => path.getAttribute('d')).join('|'))
      expect(source.length).toBeGreaterThan(0)
      expect(await icon.evaluate(element => Array.from(element.querySelectorAll('path')).map(path => path.getAttribute('d')).join('|'))).toBe(source)
    }
    for (const [id, content] of [['docx', 'DELIVERY_DOCX_READY'], ['pptx', 'DELIVERY_PPTX_READY']] as const) {
      await openAsset(id, id === 'docx')
      const frame = preview().locator(`.document-preview[data-document-preview="${id}"] iframe`).first()
      await expect(frame).toBeVisible({ timeout: 60_000 })
      await expect(frame.contentFrame().getByText(content, { exact: true })).toBeVisible({ timeout: 60_000 })
    }
    await openAsset('pdf')
    await expect(preview().locator('canvas[data-rendered-page="1"]')).toBeVisible({ timeout: 60_000 })
    await expect(preview().locator('.document-preview__pdf-text')).toContainText('DELIVERY_PDF_READY', { timeout: 60_000 })
    await closeWorkspace()
  })

  test('办公文档下载按钮只保存发布原件、不联动预览', async () => {
    await closeWorkspace()
    for (const id of officeIds) {
      const asset = assets.get(id)!
      const target = join(downloadDirectory, asset.name)
      expect(existsSync(target)).toBe(false)
      await row(id).getByRole('button', { name: `下载 ${asset.name}`, exact: true }).click()
      await expect.poll(() => existsSync(target) ? hash(readFileSync(target)) : null).toBe(hash(asset.bytes))
      await expect(preview()).toHaveCount(0)
      await expect(page.getByRole('dialog', { name: asset.name, exact: true })).toHaveCount(0)
    }
  })

  test('窄窗深浅色从双列收为单列，预览下载始终是明确的独立按钮', async ({}, info) => {
    await closeWorkspace()
    for (const width of [760, 560]) for (const appearance of ['light', 'dark']) {
      await app!.evaluate(({ BrowserWindow }, width) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(520, 600); window.setContentSize(width, 1100) }, width)
      await page.locator('html').evaluate((element, value) => element.setAttribute('data-appearance', value), appearance)
      await verifyCompactTiles({ width, height: 1100 })
      const { boxes, containerWidth, viewportWidth } = await deliveries().evaluate(element => ({
        containerWidth: element.clientWidth, viewportWidth: innerWidth,
        boxes: Array.from(element.querySelectorAll('article')).map(card => {
          const bounds = card.getBoundingClientRect(); return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom }
        })
      }))
      if (width === 560) {
        expect(containerWidth).toBeLessThanOrEqual(459)
        for (let index = 1; index < boxes.length; index++) {
          expect(Math.abs(boxes[index].left - boxes[0].left)).toBeLessThanOrEqual(2)
          expect(boxes[index].top).toBeGreaterThanOrEqual(boxes[index - 1].bottom - 2)
        }
      } else {
        expect(Math.abs(boxes[0].top - boxes[1].top)).toBeLessThanOrEqual(2)
        expect(boxes[1].left).toBeGreaterThanOrEqual(boxes[0].right)
      }
      expect(boxes[0].left).toBeGreaterThanOrEqual(0)
      for (const box of boxes) expect(box.right).toBeLessThanOrEqual(viewportWidth)
      const path = info.outputPath(`final-deliverables-${appearance}-${width}.png`)
      await page.screenshot({ path, animations: 'disabled' }); await info.attach(`窄窗-${appearance}-${width}`, { path, contentType: 'image/png' })
    }
  })

  test('只有 MP4 时也有交付卡片，能播放、前后跳转、重开和下载发布原件', async ({}, info) => {
    test.skip(!await page.evaluate(() => MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42001f')),
      '当前 Electron 不支持合成夹具所需的 H.264 MP4 编码')
    const originalResult = result, name = names.mp4
    const clip = await recordStoryClip()
    expect(clip.length).toBeGreaterThan(100)
    await info.attach('发布的合成样片', { body: clip, contentType: 'video/mp4' })
    const clipReads = (): string[] => reads.filter(id => id === 'mp4')
    const card = row('mp4')
    const openPlayer = async (): Promise<Locator> => {
      await openAsset('mp4')
      await expect(preview()).toHaveAttribute('data-final-result-asset', 'mp4')
      const video = preview().getByLabel(`播放视频：${name}`, { exact: true })
      await expect(video).toBeVisible()
      await expect.poll(() => video.evaluate(element => {
        const player = element as HTMLVideoElement
        return { controls: player.controls, paused: player.paused, position: player.currentTime,
          width: player.videoWidth, height: player.videoHeight, finiteDuration: Number.isFinite(player.duration) && player.duration > 0.5 }
      })).toEqual({ controls: true, paused: true, position: 0, width: 64, height: 64, finiteDuration: true })
      return video
    }
    const play = async (video: Locator): Promise<void> => {
      await video.evaluate(element => (element as HTMLVideoElement).play())
      await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0.2)
    }
    try {
      publishOnlyVideo('mp4', clip)
      await page.reload()
      await expect(card.getByRole('button', { name: `预览 ${name}`, exact: true })).toBeEnabled()
      await expect(card).toContainText('MP4 ·')
      await expect(deliveries().locator('article')).toHaveCount(1)
      expect(clipReads()).toEqual([])

      const video = await openPlayer()
      await play(video)
      expectClipColor(await videoFrameAt(video, 0.25), 'red')
      expectClipColor(await videoFrameAt(video, 0.75), 'blue')
      expectClipColor(await videoFrameAt(video, 0.25), 'red')
      expect(clipReads()).toEqual(['mp4'])
      await closeWorkspace()
      await expect(page.getByLabel(`播放视频：${name}`, { exact: true })).toHaveCount(0)

      await app!.close(); app = undefined
      await launchDesktop()
      const navigation = page.getByRole('complementary', { name: '应用导航' })
      await navigation.getByRole('button', { name: '工作台', exact: true }).click()
      await navigation.getByRole('region', { name: '会话历史' }).getByRole('button', { name: title, exact: true }).click()
      const download = row('mp4').getByRole('button', { name: `下载 ${name}`, exact: true })
      await expect(download).toBeEnabled()
      expect(clipReads()).toEqual(['mp4'])
      const filesBefore = new Set(readdirSync(downloadDirectory))
      const savedNames = (): string[] => readdirSync(downloadDirectory).filter(file => !filesBefore.has(file) && !file.endsWith('.crdownload'))
      await download.click()
      await expect.poll(() => savedNames().map(file => {
        const bytes = readFileSync(join(downloadDirectory, file))
        return { size: bytes.length, sha256: hash(bytes) }
      })).toEqual([{ size: clip.length, sha256: hash(clip) }])
      expect(savedNames()[0]).toMatch(/\.mp4$/i)
      expect(clipReads()).toEqual(['mp4', 'mp4'])
      await expect(preview()).toHaveCount(0)

      const reopenedVideo = await openPlayer()
      await play(reopenedVideo)
      expectClipColor(await videoFrameAt(reopenedVideo, 0.75), 'blue')
    } finally { result = originalResult }
  })

  test('发布字节完整但视频无法解码时，提示原因且仍可下载原件', async () => {
    await closeWorkspace()
    await expect(preview()).toHaveCount(0)
    const originalResult = result, name = names.brokenMp4
    const bytes = Buffer.from('Valid published checksum; invalid MP4 container.')
    try {
      publishOnlyVideo('brokenMp4', bytes)
      await page.reload()
      await expect(row('brokenMp4').getByRole('button', { name: `预览 ${name}`, exact: true })).toBeEnabled()
      expect(reads.filter(id => id === 'brokenMp4')).toEqual([])
      await openAsset('brokenMp4')
      await expect(preview().getByRole('alert')).toContainText('文件可能损坏，或编码格式不受支持')
      await expect(preview().locator('video')).toHaveCount(0)
      const target = join(downloadDirectory, name)
      expect(existsSync(target)).toBe(false)
      await preview().getByRole('button', { name: `下载 ${name}`, exact: true }).click()
      await expect.poll(() => existsSync(target) ? readFileSync(target) : null).toEqual(bytes)
      expect(reads.filter(id => id === 'brokenMp4')).toEqual(['brokenMp4'])
    } finally { result = originalResult }
  })

  test('画布定位已发布的 MP4 和 WAV，按需预览，切换会话和重启后不串原件', async ({}, info) => {
    test.skip(!await page.evaluate(() => MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42001f')),
      '当前 Electron 不支持合成夹具所需的 H.264 MP4 编码')
    await closeWorkspace()
    const originalResult = result, clip = await recordStoryClip(), voice = wavClip()
    const [mp4, wav] = [mediaItem('canvasMp4', clip), mediaItem('canvasWav', voice)]
    const historyButton = (name: string): Locator => page.getByRole('region', { name: '会话历史' }).getByRole('button', { name, exact: true })
    const mediaNodes = (): Locator => canvasRegion(page).locator('[data-canvas-node="media"]')
    const mediaReads = (): string[] => reads.filter(id => id === mp4.assetId || id === wav.assetId)
    const findMedia = (name: string): Locator => canvasRegion(page).getByRole('group', { name, exact: true })
    const locate = async (id: 'canvasMp4' | 'canvasWav'): Promise<void> => {
      await row(id).getByRole('button', { name: `在画布中查看 ${names[id]}`, exact: true }).click()
      await activeCanvas(page)
    }
    const openFromCanvas = async (node: Locator, asset: FinalResultItem): Promise<Locator> => {
      await node.getByRole('button', { name: `预览 ${asset.name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: asset.name, exact: true })
      const preview = dialog.getByRole('region', { name: '交付物预览', exact: true })
      await expect(preview).toHaveAttribute('data-final-result-session', sessionId)
      await expect(preview).toHaveAttribute('data-final-result-run', run.runId)
      await expect(preview).toHaveAttribute('data-final-result-asset', asset.assetId)
      return dialog
    }
    const saveOriginal = async (dialog: Locator, asset: FinalResultItem): Promise<void> => {
      const target = join(downloadDirectory, asset.name)
      expect(existsSync(target)).toBe(false)
      await dialog.getByRole('button', { name: `下载 ${asset.name}`, exact: true }).click()
      await expect.poll(() => {
        if (!existsSync(target)) return null
        const bytes = readFileSync(target)
        return { size: bytes.length, sha256: hash(bytes) }
      }).toEqual({ size: asset.size, sha256: asset.sha256 })
    }
    try {
      result = { ...result, presentation: undefined, items: [mp4, wav, originalResult.items.find(item => item.id === 'pdf')!] }
      await page.reload()
      await showCanvas(page)
      await expect(mediaNodes()).toHaveCount(2)
      await expect(canvasRegion(page).locator('[data-canvas-edge]')).toHaveCount(0)
      await expect(canvasRegion(page).getByText(names.pdf, { exact: true })).toHaveCount(0)
      await expect(canvasRegion(page).locator('video, audio')).toHaveCount(0)
      expect(mediaReads()).toEqual([])
      const savedIds = await mediaNodes().evaluateAll(nodes => nodes.map(node => node.getAttribute('data-node-id')))
      expect(savedIds.every(Boolean)).toBe(true)
      expect(new Set(savedIds).size).toBe(2)

      await closeWorkspace()
      await locate('canvasWav')
      const voiceNode = findMedia(`音频：${wav.name}`)
      await expect(voiceNode).toHaveClass(/is-selected/)
      await expect(voiceNode).toContainText('WAV ·')
      expect(mediaReads()).toEqual([])
      await info.attach('画布媒体卡片', { body: await canvasRegion(page).screenshot(), contentType: 'image/png' })
      const audioDialog = await openFromCanvas(voiceNode, wav)
      const audio = audioDialog.getByLabel(`播放音频：${wav.name}`, { exact: true })
      await expect.poll(() => audio.evaluate(element => (element as HTMLAudioElement).duration)).toBeCloseTo(2, 1)
      await saveOriginal(audioDialog, wav)
      const playing = await audio.elementHandle()
      if (!playing) throw new Error('Audio player was not mounted')
      await playing.evaluate(element => (element as HTMLAudioElement).play())
      await expect.poll(() => playing.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(0.15)
      await audioDialog.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(audioDialog).toHaveCount(0)
      await expect.poll(() => playing.evaluate(element => {
        const player = element as HTMLAudioElement
        return player.paused && !player.ended
      })).toBe(true)
      await playing.dispose()
      expect(mediaReads()).toEqual([wav.assetId])

      await historyButton(otherSession.title).click()
      await expect(page.getByRole('heading', { name: otherSession.title, exact: true })).toBeVisible()
      await showCanvas(page)
      await expect(canvasRegion(page).getByText('这张画布还是空的', { exact: true })).toBeVisible()
      await expect(mediaNodes()).toHaveCount(0)
      expect(mediaReads()).toEqual([wav.assetId])

      await app!.close(); app = undefined
      await launchDesktop()
      await historyButton(title).click()
      await expect(row('canvasMp4')).toBeVisible()
      expect(mediaReads()).toEqual([wav.assetId])
      await locate('canvasMp4')
      const videoNode = findMedia(`视频：${mp4.name}`)
      await expect(videoNode).toHaveClass(/is-selected/)
      await expect(videoNode).toContainText('MP4 ·')
      await expect(mediaNodes()).toHaveCount(2)
      expect(await mediaNodes().evaluateAll(nodes => nodes.map(node => node.getAttribute('data-node-id')))).toEqual(savedIds)
      expect(mediaReads()).toEqual([wav.assetId])
      const videoDialog = await openFromCanvas(videoNode, mp4)
      const video = videoDialog.getByLabel(`播放视频：${mp4.name}`, { exact: true })
      await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBe(64)
      expectClipColor(await videoFrameAt(video, 0.25), 'red')
      expectClipColor(await videoFrameAt(video, 0.75), 'blue')
      await saveOriginal(videoDialog, mp4)
      expect(mediaReads()).toEqual([wav.assetId, mp4.assetId])
      await videoDialog.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(videoDialog).toHaveCount(0)

      await page.evaluate(() => localStorage.setItem('aether.work.view.v1', JSON.stringify({
        page: 'home', collapsed: false, workspace: true, tab: 'files', pane: 'workspace', ratio: 44
      })))
      await page.reload()
      const artifactsTab = page.getByRole('tab', { name: '成果', exact: true })
      const artifacts = page.getByRole('region', { name: '本会话成果', exact: true })
      const files = artifacts.getByRole('navigation', { name: '本轮交付物', exact: true })
      const voiceFile = files.getByRole('button', { name: wav.name, exact: true })
      const assertNoAutomaticPreview = async (): Promise<void> => {
        await expect(artifactsTab).toHaveAttribute('aria-selected', 'true')
        await expect(files.getByRole('button')).toHaveCount(3)
        await expect(files.locator('[aria-current]')).toHaveCount(0)
        await expect(artifacts.getByRole('status')).toHaveText('选择交付物以预览。')
        await expect(preview()).toHaveCount(0)
        expect(mediaReads()).toEqual([wav.assetId, mp4.assetId])
      }
      await assertNoAutomaticPreview()
      await showCanvas(page)
      await artifactsTab.click()
      await assertNoAutomaticPreview()
      await voiceFile.click()
      await expect(voiceFile).toHaveAttribute('aria-current', 'true')
      await expect(preview()).toHaveAttribute('data-final-result-asset', wav.assetId)
      await expect.poll(() => preview().getByLabel(`播放音频：${wav.name}`, { exact: true })
        .evaluate(element => (element as HTMLAudioElement).duration)).toBeCloseTo(2, 1)
      expect(mediaReads()).toEqual([wav.assetId, mp4.assetId, wav.assetId])
    } finally { result = originalResult }
  })

  test('同轮 28 张图只展示一张主图，缩略轨可滚到末图，办公交付仍保留', async ({}, info) => {
    await closeWorkspace()
    const count = 28, width = 192, height = 108
    const batch: FinalResultItem[] = Array.from({ length: count }, (_, index) => {
      const id = `gallery-${index + 1}`, name = `生成图-${index + 1}.png`
      const bytes = png(width, height, [index + 1, 132, 156, 255])
      const asset: Asset = { name, bytes, mimeType: 'image/png', kind: 'image' }
      assets.set(id, asset)
      return { id, assetId: id, name, kind: asset.kind, mimeType: asset.mimeType, path: `交付/${name}`,
        size: bytes.length, sha256: hash(bytes) }
    })
    result = { ...result, presentation: 'generated-image', items: [...batch, ...result.items.filter(item => item.kind === 'file')] }
    await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
    await page.reload()

    const delivery = deliveries(), main = delivery.locator('figure[data-final-result-kind="image"]')
    const rail = delivery.getByRole('group', { name: '批量图片缩略图', exact: true })
    const selected = rail.locator('button[aria-pressed="true"]')
    const first = batch[0], last = batch[count - 1]
    const lastThumb = rail.getByRole('button', { name: `查看第 ${count} 张：${last.name}`, exact: true })
    await expect(delivery.locator('article')).toHaveCount(officeIds.length)
    await expect(row('pdf').getByRole('button', { name: `预览 ${names.pdf}`, exact: true })).toBeEnabled()
    await expect(rail.getByRole('button')).toHaveCount(count)
    await expect(main).toHaveCount(1); await expect(main).toHaveAttribute('data-final-result-item', first.id)
    await expect(main.getByText(`1 / ${count}`, { exact: true })).toBeVisible()
    await expect(selected).toHaveCount(1)
    await expect(rail).toHaveCSS('flex-direction', 'column')
    await rail.scrollIntoViewIfNeeded()
    const remaining = (): Promise<number> => rail.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)
    const distance = await remaining()
    expect(distance).toBeGreaterThan(0)
    await expect(lastThumb).not.toBeInViewport()
    await rail.hover(); await page.mouse.wheel(0, distance)
    await expect.poll(remaining).toBeLessThanOrEqual(1)
    await expect(lastThumb).toBeInViewport({ ratio: 0.95 })
    await lastThumb.click()
    await expect(selected).toHaveCount(1); await expect(lastThumb).toHaveAttribute('aria-pressed', 'true')
    await expect(main).toHaveCount(1); await expect(main).toHaveAttribute('data-final-result-item', last.id)
    await expect(main.getByText(`${count} / ${count}`, { exact: true })).toBeVisible()
    await expect(main.getByText(`${width} × ${height}`, { exact: true })).toBeVisible()
    const screenshot = info.outputPath('final-delivery-large-gallery.png')
    await delivery.screenshot({ path: screenshot, animations: 'disabled' })
    await info.attach('28 张图片的交付图集', { path: screenshot, contentType: 'image/png' })

    await main.getByRole('button', { name: `查看原图：${last.name}`, exact: true }).click()
    const viewer = page.getByRole('dialog', { name: last.name, exact: true })
    const original = viewer.locator('.image-editor__surface > img')
    await expect(original).toBeVisible()
    await expect.poll(() => original.evaluate(element => {
      if (!(element instanceof HTMLImageElement) || !element.complete || !element.naturalWidth) return null
      const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(element, 0, 0, 1, 1)
      return { size: [element.naturalWidth, element.naturalHeight], rgba: [...ctx.getImageData(0, 0, 1, 1).data] }
    })).toEqual({ size: [width, height], rgba: [count, 132, 156, 255] })
    expect(reads).toContain(last.assetId)
    await page.keyboard.press('Escape'); await expect(viewer).toHaveCount(0)
  })
})
