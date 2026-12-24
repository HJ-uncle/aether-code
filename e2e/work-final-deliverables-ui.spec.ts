/** Real Electron: Office/PDF and MP4 cards, video playback and seeking, byte-exact downloads, and a large image gallery.
 * Other incidental files remain in the immutable manifest without becoming delivery cards. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import pptxgen from 'pptxgenjs'
import mdiIcons from '@iconify-json/mdi/icons.json'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import type { RootRun } from '../src/shared/root-run'
import type { FinalResult, FinalResultItem } from '../src/shared/final-result'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import type { MediaJobRecord } from '../src/renderer/src/core/engine/media'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { checkDisplayHistory } from '../src/renderer/src/core/engine/display-history'
import { canvasStorageKey } from '../src/renderer/src/features/canvas/canvas-board'
import { activeCanvas, board as canvasRegion, canvasLayout, compareLayout, nodeId, showCanvas, viewport as canvasViewport } from './fixtures/work-ai-canvas'
import { recordVideoClip, VIDEO_CLIP_MIME } from './fixtures/video-clip'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp')
const token = 'disposable-final-delivery-token', sessionId = 'work-final-delivery-ui', modelId = 'final-delivery-fixture'
const title = '最终交付附件列表', now = Date.now() - 10_000
const names = { tiny: '透明像素.png', landscape: '横向设计稿.png', portrait: '竖向长图.png', broken: '损坏图片.png',
  xlsx: '项目明细.xlsx', docx: '项目说明.docx', pptx: '项目汇报.pptx', pdf: '交付摘要.pdf', mp4: '分镜样片', brokenMp4: '损坏的分镜.mp4',
  canvasMp4: '最终镜头.mp4', canvasWav: '分镜旁白.wav', alternateWav: '第二段旁白.wav',
  retryMp4: '重试镜头.mp4', retryWav: '重试旁白.wav', chatMp4: '普通对话镜头.mp4', chatWav: '普通对话旁白.wav' }
const otherSession = { sessionId: 'work-media-neighbor', title: '另一个会话', lastAt: now - 1000, messageCount: 1 }
const officeIds = ['xlsx', 'docx', 'pptx', 'pdf'] as const
const nonOfficeIds = ['tiny', 'landscape', 'portrait', 'broken'] as const
type AssetId = keyof typeof names
type Asset = { name: string; bytes: Buffer; mimeType: string; kind: 'file' | 'image' }
const assets = new Map<string, Asset>()
const errors: string[] = [], reads: string[] = [], thumbnailReads: string[] = [], mutations: string[] = [], displayReads: string[] = []
const audioJobId = 'published-audio-detail', audioPrompt = '用温和、清晰的语气朗读分镜旁白。'
const jobReads: string[] = []
let waitForAudioBytes: Promise<void> | undefined, waitForAudioJob: Promise<void> | undefined
const temporarilyUnavailable = new Set<string>()
const temporarilyUnavailableThumbnails = new Set<string>()
const mediaRetryGates = new Map<string, Promise<void>>()
const streamedMedia = new Map<string, { bytes: Buffer; mimeType: string; ready: Promise<void>; requested: boolean; rangeRequested: boolean }>()
const thumbnailCache = new Map<string, { bytes: Buffer; mimeType: string; width: number; height: number; thumbWidth: number; thumbHeight: number }>()

async function buildFixtureThumbnail(assetId: string, asset: Asset): Promise<{ bytes: Buffer; mimeType: string; width: number; height: number; thumbWidth: number; thumbHeight: number }> {
  const cached = thumbnailCache.get(assetId)
  if (cached) return cached
  const image = await loadImage(asset.bytes)
  const width = image.width, height = image.height
  const scale = Math.min(1, 512 / Math.max(width, height))
  const thumbWidth = Math.max(1, Math.round(width * scale))
  const thumbHeight = Math.max(1, Math.round(height * scale))
  const canvas = createCanvas(thumbWidth, thumbHeight)
  canvas.getContext('2d').drawImage(image, 0, 0, thumbWidth, thumbHeight)
  const encoded = await canvas.encode('webp', 82)
  canvas.width = 1; canvas.height = 1
  const built = { bytes: encoded, mimeType: 'image/webp', width, height, thumbWidth, thumbHeight }
  thumbnailCache.set(assetId, built)
  return built
}
const run: RootRun = { schemaVersion: 1, runId: 'final-delivery-run', sessionId, turnId: 'final-delivery-turn',
  userMessageId: 'final-delivery-user', assistantMessageId: 'final-delivery-answer', seq: 1, version: 2,
  status: 'succeeded', modelId, pending: [], workspacePaths: [], createdAt: now, updatedAt: now + 100, finishedAt: now + 100 }
let result: FinalResult, app: ElectronApplication | undefined, page: Page, fixture = '', downloadDirectory = '', canvasKey = ''
// This test-local tail can exercise ordinary-chat tools without changing the
// delivery history shared by the rest of this serial suite.
let mediaHistoryTail: EngineHistoryRow[] = [], liveMediaHistory = false
let canvasRuns: RootRun[] = [], canvasHistory: EngineHistoryRow[] = [], recoveredCanvasResult: FinalResult | undefined
let waitForCanvasPublicationRecovery: Promise<void> | undefined
const canvasAssetOwners = new Map<string, string>()
const openStreams = new Set<ServerResponse>()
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
    ...(recoveredCanvasResult ? canvasHistory : []),
    { id: run.userMessageId, role: 'user', content: title, createdAt: now, conversationId: run.turnId, metadata: { rootRunId: run.runId } },
    ...mediaHistoryTail,
    ...(recoveredCanvasResult ? [] : canvasHistory),
    { id: run.assistantMessageId, role: 'assistant', content: result.text, createdAt: now + 1000,
      conversationId: run.turnId, metadata: { rootRunId: run.runId, turnId: run.turnId,
        ...(liveMediaHistory && result.incremental === 'generated-media' ? {} : { finalResult: result }) } }
  ]
}
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  const streamId = /^\/api\/v1\/media\/assets\/([^/]+)\/stream$/.exec(path)?.[1]
  const stream = streamId ? streamedMedia.get(streamId) : undefined
  if (stream && (request.method === 'GET' || request.method === 'HEAD')) {
    if (id !== sessionId) throw new Error('Foreign media stream')
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    stream.requested = true
    stream.rangeRequested ||= Boolean(range)
    await stream.ready
    if (response.destroyed) return
    const start = range ? Number(range[1]) : 0
    const end = Math.min(range?.[2] ? Number(range[2]) : stream.bytes.length - 1, stream.bytes.length - 1)
    if (start > end) {
      response.writeHead(416, { 'content-range': `bytes */${stream.bytes.length}` }).end(); return
    }
    const bytes = stream.bytes.subarray(start, end + 1)
    response.writeHead(range ? 206 : 200, { 'content-type': stream.mimeType, 'content-length': bytes.length, 'accept-ranges': 'bytes',
      ...(range ? { 'content-range': `bytes ${start}-${end}/${stream.bytes.length}` } : {}) })
      .end(request.method === 'HEAD' ? undefined : bytes)
    return
  }
  if (request.method !== 'GET' && !['/api/v1/workspace/bind', '/api/v1/chat/admission/receipt'].includes(path)) {
    mutations.push(`${request.method} ${path}`); throw new Error(`Preview must not mutate ${path}`)
  }
  if (path === '/api/v1/conversation/result-asset/thumbnail') {
    const assetId = url.searchParams.get('assetId') ?? '', asset = assets.get(assetId)
    if (!asset || id !== sessionId || url.searchParams.get('runId') !== (canvasAssetOwners.get(assetId) ?? run.runId)) throw new Error('Foreign or unknown result thumbnail')
    thumbnailReads.push(assetId)
    if (temporarilyUnavailableThumbnails.has(assetId)) {
      response.writeHead(503).end(JSON.stringify({ code: 50300, message: '测试：缩略图暂时无法读取', data: null }))
      return
    }
    try {
      const thumb = await buildFixtureThumbnail(assetId, asset)
      response.writeHead(200, {
        'content-type': thumb.mimeType,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'x-image-width': String(thumb.width),
        'x-image-height': String(thumb.height),
        'x-thumb-width': String(thumb.thumbWidth),
        'x-thumb-height': String(thumb.thumbHeight)
      }).end(thumb.bytes)
    } catch {
      response.writeHead(422).end(JSON.stringify({ code: 42200, message: '图片缩略图无法解码', data: null }))
    }
    return
  }
  if (path === '/api/v1/conversation/result-asset') {
    const assetId = url.searchParams.get('assetId') ?? '', asset = assets.get(assetId)
    if (!asset || id !== sessionId || url.searchParams.get('runId') !== (canvasAssetOwners.get(assetId) ?? run.runId)) throw new Error('Foreign or unknown result asset')
    reads.push(assetId)
    if (assetId === 'canvasWav') await waitForAudioBytes
    if (temporarilyUnavailable.has(assetId)) {
      response.writeHead(503).end(JSON.stringify({ code: 503, message: '测试：媒体原件暂时无法读取', data: null }))
      return
    }
    const gate = mediaRetryGates.get(assetId)
    if (gate) await gate
    response.end(envelope({ content: asset.bytes.toString('base64'), isBinary: true, encoding: 'base64', totalSize: asset.bytes.length,
      mimeType: asset.mimeType, tooLarge: false, truncated: false })); return
  }
  if (path === `/api/v1/media/jobs/${audioJobId}`) {
    if (id !== sessionId) throw new Error('Foreign media job detail')
    jobReads.push(id)
    await waitForAudioJob
    const job: MediaJobRecord = {
      jobId: audioJobId, sessionId, tenantId: 'final-delivery', kind: 'audio', operation: 'text-to-speech',
      status: 'succeeded', idempotencyKey: 'delivery-audio', requestDigest: 'delivery-audio-snapshot',
      createdAt: now, updatedAt: now + 100, finishedAt: now + 100,
      snapshot: { modelRecordId: modelId, modelId: 'fixture-voice', provider: 'fixture', modelUpdatedAt: now,
        baseUrl: 'http://127.0.0.1', protocol: 'fixture', operation: 'text-to-speech', prompt: audioPrompt,
        params: { language_code: 'zh' }, inputs: [] }
    }
    response.end(envelope(job)); return
  }
  if (path === '/api/v1/workspace/file/content') throw new Error('Published assets must not read mutable workspace files')
  const rows = history(id), matching = id === sessionId ? run : null
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user'), anchor = url.searchParams.get('anchorMessageId')
    const turns = users.map(row => ({ userMessageId: row.id!, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt }))
    // The snapshot keeps the visible tail; the canvas explicitly recovers the
    // omitted publication body instead of refreshing that already-loaded tail.
    const recovering = Boolean(recoveredCanvasResult && anchor)
    displayReads.push(`${anchor ?? 'tail'}:${users.map(user => user.id).join(',')}`)
    const start = anchor ? users.findIndex(row => row.id === anchor) : Math.max(0, turns.length - 10)
    const loadedTurnIds = turns.slice(start, start + 10).map(turn => turn.userMessageId), loaded = new Set(loadedTurnIds)
    const loadedConversations = new Set(turns.filter(turn => loaded.has(turn.userMessageId)).map(turn => turn.conversationId))
    const pageRows = rows.filter(row => row.role === 'user' ? loaded.has(row.id!) : loadedConversations.has(row.conversationId))
    if (anchor && start < 0) { response.writeHead(404).end(envelope({ code: 40400, message: '历史轮次不存在' })); return }
    if (recovering) await waitForCanvasPublicationRecovery
    const payload = { schemaVersion: 1 as const, grouping: 'root' as const, turns, messages: pageRows.filter(row => !loaded.size || row.role !== 'user' || loaded.has(row.id!)),
      loadedTurnIds, revision: 'final-delivery-history', mutationRevision: 'stable', backend: 'jsonl' as const, completeness: 'complete' as const }
    try { checkDisplayHistory(payload, anchor ?? undefined, 10) } catch (error) {
      throw new Error(`Fixture display payload rejected: ${JSON.stringify({ anchor, start, reason: error instanceof Error ? error.message : String(error), loadedTurnIds, messages: payload.messages })}`, { cause: error })
    }
    response.end(envelope(payload)); return
  }
  if (path === '/api/v1/chat/stream') {
    if (liveMediaHistory && id === sessionId) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.flushHeaders(); openStreams.add(response); response.once('close', () => openStreams.delete(response)); return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return
  }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'f'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'final-delivery-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '交付测试模型', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id,
      source: liveMediaHistory && id === sessionId ? 'live' : 'persisted',
      eventId: liveMediaHistory && id === sessionId ? 'media-live:1' : null,
      finished: !(liveMediaHistory && id === sessionId), history: rows, projection: [], run: matching,
      runs: id === sessionId ? [...canvasRuns, ...(matching ? [matching] : [])] : [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: liveMediaHistory && id === sessionId, finished: !(liveMediaHistory && id === sessionId), run: matching,
      lastEventId: liveMediaHistory && id === sessionId ? 'media-live:1' : null }
    : path === '/api/v1/chat/runs' ? { runs: id === sessionId ? [...canvasRuns, ...(matching ? [matching] : [])] : [] }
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

function wavClip(frequency = 440): Buffer {
  const sampleRate = 8000
  const bytes = Buffer.alloc(44 + 2 * sampleRate * 2)
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  for (let i = 0; i < sampleRate * 2; i++)
    bytes.writeInt16LE(Math.round(5000 * Math.sin(2 * Math.PI * frequency * i / sampleRate)), 44 + 2 * i)
  return bytes
}

function mediaItem(id: 'mp4' | 'brokenMp4' | 'canvasMp4' | 'canvasWav' | 'alternateWav' | 'retryMp4' | 'retryWav' | 'chatMp4' | 'chatWav', bytes: Buffer): FinalResultItem {
  const audio = id === 'canvasWav' || id === 'alternateWav' || id === 'retryWav' || id === 'chatWav'
  const name = names[id], mimeType = audio ? 'audio/x-wav' : 'video/mp4', kind = 'file'
  assets.set(id, { name, bytes, mimeType, kind })
  return { id, assetId: id, name, kind, mimeType,
    path: `交付/${id}.${audio ? 'bin' : 'mp4'}`, size: bytes.length, sha256: hash(bytes) }
}

async function dragPlayback(page: Page, slider: Locator, player: Locator, from: number, to: number): Promise<void> {
  await expect(slider).toBeEnabled()
  const box = await slider.boundingBox()
  if (!box) throw new Error('The inline scrubber is not visible')
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width * from, y)
  await page.mouse.down()
  try {
    await page.mouse.move(box.x + box.width * to, y, { steps: 8 })
  } finally { await page.mouse.up() }
  await expect.poll(() => player.evaluate((el: HTMLMediaElement, target) => el.seeking ? 1 : Math.abs(el.currentTime / el.duration - target), to))
    .toBeLessThan(0.08)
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
    canvasKey = canvasStorageKey(engineStorageKey({ mode: 'remote', baseUrl: origin }), sessionId)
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
    const clip = await recordVideoClip(page)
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

  test('普通对话音视频工具从生成占位逐件原位发布，失败视频自动移除、停止音频保留且重载不复活占位', async () => {
    await closeWorkspace()
    const originalResult = result, originalRunStatus = run.status
    const video = { ...mediaItem('chatMp4', Buffer.from('Synthetic video bytes; playback is not required.')), toolCallId: 'video-call' }
    const audio = { ...mediaItem('chatWav', wavClip()), toolCallId: 'audio-call' }
    const identity = { rootRunId: run.runId, turnId: run.turnId }
    const toolRows = (videoReceipt: EngineHistoryRow, audioReceipt: EngineHistoryRow): EngineHistoryRow[] => [
      { id: 'chat-video-call-row', role: 'assistant', content: '', createdAt: now + 200, conversationId: run.turnId,
        metadata: { ...identity, status: 'running' }, toolCall: { id: 'video-call', name: 'generate_video', args: { prompt: '一段普通对话视频' } } },
      videoReceipt,
      { id: 'chat-audio-call-row', role: 'assistant', content: '', createdAt: now + 400, conversationId: run.turnId,
        metadata: { ...identity, status: 'running' }, toolCall: { id: 'audio-call', name: 'generate_audio', args: { text: '一段普通对话旁白' } } },
      audioReceipt
    ]
    const running = (id: string, createdAt: number): EngineHistoryRow => ({ id: `${id}-running`, role: 'tool', toolCallId: id,
      content: '', createdAt, conversationId: run.turnId, metadata: { ...identity, status: 'running' } })
    const done = (id: string, createdAt: number): EngineHistoryRow => ({ id: `${id}-done`, role: 'tool', toolCallId: id,
      content: '生成完成', createdAt, conversationId: run.turnId, success: true, metadata: identity })
    const canvas = canvasRegion(page)
    const node = (id: string): Locator => canvas.locator(`[data-node-id=${JSON.stringify(`media-frame:${run.runId}:${id}`)}]`)
    const placement = async (id: string): Promise<{ id: string; x: string | null; y: string | null }> => {
      const card = node(id)
      await expect(card).toBeVisible()
      return { id: (await nodeId(card)), x: await card.evaluate(el => el.style.left), y: await card.evaluate(el => el.style.top) }
    }
    const readsFor = (item: FinalResultItem): string[] => reads.filter(id => id === item.assetId)
    const waitForChat = async (): Promise<void> => {
      await expect(page.getByRole('article', { name: 'AI 回复', exact: true }).last()).toContainText(result.text)
    }
    const reloadCanvas = async (): Promise<void> => { await page.reload(); await waitForChat(); await showCanvas(page) }
    const refreshCanvas = async (): Promise<void> => {
      await page.getByRole('region', { name: '会话历史' }).getByRole('button', { name: otherSession.title, exact: true }).click()
      await page.getByRole('region', { name: '会话历史' }).getByRole('button', { name: title, exact: true }).click()
      await waitForChat()
      await showCanvas(page)
    }
    try {
      run.status = 'running'
      liveMediaHistory = true
      mediaHistoryTail = toolRows(running('video-call', now + 300), running('audio-call', now + 500))
      result = { ...originalResult, presentation: undefined, items: [] }
      await reloadCanvas()
      const videoPlaceholder = canvas.getByRole('group', { name: '视频：正在生成', exact: true })
      const audioPlaceholder = canvas.getByRole('group', { name: '音频：正在生成', exact: true })
      await expect(videoPlaceholder).toHaveAttribute('data-media-tool-id', 'video-call')
      await expect(videoPlaceholder).toHaveAttribute('data-media-status', 'running')
      await expect(audioPlaceholder).toHaveAttribute('data-media-tool-id', 'audio-call')
      await expect(audioPlaceholder).toHaveAttribute('data-media-status', 'running')
      await expect(canvas.locator('[data-canvas-node="media-frame"]')).toHaveCount(2)
      await expect(videoPlaceholder).not.toContainText('%')
      await expect(audioPlaceholder).not.toContainText('%')
      const videoPlacement = await placement('video-call'), audioPlacement = await placement('audio-call')
      expect(readsFor(video)).toEqual([]); expect(readsFor(audio)).toEqual([])

      await videoPlaceholder.focus()
      await expect(videoPlaceholder).toHaveClass(/is-selected/)
      result = { ...result, items: [video] }
      await refreshCanvas()
      const publishedVideo = canvas.getByRole('group', { name: `视频：${video.name}`, exact: true })
      await expect(publishedVideo).toHaveAttribute('data-canvas-node', 'media')
      await expect(publishedVideo).toHaveClass(/is-selected/)
      await expect(publishedVideo.getByRole('button', { name: `预览 ${video.name}`, exact: true })).toBeEnabled()
      await expect(audioPlaceholder).toHaveAttribute('data-media-status', 'running')
      await expect(canvas.locator('[data-canvas-node="media-frame"]')).toHaveCount(1)
      expect(await placement('video-call')).toEqual(videoPlacement)
      expect(readsFor(video)).toEqual([video.assetId]); expect(readsFor(audio)).toEqual([])

      result = { ...result, items: [video, audio] }
      await refreshCanvas()
      const publishedAudio = canvas.getByRole('group', { name: `音频：${audio.name}`, exact: true })
      const player = canvas.getByLabel(`画布音频：${audio.name}`, { exact: true })
      await expect(publishedAudio).toHaveAttribute('data-canvas-node', 'media')
      await expect(player).toBeAttached()
      await expect.poll(() => player.evaluate(el => (el as HTMLAudioElement).duration)).toBeCloseTo(2, 1)
      await expect(canvas.locator('[data-canvas-node="media-frame"]')).toHaveCount(0)
      expect(await placement('video-call')).toEqual(videoPlacement)
      expect(await placement('audio-call')).toEqual(audioPlacement)
      expect(readsFor(audio)).toEqual([audio.assetId])

      mediaHistoryTail = toolRows(
        { id: 'video-call-failed', role: 'tool', toolCallId: 'video-call', content: '测试：视频生成失败',
          createdAt: now + 600, conversationId: run.turnId, error: '测试：视频生成失败', metadata: { ...identity, status: 'failed' } },
        { id: 'audio-call-cancelled', role: 'tool', toolCallId: 'audio-call', content: '测试：用户停止音频生成',
          createdAt: now + 700, conversationId: run.turnId, metadata: { ...identity, status: 'cancelled' } }
      )
      result = { ...result, items: [] }
      await refreshCanvas()
      const failed = canvas.getByRole('group', { name: '视频：未能生成', exact: true })
      const stopped = canvas.getByRole('group', { name: '音频：已停止', exact: true })
      await expect(stopped).toHaveAttribute('data-media-status', 'cancelled')
      await expect(failed).toHaveCount(0)
      await expect(canvas.locator('[data-canvas-node="media"]')).toHaveCount(0)
      expect(await nodeId(stopped)).toBe(audioPlacement.id)

      mediaHistoryTail = toolRows(done('video-call', now + 800), done('audio-call', now + 900))
      result = { ...result, items: [video, audio] }
      run.status = originalRunStatus
      liveMediaHistory = false
      for (const stream of openStreams) stream.end()
      await reloadCanvas()
      await expect(canvas.locator('[data-canvas-node="media-frame"]')).toHaveCount(0)
      await expect(canvas.getByRole('group', { name: `视频：${video.name}`, exact: true })).toBeVisible()
      await expect(canvas.getByRole('group', { name: `音频：${audio.name}`, exact: true })).toBeVisible()
      await expect(canvas.getByLabel(`画布音频：${audio.name}`, { exact: true })).toBeAttached()
      await expect(publishedAudio.getByRole('button', { name: `播放音频：${audio.name}`, exact: true })).toBeVisible()
      expect(await nodeId(publishedVideo)).not.toBe(videoPlacement.id)
      expect(await nodeId(publishedAudio)).toBe(audioPlacement.id)
      await expect(publishedVideo).toHaveAttribute('data-canvas-node', 'media')
      await expect(publishedAudio).toHaveAttribute('data-canvas-node', 'media')
    } finally {
      mediaHistoryTail = []
      liveMediaHistory = false
      for (const stream of openStreams) stream.end()
      result = originalResult
      run.status = originalRunStatus
      await page.reload()
      await expect(deliveries()).toBeVisible()
      await expect(canvas.locator('[data-media-kind]')).toHaveCount(0)
      assets.delete(video.assetId); assets.delete(audio.assetId)
    }
  })

  test('画布展示已发布的 MP4 和 WAV，支持画布内直接播放、详情查看、弹窗另存，切换会话和重启后不串原件', async ({}, info) => {
    test.skip(!await page.evaluate(() => MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42001f')),
      '当前 Electron 不支持合成夹具所需的 H.264 MP4 编码')
    await closeWorkspace()
    const originalResult = result, clip = await recordVideoClip(page), voice = wavClip()
    const mp4 = mediaItem('canvasMp4', clip)
    const wav = { ...mediaItem('canvasWav', voice), mediaJobId: audioJobId }
    const secondWav = mediaItem('alternateWav', wavClip(660))
    const mediaAssetIds = new Set([mp4.assetId, wav.assetId, secondWav.assetId])
    const historyButton = (name: string): Locator => page.getByRole('region', { name: '会话历史' }).getByRole('button', { name, exact: true })
    const mediaNodes = (): Locator => canvasRegion(page).locator('[data-canvas-node="media"]')
    const mediaReads = (): string[] => reads.filter(id => mediaAssetIds.has(id))
    const findMedia = (name: string): Locator => canvasRegion(page).getByRole('group', { name, exact: true })
    const isPaused = (player: Locator): Promise<boolean> => player.evaluate(el => (el as HTMLMediaElement).paused)
    const seconds = (player: Locator): Promise<number> => player.evaluate(el => (el as HTMLMediaElement).currentTime)
    let releaseBytes = (): void => undefined, releaseJob = (): void => undefined
    waitForAudioBytes = new Promise<void>(resolve => { releaseBytes = resolve })
    waitForAudioJob = new Promise<void>(resolve => { releaseJob = resolve })
    const locate = async (id: 'canvasMp4' | 'canvasWav'): Promise<void> => {
      await row(id).getByRole('button', { name: `在画布中查看 ${names[id]}`, exact: true }).click()
      await activeCanvas(page)
    }
    const openFromCanvas = async (node: Locator, asset: FinalResultItem): Promise<Locator> => {
      await node.hover()
      await node.getByRole('button', { name: `预览 ${asset.name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: asset.name, exact: true })
      const preview = dialog.getByRole('region', { name: '交付物预览', exact: true })
      await expect(preview).toHaveAttribute('data-final-result-session', sessionId)
      await expect(preview).toHaveAttribute('data-final-result-run', run.runId)
      await expect(preview).toHaveAttribute('data-final-result-asset', asset.assetId)
      return dialog
    }
    const saveOriginal = async (dialog: Locator, asset: FinalResultItem, action = '下载'): Promise<void> => {
      const target = join(downloadDirectory, asset.name)
      expect(existsSync(target)).toBe(false)
      await dialog.getByRole('button', { name: `${action} ${asset.name}`, exact: true }).click()
      await expect.poll(() => {
        if (!existsSync(target)) return null
        const bytes = readFileSync(target)
        return { size: bytes.length, sha256: hash(bytes) }
      }).toEqual({ size: asset.size, sha256: asset.sha256 })
    }
    try {
      result = { ...result, presentation: undefined, items: [mp4, wav, secondWav, originalResult.items.find(item => item.id === 'pdf')!] }
      await page.reload()
      await showCanvas(page)
      const canvas = canvasRegion(page)
      const fit = canvas.getByRole('button', { name: '适应全部', exact: true })
      await expect(mediaNodes()).toHaveCount(3)
      await expect(canvas.locator('[data-canvas-edge]')).toHaveCount(0)
      await expect(canvas.getByText(names.pdf, { exact: true })).toHaveCount(0)
      const nodeIds = (): Promise<Array<string | null>> => mediaNodes().evaluateAll(nodes => nodes.map(node => node.getAttribute('data-node-id')).sort())
      const savedIds = await nodeIds()
      expect(savedIds.every(Boolean)).toBe(true)
      expect(new Set(savedIds).size).toBe(3)

      await closeWorkspace()
      await locate('canvasWav')
      await fit.click()
      const voiceNode = findMedia(`音频：${wav.name}`), otherVoiceNode = findMedia(`音频：${secondWav.name}`)
      const videoCard = findMedia(`视频：${mp4.name}`)
      const inlineVideo = canvas.getByLabel(`画布视频：${mp4.name}`, { exact: true })
      const inlineAudio = canvas.getByLabel(`画布音频：${wav.name}`, { exact: true })
      const secondAudio = canvas.getByLabel(`画布音频：${secondWav.name}`, { exact: true })
      const audioInspector = canvas.getByRole('region', { name: '音频提示词与详情', exact: true })
      const mainPlay = voiceNode.getByRole('button', { name: `播放音频：${wav.name}`, exact: true })
      const mainPause = voiceNode.getByRole('button', { name: `暂停音频：${wav.name}`, exact: true })
      const audioSlider = voiceNode.getByRole('slider', { name: `调整音频进度：${wav.name}`, exact: true })
      const videoSlider = videoCard.getByRole('slider', { name: `调整视频进度：${mp4.name}`, exact: true })
      await expect(voiceNode).toHaveClass(/is-selected/)
      await expect(voiceNode).toContainText('WAV ·')
      await expect(audioInspector.getByRole('status')).toHaveText('读取详情…')
      await expect(audioSlider).toBeDisabled()
      await expect(inlineAudio).toHaveCount(0)
      expect(jobReads).toEqual([sessionId])

      await mainPlay.click()
      await otherVoiceNode.getByRole('button', { name: `播放音频：${secondWav.name}`, exact: true }).click()
      await expect.poll(() => isPaused(secondAudio)).toBe(false)
      await expect(otherVoiceNode).toHaveClass(/is-selected/)
      releaseBytes(); releaseJob()
      await expect.poll(() => inlineAudio.evaluate(el => (el as HTMLAudioElement).duration)).toBeCloseTo(2, 1)
      await expect.poll(() => isPaused(inlineAudio)).toBe(true)
      expect(await seconds(inlineAudio)).toBe(0)
      await expect(canvas.getByText(audioPrompt, { exact: true })).toHaveCount(0)

      await voiceNode.locator('.audio-player__name').click()
      await expect(audioInspector).toContainText(audioPrompt)
      const detail = (label: string) => audioInspector.locator(`dt:text-is(${JSON.stringify(label)}) + dd`)
      await expect(detail('文件名')).toHaveText(wav.name)
      await expect(detail('格式')).toHaveText('WAV')
      await expect(detail('使用模型')).toHaveText('交付测试模型')
      await expect(detail('使用模型').locator('[title]')).toHaveAttribute('title', '模型 ID：fixture-voice')
      await expect(detail('任务类型')).toHaveText('文本配音')
      await expect(detail('生成参数')).toHaveText('语言：zh')
      expect(jobReads).toEqual([sessionId])
      await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true, value: async (text: string) => { document.documentElement.dataset.copiedPrompt = text }
      }))
      try {
        const copy = audioInspector.getByRole('button', { name: '复制提示词', exact: true })
        await copy.click()
        await expect(copy).toHaveAttribute('title', '已复制')
        await expect(page.locator('html')).toHaveAttribute('data-copied-prompt', audioPrompt)
      } finally {
        await page.evaluate(() => { Reflect.deleteProperty(navigator.clipboard, 'writeText'); delete document.documentElement.dataset.copiedPrompt })
      }
      await info.attach('画布媒体卡片', { body: await canvas.screenshot(), contentType: 'image/png' })

      await mainPlay.click()
      await expect.poll(() => seconds(inlineAudio)).toBeGreaterThan(0.10)
      await expect.poll(() => isPaused(secondAudio)).toBe(true)
      await mainPause.click()
      await expect.poll(() => isPaused(inlineAudio)).toBe(true)
      await dragPlayback(page, audioSlider, inlineAudio, 0.22, 0.68)
      await audioSlider.press('End')
      await expect.poll(() => seconds(inlineAudio)).toBeCloseTo(2, 1)
      await audioSlider.press('Home')
      await expect.poll(() => seconds(inlineAudio)).toBeCloseTo(0, 1)
      await audioSlider.press('Escape')
      await expect(audioInspector).toHaveCount(0)
      await expect(canvasViewport(page)).toBeFocused()

      await videoCard.hover()
      await expect.poll(() => inlineVideo.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBe(64)
      await dragPlayback(page, videoSlider, inlineVideo, 0.75, 0.22)
      await videoSlider.press('Home')
      await expect.poll(() => seconds(inlineVideo)).toBeCloseTo(0, 1)
      await videoCard.getByRole('button', { name: `静音：${mp4.name}`, exact: true }).click()
      await expect.poll(() => inlineVideo.evaluate(el => (el as HTMLVideoElement).muted)).toBe(true)
      await videoCard.getByRole('button', { name: `取消静音：${mp4.name}`, exact: true }).click()
      await expect.poll(() => inlineVideo.evaluate(el => (el as HTMLVideoElement).muted)).toBe(false)
      const videoPlay = videoCard.getByRole('button', { name: `播放视频：${mp4.name}`, exact: true })
      const videoPause = videoCard.getByRole('button', { name: `暂停视频：${mp4.name}`, exact: true })
      await videoPlay.click()
      await expect.poll(() => isPaused(inlineVideo)).toBe(false)
      await videoPause.click()
      await expect.poll(() => isPaused(inlineVideo)).toBe(true)
      await mainPlay.click()
      await expect.poll(() => isPaused(inlineAudio)).toBe(false)
      await videoCard.hover()
      await videoPlay.click()
      await expect.poll(() => isPaused(inlineVideo)).toBe(false)
      await expect.poll(() => isPaused(inlineAudio)).toBe(true)
      await mainPlay.click()
      await expect.poll(() => isPaused(inlineAudio)).toBe(false)
      await expect.poll(() => isPaused(inlineVideo)).toBe(true)
      const removed = await inlineAudio.elementHandle()
      if (!removed) throw Error('Missing inline narration player')
      await voiceNode.getByRole('button', { name: '从画布移除', exact: true }).click()
      await expect(mediaNodes()).toHaveCount(2)
      await expect.poll(() => removed.evaluate(el => ({ attached: el.isConnected, paused: (el as HTMLAudioElement).paused })))
        .toEqual({ attached: false, paused: true })
      await removed.dispose()
      await canvas.getByRole('button', { name: '撤销移除', exact: true }).click()
      await expect(mediaNodes()).toHaveCount(3)
      expect(await nodeIds()).toEqual(savedIds)
      await voiceNode.locator('.audio-player__name').click()
      await expect.poll(() => isPaused(inlineAudio)).toBe(true)
      await mainPlay.click()
      await expect.poll(() => isPaused(inlineAudio)).toBe(false)
      const audioDialog = await openFromCanvas(voiceNode, wav)
      await expect.poll(() => isPaused(inlineAudio)).toBe(true)
      await expect(audioDialog.getByText(wav.name, { exact: true })).toHaveCount(1)
      const audio = audioDialog.locator('.audio-player audio')
      await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.duration)).toBeCloseTo(2, 1)
      expect(await audio.evaluate((element: HTMLAudioElement) => element.controls)).toBe(false)
      await info.attach('画布共享音频预览', { body: await audioDialog.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
      await saveOriginal(audioDialog, wav, '另存')
      const dialogSlider = audioDialog.getByRole('slider', { name: `调整音频进度：${wav.name}`, exact: true })
      await dragPlayback(page, dialogSlider, audio, 0.15, 0.55)
      await dialogSlider.press('Home')
      await expect.poll(() => seconds(audio)).toBeLessThan(0.03)
      const playing = await audio.elementHandle()
      if (!playing) throw new Error('Audio player was not mounted')
      await audioDialog.getByRole('button', { name: `播放音频：${wav.name}`, exact: true }).click()
      await expect.poll(() => playing.evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0.15)
      await audioDialog.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(audioDialog).toHaveCount(0)
      await expect.poll(() => playing.evaluate(element => {
        const player = element as HTMLAudioElement
        return player.paused && !player.ended
      })).toBe(true)
      await playing.dispose()

      await mainPlay.click()
      await expect.poll(() => isPaused(inlineAudio)).toBe(false)
      const previousSessionPlayer = await inlineAudio.elementHandle()
      if (!previousSessionPlayer) throw Error('Missing player before session switch')
      const readsBeforeSwitch = mediaReads().length
      await historyButton(otherSession.title).click()
      await expect(page.getByRole('heading', { name: otherSession.title, exact: true })).toBeVisible()
      await showCanvas(page)
      await expect(canvasRegion(page).getByText('这张画布还是空的', { exact: true })).toBeVisible()
      await expect(mediaNodes()).toHaveCount(0)
      await expect.poll(() => previousSessionPlayer.evaluate(el => (el as HTMLAudioElement).paused)).toBe(true)
      await previousSessionPlayer.dispose()
      expect(mediaReads().length).toBe(readsBeforeSwitch)

      // Restart Electron: node IDs persist, video card shows frameless live video + inspector + modal preview & save
      await app!.close(); app = undefined
      await launchDesktop()
      await historyButton(title).click()
      await expect(row('canvasMp4')).toBeVisible()
      await locate('canvasMp4')
      const videoNode = findMedia(`视频：${mp4.name}`)
      await expect(videoNode).toHaveClass(/is-selected/)
      await expect(videoNode).toContainText('MP4 ·')
      await expect(mediaNodes()).toHaveCount(3)
      expect(await nodeIds()).toEqual(savedIds)
      const hud = videoNode.locator('.video-player__hud')
      const videoActions = videoNode.locator('.session-canvas__floating-actions')
      await expect(hud).toHaveCSS('opacity', '1')
      await canvasViewport(page).press('Escape')
      await expect(videoNode).not.toHaveClass(/is-selected/)
      await page.getByRole('tab', { name: 'AI 画布', exact: true }).hover()
      await expect(hud).toHaveCSS('opacity', '0')
      await expect(videoActions).toHaveCSS('pointer-events', 'none')
      await videoNode.hover()
      await expect(hud).toHaveCSS('opacity', '1')
      await expect(videoActions).toHaveCSS('pointer-events', 'auto')
      await page.getByRole('tab', { name: 'AI 画布', exact: true }).hover()
      await canvasViewport(page).press('Tab')
      await expect(videoNode).toBeFocused()
      await expect(hud).toHaveCSS('opacity', '1')
      const videoInspector = canvasRegion(page).getByRole('region', { name: '视频详情', exact: true })
      await expect(videoInspector).toBeVisible()
      await expect(videoInspector).toContainText(mp4.name)
      await expect(videoInspector).toContainText('64 × 64')
      const videoBorderWidth = await videoNode.evaluate(el => parseFloat(getComputedStyle(el).borderTopWidth))
      expect(videoBorderWidth).toBe(0)

      const videoDialog = await openFromCanvas(videoNode, mp4)
      await expect(videoDialog.getByText(mp4.name, { exact: true })).toHaveCount(1)
      const video = videoDialog.locator('.video-player video')
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => ({ width: element.videoWidth, controls: element.controls })))
        .toEqual({ width: 64, controls: false })
      await expect(video).toHaveCSS('object-fit', 'contain')
      expectClipColor(await videoFrameAt(video, 0.25), 'red')
      expectClipColor(await videoFrameAt(video, 0.75), 'blue')
      await saveOriginal(videoDialog, mp4, '另存')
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
      const readsBeforeArtifacts = mediaReads().length
      const assertNoAutomaticPreview = async (): Promise<void> => {
        await expect(artifactsTab).toHaveAttribute('aria-selected', 'true')
        await expect(files.getByRole('button')).toHaveCount(4)
        await expect(files.locator('[aria-current]')).toHaveCount(0)
        await expect(artifacts.getByRole('status')).toHaveText('选择交付物以预览。')
        await expect(preview()).toHaveCount(0)
      }
      await assertNoAutomaticPreview()
      expect(mediaReads().length).toBe(readsBeforeArtifacts)
      await showCanvas(page)
      await artifactsTab.click()
      await assertNoAutomaticPreview()
      await voiceFile.click()
      await expect(voiceFile).toHaveAttribute('aria-current', 'true')
      await expect(preview()).toHaveAttribute('data-final-result-asset', wav.assetId)
      await expect.poll(() => preview().locator('.audio-player audio')
        .evaluate((element: HTMLAudioElement) => element.duration)).toBeCloseTo(2, 1)
    } finally {
      releaseBytes(); releaseJob()
      waitForAudioBytes = waitForAudioJob = undefined
      result = originalResult
    }
  })

  test('画布流式视频预览只有一层画面，按画幅收放并可另存原件', async ({}, info) => {
    test.skip(!await page.evaluate(mime => MediaRecorder.isTypeSupported(mime), VIDEO_CLIP_MIME), '当前 Electron 无法合成 MP4 夹具')
    await closeWorkspace()
    const originalResult = result
    const originalWindow = await app!.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return { content: window.getContentSize(), minimum: window.getMinimumSize() }
    })
    const resize = async (width: number): Promise<void> => {
      await app!.evaluate(({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(520, 600)
        window.setContentSize(width, 1000)
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    }
    const id = 'canvas-portrait-stream', name = '画布竖幅视频预览-完整画面-仍可另存原件-2026-12-13-长文件名.mp4'
    const bytes = await recordVideoClip(page, 240, 320), mimeType = 'video/mp4'
    const item: FinalResultItem = { id, assetId: id, mediaAssetId: id, kind: 'file', name, mimeType,
      size: bytes.length, sha256: hash(bytes), path: `交付/${name}`, width: 240, height: 320 }
    const stream = { bytes, mimeType, ready: Promise.resolve(), requested: false, rangeRequested: false }
    streamedMedia.set(id, stream)
    try {
      result = { ...result, presentation: undefined, items: [item] }
      await resize(1440)
      await page.reload()
      await deliveries().getByRole('button', { name: `在画布中查看 ${name}`, exact: true }).click()
      await activeCanvas(page)
      const card = canvasRegion(page).getByRole('group', { name: `视频：${name}`, exact: true })
      await card.hover()
      await expect(card.locator('.session-canvas__floating-actions')).toHaveCSS('pointer-events', 'auto')
      await card.getByRole('button', { name: `预览 ${name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name, exact: true })
      const player = dialog.locator('.video-player')
      const video = player.locator('video')
      await expect(player).toHaveCount(1)
      await expect(dialog.getByText(name, { exact: true })).toHaveCount(1)
      await expect(dialog.locator('.modal__header, .media-asset-player__stage')).toHaveCount(0)
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => [el.videoWidth, el.videoHeight, el.controls])).toEqual([240, 320, false])
      await expect(video).toHaveCSS('object-fit', 'contain')
      expect(stream.rangeRequested).toBe(true)

      const close = dialog.getByRole('button', { name: '关闭', exact: true })
      const save = dialog.getByRole('button', { name: `另存 ${name}`, exact: true })
      let wideWidth = 0
      for (const width of [1440, 560]) {
        await resize(width)
        await expect.poll(() => dialog.evaluate(element => {
          const outer = element.getBoundingClientRect()
          const surface = element.querySelector('.video-player')!.getBoundingClientRect()
          const within = (inner: DOMRect, frame: DOMRect): boolean => inner.left >= frame.left - 1 && inner.right <= frame.right + 1
            && inner.top >= frame.top - 1 && inner.bottom <= frame.bottom + 1
          return {
            fillsDialog: Math.abs(outer.width - surface.width) <= 2 && Math.abs(outer.height - surface.height) <= 2,
            fitsWindow: within(outer, new DOMRect(0, 0, innerWidth, innerHeight)),
            fitsRatio: Math.abs(surface.width - surface.height * 240 / 320) <= 1,
            controlsInside: Array.from(element.querySelectorAll('button, [role="slider"]'))
              .every(control => within(control.getBoundingClientRect(), surface))
          }
        })).toEqual({ fillsDialog: true, fitsWindow: true, fitsRatio: true, controlsInside: true })
        await expect(close).toBeInViewport({ ratio: 1 })
        await expect(save).toBeInViewport({ ratio: 1 })
        const widthNow = await player.evaluate(element => element.getBoundingClientRect().width)
        if (width === 1440) wideWidth = widthNow
        else expect(widthNow).toBeLessThan(wideWidth)
        const path = info.outputPath(`canvas-video-viewer-${width === 1440 ? 'wide' : 'narrow'}.png`)
        await dialog.screenshot({ path, animations: 'disabled' })
        await info.attach(width === 1440 ? '宽窗视频预览' : '窄窗视频预览', { path, contentType: 'image/png' })
      }

      await dialog.getByRole('button', { name: `播放视频：${name}`, exact: true }).click()
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false)
      await dialog.getByRole('button', { name: `暂停视频：${name}`, exact: true }).click()
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true)
      await dialog.getByRole('button', { name: `静音：${name}`, exact: true }).click()
      expect(await video.evaluate((el: HTMLVideoElement) => el.muted)).toBe(true)
      await dragPlayback(page, dialog.getByRole('slider', { name: `调整视频进度：${name}`, exact: true }), video, 0.2, 0.7)
      await dialog.getByRole('button', { name: '视频播放选项', exact: true }).click()
      await page.getByRole('menuitem', { name: '播放速度 1.5×', exact: true }).click()
      expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(1.5)
      await dialog.getByRole('button', { name: '全屏', exact: true }).click()
      await expect(dialog.locator('.video-player:fullscreen')).toHaveCount(1)
      await dialog.getByRole('button', { name: '退出全屏', exact: true }).click()
      await expect(dialog.locator('.video-player:fullscreen')).toHaveCount(0)

      const destination = join(downloadDirectory, 'canvas-stream-saved.mp4')
      await app!.evaluate(({ dialog }, filePath) => {
        Object.assign(globalThis, { canvasVideoSaveDialog: dialog.showSaveDialog })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
      }, destination)
      try {
        await save.click()
        await expect.poll(() => existsSync(destination) ? hash(readFileSync(destination)) : null).toBe(item.sha256)
      } finally {
        await app!.evaluate(({ dialog }) => {
          dialog.showSaveDialog = (globalThis as unknown as { canvasVideoSaveDialog: typeof dialog.showSaveDialog }).canvasVideoSaveDialog
        })
      }
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
    } finally {
      result = originalResult
      streamedMedia.delete(id)
      await app!.evaluate(({ BrowserWindow }, { content, minimum }) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(minimum[0], minimum[1])
        window.setContentSize(content[0], content[1])
      }, originalWindow)
    }
  })

  test('画布音视频加载失败后可用键盘重试，读取期间焦点留在原卡片', async () => {
    test.skip(!await page.evaluate(() => MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42001f')),
      '当前 Electron 不支持合成夹具所需的 H.264 MP4 编码')
    await closeWorkspace()
    const originalResult = result
    const video = mediaItem('retryMp4', await recordVideoClip(page))
    const audio = mediaItem('retryWav', wavClip())
    const entries = [
      { item: video, type: '视频', retryLabel: '重新加载' },
      { item: audio, type: '音频', retryLabel: '重试' }
    ]
    const releases: Array<() => void> = []
    try {
      for (const { item } of entries) temporarilyUnavailable.add(item.assetId)
      result = { ...originalResult, presentation: undefined, items: [video, audio] }
      await page.reload()
      await showCanvas(page)
      const canvas = canvasRegion(page)
      await canvas.getByRole('button', { name: '适应全部', exact: true }).click()

      for (const { item, type, retryLabel } of entries) {
        const card = canvas.getByRole('group', { name: `${type}：${item.name}`, exact: true })
        const player = card.getByLabel(`画布${type}：${item.name}`, { exact: true })
        const retry = card.getByRole('button', { name: retryLabel, exact: true })
        await expect(retry).toBeVisible()
        await expect(card).toHaveAttribute('tabindex', '0')
        await card.focus()
        await page.keyboard.press('Tab')
        await expect(retry).toBeFocused()

        const countReads = (): number => reads.filter(id => id === item.assetId).length
        const readsBeforeRetry = countReads()
        let release = (): void => undefined
        const gate = new Promise<void>(resolve => { release = resolve })
        releases.push(release)
        mediaRetryGates.set(item.assetId, gate)
        temporarilyUnavailable.delete(item.assetId)
        await page.keyboard.press('Enter')
        await expect.poll(countReads).toBe(readsBeforeRetry + 1)
        await expect(retry).toHaveCount(0)
        await expect(player).toHaveCount(0)
        await expect(card).toBeFocused()

        release()
        if (type === '视频') {
          await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBe(64)
        } else {
          await expect.poll(() => player.evaluate(el => (el as HTMLAudioElement).duration)).toBeCloseTo(2, 1)
        }
        await expect(card).toBeFocused()
        await card.getByRole('button', { name: `播放${type}：${item.name}`, exact: true }).click()
        await expect.poll(() => player.evaluate(el => (el as HTMLMediaElement).currentTime)).toBeGreaterThan(0.1)
      }

      const canvasViewport = canvas.getByTestId('ai-canvas-viewport')
      const tools = canvas.getByRole('group', { name: '画布工具', exact: true })
      const readToolRing = () => tools.evaluate(el => {
        const style = getComputedStyle(el)
        return { borderColor: style.borderColor, boxShadow: style.boxShadow }
      })
      const idleRing = await readToolRing()
      await page.keyboard.press('Escape')
      await expect(canvasViewport).toBeFocused()
      await expect.poll(() => canvasViewport.evaluate(el => ({
        focusVisible: el.matches(':focus-visible'),
        outlineStyle: getComputedStyle(el).outlineStyle
      }))).toEqual({ focusVisible: true, outlineStyle: 'none' })
      expect(await readToolRing()).toEqual(idleRing)
      await page.keyboard.press('v')
      await expect(canvas.getByTestId('canvas-mode-select')).toHaveAttribute('aria-pressed', 'true')
      await page.keyboard.press('h')
      await expect(canvas.getByTestId('canvas-mode-pan')).toHaveAttribute('aria-pressed', 'true')
    } finally {
      for (const release of releases) release()
      for (const { item } of entries) {
        mediaRetryGates.delete(item.assetId)
        temporarilyUnavailable.delete(item.assetId)
        assets.delete(item.assetId)
      }
      result = originalResult
    }
  })

  test('画布快捷键速查浮层支持按钮与 ? 呼出，Esc 不清选中并按来源归还焦点', async () => {
    await closeWorkspace()
    const before = result
    const target = before.items.find(item => item.id === 'landscape')!
    try {
      result = { ...before, presentation: 'generated-image', items: [target] }
      await page.reload()
      await showCanvas(page)
      const canvas = canvasRegion(page)
      const surface = canvasViewport(page)
      const trigger = canvas.getByTestId('canvas-shortcuts-button')
      const popover = page.getByTestId('canvas-shortcuts-popover')
      const card = canvas.getByRole('group', { name: `图片：${target.name}`, exact: true })
      await expect.poll(() => card.locator('img').evaluate(el => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0)).toBe(true)

      await expect(trigger).toHaveAttribute('aria-expanded', 'false')
      await trigger.click()
      await expect(popover).toBeVisible()
      await expect(trigger).toHaveAttribute('aria-expanded', 'true')
      await expect(popover.getByRole('heading', { name: '视图与导航', exact: true })).toBeVisible()
      await expect(popover.getByRole('heading', { name: '选择与编排', exact: true })).toBeVisible()
      await expect(popover.getByRole('heading', { name: '卡片与媒体', exact: true })).toBeVisible()
      await expect(popover.getByRole('button', { name: '关闭画布快捷键', exact: true })).toBeFocused()

      await page.keyboard.press('Escape')
      await expect(popover).toHaveCount(0)
      await expect(trigger).toHaveAttribute('aria-expanded', 'false')
      await expect(trigger).toBeFocused()

      await card.focus()
      await expect(card).toHaveClass(/is-selected/)
      await page.keyboard.press('?')
      await expect(popover).toBeVisible()
      await expect(popover.getByRole('button', { name: '关闭画布快捷键', exact: true })).toBeFocused()

      await page.keyboard.press('Escape')
      await expect(popover).toHaveCount(0)
      await expect(card).toBeFocused()
      await expect(card).toHaveClass(/is-selected/)

      await page.keyboard.press('?')
      await expect(popover).toBeVisible()
      await page.keyboard.press('?')
      await expect(popover).toHaveCount(0)
      await expect(card).toBeFocused()
      await expect(card).toHaveClass(/is-selected/)

      await canvas.getByRole('button', { name: '添加便签', exact: true }).click()
      const note = canvas.locator('[data-canvas-node="note"]').last()
      const noteInput = note.locator('textarea')
      await expect(noteInput).toBeFocused()
      await page.keyboard.type('要改成夜景?')
      await expect(noteInput).toHaveValue('要改成夜景?')
      await expect(popover).toHaveCount(0)

      await trigger.click()
      await expect(popover).toBeVisible()
      const viewBox = (await surface.boundingBox())!
      await page.mouse.click(viewBox.x + 20, viewBox.y + viewBox.height - 20)
      await expect(popover).toHaveCount(0)
      await expect(trigger).toHaveAttribute('aria-expanded', 'false')

      await note.focus()
      await page.keyboard.press('Delete')
      await expect(canvas.locator('[data-canvas-node="note"]')).toHaveCount(0)
    } finally {
      result = before
    }
  })

  test('画布后台恢复交付物后，返回会话重建最新文件引用', async () => {
    await closeWorkspace()
    const before = result
    const history = page.getByRole('region', { name: '会话历史', exact: true })
    const newName = '后台新增交付.xlsx', asset = before.items.find(item => item.id === 'xlsx')!
    const recovered = { ...asset, id: 'background-xlsx', assetId: 'background-xlsx', name: newName, path: `交付/${newName}` }
    assets.set(recovered.assetId, { ...assets.get(asset.assetId)!, name: newName })
    let releaseRecovery!: () => void
    waitForCanvasPublicationRecovery = new Promise<void>(done => { releaseRecovery = done })
    try {
      result = { ...before, text: '先记录 `项目说明.docx`。', items: [before.items.find(item => item.id === 'docx')!] }
      recoveredCanvasResult = { ...before, runId: 'canvas-background-run', turnId: 'canvas-background-turn',
        assistantMessageId: 'canvas-background-answer', text: `恢复后的新文件是 \`${newName}\`。`, items: [recovered] }
      canvasHistory = [
        ...Array.from({ length: 10 }, (_, index): EngineHistoryRow[] => [
          { id: `canvas-history-user-${index}`, role: 'user', content: `历史轮次 ${index}`, createdAt: now - 20_000 + index * 2,
            conversationId: `canvas-history-turn-${index}`, metadata: { rootRunId: `canvas-history-run-${index}` } },
          { id: `canvas-history-answer-${index}`, role: 'assistant', content: '已记录。', createdAt: now - 19_999 + index * 2,
            conversationId: `canvas-history-turn-${index}`, metadata: { rootRunId: `canvas-history-run-${index}` } }
        ]).flat(),
        { id: 'canvas-background-user', role: 'user', content: '后台补齐的历史轮次', createdAt: now - 5000,
          conversationId: 'canvas-background-turn', metadata: { rootRunId: 'canvas-background-run' } },
        { id: 'canvas-background-answer', role: 'assistant', content: recoveredCanvasResult.text, createdAt: now - 4000,
          conversationId: 'canvas-background-turn', metadata: { rootRunId: 'canvas-background-run', finalResult: recoveredCanvasResult } }
      ]
      canvasRuns = [{ ...run, runId: 'canvas-background-run', turnId: 'canvas-background-turn',
        userMessageId: 'canvas-background-user', assistantMessageId: 'canvas-background-answer', seq: run.seq + 1,
        status: 'succeeded', createdAt: now - 5000, updatedAt: now - 4000, finishedAt: now - 4000 }]
      await page.reload()
      await expect(page.locator('a.md-file-reference[data-work-file-path="交付/项目说明.docx"]')).toBeVisible()
      await history.getByRole('button', { name: otherSession.title, exact: true }).click()
      await expect(page.getByRole('heading', { name: otherSession.title, exact: true })).toBeVisible()
      await history.getByRole('button', { name: title, exact: true }).click()
      // Returning restores the cached tail and resolver while the omitted
      // publication page is still pending. Only its arrival adds the new link.
      await expect(page.locator('a.md-file-reference[data-work-file-path="交付/项目说明.docx"]')).toBeVisible()
      await expect.poll(() => displayReads.some(entry => entry.startsWith('canvas-history-user-0:'))).toBe(true)
      releaseRecovery()
      const link = page.locator(`a.md-file-reference[data-work-file-path="交付/${newName}"]`)
      await expect(link).toBeVisible()
      await expect(link).toHaveAttribute('href', `交付/${newName}`)
      await expect(row(recovered.id as AssetId)).toBeVisible()
    } finally {
      releaseRecovery()
      recoveredCanvasResult = undefined
      waitForCanvasPublicationRecovery = undefined
      canvasHistory = []
      canvasRuns = []
      assets.delete(recovered.assetId)
      result = before
    }
  })

  test('画布相机移动不提升卡片世界层，框选、平移取消和重开都清理交互状态', async () => {
    await closeWorkspace()
    const before = result
    const first = before.items.find(item => item.id === 'landscape')!
    const second = before.items.find(item => item.id === 'portrait')!
    try {
      result = { ...before, presentation: 'generated-image', items: [first, second] }
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
      await page.reload(); await showCanvas(page)
      const canvas = canvasRegion(page), surface = canvasViewport(page), world = surface.locator('.session-canvas__world')
      await expect(canvas.locator('[data-canvas-node="image"]')).toHaveCount(2)
      await canvas.getByRole('button', { name: '适应全部', exact: true }).click()
      await expect(world).toHaveCSS('will-change', 'auto')

      const bounds = (await surface.boundingBox())!
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
      await page.mouse.wheel(0, -120)
      await expect(surface).toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')
      await expect(surface).not.toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')

      const blank = await surface.evaluate(element => {
        const rect = element.getBoundingClientRect()
        for (const fy of [0.76, 0.62, 0.26, 0.45, 0.84]) for (const fx of [0.25, 0.6, 0.43, 0.76]) {
          const x = rect.left + rect.width * fx, y = rect.top + rect.height * fy
          const hit = document.elementFromPoint(x, y)
          if (hit && element.contains(hit) && !hit.closest('[data-canvas-node],button,textarea,input,[role="toolbar"]')) return { x, y }
        }
        throw new Error('画布没有可用于手势回归的空白区域')
      })
      await page.keyboard.down('Shift')
      await page.mouse.move(blank.x, blank.y); await page.mouse.down()
      await page.mouse.move(blank.x + 42, blank.y + 32, { steps: 4 })
      await expect(surface).toHaveClass(/is-dragging/)
      await expect(surface).not.toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')
      await expect(canvas.locator('.session-canvas__marquee')).toBeVisible()
      await page.mouse.up(); await page.keyboard.up('Shift')
      await expect(surface).not.toHaveClass(/is-dragging/)
      await expect(world).toHaveCSS('will-change', 'auto')

      const transform = await world.evaluate(element => getComputedStyle(element).transform)
      await page.mouse.move(blank.x, blank.y); await page.mouse.down()
      await page.mouse.move(blank.x + 38, blank.y + 26, { steps: 4 })
      await expect(surface).toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')
      await expect(world).not.toHaveCSS('transform', transform)
      await surface.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', isPrimary: true, bubbles: true })
      await expect(surface).not.toHaveClass(/is-dragging/)
      await expect(surface).not.toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')
      await expect(world).toHaveCSS('transform', transform)
      await page.mouse.up()

      await page.mouse.move(blank.x, blank.y); await page.mouse.down()
      await page.mouse.move(blank.x + 32, blank.y + 24, { steps: 4 })
      await expect(surface).toHaveClass(/is-camera-moving/)
      await page.reload(); await showCanvas(page)
      await expect(surface).not.toHaveClass(/is-dragging/)
      await expect(surface).not.toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')
      await page.mouse.up()

      const history = page.getByRole('region', { name: '会话历史', exact: true })
      await history.getByRole('button', { name: otherSession.title, exact: true }).click()
      await history.getByRole('button', { name: title, exact: true }).click()
      await showCanvas(page)
      await expect(surface).not.toHaveClass(/is-camera-moving/)
      await expect(world).toHaveCSS('will-change', 'auto')
    } finally {
      result = before
    }
  })

  test('全组轮廓卡片拖动与相机概览保留真实 DOM，取消、松手和重开均恢复', async () => {
    await closeWorkspace()
    await page.getByRole('region', { name: '会话历史', exact: true }).getByRole('button', { name: otherSession.title, exact: true }).click()
    const source = (JSON.parse(canvasKey.slice('aether.work.canvas.v1:'.length)) as [string, string])[0]
    const key = canvasStorageKey(source, otherSession.sessionId)
    await page.evaluate(async storageKey => {
      localStorage.removeItem(storageKey)
      await window.aether.canvasBoard.remove(storageKey)
    }, key)
    await page.reload(); await showCanvas(page)
    const canvas = canvasRegion(page), surface = canvasViewport(page), world = surface.locator('.session-canvas__world')
    await canvas.getByRole('button', { name: '添加便签', exact: true }).click()
    await canvas.getByRole('button', { name: '添加便签', exact: true }).click()
    await expect.poll(() => page.evaluate(async storageKey => {
      const snapshot = await window.aether.canvasBoard.read(storageKey, null)
      return snapshot.serialized ? JSON.parse(snapshot.serialized).nodes.length : 0
    }, key)).toBe(2)
    await page.evaluate(async storageKey => {
      const snapshot = await window.aether.canvasBoard.read(storageKey, null)
      const board = JSON.parse(snapshot.serialized!)
      await window.aether.canvasBoard.write(storageKey, { ...board, camera: { x: 400, y: 350, zoom: 0.05 }, manualCamera: true })
    }, key)
    await page.reload(); await showCanvas(page)
    const cards = surface.locator('[data-canvas-node]'), overview = surface.getByTestId('canvas-drag-lod0-overview')
    await expect(cards).toHaveCount(2)
    await expect(cards.first()).toHaveAttribute('data-canvas-lod', '0')
    await expect(cards.nth(1)).toHaveAttribute('data-canvas-lod', '0')
    const before = await cards.evaluateAll(elements => elements.map(element => ({ id: element.getAttribute('data-node-id'), left: (element as HTMLElement).style.left, top: (element as HTMLElement).style.top })))
    await surface.click({ position: { x: 10, y: 10 } })
    await page.keyboard.press('Control+a')
    await expect(canvas.locator('.session-canvas__selection-bar')).toContainText('已选 2 项')
    const hit = await cards.first().boundingBox()
    if (!hit) throw new Error('LOD0 card is not available for a real pointer drag')
    await page.mouse.move(hit.x + hit.width / 2, hit.y + hit.height / 2)
    await page.mouse.down(); await page.mouse.move(hit.x + hit.width / 2 + 50, hit.y + hit.height / 2 + 20, { steps: 4 })
    await expect(overview).toBeVisible()
    await expect(world).toHaveCSS('content-visibility', 'hidden')
    await expect(cards).toHaveCount(2)
    expect(await overview.evaluate(element => {
      const context = (element as HTMLCanvasElement).getContext('2d')!
      const pixels = context.getImageData(0, 0, (element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height).data
      return pixels.some((value, index) => index % 4 === 3 && value !== 0)
    })).toBe(true)
    await page.mouse.up()
    await expect(overview).toBeHidden(); await expect(world).toHaveCSS('content-visibility', 'visible')
    await expect.poll(() => cards.evaluateAll(elements => elements.map(element => (element as HTMLElement).style.left).join('|'))).not.toBe(before.map(node => node.left).join('|'))

    const moved = await cards.evaluateAll(elements => elements.map(element => ({ id: element.getAttribute('data-node-id'), left: (element as HTMLElement).style.left, top: (element as HTMLElement).style.top })))
    const nextHit = await cards.first().boundingBox()
    if (!nextHit) throw new Error('Settled LOD0 card is not available')
    await page.mouse.move(nextHit.x + nextHit.width / 2, nextHit.y + nextHit.height / 2)
    await page.mouse.down(); await page.mouse.move(nextHit.x + nextHit.width / 2 + 35, nextHit.y + nextHit.height / 2 + 15, { steps: 3 })
    await expect(overview).toBeVisible()
    await surface.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', isPrimary: true, bubbles: true })
    await page.mouse.up()
    await expect(overview).toBeHidden(); await expect(world).toHaveCSS('content-visibility', 'visible')
    await expect.poll(() => cards.evaluateAll(elements => elements.map(element => (element as HTMLElement).style.left + ':' + (element as HTMLElement).style.top).join('|'))).toBe(moved.map(node => node.left + ':' + node.top).join('|'))

    const blank = await surface.evaluate(element => {
      const rect = element.getBoundingClientRect()
      for (const fy of [0.6, 0.4, 0.8]) for (const fx of [0.75, 0.4, 0.6]) {
        const x = rect.left + rect.width * fx, y = rect.top + rect.height * fy
        const hit = document.elementFromPoint(x, y)
        if (hit && element.contains(hit) && !hit.closest('[data-canvas-node],button,textarea,input,[role="group"],[role="toolbar"]')) return { x, y }
      }
      throw new Error('No blank canvas point is available for camera overview')
    })
    await page.mouse.move(blank.x, blank.y)
    const cameraTransform = await world.evaluate(element => getComputedStyle(element).transform)
    await page.mouse.down(); await page.mouse.move(blank.x - 40, blank.y - 40, { steps: 3 })
    await expect(overview).toBeVisible()
    await expect(world).not.toHaveCSS('transform', cameraTransform)
    await page.mouse.up(); await expect(overview).toBeHidden(); await expect(world).toHaveCSS('content-visibility', 'visible')
    await expect(world).not.toHaveCSS('transform', cameraTransform)
    await page.mouse.wheel(0, -240); await page.mouse.wheel(0, -240); await page.mouse.wheel(0, -240); await page.mouse.wheel(0, -240)
    await expect.poll(() => cards.first().getAttribute('data-canvas-lod')).not.toBe('0')
    await expect(overview).toBeHidden(); await expect(world).toHaveCSS('content-visibility', 'visible')
    await expect.poll(() => page.evaluate(async ({ storageKey, origins }) => {
      const snapshot = await window.aether.canvasBoard.read(storageKey, null)
      if (!snapshot.serialized) return false
      const nodes = JSON.parse(snapshot.serialized).nodes
      return nodes.length === 2 && nodes.every((node: { id: string; x: number; y: number }) => {
        const previous = origins.find(item => item.id === node.id)
        return node.x === Number(previous?.left.replace('px', '')) + 1000 && node.y === Number(previous?.top.replace('px', '')) + 400
      })
    }, { storageKey: key, origins: before })).toBe(true)
    await canvas.getByRole('button', { name: '适应全部', exact: true }).click()
    const lastNote = canvas.getByRole('textbox', { name: '便签内容', exact: true }).last()
    await lastNote.fill('概览恢复后保留最后一笔')
    await lastNote.blur()
    await page.reload(); await showCanvas(page)
    await expect(canvas.getByRole('textbox', { name: '便签内容', exact: true }).last()).toHaveValue('概览恢复后保留最后一笔')
    await page.getByRole('region', { name: '会话历史', exact: true }).getByRole('button', { name: title, exact: true }).click()
  })

  test('画布普通浏览与放大只加载缩略图，仅点击查看原图读取原件；缩略图失败可单独重试，未编辑另存保留原始字节', async () => {
    await closeWorkspace()
    const before = result
    const input = before.items.find(item => item.id === 'portrait')!
    const output = { ...before.items.find(item => item.id === 'landscape')!, imageFrame: { index: 1, prompt: '使用竖图作参考', inputAssetIds: [input.assetId] } }
    const invalid = { ...before.items.find(item => item.id === 'broken')!, imageFrame: { index: 2, prompt: '输出无法解码的完整资产', inputAssetIds: [] } }
    try {
      const readsBefore = reads.length
      result = { ...before, presentation: 'generated-image', items: [output, invalid], imageInputs: [input] }
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
      await page.reload(); await showCanvas(page)
      const canvas = canvasRegion(page), surface = canvasViewport(page)
      const card = (item: FinalResultItem): Locator => canvas.getByRole('group', { name: `图片：${item.name}`, exact: true })
      const main = card(output), reference = card(input), broken = card(invalid)
      const fit = canvas.getByRole('button', { name: '适应全部', exact: true })
      await expect(canvas.locator('[data-canvas-node="image"]')).toHaveCount(3)
      await fit.click()

      const zoomTo = async (node: Locator, width: number): Promise<void> => {
        for (let step = 0; step < 10; step++) {
          const r = (await node.boundingBox())!
          if (Math.abs(r.width - width) < 2) return
          const dy = Math.max(-220, Math.min(220, -Math.log(width / r.width) / 0.003))
          await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2)
          await page.mouse.wheel(0, dy)
          await expect.poll(async () => Math.abs((await node.boundingBox())!.width - width)).toBeLessThan(Math.abs(r.width - width))
        }
        expect(Math.abs((await node.boundingBox())!.width - width)).toBeLessThan(2)
      }
      const imageSize = (node: Locator, quality: 'thumbnail' | 'original', width: number, height: number): Promise<void> =>
        expect.poll(() => node.locator(`img[data-canvas-image-quality="${quality}"]`).evaluate(img => {
          const image = img as HTMLImageElement
          return [image.naturalWidth, image.naturalHeight]
        })).toEqual([width, height])

      await zoomTo(main, 230)
      await imageSize(main, 'thumbnail', 512, 288)
      const outputId = await nodeId(main), inputId = await nodeId(reference)
      const edge = surface.locator(`[data-canvas-edge][data-from=${JSON.stringify(inputId)}][data-to=${JSON.stringify(outputId)}]`)
      await expect(edge).toHaveCount(1)
      const inspector = canvas.getByRole('region', { name: '出图提示词', exact: true })
      await main.focus(); await inspector.locator('[tabindex="0"]').focus()
      await zoomTo(main, 32)
      await expect(main).toHaveAttribute('data-canvas-lod', '0')
      await expect(main.locator('img, button, .session-canvas__hover-caption')).toHaveCount(0)
      await expect(main).toHaveCSS('box-shadow', 'none')
      await expect(edge).toHaveCount(1)
      await expect(inspector).toBeHidden(); await expect(surface).toBeFocused()

      // 拉近放大画布到 lod === 2 后按需平滑升级到原图；移出视口或缩小后释放回缩略图
      await zoomTo(main, 385)
      await imageSize(main, 'original', 640, 360)
      expect(reads.slice(readsBefore)).toEqual([output.assetId])
      const r = (await main.boundingBox())!, viewport = (await surface.boundingBox())!
      await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2)
      await page.mouse.wheel(r.x + r.width - viewport.x + 50, 0)
      await expect(main).toHaveAttribute('tabindex', '-1')
      await expect(main.locator('button')).toHaveCount(0)
      await imageSize(main, 'thumbnail', 512, 288)
      expect(reads.slice(readsBefore)).toEqual([output.assetId])

      // 只有点击「查看原图」才读取这一张的原件，且另存字节与原件 SHA-256 一致
      await fit.click(); await zoomTo(main, 230)
      await main.getByRole('button', { name: `查看原图：${output.name}`, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: output.name, exact: true })
      await expect(dialog.locator('.image-editor__surface > img')).toBeVisible()
      await expect.poll(() => dialog.locator('.image-editor__surface > img').evaluate(img => {
        const image = img as HTMLImageElement
        return [image.naturalWidth, image.naturalHeight]
      })).toEqual([640, 360])
      expect(reads.slice(readsBefore)).toEqual([output.assetId, output.assetId])
      const saved = join(downloadDirectory, output.name)
      await dialog.getByRole('button', { name: '另存为', exact: true }).click()
      await expect.poll(() => existsSync(saved) ? hash(readFileSync(saved)) : null).toBe(output.sha256)
      await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0)

      // 临时缩略图故障不阻断原图旁路；只读取这一张的原件。
      temporarilyUnavailableThumbnails.add(output.assetId)
      await page.reload(); await showCanvas(page)
      await fit.click(); await zoomTo(main, 230)
      await expect(main.getByRole('status')).toContainText('测试：缩略图暂时无法读取')
      await main.getByRole('button', { name: '查看原图', exact: true }).click()
      await expect(dialog.locator('.image-editor__surface > img')).toBeVisible()
      await expect.poll(() => dialog.locator('.image-editor__surface > img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(640)
      expect(reads.slice(readsBefore)).toEqual([output.assetId, output.assetId, output.assetId])
      await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0)
      temporarilyUnavailableThumbnails.delete(output.assetId)
      await page.reload(); await showCanvas(page)
      await fit.click(); await zoomTo(main, 230)
      await imageSize(main, 'thumbnail', 512, 288)

      // 缩略图失败时显示重试入口，点击重试仅重拉缩略图而不回退读原图
      await page.keyboard.press('Escape')
      await fit.click(); await zoomTo(broken, 385)
      await expect(broken.getByRole('status')).toContainText('图片暂时无法显示')
      const thumbRetriesBefore = thumbnailReads.filter(id => id === invalid.assetId).length
      const brokenRetry = broken.getByRole('button', { name: '重新加载图片', exact: true })
      await expect(brokenRetry).toBeEnabled()
      await brokenRetry.click()
      await expect.poll(() => thumbnailReads.filter(id => id === invalid.assetId).length).toBeGreaterThan(thumbRetriesBefore)
      expect(reads.slice(readsBefore)).toEqual([output.assetId, output.assetId, output.assetId])
      await page.keyboard.press('Escape')
      await fit.click()

      const world = surface.locator('.session-canvas__world')
      const transform = await world.evaluate(el => getComputedStyle(el).transform)
      const oldPath = await edge.getAttribute('d'), originalBox = (await main.boundingBox())!
      const grab = await main.evaluate(el => {
        const r = el.getBoundingClientRect()
        for (const [fx, fy] of [[0.55, 0.48], [0.42, 0.09], [0.22, 0.84]]) {
          const x = r.x + r.width * fx, y = r.y + r.height * fy
          const hit = document.elementFromPoint(x, y)
          if (hit && el.contains(hit) && !hit.closest('button,input,textarea,a')) return { x, y }
        }
        throw new Error('画布图片没有可拖动的区域')
      })
      await main.evaluate(el => el.addEventListener('pointerdown', event => {
        el.setAttribute('data-test-pointer-id', String((event as PointerEvent).pointerId))
      }, { once: true }))
      await page.mouse.move(grab.x, grab.y); await page.mouse.down()
      try {
        await page.mouse.move(grab.x, grab.y + 34, { steps: 4 })
        await expect.poll(async () => (await main.boundingBox())!.y - originalBox.y).toBeGreaterThan(25)
        await expect(edge).not.toHaveAttribute('d', oldPath!)
        await expect(world).toHaveCSS('transform', transform)
        await expect(surface).toHaveClass(/is-dragging/)
        await expect(surface).not.toHaveClass(/is-camera-moving/)
        await expect(world).toHaveCSS('will-change', 'auto')
        const pointerId = Number(await main.getAttribute('data-test-pointer-id'))
        expect(pointerId).toBeGreaterThan(0)
        await main.dispatchEvent('pointercancel', { pointerId, pointerType: 'mouse', isPrimary: true, bubbles: true })
        await expect(edge).toHaveAttribute('d', oldPath!)
        await expect.poll(async () => Math.abs((await main.boundingBox())!.y - originalBox.y)).toBeLessThan(1)
        await expect(surface).not.toHaveClass(/is-dragging/)
        await expect(surface).not.toHaveClass(/is-camera-moving/)
        await expect(world).toHaveCSS('will-change', 'auto')
      } finally { await page.mouse.up() }

      await page.mouse.move(grab.x, grab.y); await page.mouse.down()
      try { await page.mouse.move(grab.x, grab.y + 34, { steps: 4 }) } finally { await page.mouse.up() }
      await expect.poll(async () => (await main.boundingBox())!.y - originalBox.y).toBeGreaterThan(25)
      const savedLayout = await canvasLayout(page, [outputId, inputId])
      await page.reload(); await showCanvas(page)
      await compareLayout(page, [outputId, inputId], savedLayout)
    } finally {
      result = before
      temporarilyUnavailableThumbnails.delete(output.assetId)
    }
  })

  test('画布：已核实来源直连原卡，未核实仅留参考快照', async () => {
    await closeWorkspace()
    const before = result, beforeRuns = canvasRuns, beforeHistory = canvasHistory
    const original = before.items.find(item => item.id === 'portrait')!
    const output = { ...before.items.find(item => item.id === 'landscape')!,
      imageFrame: { index: 1, prompt: '保留原图的生成提示词', inputAssetIds: ['verified-input', 'independent-input'] } }
    const verifiedInput: FinalResultItem = { ...original, id: 'verified-input', assetId: 'verified-input', name: '已核实的参考.png',
      sourceImage: { runId: 'canvas-original-run', assetId: original.assetId } }
    const independentInput: FinalResultItem = { ...original, id: 'independent-input', assetId: 'independent-input', name: '独立上传.png' }
    const source: FinalResult = { ...before, presentation: 'generated-image', runId: 'canvas-original-run',
      turnId: 'canvas-original-turn', assistantMessageId: 'canvas-original-answer', text: '原图', publishedAt: now + 10,
      items: [{ ...original, imageFrame: { index: 1, prompt: '角色设定原图', inputAssetIds: [] } }], imageInputs: [] }
    const edited: FinalResult = { ...before, presentation: 'generated-image', runId: 'canvas-edit-run',
      turnId: 'canvas-edit-turn', assistantMessageId: 'canvas-edit-answer', text: '改图', publishedAt: now + 20,
      items: [output], imageInputs: [verifiedInput, independentInput] }
    const runs: RootRun[] = [source, edited].map((publication, index) => ({ schemaVersion: 1,
      runId: publication.runId, sessionId, turnId: publication.turnId,
      userMessageId: `canvas-user-${index}`, assistantMessageId: publication.assistantMessageId,
      seq: 100 + index, version: 1, status: 'succeeded', pending: [], workspacePaths: [],
      createdAt: publication.publishedAt, updatedAt: publication.publishedAt, finishedAt: publication.publishedAt }))
    const rows = [source, edited].flatMap((publication, index): EngineHistoryRow[] => [
      { id: `canvas-user-${index}`, role: 'user', content: publication.text, createdAt: publication.publishedAt,
        conversationId: publication.turnId, metadata: { rootRunId: publication.runId } },
      { id: publication.assistantMessageId, role: 'assistant', content: publication.text, createdAt: publication.publishedAt,
        conversationId: publication.turnId, metadata: { rootRunId: publication.runId, turnId: publication.turnId, finalResult: publication } }
    ])
    const canvas = canvasRegion(page), card = (item: FinalResultItem): Locator => canvas.getByRole('group', { name: `图片：${item.name}`, exact: true })
    for (const item of [verifiedInput, independentInput]) {
      const asset = assets.get(original.assetId)!
      assets.set(item.assetId, { ...asset, name: item.name })
    }
    const expectGraph = async (): Promise<void> => {
      const originalCard = card(original), outputCard = card(output), unknownCard = card(independentInput)
      await expect(canvas.locator('[data-canvas-node="image"]')).toHaveCount(3)
      await expect(card(verifiedInput)).toHaveCount(0)
      await expect(originalCard).toHaveAttribute('data-image-role', 'output')
      await expect(outputCard.locator('.session-canvas__reference-badge')).toHaveCount(0)
      await expect(unknownCard).toHaveAttribute('data-image-role', 'input')
      await expect(unknownCard.locator('.session-canvas__reference-badge')).toHaveText('参考快照')
      for (const node of [originalCard, outputCard, unknownCard]) {
        await expect.poll(() => node.locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      }
      const ids = await Promise.all([originalCard, outputCard, unknownCard].map(nodeId))
      await expect(canvasViewport(page).locator('[data-canvas-edge]')).toHaveCount(2)
      await expect(canvasViewport(page).locator(`[data-from=${JSON.stringify(ids[0])}][data-to=${JSON.stringify(ids[1])}]`)).toHaveCount(1)
      await expect(canvasViewport(page).locator(`[data-from=${JSON.stringify(ids[2])}][data-to=${JSON.stringify(ids[1])}]`)).toHaveCount(1)
      await outputCard.focus()
      await expect(canvas.getByRole('region', { name: '出图提示词', exact: true })).toContainText('保留原图的生成提示词')
      await originalCard.focus()
      await expect(canvas.getByRole('region', { name: '出图提示词', exact: true })).toContainText('角色设定原图')
      await page.keyboard.press('Escape')
    }
    await expect.poll(() => page.evaluate(async key => {
      const snapshot = await window.aether.canvasBoard.read(key, localStorage.getItem(key))
      return snapshot.serialized !== null &&
        (JSON.parse(snapshot.serialized) as { nodes?: unknown[] }).nodes?.length === 3
    }, canvasKey)).toBe(true)
    const savedCanvasStorage = await page.evaluate(key => localStorage.getItem(key), canvasKey)
    const savedCanvasBoard = await page.evaluate(key => window.aether.canvasBoard.read(key, localStorage.getItem(key)), canvasKey)
    try {
      await page.evaluate(async key => {
        localStorage.removeItem(key)
        await window.aether.canvasBoard.remove(key)
      }, canvasKey)
      result = { ...before, items: before.items.filter(item => item.kind !== 'image') }
      canvasRuns = runs; canvasHistory = rows
      for (const item of [original, verifiedInput, independentInput, output]) canvasAssetOwners.set(item.assetId, item.assetId === original.assetId ? source.runId : edited.runId)
      await page.reload(); await showCanvas(page)
      await expectGraph()
      await page.reload(); await showCanvas(page)
      await expectGraph()
      await closeWorkspace()
    } finally {
      result = before; canvasRuns = beforeRuns; canvasHistory = beforeHistory
      canvasAssetOwners.clear()
      assets.delete(verifiedInput.assetId); assets.delete(independentInput.assetId)
      await page.evaluate(async ({ key, legacy, snapshot }) => {
        localStorage.removeItem(key)
        await window.aether.canvasBoard.remove(key)
        if (legacy !== null) localStorage.setItem(key, legacy)
        if (snapshot.serialized) await window.aether.canvasBoard.write(key, JSON.parse(snapshot.serialized))
      }, { key: canvasKey, legacy: savedCanvasStorage, snapshot: savedCanvasBoard })
      await page.reload()
    }
  })

  test('48 张图的画布缩远后只绘制轮廓，按住拖动时仍实时跟手', async ({}, info) => {
    await closeWorkspace()
    const before = result, count = 48
    const batch: FinalResultItem[] = Array.from({ length: count }, (_, index) => {
      const id = `canvas-scale-${index + 1}`, name = `画布测试图-${index + 1}.png`
      const bytes = png(960, 540, [index + 1, 112, 148, 255])
      const asset: Asset = { name, bytes, mimeType: 'image/png', kind: 'image' }
      assets.set(id, asset)
      return { id, assetId: id, name, kind: asset.kind, mimeType: asset.mimeType, path: `交付/${name}`,
        size: bytes.length, sha256: hash(bytes) }
    })
    try {
      result = { ...before, presentation: 'generated-image', items: batch }
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
      await page.reload(); await showCanvas(page)
      const canvas = canvasRegion(page), surface = canvasViewport(page), cards = surface.locator('[data-canvas-node="image"]')
      await expect(cards).toHaveCount(count)
      await canvas.getByRole('button', { name: '适应全部', exact: true }).click()
      const maxWidth = (): Promise<number> => cards.evaluateAll(nodes => Math.max(...nodes.map(node => node.getBoundingClientRect().width)))
      const zoomOut = canvas.getByRole('button', { name: '缩小', exact: true })
      for (let step = 0; step < 16 && await maxWidth() > 36; step++) await zoomOut.click()
      await expect.poll(maxWidth).toBeLessThanOrEqual(36)
      await expect(cards.and(surface.locator('[data-canvas-lod="0"]'))).toHaveCount(count)
      await expect(surface.locator('img')).toHaveCount(0)

      const { id, x, y } = await surface.evaluate(element => {
        const view = element.getBoundingClientRect()
        for (const node of element.querySelectorAll<HTMLElement>('[data-canvas-node="image"][tabindex="0"]')) {
          const box = node.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2
          if (x + 50 < view.right && y + 50 < view.bottom && node.contains(document.elementFromPoint(x, y))) {
            return { id: node.dataset.nodeId!, x, y }
          }
        }
        throw new Error('缩远后没有能实际命中的图片卡片')
      })
      const target = surface.locator(`[data-node-id=${JSON.stringify(id)}]`)
      const start = (await target.boundingBox())!
      const metric = 'canvas-outline-move-to-style'
      await target.evaluate((node, metric) => {
        performance.clearMeasures(metric)
        node.addEventListener('pointerdown', () => {
          let movedAt: number | undefined
          const move = (): void => { movedAt = performance.now() }
          const observer = new MutationObserver(() => {
            if (movedAt === undefined) return
            performance.measure(metric, { start: movedAt, end: performance.now() })
            movedAt = undefined
          })
          const stop = (): void => {
            observer.disconnect()
            node.removeEventListener('pointermove', move)
            node.removeEventListener('lostpointercapture', stop)
            node.removeEventListener('pointerup', stop)
          }
          observer.observe(node, { attributes: true, attributeFilter: ['style'] })
          node.addEventListener('pointermove', move)
          node.addEventListener('lostpointercapture', stop, { once: true })
          node.addEventListener('pointerup', stop, { once: true })
        }, { once: true })
      }, metric)
      await page.mouse.move(x, y); await page.mouse.down()
      try {
        await page.mouse.move(x + 40, y + 32, { steps: 16 })
        await expect.poll(async () => (await target.boundingBox())!.x - start.x).toBeGreaterThan(30)
        await expect.poll(async () => (await target.boundingBox())!.y - start.y).toBeGreaterThan(25)
      } finally { await page.mouse.up() }
      const samples = await page.evaluate(metric => performance.getEntriesByName(metric, 'measure').map(entry => entry.duration), metric)
      expect(samples.length).toBeGreaterThan(0)
      await expect(surface.locator('img')).toHaveCount(0)
      await info.attach('48 张画布轮廓卡片：拖动事件到样式更新（毫秒）', {
        body: JSON.stringify({ cards: count, mountedImages: 0, samplesMs: samples }), contentType: 'application/json'
      })
    } finally {
      result = before
      for (const item of batch) assets.delete(item.assetId)
    }
  })

  test('运行中的图片和音视频直接入视野，上翻时保持阅读位置', async () => {
    await closeWorkspace()
    const originalResult = result, originalStatus = run.status
    const image = { id: 'live-image', assetId: 'landscape', name: names.landscape, kind: 'image' as const,
      mimeType: 'image/png', path: '交付/live.png', size: 10, sha256: hash(Buffer.from('live image')), imageFrame: { index: 1, prompt: '实时图片', inputAssetIds: [] } }
    const audio = { ...mediaItem('chatWav', wavClip()), mediaAssetId: 'live-audio' }
    const video = { ...mediaItem('chatMp4', Buffer.from('fixture video')), mediaAssetId: 'live-video' }
    const delivery = page.getByRole('region', { name: '最终交付物', exact: true })
    const scroller = page.locator('.work-conversation__scroll')
    const settle = async (): Promise<void> => { await scroller.evaluate(element => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))) }
    try {
      run.status = 'running'
      liveMediaHistory = true
      result = { ...originalResult, text: '', presentation: undefined, incremental: 'generated-media', items: [] }
      await page.reload()
      await expect.poll(() => openStreams.size).toBeGreaterThan(0)
      result = { ...result, presentation: 'generated-image', items: [image] }
      for (const stream of openStreams) {
        stream.write(`id: media-live:2\ndata: ${JSON.stringify({ finalResult: result })}\n\n`)
        stream.write(`id: media-live:3\ndata: ${JSON.stringify({ run })}\n\n`)
      }
      await expect(delivery.locator('figure[data-final-result-kind="image"]')).toHaveAttribute('data-final-result-item', image.id)
      await expect(delivery).toBeInViewport()
      await settle()
      await scroller.evaluate(element => {
        const content = element.querySelector<HTMLElement>('.work-conversation__content')
        if (!content) throw new Error('Missing conversation content')
        for (let index = 0; index < 10; index++) {
          const filler = document.createElement('p')
          filler.dataset.fixtureFiller = 'true'
          filler.style.height = '120px'
          filler.textContent = `阅读上下文 ${index}`
          content.prepend(filler)
        }
        element.scrollTop = element.scrollHeight
      })
      await settle()
      await scroller.hover()
      await page.mouse.wheel(0, -600)
      await expect(page.getByRole('button', { name: '回到最新', exact: true })).toBeVisible()
      const before = await scroller.evaluate(element => element.scrollTop)
      result = { ...result, items: [image, audio] }
      for (const stream of openStreams) stream.write(`id: media-live:4\ndata: ${JSON.stringify({ finalResult: result })}\n\n`)
      await expect(delivery.locator(`[data-media-asset-id="${audio.mediaAssetId}"]`)).toBeAttached()
      await settle()
      expect(await scroller.evaluate(element => element.scrollTop)).toBe(before)
      await page.getByRole('button', { name: '回到最新', exact: true }).click()
      await expect(delivery).toBeInViewport()
      result = { ...result, items: [image, audio, video] }
      for (const stream of openStreams) stream.write(`id: media-live:5\ndata: ${JSON.stringify({ finalResult: result })}\n\n`)
      await expect(delivery.locator(`[data-media-asset-id="${video.mediaAssetId}"]`)).toBeAttached()
      await expect(delivery.locator('.media-asset-player')).toHaveCount(1)
      await expect(delivery).toBeInViewport()
    } finally {
      liveMediaHistory = false
      for (const stream of openStreams) stream.end()
      result = originalResult
      run.status = originalStatus
      await page.reload()
    }
  })

  test('对话流式视频首帧与共享播控：已知比例提前占位，未知比例等画面尺寸', async ({}, info) => {
    test.skip(!await page.evaluate(mime => MediaRecorder.isTypeSupported(mime), VIDEO_CLIP_MIME), '当前 Electron 无法合成 MP4 夹具')
    await closeWorkspace()
    const originalResult = result
    const bytes = await recordVideoClip(page, 320, 240)
    expect(bytes.length).toBeGreaterThan(100)
    const makeVideo = (known: boolean) => {
      const assetId = known ? 'sized-stream' : 'unsized-stream'
      const name = known ? '已发布宽高的镜头.mp4' : '尚无宽高的镜头.mp4'
      const item: FinalResultItem = { id: assetId, assetId, mediaAssetId: assetId, name, kind: 'file',
        path: `交付/${name}`, mimeType: 'video/mp4', size: bytes.length, sha256: hash(bytes), ...(known ? { width: 320, height: 240 } : {}) }
      let release = (): void => undefined
      const ready = new Promise<void>(resolve => { release = resolve })
      const stream = { bytes, mimeType: item.mimeType, ready, requested: false, rangeRequested: false }
      streamedMedia.set(assetId, stream)
      return { item, stream, release }
    }
    const known = makeVideo(true), unknown = makeVideo(false)
    const extra = { ...known.item, id: 'extra-video', assetId: 'extra-video', mediaAssetId: 'extra-video', name: '额外镜头.mp4', path: '交付/额外镜头.mp4' }
    const extraStream = { ...known.stream, ready: Promise.resolve() }
    streamedMedia.set(extra.assetId, extraStream)
    const delivery = deliveries()
    const rail = delivery.getByRole('group', { name: '批量音视频缩略图', exact: true })
    const thumb = (index: number, item: FinalResultItem) => rail.getByRole('button', { name: `查看第 ${index} 项：${item.name}`, exact: true })
    const card = (item: FinalResultItem) => delivery.locator(`[data-media-asset-id="${item.mediaAssetId}"]`)
    const size = (stage: Locator) => stage.evaluate(el => {
      const { width, height } = el.getBoundingClientRect()
      return { width, height }
    })
    try {
      result = { ...result, items: [unknown.item, known.item] }
      await page.reload()
      const knownCard = card(known.item)
      await knownCard.scrollIntoViewIfNeeded()
      const knownPlayer = knownCard.locator('video')
      const knownStage = knownCard.locator('.media-asset-player__stage')
      await expect.poll(() => known.stream.requested).toBe(true)
      await expect(knownPlayer).toBeVisible()
      expect(await knownPlayer.evaluate((video: HTMLVideoElement) => video.readyState)).toBe(0)
      const reserved = await size(knownStage)
      expect(reserved.height).toBeGreaterThan(150)
      await expect(knownStage).toHaveCSS('aspect-ratio', '1.33333 / 1')
      known.release()
      await expect.poll(() => knownPlayer.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(320)
      const settled = await size(knownStage)
      expect(Math.abs(settled.height - reserved.height)).toBeLessThanOrEqual(2)
      expect(Math.abs(settled.width - reserved.width)).toBeLessThanOrEqual(2)
      expect(await knownPlayer.evaluate((video: HTMLVideoElement) => video.controls)).toBe(false)
      const hud = knownCard.locator('.video-player__hud')
      const actions = knownCard.locator('.video-player__actions')
      const play = knownCard.getByRole('button', { name: `播放视频：${known.item.name}`, exact: true })
      const pause = knownCard.getByRole('button', { name: `暂停视频：${known.item.name}`, exact: true })
      const mute = knownCard.getByRole('button', { name: `静音：${known.item.name}`, exact: true })
      await expect(knownPlayer).toHaveAttribute('data-frame-ready', 'true')
      await expect(hud).toContainText(known.item.name)
      await expect(hud).toContainText('MP4 ·')
      await expect(knownCard.getByRole('button', { name: `另存 ${known.item.name}`, exact: true })).toBeEnabled()

      await knownStage.hover()
      await expect(hud).toHaveCSS('opacity', '1')
      await expect(actions).toHaveCSS('opacity', '1')
      await play.click()
      const timeBeforeLeave = await knownPlayer.evaluate((video: HTMLVideoElement) => video.currentTime)
      await thumb(1, unknown.item).hover()
      await expect(hud).toHaveCSS('pointer-events', 'none')
      await expect(actions).toHaveCSS('pointer-events', 'none')
      await expect.poll(() => knownPlayer.evaluate((video: HTMLVideoElement) => video.paused ? -1 : video.currentTime)).toBeGreaterThan(timeBeforeLeave + 0.03)
      await expect(hud).toHaveCSS('opacity', '0')
      await expect(actions).toHaveCSS('opacity', '0')
      await expect(pause).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(mute).toBeFocused()
      await expect(hud).toHaveCSS('opacity', '1')
      await expect(actions).toHaveCSS('pointer-events', 'auto')
      await page.keyboard.press('Space')
      expect(await knownPlayer.evaluate((video: HTMLVideoElement) => video.muted)).toBe(true)
      await knownStage.hover()
      await pause.click()
      await expect.poll(() => knownPlayer.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true)
      await knownCard.getByRole('button', { name: `取消静音：${known.item.name}`, exact: true }).click()
      expect(await knownPlayer.evaluate((video: HTMLVideoElement) => video.muted)).toBe(false)
      const slider = knownCard.getByRole('slider', { name: `调整视频进度：${known.item.name}`, exact: true })
      await dragPlayback(page, slider, knownPlayer, 0.2, 0.7)
      await slider.press('Home')
      await expect.poll(() => knownPlayer.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeLessThan(0.03)
      await dragPlayback(page, slider, knownPlayer, 0.1, 0.65)
      await expect(hud).toHaveCSS('opacity', '1')
      await expect(knownPlayer).toHaveCSS('object-fit', 'contain')
      const screenshot = info.outputPath('chat-video-player.png')
      await knownStage.screenshot({ path: screenshot, animations: 'disabled' })
      await info.attach('对话共享视频播放器', { path: screenshot, contentType: 'image/png' })

      await knownCard.getByRole('button', { name: '视频播放选项', exact: true }).click()
      await page.getByRole('menuitem', { name: '播放速度 1.5×', exact: true }).click()
      expect(await knownPlayer.evaluate((video: HTMLVideoElement) => video.playbackRate)).toBe(1.5)
      await knownCard.getByRole('button', { name: '全屏', exact: true }).click()
      await expect(knownCard.locator('.video-player:fullscreen')).toHaveCount(1)
      await expect(hud).toBeVisible()
      await knownCard.getByRole('button', { name: '退出全屏', exact: true }).click()
      await expect(knownCard.locator('.video-player:fullscreen')).toHaveCount(0)

      await thumb(1, unknown.item).click()
      const unknownCard = card(unknown.item)
      const unknownPlayer = unknownCard.locator('video')
      const unknownStage = unknownCard.locator('.media-asset-player__stage')
      await unknownCard.scrollIntoViewIfNeeded()
      await expect.poll(() => unknown.stream.requested).toBe(true)
      await expect(unknownPlayer).toBeAttached()
      await expect(unknownPlayer).toBeHidden()
      await expect(unknownCard.getByRole('status')).toContainText('正在读取视频尺寸')
      const unknownPlay = unknownCard.getByRole('button', { name: `播放视频：${unknown.item.name}`, exact: true })
      await expect(unknownPlay).toHaveCount(0)
      expect(await unknownPlayer.evaluate((video: HTMLVideoElement) => [video.readyState, video.controls])).toEqual([0, false])
      const unknownReserved = await size(unknownStage)
      expect(Math.abs(unknownReserved.height - reserved.height)).toBeLessThanOrEqual(2)
      unknown.release()
      await expect(unknownPlayer).toBeVisible()
      await expect(unknownPlay).toBeVisible()
      expect(await unknownPlayer.evaluate((video: HTMLVideoElement) => [video.videoWidth, video.videoHeight, video.controls])).toEqual([320, 240, false])
      const revealed = await size(unknownStage)
      expect(Math.abs(revealed.height - unknownReserved.height)).toBeLessThanOrEqual(2)
      expect(Math.abs(revealed.width - unknownReserved.width)).toBeLessThanOrEqual(2)

      await thumb(2, known.item).click()
      await expect.poll(() => knownPlayer.evaluate((video: HTMLVideoElement) => video.seeking || !video.paused || !video.duration
        ? 1 : Math.abs(video.currentTime / video.duration - 0.65))).toBeLessThan(0.08)
      result = { ...result, items: [extra, known.item] }
      await page.reload()
      await knownCard.scrollIntoViewIfNeeded()
      const preview = thumb(1, extra).locator('img')
      await expect(preview).toBeVisible()
      await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
      expect(extraStream.requested).toBe(true)
      extraStream.requested = false
      await page.reload()
      await knownCard.scrollIntoViewIfNeeded()
      await expect(knownPlayer).toHaveAttribute('data-frame-ready', 'true')
      await expect(preview).toBeVisible()
      await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
      expect(extraStream.requested).toBe(false)
      await expect(rail.locator('video, audio')).toHaveCount(0)

      // Use a different asset id so the unified gallery also exercises a cache miss.
      const mixed = { ...extra, id: 'mixed-extra', mediaAssetId: 'mixed-extra', assetId: 'mixed-extra' }
      const bytes = png(192, 108, [40, 110, 190, 255])
      const image: FinalResultItem = { id: 'poster-test', assetId: 'poster-test', kind: 'image', name: '封面.png',
        path: '交付/封面.png', mimeType: 'image/png', size: bytes.length, sha256: hash(bytes) }
      assets.set(image.assetId, { name: image.name, bytes, mimeType: image.mimeType, kind: 'image' })
      streamedMedia.set(mixed.assetId, extraStream)
      result = { ...result, presentation: 'generated-image', items: [image, mixed, extra, known.item] }
      await page.reload()
      await knownCard.scrollIntoViewIfNeeded()
      const unified = delivery.getByRole('group', { name: '融合媒体缩略图' })
      for (const index of [2, 3, 4]) {
        const button = unified.getByRole('button', { name: new RegExp(`查看第 ${index} 项：`) })
        await button.scrollIntoViewIfNeeded()
        await expect(button.locator('img')).toBeVisible()
        await expect(button).toHaveAttribute('aria-pressed', String(index === 4))
      }
      expect(extraStream.requested).toBe(true)
      await expect(unified.locator('video, audio')).toHaveCount(0)
    } finally {
      assets.delete('poster-test')
      streamedMedia.delete('mixed-extra')
      streamedMedia.delete(extra.assetId)
      known.release(); unknown.release()
      result = originalResult
      streamedMedia.delete(known.item.assetId); streamedMedia.delete(unknown.item.assetId)
    }
  })

  test('多项流式音视频与图片同款布局，默认最新且可见视频自动生成缩略图', async ({}, info) => {
    test.skip(!await page.evaluate(mime => MediaRecorder.isTypeSupported(mime), VIDEO_CLIP_MIME), '当前 Electron 无法合成 MP4 夹具')
    await closeWorkspace()
    const originalResult = result
    const clip = await recordVideoClip(page, 320, 240)
    const images: FinalResultItem[] = Array.from({ length: 2 }, (_, index) => {
      const id = `mixed-gallery-image-${index}`, name = `分镜-${index + 1}.png`
      const bytes = png(192, 108, [40, 110 + index * 70, 190, 255])
      assets.set(id, { name, bytes, mimeType: 'image/png', kind: 'image' })
      return { id, assetId: id, name, kind: 'image', mimeType: 'image/png', path: `交付/${name}`, size: bytes.length, sha256: hash(bytes) }
    })
    const media: FinalResultItem[] = Array.from({ length: 6 }, (_, index) => {
      const id = `mixed-gallery-media-${index}`, video = index % 2 === 1
      const name = video ? `生成镜头-第 ${index + 1} 项.mp4` : `分镜旁白-第 ${index + 1} 项.wav`
      const bytes = video ? clip : wavClip(440 + index * 55), mimeType = video ? 'video/mp4' : 'audio/wav'
      assets.set(id, { name, bytes, mimeType, kind: 'file' })
      streamedMedia.set(id, { bytes, mimeType, ready: Promise.resolve(), requested: false, rangeRequested: false })
      return { id, assetId: id, mediaAssetId: id, name, kind: 'file', mimeType, path: `交付/${name}`, size: bytes.length,
        sha256: hash(bytes), ...(video ? { width: 320, height: 240 } : {}) }
    })
    const originalWindow = await app!.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return { content: window.getContentSize(), minimum: window.getMinimumSize() }
    })
    const resize = async (width: number): Promise<void> => {
      await app!.evaluate(({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(520, 600)
        window.setContentSize(width, 1000)
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    }
    const delivery = deliveries()
    const rail = delivery.getByRole('group', { name: '批量音视频缩略图', exact: true })
    const imageRail = delivery.getByRole('group', { name: '批量图片缩略图', exact: true })
    const main = delivery.locator('figure.work-final-deliverables__media')
    const thumb = (index: number): Locator => rail.getByRole('button', { name: `查看第 ${index + 1} 项：${media[index].name}`, exact: true })
    const received = (): string[] => media.filter(item => streamedMedia.get(item.assetId)?.requested).map(item => item.assetId)
    const selected = async (index: number): Promise<void> => {
      await expect(rail.locator('[aria-pressed="true"]')).toHaveCount(1)
      await expect(thumb(index)).toHaveAttribute('aria-pressed', 'true')
      await expect(thumb(index)).toHaveAttribute('tabindex', '0')
      await expect(main).toHaveAttribute('data-final-result-item', media[index].id)
      const player = main.locator(index % 2 ? 'video' : 'audio')
      await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.readyState)).toBeGreaterThan(0)
      await expect(delivery.locator('video, audio')).toHaveCount(1)
      expect(streamedMedia.get(media[index].assetId)?.rangeRequested).toBe(true)
    }
    const expectMatchingLayout = async (wide: boolean, kind: 'video' | 'audio'): Promise<void> => {
      await expect.poll(() => delivery.evaluate((section, kind) => {
        const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1
        const measure = (label: string) => {
          const rail = section.querySelector<HTMLElement>(`[aria-label="${label}"]`)!
          const figure = rail.previousElementSibling!
          const stage = figure.querySelector<HTMLElement>('.work-delivery-gallery__stage')!
          const caption = figure.querySelector<HTMLElement>('figcaption')!
          const selectedThumb = rail.querySelector<HTMLElement>('[aria-pressed="true"]')!
          const unselectedThumb = rail.querySelector<HTMLElement>('[aria-pressed="false"]')!
          const preview = stage.getBoundingClientRect(), track = rail.getBoundingClientRect()
          const styles = getComputedStyle(stage), railStyles = getComputedStyle(rail)
          const selectedStyle = getComputedStyle(selectedThumb), unselectedStyle = getComputedStyle(unselectedThumb)
          const gap = parseFloat(getComputedStyle(rail.parentElement!).gap)
          const captionGap = caption.getBoundingClientRect().top - preview.bottom
          return {
            stage, preview, captionGap, gap,
            radius: styles.borderTopLeftRadius, background: styles.backgroundColor,
            direction: railStyles.flexDirection,
            railAligned: railStyles.flexDirection === 'column'
              ? near(track.left - preview.right, gap) && near(track.top, preview.top) && track.height <= preview.height + 1
              : near(track.top - figure.getBoundingClientRect().bottom, gap) && near(track.left, preview.left) && near(track.width, preview.width),
            thumbHeight: selectedThumb.getBoundingClientRect().height,
            border: selectedStyle.borderTopColor, fill: selectedStyle.backgroundColor,
            highlighted: selectedStyle.borderTopColor !== unselectedStyle.borderTopColor && selectedStyle.boxShadow !== 'none'
          }
        }
        const image = measure('批量图片缩略图'), media = measure('批量音视频缩略图')
        const player = media.stage.querySelector<HTMLElement>('.media-asset-player')!
        const innerStage = player.querySelector<HTMLElement>('.media-asset-player__stage')!
        const playerBounds = player.getBoundingClientRect(), innerBounds = innerStage.getBoundingClientRect()
        const playerStyle = getComputedStyle(player), innerStyle = getComputedStyle(innerStage)
        const video = innerStage.querySelector('video')
        const audio = innerStage.querySelector('.audio-player audio')
        const progress = innerStage.querySelector('.audio-player [data-media-scrubber]')?.getBoundingClientRect()
        const options = innerStage.querySelector('.audio-player [aria-label="音频播放选项"]')?.getBoundingClientRect()
        const transparent = 'rgba(0, 0, 0, 0)'
        return {
          directions: [image.direction, media.direction],
          stageSize: image.preview.height >= 168 && near(image.preview.left, media.preview.left)
            && near(image.preview.width, media.preview.width) && near(image.preview.height, media.preview.height),
          stageSkin: parseFloat(image.radius) > 0 && image.radius === media.radius
            && image.background !== transparent && image.background === media.background,
          railAligned: image.railAligned && media.railAligned && image.gap > 0 && near(image.gap, media.gap),
          selectedStyle: image.highlighted && media.highlighted && image.border === media.border
            && image.fill === media.fill && near(image.thumbHeight, media.thumbHeight),
          captionGap: image.captionGap > 0 && near(image.captionGap, media.captionGap),
          playerFillsStage: near(playerBounds.width, media.preview.width) && near(playerBounds.height, media.preview.height),
          controlsFit: kind === 'video' ? !!video && near(innerBounds.width, media.preview.width)
            && near(innerBounds.height, media.preview.height) && getComputedStyle(video).objectFit === 'contain'
            : !!audio && !audio.controls && !!progress && !!options && progress.width > 20
              && progress.left >= media.preview.left && options.right <= media.preview.right + 1,
          singleFrame: playerStyle.borderTopStyle === 'none' && playerStyle.backgroundColor === transparent
            && innerStyle.backgroundColor === transparent && innerStyle.boxShadow === 'none'
            && (!video || getComputedStyle(video.closest('.video-player')!).backgroundColor === transparent)
        }
      }, kind)).toEqual({
        directions: wide ? ['column', 'column'] : ['row', 'row'],
        stageSize: true, stageSkin: true, railAligned: true, selectedStyle: true, captionGap: true,
        playerFillsStage: true, controlsFit: true, singleFrame: true
      })
    }
    try {
      result = { ...result, presentation: 'generated-image', items: [...images, ...media] }
      await resize(1440)
      await page.reload()
      await main.scrollIntoViewIfNeeded()
      await expect(rail.getByRole('button')).toHaveCount(6)
      await expect(rail.locator('small')).toHaveText(['1', '2', '3', '4', '5', '6'])
      await expect(rail.locator('video, audio')).toHaveCount(0)
      await expect(delivery.locator('details')).toHaveCount(0)
      await selected(5)
      await expect(thumb(0).locator('svg')).toHaveCount(1)
      for (const index of [1, 3]) {
        await thumb(index).scrollIntoViewIfNeeded()
        await expect(thumb(index).locator('img')).toBeVisible()
      }
      expect(received()).toEqual([media[1].assetId, media[3].assetId, media[5].assetId])
      const thumbnail = thumb(5).locator('img')
      await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => {
        const { width, height } = image.getBoundingClientRect()
        if (!image.complete || !image.naturalWidth || width <= 20 || height <= 20) return 'no thumbnail'
        const sample = document.createElement('canvas')
        sample.width = sample.height = 1
        const context = sample.getContext('2d')!
        context.drawImage(image, Math.floor(image.naturalWidth / 2), Math.floor(image.naturalHeight / 2), 1, 1, 0, 0, 1, 1)
        const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
        return alpha === 255 && green < 30 && Math.max(red, blue) > 220 ? 'video frame' : `rgba(${red}, ${green}, ${blue}, ${alpha})`
      })).toBe('video frame')
      expect(await main.locator('video').evaluate((video: HTMLVideoElement) => video.paused)).toBe(true)

      const screenshot = async (gallery: Locator, name: string): Promise<void> => {
        const path = info.outputPath(`${name}.png`)
        await gallery.screenshot({ path, animations: 'disabled' })
        await info.attach(name, { path, contentType: 'image/png' })
      }
      for (const width of [1440, 560]) {
        await resize(width)
        const wide = width === 1440
        const layout = wide ? 'wide' : 'narrow'
        await expect.poll(() => delivery.evaluate(element => element.clientWidth > 459)).toBe(wide)
        await expectMatchingLayout(wide, 'video')
        await screenshot(main.locator('..'), `chat-video-gallery-${layout}`)

        await thumb(0).click()
        await selected(0)
        await expectMatchingLayout(wide, 'audio')
        await expect(thumbnail).toBeAttached()
        expect(received()).toEqual([0, 1, 3, 5].map(i => media[i].assetId))
        const audio = main.locator('.audio-player audio')
        const name = media[0].name
        const slider = main.getByRole('slider', { name: `调整音频进度：${name}`, exact: true })
        if (wide) {
          await screenshot(main.locator('..'), 'chat-audio-gallery-wide')
          await screenshot(imageRail.locator('..'), 'chat-image-gallery-wide')
          await main.getByRole('button', { name: `播放音频：${name}`, exact: true }).click()
          await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused ? 0 : element.currentTime)).toBeGreaterThan(0.1)
          await main.getByRole('button', { name: `暂停音频：${name}`, exact: true }).click()
          await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.paused)).toBe(true)
          await main.getByRole('button', { name: `静音：${name}`, exact: true }).click()
          expect(await audio.evaluate((element: HTMLAudioElement) => element.muted)).toBe(true)
          await main.getByRole('button', { name: `取消静音：${name}`, exact: true }).click()
          expect(await audio.evaluate((element: HTMLAudioElement) => element.muted)).toBe(false)

          await main.getByRole('button', { name: '音频播放选项', exact: true }).click()
          const options = page.getByRole('dialog', { name: '音频播放选项', exact: true })
          const volume = options.getByRole('slider', { name: '音量', exact: true })
          await volume.press('Home')
          await volume.press('ArrowRight')
          await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.volume)).toBeCloseTo(0.01, 2)
          await options.getByRole('combobox', { name: '播放速度', exact: true }).selectOption('1.25')
          await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.playbackRate)).toBe(1.25)
          await page.keyboard.press('Escape')
          await expect(options).toHaveCount(0)
          await dragPlayback(page, slider, audio, 0.2, 0.65)

          const destination = info.outputPath('saved-chat-audio.wav')
          await app!.evaluate(({ dialog }, filePath) => {
            Object.assign(globalThis, { chatAudioSaveDialog: dialog.showSaveDialog })
            dialog.showSaveDialog = async () => ({ canceled: false, filePath })
          }, destination)
          try {
            await main.getByRole('button', { name: `另存 ${name}`, exact: true }).click()
            await expect.poll(() => existsSync(destination) ? hash(readFileSync(destination)) : null).toBe(media[0].sha256)
          } finally {
            await app!.evaluate(({ dialog }) => {
              dialog.showSaveDialog = (globalThis as unknown as { chatAudioSaveDialog: typeof dialog.showSaveDialog }).chatAudioSaveDialog
            })
          }
        } else {
          await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.seeking || !element.paused || !element.duration
            ? 1 : Math.abs(element.currentTime / element.duration - 0.65))).toBeLessThan(0.08)
          await screenshot(main.locator('..'), 'chat-audio-gallery-narrow')
        }
        await thumb(0).press('End')
        await expect(thumb(5)).toBeFocused()
        await selected(5)
      }

      await thumb(5).press('ArrowLeft')
      await expect(thumb(4)).toBeFocused()
      await selected(4)
      expect(received()).toEqual([0, 1, 3, 4, 5].map(i => media[i].assetId))
      await expect(rail.locator('video, audio')).toHaveCount(0)

      await resize(1440)
      const canvasAudio = media[4]
      await main.locator('figcaption').getByRole('button', { name: `在画布中查看 ${canvasAudio.name}`, exact: true }).click()
      await activeCanvas(page)
      const card = canvasRegion(page).getByRole('group', { name: `音频：${canvasAudio.name}`, exact: true })
      await expect(card).toHaveClass(/is-selected/)
      const inlineAudio = card.locator('.audio-player audio')
      await expect.poll(() => inlineAudio.evaluate((audio: HTMLAudioElement) => audio.readyState)).toBeGreaterThan(0)
      await card.getByRole('button', { name: `播放音频：${canvasAudio.name}`, exact: true }).click()
      await expect.poll(() => inlineAudio.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(false)
      await card.hover()
      await card.getByRole('button', { name: `预览 ${canvasAudio.name}`, exact: true }).click()

      const audioPreview = page.getByRole('dialog', { name: canvasAudio.name, exact: true })
      await expect(audioPreview.getByText(canvasAudio.name, { exact: true })).toHaveCount(1)
      await expect.poll(() => inlineAudio.evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true)
      const previewAudio = audioPreview.locator('.audio-player audio')
      await expect.poll(() => previewAudio.evaluate((audio: HTMLAudioElement) => audio.duration)).toBeCloseTo(2, 1)
      expect(await previewAudio.evaluate((audio: HTMLAudioElement) => audio.controls)).toBe(false)
      await expect(audioPreview.getByRole('button', { name: `另存 ${canvasAudio.name}`, exact: true })).toBeEnabled()
      await audioPreview.getByRole('button', { name: '音频播放选项', exact: true }).click()
      const previewOptions = page.getByRole('dialog', { name: '音频播放选项', exact: true })
      await expect(previewOptions.getByRole('slider', { name: '音量', exact: true })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(previewOptions).toHaveCount(0)
      await expect(audioPreview).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(audioPreview).toHaveCount(0)
      await closeWorkspace()
    } finally {
      result = originalResult
      for (const item of [...images, ...media]) {
        streamedMedia.delete(item.assetId)
        assets.delete(item.assetId)
      }
      await app!.evaluate(({ BrowserWindow }, { content, minimum }) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(minimum[0], minimum[1])
        window.setContentSize(content[0], content[1])
      }, originalWindow)
    }
  })

  test('对话交付组从第 9 张原图连续翻到第 11 张，有无画布均按清单导航', async () => {
    await closeWorkspace()
    const originalResult = result
    const batch: FinalResultItem[] = Array.from({ length: 11 }, (_, index) => {
      const id = `delivery-navigation-${index + 1}`, name = `连续交付-${index + 1}.png`
      const bytes = png(192, 108, [(index + 1) * 10, 132, 156, 255])
      assets.set(id, { name, bytes, mimeType: 'image/png', kind: 'image' })
      return { id, assetId: id, name, kind: 'image', mimeType: 'image/png', path: `交付/${name}`,
        size: bytes.length, sha256: hash(bytes), imageFrame: { index: index + 1, prompt: `分镜 ${index + 1}`, inputAssetIds: [] } }
    })
    try {
      result = { ...result, presentation: 'generated-image', items: batch }

      const checkNavigation = async (): Promise<void> => {
        const delivery = deliveries()
        const ninth = batch[8]
        await delivery.getByRole('button', { name: `查看第 9 张：${ninth.name}`, exact: true }).click()
        await delivery.locator('figure[data-final-result-kind="image"]')
          .getByRole('button', { name: `查看原图：${ninth.name}`, exact: true }).click()
        for (const index of [8, 9, 10]) {
          const item = batch[index], viewer = page.getByRole('dialog', { name: item.name, exact: true })
          await expect(viewer.getByLabel(`图片位置 ${index + 1} / 11`, { exact: true })).toBeVisible()
          await expect.poll(() => viewer.locator('.image-editor__surface > img').evaluate(element => {
            if (!(element instanceof HTMLImageElement) || !element.complete || !element.naturalWidth) return null
            const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1
            canvas.getContext('2d')!.drawImage(element, 0, 0, 1, 1)
            return [...canvas.getContext('2d')!.getImageData(0, 0, 1, 1).data]
          })).toEqual([(index + 1) * 10, 132, 156, 255])
          const next = viewer.getByRole('button', { name: '下一张', exact: true })
          if (index === 10) await expect(next).toBeDisabled()
          else await next.click()
        }
        const last = page.getByRole('dialog', { name: batch[10].name, exact: true })
        await page.keyboard.press('ArrowRight'); await expect(last).toBeVisible()
        await last.getByRole('button', { name: '上一张', exact: true }).click()
        await expect(page.getByRole('dialog', { name: batch[9].name, exact: true })).toBeVisible()
        await page.keyboard.press('ArrowLeft')
        const ninthViewer = page.getByRole('dialog', { name: ninth.name, exact: true })
        await expect(ninthViewer).toBeVisible()
        await page.keyboard.press('Escape'); await expect(ninthViewer).toHaveCount(0)
      }

      await page.reload()
      await checkNavigation()
      await showCanvas(page)
      await expect(canvasRegion(page).locator('[data-canvas-node="image"]')).toHaveCount(11)
      await checkNavigation()
    } finally {
      result = originalResult
      for (const item of batch) assets.delete(item.assetId)
    }
  })

  test('同轮 205 帧可翻到末图并打开原图，办公交付仍保留', async ({}, info) => {
    await closeWorkspace()
    const count = 205, width = 192, height = 108
    const batch: FinalResultItem[] = Array.from({ length: count }, (_, index) => {
      const id = `gallery-${index + 1}`, name = `生成图-${index + 1}.png`
      const frameWidth = index === count - 2 ? width * 2 : index === count - 3 ? width / 2 : width
      const durationMs = index === count - 1 ? 25_000 : index === count - 2 ? 11_000 : undefined
      const bytes = png(frameWidth, height, [index + 1, 132, 156, 255])
      const asset: Asset = { name, bytes, mimeType: 'image/png', kind: 'image' }
      assets.set(id, asset)
      return { id, assetId: id, name, kind: asset.kind, mimeType: asset.mimeType, path: `交付/${name}`,
        size: bytes.length, sha256: hash(bytes), imageFrame: { index: index + 1, prompt: `分镜 ${index + 1}`, inputAssetIds: [], durationMs } }
    })
    expect(new Set(batch.slice(-3).map(item => item.size)).size).toBe(3)
    result = { ...result, presentation: 'generated-image', items: [...batch, ...result.items.filter(item => item.kind === 'file')] }
    await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
    await page.reload()

    const delivery = deliveries(), main = delivery.locator('figure[data-final-result-kind="image"]')
    const rail = delivery.getByRole('group', { name: '批量图片缩略图', exact: true })
    const selected = rail.locator('button[aria-pressed="true"]')
    const last = batch[count - 1]
    const lastThumb = rail.getByRole('button', { name: `查看第 ${count} 张：${last.name}`, exact: true })
    await expect(delivery.locator('article')).toHaveCount(officeIds.length)
    await expect(row('pdf').getByRole('button', { name: `预览 ${names.pdf}`, exact: true })).toBeEnabled()
    await expect(rail.getByRole('button')).toHaveCount(count)
    await expect(main).toHaveCount(1); await expect(main).toHaveAttribute('data-final-result-item', last.id)
    await expect(main.getByText(`${count} / ${count}`, { exact: true })).toBeVisible()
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
    const expectCaption = async (item: FinalResultItem, elapsed?: string): Promise<void> => {
      await expect(main).toHaveAttribute('data-final-result-item', item.id)
      const caption = main.locator('figcaption')
      await expect(caption.getByText(`${item.size} B`, { exact: true })).toBeVisible()
      const timing = caption.getByText(/^本帧请求耗时/)
      if (elapsed === undefined) await expect(timing).toHaveCount(0)
      else await expect(timing).toHaveText(`本帧请求耗时 ${elapsed}`)
    }
    await expectCaption(last, '25秒')
    await selected.press('ArrowUp')
    await expectCaption(batch[count - 2], '11秒')
    await selected.press('ArrowUp')
    await expectCaption(batch[count - 3])
    await selected.press('End')
    await expectCaption(last, '25秒')
    const readsBeforeGallery = reads.length
    const screenshot = info.outputPath('final-delivery-large-gallery.png')
    await delivery.screenshot({ path: screenshot, animations: 'disabled' })
    await info.attach(`${count} 张图片的交付图集`, { path: screenshot, contentType: 'image/png' })
    // 会话图集浏览和切换期间只读缩略图，不触发任何原图读取
    expect(reads.slice(readsBeforeGallery)).toEqual([])
    expect(reads.filter(id => id.startsWith('gallery-'))).toEqual([])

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
    expect(reads.filter(id => id.startsWith('gallery-'))).toEqual([last.assetId])
    await page.keyboard.press('Escape'); await expect(viewer).toHaveCount(0)
  })
})
