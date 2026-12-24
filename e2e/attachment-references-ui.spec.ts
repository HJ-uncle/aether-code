/** Real Electron: Default workspace attachment identity, native drag caret/ghost and
 * cancellation, long-text clipboard paste, durable drafts, admission/failure and model-facing receipts.
 * Build first; run serially with --config e2e/config/playwright.attachment-references.config.ts. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun, RootRunRequestConfig } from '../src/shared/root-run'
import type { FinalResult } from '../src/shared/final-result'
import type { ImageEditBase } from '../src/shared/model-kind'
import { board, showCanvas } from './fixtures/work-ai-canvas'
import type { ChatSsePayload } from '../src/shared/ipc'
import { stripOriginalDeliveryGuidance } from '../src/shared/delivery-fallback-contract'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { canvasStorageKey } from '../src/renderer/src/features/canvas/canvas-board'
import { parseMentionContent } from '../src/renderer/src/features/conversation/shared/mention-context'
import { ATTACHMENT_CHIP_DRAG_TYPE } from '../src/renderer/src/features/conversation/shared/attachment-editor-transfer'
import { SESSION_TOOLKITS, type SessionToolkit } from '../src/shared/toolkits'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const token = 'attachment-reference-token', model = 'attachment-reference-model'
const sessionId = 'work-attachment-references', workspaceRoot = '/remote/attachment-references'
const selectionFile = 'selection-guide.txt'
const editModel = 'reference-edit-model', baseName = '较早的原图.png', newerName = '最近的原图.png'
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
let imageBaseFixture = false, supportsImageBase = true
let deferredUpload: { hash: string; until: Promise<void> } | undefined
const imageInfoReads: string[] = []
let sentThumbnailPath: string | undefined
let thumbnailRecoveryFixture: 'transient' | 'permanent' | undefined
const thumbnailRecoveryRequests: Array<{ path: string; status: number }> = []
const sentThumbnailRequests: Array<{ sessionId: string; path: string; expectedRoot: string | null; bindingEpoch: string | null }> = []
const historicalImage = { name: '.ae/attachments/reference-material.png', displayName: '历史素材.png', type: 'image/png', attachmentId: 'historical-material' }
const titles = new Map([[sessionId, '附件引用验证']])
const resourceSkills = Array.from({ length: 3 }, (_, index) => ({ id: `resource-skill-${index + 1}`, name: `资料核对 ${index + 1}`, description: `核对第 ${index + 1} 类资料并保留完整来源。`, enabled: true }))
const officeSkill = { id: 'aether-office', name: 'aether-office', description: '办公文档指南', enabled: true }
const disabledSkill = { id: 'disabled-example', name: 'disabled-example', description: '已停用技能', enabled: false }
let modeFilteredSkills = false
const skillRequests: Array<{ available: string | null; sessionId: string | null; workspaceRoot: string | null; bindingEpoch: string | null; toolProfile: string | string[] | undefined }> = []
const resourceMcp = Array.from({ length: 3 }, (_, index) => ({ id: `resource-mcp-${index + 1}`, name: `文档服务 ${index + 1}`, description: `读取第 ${index + 1} 类项目文档与参考信息。`, enabled: true }))
const resourceBases = Array.from({ length: 3 }, (_, index) => ({ id: `resource-kb-${index + 1}`, name: `项目资料 ${index + 1}`, description: `第 ${index + 1} 类资料库。`, documentCount: index + 7, createdAt: 1 }))
type Mode = 'work'
interface UploadedFile { sessionId: string; path: string; bytes: Buffer; type: string }
interface DraftFile { path: string; name: string; type: string; attachmentId: string; referenceLabel?: string; inlineReference?: boolean }
// Upload tokens are deliberately live-process-only; persisted identity is the
// checked path and attachment metadata, all of which must survive reload.
const durableAttachments = (files: Array<DraftFile & { remoteUploadId?: string }> = []): DraftFile[] =>
  files.map(({ remoteUploadId: _token, ...file }) => file)
interface ResourceBindings { skills: string[]; mcpServers: string[]; knowledgeBases: string[] }
interface SavedDraft { text?: string; draft?: string; mentions: Array<{ source?: string; attachmentId?: string; path?: string; displayText: string; textOffset?: number }>; attachments?: DraftFile[]; imageEditBase?: ImageEditBase | null; resources?: ResourceBindings & { knowledgeBaseMentionsConsumed?: string[] } }
interface ClipboardSnapshot { text: string; html: string; rtf: string; image: string | null }
interface Point {
  x: number
  y: number
  boundary?: { mode: Mode; x: number; proseBefore: string; mentionKeys: string[] }
}
interface DragPresentation { caret: { x: number; y: number; width: number; height: number }; ghostOpacity: string | null }
interface DragSelection { text: string; collapsed: boolean; sourceChipSelected: boolean }
interface NativeDragEvent extends DragSelection { type: string; types: string[]; chipPayload: string; trusted: boolean; prevented: boolean; target: string }
interface NativeDragTrace {
  source: { text: string; chipKey: string | null }
  target: Point
  targetElement: string
  events: NativeDragEvent[]
  checkpoints: Array<DragSelection & { phase: string }>
  presentation?: DragPresentation
  ending: 'drop' | 'escape' | 'outside'
}
interface NativeDragProbe {
  source: NativeDragTrace['source']
  events: NativeDragEvent[]
  checkpoints: NativeDragTrace['checkpoints']
  snapshot: () => DragSelection
  dispose: () => void
}
const errors: string[] = [], chats: Record<string, unknown>[] = [], uploads: UploadedFile[] = []
const queuedImageWrites: UploadedFile[] = []
let deferredQueueStage: Promise<void> | undefined
const rejectedChats: Record<string, unknown>[] = []
let rejectNextChatFor: string | null = null
const dragTraces: NativeDragTrace[] = []
const files = new Map<string, UploadedFile>(), histories = new Map<string, EngineHistoryRow[]>(), runs = new Map<string, RootRun[]>()
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
const sessionToolkits = new Map<string, string[]>()
let toolkitDirectorySupported = true
let extraToolkits: SessionToolkit[] = []
let mcpReadCount = 0
let mcpReceiptProbe: { emit: (payload: ChatSsePayload) => void; finish: () => void } | undefined
type AdmittedFailureKind = 'capacity' | 'code' | 'stopReason' | 'inspection'
const inspectionFixture = '400 event:error\ndata:{"code":"DataInspectionFailed","request_id":"abc00123-0000-4000-8000-000000000001","message":"Input data may contain inappropriate content. FIXTURE_PRIVATE"}'
let nextAdmittedFailure: AdmittedFailureKind | undefined
let admittedFailureProbe: { emit: (payload: ChatSsePayload) => void; fail: () => void } | undefined
const repeatedFailureSummary = '工具连续失败或重复调用，任务已停止。请补充新的处理方式后继续，避免重复执行。'
const repeatedFailureDiagnostic = 'FIXTURE_REPEATED_TOOL_DIAGNOSTIC: read_file repeatedly returned the same page.'
const unavailableToolkits = new Set<string>()
let app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = '', canvasKey = '', generation = 0
let redPng = Buffer.alloc(0), bluePng = Buffer.alloc(0), materialPng = Buffer.alloc(0)
let clipboardSnapshot: ClipboardSnapshot | undefined
let menuPreviewFiles: string[] = []
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const fileKey = (owner: string, path: string): string => JSON.stringify([owner, path])
const currentRun = (owner: string): RootRun | undefined => runs.get(owner)?.at(-1)

function resetHistory(): void {
  if (admittedFailureProbe) throw new Error('An admitted-failure fixture must finish before resetting history')
  histories.clear(); runs.clear(); admissions.clear(); sessionToolkits.clear(); rejectNextChatFor = null; nextAdmittedFailure = undefined; generation++
  for (const [sessionId, title] of titles) {
    files.set(fileKey(sessionId, selectionFile), { sessionId, path: selectionFile, bytes: Buffer.from('Workspace selection fixture'), type: 'text/plain' })
    const now = Date.now() - 10_000
    const run: RootRun = { schemaVersion: 1, runId: `refs-root-${sessionId}-${generation}`, sessionId, turnId: `refs-turn-${sessionId}-${generation}`,
      userMessageId: `refs-user-${sessionId}-${generation}`, assistantMessageId: `refs-assistant-${sessionId}-${generation}`,
      seq: 1, version: 2, status: 'succeeded', modelId: imageBaseFixture ? editModel : model, pending: [], workspacePaths: [workspaceRoot],
      createdAt: now, updatedAt: now, startedAt: now - 10, finishedAt: now }
    const finalResult: FinalResult | undefined = imageBaseFixture ? {
      schemaVersion: 1, presentation: 'generated-image', sessionId, runId: run.runId, turnId: run.turnId,
      assistantMessageId: run.assistantMessageId, text: '', publishedAt: now,
      items: ([[baseName, redPng], [newerName, bluePng]] as const).map(([name, bytes], index) => ({
        id: `image-${index}`, assetId: `source-${index}`, kind: 'image', name, path: `.ae/results/source-${index}.png`,
        mimeType: 'image/png', size: bytes.length, sha256: sha256(bytes)
      }))
    } : undefined
    if (imageBaseFixture) files.set(fileKey(sessionId, historicalImage.name), { sessionId, path: historicalImage.name, bytes: materialPng, type: historicalImage.type })
    runs.set(sessionId, [run]); histories.set(sessionId, [
      { id: run.userMessageId, role: 'user', content: title, createdAt: now - 10, conversationId: run.turnId,
        metadata: { rootRunId: run.runId, ...(imageBaseFixture ? { attachments: [{ ...historicalImage, size: materialPng.length }] } : {}) } },
      { id: run.assistantMessageId, role: 'assistant', content: 'READY_FOR_REFERENCES：可添加附件。', createdAt: now, conversationId: run.turnId, metadata: { rootRunId: run.runId, finalResult } }
    ])
  }
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, sessionId = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const bytes = Buffer.concat(chunks)
  if (path === '/api/v1/workspace/upload' && request.method === 'POST') {
    const form = await new Request('http://fixture/upload', { method: 'POST', headers: { 'content-type': String(request.headers['content-type']) }, body: Uint8Array.from(bytes) }).formData()
    const blob = form.get('file'), owner = form.get('sessionId'), relative = form.get('path')
    if (!blob || typeof blob === 'string' || typeof owner !== 'string' || !titles.has(owner) || typeof relative !== 'string') throw new Error('Upload crossed reference session ownership')
    const file: UploadedFile = { sessionId: owner, path: relative, bytes: Buffer.from(await blob.arrayBuffer()), type: blob.type }
    uploads.push(file); files.set(fileKey(owner, relative), file)
    const pending = deferredUpload
    if (pending && sha256(file.bytes) === pending.hash) await pending.until
    response.end(envelope({ path: relative, size: file.bytes.length })); return
  }
  if (imageBaseFixture && path === '/api/v1/workspace/file/download' && request.method === 'GET') {
    const relative = url.searchParams.get('path') ?? '', file = files.get(fileKey(sessionId, relative))
    const root = url.searchParams.get('expectedRoot'), epoch = url.searchParams.get('bindingEpoch')
    if (!file || ((root !== null || epoch !== null) && (root !== workspaceRoot || epoch !== 'refs-binding')))
      throw new Error('Missing original or attachment binding mismatch')
    response.writeHead(200, { 'content-type': file.type, 'content-length': file.bytes.length }).end(file.bytes); return
  }
  const parsed: unknown = bytes.length ? JSON.parse(bytes.toString('utf8')) : {}, input = isRecord(parsed) ? parsed : {}
  if (imageBaseFixture && path === '/api/v1/workspace/file' && request.method === 'POST') {
    const { sessionId: owner, path: staged, encoding, content } = input
    if (typeof owner !== 'string' || !titles.has(owner) || typeof staged !== 'string' ||
        !/^\.ae\/attachments\/next-turn-[\w-]+\.png$/.test(staged) || encoding !== 'base64' || typeof content !== 'string')
      throw new Error('Unexpected queue attachment snapshot')
    const file: UploadedFile = { sessionId: owner, path: staged, bytes: Buffer.from(content, 'base64'), type: 'image/png' }
    queuedImageWrites.push(file); files.set(fileKey(owner, staged), file)
    await deferredQueueStage
    response.end(envelope({ path: staged, size: file.bytes.length })); return
  }
  const current = currentRun(sessionId), rows = histories.get(sessionId) ?? []
  if (imageBaseFixture && path === '/api/v1/conversation/result-asset') {
    const result = rows.map(row => row.metadata?.finalResult as FinalResult | undefined).find(result => result?.runId === url.searchParams.get('runId'))
    const item = result?.items.find(item => item.assetId === url.searchParams.get('assetId'))
    const bytes = item?.name === baseName ? redPng : bluePng
    if (!item || sha256(bytes) !== item.sha256) throw new Error('Unknown published original')
    response.end(envelope({ content: bytes.toString('base64'), encoding: 'base64', mimeType: item.mimeType,
      isBinary: true, tooLarge: false, truncated: false, totalSize: bytes.length })); return
  }
  const toolkitSession = /^\/api\/v1\/sessions\/([^/]+)\/toolkits$/.exec(path)
  if (path === '/api/v1/toolkits' && request.method === 'GET') {
    if (!toolkitDirectorySupported) { response.statusCode = 404; response.end(JSON.stringify({ code: 404, message: 'Not found' })); return }
    const builtin = SESSION_TOOLKITS.map(item => ({ ...item, toolNames: [`${item.id}_list`],
      available: !unavailableToolkits.has(item.id), ...(unavailableToolkits.has(item.id) ? { reason: '此 Agent 没有该工具包权限' } : {}) }))
    // Interleave sources to catch a keyboard order that disagrees with visible groups.
    response.end(envelope({ toolkits: [...builtin.slice(0, 1), ...extraToolkits, ...builtin.slice(1)] })); return
  }
  if (toolkitSession && request.method === 'GET') {
    response.end(envelope({ toolkits: sessionToolkits.get(decodeURIComponent(toolkitSession[1])) ?? [] })); return
  }
  if (thumbnailRecoveryFixture && path === '/api/v1/workspace/file/thumbnail' && request.method === 'GET') {
    const firstFailure = thumbnailRecoveryRequests.filter(item => item.path === url.searchParams.get('path')).length === 0
    const status = thumbnailRecoveryFixture === 'transient' && firstFailure ? 503 : thumbnailRecoveryFixture === 'permanent' ? 503 : 200
    thumbnailRecoveryRequests.push({ path: url.searchParams.get('path') ?? '', status })
    if (status === 503) {
      response.writeHead(503).end(JSON.stringify({ code: 50300, message: '图片服务暂时不可用', data: null })); return
    }
    const file = files.get(fileKey(sessionId, url.searchParams.get('path') ?? ''))
    if (!file) throw new Error('Missing transient-recovery fixture image')
    response.writeHead(200, { 'content-type': file.type, 'content-length': file.bytes.length,
      'x-image-width': '80', 'x-image-height': '60', 'x-thumb-width': '80', 'x-thumb-height': '60' }).end(file.bytes); return
  }
  if (sentThumbnailPath && path === '/api/v1/workspace/file/thumbnail' && request.method === 'GET' &&
      (url.searchParams.get('path') ?? '').replace(`${workspaceRoot}/`, '') === sentThumbnailPath) {
    const requestedPath = url.searchParams.get('path') ?? '', relative = requestedPath.replace(`${workspaceRoot}/`, '')
    sentThumbnailRequests.push({ sessionId, path: requestedPath, expectedRoot: url.searchParams.get('expectedRoot'), bindingEpoch: url.searchParams.get('bindingEpoch') })
    const file = files.get(fileKey(sessionId, relative))
    if (relative !== sentThumbnailPath || !file) throw new Error(`Unexpected sent thumbnail read: ${sessionId}/${relative}`)
    response.writeHead(200, {
      'content-type': file.type,
      'content-length': file.bytes.length,
      'x-image-width': '80',
      'x-image-height': '60'
    }).end(file.bytes); return
  }
  if (path === '/api/v1/workspace/file/info' || path === '/api/v1/workspace/file/content') {
    const relative = (url.searchParams.get('path') ?? '').replace(`${workspaceRoot}/`, ''), file = files.get(fileKey(sessionId, relative))
    if (!file) throw new Error(`Missing or cross-session reference read: ${sessionId}/${relative}`)
    const image = file.type.startsWith('image/')
    if (imageBaseFixture && path.endsWith('/info')) imageInfoReads.push(relative)
    response.end(envelope(path.endsWith('/info') ? { workspacePath: `${workspaceRoot}/${relative}`, size: file.bytes.length, isDirectory: false }
      : { content: file.bytes.toString(image ? 'base64' : 'utf8'), isBinary: image, totalSize: file.bytes.length, root: workspaceRoot, bindingEpoch: 'refs-binding' })); return
  }
  if (path === '/api/v1/chat/admission/context') {
    const matching = current ? { ...current, attemptId: `attempt-${current.runId}` } : null
    response.end(envelope({ protocolVersion: 1, tenantId: 'refs-tenant', sessionId, namespace: { id: 'refs-db', generation: 'one' },
      transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: matching, predecessor: matching ? { runId: matching.runId, attemptId: matching.attemptId, version: matching.version } : null })); return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    const accepted = admissions.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission, sessionId: accepted.run.sessionId,
      rootRunId: accepted.run.runId, turnId: accepted.run.turnId, userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId }, run: accepted.run,
      projection: { rootVersion: accepted.run.version, rootAttemptId: `attempt-${accepted.run.runId}`, user: { messageId: accepted.run.userMessageId, state: 'projected' },
        assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    const owner = String(input.sessionId)
    if (!titles.has(owner) || typeof input.message !== 'string') throw new Error('Unexpected chat owner or body')
    if (rejectNextChatFor === owner) {
      rejectNextChatFor = null; rejectedChats.push(input)
      response.writeHead(400).end(JSON.stringify({ code: 400, message: '测试服务明确拒收本条消息，请重试' })); return
    }
    chats.push(input)
    if (Array.isArray(input.toolkits)) sessionToolkits.set(owner, input.toolkits.filter((id): id is string => typeof id === 'string'))
    const requestConfig: RootRunRequestConfig = {}
    for (const key of ['skills', 'mcpServers', 'knowledgeBases'] as const) {
      if (Array.isArray(input[key])) requestConfig[key] = input[key].filter((id): id is string => typeof id === 'string')
    }
    if (Array.isArray(input.toolkits)) requestConfig.toolkits = sessionToolkits.get(owner)
    if (input.requiredModelKind === 'image') requestConfig.modelKind = 'image'
    const now = Date.now(), ordinal = (runs.get(owner)?.length ?? 0) + 1
    const run: RootRun = { schemaVersion: 1, runId: `refs-root-${owner}-${generation}-${ordinal}`, sessionId: owner, turnId: `refs-turn-${owner}-${generation}-${ordinal}`,
      userMessageId: `refs-user-${owner}-${generation}-${ordinal}`, assistantMessageId: `refs-assistant-${owner}-${generation}-${ordinal}`,
      seq: ordinal, version: 1, status: 'running', modelId: imageBaseFixture ? editModel : model, pending: [], workspacePaths: [workspaceRoot], createdAt: now, updatedAt: now, startedAt: now,
      ...(Object.keys(requestConfig).length ? { requestConfig } : {}) }
    const user: EngineHistoryRow = { id: run.userMessageId, role: 'user', content: input.message, createdAt: now, conversationId: run.turnId,
      metadata: { rootRunId: run.runId, attachments: Array.isArray(input.attachments) ? input.attachments : [],
        ...(input.imageEditBase !== undefined ? { imageEditBase: input.imageEditBase } : {}) } }
    const assistant: EngineHistoryRow = { id: run.assistantMessageId, role: 'assistant', content: 'REFERENCES_SENT_OK：已收到附件映射。',
      createdAt: now + 1, conversationId: run.turnId, metadata: { rootRunId: run.runId } }
    const terminal: RootRun = { ...run, version: 2, status: 'succeeded', updatedAt: now + 2, finishedAt: now + 2 }
    runs.set(owner, [...(runs.get(owner) ?? []), terminal]); histories.set(owner, [...(histories.get(owner) ?? []), user, assistant])
    if (isRecord(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: terminal })
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (nextAdmittedFailure) {
      const failureKind = nextAdmittedFailure; nextAdmittedFailure = undefined
      let sequence = 0
      const emit = (payload: ChatSsePayload): void => { response.write(`id: ${run.runId}:${++sequence}\ndata: ${JSON.stringify(payload)}\n\n`) }
      const publishRun = (next: RootRun): void => {
        runs.set(owner, [...(runs.get(owner) ?? []).slice(0, -1), next])
        if (isRecord(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: next })
      }
      publishRun(run)
      histories.set(owner, [...(histories.get(owner) ?? []).slice(0, -1), { ...assistant, content: '' }])
      emit({ run }); emit({ userMessage: user })
      admittedFailureProbe = { emit, fail: () => {
        const finishedAt = Date.now()
        const failed: RootRun = { ...run, version: 2, status: 'failed', updatedAt: finishedAt, finishedAt,
          error: failureKind === 'capacity' ? { code: 'CAPACITY_RETRIES_EXHAUSTED', message: 'capacity_exceeded' } : failureKind === 'inspection' ? { code: 'PROVIDER_ERROR', message: inspectionFixture } : { message: repeatedFailureDiagnostic, ...(failureKind === 'code' ? { code: 'REPEATED_FAILURE' } : {}) },
          ...(failureKind === 'stopReason' ? { stopReason: 'repeated_failure' } : {}) }
        publishRun(failed); emit({ run: failed }); response.end('data: [DONE]\n\n'); admittedFailureProbe = undefined
      } }
      return
    }
    if (stripOriginalDeliveryGuidance(String(input.message)) === 'MCP_RECEIPT_REFRESH_PROBE') {
      let sequence = 0
      const emit = (payload: ChatSsePayload): void => { response.write(`id: ${run.runId}:${++sequence}\ndata: ${JSON.stringify(payload)}\n\n`) }
      runs.set(owner, [...(runs.get(owner) ?? []).slice(0, -1), run])
      emit({ run }); emit({ userMessage: user })
      mcpReceiptProbe = { emit, finish: () => {
        runs.set(owner, [...(runs.get(owner) ?? []).slice(0, -1), terminal])
        emit({ content: String(assistant.content) }); emit({ run: terminal }); response.end('data: [DONE]\n\n'); mcpReceiptProbe = undefined
      } }
      return
    }
    const events: ChatSsePayload[] = [{ run }, { userMessage: user }, { content: String(assistant.content) }, { run: terminal }]
    events.forEach((payload, index) => response.write(`id: ${run.runId}:${index + 1}\ndata: ${JSON.stringify(payload)}\n\n`))
    response.end('data: [DONE]\n\n'); return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot: String(input.workspaceRoot) })); return }
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: rows, loadedTurnIds: users.map(row => row.id), revision: `${sessionId}-${rows.length}`, mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') { response.end(envelope({ text: '[]' })); return }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method === 'POST' && path === '/api/v1/codegraph/activate') { response.end(JSON.stringify({ ok: true })); return }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation: ${request.method} ${path}`)
  if (path === '/api/v1/mcp/servers') mcpReadCount++
  if (path === '/api/v1/skills') {
    skillRequests.push({ available: url.searchParams.get('available'), sessionId: url.searchParams.get('sessionId'), workspaceRoot: url.searchParams.get('workspaceRoot'), bindingEpoch: url.searchParams.get('bindingEpoch'), toolProfile: request.headers['x-aether-tool-profile'] })
    // The fixture distinguishes the management catalogue from the engine's
    // current-mode catalogue so the menu cannot pass by filtering test labels.
    const list = modeFilteredSkills
      ? url.searchParams.get('available') === '1' ? [officeSkill] : [officeSkill, disabledSkill]
      : resourceSkills
    response.end(envelope({ list })); return
  }
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'c'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'attachment-references' }
    : path === '/api/v1/mcp/servers' ? resourceMcp
    : path === '/api/v1/knowledge/bases' ? resourceBases
    : path === '/api/v1/models' ? [{ id: model, modelId: model, provider: 'openai', displayName: '附件测试模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } },
      ...(imageBaseFixture ? [{ id: editModel, modelId: editModel, provider: 'openai', modelKind: 'image', displayName: '底图编辑模型', isEnabled: true }] : [])]
    : path === '/api/v1/model-gateways/capabilities' && imageBaseFixture ? { standaloneImageGeneration: true, imageReferenceEditing: true, ...(supportsImageBase ? { imageEditBase: true } : {}) }
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId, source: 'persisted', eventId: null, finished: current?.status !== 'running', history: rows, projection: [], run: current,
      runs: runs.get(sessionId) ?? [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: current?.status === 'running', finished: current?.status !== 'running', run: current, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: runs.get(sessionId) ?? [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...titles].map(([id, title]) => ({ sessionId: id, title, lastAt: Date.now(), messageCount: histories.get(id)?.length ?? 0 }))
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [selectionFile, ...menuPreviewFiles].map(name => ({ name, path: name, isDirectory: false, size: 27, mtimeMs: 1 })), bindingEpoch: 'refs-binding' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const surface = (_mode: Mode): Locator => page.locator('.work-view')
const composer = (_mode: Mode): Locator => surface('work').getByRole('textbox', { name: '继续对话', exact: true })
const cards = (mode: Mode): Locator => surface(mode).locator('.attachment-strip__item')
const chips = (mode: Mode, id?: string): Locator => composer(mode).locator(`.mention-chip--attachment${id ? `[data-attachment-id="${id}"]` : ''}`)
const resourceChips = (mode: Mode): Locator => composer(mode).locator('.mention-chip--skill, .mention-chip--mcp, .mention-chip--kb')
async function composerProse(mode: Mode): Promise<string> {
  return composer(mode).evaluate(element => {
    const content = element.cloneNode(true) as HTMLElement
    content.querySelectorAll('[data-mention-key]').forEach(chip => chip.remove())
    return (content.textContent ?? '').replace(/\s+/g, ' ').trim()
  })
}
async function expectPlainInlineLabels(mode: Mode, labels: Locator): Promise<void> {
  await page.mouse.move(0, 0)
  await composer(mode).focus()
  const styles = await labels.evaluateAll(elements => elements.map(element => {
    const style = getComputedStyle(element)
    return { background: style.backgroundColor, shadow: style.boxShadow }
  }))
  expect(styles.length).toBeGreaterThan(0)
  for (const style of styles) expect(style).toEqual({ background: 'rgba(0, 0, 0, 0)', shadow: 'none' })
}
async function resourceBindings(mode: Mode): Promise<ResourceBindings> {
  const resources = (await savedDraft(mode)).resources
  return { skills: resources?.skills ?? [], mcpServers: resources?.mcpServers ?? [], knowledgeBases: resources?.knowledgeBases ?? [] }
}
async function selectResource(mode: Mode, name: string): Promise<void> {
  await composer(mode).focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' /')
  const picker = page.getByRole('listbox', { name: '选择 MCP、技能或知识库', exact: true })
  await picker.getByRole('option').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) }).click()
  await expect(picker).toHaveCount(0)
}
async function savedDraft(_mode: Mode): Promise<SavedDraft> {
  return page.evaluate(async ({ key, sessionId }) => {
    window.dispatchEvent(new Event('blur'))
    const bridge = (window as unknown as { aether?: { storage?: { isAvailable?: () => boolean; loadAll?: () => Promise<{ ok: boolean; entries: Record<string, unknown> }> } } }).aether?.storage
    let state: { tasks?: Array<SavedDraft & { id: string }> } | undefined
    if (bridge?.isAvailable?.() && bridge.loadAll) {
      const loaded = await bridge.loadAll()
      state = loaded.entries?.[key] as { tasks?: Array<SavedDraft & { id: string }> } | undefined
    }
    if (!state) state = JSON.parse(localStorage.getItem(key) ?? '{}') as { tasks?: Array<SavedDraft & { id: string }> }
    return state.tasks?.find(task => task.id === sessionId) ?? { mentions: [], attachments: [] }
  }, { key: storageKey, sessionId })
}
async function seed(mode: Mode): Promise<void> {
  resetHistory()
  await page.evaluate(({ key, canvas, sessionId, title, model, workspaceRoot }) => {
    window.dispatchEvent(new Event('blur'))
    for (const name of Object.keys(localStorage).filter(name => ['aether:chatDrafts', 'aether:session-request:', 'aether:composer-resources:', 'aether:knowledge-bases:'].some(prefix => name.startsWith(prefix)))) localStorage.removeItem(name)
    localStorage.removeItem(canvas)
    const state = { tasks: [{ id: sessionId, title, status: 'done', draft: '', mentions: [], createdAt: Date.now(), updatedAt: Date.now(),
      workspacePath: workspaceRoot, modelId: model, attachments: [], sources: [] }], activeTaskId: sessionId, homeDraft: '' }
    const bridge = (window as unknown as { aether?: { storage?: { isAvailable?: () => boolean; set?: (k: string, v: unknown) => boolean; delete?: (k: string) => boolean; flush?: () => void } } }).aether?.storage
    if (bridge?.isAvailable?.()) {
      bridge.delete?.(canvas)
      bridge.set?.(key, state)
      bridge.flush?.()
    }
    localStorage.setItem(key, JSON.stringify(state))
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 60 }))
  }, { key: storageKey, canvas: canvasKey, sessionId, title: titles.get(sessionId)!, model: imageBaseFixture ? editModel : model, workspaceRoot })
  await page.reload(); await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
  await expect(composer(mode)).toBeVisible()
  if (imageBaseFixture) await expect(surface(mode).getByRole('button', { name: '在画布中查看', exact: true })).toBeVisible()
  else await expect(surface(mode)).toContainText('READY_FOR_REFERENCES')
}
async function insertReference(mode: Mode, label: string, keyboard = false): Promise<void> {
  await composer(mode).focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('@')
  const picker = page.locator('.mention-ref-picker:visible')
  await expect(picker.getByRole('group', { name: '当前附件', exact: true })).toBeVisible()
  if (keyboard) {
    await page.keyboard.insertText(label)
    await expect(picker.getByRole('option')).toHaveCount(1); await page.keyboard.press('Enter')
  } else await picker.getByRole('option').filter({ has: page.locator('strong', { hasText: new RegExp(`^${label}$`) }) }).click()
  await expect(picker).toHaveCount(0)
}
async function textPoint(mode: Mode, text: string, edge: 'start' | 'end' = 'start'): Promise<Point> {
  return composer(mode).evaluate((box, { mode, needle, edge }) => {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('[data-mention-key]')) continue
      const offset = (node.textContent ?? '').indexOf(needle)
      if (offset < 0) continue
      const position = edge === 'end' ? offset + needle.length - 1 : offset
      const range = document.createRange(); range.setStart(node, position); range.setEnd(node, position + 1)
      const rect = range.getBoundingClientRect(), before = document.createRange()
      before.selectNodeContents(box); before.setEnd(node, edge === 'end' ? position + 1 : position)
      const content = before.cloneContents()
      content.querySelectorAll('[data-mention-key]').forEach(chip => chip.remove())
      return { x: edge === 'end' ? rect.right - 0.5 : rect.left + 0.5, y: rect.top + rect.height / 2,
        boundary: { mode, x: edge === 'end' ? rect.right : rect.left,
          proseBefore: (content.textContent ?? '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim(),
          mentionKeys: [...box.querySelectorAll<HTMLElement>('[data-mention-key]')].map(chip => chip.dataset.mentionKey!) } }
    }
    throw new Error(`Missing visible text drop target: ${needle}`)
  }, { mode, needle: text, edge })
}
async function emptyLinePoint(mode: Mode, anchor: string): Promise<Point> {
  return composer(mode).evaluate((box, { mode, anchor }) => {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('[data-mention-key]')) continue
      const offset = (node.textContent ?? '').indexOf(anchor)
      if (offset < 0) continue
      const end = offset + anchor.length, character = document.createRange()
      character.setStart(node, end - 1); character.setEnd(node, end)
      const rect = character.getBoundingClientRect(), style = getComputedStyle(box), bounds = box.getBoundingClientRect()
      const lineHeight = Number.parseFloat(style.lineHeight)
      if (!Number.isFinite(lineHeight)) throw new Error('The empty-line fixture needs an explicit line height')
      const left = bounds.left + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft)
      const before = document.createRange(); before.selectNodeContents(box); before.setEnd(node, end)
      const content = before.cloneContents(); content.querySelectorAll('[data-mention-key]').forEach(chip => chip.remove())
      return { x: left + 0.5, y: rect.top + lineHeight + rect.height / 2,
        boundary: { mode, x: left,
          proseBefore: (content.textContent ?? '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim(),
          mentionKeys: [...box.querySelectorAll<HTMLElement>('[data-mention-key]')].map(chip => chip.dataset.mentionKey!) } }
    }
    throw new Error(`Missing empty-line anchor: ${anchor}`)
  }, { mode, anchor })
}
async function expectEmptyLineReference(mode: Mode, reference: Locator, trace: NativeDragTrace, path: string, anchor: string): Promise<void> {
  const box = await reference.boundingBox()
  if (!box) throw new Error('Dropped reference has no layout')
  expect(trace.target.y).toBeGreaterThanOrEqual(box.y - 3)
  expect(trace.target.y).toBeLessThanOrEqual(box.y + box.height + 3)
  await expect.poll(async () => {
    const draft = await savedDraft(mode), mention = draft.mentions.find(item => item.path === path)
    return typeof mention?.textOffset === 'number' ? (draft.text ?? draft.draft ?? '').slice(0, mention.textOffset).slice(-anchor.length - 2) : null
  }).toBe(` ${anchor}\n`)
}
async function nativeDrag(source: Locator, targetPoint: () => Promise<Point>, ending: NativeDragTrace['ending'] = 'drop'): Promise<NativeDragTrace> {
  await source.scrollIntoViewIfNeeded(); const box = await source.boundingBox()
  if (!box) throw new Error('Drag source has no layout')
  // Scrolling the source can move both the composer and its cards. Coordinates
  // captured before this scroll silently drag to the wrong element.
  const target = await targetPoint()
  await source.evaluate((element, chipMime) => {
    const state = window as Window & { __attachmentDragProbe?: NativeDragProbe }
    state.__attachmentDragProbe?.dispose()
    const root = document.getElementById('root')
    if (!root) throw new Error('Missing React delegation root')
    const chip = element.closest<HTMLElement>('[data-mention-key]')
    const events: NativeDragEvent[] = [], checkpoints: NativeDragTrace['checkpoints'] = []
    const snapshot = (): DragSelection => {
      const selection = window.getSelection()
      return { text: selection?.toString() ?? '', collapsed: selection?.isCollapsed ?? true,
        sourceChipSelected: Boolean(chip?.isConnected && selection && !selection.isCollapsed && selection.containsNode(chip, true)) }
    }
    const record = (event: Event): void => {
      if (!(event instanceof DragEvent) || events.length >= 100) return
      const target = event.target instanceof Element ? event.target : null
      events.push({ ...snapshot(), type: event.type, types: [...event.dataTransfer?.types ?? []],
        chipPayload: event.type === 'dragstart' || event.type === 'drop' ? event.dataTransfer?.getData(chipMime) ?? '' : '',
        trusted: event.isTrusted, prevented: event.defaultPrevented, target: target ? `${target.tagName}.${target.getAttribute('class') ?? ''}` : '' })
    }
    // React stops propagation at this root. A later listener on the same node
    // still observes the actual native event after the product sets its MIME.
    const types = ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']
    types.forEach(type => root.addEventListener(type, record))
    state.__attachmentDragProbe = { source: { text: element.textContent ?? '', chipKey: chip?.dataset.mentionKey ?? null },
      events, checkpoints, snapshot, dispose: () => types.forEach(type => root.removeEventListener(type, record)) }
  }, ATTACHMENT_CHIP_DRAG_TYPE)
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  const checkpoint = async (phase: string): Promise<void> => page.evaluate(value => {
    const probe = (window as Window & { __attachmentDragProbe?: NativeDragProbe }).__attachmentDragProbe
    if (probe) probe.checkpoints.push({ phase: value, ...probe.snapshot() })
  }, phase)
  let pressed = false, trace: NativeDragTrace | undefined, presentation: DragPresentation | undefined
  try {
    await page.mouse.move(x, y); await page.mouse.down(); pressed = true
    await checkpoint('pointer-down')
    await page.mouse.move(x + 8, y + 3, { steps: 4 })
    await checkpoint('drag-started')
    await page.mouse.move(target.x, target.y, { steps: 18 }); await page.mouse.move(target.x, target.y)
    await checkpoint('before-drop')
    if (target.boundary) {
      const caret = page.locator('.mention-input-drop-caret')
      await expect(caret).toBeVisible()
      await expect(caret).toHaveAttribute('aria-hidden', 'true')
      await expect(caret).toHaveCSS('pointer-events', 'none')
      const caretBox = await caret.boundingBox()
      if (!caretBox) throw new Error('Visible drop caret has no layout')
      expect(caretBox.width).toBeGreaterThan(0); expect(caretBox.width).toBeLessThanOrEqual(4)
      expect(Math.abs(caretBox.x + caretBox.width / 2 - target.boundary.x)).toBeLessThanOrEqual(3)
      expect(target.y).toBeGreaterThanOrEqual(caretBox.y - 1)
      expect(target.y).toBeLessThanOrEqual(caretBox.y + caretBox.height + 1)
      const ghost = page.locator('.mention-chip-drag-preview')
      const internal = await source.evaluate(element => Boolean(element.closest('[data-mention-key]')))
      if (internal) {
        await expect(ghost).toHaveCount(1)
        await expect(ghost).toHaveCSS('opacity', '0.45')
        if (ending === 'drop' && !dragTraces.some(trace => trace.source.chipKey && trace.ending === 'drop' && trace.presentation)) {
          const clip = await composer(target.boundary.mode).boundingBox()
          if (clip) {
            const path = test.info().outputPath(`${target.boundary.mode}-drag-in-progress-${dragTraces.length + 1}.png`)
            await page.screenshot({ path, clip })
            await test.info().attach('引用拖拽进行中', { path, contentType: 'image/png' })
          }
        }
      }
      presentation = { caret: caretBox, ghostOpacity: internal ? await ghost.evaluate(element => getComputedStyle(element).opacity) : null }
    }
    if (ending === 'escape') await page.keyboard.press('Escape')
    if (ending === 'outside') await page.mouse.move(1, 1, { steps: 12 })
    if (ending !== 'drop') await expect(page.locator('.mention-input-drop-caret')).toBeHidden()
    await page.mouse.up(); pressed = false
  } finally {
    if (pressed) await page.mouse.up()
    trace = await page.evaluate(({ point, ending, presentation }) => {
      const state = window as Window & { __attachmentDragProbe?: NativeDragProbe }, probe = state.__attachmentDragProbe
      if (!probe) throw new Error('Native drag diagnostics were lost')
      const hit = document.elementFromPoint(point.x, point.y)
      const result: NativeDragTrace = { source: probe.source, target: point, targetElement: hit ? `${hit.tagName}.${hit.getAttribute('class') ?? ''}` : '',
        events: probe.events, checkpoints: [...probe.checkpoints, { phase: 'after-drop', ...probe.snapshot() }], ending, presentation }
      probe.dispose(); delete state.__attachmentDragProbe
      return result
    }, { point: target, ending, presentation })
    dragTraces.push(trace)
  }
  const starts = trace.events.filter(event => event.type === 'dragstart'), drops = trace.events.filter(event => event.type === 'drop')
  expect(starts, JSON.stringify(trace)).toHaveLength(1)
  expect(drops, JSON.stringify(trace)).toHaveLength(ending === 'drop' ? 1 : 0)
  expect(starts[0].trusted).toBe(true)
  expect(trace.events.some(event => event.type === 'dragend' && event.trusted), JSON.stringify(trace)).toBe(true)
  await expect(page.locator('.mention-input-drop-caret')).toBeHidden()
  await expect(page.locator('.mention-chip-drag-preview')).toHaveCount(0)
  if (ending === 'drop') expect(drops[0].trusted).toBe(true)
  if (trace.source.chipKey) {
    expect(starts[0].types).toContain(ATTACHMENT_CHIP_DRAG_TYPE)
    expect(JSON.parse(starts[0].chipPayload)).toMatchObject({ key: trace.source.chipKey })
    if (ending === 'drop') {
      expect(drops[0].types).toContain(ATTACHMENT_CHIP_DRAG_TYPE)
      expect(drops[0].prevented).toBe(true)
    }
    expect(trace.checkpoints.filter(value => value.phase !== 'after-drop').map(value => [value.phase, value.sourceChipSelected])).toEqual([
      ['pointer-down', false], ['drag-started', false], ['before-drop', false]
    ])
    expect(starts[0].sourceChipSelected).toBe(false)
  }
  if (target.boundary && ending === 'drop') {
    const { mode, mentionKeys, proseBefore } = target.boundary
    // Compare the committed document with the same visible boundary; a caret
    // painted at the pointer must not hide insertion at the previous selection.
    await expect.poll(() => composer(mode).evaluate((box, { key, previous }) => {
      const nodes = [...box.querySelectorAll<HTMLElement>('[data-mention-key]')]
      const chip = nodes.find(node => key ? node.dataset.mentionKey === key : !previous.includes(node.dataset.mentionKey!))
      if (!chip) return null
      const before = document.createRange(); before.selectNodeContents(box); before.setEndBefore(chip)
      const content = before.cloneContents(); content.querySelectorAll('[data-mention-key]').forEach(node => node.remove())
      return (content.textContent ?? '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim()
    }, { key: trace!.source.chipKey, previous: mentionKeys })).toBe(proseBefore)
  }
  return trace
}
async function beforeChip(chip: Locator): Promise<string> {
  return chip.evaluate(element => { const box = element.closest('[role="textbox"]')!, range = document.createRange(); range.selectNodeContents(box); range.setEndBefore(element); return range.toString().replace(/\u200b/g, '').trim() })
}
async function expectNoReferenceUnderline(reference: Locator): Promise<void> {
  const styles = await reference.evaluate(element => {
    const label = element.querySelector('.mention-chip__label')!, after = getComputedStyle(element, '::after')
    return { chip: getComputedStyle(element).textDecorationLine, label: getComputedStyle(label).textDecorationLine,
      drawnLine: !['none', 'normal'].includes(after.content) && after.display !== 'none' && Number.parseFloat(after.height) > 0 }
  })
  expect(styles.chip).not.toContain('underline'); expect(styles.label).not.toContain('underline')
  expect(styles.drawnLine).toBe(false)
}

async function expectCompactMentionRows(picker: Locator, descriptions: boolean): Promise<void> {
  const rows = await picker.getByRole('option').evaluateAll(elements => elements.map(element => {
    const row = element.getBoundingClientRect(), name = element.querySelector('strong')!, description = element.querySelector('small')!
    const nameBox = name.getBoundingClientRect(), descriptionBox = description.getBoundingClientRect()
    const icon = element.querySelector('.mention-ref-picker__icon, .attachment-ref-picker__preview')!
    return { height: row.height, nameHeight: nameBox.height, nameWhiteSpace: getComputedStyle(name).whiteSpace,
      descriptionVisible: description.getClientRects().length > 0, verticalOffset: Math.abs(nameBox.top - descriptionBox.top),
      descriptionRight: descriptionBox.right, rowRight: row.right, iconWidth: icon.getBoundingClientRect().width,
      title: element.getAttribute('title') }
  }))
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    // Popover transforms and display scaling can leave fractional layout noise.
    expect(row.height).toBeGreaterThanOrEqual(27.9); expect(row.height).toBeLessThanOrEqual(30.1)
    expect(row.nameHeight).toBeLessThanOrEqual(18.1); expect(row.nameWhiteSpace).toBe('nowrap')
    expect(row.iconWidth).toBeCloseTo(16, 1); expect(row.title).toBeTruthy()
    expect(row.descriptionVisible).toBe(descriptions)
    if (descriptions) { expect(row.verticalOffset).toBeLessThanOrEqual(1); expect(row.descriptionRight).toBeLessThanOrEqual(row.rowRight) }
  }
}

test.describe.serial('附件引用真实拖拽与往返', () => {
  test.beforeAll(async () => {
    resetHistory(); mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'attachment-references-profile-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    const source = engineStorageKey({ mode: 'remote', baseUrl: origin })
    storageKey = 'aether.work.state.v1:' + encodeURIComponent(source)
    canvasKey = canvasStorageKey(source, sessionId)
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: workspaceRoot,
      autoStartEngine: true, lastSessionId: sessionId, lastFolder: '', lastModelId: model, appearance: 'light', thinkingMode: 'off' }))
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 1000); window.show(); window.focus() })
    clipboardSnapshot = await app.evaluate(({ clipboard }) => ({ text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF(),
      image: clipboard.readImage().isEmpty() ? null : clipboard.readImage().toDataURL() }))
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
    const pngs = await page.evaluate(() => ['#d74343', '#285cdd', '#267744'].map(color => {
      const canvas = document.createElement('canvas'); canvas.width = 80; canvas.height = 60
      const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('Fixture canvas missing')
      ctx.fillStyle = color; ctx.fillRect(0, 0, 80, 60); return canvas.toDataURL('image/png').split(',')[1]
    }))
    ;[redPng, bluePng, materialPng] = pngs.map(data => Buffer.from(data, 'base64'))
  })
  test.beforeEach(() => { dragTraces.length = 0 })
  test.afterEach(async ({}, info) => {
    if (page && !page.isClosed()) {
      const path = info.outputPath('attachment-references.png'); await page.screenshot({ path, animations: 'disabled' })
      await info.attach('附件引用运行界面', { path, contentType: 'image/png' })
      if (info.status !== info.expectedStatus) await info.attach('editor-dom', { body: await page.locator('[contenteditable="true"][role="textbox"]:visible').evaluateAll(elements => elements.map(element => element.outerHTML).join('\n')), contentType: 'text/html' })
    }
    await info.attach('native-drag-events', { body: JSON.stringify(dragTraces, null, 2), contentType: 'application/json' })
    const thumbnailDiagnostics = page && !page.isClosed() ? await surface('work').locator('.attachment-strip__item').evaluateAll(elements => elements.map(element => ({
      title: element.querySelector('button')?.getAttribute('title') ?? null,
      source: element.querySelector('img')?.getAttribute('src') ?? null
    }))) : []
    await info.attach('attachment-http-receipts', { body: JSON.stringify({ errors, thumbnailDiagnostics, sentThumbnailRequests, chats, rejectedChats, uploads: uploads.map(({ bytes, ...file }) => ({ ...file, bytes: bytes.length })) }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([])
  })
  test.afterAll(async () => {
    try {
      if (app && clipboardSnapshot) await app.evaluate(({ clipboard, nativeImage }, saved) => clipboard.write({ text: saved.text, html: saved.html, rtf: saved.rtf,
        ...(saved.image ? { image: nativeImage.createFromDataURL(saved.image) } : {}) }), clipboardSnapshot)
      await app?.close()
    } finally {
      server.closeAllConnections(); if (server.listening) await new Promise<void>(done => server.close(() => done()))
      if (fixture) { const target = resolve(fixture); if (dirname(target) !== fixtureRoot || !basename(target).startsWith('attachment-references-profile-')) throw new Error(`Unsafe fixture cleanup: ${target}`)
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
    }
  })

  async function useCanvasBase(name: string): Promise<void> {
    await showCanvas(page)
    await board(page).getByRole('group', { name: `图片：${name}`, exact: true }).click({ button: 'right' })
    await page.getByRole('menu', { name: '画布图片操作', exact: true }).getByRole('menuitem', { name: '设为本轮底图', exact: true }).click()
  }

  async function mentionHistoricalImage(): Promise<void> {
    await composer('work').focus()
    await page.keyboard.press('Control+End'); await page.keyboard.insertText(' @历史素材')
    const picker = page.getByRole('listbox', { name: '选择当前附件', exact: true })
    await picker.getByRole('option').and(picker.locator(`[data-attachment-id="${historicalImage.attachmentId}"]`)).click()
    await expect(chips('work', historicalImage.attachmentId)).toBeVisible()
  }

  test('Work：画布明确底图传送旧原图字节，历史素材单独引用，重开回填不重发', async () => {
    imageBaseFixture = supportsImageBase = true
    const sentBefore = chats.length, uploadedBefore = uploads.length
    const prose = '仅调整较早原图的背景，保留主体，并参考'
    const input = composer('work'), baseStatus = surface('work').locator('.work-attachments [role="status"]').filter({ hasText: '本轮底图' })
    try {
      await seed('work')
      const source = { runId: currentRun(sessionId)!.runId, assetId: 'source-0' }
      await useCanvasBase(baseName)
      await expect(baseStatus).toContainText(baseName)
      expect(chats.slice(sentBefore)).toEqual([])
      const selection = (await savedDraft('work')).imageEditBase
      expect(selection).toEqual({ attachmentId: expect.any(String), sha256: sha256(redPng) })
      expect(uploads.slice(uploadedBefore)).toEqual([{ sessionId, path: expect.any(String), bytes: redPng, type: 'image/png' }])
      const uploaded = uploads[uploadedBefore]

      await input.fill(prose)
      await mentionHistoricalImage()
      await surface('work').getByRole('button', { name: '按参考图生成', exact: true }).click()
      await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
      expect(chats.slice(sentBefore)).toHaveLength(1)
      const chat = chats[sentBefore]
      expect(chat).toMatchObject({ sessionId, requiredModelKind: 'image', imageEditBase: selection, workspaceBindingEpoch: 'refs-binding' })
      const attachments = Array.isArray(chat.attachments) ? chat.attachments.filter(isRecord) : []
      expect(attachments).toEqual([
        expect.objectContaining({ attachmentId: selection?.attachmentId, sourceImage: source, referenceLabel: '图1' }),
        expect.objectContaining({ attachmentId: historicalImage.attachmentId, referenceLabel: '图2' })
      ])
      const uploadedPaths = attachments.map(item => String(item.name).replace(`${workspaceRoot}/`, ''))
      expect(uploadedPaths).toEqual([uploaded.path, historicalImage.name])
      expect(uploadedPaths.map(path => files.get(fileKey(sessionId, path))?.bytes)).toEqual([redPng, materialPng])
      expect(parseMentionContent(String(chat.message)).refs.map(ref => ref.a)).toEqual([historicalImage.attachmentId])

      await expect.poll(async () => (await savedDraft('work')).imageEditBase).toBeUndefined()
      await page.reload()
      await expect(input).toHaveText('')
      const originalMessage = surface('work').getByRole('article', { name: '用户消息', exact: true }).filter({ hasText: prose })
      await originalMessage.hover()
      await originalMessage.getByRole('button', { name: '添加到对话', exact: true }).click()
      await expect(baseStatus).toContainText(baseName)
      await expect(chips('work', historicalImage.attachmentId)).toBeVisible()
      await expect.poll(() => composerProse('work')).toBe(prose)
      expect((await savedDraft('work')).imageEditBase).toEqual(selection)
      expect(chats.slice(sentBefore)).toHaveLength(1)
      expect(uploads.slice(uploadedBefore)).toHaveLength(1)
    } finally {
      imageBaseFixture = false
    }
  })

  test('Work：底图选择以最后一次为准，发送前校验原件字节和引擎能力', async () => {
    imageBaseFixture = supportsImageBase = true
    const sentBefore = chats.length, uploadedBefore = uploads.length
    const prose = '只修改当前明确选中的底图'
    const input = composer('work')
    let release!: () => void
    deferredUpload = { hash: sha256(redPng), until: new Promise<void>(resolve => { release = resolve }) }
    try {
      await seed('work')
      await input.fill(prose)
      await useCanvasBase(baseName)
      await expect.poll(() => uploads.slice(uploadedBefore).map(item => sha256(item.bytes))).toEqual([sha256(redPng)])
      await expect(page.getByText('正在读取所选底图…', { exact: true })).toBeVisible()
      await useCanvasBase(newerName)
      await expect(page.getByText(/^本轮底图：.*最近的原图\.png$/)).toBeVisible()
      const selection = (await savedDraft('work')).imageEditBase
      expect(selection).toEqual({ attachmentId: expect.any(String), sha256: sha256(bluePng) })
      const earlier = uploads[uploadedBefore], selected = uploads[uploadedBefore + 1]
      release()
      await expect.poll(() => imageInfoReads.includes(earlier.path)).toBe(true)
      expect(selected.bytes).toEqual(bluePng)
      expect(chats.slice(sentBefore)).toEqual([])

      const send = surface('work').getByRole('button', { name: '按参考图生成', exact: true })
      const replacement = Buffer.from(bluePng); replacement[replacement.length - 1] ^= 1
      files.set(fileKey(sessionId, selected.path), { ...selected, bytes: replacement })
      await send.click()
      await expect(surface('work')).toContainText(/本轮底图已不可用/)
      expect(chats.slice(sentBefore)).toEqual([])
      expect((await savedDraft('work')).imageEditBase).toEqual(selection)
      expect(await composerProse('work')).toBe(prose)

      files.set(fileKey(sessionId, selected.path), selected)
      supportsImageBase = false
      await send.click()
      await expect(surface('work')).toContainText(/不支持指定本轮底图/)
      expect(chats.slice(sentBefore)).toEqual([])
      expect((await savedDraft('work')).imageEditBase).toEqual(selection)

      await surface('work').getByRole('button', { name: `移除附件 ${newerName}`, exact: true }).click()
      await expect(surface('work').getByRole('button', { name: '解除底图', exact: true })).toHaveCount(0)
      await expect(surface('work').locator('.work-attachments')).toHaveCount(0)
      await expect.poll(async () => (await savedDraft('work')).imageEditBase).toBeUndefined()
      const generate = surface('work').getByRole('button', { name: '生成图片', exact: true })
      await expect(generate).toBeEnabled()
      await generate.click()
      await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
      expect(chats.slice(sentBefore)).toHaveLength(1)
      expect(chats[sentBefore]).not.toHaveProperty('imageEditBase')
      expect(chats[sentBefore].attachments ?? []).toEqual([])
    } finally {
      release()
      deferredUpload = undefined
      imageBaseFixture = false
      supportsImageBase = true
    }
  })

  test('Work：排队回执迟到时保留后来编辑的正文、历史素材和新底图', async () => {
    imageBaseFixture = supportsImageBase = true
    const sentBefore = chats.length, stagedBefore = queuedImageWrites.length
    const input = composer('work'), queuedText = '保留旧原图构图，只参考素材的配色', newPrefix = '排队以后新写的草稿：'
    const queue = surface('work').getByRole('region', { name: '下一轮消息队列', exact: true })
    let release = () => {}
    try {
      await seed('work')
      await input.fill('MCP_RECEIPT_REFRESH_PROBE')
      await surface('work').getByRole('button', { name: '生成图片', exact: true }).click()
      await expect.poll(() => currentRun(sessionId)?.status).toBe('running')
      await expect(input).toHaveText('')

      await useCanvasBase(baseName)
      await expect(surface('work').getByText(/^本轮底图：.*较早的原图\.png$/)).toBeVisible()
      const queuedBase = (await savedDraft('work')).imageEditBase
      expect(queuedBase).toEqual({ attachmentId: expect.any(String), sha256: sha256(redPng) })
      await input.fill(queuedText)
      await mentionHistoricalImage()
      deferredQueueStage = new Promise<void>(resolve => { release = resolve })
      await expect(surface('work').getByRole('button', { name: '发送方式', exact: true })).toHaveCount(0)
      await expect(surface('work').getByRole('button', { name: '排到下一轮', exact: true })).toBeEnabled()
      await expect(surface('work').getByRole('button', { name: '停止任务', exact: true })).toBeVisible()
      await input.press('Enter')
      await expect.poll(() => queuedImageWrites.slice(stagedBefore).map(file => sha256(file.bytes))).toEqual([sha256(redPng)])
      await input.focus()
      await page.keyboard.press('Control+Home'); await page.keyboard.insertText(newPrefix)
      await expect(chips('work', historicalImage.attachmentId)).toBeVisible()
      await expect.poll(() => composerProse('work')).toBe(newPrefix + queuedText)
      await useCanvasBase(newerName)
      await expect(surface('work').getByText(/^本轮底图：.*最近的原图\.png$/)).toBeVisible()
      const editedDraft = await savedDraft('work')
      expect(editedDraft.imageEditBase).toEqual({ attachmentId: expect.any(String), sha256: sha256(bluePng) })
      expect(editedDraft.imageEditBase?.attachmentId).not.toBe(queuedBase?.attachmentId)

      release()
      await queue.getByRole('button', { name: /下一轮.*1 条待发/ }).click()
      await expect(queue).toContainText(`底图：${baseName}`)
      const loaded = await page.evaluate(async taskId => {
        const { mode, baseUrl, instanceId, accountId } = await window.aether.engine.getSnapshot()
        return window.aether.workQueue.invoke({ taskId, expectedEngine: { mode, baseUrl, instanceId, accountId }, action: { kind: 'read' } })
      }, sessionId)
      if (!loaded.ok) throw new Error(loaded.message)
      expect(loaded.value.state.entries).toHaveLength(1)
      const [queued] = loaded.value.state.entries
      const [oldOriginal, material] = queuedImageWrites.slice(stagedBefore)
      expect([oldOriginal?.bytes, material?.bytes]).toEqual([redPng, materialPng])
      expect(queued).toMatchObject({ phase: 'pending', envelope: { imageEditBase: queuedBase,
        attachments: [{ attachmentId: queuedBase?.attachmentId, path: oldOriginal.path, sha256: sha256(redPng) },
          { attachmentId: historicalImage.attachmentId, path: material.path, sha256: sha256(materialPng) }],
        draft: { text: expect.stringContaining(queuedText), mentions: [expect.objectContaining({ attachmentId: historicalImage.attachmentId, path: material.path })] } } })
      expect(queued.envelope.draft.text).not.toContain(newPrefix)
      const cancelQueued = queue.getByRole('button', { name: '取消这条待发消息', exact: true })
      await expect(cancelQueued).toBeEnabled()
      const draftSnapshot = ({ draft, mentions, attachments, imageEditBase }: SavedDraft) => ({ draft, mentions, attachments, imageEditBase })
      await expect.poll(async () => draftSnapshot(await savedDraft('work'))).toEqual(draftSnapshot(editedDraft))
      await expect(chips('work', historicalImage.attachmentId)).toBeVisible()
      expect(chats.slice(sentBefore).map(chat => chat.message)).toEqual(['MCP_RECEIPT_REFRESH_PROBE'])

      await cancelQueued.click()
      await expect(queue).toHaveCount(1)
      await queue.getByRole('button', { name: '保留', exact: true }).click()
      await expect(cancelQueued).toBeVisible()
      await cancelQueued.click()
      await queue.getByRole('button', { name: '确认取消这条待发消息', exact: true }).click()
      await expect(queue).toHaveCount(0)
    } finally {
      release()
      deferredQueueStage = undefined
      mcpReceiptProbe?.finish()
      imageBaseFixture = false
    }
  })

  test('Work：底图编辑失败后重开，编辑原描述恢复同一组原件且不会自动重发', async () => {
    imageBaseFixture = supportsImageBase = true
    const sentBefore = chats.length, uploadedBefore = uploads.length
    const prose = '保留所选旧原图的构图，只参考这张素材的配色'
    const input = composer('work')
    const send = surface('work').getByRole('button', { name: '按参考图生成', exact: true })
    try {
      await seed('work')
      await useCanvasBase(baseName)
      await expect(surface('work').getByText(/^本轮底图：.*较早的原图\.png$/)).toBeVisible()
      const selection = (await savedDraft('work')).imageEditBase
      expect(selection).toEqual({ attachmentId: expect.any(String), sha256: sha256(redPng) })
      await input.fill(prose)
      await mentionHistoricalImage()
      nextAdmittedFailure = 'code'
      await send.click()
      await expect.poll(() => Boolean(admittedFailureProbe)).toBe(true)
      await expect(input).toBeEmpty()
      admittedFailureProbe!.fail()
      const notice = surface('work').locator('.work-error-notice--compact')
      await expect(notice).toBeVisible()
      await page.reload()
      await expect(input).toBeEmpty()
      expect((await savedDraft('work')).imageEditBase).toBeUndefined()

      await notice.getByRole('button', { name: '任务恢复更多操作', exact: true }).click()
      await page.getByRole('menuitem', { name: '编辑原描述', exact: true }).click()
      await expect(surface('work').getByText(/^本轮底图：.*较早的原图\.png$/)).toBeVisible()
      await expect(chips('work', historicalImage.attachmentId)).toBeVisible()
      await expect.poll(() => composerProse('work')).toBe(prose)
      expect((await savedDraft('work')).imageEditBase).toEqual(selection)
      expect(chats.slice(sentBefore)).toHaveLength(1)

      await send.click()
      await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
      expect(chats.slice(sentBefore)).toHaveLength(2)
      const [original, retry] = chats.slice(sentBefore)
      expect(retry.imageEditBase).toEqual(original.imageEditBase)
      expect(retry.attachments).toEqual(original.attachments)
      expect(parseMentionContent(String(retry.message)).refs.map(ref => ref.a)).toEqual([historicalImage.attachmentId])
      expect(uploads.slice(uploadedBefore).map(file => file.bytes)).toEqual([redPng])
    } finally {
      admittedFailureProbe?.fail()
      nextAdmittedFailure = undefined
      imageBaseFixture = false
    }
  })

  test('Work：@ 单列分组、工具包键盘选择、正文保留与会话恢复', async ({}, info) => {
    await seed('work')
    const input = composer('work'), picker = page.locator('.mention-ref-picker:visible')
    const toolkits = input.locator('.mention-chip--toolkit')
    const beforeChats = chats.length
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'grouped-menu-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('GROUPED_MENU_ATTACHMENT') }
    ])
    await expect(cards('work')).toHaveCount(0)
    await expect(chips('work')).toHaveText('grouped-menu-notes.txt')
    await input.fill('@')
    await expect(picker.getByRole('listbox', { name: '选择引用或工具包' })).toHaveAttribute('aria-busy', 'false')
    await expect(picker.getByRole('tab')).toHaveCount(0)
    await expect(picker.getByRole('group')).toHaveCount(5)
    await expect(input).toBeFocused()
    await expectCompactMentionRows(picker, true)
    await picker.screenshot({ path: info.outputPath('mention-menu-compact.png'), animations: 'disabled' })
    await info.attach('mention-menu-compact', { path: info.outputPath('mention-menu-compact.png'), contentType: 'image/png' })
    // Exercise the menu's own responsive container without changing the user's app or settings.
    await picker.evaluate(element => { (element as HTMLElement).style.maxWidth = '260px' })
    await expectCompactMentionRows(picker, false)
    await picker.screenshot({ path: info.outputPath('mention-menu-narrow-260px.png'), animations: 'disabled' })
    await info.attach('mention-menu-narrow-260px', { path: info.outputPath('mention-menu-narrow-260px.png'), contentType: 'image/png' })
    await picker.evaluate(element => { (element as HTMLElement).style.removeProperty('max-width') })
    await expectCompactMentionRows(picker, true)
    // Keep the real groups, including project materials, and exercise a short scrollport. Measuring
    // the push-off boundary catches overlapping headings as well as lost stickiness.
    const list = picker.getByRole('listbox', { name: '选择引用或工具包', exact: true })
    await page.mouse.move(0, 0)
    await picker.evaluate(element => { (element as HTMLElement).style.maxHeight = '100px' })
    await list.evaluate(element => { element.scrollTop = 0 })
    const groupPositions = await list.evaluate(element => {
      const top = element.getBoundingClientRect().top + element.clientTop
      return [...element.querySelectorAll('.mention-ref-picker__group')].map(group => {
        const heading = group.querySelector('.mention-ref-picker__heading')!.getBoundingClientRect()
        return { label: group.getAttribute('aria-label')!, start: heading.top - top, height: heading.height }
      })
    })
    expect(groupPositions.map(group => group.label)).toEqual(['项目素材', '当前附件', '文件与目录', '协作 Agent', '内置工具包'])
    const scrollList = async (top: number): Promise<void> => {
      await list.evaluate(async (element, top) => {
        element.scrollTop = top
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      }, top)
      expect(Math.abs(await list.evaluate(element => element.scrollTop) - top)).toBeLessThanOrEqual(1)
    }
    const stickyGeometry: unknown[] = []
    try {
      for (let index = 0; index < groupPositions.length; index++) {
        const current = groupPositions[index]
        await scrollList(current.start + 8)
        const geometry = await list.evaluate((element, label) => {
          const viewport = element.getBoundingClientRect(), top = viewport.top + element.clientTop
          const group = [...element.querySelectorAll('.mention-ref-picker__group')].find(item => item.getAttribute('aria-label') === label)!
          const heading = group.querySelector('.mention-ref-picker__heading')!, box = heading.getBoundingClientRect()
          const row = [...group.querySelectorAll('[role="option"]')].find(item => {
            const rect = item.getBoundingClientRect()
            return Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, box.bottom) > 8
          })
          const rowBox = row?.getBoundingClientRect()
          const point = rowBox ? { x: rowBox.left + rowBox.width / 2,
            y: (Math.max(rowBox.top, box.bottom) + Math.min(rowBox.bottom, viewport.bottom)) / 2 } : null
          return { label, top: box.top - top, height: box.height,
            headingHit: document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('.mention-ref-picker__heading') === heading,
            rowHit: Boolean(row && point && document.elementFromPoint(point.x, point.y)?.closest('[role="option"]') === row), point }
        }, current.label)
        stickyGeometry.push(geometry)
        expect(Math.abs(geometry.top), `${current.label} stays at the scrollport top`).toBeLessThanOrEqual(1)
        expect(geometry.headingHit, `${current.label} paints above scrolling rows`).toBe(true)
        if (geometry.point) expect(geometry.rowHit, `${current.label} leaves its visible row clickable`).toBe(true)
        if (index > 0) {
          const previous = picker.getByRole('group', { name: groupPositions[index - 1].label, exact: true }).locator('.mention-ref-picker__heading')
          const previousBottom = await previous.evaluate(element => element.getBoundingClientRect().bottom)
          const viewportTop = await list.evaluate(element => element.getBoundingClientRect().top + element.clientTop)
          expect(previousBottom).toBeLessThanOrEqual(viewportTop + 1)
        }
        if (index < groupPositions.length - 1) {
          const next = groupPositions[index + 1]
          await scrollList(next.start - next.height / 2)
          const boundary = await list.evaluate((element, labels) => {
            const top = element.getBoundingClientRect().top + element.clientTop
            return labels.map(label => {
              const group = [...element.querySelectorAll('.mention-ref-picker__group')].find(item => item.getAttribute('aria-label') === label)!
              const rect = group.querySelector('.mention-ref-picker__heading')!.getBoundingClientRect()
              return { label, top: rect.top - top, bottom: rect.bottom - top }
            })
          }, [current.label, next.label])
          stickyGeometry.push({ boundary })
          expect(boundary[0].top, `${current.label} is pushed out by ${next.label}`).toBeLessThan(-1)
          expect(boundary[0].bottom).toBeLessThanOrEqual(boundary[1].top + 1)
          expect(boundary[1].top).toBeGreaterThan(1)
          expect(boundary[1].top).toBeLessThan(next.height)
        }
      }
      await info.attach('mention-menu-sticky-geometry', { body: JSON.stringify(stickyGeometry, null, 2), contentType: 'application/json' })
      const stickyCapture = info.outputPath('mention-menu-sticky-toolkit-heading.png')
      await picker.screenshot({ path: stickyCapture, animations: 'disabled' })
      await info.attach('mention-menu-sticky-toolkit-heading', { path: stickyCapture, contentType: 'image/png' })
      const attachmentIndex = groupPositions.findIndex(group => group.label === '当前附件')
      await scrollList(groupPositions[attachmentIndex].start + 8)
      const attachmentPoint = (stickyGeometry[attachmentIndex * 2] as { point: { x: number; y: number } }).point
      // The attachment is already the active option, so a real pointer click
      // tests the exposed row beneath the heading without keyboard auto-scrolling.
      await page.mouse.click(attachmentPoint.x, attachmentPoint.y)
      await expect(picker).toHaveCount(0); await expect(chips('work')).toHaveCount(1)
      await expect(chips('work')).toHaveText('grouped-menu-notes.txt')
      expect(chats).toHaveLength(beforeChats)
    } finally {
      if (await picker.count()) await picker.evaluate(element => { (element as HTMLElement).style.removeProperty('max-height') })
    }
    await input.fill('@')
    await expect(chips('work')).toHaveCount(0)
    await expect(list).toHaveAttribute('aria-busy', 'false')
    await expectCompactMentionRows(picker, true)
    const active = picker.locator('[role="option"][aria-selected="true"]')
    await page.keyboard.press('Home')
    await expect(active).toHaveCount(1); await expect(active).toHaveAttribute('data-attachment-id', /.+/)
    await page.keyboard.press('ArrowDown'); await expect(active).toHaveAttribute('data-reference-kind', 'file')
    await page.keyboard.press('ArrowDown'); await expect(active).toHaveAttribute('data-reference-kind', 'agent')
    await expect(active).toContainText('调研')
    await page.keyboard.press('End'); await expect(active).toHaveAttribute('data-toolkit-id', SESSION_TOOLKITS.at(-1)!.id)
    await input.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
    await expect(picker).toBeVisible(); await expect(toolkits).toHaveCount(0)
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0); await expect(input).toHaveText('@')
    expect(chats).toHaveLength(beforeChats)

    await input.fill('@工具包')
    await expect(picker.locator('[data-toolkit-id]')).toHaveCount(SESSION_TOOLKITS.length)
    await expectCompactMentionRows(picker, true)
    await picker.screenshot({ path: info.outputPath('toolkit-catalogue-packages.png'), animations: 'disabled' })
    await info.attach('toolkit-catalogue-packages', { path: info.outputPath('toolkit-catalogue-packages.png'), contentType: 'image/png' })

    await input.fill('@agent 调研')
    await expect(picker.getByRole('option')).toHaveCount(1)
    await page.keyboard.press('Tab')
    await expect(input.locator('.mention-chip--agent')).toHaveCount(1)
    await expect(input.locator('.mention-chip--agent')).toHaveText('调研')
    await expect(picker).toHaveCount(0)

    await input.fill('BEFORE ')
    await insertReference('work', '附件1', true)
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' MIDDLE  AFTER')
    const draftBefore = await savedDraft('work')
    await input.evaluate(box => {
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode())) {
        const at = (node.textContent ?? '').indexOf(' AFTER')
        if (at < 0) continue
        const range = document.createRange(); range.setStart(node, at); range.collapse(true)
        ;(box as HTMLElement).focus()
        const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range)
        return
      }
      throw new Error('Missing text after the insertion point')
    })
    await page.keyboard.insertText('@Agent 管理')
    await expect(picker.getByRole('group', { name: '内置工具包', exact: true })).toBeVisible()
    await page.keyboard.press('End'); await page.keyboard.press('Enter')
    await expect(picker).toHaveCount(0); await expect(toolkits).toHaveCount(1); await expect(input).toBeFocused()
    await expect(toolkits).toContainText('Agent 管理')
    await expect(surface('work').locator('.work-resource-strip')).toHaveCount(0)
    await expect(input.locator('.mention-chip--agent')).toHaveCount(0)
    await expect.poll(async () => (await savedDraft('work')).mentions.filter(item => item.source === 'toolkit').length).toBe(1)
    const inlineDraft = await savedDraft('work')
    expect(inlineDraft.draft).toContain('MIDDLE @toolkit:agent-management')
    expect(inlineDraft.draft).toContain(' AFTER')
    expect(inlineDraft.mentions.filter(item => item.source !== 'toolkit')).toEqual(draftBefore.mentions)
    await expect(chips('work')).toHaveCount(1)
    await expect(input.locator('.mention-chip')).toHaveCount(2)
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').screenshot({ path: info.outputPath('toolkit-inline-composer.png') })
    await page.reload(); await expect(input).toBeVisible(); await expect(toolkits).toHaveCount(1)
    await expect.poll(async () => (await savedDraft('work')).draft).toBe(inlineDraft.draft)
    expect((await savedDraft('work')).mentions).toEqual(inlineDraft.mentions)

    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' @Agent 管理')
    await expect(picker.locator('[data-toolkit-id="agent-management"]')).toHaveAttribute('data-toolkit-selected', 'true')
    await page.keyboard.press('Enter'); await expect(picker).toHaveCount(0); await expect(toolkits).toHaveCount(1)
    expect((await savedDraft('work')).draft).not.toContain('@Agent 管理')
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1)
    expect(chats[beforeChats].toolkits).toEqual(['agent-management'])
    expect(chats[beforeChats].collaborators ?? []).toEqual([])
    expect(parseMentionContent(String(chats[beforeChats].message)).refs.filter(ref => ref.t === 'agent')).toEqual([])
    expect(parseMentionContent(String(chats[beforeChats].message)).refs.filter(ref => ref.t === 'toolkit')).toHaveLength(1)
    await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
    await expect(input).toBeEmpty()
    await expect(surface('work').locator('.message__bubble-content .mention-chip--toolkit')).toHaveCount(1)
    await input.fill('@Agent 管理')
    await expect(picker.locator('[data-toolkit-id="agent-management"]')).toBeVisible()
    await page.keyboard.press('Enter'); await expect(toolkits).toHaveCount(1)
    await input.fill('TOOLKIT_REMOVED')
    await expect(toolkits).toHaveCount(0)
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 2)
    expect(chats[beforeChats + 1].toolkits).toEqual([])
    await expect(input).toBeEmpty()
    await page.reload(); await expect(input).toBeVisible(); await expect(toolkits).toHaveCount(0)
    await input.fill('@Agent 管理')
    await expect(picker.locator('[data-toolkit-id="agent-management"]')).toHaveAttribute('data-toolkit-selected', 'false')
    await picker.screenshot({ path: info.outputPath('grouped-toolkit-menu.png'), animations: 'disabled' })
    await info.attach('grouped-toolkit-menu', { path: info.outputPath('grouped-toolkit-menu.png'), contentType: 'image/png' })
    await page.keyboard.press('Escape')

    await input.fill('')
    const toolkitMessage = surface('work').getByRole('article', { name: '用户消息', exact: true })
      .filter({ has: page.locator('.mention-chip--toolkit') }).first()
    await toolkitMessage.getByRole('button', { name: '添加到对话', exact: true }).click()
    await expect(toolkits).toHaveCount(1)
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' 编辑旧消息 @Agent 管理')
    await expect(picker.locator('[data-toolkit-id="agent-management"]')).toHaveAttribute('data-toolkit-selected', 'false')
    // Re-selecting an existing historical chip is explicit opt-in, without duplicating the chip.
    await page.keyboard.press('Enter'); await expect(toolkits).toHaveCount(1)
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 3)
    expect(chats[beforeChats + 2].toolkits).toEqual(['agent-management'])
    expect(parseMentionContent(String(chats[beforeChats + 2].message)).refs.filter(ref => ref.t === 'toolkit')).toHaveLength(1)
  })

  test('Work：知识库引用独立授权并持续至会话主动取消，重载不恢复已发送标签', async () => {
    await seed('work')
    const input = composer('work'), beforeChats = chats.length
    await selectResource('work', resourceBases[0].name)
    await expect(input.locator('.mention-chip--kb')).toHaveText(resourceBases[0].name)
    await expect.poll(async () => (await savedDraft('work')).resources?.knowledgeBases).toEqual([resourceBases[0].id])
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' 读取知识库里的内容')
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1)
    const request = chats[beforeChats]
    expect(request).toMatchObject({ sessionId: sessionId, knowledgeBases: [resourceBases[0].id] })
    expect(request.toolkits ?? []).toEqual([])
    const message = parseMentionContent(String(request.message))
    expect(message.body).toContain(`知识库：${resourceBases[0].name}`)
    expect(message.refs.filter(reference => reference.t === 'kb')).toMatchObject([{ p: resourceBases[0].id, d: resourceBases[0].name }])
    await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
    await expect(input).toBeEmpty()
    await expect.poll(async () => (await savedDraft('work')).resources).toMatchObject({
      knowledgeBases: [resourceBases[0].id], knowledgeBaseMentionsConsumed: [resourceBases[0].id]
    })
    await page.evaluate(({ key, sessionId }) => {
      const state = JSON.parse(localStorage.getItem(key)!)
      state.tasks.push({ ...state.tasks.find((task: { id: string }) => task.id === sessionId),
        id: 'work-knowledge-isolated', title: 'KB_ISOLATED_TASK', resources: { skills: [], mcpServers: [], knowledgeBases: [] } })
      localStorage.setItem(key, JSON.stringify(state))
    }, { key: storageKey, sessionId })
    await page.reload(); await expect(input).toBeVisible()
    await expect(input.locator('.mention-chip--kb')).toHaveCount(0)
    await expect(input).toBeEmpty()
    await page.locator('.work-sidebar__task-row[data-task-id="work-knowledge-isolated"] .work-sidebar__task').click()
    await input.fill('/kb')
    const isolatedPicker = page.getByRole('listbox', { name: '选择 MCP、技能或知识库', exact: true })
    await expect(isolatedPicker.getByRole('option')).toHaveCount(3)
    await expect(isolatedPicker.locator('[aria-checked="true"]')).toHaveCount(0)
    await input.fill(''); await page.keyboard.press('Escape')
    await page.locator(`.work-sidebar__task-row[data-task-id="${sessionId}"] .work-sidebar__task`).click()
    await expect.poll(() => resourceBindings('work')).toEqual({ skills: [], mcpServers: [], knowledgeBases: [resourceBases[0].id] })
    await expect(input.locator('.mention-chip--kb')).toHaveCount(0)
    await input.fill('继续读取，不重新选择知识库')
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 2)
    expect(chats[beforeChats + 1]).toMatchObject({ knowledgeBases: [resourceBases[0].id] })
    expect(parseMentionContent(String(chats[beforeChats + 1].message)).refs.filter(reference => reference.t === 'kb')).toEqual([])
    await expect(input).toBeEmpty()

    // Cancellation is discoverable in the same compact menu and works by keyboard.
    await input.fill('保留这段说明 /kb')
    const picker = page.getByRole('listbox', { name: '选择 MCP、技能或知识库', exact: true })
    const selected = picker.getByRole('option').filter({ has: page.locator('strong', { hasText: new RegExp(`^${resourceBases[0].name}$`) }) })
    await expect(selected).toHaveAttribute('data-checked', 'true')
    await expect(selected).toHaveAttribute('title', /点击取消/)
    await page.keyboard.press('Home'); await page.keyboard.press('Enter')
    await expect(picker).toHaveCount(0)
    expect(await composerProse('work')).toBe('保留这段说明')
    await expect.poll(() => resourceBindings('work')).toEqual({ skills: [], mcpServers: [], knowledgeBases: [] })
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 3)
    expect(chats[beforeChats + 2].knowledgeBases).toEqual([])

    // Pointer cancellation before send removes only that KB label, preserving other refs.
    await input.fill('其他内容 ')
    await selectResource('work', resourceSkills[0].name)
    await selectResource('work', resourceBases[0].name)
    await selectResource('work', resourceBases[0].name)
    await expect(input.locator('.mention-chip--kb')).toHaveCount(0)
    await expect(input.locator('.mention-chip--skill')).toHaveText(resourceSkills[0].name)
    expect(await composerProse('work')).toBe('其他内容')
    await expect.poll(() => resourceBindings('work')).toEqual({ skills: [resourceSkills[0].id], mcpServers: [], knowledgeBases: [] })
  })

  test('Work：/ 资源菜单只展示当前模式可用技能，办公技能可选择并发送', async () => {
    modeFilteredSkills = true; skillRequests.length = 0
    try {
      await seed('work')
      const input = composer('work'), picker = page.getByRole('listbox', { name: '选择 MCP、技能或知识库', exact: true })
      const beforeChats = chats.length
      await input.fill('/skill')
      await expect(picker.getByRole('option').locator('strong')).toHaveText([officeSkill.name])
      await expect.poll(() => skillRequests.some(request => request.available === '1' && request.sessionId === sessionId && request.workspaceRoot === workspaceRoot && request.bindingEpoch === 'refs-binding' && request.toolProfile === 'general')).toBe(true)
      await expect(picker.getByRole('option').filter({ hasText: disabledSkill.name })).toHaveCount(0)

      await input.fill('/disabled-')
      await expect(picker.getByRole('option')).toHaveCount(0)
      await expect(picker).toContainText('没有匹配资源')
      await input.fill('/aether-office')
      await expect(picker.getByRole('option').locator('strong')).toHaveText([officeSkill.name])
      await page.keyboard.press('Enter')
      await expect(picker).toHaveCount(0)
      await expect(input.locator('.mention-chip--skill')).toHaveText(officeSkill.name)
      await expect.poll(async () => (await savedDraft('work')).resources?.skills).toEqual([officeSkill.id])
      expect(chats).toHaveLength(beforeChats)

      await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' 整理办公文档')
      await surface('work').getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => chats.length).toBe(beforeChats + 1)
      expect(chats[beforeChats]).toMatchObject({ sessionId: sessionId, skills: [officeSkill.id] })
      expect(parseMentionContent(String(chats[beforeChats].message)).refs.filter(ref => ref.t === 'skill').map(ref => ref.p)).toEqual([officeSkill.id])
      await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
    } finally { modeFilteredSkills = false }
  })

  test('Work：/ 资源菜单紧凑分组吸顶、跨组键盘选择与实际发送绑定', async ({}, info) => {
    await seed('work')
    const input = composer('work'), picker = page.getByRole('listbox', { name: '选择 MCP、技能或知识库', exact: true })
    const list = picker.locator('.resource-picker__list'), beforeChats = chats.length
    const original = 'RESOURCE_BEFORE / RESOURCE_AFTER', preserved = 'RESOURCE_BEFORE RESOURCE_AFTER'
    await input.fill(original)
    await input.evaluate(element => {
      element.focus()
      const node = element.firstChild
      if (!node || node.nodeType !== Node.TEXT_NODE) throw new Error('Resource query fixture requires a text node')
      const range = document.createRange(); range.setStart(node, (node.textContent ?? '').indexOf('/') + 1); range.collapse(true)
      const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range)
    })
    await page.keyboard.press('Backspace')
    await page.keyboard.insertText('/')
    await expect(picker).toBeVisible(); await expect(picker.getByRole('option')).toHaveCount(9)
    await expect(picker.getByRole('group')).toHaveCount(3)
    for (const name of ['技能', 'MCP 服务', '知识库']) await expect(picker.getByRole('group', { name, exact: true })).toHaveCount(1)
    await expect(picker.locator('.resource-picker__title, .resource-picker__badge, kbd, .resource-picker__footer')).toHaveCount(0)
    const checkRows = async (descriptions: boolean): Promise<void> => {
      const expectedHeight = Number.parseFloat(await picker.evaluate(element => getComputedStyle(element).getPropertyValue('--menu-row-height')))
      expect(expectedHeight).toBeGreaterThan(0)
      const rows = await picker.getByRole('option').evaluateAll(elements => elements.map(element => {
        const name = element.querySelector('strong')!, description = element.querySelector('small')!, icon = element.querySelector('svg')!
        const row = element.getBoundingClientRect(), label = name.getBoundingClientRect(), summary = description.getBoundingClientRect()
        return { height: row.height, font: getComputedStyle(name).fontSize, descriptionFont: getComputedStyle(description).fontSize,
          icon: icon.getBoundingClientRect().width, visible: description.getClientRects().length > 0,
          lineOffset: Math.abs(label.top - summary.top), right: summary.right - row.right, nameHeight: label.height }
      }))
      for (const row of rows) {
        // Fractional window scaling can round the computed token by a small amount.
        expect(row.height).toBeCloseTo(expectedHeight, 0)
        expect(row.font).toBe('12px'); expect(row.descriptionFont).toBe('11px'); expect(row.icon).toBe(16)
        expect(row.nameHeight).toBeCloseTo(18, 0); expect(row.visible).toBe(descriptions)
        if (descriptions) { expect(row.lineOffset).toBeLessThanOrEqual(1); expect(row.right).toBeLessThanOrEqual(1) }
      }
    }
    await checkRows(true)
    await picker.evaluate(element => { (element as HTMLElement).style.maxWidth = '260px' })
    await checkRows(false)
    await picker.evaluate(element => { (element as HTMLElement).style.removeProperty('max-width'); (element as HTMLElement).style.maxHeight = '100px' })
    await checkRows(true); await page.mouse.move(0, 0)
    await list.evaluate(element => { element.scrollTop = 0 })
    const positions = await list.evaluate(element => {
      const top = element.getBoundingClientRect().top + element.clientTop
      return [...element.querySelectorAll('.resource-picker__group')].map(group => {
        const rect = group.querySelector('.resource-picker__heading')!.getBoundingClientRect()
        return { name: group.getAttribute('aria-label')!, start: rect.top - top, height: rect.height }
      })
    })
    const scrollTo = async (top: number): Promise<void> => {
      await list.evaluate(async (element, top) => { element.scrollTop = top
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      }, top)
      expect(Math.abs(await list.evaluate(element => element.scrollTop) - top)).toBeLessThanOrEqual(1)
    }
    let firstRowPoint: { x: number; y: number } | null = null
    for (let index = 0; index < positions.length; index++) {
      const current = positions[index]
      await scrollTo(current.start + 8)
      const geometry = await list.evaluate((element, name) => {
        const viewport = element.getBoundingClientRect()
        const group = [...element.querySelectorAll('.resource-picker__group')].find(item => item.getAttribute('aria-label') === name)!
        const heading = group.querySelector('.resource-picker__heading')!, header = heading.getBoundingClientRect()
        const row = group.querySelector('[role="option"]')!, rect = row.getBoundingClientRect()
        const point = { x: rect.left + rect.width / 2, y: (Math.max(rect.top, header.bottom) + Math.min(rect.bottom, viewport.bottom)) / 2 }
        return { top: header.top - viewport.top - element.clientTop,
          headingHit: document.elementFromPoint(header.left + header.width / 2, header.top + header.height / 2)?.closest('.resource-picker__heading') === heading,
          rowHit: document.elementFromPoint(point.x, point.y)?.closest('[role="option"]') === row, point }
      }, current.name)
      expect(Math.abs(geometry.top), `${current.name} stays against the scrollport top`).toBeLessThanOrEqual(1)
      expect(geometry.headingHit).toBe(true); expect(geometry.rowHit).toBe(true)
      if (index === 0) firstRowPoint = geometry.point
      if (index < positions.length - 1) {
        const next = positions[index + 1]
        await scrollTo(next.start - next.height / 2)
        const edges = await list.evaluate((element, names) => {
          const top = element.getBoundingClientRect().top + element.clientTop
          return names.map(name => {
            const group = [...element.querySelectorAll('.resource-picker__group')].find(item => item.getAttribute('aria-label') === name)!
            const rect = group.querySelector('.resource-picker__heading')!.getBoundingClientRect()
            return { top: rect.top - top, bottom: rect.bottom - top }
          })
        }, [current.name, next.name])
        expect(edges[0].top).toBeLessThan(-1)
        expect(edges[0].bottom).toBeLessThanOrEqual(edges[1].top + 1)
        expect(edges[1].top).toBeGreaterThan(1); expect(edges[1].top).toBeLessThan(next.height)
      }
    }
    const capture = info.outputPath('resource-menu-sticky-knowledge.png')
    await picker.screenshot({ path: capture, animations: 'disabled' })
    await info.attach('resource-menu-sticky-knowledge', { path: capture, contentType: 'image/png' })
    await scrollTo(positions[0].start + 8)
    if (!firstRowPoint) throw new Error('Missing visible skill row')
    await page.mouse.click(firstRowPoint.x, firstRowPoint.y)
    await expect(picker).toHaveCount(0)
    await expect.poll(async () => (await savedDraft('work')).resources?.skills).toEqual([resourceSkills[0].id])
    expect(await composerProse('work')).toBe(preserved)
    await expect(input.locator('.mention-chip--skill')).toHaveText(resourceSkills[0].name)
    await expect(input).toBeFocused(); expect(chats).toHaveLength(beforeChats)

    await page.keyboard.press('Control+End'); await page.keyboard.insertText(' /')
    await expect(picker.getByRole('option')).toHaveCount(9)
    await picker.evaluate(element => { (element as HTMLElement).style.maxHeight = '100px' })
    const active = picker.getByRole('option', { selected: true })
    await page.keyboard.press('Home'); await expect(active.locator('strong')).toHaveText(resourceSkills[0].name)
    await page.keyboard.press('End'); await expect(active.locator('strong')).toHaveText(resourceBases[2].name)
    await expect(active).toBeInViewport({ ratio: 1 })
    const keyboardClearance = await active.evaluate(element => {
      const heading = element.closest('.resource-picker__group')!.querySelector('.resource-picker__heading')!
      return element.getBoundingClientRect().top - heading.getBoundingClientRect().bottom
    })
    expect(keyboardClearance).toBeGreaterThanOrEqual(-1)
    await page.keyboard.press('Tab'); await expect(picker).toHaveCount(0)
    await expect.poll(async () => (await savedDraft('work')).resources?.knowledgeBases).toEqual([resourceBases[2].id])
    expect(await composerProse('work')).toBe(preserved)
    await expect(input.locator('.mention-chip--kb')).toHaveText(resourceBases[2].name)
    expect(chats).toHaveLength(beforeChats)

    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' /mcp')
    await expect(picker.getByRole('group')).toHaveCount(1)
    await expect(picker.getByRole('group', { name: 'MCP 服务', exact: true }).getByRole('option')).toHaveCount(3)
    await page.keyboard.press('Home'); await page.keyboard.press('ArrowDown')
    await expect(active.locator('strong')).toHaveText(resourceMcp[1].name)
    await page.keyboard.press('Enter'); await expect(picker).toHaveCount(0)
    await expect.poll(async () => (await savedDraft('work')).resources).toMatchObject({
      skills: [resourceSkills[0].id], mcpServers: [resourceMcp[1].id], knowledgeBases: [resourceBases[2].id]
    })
    expect(await composerProse('work')).toBe(preserved)
    expect(chats).toHaveLength(beforeChats)
    await expect(resourceChips('work')).toHaveCount(3)
    await expect(input.locator('.mention-chip--mcp')).toHaveText(resourceMcp[1].name)
    await expect(surface('work').locator('.work-resource-strip')).toHaveCount(0)
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1)
    expect(chats[beforeChats]).toMatchObject({ sessionId: sessionId, skills: [resourceSkills[0].id],
      mcpServers: [resourceMcp[1].id], knowledgeBases: [resourceBases[2].id] })
    const sent = parseMentionContent(String(chats[beforeChats].message))
    expect(sent.body).toContain('RESOURCE_BEFORE'); expect(sent.body).toContain('RESOURCE_AFTER')
    expect(sent.refs.filter(ref => ['skill', 'mcp', 'kb'].includes(ref.t)).map(ref => [ref.t, ref.p, ref.d]))
      .toEqual([['skill', resourceSkills[0].id, resourceSkills[0].name], ['kb', resourceBases[2].id, resourceBases[2].name], ['mcp', resourceMcp[1].id, resourceMcp[1].name]])
    await expect(resourceChips('work')).toHaveCount(0)
    await expect(input).toBeEmpty()
    await expect.poll(() => resourceBindings('work')).toEqual({ skills: [], mcpServers: [], knowledgeBases: [resourceBases[2].id] })
    await expect(surface('work').getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await expect(surface('work')).toContainText('REFERENCES_SENT_OK')
  })

  for (const mode of ['work'] as const) test(`${mode}：资源正文标签支持拖拽删除撤销，发送绑定与标签一致`, async ({}, info) => {
    await seed(mode)
    const input = composer(mode), beforeChats = chats.length
    const expected: ResourceBindings = { skills: [resourceSkills[0].id], mcpServers: [resourceMcp[1].id], knowledgeBases: [resourceBases[2].id] }
    await input.fill('RESOURCE_LEFT RESOURCE_RIGHT ')
    await selectResource(mode, resourceSkills[0].name)
    await selectResource(mode, resourceMcp[1].name)
    await selectResource(mode, resourceBases[2].name)
    await expect(resourceChips(mode).locator('.mention-chip__label')).toHaveText([resourceSkills[0].name, resourceMcp[1].name, resourceBases[2].name])
    await expectPlainInlineLabels(mode, resourceChips(mode))
    await expect(surface(mode).locator('.work-resource-strip, .resource-binding-strip')).toHaveCount(0)
    await expect.poll(() => resourceBindings(mode)).toEqual(expected)
    expect(await composerProse(mode)).toBe('RESOURCE_LEFT RESOURCE_RIGHT')
    // Re-selecting a binding must consume the slash query without duplicating its label.
    await selectResource(mode, resourceSkills[0].name)
    await expect(input.locator('.mention-chip--skill')).toHaveCount(1)
    await expect(resourceChips(mode)).toHaveCount(3)
    const mcp = input.locator('.mention-chip--mcp'), skill = input.locator('.mention-chip--skill')
    await nativeDrag(mcp.locator('.mention-chip__label'), () => textPoint(mode, 'RESOURCE_RIGHT'))
    await expect.poll(() => beforeChip(mcp)).toBe('RESOURCE_LEFT')
    await skill.focus(); await page.keyboard.press('Delete')
    await expect(skill).toHaveCount(0)
    await expect.poll(() => resourceBindings(mode)).toEqual({ ...expected, skills: [] })
    await input.focus(); await page.keyboard.press('Control+Z')
    await expect(skill).toHaveText(resourceSkills[0].name)
    await expect.poll(() => resourceBindings(mode)).toEqual(expected)
    await page.keyboard.press('Control+Y')
    await expect(skill).toHaveCount(0)
    await expect.poll(() => resourceBindings(mode)).toEqual({ ...expected, skills: [] })
    const saved = await savedDraft(mode)
    await page.reload(); await expect(input).toBeVisible()
    await expect(resourceChips(mode).locator('.mention-chip__label')).toHaveText([resourceMcp[1].name, resourceBases[2].name])
    await expect.poll(() => resourceBindings(mode)).toEqual({ ...expected, skills: [] })
    expect((await savedDraft(mode)).mentions).toEqual(saved.mentions)
    const capture = info.outputPath(`${mode}-inline-resources.png`)
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').screenshot({ path: capture })
    await info.attach(`${mode} 资源正文标签`, { path: capture, contentType: 'image/png' })
    await surface(mode).getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1)
    expect(chats[beforeChats]).toMatchObject({ sessionId: sessionId, ...expected, skills: [] })
    const sent = parseMentionContent(String(chats[beforeChats].message))
    expect(sent.body).toContain('RESOURCE_LEFT'); expect(sent.body).toContain('RESOURCE_RIGHT')
    expect(sent.refs.filter(ref => ['skill', 'mcp', 'kb'].includes(ref.t)).map(ref => [ref.t, ref.p, ref.d]))
      .toEqual([['mcp', resourceMcp[1].id, resourceMcp[1].name], ['kb', resourceBases[2].id, resourceBases[2].name]])
    expect(sent.body).not.toContain('/mcp:'); expect(sent.body).not.toContain('/kb:')
    await expect(resourceChips(mode)).toHaveCount(0)
    await expect(input).toBeEmpty()
    await expect.poll(() => resourceBindings(mode)).toEqual({ skills: [], mcpServers: [], knowledgeBases: expected.knowledgeBases })
    await expect(surface(mode).getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await page.reload(); await expect(input).toBeVisible()
    await expect(resourceChips(mode)).toHaveCount(0)
    await expect(input).toBeEmpty()
    await expect.poll(() => resourceBindings(mode)).toEqual({ skills: [], mcpServers: [], knowledgeBases: expected.knowledgeBases })
    await expect(surface(mode).getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText('SECOND_RESOURCE_ROUND')
    await surface(mode).getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 2)
    expect(chats[beforeChats + 1].sessionId).toBe(sessionId)
    for (const key of ['skills', 'mcpServers', 'knowledgeBases']) expect(chats[beforeChats + 1][key] ?? [])
      .toEqual(key === 'knowledgeBases' ? expected.knowledgeBases : [])
    const second = parseMentionContent(String(chats[beforeChats + 1].message))
    expect(second.body).toBe('SECOND_RESOURCE_ROUND'); expect(second.refs).toEqual([])
    await expect(input).toBeEmpty(); await expect(resourceChips(mode)).toHaveCount(0)
  })

  for (const mode of ['work'] as const) test(`${mode} P07：资源消息被明确拒收后正文、上传附件与绑定保留，重载后重试才清空`, async () => {
    await seed(mode)
    const input = composer(mode), beforeChats = chats.length, beforeRejected = rejectedChats.length
    const expected: ResourceBindings = { skills: [resourceSkills[0].id], mcpServers: [resourceMcp[1].id], knowledgeBases: [resourceBases[2].id] }
    await input.fill('REJECTED_RESOURCE_MESSAGE')
    await selectResource(mode, resourceSkills[0].name)
    await selectResource(mode, resourceMcp[1].name)
    await selectResource(mode, resourceBases[2].name)
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'rejected-retained.txt', mimeType: 'text/plain', buffer: Buffer.from('REJECTED_ATTACHMENT_MUST_SURVIVE') },
      { name: 'rejected-retained.png', mimeType: 'image/png', buffer: redPng }
    ])
    await expect(chips(mode)).toHaveText('rejected-retained.txt')
    await expect(cards(mode)).toHaveCount(1)
    await expect.poll(() => resourceBindings(mode)).toEqual(expected)
    const saved = await savedDraft(mode)
    expect(saved.attachments).toHaveLength(2)
    const retainedAttachments = saved.attachments!.map(file => ({ name: file.path, attachmentId: file.attachmentId, displayName: file.name }))
    rejectNextChatFor = sessionId
    const send = surface(mode).getByRole('button', { name: '发送', exact: true })
    await expect(send).toBeEnabled(); await send.click()
    await expect.poll(() => rejectedChats.length).toBe(beforeRejected + 1)
    expect(rejectedChats[beforeRejected]).toMatchObject({ ...expected })
    expect(rejectedChats[beforeRejected].attachments).toEqual(retainedAttachments.map(file => expect.objectContaining(file)))
    const recover = surface(mode).getByRole('button', { name: '找回未发送内容', exact: true })
    await expect.poll(async () => await recover.isVisible() || await send.count() > 0 && await send.isEnabled()).toBe(true)
    if (await recover.isVisible()) await recover.click()
    await expect(send).toBeEnabled()
    await expect(resourceChips(mode).locator('.mention-chip__label')).toHaveText([resourceSkills[0].name, resourceMcp[1].name, resourceBases[2].name])
    expect(await composerProse(mode)).toBe('REJECTED_RESOURCE_MESSAGE')
    await expect.poll(() => resourceBindings(mode)).toEqual(expected)
    expect((await savedDraft(mode)).mentions).toEqual(saved.mentions)
    expect(durableAttachments((await savedDraft(mode)).attachments)).toEqual(durableAttachments(saved.attachments))
    await page.reload(); await expect(input).toBeVisible()
    expect(await composerProse(mode)).toBe('REJECTED_RESOURCE_MESSAGE')
    await expect(chips(mode)).toHaveText('rejected-retained.txt')
    await expect(cards(mode)).toHaveCount(1)
    await expect.poll(() => resourceBindings(mode)).toEqual(expected)
    expect((await savedDraft(mode)).mentions).toEqual(saved.mentions)
    expect(durableAttachments((await savedDraft(mode)).attachments)).toEqual(durableAttachments(saved.attachments))
    expect(chats).toHaveLength(beforeChats)
    await send.click(); await expect.poll(() => chats.length).toBe(beforeChats + 1)
    expect(chats[beforeChats]).toMatchObject({ ...expected })
    expect(chats[beforeChats].attachments).toEqual(retainedAttachments.map(file => expect.objectContaining(file)))
    await expect(input).toBeEmpty(); await expect(resourceChips(mode)).toHaveCount(0)
    await expect(cards(mode)).toHaveCount(0)
    await expect.poll(async () => (await savedDraft(mode)).attachments ?? []).toEqual([])
    await expect.poll(() => resourceBindings(mode)).toEqual({ skills: [], mcpServers: [], knowledgeBases: expected.knowledgeBases })
  })

  test('Work：容量重试进度随流更新，耗尽后才报错且不重复发送', async () => {
    await seed('work')
    const before = chats.length, view = surface('work')
    await composer('work').fill('CAPACITY_PROGRESS')
    nextAdmittedFailure = 'capacity'
    try {
      await view.getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => Boolean(admittedFailureProbe)).toBe(true)
      const notice = view.locator('.work-error-notice--compact')
      for (const capacityRetry of [1, 2, 3] as const) {
        admittedFailureProbe!.emit({ capacityRetry })
        await expect(view.getByText(`模型服务繁忙，正在重试（${capacityRetry}/3）`)).toBeVisible()
        await expect(view.getByRole('button', { name: '停止任务', exact: true })).toBeVisible()
        await expect(notice).toHaveCount(0)
      }
      admittedFailureProbe!.fail()
      await expect(notice).toContainText('已自动重试 3 次')
      await expect(view.getByText(/模型服务繁忙，正在重试/)).toHaveCount(0)
      expect(chats).toHaveLength(before + 1)
    } finally { admittedFailureProbe?.fail(); nextAdmittedFailure = undefined }
  })

  test('Work：历史网关内容审核失败在 DONE 和重载后仍解释原因，不展示原样继续', async () => {
    await seed('work'); const before = chats.length, input = composer('work')
    await input.fill('开发一个 五子棋游戏'); nextAdmittedFailure = 'inspection'
    try {
      await surface('work').getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => Boolean(admittedFailureProbe)).toBe(true); admittedFailureProbe!.fail()
      const notice = surface('work').locator('.work-error-notice--compact')
      for (const reload of [false, true]) {
        if (reload) { await page.reload(); await expect(input).toBeVisible() }
        await expect(notice).toContainText('输入未通过内容审核')
        await expect(notice.getByRole('button', { name: '继续', exact: true })).toHaveCount(0)
        await notice.getByRole('button', { name: '任务恢复更多操作' }).click()
        await page.getByRole('menuitem', { name: '查看诊断详情' }).click()
        const dialog = page.getByRole('dialog', { name: '诊断详情' })
        await expect(dialog).toContainText('abc00123-0000-4000-8000-000000000001')
        await expect(dialog).not.toContainText('FIXTURE_PRIVATE')
        await dialog.getByRole('button', {name:'完成'}).click()
      }
      expect(chats).toHaveLength(before+1)
    } finally { admittedFailureProbe?.fail(); nextAdmittedFailure=undefined }
  })

  for (const [failureKind, keepLaterDraft] of [['code', false], ['stopReason', true]] as const) {
    test(`Work P07/P08：已接纳后 ${failureKind} 失败不回填已提交内容${keepLaterDraft ? '，保留运行中新增草稿附件' : ''}，重载与诊断保持`, async () => {
      await seed('work')
      const input = composer('work'), beforeChats = chats.length
      const originalText = `ADMITTED_FAILURE_ORIGINAL_${failureKind}`
      await input.fill(originalText)
      await selectResource('work', resourceSkills[0].name)
      const fileInput = input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]')
      await fileInput.setInputFiles([
        { name: `submitted-${failureKind}.txt`, mimeType: 'text/plain', buffer: Buffer.from('ADMITTED_ORIGINAL_FILE') },
        { name: `submitted-${failureKind}.png`, mimeType: 'image/png', buffer: redPng }
      ])
      await expect(chips('work')).toHaveText(`submitted-${failureKind}.txt`)
      await expect(cards('work')).toHaveCount(1)
      const submittedFiles = (await savedDraft('work')).attachments!
      expect(submittedFiles).toHaveLength(2)
      nextAdmittedFailure = failureKind
      try {
        await surface('work').getByRole('button', { name: '发送', exact: true }).click()
        await expect.poll(() => Boolean(admittedFailureProbe)).toBe(true)
        await expect.poll(() => chats.length).toBe(beforeChats + 1)
        const sentBody = parseMentionContent(String(chats[beforeChats].message)).body.trim()
        expect(sentBody.startsWith(originalText)).toBe(true)
        expect(sentBody.split(originalText)).toHaveLength(2)
        expect(sentBody).toContain(resourceSkills[0].name)
        expect(sentBody).toContain(submittedFiles.find(file => file.type === 'text/plain')!.path)
        expect(chats[beforeChats].attachments).toEqual(submittedFiles.map(file => expect.objectContaining({
          name: file.path, attachmentId: file.attachmentId, displayName: file.name
        })))
        await expect(input).toBeEmpty(); await expect(cards('work')).toHaveCount(0)
        await expect.poll(async () => (await savedDraft('work')).attachments ?? []).toEqual([])
        await expect.poll(() => resourceBindings('work')).toEqual({ skills: [], mcpServers: [], knowledgeBases: [] })

        let expectedFiles: DraftFile[] = []
        const laterText = 'UNSENT_DRAFT_WRITTEN_WHILE_RUNNING'
        const expectedBindings: ResourceBindings = { skills: keepLaterDraft ? [resourceSkills[1].id] : [], mcpServers: [], knowledgeBases: [] }
        if (keepLaterDraft) {
          await input.fill(laterText)
          await selectResource('work', resourceSkills[1].name)
          await fileInput.setInputFiles([{ name: 'new-unsent-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('NEW_ATTACHMENT_MUST_SURVIVE') }])
          await expect(chips('work')).toHaveText('new-unsent-draft.txt')
          expectedFiles = (await savedDraft('work')).attachments!
          expect(expectedFiles).toHaveLength(1)
          expect(submittedFiles.map(file => file.path)).not.toContain(expectedFiles[0].path)
        }
        const expectedDraft = await savedDraft('work')
        admittedFailureProbe!.fail()
        const notice = surface('work').locator('.work-error-notice--compact')
        await expect(notice).toBeVisible()
        await expect(surface('work').getByRole('button', { name: '找回未发送内容', exact: true })).toHaveCount(0)

        const expectUnsentDraft = async (): Promise<void> => {
          await expect.poll(() => composerProse('work')).toBe(keepLaterDraft ? laterText : '')
          await expect(cards('work')).toHaveCount(0)
          await expect(chips('work')).toHaveText(keepLaterDraft ? ['new-unsent-draft.txt'] : [])
          await expect.poll(async () => ((await savedDraft('work')).attachments ?? []).map(file => file.path)).toEqual(expectedFiles.map(file => file.path))
          const actual = await savedDraft('work')
          expect(durableAttachments(actual.attachments)).toEqual(durableAttachments(expectedFiles))
          expect(actual.mentions).toEqual(expectedDraft.mentions)
          expect(actual.draft ?? actual.text ?? '').not.toContain(originalText)
          for (const file of actual.attachments ?? []) expect(submittedFiles.map(sent => sent.path)).not.toContain(file.path)
          await expect.poll(() => resourceBindings('work')).toEqual(expectedBindings)
        }
        await expectUnsentDraft()
        await expect(notice.locator('.work-error-notice__reason')).toHaveText(repeatedFailureSummary)
        await notice.getByRole('button', { name: '任务恢复更多操作', exact: true }).click()
        await page.getByRole('menuitem', { name: '查看诊断详情', exact: true }).click()
        const diagnostic = page.getByRole('dialog', { name: '诊断详情', exact: true })
        await expect(diagnostic).toContainText(repeatedFailureDiagnostic)
        await expect(diagnostic).toContainText(failureKind === 'code' ? '错误码：REPEATED_FAILURE' : '停止原因：repeated_failure')
        await diagnostic.getByRole('button', { name: '完成', exact: true }).click()
        await page.reload(); await expect(input).toBeVisible()
        await expect(notice.locator('.work-error-notice__reason')).toHaveText(repeatedFailureSummary)
        await expectUnsentDraft()
        expect(chats).toHaveLength(beforeChats + 1)
      } finally { admittedFailureProbe?.fail(); nextAdmittedFailure = undefined }
    })
  }

  for (const mode of ['work'] as const) test(`${mode}：旧资源绑定恢复为名称标签，重载不重复且发送字段保持`, async () => {
    await seed(mode)
    const input = composer(mode), beforeChats = chats.length
    const bindings: ResourceBindings = { skills: [resourceSkills[1].id], mcpServers: [resourceMcp[0].id], knowledgeBases: [resourceBases[1].id] }
    await input.fill('LEGACY_RESOURCE_PROSE ')
    await savedDraft(mode)
    await page.evaluate(({ key, sessionId, bindings }) => {
      window.dispatchEvent(new Event('blur'))
      const state = JSON.parse(localStorage.getItem(key)!) as { tasks: Array<SavedDraft & { id: string }> }
      state.tasks.find(task => task.id === sessionId)!.resources = bindings
      localStorage.setItem(key, JSON.stringify(state))
    }, { key: storageKey, sessionId, bindings })
    for (let reload = 0; reload < 2; reload++) {
      await page.reload(); await expect(input).toBeVisible()
      await expect(resourceChips(mode).locator('.mention-chip__label')).toHaveText([resourceSkills[1].name, resourceMcp[0].name, resourceBases[1].name])
      expect(await composerProse(mode)).toBe('LEGACY_RESOURCE_PROSE')
      await expect(surface(mode).locator('.work-resource-strip, .resource-binding-strip')).toHaveCount(0)
      await expect.poll(async () => (await savedDraft(mode)).mentions.filter(mention => ['skill', 'mcp', 'kb'].includes(mention.source ?? '')).length).toBe(3)
    }
    await surface(mode).getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1)
    expect(chats[beforeChats]).toMatchObject({ sessionId: sessionId, ...bindings })
    await expect(resourceChips(mode)).toHaveCount(0)
    await expect(input).toBeEmpty()
    await expect.poll(() => resourceBindings(mode)).toEqual({ skills: [], mcpServers: [], knowledgeBases: bindings.knowledgeBases })
    await expect(surface(mode).getByRole('button', { name: '发送', exact: true })).toBeDisabled()
  })

  test('Work：MCP 管理工具包与插件共同选择、往返与单项移除', async ({}, info) => {
    const plugin = { id: 'plugin-document-reader--r3', name: '文档插件', description: '读取项目文档', toolNames: ['plugin_document_reader_read'], available: true }
    extraToolkits = [plugin]
    try {
      await seed('work')
      const input = composer('work'), picker = page.locator('.mention-ref-picker:visible')
      await input.fill('@工具包')
      await expect(picker.locator('[data-toolkit-id]')).toHaveCount(SESSION_TOOLKITS.length + 1)
      await expect(picker.locator('[data-toolkit-id="plugin-management"]')).toBeVisible()
      await expect(picker.locator(`[data-toolkit-id="${plugin.id}"]`)).toBeVisible()
      await expect(picker.locator('[data-toolkit-id="mcp-management"]')).toContainText('配置和测试 MCP 服务')
      const builtinGroup = picker.getByRole('group', { name: '内置工具包', exact: true })
      const pluginGroup = picker.getByRole('group', { name: '插件工具包', exact: true })
      await expect(builtinGroup.getByRole('option')).toHaveCount(SESSION_TOOLKITS.length)
      await expect(builtinGroup.locator('[data-toolkit-id="plugin-management"]')).toBeVisible()
      await expect(pluginGroup.getByRole('option')).toHaveCount(1)
      await expect(pluginGroup.locator(`[data-toolkit-id="${plugin.id}"]`)).toBeVisible()
      const menuGlyphs = await picker.locator('[data-toolkit-id]').evaluateAll(rows => Object.fromEntries(rows.map(row =>
        [row.getAttribute('data-toolkit-id')!, row.querySelector('.mention-ref-picker__icon path')!.getAttribute('d')!])))
      expect(new Set(Object.values(menuGlyphs)).size).toBe(SESSION_TOOLKITS.length + 1)
      const activeOption = picker.locator('[role="option"][aria-selected="true"]')
      await page.keyboard.press('Home')
      for (const [index, id] of [...SESSION_TOOLKITS.map(item => item.id), plugin.id].entries()) {
        if (index) await page.keyboard.press('ArrowDown')
        await expect(activeOption).toHaveAttribute('data-toolkit-id', id)
      }
      await page.keyboard.press('ArrowUp')
      await expect(activeOption).toHaveAttribute('data-toolkit-id', SESSION_TOOLKITS.at(-1)!.id)
      await page.keyboard.press('End')
      await expect(activeOption).toHaveAttribute('data-toolkit-id', plugin.id)
      await expectCompactMentionRows(picker, true)
      await page.mouse.move(0, 0)
      for (const appearance of ['dark', 'light']) {
        await page.evaluate(value => { document.documentElement.dataset.appearance = value }, appearance)
        await picker.screenshot({ path: info.outputPath(`toolkit-source-groups-${appearance}.png`), animations: 'disabled' })
      }
      for (const query of ['MCP\u00a0管理', 'MCP\u3000管理']) {
        await input.fill(`@${query}`)
        await expect(picker.locator('[data-toolkit-id="mcp-management"]')).toBeVisible()
        await expect(pluginGroup).toHaveCount(0)
      }
      for (const [query, id] of [['MCP 管理', 'mcp-management'], ['插件管理', 'plugin-management'], ['文档插件', plugin.id]]) {
        await input.focus(); await page.keyboard.press('Control+End')
        if (id === 'mcp-management') await input.fill(`@${query}`)
        else await page.keyboard.insertText(` @${query}`)
        await expect(picker.locator(`[data-toolkit-id="${id}"]`)).toBeVisible()
        await expect(picker.locator('[role="option"][aria-selected="true"]')).toHaveAttribute('data-toolkit-id', id)
        if (id === plugin.id) await expect(builtinGroup).toHaveCount(0)
        await page.keyboard.press('Enter')
      }
      await expect(input.locator('.mention-chip--toolkit')).toHaveCount(3)
      for (const [id, name] of [['mcp-management', 'MCP 管理'], ['plugin-management', '插件管理'], [plugin.id, plugin.name]]) {
        await expect(input.locator('.mention-chip--toolkit').filter({ hasText: name }).locator('svg path')).toHaveAttribute('d', menuGlyphs[id])
      }
      await expect(surface('work').locator('.work-resource-strip')).toHaveCount(0)
      await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').screenshot({ path: info.outputPath('mcp-and-plugin-inline-labels.png') })
      const before = chats.length
      await surface('work').getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => chats.length).toBe(before + 1)
      expect(chats[before].toolkits).toEqual(['mcp-management', 'plugin-management', plugin.id])
      expect(parseMentionContent(String(chats[before].message)).refs.filter(ref => ref.t === 'toolkit').map(ref => [ref.p, ref.d]))
        .toEqual([['mcp-management', 'MCP 管理'], ['plugin-management', '插件管理'], [plugin.id, '文档插件']])
      await expect(input).toBeEmpty()
      await page.reload(); await expect(input).toBeVisible()
      await expect(surface('work').locator('.message__bubble-content .mention-chip--toolkit')).toHaveCount(3)
      for (const [id, name] of [['mcp-management', 'MCP 管理'], ['plugin-management', '插件管理'], [plugin.id, plugin.name]]) {
        await expect(surface('work').locator('.message__bubble-content .mention-chip--toolkit').filter({ hasText: name }).locator('svg path')).toHaveAttribute('d', menuGlyphs[id])
      }
      await input.fill('@MCP 管理')
      await expect(picker.locator('[data-toolkit-id="mcp-management"]')).toHaveAttribute('data-toolkit-selected', 'true')
      await page.keyboard.press('Enter')
      await expect(input.locator('.mention-chip--toolkit')).toHaveCount(1)
      await input.fill('保留插件，移除 MCP 管理')
      await surface('work').getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => chats.length).toBe(before + 2)
      expect(chats[before + 1].toolkits).toEqual(['plugin-management', plugin.id])
    } finally { extraToolkits = [] }
  })

  test('Work：MCP 管理成功回执刷新资源目录和 MCP 设置', async () => {
    const original = resourceMcp[0].name
    try {
      await seed('work')
      const input = composer('work')
      await input.fill('MCP_RECEIPT_REFRESH_PROBE')
      await surface('work').getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => Boolean(mcpReceiptProbe)).toBe(true)
      await expect(input).toBeEmpty()
      await input.fill('/mcp')
      const picker = page.getByRole('listbox', { name: '选择 MCP、技能或知识库', exact: true })
      await expect(picker.getByRole('option').filter({ hasText: original })).toBeVisible()
      const reads = mcpReadCount
      resourceMcp[0].name = '回执更新的 MCP 服务'
      mcpReceiptProbe!.emit({ toolEnd: { id: 'failed-mcp', name: 'mcp_server_update', success: false,
        metadata: { resourceChange: { kind: 'mcp', action: 'update', id: resourceMcp[0].id } } } })
      mcpReceiptProbe!.emit({ toolEnd: { id: 'external-mcp', name: 'mcp_server_custom', success: true,
        metadata: { resourceChange: { kind: 'mcp', action: 'update', id: resourceMcp[0].id } } } })
      mcpReceiptProbe!.emit({ content: 'MCP_UNCHANGED_ACK' })
      await expect(surface('work')).toContainText('MCP_UNCHANGED_ACK')
      expect(mcpReadCount).toBe(reads)
      await expect(picker.getByRole('option').filter({ hasText: original })).toBeVisible()
      mcpReceiptProbe!.emit({ toolEnd: { id: 'updated-mcp', name: 'mcp_server_update', success: true,
        metadata: { resourceChange: { kind: 'mcp', action: 'update', id: resourceMcp[0].id } } } })
      await expect(picker.getByRole('option').filter({ hasText: resourceMcp[0].name })).toBeVisible()
      expect(mcpReadCount).toBeGreaterThan(reads)
      await page.keyboard.press('Escape')
      await page.getByRole('complementary', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click()
      const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true })
      await expect(settingsDialog).toBeVisible()
      await settingsDialog.getByRole('tab', { name: 'MCP', exact: true }).click()
      const settings = page.locator('.settings-view--mcp')
      await expect(settings).toContainText(resourceMcp[0].name)
      const beforeSettingsRefresh = mcpReadCount
      resourceMcp[0].name = '设置同步后的 MCP 服务'
      mcpReceiptProbe!.emit({ toolEnd: { id: 'settings-mcp', name: 'mcp_server_update', success: true,
        metadata: { resourceChange: { kind: 'mcp', action: 'update', id: resourceMcp[0].id } } } })
      await expect(settings).toContainText(resourceMcp[0].name)
      expect(mcpReadCount).toBeGreaterThan(beforeSettingsRefresh)
      mcpReceiptProbe!.finish()
    } finally { resourceMcp[0].name = original; mcpReceiptProbe?.finish() }
  })

  test('Work：工具包目录继承多个选择，单项添加与移除保留其他包', async () => {
    await seed('work')
    sessionToolkits.set(sessionId, ['skill-management', 'knowledge-management'])
    await page.evaluate(({ key, sessionId }) => {
      const state = JSON.parse(localStorage.getItem(key)!)
      const task = state.tasks.find((item: { id: string }) => item.id === sessionId)
      if (task.resources) delete task.resources.toolkits
      localStorage.setItem(key, JSON.stringify(state))
    }, { key: storageKey, sessionId })
    await page.reload()
    const input = composer('work'), picker = page.locator('.mention-ref-picker:visible')
    await expect(input.locator('.mention-chip--toolkit')).toHaveCount(2)
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' @自动化')
    await expect(picker.locator('[data-toolkit-id="automation"]')).not.toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Enter')
    await expect(input.locator('.mention-chip--toolkit')).toHaveCount(3)
    await input.locator('.mention-chip--toolkit').filter({ hasText: 'Skill 管理' }).evaluate(chip => {
      const range = document.createRange(); range.selectNode(chip)
      const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range)
    })
    await page.keyboard.press('Backspace')
    await expect(input.locator('.mention-chip--toolkit')).toHaveCount(2)
    const before = chats.length
    await surface('work').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => chats.length).toBe(before + 1)
    expect(chats[before].toolkits).toEqual(['knowledge-management', 'automation'])
    expect(parseMentionContent(String(chats[before].message)).refs.filter(ref => ref.t === 'toolkit').map(ref => ref.p)).toEqual(['knowledge-management', 'automation'])
  })

  test('Work：工具包目录按引擎权限禁用，旧引擎不展示静态工具包', async () => {
    unavailableToolkits.add('skill-management')
    try {
      await seed('work')
      const input = composer('work'), picker = page.locator('.mention-ref-picker:visible')
      await input.fill('@Skill 管理')
      const option = picker.locator('[data-toolkit-id="skill-management"]')
      await expect(option).toHaveAttribute('aria-disabled', 'true')
      await expect(option).toHaveAttribute('title', /没有该工具包权限/)
      await page.keyboard.press('Enter')
      await expect(picker).toBeVisible()
      await expect(input.locator('.mention-chip--toolkit')).toHaveCount(0)
      await page.keyboard.press('Escape')
      toolkitDirectorySupported = false
      // A different engine has a new catalogue lifetime; do not reuse the still-closing popover's discovery.
      await page.reload(); await expect(input).toBeVisible()
      await input.fill('@工具包')
      await expect(picker.getByRole('listbox')).toHaveAttribute('aria-busy', 'false')
      await expect(picker.locator('[data-toolkit-id]')).toHaveCount(0)
      await expect(input.locator('.mention-chip--toolkit')).toHaveCount(0)
    } finally { unavailableToolkits.clear(); toolkitDirectorySupported = true }
  })

  for (const mode of ['work'] as const) test(`${mode}：普通文件内联标签随正文拖动，删除撤销与发送附件一致`, async ({}, info) => {
    await seed(mode)
    const input = composer(mode), beforeUploads = uploads.length, beforeChats = chats.length
    const contents = 'INLINE_FILE_CONTENT\r\n完整中文与末尾空格。  \r\n'
    await input.fill('INLINE_LEFT INLINE_RIGHT ')
    await input.press('Control+End')
    await input.dispatchEvent('compositionstart')
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'inline-preview.png', mimeType: 'image/png', buffer: redPng },
      { name: 'inline-keep.txt', mimeType: 'text/plain', buffer: Buffer.from(contents) },
      { name: 'inline-delete.txt', mimeType: 'text/plain', buffer: Buffer.from('DO_NOT_SEND_DELETED_FILE') }
    ])
    await expect.poll(() => uploads.length).toBe(beforeUploads + 3)
    await expect(chips(mode)).toHaveCount(0)
    await expect(input).toHaveText('INLINE_LEFT INLINE_RIGHT ')
    await input.dispatchEvent('compositionend')
    await expect(cards(mode)).toHaveCount(1)
    await expect(cards(mode).locator('img')).toHaveCount(1)
    await expect(chips(mode).locator('.mention-chip__label')).toHaveText(['inline-keep.txt', 'inline-delete.txt'])
    await expectPlainInlineLabels(mode, chips(mode))
    await expect(input).toContainText('INLINE_LEFT INLINE_RIGHT')
    const files = (await savedDraft(mode)).attachments!
    const kept = files.find(file => file.name === 'inline-keep.txt')!, removed = files.find(file => file.name === 'inline-delete.txt')!
    const image = files.find(file => file.name === 'inline-preview.png')!
    expect(uploads[beforeUploads + 1].bytes.equals(Buffer.from(contents))).toBe(true)
    expect(kept.inlineReference).toBe(true); expect(removed.inlineReference).toBe(true)
    await expect(chips(mode, kept.attachmentId)).toHaveAttribute('contenteditable', 'false')
    await nativeDrag(chips(mode, kept.attachmentId).locator('.mention-chip__label'), () => textPoint(mode, 'INLINE_RIGHT'))
    await expect.poll(() => beforeChip(chips(mode, kept.attachmentId))).toBe('INLINE_LEFT')
    await chips(mode, removed.attachmentId).focus(); await page.keyboard.press('Delete')
    await expect(chips(mode, removed.attachmentId)).toHaveCount(0)
    await input.focus(); await page.keyboard.press('Control+Z')
    await expect(chips(mode, removed.attachmentId)).toHaveText('inline-delete.txt')
    await page.keyboard.press('Control+Y')
    await expect(chips(mode, removed.attachmentId)).toHaveCount(0)
    await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => mention.attachmentId)).toEqual([kept.attachmentId])
    const saved = await savedDraft(mode)
    await page.reload(); await expect(input).toBeVisible()
    await expect(chips(mode).locator('.mention-chip__label')).toHaveText(['inline-keep.txt'])
    const iconAppearance = (icon: Element) => {
      const { color, width, height } = getComputedStyle(icon)
      return { markup: icon.innerHTML, color, width, height }
    }
    const draftIcon = chips(mode, kept.attachmentId).locator('svg.mention-chip__file-icon')
    await expect(draftIcon).toBeVisible()
    const draftIconAppearance = await draftIcon.evaluate(iconAppearance)
    expect(draftIconAppearance).toMatchObject({ width: '14px', height: '14px' })
    expect(draftIconAppearance.markup).not.toBe('')
    await expect(cards(mode)).toHaveCount(1)
    expect((await savedDraft(mode)).mentions).toEqual(saved.mentions)
    const screenshot = info.outputPath(`${mode}-inline-files.png`)
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').screenshot({ path: screenshot })
    await info.attach(`${mode} 文件标签与图片缩略图`, { path: screenshot, contentType: 'image/png' })
    const send = surface(mode).getByRole('button', { name: '发送', exact: true })
    await expect(send).toBeEnabled(); await send.click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1)
    const request = chats[beforeChats]
    expect(request.attachments).toEqual([
      expect.objectContaining({ name: image.path, attachmentId: image.attachmentId, displayName: image.name }),
      expect.objectContaining({ name: kept.path, attachmentId: kept.attachmentId, displayName: kept.name })
    ])
    const refs = parseMentionContent(String(request.message)).refs.filter(ref => ref.o === 'attachment')
    expect(refs.map(ref => [ref.a, ref.p, ref.d])).toEqual([[kept.attachmentId, kept.path, kept.name]])
    expect(String(request.message)).not.toContain(removed.path)
    await expect(input).toBeEmpty(); await expect(cards(mode)).toHaveCount(0)
    const sentIcon = surface(mode).locator('.work-message--user .message__bubble-content .mention-chip--file')
      .filter({ hasText: kept.name }).locator('svg.mention-chip__file-icon')
    await expect(sentIcon).toBeVisible()
    expect(await sentIcon.evaluate(iconAppearance)).toEqual(draftIconAppearance)
    await page.reload()
    await expect(surface(mode)).toContainText('REFERENCES_SENT_OK')
    await expect(sentIcon).toBeVisible()
    expect(await sentIcon.evaluate(iconAppearance)).toEqual(draftIconAppearance)
    expect(uploads).toHaveLength(beforeUploads + 3)
  })

  for (const mode of ['work'] as const) test(`${mode}：旧草稿文件自动转正文标签，重复重载不重复插入`, async () => {
    await seed(mode)
    const input = composer(mode), beforeUploads = uploads.length
    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'legacy-inline.txt', mimeType: 'text/plain', buffer: Buffer.from('LEGACY_INLINE_RECEIPT') }
    ])
    await expect(chips(mode)).toHaveText('legacy-inline.txt')
    const file = (await savedDraft(mode)).attachments![0]
    await page.evaluate(({ key, sessionId }) => {
      window.dispatchEvent(new Event('blur'))
      const migrate = (draft: SavedDraft): void => {
        draft.draft = 'LEGACY_DRAFT '
        draft.mentions = []
        for (const attachment of draft.attachments ?? []) delete attachment.inlineReference
      }
      const state = JSON.parse(localStorage.getItem(key)!) as { tasks: Array<SavedDraft & { id: string }> }
      migrate(state.tasks.find(task => task.id === sessionId)!)
      localStorage.setItem(key, JSON.stringify(state))
    }, { key: storageKey, sessionId })
    for (let reload = 0; reload < 2; reload++) {
      await page.reload(); await expect(input).toBeVisible()
      await expect(input).toContainText('LEGACY_DRAFT')
      await expect(chips(mode)).toHaveText('legacy-inline.txt')
      await expect(cards(mode)).toHaveCount(0)
      await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => mention.attachmentId)).toEqual([file.attachmentId])
    }
    expect(uploads).toHaveLength(beforeUploads + 1)
  })

  for (const mode of ['work'] as const) test(`${mode}：三种真实拖拽、编号身份、删除、草稿刷新与发送映射`, async ({}, info) => {
    await seed(mode)
    const beforeUploads = uploads.length
    await composer(mode).locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'red-reference.png', mimeType: 'image/png', buffer: redPng },
      { name: 'blue-reference.png', mimeType: 'image/png', buffer: bluePng },
      { name: 'reference-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('ATTACHMENT_REFERENCE_NOTES') }
    ])
    await expect(cards(mode)).toHaveCount(2); await expect.poll(() => uploads.length).toBe(beforeUploads + 3)
    await expect(chips(mode)).toHaveText('reference-notes.txt')
    await expect.poll(() => cards(mode).locator('[aria-label^="重新加载缩略图"]').evaluateAll(elements => elements.map(element => element.getAttribute('title')))).toEqual([])
    await expect(cards(mode).locator('img')).toHaveCount(2)
    const originalIds = (await savedDraft(mode)).attachments!.map(file => file.attachmentId)
    expect(new Set(originalIds).size).toBe(3)
    const [redId, blueId, textId] = originalIds
    const byId = (id: string): Locator => surface(mode).locator(`.attachment-strip__item[data-attachment-id="${id}"]`)
    const composerSurface = composer(mode).locator('xpath=ancestor::*[contains(@class, "input-composer")][1]')
    const dockPoint = async (): Promise<Point> => {
      const bounds = await composerSurface.boundingBox()
      if (!bounds) throw new Error('Missing composer surface')
      return { x: bounds.x + bounds.width / 2, y: bounds.y - 24 }
    }
    await expect(cards(mode).locator('.attach-chip__reference')).toHaveCount(0)
    await composer(mode).fill('开头 中段 结尾 ')
    await insertReference(mode, '图1'); await insertReference(mode, '图1', true)
    // Inline references leave the top strip instead of leaving a dimmed duplicate card.
    await expect(chips(mode, redId)).toHaveCount(2)
    await expect(byId(redId)).toHaveCount(0)
    await expect(byId(blueId)).toHaveCount(1)
    await expectNoReferenceUnderline(chips(mode, redId).first())
    // Dragging an inline image chip back onto the strip recalls every occurrence of that image and places it after blue.
    await nativeDrag(chips(mode, redId).first().locator('.mention-chip__label'), async () => {
      const target = await byId(blueId).boundingBox(); if (!target) throw new Error('Missing blue card')
      return { x: target.x + target.width - 3, y: target.y + 12 }
    })
    await expect(chips(mode, redId)).toHaveCount(0)
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([blueId, redId])
    // Strip cards still reorder left/right directly.
    await nativeDrag(byId(redId).locator('.attach-chip__image-btn'), async () => {
      const target = await byId(blueId).boundingBox(); if (!target) throw new Error('Missing blue card')
      return { x: target.x + 3, y: target.y + 12 }
    })
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([redId, blueId])
    await nativeDrag(byId(redId).locator('.attach-chip__image-btn'), async () => {
      const target = await byId(blueId).boundingBox(); if (!target) throw new Error('Missing blue card')
      return { x: target.x + target.width - 3, y: target.y + 12 }
    })
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([blueId, redId])
    // Moving a strip card into prose removes it from the top strip without re-uploading.
    await nativeDrag(byId(blueId).locator('.attach-chip__image-btn'), () => textPoint(mode, '中段'))
    await expect(chips(mode, blueId)).toHaveCount(1); await expect.poll(() => beforeChip(chips(mode, blueId))).toBe('开头')
    await expect(byId(blueId)).toHaveCount(0)
    await expect(byId(redId)).toHaveCount(1)
    expect(uploads).toHaveLength(beforeUploads + 3)
    // Move the last strip card into prose so the strip collapses completely, then verify prose reordering + undo/redo.
    await nativeDrag(byId(redId).locator('.attach-chip__image-btn'), () => textPoint(mode, '结尾'))
    await expect(cards(mode)).toHaveCount(0)
    await insertReference(mode, '图2', true)
    await expect(chips(mode, redId)).toHaveCount(2)
    await expect(chips(mode, redId).locator('.mention-chip__label')).toHaveText(['图2', '图2'])
    await nativeDrag(chips(mode, redId).first().locator('.mention-chip__label'), () => textPoint(mode, '开头'))
    await expect.poll(() => chips(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([redId, blueId, redId])
    await composer(mode).focus(); await page.keyboard.press('Control+Z')
    await expect.poll(() => chips(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([blueId, redId, redId])
    await page.keyboard.press('Control+Y')
    await expect.poll(() => chips(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([redId, blueId, redId])
    await nativeDrag(chips(mode, blueId).locator('.mention-chip__label'), () => textPoint(mode, '结尾'))
    await expect(chips(mode)).toHaveCount(3); await expect.poll(() => beforeChip(chips(mode, blueId))).toContain('中段')
    // When the top strip is empty, dragging any inline chip up onto the floating dock returns all its occurrences to the strip.
    await nativeDrag(chips(mode, blueId).locator('.mention-chip__label'), dockPoint)
    await expect(chips(mode, blueId)).toHaveCount(0)
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([blueId])
    // Non-image files also support dragging up onto the strip, sorting alongside images, persisting across reload, and dragging back into prose.
    await insertReference(mode, '附件1')
    await expect(chips(mode, textId)).toHaveCount(1)
    await nativeDrag(chips(mode, textId).locator('.mention-chip__label'), async () => {
      const target = await byId(blueId).boundingBox(); if (!target) throw new Error('Missing blue card')
      return { x: target.x + 3, y: target.y + 12 }
    })
    await expect(chips(mode, textId)).toHaveCount(0)
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([textId, blueId])
    await page.reload(); await expect(composer(mode)).toBeVisible()
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([textId, blueId])
    await nativeDrag(byId(textId).locator('.attach-chip__open'), () => textPoint(mode, '结尾'))
    await expect(byId(textId)).toHaveCount(0)
    await expect(chips(mode, textId)).toHaveCount(1)
    // Delete removes the focused inline occurrence without popping a moved image back onto the strip.
    await chips(mode, redId).first().focus(); await page.keyboard.press('Delete')
    await expect(chips(mode, redId)).toHaveCount(1); await expect(byId(redId)).toHaveCount(0)
    await chips(mode, redId).focus(); await page.keyboard.press('Delete')
    await expect(chips(mode, redId)).toHaveCount(0); await expect(byId(redId)).toHaveCount(0)
    await composer(mode).focus(); await page.keyboard.press('Control+Z')
    await expect(chips(mode, redId)).toHaveCount(1)
    // Return redId to strip after blueId, then re-insert redId via @ so saved order is [blueId, redId, textId] with blueId on strip and redId + textId inline.
    await nativeDrag(chips(mode, redId).locator('.mention-chip__label'), async () => {
      const target = await byId(blueId).boundingBox(); if (!target) throw new Error('Missing blue card')
      return { x: target.x + target.width - 3, y: target.y + 12 }
    })
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([blueId, redId])
    await insertReference(mode, '图2')
    await expect(chips(mode)).toHaveCount(2)
    await expect(chips(mode, textId)).toHaveText('reference-notes.txt')
    await expect(byId(textId)).toHaveCount(0)
    await expect(byId(redId)).toHaveCount(0)
    await expect(byId(blueId)).toHaveCount(1)
    await expect.poll(async () => (await savedDraft(mode)).attachments?.length ?? 0).toBe(3)
    await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => [mention.attachmentId, mention.displayText]))
      .toEqual([[textId, 'reference-notes.txt'], [redId, '图2']])
    const saved = await savedDraft(mode)
    const savedAttachments = saved.attachments ?? []
    expect(savedAttachments.map(file => file.attachmentId)).toEqual([textId, blueId, redId])
    expect(saved.mentions.map(mention => [mention.attachmentId, mention.displayText])).toEqual([[textId, 'reference-notes.txt'], [redId, '图2']])
    sentThumbnailPath = savedAttachments.find(file => file.attachmentId === blueId)!.path
    const screenshot = info.outputPath(`${mode}-attachment-draft.png`); await page.mouse.move(0, 0); await page.screenshot({ path: screenshot, animations: 'disabled' })
    await info.attach(`${mode} 附件与正文标签`, { path: screenshot, contentType: 'image/png' })
    await page.reload(); await expect(composer(mode)).toBeVisible(); await expect(chips(mode)).toHaveCount(2)
    await expect.poll(() => cards(mode).evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.attachmentId))).toEqual([blueId])
    expect(((await savedDraft(mode)).attachments ?? []).map(file => [file.path, file.attachmentId])).toEqual(savedAttachments.map(file => [file.path, file.attachmentId]))
    const thumbnailShape = (image: Element) => {
      const { width, height, borderRadius } = getComputedStyle(image)
      return { width, height, borderRadius }
    }
    const draftThumbnail = chips(mode, redId).locator('img.mention-chip__thumbnail')
    await expect(draftThumbnail).toBeVisible()
    const draftShape = await draftThumbnail.evaluate(thumbnailShape)
    expect(draftShape).toEqual({ width: '18px', height: '18px', borderRadius: '2px' })
    const draftCard = byId(blueId).locator('.attach-chip__image-btn')
    const draftCardThumbnail = draftCard.locator('img.attach-chip__thumb')
    await expect(draftCardThumbnail).toBeVisible()
    const draftCardShape = await draftCard.evaluate(thumbnailShape)
    const draftCardThumbnailShape = await draftCardThumbnail.evaluate(thumbnailShape)
    expect(draftCardShape).toMatchObject({ width: '52px', height: '52px' })
    expect(draftCardThumbnailShape).toMatchObject({ width: '52px', height: '52px' })
    const beforeChats = chats.length
    const send = surface(mode).getByRole('button', { name: '发送', exact: true }); await expect(send).toBeEnabled(); await send.click()
    await expect.poll(() => chats.length).toBe(beforeChats + 1); await expect(surface(mode)).toContainText('REFERENCES_SENT_OK')
    const expectSentReference = async (): Promise<void> => {
      const sentReference = surface(mode).locator('.work-message--user .mention-chip--file').filter({ hasText: '图2' }).last()
      const sentThumbnail = sentReference.locator('img.mention-chip__image')
      await expect(sentThumbnail).toBeVisible()
      await expect.poll(() => sentThumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
      expect(await sentThumbnail.evaluate(thumbnailShape)).toEqual(draftShape)
      const sentAttachments = surface(mode).locator('.work-message--user .work-message__attachments')
      await expect(sentAttachments.locator('.attach-chip--image')).toHaveCount(1)
      await expect(sentAttachments.locator('.attach-chip__remove, [draggable="true"]')).toHaveCount(0)
      const sentCard = sentAttachments.getByRole('button', { name: '查看 blue-reference.png', exact: true })
      const thumbnail = sentCard.locator('img.attach-chip__thumb[data-image-quality="thumbnail"]')
      await expect(thumbnail).toBeVisible()
      await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
      expect(await sentCard.evaluate(thumbnailShape)).toEqual(draftCardShape)
      expect(await thumbnail.evaluate(thumbnailShape)).toEqual(draftCardThumbnailShape)
      await expect(sentReference.locator('.mention-chip__file-icon')).toHaveCount(0)
    }
    await expectSentReference()
    await expect.poll(() => sentThumbnailRequests.length).toBe(1)
    await page.reload()
    await expectSentReference()
    await expect.poll(() => sentThumbnailRequests.length).toBe(2)
    expect(sentThumbnailRequests).toEqual(Array.from({ length: 2 }, () => ({ sessionId, path: sentThumbnailPath, expectedRoot: workspaceRoot, bindingEpoch: 'refs-binding' })))
    const request = chats[beforeChats]
    expect(request.sessionId).toBe(sessionId)
    expect(request.attachments).toEqual(savedAttachments.map((file, index) => expect.objectContaining({ name: file.path, type: file.type,
      attachmentId: file.attachmentId, displayName: file.name, referenceLabel: ['附件1', '图1', '图2'][index] })))
    const refs = parseMentionContent(String(request.message)).refs.filter(ref => ref.o === 'attachment')
    expect(refs.map(ref => [ref.a, ref.p, ref.d])).toEqual(saved.mentions.map(mention => [mention.attachmentId, mention.path, mention.displayText]))
    expect(String(request.message)).toContain('图2'); expect(String(request.message)).toContain('reference-notes.txt')
    await page.reload(); await expect(surface(mode)).toContainText('REFERENCES_SENT_OK')
    await expect(composer(mode)).toBeEmpty(); await expect(cards(mode)).toHaveCount(0)
    expect(uploads).toHaveLength(beforeUploads + 3)
    // A single card moves into prose, returns via the floating dock with all copies recalled,
    // and removing it on the strip clears it without deleting ordinary text or reviving undo.
    await composer(mode).locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'single-reference.png', mimeType: 'image/png', buffer: redPng }
    ])
    await expect(cards(mode)).toHaveCount(1)
    await composer(mode).fill('保留正文 末尾 ')
    await nativeDrag(cards(mode).locator('.attach-chip__image-btn'), () => textPoint(mode, '末尾'))
    await expect(chips(mode)).toHaveCount(1)
    await expect(cards(mode)).toHaveCount(0)
    await insertReference(mode, '图1')
    await expect(chips(mode)).toHaveCount(2)
    await nativeDrag(chips(mode).first().locator('.mention-chip__label'), dockPoint)
    await expect(chips(mode)).toHaveCount(0); await expect(cards(mode)).toHaveCount(1)
    await cards(mode).getByRole('button', { name: '移除附件 single-reference.png', exact: true }).click()
    await expect(chips(mode)).toHaveCount(0); await expect(cards(mode)).toHaveCount(0)
    await expect(composer(mode)).toContainText('保留正文')
    await composer(mode).focus(); await page.keyboard.press('Control+z')
    await expect(chips(mode)).toHaveCount(0)
  })

  test('Work：四张历史图片在短暂失败后自动恢复，持续失败不无限重试', async () => {
    await seed('work')
    const attachments = (prefix: string): Array<{ name: string; type: string; attachmentId: string }> =>
      Array.from({ length: 4 }, (_, index) => ({ name: `${prefix}-${index}.png`, type: 'image/png', attachmentId: `${prefix}-${index}` }))
    const install = (prefix: string): void => {
      const user = histories.get(sessionId)!.find(row => row.role === 'user')!
      user.metadata = { ...user.metadata, attachments: attachments(prefix) }
      for (const file of user.metadata!.attachments!) {
        files.set(fileKey(sessionId, file.name), { sessionId, path: file.name, bytes: redPng, type: file.type })
      }
      thumbnailRecoveryRequests.length = 0
    }
    const images = surface('work').locator('.work-message--user .work-message__attachments .attach-chip--image')
    try {
      install('recover')
      thumbnailRecoveryFixture = 'transient'
      await page.reload()
      await expect(images).toHaveCount(4)
      await expect.poll(() => thumbnailRecoveryRequests.filter(item => item.status === 503).length).toBe(4)
      await expect(images.locator('img.attach-chip__thumb')).toHaveCount(4)
      await expect.poll(() => images.locator('img.attach-chip__thumb').evaluateAll(elements =>
        elements.every(element => (element as HTMLImageElement).naturalWidth > 0))).toBe(true)
      expect(thumbnailRecoveryRequests.filter(item => item.status === 503)).toHaveLength(4)
      expect(thumbnailRecoveryRequests.filter(item => item.status === 200)).toHaveLength(4)

      install('unavailable')
      thumbnailRecoveryFixture = 'permanent'
      await page.reload()
      await expect(images.locator('.attach-chip__retry')).toHaveCount(4)
      await expect.poll(() => thumbnailRecoveryRequests.length).toBe(8)
      await page.waitForTimeout(1600)
      expect(thumbnailRecoveryRequests).toHaveLength(8)
      await expect(images.locator('.attach-chip__retry').first()).toHaveAttribute('title', '图片服务暂时不可用')
      await images.locator('.attach-chip__retry').first().click()
      await expect.poll(() => thumbnailRecoveryRequests.length).toBe(10)
      await page.waitForTimeout(1600)
      expect(thumbnailRecoveryRequests).toHaveLength(10)
    } finally {
      thumbnailRecoveryFixture = undefined
      thumbnailRecoveryRequests.length = 0
    }
  })

  for (const mode of ['work'] as const) test(`${mode}：原生拖拽落点与取消清理，跨 Agent 和文件的正文仍可复制`, async () => {
    await seed(mode)
    const input = composer(mode), references = input.locator('[data-mention-key]')
    const picker = page.locator('.mention-ref-picker:visible')
    await input.fill('COPY_START ')
    await page.keyboard.press('Control+End'); await page.keyboard.insertText('@agent')
    await expect(picker.getByRole('group', { name: '协作 Agent', exact: true })).toBeVisible()
    await picker.getByRole('option').filter({ has: page.locator('strong', { hasText: /^执行$/ }) }).click()
    await expect(picker).toHaveCount(0)
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' BETWEEN @selection-guide')
    await expect(picker).toBeVisible()
    await expect(picker.getByRole('group', { name: '文件与目录', exact: true })).toBeVisible()
    await expect(picker.getByRole('option')).toHaveCount(1)
    await picker.getByRole('option').click()
    await expect(picker).toHaveCount(0)
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' COPY_END DROP_TARGET')
    await expect(references).toHaveCount(2)
    const agent = input.locator('.mention-chip--agent'), file = input.locator('.mention-chip--file')
    await expect(agent.locator('.mention-chip__label')).toHaveText('执行')
    await expect(file.locator('.mention-chip__label')).toHaveText(selectionFile)
    await expect(input.locator('.mention-chip--attachment')).toHaveCount(0)
    await expect.poll(async () => (await savedDraft(mode)).mentions.length).toBe(2)
    const original = (await savedDraft(mode)).mentions
    expect(original[0].path).toMatch(/^builtin-agent:executor:/)
    expect(original[1].path).toBe(selectionFile)
    const keys = await references.evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.mentionKey!))
    await expectNoReferenceUnderline(agent)
    await file.hover(); await expectNoReferenceUnderline(file)

    // Start from ordinary prose, not a chip. Native selection and clipboard
    // must keep both labels; permanently disabling chip selection loses them.
    await input.scrollIntoViewIfNeeded()
    const start = await textPoint(mode, 'COPY_START'), end = await textPoint(mode, 'COPY_END', 'end')
    await page.mouse.move(start.x, start.y); await page.mouse.down()
    await page.mouse.move(end.x, end.y, { steps: 20 }); await page.mouse.up()
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    for (const text of ['COPY_START', '执行', 'BETWEEN', selectionFile, 'COPY_END']) expect(selected).toContain(text)
    await app!.evaluate(({ clipboard }) => clipboard.writeText('COPY_NOT_HANDLED'))
    await page.keyboard.press('Control+c')
    // Windows clipboard uses CRLF even when the browser Selection exposes LF.
    // Normalize only line endings so missing labels or whitespace still fail.
    await expect.poll(async () => (await app!.evaluate(({ clipboard }) => clipboard.readText())).replace(/\r\n/g, '\n'))
      .toBe(selected.replace(/\r\n/g, '\n'))
    // Collapse this intentional range before starting the next pointer gesture.
    await page.keyboard.press('ArrowRight')
    const beforeCancelledDrag = await input.innerText()
    await nativeDrag(agent.locator('.mention-chip__label'), () => textPoint(mode, 'DROP_TARGET', 'end'), 'escape')
    await nativeDrag(file.locator('.mention-chip__label'), () => textPoint(mode, 'COPY_START'), 'outside')
    expect(await input.innerText()).toBe(beforeCancelledDrag)
    expect(await references.evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.mentionKey!))).toEqual(keys)
    expect((await savedDraft(mode)).mentions).toEqual(original)
    const movedAgent = await nativeDrag(agent.locator('.mention-chip__label'), () => textPoint(mode, 'DROP_TARGET', 'end'))
    expect(movedAgent.source.chipKey).toBe(keys[0])
    await expect.poll(() => references.evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.mentionKey!))).toEqual([keys[1], keys[0]])
    await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => mention.path)).toEqual([original[1].path, original[0].path])
    await expect(references).toHaveCount(2)
    expect((await input.innerText()).match(/执行/g)).toHaveLength(1)

    await input.focus(); await page.keyboard.press('Control+Z')
    await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => mention.path)).toEqual(original.map(mention => mention.path))
    await page.keyboard.press('Control+Y')
    await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => mention.path)).toEqual([original[1].path, original[0].path])
    // Undo/redo rebuilds DOM keys, so retain the new key when testing a file.
    const fileKeyBeforeDrag = await file.getAttribute('data-mention-key')
    const movedFile = await nativeDrag(file.locator('.mention-chip__label'), () => textPoint(mode, 'COPY_START'))
    expect(movedFile.source.chipKey).toBe(fileKeyBeforeDrag)
    await expect.poll(() => beforeChip(file)).toBe('')
    await expect(references).toHaveCount(2)
    expect((await input.innerText()).split(selectionFile)).toHaveLength(2)
    await expect.poll(async () => (await savedDraft(mode)).mentions.map(mention => mention.path).sort()).toEqual(original.map(mention => mention.path).sort())

    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' EMPTY_LINE_ANCHOR')
    await page.keyboard.press('Shift+Enter'); await page.keyboard.press('Shift+Enter')
    const emptyLineFileKey = await file.getAttribute('data-mention-key')
    const emptyLineDrag = await nativeDrag(file.locator('.mention-chip__label'), () => emptyLinePoint(mode, 'EMPTY_LINE_ANCHOR'))
    await expect(file).toHaveAttribute('data-mention-key', emptyLineFileKey!)
    await expect(references).toHaveCount(2)
    await expectEmptyLineReference(mode, file, emptyLineDrag, selectionFile, 'EMPTY_LINE_ANCHOR')

    await input.locator('xpath=ancestor::*[contains(@class, "input-composer")][1]').locator('input[type="file"]').setInputFiles([
      { name: 'empty-line-reference.png', mimeType: 'image/png', buffer: redPng }
    ])
    await expect(cards(mode)).toHaveCount(1)
    await expect.poll(async () => (await savedDraft(mode)).attachments?.length ?? 0).toBe(1)
    const image = (await savedDraft(mode)).attachments![0]
    await input.focus(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(' CARD_EMPTY_LINE_ANCHOR')
    await page.keyboard.press('Shift+Enter'); await page.keyboard.press('Shift+Enter')
    const cardLineDrag = await nativeDrag(cards(mode).locator('.attach-chip__image-btn'), () => emptyLinePoint(mode, 'CARD_EMPTY_LINE_ANCHOR'))
    const imageReference = chips(mode, image.attachmentId)
    await expect(imageReference).toHaveCount(1); await expect(references).toHaveCount(3)
    await expectEmptyLineReference(mode, imageReference, cardLineDrag, image.path, 'CARD_EMPTY_LINE_ANCHOR')
  })
})
