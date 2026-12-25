/** Real Electron + authenticated static history: Work inline code filenames
 * resolve from successful tool receipts without a final-result manifest or
 * discovery reads. Valid DOCX/XLSX/PPTX bytes exercise the existing preview;
 * ambiguity, explicit links, source Markdown and session ownership stay intact.
 * Light/dark inline link styling stays quiet at rest, supports focus/hover,
 * and wraps long filenames without changing ordinary code rendering.
 * File-link menus preserve session ownership for copy/save/open operations,
 * stay lazy on right-click, and are also available from the keyboard.
 * Oversize delivery failures still expose the original without a preview or a final answer.
 * Archived text links and tree selections show the same session snapshot after rebinding.
 * Explicit local picks are isolated from the remote workspace and close with their tabs.
 * Build first and run with the dedicated workers: 1 configuration. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import PptxGenJS from 'pptxgenjs'
import type { EngineFileChange } from '../src/shared/ipc'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp', 'file-link-menu')
const token = 'inline-file-links-token', modelId = 'inline-file-links-model', now = Date.now() - 10_000
const taskA = 'work-inline-links-a', taskB = 'work-inline-links-b', deliveryTask = 'work-inline-links-oversize'
const originalPath = 'outputs/#成片 50%.mp4', archiveOriginalPath = 'outputs/大型项目原件.zip'
const aggregatePaths = Array.from({ length: 5 }, (_, index) => `outputs/文档-${index}.pdf`)
const wrongTypePath = 'outputs/不是文件.mp4', underLimitPath = 'outputs/没有超限.mp4'
const refusedPath = 'outputs/没有访问权限.mp4', otherFailurePath = 'outputs/未通过验收.mp4'
const fileSizeError = 'Result file must be a regular file no larger than 32 MiB'
const names = ['2048-项目说明书.docx', '2048-项目台账与测试矩阵.xlsx', '2048-项目汇报.pptx']
const literalName = '#设计 50% 终版.xlsx'
const textName = '复制 #50%.txt'
const longName = '2048-项目交付与质量验收说明-包含玩法规则操作指南测试矩阵与已知限制-跨平台预览和数据存储核对-最终审核版本.docx'
const titles = new Map([[taskA, '工具记录中的项目文件'], [taskB, '另一个任务的同名文件'], [deliveryTask, '超限的交付原件']])
const chatHttp = 'http://example.com/aether-chat-inline', chatHttps = 'https://example.com/aether-chat-inline'
const chatMailto = 'mailto:chat-links@example.com'
const roots = new Map([[taskA, '/remote/inline-links-a'], [taskB, '/remote/inline-links-b'], [deliveryTask, '/remote/delivery-originals']])
const directories = new Map([[taskA, 'outputs'], [taskB, 'deliverables']])
const runs = new Map<string, RootRun>([...titles.keys()].map(sessionId => [sessionId, {
  schemaVersion: 1, runId: `${sessionId}-run`, sessionId, turnId: `${sessionId}-turn`, userMessageId: `${sessionId}-user`,
  assistantMessageId: `${sessionId}-answer`, seq: 1, version: 2, status: 'succeeded', modelId,
  pending: [], workspacePaths: [roots.get(sessionId)!], createdAt: now, updatedAt: now, finishedAt: now
}]))
// The session owns these receipts even after the workspace is rebound. Neither
// file exists in the fixture's current workspace; there are no disk fallbacks.
const archivePath = 'D:/previous-workspace/web/.oxlintrc.json'
const archiveMarker = 'react/rules-of-hooks'
const archivedChanges: EngineFileChange[] = [archivePath, 'D:/previous-workspace/web/package.json'].map((path, i) => ({
  id: `archived-write-${i}`, sessionId: taskA, turnId: runs.get(taskA)!.turnId, runId: runs.get(taskA)!.runId,
  toolCallId: `archive-tool-${i}`, path, kind: 'write', oldContent: null,
  newContent: i ? '{"private": true}' : `{"rules":{"${archiveMarker}":"error"}}`,
  isNew: true, truncated: false, status: 'pending', createdAt: now - 5 + i
}))
const sourceMarkdown = new Map([taskA, taskB].map(id => [id, [
  ...names.map((name, index) => `**${['文档（Word）', '表格（Excel）', '演示（PPT）'][index]}** — \`${name}\`，打开后可在右侧预览。`), '',
  '| 文件 | 说明 |', '| --- | --- |',
  ...names.map((name, index) => `| \`${name}\` | ${['项目说明', '台账与测试矩阵', '项目汇报'][index]} |`), '',
  `显式链接：[\`${names[0]}\`](/api/v1/workspace/file/download?sessionId=${id}&path=${encodeURIComponent(`${directories.get(id)}/${names[0]}`)})。`, '',
  `文本文件：\`${textName}\`。`, ...(id === taskA ? ['历史配置：`.oxlintrc.json`。'] : []), '',
  `[HTTP 聊天网页](${chatHttp})；[HTTPS 聊天网页](${chatHttps})；[邮件联系](${chatMailto})。`, '',
  '[外部文件网页](https://example.com/report.docx)；' +
    `[无效会话文件](/api/v1/workspace/file/download?sessionId=foreign-session&path=outputs/report.docx)。`, '',
  '普通代码：`node --test`、`unknown.docx`、`report.docx`、`failed.docx`。', '',
  id === taskA ? `精确相对路径：\`draft/report.docx\`；精确完整路径：\`${roots.get(id)}/archive/report.docx\`。`
    : '本任务独有文件：`only-in-b.txt`。', '',
  id === taskA ? `特殊文件：\`${literalName}\`。\n\n长文件名：\`${longName}\`。\n\n其他会话证据不能使用：\`only-in-b.txt\`。` : '另一个会话的路径不能使用：`outputs/2048-项目说明书.docx`。'
].join('\n')]))
interface Asset { bytes: Buffer; marker: string; kind: 'docx' | 'xlsx' | 'pptx' | 'txt' | 'mp4' }
const assets = new Map<string, Asset>()
const errors: string[] = [], mutations: string[] = [], scans: string[] = []
const contentReads: Array<{ sessionId: string; path: string; expectedRoot: string | null; bindingEpoch: string | null }> = []
const downloads: Array<{ sessionId: string; path: string }> = []
const originalStats: string[] = []
const directoryReads: Array<{ sessionId: string; path: string }> = []
let app: ElectronApplication | undefined, page: Page, fixture = '', previewAllowed = false
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const assetKey = (id: string, path: string): string => JSON.stringify([id, path])

async function docx(marker: string): Promise<Buffer> {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${marker}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
async function createAssets(): Promise<void> {
  for (const id of [taskA, taskB]) {
    const tag = id === taskA ? 'A' : 'B', directory = directories.get(id)!
    const textMarker = `正文文件内容 ${tag}\n保留中文、#、50% 与换行。\n`
    assets.set(assetKey(id, `${directory}/${textName}`), { bytes: Buffer.from(textMarker), marker: textMarker, kind: 'txt' })
    const wordMarker = `INLINE_WORD_${tag}`
    assets.set(assetKey(id, `${directory}/${names[0]}`), { bytes: await docx(wordMarker), marker: wordMarker, kind: 'docx' })
    const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet('资料')
    const sheetMarker = `INLINE_SHEET_${tag}`
    sheet.getColumn(1).width = 32; sheet.getCell('A1').value = sheetMarker
    assets.set(assetKey(id, `${directory}/${names[1]}`), { bytes: Buffer.from(await workbook.xlsx.writeBuffer()), marker: sheetMarker, kind: 'xlsx' })
    const deck = new PptxGenJS(), slideMarker = `INLINE_SLIDE_${tag}`
    deck.layout = 'LAYOUT_WIDE'; deck.addSlide().addText(slideMarker, { x: 1, y: 1, w: 9, h: 1, fontSize: 24, color: '222222' })
    assets.set(assetKey(id, `${directory}/${names[2]}`), { bytes: Buffer.from(await deck.write({ outputType: 'arraybuffer' }) as ArrayBuffer), marker: slideMarker, kind: 'pptx' })
  }
  for (const directory of ['archive', 'draft']) assets.set(assetKey(taskA, `${directory}/report.docx`), {
    bytes: await docx(`INLINE_${directory.toUpperCase()}`), marker: `INLINE_${directory.toUpperCase()}`, kind: 'docx'
  })
  assets.set(assetKey(taskB, 'notes/only-in-b.txt'), { bytes: Buffer.from('B_ONLY_FILE'), marker: 'B_ONLY_FILE', kind: 'txt' })
  assets.set(assetKey(taskA, literalName), assets.get(assetKey(taskA, `outputs/${names[1]}`))!)
  assets.set(assetKey(taskA, longName), assets.get(assetKey(taskA, `outputs/${names[0]}`))!)
  assets.set(assetKey(deliveryTask, originalPath), { bytes: Buffer.alloc(33 * 1024 * 1024, 0x51), marker: '', kind: 'mp4' })
}
function deliveryHistory(run: RootRun, rows: EngineHistoryRow[]): EngineHistoryRow[] {
  const attempts = [
    { paths: [originalPath, wrongTypePath, underLimitPath, refusedPath, '../outside.mp4', `${roots.get(taskB)}/same-name.mp4`], output: fileSizeError },
    { paths: [archiveOriginalPath], output: fileSizeError },
    { paths: aggregatePaths, output: 'Result files exceed the 128 MiB total limit' },
    { paths: [otherFailurePath], output: 'File is not available for delivery' }
  ]
  const metadata = { rootRunId: run.runId, turnId: run.turnId }
  for (const [index, attempt] of attempts.entries()) {
    const toolCallId = `delivery-attempt-${index}`
    const receipt = { ...metadata, code: 'FINAL_DELIVERY_FAILED', success: false }
    rows.push({ id: `call-${toolCallId}`, role: 'assistant', content: '', createdAt: now - 50 + index * 2,
      conversationId: run.turnId, metadata, toolCall: { id: toolCallId, name: 'deliver_files', args: { items: attempt.paths.map(path => ({ path })) } } },
    { id: `result-${toolCallId}`, role: 'tool', toolCallId, content: attempt.output, success: false,
      createdAt: now - 49 + index * 2, conversationId: run.turnId, metadata: receipt })
  }
  rows.push({ id: run.assistantMessageId, role: 'assistant', content: '', createdAt: now, conversationId: run.turnId, metadata })
  return rows
}
function history(sessionId: string): EngineHistoryRow[] {
  const run = runs.get(sessionId)
  if (!run) return []
  const metadata = { rootRunId: run.runId, turnId: run.turnId }, conversationId = run.turnId
  const rows: EngineHistoryRow[] = [{ id: run.userMessageId, role: 'user', content: titles.get(sessionId), createdAt: now - 100, conversationId, metadata }]
  if (sessionId === deliveryTask) return deliveryHistory(run, rows)
  const calls = names.map((name, index) => ({ name: index ? 'office_inspect' : 'read_file',
    args: { [index === 0 ? 'path' : index === 1 ? 'filePath' : 'file_path']: `${directories.get(sessionId)}/${name}` }, success: true }))
  calls.push({ name: 'read_file', args: { path: `${directories.get(sessionId)}/${textName}` }, success: true })
  if (sessionId === taskA) for (const directory of ['archive', 'draft']) calls.push({ name: 'read_file', args: { path: `${directory}/report.docx` }, success: true })
  else calls.push({ name: 'read_file', args: { file: 'notes/only-in-b.txt' }, success: true })
  if (sessionId === taskA) calls.push({ name: 'read_file', args: { path: literalName }, success: true })
  if (sessionId === taskA) calls.push({ name: 'read_file', args: { path: longName }, success: true })
  calls.push({ name: 'read_file', args: { path: 'failed.docx' }, success: false })
  for (const [index, call] of calls.entries()) {
    const toolCallId = `${sessionId}-tool-${index}`
    rows.push({ id: `call-${toolCallId}`, role: 'assistant', content: '', createdAt: now - 90 + index * 2,
      conversationId, metadata, toolCall: { id: toolCallId, name: call.name, args: call.args } },
    { id: `result-${toolCallId}`, role: 'tool', toolCallId, content: call.success ? '文件检查完成' : '文件不存在', success: call.success,
      createdAt: now - 89 + index * 2, conversationId, metadata: { ...metadata, success: call.success } })
  }
  if (sessionId === taskA) for (const change of archivedChanges) {
    const toolCallId = change.toolCallId!
    rows.push({ id: `call-${toolCallId}`, role: 'assistant', content: '', createdAt: change.createdAt - 1, conversationId, metadata,
      toolCall: { id: toolCallId, name: 'write_file', args: { path: change.path, content: change.newContent } } },
    { id: `result-${toolCallId}`, role: 'tool', content: '文件已写入', success: true, createdAt: change.createdAt, toolCallId,
      conversationId, metadata: { ...metadata, success: true, change } })
  }
  // No finalResult manifest: inline paths come from the session's own tool history.
  rows.push({ id: run.assistantMessageId, role: 'assistant', content: sourceMarkdown.get(sessionId), createdAt: now, conversationId, metadata })
  return rows
}
function directoryEntries(sessionId: string, requested: string) {
  const ownRoot = roots.get(sessionId) ?? '/remote/inline-default', path = requested === '.' ? '' : requested.replace(/^\/+|\/+$/g, '')
  const entries = new Map<string, { name: string; path: string; isDirectory: boolean; size: number; mtimeMs: number }>()
  for (const [key, asset] of assets) {
    const [owner, relative] = JSON.parse(key) as [string, string]
    if (owner !== sessionId || path && !relative.startsWith(`${path}/`)) continue
    const remaining = path ? relative.slice(path.length + 1) : relative, name = remaining.split('/')[0]
    entries.set(name, { name, path: `${ownRoot}/${path ? `${path}/` : ''}${name}`, isDirectory: remaining.includes('/'), size: remaining.includes('/') ? 0 : asset.bytes.length, mtimeMs: now })
  }
  return [...entries.values()]
}
const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  if (path === '/api/v1/workspace/file/info' && id === deliveryTask) {
    const relative = url.searchParams.get('path') ?? ''
    if (url.searchParams.get('expectedRoot') !== roots.get(id) || url.searchParams.get('bindingEpoch') !== `binding-${id}`) throw new Error('Original file metadata escaped its workspace binding')
    originalStats.push(relative)
    if (relative === refusedPath) { response.writeHead(403).end(JSON.stringify({ code: 403, message: 'Permission denied', data: null })); return }
    const size = relative === archiveOriginalPath ? 100 * 1024 ** 3 : aggregatePaths.includes(relative) ? 26 * 1024 ** 2
      : relative === wrongTypePath ? 40 * 1024 ** 2 : relative === underLimitPath ? 1024 : assets.get(assetKey(id, relative))?.bytes.length
    if (size === undefined) throw new Error(`Unexpected file metadata request: ${relative}`)
    response.end(envelope({ isDirectory: relative === wrongTypePath, size, root: roots.get(id), bindingEpoch: `binding-${id}`, mtimeMs: now })); return
  }
  if (path === '/api/v1/workspace/file/download') {
    const relative = url.searchParams.get('path') ?? '', asset = assets.get(assetKey(id, relative))
    if (id === deliveryTask && (url.searchParams.get('expectedRoot') !== roots.get(id) || url.searchParams.get('bindingEpoch') !== `binding-${id}`)) throw new Error('Original file download escaped its workspace binding')
    downloads.push({ sessionId: id, path: relative })
    if (!asset) throw new Error(`Invalid download ownership ${id}: ${relative}`)
    response.setHeader('content-type', 'application/octet-stream')
    response.setHeader('content-length', asset.bytes.length)
    response.end(asset.bytes); return
  }
  if (path === '/api/v1/workspace/file/content') {
    const relative = url.searchParams.get('path') ?? '', asset = assets.get(assetKey(id, relative))
    const read = { sessionId: id, path: relative, expectedRoot: url.searchParams.get('expectedRoot'), bindingEpoch: url.searchParams.get('bindingEpoch') }
    contentReads.push(read)
    if (!previewAllowed) throw new Error('Rendering inline references must not read file contents')
    if (!asset || read.expectedRoot !== roots.get(id) || read.bindingEpoch !== `binding-${id}`) throw new Error(`Invalid file ownership ${JSON.stringify(read)}`)
    response.end(envelope({ content: asset.kind === 'txt' ? asset.bytes.toString() : asset.bytes.toString('base64'), isBinary: asset.kind !== 'txt',
      totalSize: asset.bytes.length, root: roots.get(id), bindingEpoch: `binding-${id}`, truncated: false, tooLarge: false })); return
  }
  if (path === '/api/v1/workspace/directory') {
    const relative = url.searchParams.get('path') ?? '.'
    directoryReads.push({ sessionId: id, path: relative })
    if (!previewAllowed && !['', '.'].includes(relative)) throw new Error(`Rendering inline references must not enumerate ${relative}`)
    response.end(envelope({ root: roots.get(id) ?? '/remote/inline-default', bindingEpoch: `binding-${id}`, entries: directoryEntries(id, relative) })); return
  }
  if (/\/(search|files)$/.test(path)) { scans.push(path); throw new Error('Inline reference lookup must not scan the workspace') }
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities', '/api/v1/codegraph/activate'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method !== 'GET' && path !== '/api/v1/workspace/bind') { mutations.push(`${request.method} ${path}`); throw new Error(`Preview must not mutate ${path}`) }
  const rows = history(id), run = runs.get(id)
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows,
      loadedTurnIds: users.map(row => row.id), revision: `${id}-inline-history`, mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'inline-links-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '文件链接测试模型', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: true,
      history: rows, projection: [], run, runs: run ? [run] : [], subagentRuns: [], todos: [], changes: id === taskA ? archivedChanges : [], commandJobs: [] }
    : path === '/api/v1/changes' ? id === taskA ? archivedChanges : []
    : path === '/api/v1/chat/status' ? { running: false, finished: true, run, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: run ? [run] : [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...titles].map(([sessionId, title]) => ({ sessionId, title, lastAt: now, messageCount: history(sessionId).length }))
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'inline-links', sessionId: id,
      namespace: { id: 'inline-links-db', generation: 'one' }, transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 }, root: null, predecessor: null }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(run), agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot: '/remote/inline-default' }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const conversation = (): Locator => work().getByRole('region', { name: '协作对话', exact: true })
const answer = (): Locator => conversation().locator('.work-message--assistant')
async function mainBrowserTabs(): Promise<Array<{ tabId: string; url: string }>> {
  const tabs: Array<{ tabId: string; url: string }> = await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents
    .executeJavaScript('window.aether.browser.list()'))
  return tabs.map(({ tabId, url }) => ({ tabId, url }))
}
const table = (): Locator => answer().getByRole('table')
async function focusTestWindow(): Promise<void> {
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus())
  await page.bringToFront()
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
}
async function settleConversation(): Promise<void> {
  await conversation().evaluate(async element => {
    await document.fonts.ready
    await Promise.all(element.getAnimations({ subtree: true })
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished.catch(() => undefined)))
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  })
}
async function verifyLinkContrast(link: Locator): Promise<void> {
  const contrast = await link.evaluate(element => {
    type Rgba = [number, number, number, number]
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
    const context = canvas.getContext('2d')!
    const rgba = (color: string): Rgba => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1)
      const data = context.getImageData(0, 0, 1, 1).data
      return [data[0], data[1], data[2], data[3] / 255]
    }
    const over = (front: Rgba, back: Rgba): Rgba => {
      const alpha = front[3] + back[3] * (1 - front[3])
      return [0, 1, 2].map(index => (front[index] * front[3] + back[index] * back[3] * (1 - front[3])) / alpha).concat(alpha) as Rgba
    }
    const luminance = (color: Rgba): number => color.slice(0, 3).map(value => {
      const channel = value / 255
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0)
    const ratio = (foreground: Rgba, background: Rgba): number => {
      const values = [luminance(over(foreground, background)), luminance(background)].sort((a, b) => a - b)
      return (values[1] + 0.05) / (values[0] + 0.05)
    }
    const style = getComputedStyle(element), foreground = rgba(style.color), tint = rgba(style.backgroundColor)
    const ancestors: Element[] = []
    for (let current: Element | null = element; current; current = current.parentElement) ancestors.push(current)
    const actualBackground = ancestors.reverse().reduce((background, ancestor) => over(rgba(getComputedStyle(ancestor).backgroundColor), background), [255, 255, 255, 1] as Rgba)
    const probe = document.createElement('span'); document.body.append(probe)
    const surfaces = ['--bg-editor', '--bg-panel', '--bg-surface', '--bg-elevated'].map(token => {
      probe.style.backgroundColor = `var(${token})`
      return { token, ratio: ratio(foreground, over(tint, rgba(getComputedStyle(probe).backgroundColor))) }
    })
    probe.remove()
    return { actual: ratio(foreground, actualBackground), surfaces }
  })
  expect(contrast.actual, 'Link text against its composited conversation background').toBeGreaterThanOrEqual(4.5)
  for (const surface of contrast.surfaces) expect(surface.ratio, `Link text over ${surface.token}`).toBeGreaterThanOrEqual(4.5)
}
async function verifyLinkAppearance(): Promise<void> {
  const paragraphLink = answer().locator('p').filter({ hasText: '文档（Word）' }).getByRole('link', { name: names[0], exact: true })
  const explicitLink = answer().locator('p').filter({ hasText: '显式链接：' }).getByRole('link')
  const tableLink = table().getByRole('link', { name: names[0], exact: true })
  await page.mouse.move(4, 4)
  for (const link of [paragraphLink, explicitLink, tableLink]) {
    const styles = await link.evaluate(element => {
      const anchor = getComputedStyle(element), code = getComputedStyle(element.querySelector('code')!)
      return { background: anchor.backgroundColor, codeBackground: code.backgroundColor,
        anchorFont: anchor.fontFamily, codeFont: code.fontFamily, anchorSize: anchor.fontSize, codeSize: code.fontSize,
        padding: code.paddingInlineStart, decoration: anchor.textDecorationLine }
    })
    expect(styles.background).toBe('rgba(0, 0, 0, 0)')
    expect(styles.codeBackground).toBe('rgba(0, 0, 0, 0)')
    expect(styles.codeFont).toBe(styles.anchorFont); expect(styles.codeSize).toBe(styles.anchorSize)
    expect(styles.padding).toBe('0px'); expect(styles.decoration).toBe('none')
    await verifyLinkContrast(link)
  }
  const expected = await page.evaluate(() => {
    const probe = document.createElement('span'); document.body.append(probe)
    const color = (token: string): string => { probe.style.background = `var(${token})`; return getComputedStyle(probe).backgroundColor }
    const colors = { hover: color('--link-hover-bg'), active: color('--link-active-bg'), inset: color('--bg-inset') }
    probe.remove(); return colors
  })
  const plainCode = answer().locator('code').filter({ hasText: /^node --test$/ })
  await expect(plainCode).toHaveCSS('background-color', expected.inset)
  expect(expected.hover).not.toBe(expected.active)
  await settleConversation(); await focusTestWindow()
  await paragraphLink.locator('code').hover()
  await expect.poll(() => paragraphLink.evaluate(element => element.matches(':hover'))).toBe(true)
  await expect(paragraphLink).toHaveCSS('background-color', expected.hover)
  await expect(paragraphLink).toHaveCSS('text-decoration-line', 'none')
  await verifyLinkContrast(paragraphLink)
  await page.mouse.down()
  try {
    await expect(paragraphLink).toHaveCSS('background-color', expected.active)
    await verifyLinkContrast(paragraphLink)
  }
  finally { await page.mouse.move(4, 4); await page.mouse.up() }
  await focusTestWindow()
  await page.keyboard.press('Tab'); await paragraphLink.focus()
  await expect(paragraphLink).toBeFocused()
  expect(await paragraphLink.evaluate(element => element.matches(':focus-visible'))).toBe(true)
  expect(await paragraphLink.evaluate(element => getComputedStyle(element).boxShadow)).not.toBe('none')
  await expect(paragraphLink).toHaveCSS('text-decoration-line', 'none')
  await verifyLinkContrast(paragraphLink)
  await paragraphLink.evaluate(element => (element as HTMLAnchorElement).blur())
  await expect(paragraphLink).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
}
async function verifyReferences(id: string): Promise<void> {
  await expect(table()).toBeVisible()
  for (const name of names) {
    const link = table().getByRole('link', { name, exact: true })
    await expect(link).toHaveCount(1); await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('href', `${directories.get(id)}/${name}`)
    const colors = await link.evaluate(element => {
      const probe = document.createElement('span'); probe.style.color = 'var(--link-fg)'; document.body.append(probe)
      const foreground = getComputedStyle(probe).color; probe.remove()
      return { link: getComputedStyle(element).color, code: getComputedStyle(element.querySelector('code')!).color, foreground }
    })
    expect(colors.link).toBe(colors.foreground); expect(colors.code).toBe(colors.foreground)
  }
  const explicit = answer().locator('p').filter({ hasText: '显式链接：' })
  await expect(explicit.locator('a')).toHaveCount(1); await expect(explicit.locator('a code')).toHaveCount(1)
  await expect(explicit.locator('a')).toHaveAttribute('href', `/api/v1/workspace/file/download?sessionId=${id}&path=${encodeURIComponent(`${directories.get(id)}/${names[0]}`)}`)
  await expect(answer().locator('a a')).toHaveCount(0)
  for (const value of ['node --test', 'unknown.docx', 'report.docx', 'failed.docx']) {
    const plainCodes = answer().locator('code').filter({ hasText: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) })
    const unlinked = await plainCodes.evaluateAll(elements => elements.filter(element => !element.closest('a')).length)
    expect(unlinked, `${value} must remain unlinked code exactly once`).toBe(1)
  }
  const foreign = id === taskA ? 'only-in-b.txt' : `outputs/${names[0]}`
  await expect(answer().getByRole('link', { name: foreign, exact: true })).toHaveCount(0)
  if (id === taskA) for (const path of ['draft/report.docx', 'archive/report.docx'])
    await expect(answer().locator(`a[data-work-file-path="${path}"]`)).toHaveCount(1)
}
async function openDocument(id: string, index: number, entry: 'link' | 'menu' = 'link'): Promise<void> {
  const relative = `${directories.get(id)}/${names[index]}`, asset = assets.get(assetKey(id, relative))!, before = contentReads.length
  previewAllowed = true
  await focusTestWindow()
  const link = table().getByRole('link', { name: names[index], exact: true })
  if (entry === 'menu') {
    await openFileMenu(link)
    await fileMenu().getByRole('menuitem', { name: '打开文件', exact: true }).click()
  } else await link.click()
  await expect.poll(() => contentReads.slice(before).some(read => read.sessionId === id && read.path === relative)).toBe(true)
  const panel = work().locator('.work-artifact-panel-v2:visible')
  await expect(panel).toHaveAttribute('data-document-session', id)
  await expect(panel).toHaveAttribute('data-document-path', new RegExp(`${names[index].replace('.', '\\.')}$`))
  await expect(panel).toHaveAttribute('data-file-read-status', 'current')
  const preview = panel.locator(`.document-preview[data-document-preview="${asset.kind}"]`)
  await expect(preview).toBeVisible()
  if (asset.kind === 'xlsx') await expect(preview.getByRole('cell', { name: asset.marker, exact: true })).toBeVisible()
  else {
    // DOCX exposes flowing preview sections; only slides have a fixed page count.
    const countAttribute = asset.kind === 'docx' ? 'data-document-sections' : 'data-document-pages'
    await expect(preview.locator(`[${countAttribute}]`)).toHaveAttribute(countAttribute, /^[1-9]\d*$/)
    await expect(preview.frameLocator('iframe').first().getByText(asset.marker, { exact: true })).toBeVisible()
  }
  expect(contentReads.slice(before).every(read => read.sessionId === id)).toBe(true)
}

test.beforeAll(async () => {
  await createAssets()
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  const origin = `http://127.0.0.1:${address.port}`
  mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'inline-file-links-profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin,
    remoteWorkspaceRoot: '/remote/inline-default', autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, appearance: 'light', thinkingMode: 'off' }))
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 1000); window.show(); window.focus() })
  // Native desktop pointer movement can override Chromium's injected hover.
  // Keep this fixture driven by Playwright while leaving page hit testing intact.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setIgnoreMouseEvents(true))
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  const tasks = [...titles].map(([id, title]) => ({ id, title, status: 'done', draft: '', createdAt: now, updatedAt: now,
    workspacePath: roots.get(id), modelId, attachments: [], sources: [] }))
  await page.evaluate(({ key, tasks, activeTaskId }) => {
    const state = { tasks, activeTaskId }
    // Seed both the synchronous startup read and the later storage hydration.
    localStorage.setItem(key, JSON.stringify(state))
    if (window.aether?.storage?.set(key, state)) window.aether.storage.flush()
    localStorage.setItem('aether.app.mode', 'work')
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }))
  }, { key: 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin })), tasks, activeTaskId: taskA })
  await page.reload(); await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
  await expect(work().getByRole('heading', { name: titles.get(taskA)!, exact: true })).toBeVisible()
})
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && page && !page.isClosed()) {
    const path = info.outputPath('inline-file-links-failure.png')
    await page.screenshot({ path }); await info.attach('文件链接失败窗口', { path, contentType: 'image/png' })
  }
  await info.attach('文件读取与会话归属', { body: JSON.stringify({ contentReads, downloads, directoryReads, scans, mutations, errors }, null, 2), contentType: 'application/json' })
  expect(errors).toEqual([]); expect(scans).toEqual([]); expect(mutations).toEqual([])
})
test.beforeEach(async () => {
  await focusTestWindow()
  await settleConversation()
})
test.afterAll(async () => {
  try { await app?.close() } finally {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
    if (fixture) {
      const target = resolve(fixture)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('inline-file-links-profile-')) throw new Error(`Unsafe fixture cleanup: ${target}`)
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      if (readdirSync(fixtureRoot).length === 0) rmdirSync(fixtureRoot)
    }
  }
})

for (const appearance of ['light', 'dark'] as const) test(`正文文件链接 ${appearance}：透明底、轻微交互反馈与长名称换行`, async ({}, info) => {
  await page.locator('html').evaluate((element, value) => element.setAttribute('data-appearance', value), appearance)
  await verifyReferences(taskA)
  await verifyLinkAppearance()
  expect(contentReads).toEqual([])
  const path = info.outputPath(`inline-links-${appearance}.png`)
  await answer().screenshot({ path }); await info.attach(`正文文件链接-${appearance}`, { path, contentType: 'image/png' })
  await app!.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(600, 600); window.setContentSize(760, 900) })
  const longLink = answer().getByRole('link', { name: longName, exact: true })
  await expect(longLink).toBeVisible()
  expect(await longLink.evaluate(element => element.getClientRects().length)).toBeGreaterThan(1)
  expect(await conversation().evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
})

test('Work table inline filenames open real Office previews using only the current session’s evidence', async ({}, info) => {
  await verifyReferences(taskA)
  expect(contentReads).toEqual([])
  expect(directoryReads.every(read => ['', '.'].includes(read.path))).toBe(true)
  await focusTestWindow()
  const copyButton = answer().getByRole('button', { name: '复制回复', exact: true })
  await copyButton.focus(); await expect(copyButton).toBeFocused(); await page.keyboard.press('Enter')
  await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText().replace(/\r\n/g, '\n'))).toBe(sourceMarkdown.get(taskA))

  await app!.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(600, 600); window.setContentSize(760, 900) })
  await page.locator('html').evaluate(element => element.setAttribute('data-appearance', 'dark'))
  await verifyReferences(taskA)
  const narrow = await conversation().evaluate(element => ({ overflow: element.scrollWidth - element.clientWidth }))
  expect(narrow.overflow).toBeLessThanOrEqual(1)
  expect(contentReads).toEqual([])
  const narrowPath = info.outputPath('inline-links-narrow-dark.png')
  await page.screenshot({ path: narrowPath }); await info.attach('窄窗口文件链接', { path: narrowPath, contentType: 'image/png' })
  await page.locator('html').evaluate(element => element.setAttribute('data-appearance', 'light'))
  await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))

  for (let index = 0; index < names.length; index++) await openDocument(taskA, index)
  const beforeLiteral = contentReads.length
  await answer().getByRole('link', { name: literalName, exact: true }).click()
  await expect.poll(() => contentReads.slice(beforeLiteral).some(read => read.sessionId === taskA && read.path === literalName)).toBe(true)
  const literalPanel = work().locator('.work-artifact-panel-v2:visible')
  await expect(literalPanel).toHaveAttribute('data-document-session', taskA)
  await expect(literalPanel).toHaveAttribute('data-file-read-status', 'current')
  await expect(literalPanel.getByRole('cell', { name: 'INLINE_SHEET_A', exact: true })).toBeVisible()
  const previewPath = info.outputPath('inline-links-office-preview.png')
  await page.screenshot({ path: previewPath }); await info.attach('文件链接打开右侧预览', { path: previewPath, contentType: 'image/png' })
  await work().getByRole('button', { name: '收起工作区', exact: true }).click()
  await expect(work().getByRole('region', { name: '任务工作区', exact: true })).toBeHidden()
  const beforeSwitch = contentReads.length
  previewAllowed = false
  await work().locator('.work-sidebar__task').filter({ hasText: titles.get(taskB)! }).click()
  await expect(work().getByRole('heading', { name: titles.get(taskB)!, exact: true })).toBeVisible()
  await verifyReferences(taskB)
  expect(contentReads).toHaveLength(beforeSwitch)
  await expect(answer().getByRole('link', { name: 'only-in-b.txt', exact: true })).toHaveAttribute('href', 'notes/only-in-b.txt')
  await openDocument(taskB, 0)
  expect(contentReads.filter(read => read.sessionId === taskB).map(read => read.path)).toEqual([`deliverables/${names[0]}`])
})

const fileMenu = (): Locator => page.getByRole('menu').filter({ has: page.getByRole('menuitem', { name: '打开文件', exact: true }) })
const webLinkMenu = (): Locator => page.getByRole('menu', { name: '网页链接打开方式', exact: true })
async function selectMenuTask(id: string): Promise<void> {
  const hideWorkspace = work().getByRole('button', { name: '收起工作区', exact: true })
  if (await hideWorkspace.isVisible()) await hideWorkspace.click()
  await work().locator('.work-sidebar__task').filter({ hasText: titles.get(id)! }).click()
  await expect(work().getByRole('heading', { name: titles.get(id)!, exact: true })).toBeVisible()
  await verifyReferences(id)
  await settleConversation()
  previewAllowed = false
}
async function openFileMenu(link: Locator, keyboard = false): Promise<void> {
  await focusTestWindow()
  if (keyboard) { await link.focus(); await page.keyboard.press('Shift+F10') }
  else await link.click({ button: 'right' })
  await expect(fileMenu()).toBeVisible()
  await expect(fileMenu()).toHaveAttribute('data-motion-state', 'open')
  await expect(fileMenu()).toHaveCSS('opacity', '1')
}

test('远程连接不会把路径交给本机资源管理器', async () => {
  const localFile = join(fixture, '本机文件.txt')
  writeFileSync(localFile, 'Local file reveal fixture', 'utf8')
  await app!.evaluate(({ shell }) => {
    const state = globalThis as typeof globalThis & { restoreReveal?: () => void; localReveals?: string[] }
    const reveal = shell.showItemInFolder
    state.localReveals = []
    shell.showItemInFolder = path => { state.localReveals!.push(path) }
    state.restoreReveal = () => { shell.showItemInFolder = reveal }
  })
  try {
    await expect(page.evaluate(path => window.aether.fs.reveal(path), localFile))
      .rejects.toThrow('远程工作区的文件无法在本机文件资源管理器中显示')
    expect(await app!.evaluate(() => (globalThis as typeof globalThis & { localReveals?: string[] }).localReveals)).toEqual([])
  } finally {
    await app!.evaluate(() => { (globalThis as typeof globalThis & { restoreReveal?: () => void }).restoreReveal?.() })
  }
})

test('远程连接时顶部菜单只预览显式选中的本机文件，关标签即撤销', async () => {
  await selectMenuTask(taskA)
  await expect(work().locator('.work-workspace')).toHaveCount(0)
  await page.reload()
  await selectMenuTask(taskA)
  await expect(work().locator('.work-workspace')).toHaveCount(0)
  const name = '本机独立 #20%.md', file = join(fixture, name), sibling = join(fixture, '未选中的本机文件.txt')
  const marker = 'LOCAL_SELECTION_ONLY', bytes = Buffer.from(`﻿# ${marker}\n\n[其他文件](./未选中的本机文件.txt)\n`)
  writeFileSync(file, bytes)
  writeFileSync(sibling, 'Unselected sibling')
  await app!.evaluate(({ dialog, ipcMain }, path) => {
    const state = globalThis as typeof globalThis & { issuedPick?: { token: string; path: string } | null; restorePick?: () => void }
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => Promise<{ token: string; path: string } | null>> })._invokeHandlers
    const handlePick = handlers.get('fs:pick-file')
    if (!handlePick) throw new Error('Missing production file picker')
    const show = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    ipcMain.removeHandler('fs:pick-file')
    ipcMain.handle('fs:pick-file', async (event, ...args) => {
      state.issuedPick = await handlePick(event, ...args)
      return state.issuedPick
    })
    state.restorePick = () => {
      dialog.showOpenDialog = show
      ipcMain.removeHandler('fs:pick-file')
      ipcMain.handle('fs:pick-file', (event, ...args) => handlePick(event, ...args))
      state.issuedPick = null
    }
  }, file)
  const label = '打开本机文件（只读预览）…'
  const before = [contentReads.length, downloads.length, mutations.length]
  try {
    await expect(page.evaluate(path => window.aether.fs.readFile(path), file)).rejects.toThrow('拒绝访问工作区之外的路径')
    if (process.platform === 'darwin') {
      await expect.poll(() => app!.evaluate(({ Menu }, label) => Boolean(Menu.getApplicationMenu()?.items.find(item => item.label === '文件')
        ?.submenu?.items.find(item => item.label === '工作区标签')?.submenu?.items.find(item => item.label === label && item.enabled)), label)).toBe(true)
      await app!.evaluate(({ Menu }, label) => {
        const item = Menu.getApplicationMenu()?.items.find(item => item.label === '文件')
          ?.submenu?.items.find(item => item.label === '工作区标签')?.submenu?.items.find(item => item.label === label)
        if (!item) throw new Error('Missing Open Local File menu item')
        Reflect.apply(item.click, item, [])
      }, label)
    } else {
      await page.locator('.menu-bar__menus').getByRole('button', { name: '文件', exact: true }).click()
      await page.getByRole('menuitem', { name: '工作区标签', exact: true }).click()
      await page.getByRole('menu', { name: '工作区标签', exact: true }).getByRole('menuitem', { name: label, exact: true }).click()
    }
    const preview = work().locator('.work-resource-file:visible .work-artifact-panel-v2')
    await expect(preview).toHaveAttribute('data-file-read-status', 'current')
    await expect(preview.getByText(marker, { exact: true })).toBeVisible()
    await expect(preview.getByRole('link', { name: '其他文件', exact: true })).toHaveCount(0)
    const issued = await app!.evaluate(() => (globalThis as typeof globalThis & { issuedPick?: { token: string; path: string } | null }).issuedPick)
    expect(issued?.path).toBe(file)
    const token = issued!.token
    expect(await page.evaluate(async token => [...new Uint8Array(await window.aether.fs.readPickedFileBytes(token))], token)).toEqual([...bytes])
    await expect(page.evaluate(path => window.aether.fs.readPickedFile(path), sibling)).rejects.toThrow('本机文件引用已失效')
    await expect(page.evaluate(path => window.aether.fs.readExternalFile(path), sibling)).rejects.toThrow('远端引擎不能读取本机恢复文件')
    await expect(page.evaluate(path => window.aether.fs.readFile(path), file)).rejects.toThrow('拒绝访问工作区之外的路径')
    await expect(page.evaluate(path => window.aether.fs.writeFile(path, 'should not write'), file)).rejects.toThrow('拒绝访问工作区之外的路径')
    expect(readFileSync(file)).toEqual(bytes)
    const tab = work().getByRole('tab', { name, exact: true })
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await tab.press('Delete')
    await expect(tab).toHaveCount(0)
    await expect(work().locator('.work-workspace')).toHaveCount(0)
    await expect(page.evaluate(token => window.aether.fs.readPickedFile(token), token)).rejects.toThrow('本机文件引用已失效')
    expect([contentReads.length, downloads.length, mutations.length]).toEqual(before)
  } finally {
    await app!.evaluate(() => { (globalThis as typeof globalThis & { restorePick?: () => void }).restorePick?.() })
  }
})

test('正文文件右键菜单：按需操作、键盘入口及外链边界', async ({}, info) => {
  await selectMenuTask(taskA)
  const before = contentReads.length, beforeDownloads = downloads.length
  const link = answer().getByRole('link', { name: textName, exact: true })
  await openFileMenu(link)
  for (const label of ['打开文件', '打开方式', '另存为…', '复制路径', '复制文件内容', '在资源管理器中显示'])
    await expect(fileMenu().getByRole('menuitem', { name: label, exact: true })).toBeVisible()
  await expect(fileMenu().getByRole('menuitem', { name: '打开方式', exact: true })).toBeDisabled()
  await expect(fileMenu().getByRole('menuitem', { name: '在资源管理器中显示', exact: true })).toBeDisabled()
  expect(contentReads).toHaveLength(before); expect(downloads).toHaveLength(beforeDownloads)
  await page.screenshot({ path: info.outputPath('file-link-context-menu.png') })
  await expect(work().getByRole('region', { name: '任务工作区', exact: true })).toBeHidden()
  await page.keyboard.press('Escape'); await expect(fileMenu()).toBeHidden()
  await openFileMenu(link, true)
  await page.keyboard.press('Escape'); await expect(fileMenu()).toBeHidden()
  await expect(link).toBeFocused()

  await answer().getByRole('link', { name: '外部文件网页', exact: true }).click({ button: 'right' })
  await expect(webLinkMenu()).toBeVisible()
  await expect(fileMenu()).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(webLinkMenu()).toBeHidden()
  await answer().getByRole('link', { name: '无效会话文件', exact: true }).click({ button: 'right' })
  await expect(fileMenu()).toHaveCount(0)
  await expect(webLinkMenu()).toHaveCount(0)
  expect(contentReads).toHaveLength(before); expect(downloads).toHaveLength(beforeDownloads)
})

test('正文文件右键菜单：复制路径和内容保留特殊字符与会话归属', async () => {
  for (const id of [taskA, taskB]) {
    await selectMenuTask(id)
    const link = answer().getByRole('link', { name: textName, exact: true })
    const relative = `${directories.get(id)}/${textName}`, before = contentReads.length
    await openFileMenu(link)
    await fileMenu().getByRole('menuitem', { name: '复制路径', exact: true }).click()
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toBe(`${roots.get(id)}/${relative}`)
    expect(contentReads).toHaveLength(before)
    previewAllowed = true
    await openFileMenu(link, true)
    await fileMenu().getByRole('menuitem', { name: '复制文件内容', exact: true }).click()
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText().replace(/\r\n/g, '\n'))).toBe(assets.get(assetKey(id, relative))!.marker)
    expect(contentReads.slice(before)).toEqual([{ sessionId: id, path: relative, expectedRoot: roots.get(id), bindingEpoch: `binding-${id}` }])
    await expect(work().getByRole('region', { name: '任务工作区', exact: true })).toBeHidden()
  }
  await app!.evaluate(({ clipboard }) => clipboard.writeText('保留剪贴板原文'))
  previewAllowed = true
  await openFileMenu(table().getByRole('link', { name: names[0], exact: true }))
  await fileMenu().getByRole('menuitem', { name: '复制文件内容', exact: true }).click()
  await expect(page.getByText('此文件不是文本，无法复制文件内容。', { exact: true })).toBeVisible()
  expect(await app!.evaluate(({ clipboard }) => clipboard.readText())).toBe('保留剪贴板原文')
})

test('正文文件右键菜单：另存为保存原字节，取消不下载', async () => {
  await selectMenuTask(taskA)
  const destination = join(fixture, 'saved-original.xlsx'), canceledPath = join(fixture, 'canceled.xlsx')
  const link = answer().getByRole('link', { name: literalName, exact: true })
  const before = contentReads.length, beforeDownloads = downloads.length
  await app!.evaluate(({ dialog }, filePath) => {
    Object.assign(globalThis, { fileLinkSaveOriginal: dialog.showSaveDialog, fileLinkSaveCount: 0 })
    dialog.showSaveDialog = async () => {
      const state = globalThis as unknown as { fileLinkSaveCount: number }; state.fileLinkSaveCount++
      return { canceled: false, filePath }
    }
  }, destination)
  try {
    await openFileMenu(link)
    await fileMenu().getByRole('menuitem', { name: '另存为…', exact: true }).click()
    await expect.poll(() => existsSync(destination)).toBe(true)
    expect(readFileSync(destination).equals(assets.get(assetKey(taskA, literalName))!.bytes)).toBe(true)
    expect(downloads.slice(beforeDownloads)).toEqual([{ sessionId: taskA, path: literalName }])
    expect(contentReads).toHaveLength(before)
    await app!.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => {
        const state = globalThis as unknown as { fileLinkSaveCount: number }; state.fileLinkSaveCount++
        return { canceled: true, filePath }
      }
    }, canceledPath)
    await openFileMenu(link)
    await fileMenu().getByRole('menuitem', { name: '另存为…', exact: true }).click()
    await expect.poll(() => app!.evaluate(() => (globalThis as unknown as { fileLinkSaveCount: number }).fileLinkSaveCount)).toBe(2)
    expect(existsSync(canceledPath)).toBe(false)
    expect(downloads).toHaveLength(beforeDownloads + 1)
    expect(contentReads).toHaveLength(before)
  } finally {
    await app!.evaluate(({ dialog }) => {
      dialog.showSaveDialog = (globalThis as unknown as { fileLinkSaveOriginal: typeof dialog.showSaveDialog }).fileLinkSaveOriginal
    })
  }
})

test('登记超限时无需正文或预览即可保存原件，超大原件仍提供路径', async () => {
  const beforeReads = contentReads.length, beforeDownloads = downloads.length
  previewAllowed = false
  await work().locator('.work-sidebar__task').filter({ hasText: titles.get(deliveryTask)! }).click()
  await expect(work().getByRole('heading', { name: titles.get(deliveryTask)!, exact: true })).toBeVisible()
  const originals = answer().getByRole('region', { name: '登记超限的原件' })
  await expect(originals).toBeVisible()
  await expect(answer().locator('[data-process-expanded="true"], .work-message__answer')).toHaveCount(0)
  await expect(originals.getByRole('listitem')).toHaveCount(2 + aggregatePaths.length)
  expect(new Set(originalStats)).toEqual(new Set([originalPath, archiveOriginalPath, ...aggregatePaths, wrongTypePath, underLimitPath, refusedPath]))
  const big = originals.getByRole('listitem').filter({ hasText: archiveOriginalPath })
  await expect(big).toContainText('超过 50 MiB，请在远端工作区取用')
  await expect(big.getByRole('button', { name: '另存原件…' })).toHaveCount(0)
  await focusTestWindow()
  await big.getByRole('button', { name: '复制路径' }).click()
  await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toBe(`${roots.get(deliveryTask)}/${archiveOriginalPath}`)
  expect(downloads).toHaveLength(beforeDownloads)

  const destination = join(fixture, 'saved-delivery-original.mp4')
  await app!.evaluate(({ dialog }, filePath) => {
    Object.assign(globalThis, { originalSaveDialog: dialog.showSaveDialog })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, destination)
  try {
    const save = originals.getByRole('listitem').filter({ hasText: originalPath }).getByRole('button', { name: '另存原件…' })
    await save.press('Enter')
    await expect.poll(() => existsSync(destination)).toBe(true)
    expect(readFileSync(destination).equals(assets.get(assetKey(deliveryTask, originalPath))!.bytes)).toBe(true)
    expect(downloads.slice(beforeDownloads)).toEqual([{ sessionId: deliveryTask, path: originalPath }])
    expect(contentReads).toHaveLength(beforeReads)
  } finally {
    await app!.evaluate(({ dialog }) => {
      dialog.showSaveDialog = (globalThis as unknown as { originalSaveDialog: typeof dialog.showSaveDialog }).originalSaveDialog
    })
    await selectMenuTask(taskA)
  }
})

test('正文文件右键菜单：打开文件沿用右侧成果预览', async () => {
  await selectMenuTask(taskB)
  await openDocument(taskB, 1, 'menu')
})

test('历史文件链接首次点击和成果树选择打开同一份改动，不读取旧工作区', async () => {
  await selectMenuTask(taskA)
  const link = answer().getByRole('link', { name: '.oxlintrc.json', exact: true })
  await expect(link).toHaveAttribute('data-work-file-path', archivePath)
  const before = contentReads.length, beforeDirectories = directoryReads.length
  // Opening the panel may restore expanded folders of the current workspace.
  previewAllowed = true
  await link.click()
  const review = work().getByRole('region', { name: '本会话成果与改动', exact: true })
  const row = review.locator(`[role="treeitem"][data-path="${archivePath}"]`)
  const diff = review.locator('.work-session-artifacts__diff')
  await expect(row).toHaveAttribute('aria-selected', 'true')
  // A highlight alone is not success: the actual preview/diff must contain the stored bytes.
  await expect(review.locator('.work-session-artifacts__preview, .work-session-artifacts__diff')).toContainText(archiveMarker, { timeout: 8000 })
  await expect(diff).toHaveAttribute('data-diff-scope', 'net')
  await expect(diff).toHaveAttribute('data-change-id', archivedChanges[0].id)
  await review.locator(`[role="treeitem"][data-path="${archivedChanges[1].path}"]`).click()
  await expect(diff).toContainText('private')
  await row.click()
  await expect(diff).toHaveAttribute('data-diff-scope', 'net')
  await expect(diff).toHaveAttribute('data-change-id', archivedChanges[0].id)
  await expect(diff).toContainText(archiveMarker)

  // Explicit live-file reads still respect the current binding. Clicking the
  // same link again must reset that override, not keep showing its error.
  await review.getByRole('button', { name: '差异范围', exact: true }).click()
  await page.getByRole('menuitem', { name: /^当前内容/ }).click()
  await expect(review.getByRole('alert')).toContainText('文件不在当前任务工作区')
  await expect(review.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
  await expect(review.getByRole('button', { name: '只读预览', exact: true })).toBeVisible()
  await expect(review.getByRole('button', { name: '在系统中打开', exact: true })).toBeVisible()
  await link.click()
  await expect(diff).toContainText(archiveMarker)
  await expect(review.getByRole('alert')).toHaveCount(0)
  expect(contentReads.slice(before)).toEqual([])
  expect(directoryReads.slice(beforeDirectories).every(read => read.sessionId === taskA && ['', '.', directories.get(taskA)].includes(read.path))).toBe(true)
})

test('聊天网页默认内置打开并复用，右键可选系统浏览器，邮件和文件链接保持原路径', async () => {
  previewAllowed = true
  await selectMenuTask(taskA)
  // Task selection resets the read guard used by the file-link tests. This case
  // intentionally restores the existing document resource after web previews.
  previewAllowed = true
  const originalTabs = await mainBrowserTabs()
  await app!.evaluate(({ shell }) => {
    const state = globalThis as unknown as { chatOpenExternalOriginal?: typeof shell.openExternal; chatExternalUrls?: string[] }
    state.chatOpenExternalOriginal = shell.openExternal.bind(shell)
    state.chatExternalUrls = []
    shell.openExternal = async url => { state.chatExternalUrls!.push(url) }
  })
  const openedUrls = () => app!.evaluate(() => (globalThis as unknown as { chatExternalUrls: string[] }).chatExternalUrls)
  const pane = work().locator('#work-panel-browser')
  const address = pane.getByRole('textbox', { name: '网页地址', exact: true })
  const httpLink = answer().getByRole('link', { name: 'HTTP 聊天网页', exact: true })
  const menu = webLinkMenu()
  const internal = menu.getByRole('menuitem', { name: '打开', exact: true })
  const system = menu.getByRole('menuitem', { name: '在系统默认浏览器中打开', exact: true })
  try {
    for (const [name, url] of [['HTTP 聊天网页', chatHttp], ['HTTPS 聊天网页', chatHttps]] as const) {
      const before = await mainBrowserTabs()
      const link = answer().getByRole('link', { name, exact: true })
      await link.click()
      await expect.poll(async () => (await mainBrowserTabs()).filter(tab => tab.url === url).length).toBe(1)
      const created = await mainBrowserTabs()
      expect(created).toHaveLength(before.length + 1)
      await expect(pane.locator('.browser-view')).toBeVisible()
      await expect(address).toHaveValue(url)

      await link.click()
      await expect(address).toHaveValue(url)
      expect(await mainBrowserTabs()).toEqual(created)
    }

    const browserTabs = await mainBrowserTabs()
    await httpLink.click({ button: 'right' })
    await expect(menu.getByRole('menuitem')).toHaveText(['打开', '在系统默认浏览器中打开'])
    expect(await openedUrls()).toEqual([])
    expect(await mainBrowserTabs()).toEqual(browserTabs)
    await internal.click()
    await expect(menu).toBeHidden()
    await expect(address).toHaveValue(chatHttp)
    expect(await mainBrowserTabs()).toEqual(browserTabs)

    // Switching to the other tab ensures the system option cannot also reveal the clicked link internally.
    await page.evaluate(url => { window.open(url, '_blank') }, chatHttps)
    await expect(address).toHaveValue(chatHttps)
    expect(await mainBrowserTabs()).toEqual(browserTabs)

    await httpLink.focus()
    await page.keyboard.press('Shift+F10')
    await expect(internal).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(httpLink).toBeFocused()
    await page.keyboard.press('Shift+F10')
    await expect(internal).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(system).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(menu).toBeHidden()
    await expect.poll(openedUrls).toEqual([chatHttp])
    await expect(address).toHaveValue(chatHttps)
    expect(await mainBrowserTabs()).toEqual(browserTabs)

    for (const invalid of ['file:///notes.html', chatMailto, 'https://user@example.com', 'https:///example.com']) {
      await expect(page.evaluate(url => window.aether.browser.openInSystemBrowser(url), invalid))
        .rejects.toThrow('仅支持不含账号密码的有效 HTTP(S) 网页地址')
    }
    expect(await openedUrls()).toEqual([chatHttp])

    await answer().getByRole('link', { name: '邮件联系', exact: true }).click()
    await expect.poll(openedUrls).toEqual([chatHttp, chatMailto])
    expect(await mainBrowserTabs()).toEqual(browserTabs)

    // Artifact links still use the existing file preview rather than web navigation.
    const beforeDownloads = downloads.length
    await answer().locator('p').filter({ hasText: '显式链接：' }).getByRole('link').click()
    const artifact = work().locator('.work-artifact-panel-v2:visible')
    await expect(artifact).toHaveAttribute('data-document-session', taskA)
    await expect(artifact).toHaveAttribute('data-document-path', new RegExp(`${names[0].replace('.', '\\.')}$`))
    await expect(artifact.locator('.document-preview[data-document-preview="docx"]')).toBeVisible()
    await expect(artifact.frameLocator('iframe').first().getByText('INLINE_WORD_A', { exact: true })).toBeVisible()
    expect(await mainBrowserTabs()).toEqual(browserTabs)
    expect(downloads).toHaveLength(beforeDownloads)
    expect(await openedUrls()).toEqual([chatHttp, chatMailto])
  } finally {
    await app!.evaluate(({ shell }) => {
      const state = globalThis as unknown as { chatOpenExternalOriginal: typeof shell.openExternal }
      shell.openExternal = state.chatOpenExternalOriginal
    })
  }
  expect((await mainBrowserTabs()).length).toBe(originalTabs.length + 2)
})
