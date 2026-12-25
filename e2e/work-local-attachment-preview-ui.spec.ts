/** Embedded Electron regression: pasted and historical attachments resolve through
 * the owning session, whether or not a local project is selected or bound.
 * Actual project file/directory references still open local files.
 * Build first; run serially with --config e2e/config/playwright.work-local-attachment-preview.config.ts. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { ATTACHMENTS_DIRECTORY } from '../src/shared/attachments'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const token = 'work-local-attachment-fixture', modelId = 'local-attachment-model'
const homeId = 'work-home-692a5914-8bdb-4613-9801-051398088ede'
const historyId = 'work-attachment-preview-history'
const manifest = { version: '2.0.0', buildId: `sha256:${'e'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1 }
interface StoredFile { path: string; name: string; type: string; size: number; attachmentId?: string }
interface HomeState { homeSessionId: string; homeWorkspacePath: string | null; homeDraft: string; homeAttachments: StoredFile[]; homeMentions: Array<{ attachmentId?: string; displayText: string; source?: string; path?: string }> }
interface ClipboardSnapshot { text: string; html: string; rtf: string; image: string | null }
const independent = process.env.AETHER_TEST_INDEPENDENT_ATTACHMENTS === '1'
let currentQueries = 0
let independentWrites = 0
let rejectUpload = false
const attempted: string[] = []
const errors: string[] = [], directories: Array<{ sessionId: string; root: string }> = []
type FileRead = { sessionId: string; path: string; root: string }
const contentReads: FileRead[] = [], infoReads: FileRead[] = [], downloads: FileRead[] = [], thumbnails: FileRead[] = []
const fileWrites: FileRead[] = []
const missingReads: string[] = [], bindings = new Map<string, string>()
let history: EngineHistoryRow[] = [], legacyHistory = false
const bindingEpoch = (owner: string): string | undefined => owner === historyId && legacyHistory ? undefined : `local-preview-${owner}`
let app: ElectronApplication | undefined, page: Page, fixture = '', project = '', savedClipboard: ClipboardSnapshot | undefined
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
function scratch(owner: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(owner)) throw new Error(`Invalid scratch session: ${owner}`)
  const path = join(fixture, 'scratch', owner); mkdirSync(path, { recursive: true }); return path
}
function sessionRoot(owner: string): string { return bindings.get(owner) ?? scratch(owner) }
function inside(directory: string, candidate: string): string {
  const target = resolve(directory, candidate), rel = relative(directory, target)
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) throw new Error(`Unsafe fixture file: ${target}`)
  return target
}
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, owner = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const bytes = Buffer.concat(chunks)
  if (path === '/api/v1/attachments/capabilities') {
    if (!independent) response.writeHead(404)
    response.end(envelope({ independent })); return
  }
  if (path === '/api/v1/workspace/current') {
    currentQueries++
    response.end(envelope({ workspaceRoot: sessionRoot(owner), bindingEpoch: 'preview-epoch' })); return
  }
  if (['/api/v1/workspace/upload', '/api/v1/attachments'].includes(path) && request.method === 'POST') {
    if (path === '/api/v1/attachments') independentWrites++
    const form = await new Request('http://fixture/upload', {
      method: 'POST',
      headers: { 'content-type': String(request.headers['content-type'] ?? '') },
      body: Uint8Array.from(bytes)
    }).formData()
    const blob = form.get('file'), id = form.get('sessionId'), candidate = form.get('path')
    if (!blob || typeof blob === 'string' || typeof id !== 'string' || typeof candidate !== 'string') throw new Error('Invalid scratch image upload')
    const directory = sessionRoot(id), target = inside(directory, candidate)
    if (!/^work-home-[a-z0-9-]+$/i.test(id) || directory === project) throw new Error('Invalid scratch image write')
    attempted.push(candidate)
    if (rejectUpload) {
      response.end(JSON.stringify({ code: 50000, message: 'Failed to upload file: Resource is busy: workspace session; owner pid=123' })); return
    }
    if (attempted.length === 5) {
      response.end(JSON.stringify({ code: 40901, message: 'WORKSPACE_LEASE_BUSY' })); return
    }
    const uploaded = Buffer.from(await blob.arrayBuffer())
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, uploaded)
    fileWrites.push({ sessionId: id, path: candidate, root: directory })
    response.end(envelope({ path: candidate, size: uploaded.length })); return
  }
  const parsed: unknown = bytes.length ? JSON.parse(bytes.toString('utf8')) : {}, input = isRecord(parsed) ? parsed : {}
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/browser/hosts', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (path === '/api/v1/workspace/bind') {
    const id = String(input.sessionId), workspaceRoot = String(input.workspaceRoot)
    if (id === homeId) throw new Error('Preview must not bind the unsent home draft to its selected local project')
    bindings.set(id, workspaceRoot); response.end(envelope({ workspaceRoot })); return
  }
  if (path === '/api/v1/workspace/file' && request.method === 'POST') {
    const id = String(input.sessionId), directory = sessionRoot(id), candidate = String(input.path), target = inside(directory, candidate)
    if (!/^work-home-[a-z0-9-]+$/i.test(id) || directory === project || input.encoding !== 'base64' || typeof input.content !== 'string') throw new Error('Invalid scratch image write')
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, Buffer.from(input.content, 'base64'))
    fileWrites.push({ sessionId: id, path: candidate, root: directory }); response.end(envelope({ path: target })); return
  }
  if (path === '/api/v1/workspace/file/download' || path === '/api/v1/workspace/file/thumbnail') {
    const directory = sessionRoot(owner), candidate = url.searchParams.get('path') ?? '', epoch = bindingEpoch(owner)
    const thumbnail = path.endsWith('/thumbnail')
    if (request.method !== 'GET' || isAbsolute(candidate) || url.searchParams.get('expectedRoot') !== (epoch ? directory : null) ||
        url.searchParams.get('bindingEpoch') !== (epoch ?? null)) throw new Error('Image read did not match the session binding')
    const reads = thumbnail ? thumbnails : downloads
    reads.push({ sessionId: owner, path: candidate, root: directory })
    if (thumbnail && !epoch) {
      response.writeHead(404).end(JSON.stringify({ statusCode: 404, error: 'Not Found', message: `Route GET:${path} not found` })); return
    }
    const target = inside(candidate.startsWith(`${ATTACHMENTS_DIRECTORY}/`) ? scratch(owner) : directory, candidate)
    if (!existsSync(target)) { response.writeHead(404).end(JSON.stringify({ code: 40400, message: 'File not found' })); return }
    const data = readFileSync(target)
    response.writeHead(200, { 'content-type': thumbnail ? 'image/png' : 'application/octet-stream', 'content-length': data.length,
      ...(thumbnail ? { 'x-image-width': data.readUInt32BE(16), 'x-image-height': data.readUInt32BE(20) } : {}) }).end(data); return
  }
  if (path === '/api/v1/workspace/file/content' || path === '/api/v1/workspace/file/info') {
    const directory = sessionRoot(owner), candidate = url.searchParams.get('path') ?? '', epoch = bindingEpoch(owner)
    const target = inside(candidate.startsWith(`${ATTACHMENTS_DIRECTORY}/`) ? scratch(owner) : directory, candidate)
    if (!epoch && (url.searchParams.has('expectedRoot') || url.searchParams.has('bindingEpoch'))) throw new Error('Legacy image read used unsupported binding fields')
    const reads = path.endsWith('/info') ? infoReads : contentReads
    reads.push({ sessionId: owner, path: candidate, root: directory })
    if (!existsSync(target)) { missingReads.push(target); response.writeHead(404).end(JSON.stringify({ code: 40400, message: 'File not found', data: null })); return }
    const data = readFileSync(target)
    response.end(envelope(path.endsWith('/info') ? { workspacePath: target, size: data.length, isDirectory: false }
      : { content: data.toString('base64'), isBinary: true, totalSize: data.length, root: directory, bindingEpoch: epoch })); return
  }
  if (path === '/api/v1/workspace/directory') {
    const directory = sessionRoot(owner)
    directories.push({ sessionId: owner, root: directory })
    response.end(envelope({ root: directory, entries: [], bindingEpoch: bindingEpoch(owner) })); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  if (path === '/api/v1/chat/admission/receipt') { response.end(envelope({ protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation: ${path}`)
  const rows = owner === historyId ? history : []
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { ...manifest, instanceId: 'local-attachment-preview' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '本地附件测试模型', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: owner, source: 'persisted', eventId: null, finished: true, history: rows, projection: [], runs: [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/chat/status' ? { running: false, finished: true, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: [] }
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'local-preview', sessionId: owner, namespace: { id: 'test', generation: 'one' },
      transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 }, root: null, predecessor: null }
    : path === '/api/v1/conversation/display' ? { schemaVersion: 1, grouping: 'root',
      turns: rows.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: rows, loadedTurnIds: rows.map(row => row.id), revision: `${owner}-${rows.length}`, mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: false, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: owner }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: owner }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const composer = (): Locator => work().getByRole('textbox', { name: '任务目标', exact: true })
const thumbnail = (): Locator => work().locator('.attachment-strip .attach-chip__thumb')
async function home(): Promise<HomeState> {
  return page.evaluate(() => { window.dispatchEvent(new Event('blur')); return JSON.parse(localStorage.getItem('aether.work.state.v1') ?? '{}') as HomeState })
}
async function fixtureImage(width: number, height: number, color: string): Promise<string> {
  return page.evaluate(({ width, height, color }) => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height
    const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('Fixture canvas unavailable')
    ctx.fillStyle = color; ctx.fillRect(0, 0, width, height); ctx.fillStyle = '#ffffff'; ctx.fillRect(10, 10, 14, 14)
    return canvas.toDataURL('image/png')
  }, { width, height, color })
}
async function nativePasteImage(width: number, height: number, color: string): Promise<void> {
  const dataUrl = await fixtureImage(width, height, color)
  await app!.evaluate(({ clipboard, nativeImage }, src) => { clipboard.writeImage(nativeImage.createFromDataURL(src)) }, dataUrl)
  await composer().focus(); await page.keyboard.press('Control+V')
  if (rejectUpload) {
    const pending = page.getByTestId('pending-upload')
    await expect(pending).toContainText('工作区暂时繁忙')
    await expect(pending).not.toContainText('pid=')
    expect(fileWrites).toHaveLength(0)
    expect(attempted).toEqual(Array(4).fill(attempted[0]))
    rejectUpload = false
    await pending.getByText('重试', { exact: true }).click()
    await expect(pending).toHaveCount(0)
    // One manual retry, then a transient conflict recovers without another click.
    expect(attempted).toEqual(Array(6).fill(attempted[0]))
    expect(fileWrites).toHaveLength(1)
  }
  await expect(thumbnail()).toHaveCount(1); await expect(thumbnail()).toHaveJSProperty('naturalWidth', width)
  await expect(thumbnail()).toHaveJSProperty('naturalHeight', height)
  await expect.poll(async () => (await home()).homeAttachments.length).toBe(1)
}
async function inspectPreview(width: number, height: number, button = work().locator('.attachment-strip .attach-chip__image-btn')): Promise<void> {
  await button.click()
  const canvas = page.locator('.image-editor__canvas')
  await expect(canvas).toBeVisible(); await expect(canvas).toHaveJSProperty('width', width); await expect(canvas).toHaveJSProperty('height', height)
  await expect(page.locator('.image-editor').getByRole('button', { name: '复制图片', exact: true })).toBeEnabled()
  await page.locator('.modal--image-editor').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(canvas).toHaveCount(0)
}
async function inspectInlinePreview(width: number, height: number, pixel: number[], input = composer()): Promise<void> {
  await input.locator('.mention-chip--attachment').click()
  const dialog = page.locator('.modal--image-editor'), editor = dialog.locator('.image-editor')
  await expect(dialog).toBeVisible()
  await expect(page.locator('.modal-overlay').filter({ has: dialog })).toHaveAttribute('data-motion-state', 'open')
  await expect(editor.getByRole('toolbar', { name: '图片标注工具', exact: true })).toBeVisible()
  for (const name of ['画笔', '箭头', '矩形', '椭圆', '文字', '橡皮擦', '复制图片', '引用到会话']) {
    await expect(editor.getByRole('button', { name, exact: true })).toBeEnabled()
  }
  const image = editor.locator('.image-editor__surface > img')
  await expect(image).toHaveJSProperty('naturalWidth', width); await expect(image).toHaveJSProperty('naturalHeight', height)
  await expect(editor.locator('.image-editor__canvas')).toHaveJSProperty('width', width)
  await expect(editor.locator('.image-editor__canvas')).toHaveJSProperty('height', height)
  const pixels = await image.evaluate((element: HTMLImageElement) => {
    const canvas = document.createElement('canvas'); canvas.width = element.naturalWidth; canvas.height = element.naturalHeight
    const context = canvas.getContext('2d'); if (!context) throw new Error('Inline preview pixel probe unavailable')
    context.drawImage(element, 0, 0)
    return [[2, 2], [12, 12]].map(([x, y]) => [...context.getImageData(x, y, 1, 1).data])
  })
  expect(pixels).toEqual([pixel, [255, 255, 255, 255]])
  const bounds = await dialog.evaluate(element => ({ width: element.getBoundingClientRect().width,
    height: element.getBoundingClientRect().height, viewportWidth: innerWidth, viewportHeight: innerHeight }))
  expect(bounds.width).toBeGreaterThanOrEqual(bounds.viewportWidth - 2)
  expect(bounds.height).toBeGreaterThanOrEqual(bounds.viewportHeight - 2)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click(); await expect(dialog).toHaveCount(0)
}
async function expectInlineImage(input: Locator, width: number): Promise<void> {
  const reference = input.locator('.mention-chip--attachment'), image = reference.locator('img.mention-chip__thumbnail')
  await expect(reference).toHaveCount(1); await expect(image).toHaveCount(1)
  await expect(image).toHaveJSProperty('naturalWidth', width)
  const layout = await reference.evaluate(element => {
    const image = element.querySelector('img.mention-chip__thumbnail'), label = element.querySelector('.mention-chip__label')
    if (!image || !label) throw new Error('Missing inline image reference content')
    const bounds = image.getBoundingClientRect(), text = label.getBoundingClientRect()
    return { width: bounds.width, height: bounds.height, before: Boolean(image.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING), right: bounds.right, labelLeft: text.left }
  })
  expect(layout.before).toBe(true); expect(layout.right).toBeLessThanOrEqual(layout.labelLeft + 1)
  expect(layout.width).toBeGreaterThan(0); expect(layout.width).toBeLessThanOrEqual(22)
  expect(layout.height).toBeGreaterThan(0); expect(layout.height).toBeLessThanOrEqual(22)
}
async function inspectPicker(width: number): Promise<void> {
  await composer().focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('@')
  const picker = page.locator('.mention-ref-picker:visible')
  await expect(picker.getByRole('group', { name: '当前附件', exact: true })).toBeVisible()
  await expect(picker.locator('.attachment-ref-picker__preview img')).toHaveJSProperty('naturalWidth', width)
  await picker.getByRole('group', { name: '当前附件', exact: true }).getByRole('option').click(); await expect(picker).toHaveCount(0)
  await expectInlineImage(composer(), width)
}

test.describe.serial('Work 本地图片及会话沙箱预览', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'work-local-attachment-profile-'))
    project = join(fixture, '已选择的本地项目'); mkdirSync(project, { recursive: true })
    mkdirSync(join(project, 'icons', 'nested'), { recursive: true })
    writeFileSync(join(project, 'icons', 'manifest.json'), '{"name":"local-reference-icons","count":2}\n')
    writeFileSync(join(project, 'icons', 'nested', 'sample.ts'), 'export const icon = "local-reference-nested";\n')
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing upstream port')
    const runtime = join(fixture, 'engine'), entry = join(runtime, 'entry.cjs')
    mkdirSync(join(runtime, 'runtime'), { recursive: true }); writeFileSync(join(runtime, 'runtime', 'build-manifest.json'), JSON.stringify(manifest))
    writeFileSync(entry, `const http = require('node:http');
const upstream = ${JSON.stringify(`http://127.0.0.1:${address.port}`)};
const token = ${JSON.stringify(token)};
http.createServer((req, res) => {
  if (req.url.startsWith('/api/') && req.headers['x-aether-instance-token'] !== process.env.AETHER_INSTANCE_TOKEN) {
    res.writeHead(401).end(JSON.stringify({ code: 401, message: 'Invalid instance token' })); return;
  }
  const forwarded = http.request(upstream + req.url, { method: req.method, headers: { ...req.headers, 'x-aether-instance-token': token } }, remote => {
    res.writeHead(remote.statusCode || 500, remote.headers); remote.pipe(res);
  });
  forwarded.on('error', error => { if (!res.headersSent) res.writeHead(502); res.end(error.message); });
  req.pipe(forwarded);
}).listen(Number(process.env.AETHER_ENGINE_PORT), '127.0.0.1');
`)
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'embedded', autoStartEngine: true, preferredPort: 12563,
      lastSessionId: '', lastFolder: '', lastModelId: modelId, appearance: 'light', thinkingMode: 'off' }))
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL', 'WORKSPACE_ROOT'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_ENGINE_ENTRY = entry; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 1000); window.show(); window.focus() })
    savedClipboard = await app.evaluate(({ clipboard }) => ({ text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF(), image: clipboard.readImage().isEmpty() ? null : clipboard.readImage().toDataURL() }))
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
    await page.evaluate(({ project, homeId }) => {
      const key = 'aether.work.state.v1'
      const state = { tasks: [], activeTaskId: null, homeWorkspacePath: project, homeSessionId: homeId,
        homeDraft: '首页本地图片验证 ', homeMentions: [], homeAttachments: [], homeSources: [] }
      // Seed both the synchronous startup read and the later storage hydration.
      localStorage.setItem(key, JSON.stringify(state))
      if (window.aether?.storage?.set(key, state)) window.aether.storage.flush()
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 60 }))
    }, { project, homeId })
    await page.reload(); await expect(composer()).toBeVisible(); await expect(work().getByRole('button', { name: `当前工作区：${project}`, exact: true })).toHaveAttribute('title', project)
  })
  test.afterEach(async ({}, info) => {
    if (page && !page.isClosed()) { const path = info.outputPath('local-attachment-preview.png'); await page.screenshot({ path, animations: 'disabled' }); await info.attach('本地图片与沙箱预览', { path, contentType: 'image/png' }) }
    await info.attach('workspace-file-receipts', { body: JSON.stringify({ errors, directories, contentReads, missingReads, fileWrites, bindings: [...bindings] }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([]); expect(missingReads).toEqual([])
  })
  test.afterAll(async () => {
    try {
      if (app && savedClipboard) await app.evaluate(({ clipboard, nativeImage }, saved) => clipboard.write({ text: saved.text, html: saved.html, rtf: saved.rtf,
        ...(saved.image ? { image: nativeImage.createFromDataURL(saved.image) } : {}) }), savedClipboard)
      await app?.close()
    } finally {
      server.closeAllConnections(); if (server.listening) await new Promise<void>(done => server.close(() => done()))
      if (fixture) { const target = resolve(fixture); if (dirname(target) !== fixtureRoot || !basename(target).startsWith('work-local-attachment-profile-')) throw new Error(`Unsafe cleanup: ${target}`)
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
    }
  })

  test('本地项目粘贴图片后，从会话读取缩略图、原图和 @ 引用，刷新仍可读', async ({}, info) => {
    const beforeSelection = await home()
    await work().getByRole('button', { name: `当前工作区：${project}`, exact: true }).click()
    const workspacePicker = page.getByRole('dialog', { name: '选择工作区', exact: true })
    await workspacePicker.getByRole('button', { name: `使用工作区：${project}`, exact: true }).click()
    await expect(workspacePicker).toHaveCount(0)
    const afterSelection = await home()
    expect(afterSelection).toMatchObject({ homeSessionId: beforeSelection.homeSessionId, homeWorkspacePath: beforeSelection.homeWorkspacePath,
      homeDraft: beforeSelection.homeDraft, homeAttachments: beforeSelection.homeAttachments, homeMentions: beforeSelection.homeMentions })
    expect(bindings.has(homeId)).toBe(false)
    rejectUpload = !independent
    const baseline = currentQueries
    await nativePasteImage(96, 64, '#cf4242')
    if (independent) {
      expect(currentQueries).toBe(baseline)
      expect(independentWrites).toBe(1)
      expect(attempted).toHaveLength(1)
    }
    const draft = await home(), file = draft.homeAttachments[0], originalRoot = scratch(homeId)
    const original = { sessionId: homeId, path: file.path, root: originalRoot }
    expect(draft.homeSessionId).toBe(homeId); expect(draft.homeWorkspacePath).toBe(project)
    expect(existsSync(inside(project, file.path))).toBe(false)
    const originalBytes = readFileSync(inside(originalRoot, file.path))
    expect([...originalBytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    expect(fileWrites).toEqual([original]); expect(thumbnails).toContainEqual(original)
    await inspectPreview(96, 64); await inspectPicker(96); await inspectInlinePreview(96, 64, [207, 66, 66, 255])
    await expect.poll(async () => (await home()).homeMentions.length).toBe(1)
    await page.reload(); await expect(thumbnail()).toHaveJSProperty('naturalWidth', 96)
    await expectInlineImage(composer(), 96)
    expect((await home()).homeAttachments[0]).toEqual(file)
    await inspectPreview(96, 64); await inspectInlinePreview(96, 64, [207, 66, 66, 255])
    expect(downloads).toContainEqual(original); expect(bindings.has(homeId)).toBe(false)
    const screenshot = info.outputPath('selected-local-project-restored.png'); await page.screenshot({ path: screenshot, animations: 'disabled' })
    await info.attach('本地项目图片刷新恢复', { path: screenshot, contentType: 'image/png' })

    await composer().fill('保留图片，使用默认工作区')
    await expect.poll(async () => (await home()).homeMentions.length).toBe(0)
    await work().getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true }).click()
    await expect.poll(async () => (await home()).homeWorkspacePath).toBeNull()
    const migrated = await home(), migratedFile = migrated.homeAttachments[0], migratedRoot = scratch(migrated.homeSessionId)
    expect(migratedFile.attachmentId).toBe(file.attachmentId)
    expect(readFileSync(inside(migratedRoot, migratedFile.path))).toEqual(originalBytes)
    expect(existsSync(inside(project, migratedFile.path))).toBe(false)
    await page.reload(); await expect(thumbnail()).toHaveJSProperty('naturalWidth', 96)
    await inspectPreview(96, 64)
    expect(fileWrites).toEqual([original, { sessionId: migrated.homeSessionId, path: migratedFile.path, root: migratedRoot }])
    expect(bindings.has(migrated.homeSessionId)).toBe(false)
  })

  test('历史图片按原会话恢复，旧版本地引擎也能打开原图', async () => {
    const path = `${ATTACHMENTS_DIRECTORY}/restored.png`, width = 80, height = 56
    const target = inside(scratch(historyId), path)
    const bytes = Buffer.from((await fixtureImage(width, height, '#245fd8')).split(',')[1], 'base64')
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, bytes)
    const now = Date.now(), title = '历史图片恢复测试'
    history = [{ id: 'preview-user', role: 'user', content: title, createdAt: now, conversationId: 'preview-turn',
      metadata: { attachments: [{ name: path, displayName: 'restored.png', type: 'image/png', size: bytes.length, attachmentId: 'restored-photo' }] } }]
    await page.evaluate(({ project, historyId, modelId, now, title }) => {
      window.dispatchEvent(new Event('blur'))
      const key = 'aether.work.state.v1', state = JSON.parse(localStorage.getItem(key) ?? '{}')
      localStorage.setItem(key, JSON.stringify({ ...state, activeTaskId: historyId, tasks: [{ id: historyId, title, status: 'done',
        draft: '', mentions: [], attachments: [], sources: [], workspacePath: project, createdAt: now, updatedAt: now, modelId }] }))
    }, { project, historyId, modelId, now, title })
    const button = work().locator('.work-message--user .work-message__attachments .attach-chip__image-btn')
    const original = { sessionId: historyId, path, root: scratch(historyId) }
    for (const legacy of [false, true]) {
      legacyHistory = legacy
      const beforeThumbs = thumbnails.length, beforeDownloads = downloads.length, beforeContent = contentReads.length
      await page.reload()
      await expect(button.locator('.attach-chip__thumb')).toHaveJSProperty('naturalWidth', width)
      await expect(button.locator('.attach-chip__thumb')).toHaveJSProperty('naturalHeight', height)
      await inspectPreview(width, height, button)
      expect(thumbnails.slice(beforeThumbs)).toContainEqual(original)
      if (legacy) {
        expect(contentReads.slice(beforeContent)).toEqual([original, original]); expect(downloads).toHaveLength(beforeDownloads)
      } else {
        expect(downloads.slice(beforeDownloads)).toEqual([original]); expect(contentReads).toHaveLength(beforeContent)
      }
      expect(bindings.has(historyId)).toBe(false)
    }
  })

  test('首页 @ 目录引用显示本地目录列表，可进入子目录、返回上级并打开真实文件', async ({}, info) => {
    await page.evaluate(async ({ project, homeId }) => {
      const key = 'aether.work.state.v1'
      const stored = (await window.aether?.storage?.loadAll?.())?.entries?.[key]
      const state = stored && typeof stored === 'object' ? stored : JSON.parse(localStorage.getItem(key) ?? '{}')
      const next = { ...state, activeTaskId: null, homeWorkspacePath: project, homeSessionId: homeId,
        homeDraft: '检查图标目录 ', homeMentions: [], homeAttachments: [], homeSources: [] }
      localStorage.setItem(key, JSON.stringify(next))
      if (window.aether?.storage?.set(key, next)) window.aether.storage.flush()
    }, { project, homeId })
    await page.reload(); await expect(composer()).toBeVisible()
    await expect(work().getByRole('button', { name: `当前工作区：${project}`, exact: true })).toHaveAttribute('title', project)
    const priorReads = contentReads.length, priorWrites = fileWrites.length
    await composer().focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('@icons')
    const picker = page.locator('.mention-ref-picker:visible')
    await expect(picker.getByRole('group', { name: '文件与目录', exact: true })).toBeVisible()
    const directoryOption = picker.getByRole('option').filter({ has: page.locator('.file-palette__path', { hasText: /^icons$/ }) })
    await expect(directoryOption).toHaveCount(1); await directoryOption.click(); await expect(picker).toHaveCount(0)
    const reference = composer().locator('.mention-chip--dir')
    await expect(reference).toHaveText('icons'); await expect(reference.locator('img')).toHaveCount(0)
    await expect.poll(async () => (await home()).homeMentions.map(mention => ({ source: mention.source, path: mention.path })))
      .toEqual([{ source: 'dir', path: 'icons' }])
    await reference.click()
    const dialog = page.getByRole('dialog', { name: 'icons', exact: true }), listing = dialog.getByRole('region', { name: '目录内容', exact: true })
    await expect(listing).toBeVisible(); await expect(dialog.locator('.monaco-editor')).toHaveCount(0)
    await expect(listing.getByRole('button', { name: '打开文件 manifest.json', exact: true })).toBeVisible()
    await listing.getByRole('button', { name: '打开目录 nested', exact: true }).click()
    await expect(dialog.getByLabel('当前目录', { exact: true })).toContainText('icons/nested')
    await expect(listing.getByRole('button', { name: '打开文件 sample.ts', exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '返回上级目录', exact: true }).click()
    await expect(listing.getByRole('button', { name: '打开文件 manifest.json', exact: true })).toBeVisible()
    await listing.getByRole('button', { name: '打开目录 nested', exact: true }).click()
    await listing.getByRole('button', { name: '打开文件 sample.ts', exact: true }).click()
    const fileDialog = page.getByRole('dialog', { name: 'sample.ts', exact: true })
    await expect(fileDialog).toBeVisible(); await expect(fileDialog).toContainText('local-reference-nested')
    await fileDialog.getByRole('button', { name: '关闭', exact: true }).click(); await expect(fileDialog).toHaveCount(0)
    await expect(reference).toHaveText('icons')
    expect(readFileSync(join(project, 'icons', 'nested', 'sample.ts'), 'utf8')).toBe('export const icon = "local-reference-nested";\n')
    expect(contentReads).toHaveLength(priorReads); expect(fileWrites).toHaveLength(priorWrites); expect(bindings.has(homeId)).toBe(false)
    const screenshot = info.outputPath('home-directory-reference.png'); await reference.click(); await expect(listing).toBeVisible()
    await expect(page.locator('.modal-overlay').filter({ has: dialog })).toHaveAttribute('data-motion-state', 'open')
    await page.screenshot({ path: screenshot, animations: 'disabled' }); await info.attach('首页目录引用列表', { path: screenshot, contentType: 'image/png' })
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  })


})
