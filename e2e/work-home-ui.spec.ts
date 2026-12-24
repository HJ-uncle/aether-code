/** Real Electron + authenticated owned engine: Work home draft/template
 * retention, sidebar history instead of a duplicate home list, true multipart upload + Enter
 * delivery, removal of the duplicate run-list entry, retained session navigation,
 * workspace ownership, per-turn media drafts, responsive layouts and session titles. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import { stripOriginalDeliveryGuidance } from '../src/shared/delivery-fallback-contract'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import type { SessionState, SessionTask } from '../src/renderer/src/features/sessions/state'
import type { ChatAttachment } from '../src/renderer/src/core/engine/useChat'
import { engineStorageKey, sessionStorageKey } from '../src/renderer/src/core/engine/source'
import { parseMentionContent } from '../src/renderer/src/features/conversation/shared/mention-context'
import { SESSION_TITLE_SYSTEM_PROMPT } from '../src/renderer/src/features/sessions/task-title'
import { OUTLINE_ICON_PATHS } from '../src/renderer/src/ui/outline-icons'
import { EngineCandidateFixture } from './fixtures/engine-candidate'
import { SESSION_TOOLKITS } from '../src/shared/toolkits'
import type { IpcMainInvokeEvent } from 'electron'
import { SESSION_QUEUE_IPC, type SessionQueueDraft, type SessionQueueInvokeResult, type SessionQueueRequest } from '../src/shared/session-next-turn-api'
import type { NextTurnQueueEntry } from '../src/shared/next-turn-queue'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp', 'remove-run-list')
const token = 'disposable-work-home-token', modelId = 'work-home-model', utilityModelId = 'work-home-utility'
const imageConnectionId = 'home-image-connection'
const videoConnectionId = 'home-video-connection', voiceConnectionId = 'home-voice-connection', musicConnectionId = 'home-music-connection'
const modelName = '面向文档研究与复杂推理的超长模型名称 · Professional Writing and Reasoning Edition'
const workspaceRoot = '/remote/home-ui/project', homeId = 'work-home-6c9a5914-8bdb-4613-9801-051398088ede'
const otherWorkspace = '/remote/home-ui/团队资料与项目成果/客户研究项目'
const foreignWorkspace = '/another-engine/private-workspace'
const legacyWorkspace = '/remote/home-ui/旧版统一目录'
const now = Date.now() - 60_000
const longTitle = '请为当前项目整理一套面向技术客户的完整介绍材料，包含 Word 项目说明、Excel 功能清单与演示文稿，并逐项核对最终交付文件和资料来源'
const tasks: SessionTask[] = Array.from({ length: 52 }, (_, index) => ({
  id: `work-home-task-${index}`, title: index === 0 ? '正在整理会议纪要' : index === 1 ? '等待确认项目交付范围'
    : index === 4 ? longTitle : index === 51 ? '核对验收搜索关键词的历史记录' : `项目资料核对 ${String(index + 1).padStart(2, '0')}`,
  status: index === 0 ? 'running' : index === 1 ? 'waiting' : index === 2 ? 'error' : index === 3 ? 'stopped' : 'done',
  createdAt: now - index * 60_000 - 30_000, updatedAt: now - index * 60_000,
  workspacePath: workspaceRoot, modelId, draft: '', attachments: [], sources: [],
}))
tasks.push({ ...tasks[4], id: 'work-home-archived', title: '已归档的首页任务不可见', archived: true, updatedAt: now + 1_000 })
const attachments: ChatAttachment[] = [
  { attachmentId: 'home-attachment-a', path: '.ae/attachments/project-notes.txt', name: '客户需求与现有资料说明.txt', type: 'text/plain', size: 18 },
  { attachmentId: 'home-attachment-b', path: '.ae/attachments/long-report.pdf', name: '跨部门协作项目的完整验收资料与说明报告.pdf', type: 'application/pdf', size: 4096 },
  { attachmentId: 'home-attachment-c', path: '.ae/attachments/proposal.docx', name: '面向技术客户的项目介绍文档.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 8192 },
]
const errors: string[] = [], forbidden: string[] = [], chats: Record<string, unknown>[] = []
const chatWorkspaces: Array<{ sessionId: string; root: string }> = []
const titleRequests: Record<string, unknown>[] = []
const titleResponses: Array<'finished' | 'closed'> = []
const deletedSessions: string[] = []
let projectDraftId = '', rejectChatOnce = false, mediaTurnSupported = false
let holdChatAdmission: Promise<void> | undefined, holdChatReply: Promise<void> | undefined
let holdTitleResponse: Promise<void> | undefined, holdInitialRestore: Promise<void> | undefined
let titleResult: string | undefined

interface HeldHomeQueueAck {
  observed?: { phase: NextTurnQueueEntry['phase']; text: string; mediaTurnOverrides: SessionQueueDraft['mediaTurnOverrides'] } | { error: string }
  release: () => void
  restore: () => void
}
type HomeQueueMain = typeof globalThis & { __heldHomeQueueAck?: HeldHomeQueueAck }
type HomeQueueHandler = (event: IpcMainInvokeEvent, input: SessionQueueRequest) => Promise<SessionQueueInvokeResult>

function gate(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {}
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
const directoryReads: Array<{ sessionId: string; path: string }> = []
const referenceFiles = new Map<string, string[]>()
let genericSessionStorageKey = ''
const bindingEvents: Array<{ sessionId: string; workspaceRoot: string }> = []
interface WorkspaceHistoryEntry { path: string; updatedAt: number }
interface BindingFault { sessionId: string; targetRoot: string; previousRoot: string; rollbackFails: boolean; stage: 'armed' | 'read-pending' | 'rollback-pending' | 'complete' }
let bindingFault: BindingFault | undefined
interface UploadedFile { sessionId: string; root: string; path: string; bytes: Buffer; type: string }
const uploads: UploadedFile[] = [], files = new Map<string, UploadedFile>(), bindings = new Map<string, string>()
const isHomeSession = (id: string): boolean => /^work-home-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
const runs = new Map<string, RootRun[]>(), histories = new Map<string, EngineHistoryRow[]>()
const liveStreams = new Map<string, Set<ServerResponse>>()
const streamRequests: Array<{ sessionId: string; lastEventId: string | null }> = []
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
const succeededPredecessors = new Map<string, { runId: string; attemptId: string; version: number }>()
let app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = '', workspaceHistoryKey = '', foreignHistoryKey = '', generation = 0
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const fileKey = (root: string, path: string): string => JSON.stringify([root, path])
const latest = (id: string): RootRun | undefined => runs.get(id)?.at(-1)
const workspaceFor = (id: string): string => bindings.get(id) ?? (isHomeSession(id) ? `/remote/home-ui/scratch/${id}` : workspaceRoot)
const streamCursor = (run: RootRun): string => `${run.runId}:${run.version}`

function closeLiveStreams(): void {
  for (const streams of liveStreams.values()) for (const response of streams) response.end('data: [DONE]\n\n')
  liveStreams.clear()
}

function resetFixture(fixtureTasks: readonly SessionTask[] = tasks): void {
  closeLiveStreams(); streamRequests.length = 0
  generation++; runs.clear(); histories.clear(); admissions.clear(); bindings.clear(); uploads.length = 0; files.clear(); chats.length = 0; chatWorkspaces.length = 0; bindingEvents.length = 0
  succeededPredecessors.clear()
  bindingFault = undefined
  titleRequests.length = 0; titleResponses.length = 0; deletedSessions.length = 0
  projectDraftId = ''; rejectChatOnce = false; mediaTurnSupported = false
  holdChatAdmission = undefined; holdChatReply = undefined; holdTitleResponse = undefined; holdInitialRestore = undefined; titleResult = undefined
  directoryReads.length = 0; referenceFiles.clear()
  bindings.set(homeId, workspaceRoot)
  for (const task of fixtureTasks) {
    const run: RootRun = { schemaVersion: 1, runId: `home-root-${generation}-${task.id}`, sessionId: task.id, turnId: `home-turn-${task.id}`,
      userMessageId: `home-user-${task.id}`, assistantMessageId: `home-assistant-${task.id}`, seq: 1, version: 2,
      status: task.status === 'running' ? 'running' : task.status === 'waiting' ? 'waiting' : task.status === 'error' ? 'failed' : task.status === 'stopped' ? 'cancelled' : 'succeeded',
      modelId, pending: [], workspacePaths: [workspaceRoot], createdAt: task.createdAt, updatedAt: task.updatedAt, startedAt: task.createdAt,
      ...(['running', 'waiting'].includes(task.status) ? {} : { finishedAt: task.updatedAt }) }
    runs.set(task.id, [run]); bindings.set(task.id, workspaceRoot)
    histories.set(task.id, [
      { id: run.userMessageId, role: 'user', content: task.title, createdAt: task.createdAt, conversationId: run.turnId, metadata: { rootRunId: run.runId } },
      { id: run.assistantMessageId, role: 'assistant', content: `HOME_OPENED:${task.id}`, createdAt: task.updatedAt, conversationId: run.turnId, metadata: { rootRunId: run.runId } },
    ])
  }
}
resetFixture()

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const bytes = Buffer.concat(chunks)
  if (path === '/api/v1/workspace/upload' && request.method === 'POST') {
    const form = await new Request('http://fixture/upload', { method: 'POST', headers: { 'content-type': String(request.headers['content-type']) }, body: Uint8Array.from(bytes) }).formData()
    const blob = form.get('file'), owner = form.get('sessionId'), relative = form.get('path')
    if (!blob || typeof blob === 'string' || typeof owner !== 'string' || !isHomeSession(owner) || typeof relative !== 'string') throw new Error('Upload lost the home draft session')
    const file = { sessionId: owner, root: workspaceFor(owner), path: relative, bytes: Buffer.from(await blob.arrayBuffer()), type: blob.type }
    uploads.push(file); files.set(fileKey(file.root, relative), file)
    response.end(envelope({ path: relative, size: file.bytes.length })); return
  }
  const parsed: unknown = bytes.length ? JSON.parse(bytes.toString('utf8')) : {}, input = record(parsed) ? parsed : {}
  const current = latest(id), rows = histories.get(id) ?? []
  if (path === '/api/v1/codegraph/activate' && request.method === 'POST') { response.end(envelope({ leaseRequired: false })); return }
  if (path === '/api/v1/workspace/bind') {
    const owner = String(input.sessionId), workspace = String(input.workspaceRoot)
    bindingEvents.push({ sessionId: owner, workspaceRoot: workspace })
    if (bindingFault?.sessionId === owner) {
      if (bindingFault.stage === 'rollback-pending' && workspace === bindingFault.previousRoot) {
        bindingFault.stage = 'complete'
        if (bindingFault.rollbackFails) { response.writeHead(503).end(JSON.stringify({ code: 503, message: 'HOME_ROLLBACK_REJECTED', data: null })); return }
      } else if (bindingFault.stage === 'armed' && workspace === bindingFault.targetRoot) bindingFault.stage = 'read-pending'
    }
    bindings.set(owner, workspace); response.end(envelope({ workspaceRoot: workspace })); return
  }
  if (path === '/api/v1/workspace/directory') directoryReads.push({ sessionId: id, path: url.searchParams.get('path') || '.' })
  if (path === '/api/v1/workspace/directory' && bindingFault?.sessionId === id && bindingFault.stage === 'read-pending') {
    bindingFault.stage = 'rollback-pending'
    response.writeHead(503).end(JSON.stringify({ code: 503, message: 'HOME_BINDING_READ_REJECTED', data: null })); return
  }
  if (path === '/api/v1/workspace/directory') {
    const root = workspaceFor(id), dir = url.searchParams.get('path') || '.', prefix = dir === '.' ? '' : dir + '/'
    const entries = new Map<string, { name: string; path: string; isDirectory: boolean; size: number; mtimeMs: number }>()
    for (const file of referenceFiles.get(root) ?? []) {
      if (!file.startsWith(prefix)) continue
      const [name, ...rest] = file.slice(prefix.length).split('/')
      entries.set(name, { name, path: prefix + name, isDirectory: rest.length > 0, size: 0, mtimeMs: 0 })
    }
    response.end(envelope({ root, bindingEpoch: 'home-' + id, entries: [...entries.values()] })); return
  }
  if (path === '/api/v1/workspace/file/info' || path === '/api/v1/workspace/file/content') {
    const workspace = workspaceFor(id), relative = url.searchParams.get('path') ?? ''
    const file = files.get(fileKey(workspace, relative))
    if (!file) { response.writeHead(404).end(envelope(null)); return }
    response.end(envelope(path.endsWith('/info') ? { workspacePath: `${workspace}/${relative}`, size: file.bytes.length, isDirectory: false }
      : { content: file.bytes.toString('utf8'), isBinary: false, totalSize: file.bytes.length, root: workspace, bindingEpoch: `home-${id}` })); return
  }
  if (path === '/api/v1/chat/admission/context') {
    const owned = current ? { ...current, attemptId: `attempt-${current.runId}` } : null
    const predecessor = owned ? { runId: owned.runId, attemptId: owned.attemptId, version: owned.version } : null
    if (owned?.status === 'succeeded' && predecessor) succeededPredecessors.set(predecessor.runId, predecessor)
    response.end(envelope({ protocolVersion: 1, tenantId: 'home-fixture', sessionId: id, namespace: { id: 'home-db', generation: 'one' },
      transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: owned, predecessor })); return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    const accepted = admissions.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission, sessionId: accepted.run.sessionId,
      rootRunId: accepted.run.runId, turnId: accepted.run.turnId, userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId },
      run: accepted.run, projection: { rootVersion: accepted.run.version, rootAttemptId: `attempt-${accepted.run.runId}`,
        user: { messageId: accepted.run.userMessageId, state: 'projected' }, assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return
  }
  if (path === '/api/v1/toolkits' && request.method === 'GET') {
    response.end(envelope({ toolkits: SESSION_TOOLKITS.map(toolkit => ({ ...toolkit, toolNames: [`${toolkit.id}_list`], available: true })) })); return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    const owner = String(input.sessionId)
    if ((!isHomeSession(owner) && owner !== projectDraftId) || typeof input.message !== 'string') throw new Error('Home delivery changed the draft owner')
    chats.push(input)
    chatWorkspaces.push({ sessionId: owner, root: workspaceFor(owner) })
    if (rejectChatOnce) {
      rejectChatOnce = false
      response.writeHead(400).end(JSON.stringify({ code: 40001, message: 'HOME_FIRST_MESSAGE_REJECTED', data: null })); return
    }
    const delivery = `${generation}-${chats.length}`
    const image = input.requiredModelKind === 'image'
    const at = Date.now(), run: RootRun = { schemaVersion: 1, runId: `home-send-${delivery}`, sessionId: owner, turnId: `home-send-turn-${delivery}`,
      userMessageId: `home-send-user-${delivery}`, assistantMessageId: `home-send-assistant-${delivery}`, seq: tasks.length + chats.length, version: 1, status: 'running',
      modelId: typeof input.model === 'string' ? input.model : modelId, ...(image ? { requestConfig: { modelKind: 'image' } } : {}),
      pending: [], workspacePaths: [workspaceFor(owner)], createdAt: at, updatedAt: at, startedAt: at }
    const sentAttachments = Array.isArray(input.attachments) ? input.attachments.flatMap(value => record(value) && typeof value.name === 'string'
      ? [{ name: value.name, type: typeof value.type === 'string' ? value.type : 'text/plain', displayName: typeof value.displayName === 'string' ? value.displayName : undefined,
        size: typeof value.size === 'number' ? value.size : undefined, attachmentId: typeof value.attachmentId === 'string' ? value.attachmentId : undefined }] : []) : []
    const user: EngineHistoryRow = { id: run.userMessageId, role: 'user', content: input.message, createdAt: at, conversationId: run.turnId,
      metadata: { rootRunId: run.runId, attachments: sentAttachments } }
    const assistant: EngineHistoryRow = { id: run.assistantMessageId, role: 'assistant', content: 'HOME_SEND_OK：已收到任务与资料。',
      createdAt: at + 1, conversationId: run.turnId, metadata: { rootRunId: run.runId } }
    const terminal: RootRun = { ...run, status: 'succeeded', version: 2, updatedAt: at + 2, finishedAt: at + 2 }
    const previousRuns = runs.get(owner) ?? [], previousRows = histories.get(owner) ?? []
    const admission = record(input.admission) ? input.admission : undefined
    const saveTurn = (root: RootRun, rows: EngineHistoryRow[]): void => {
      runs.set(owner, [...previousRuns, root]); histories.set(owner, [...previousRows, ...rows])
      if (admission) admissions.set(String(admission.requestKey), { admission, run: root })
    }
    const sendEvent = (payload: ChatSsePayload, index: number): void => {
      response.write(`id: ${run.runId}:${index}\ndata: ${JSON.stringify(payload)}\n\n`)
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (holdChatAdmission) {
      response.write(': waiting for admission\n\n')
      await holdChatAdmission
      if (response.destroyed) return
    }
    saveTurn(run, [user]); sendEvent({ run }, 1); sendEvent({ userMessage: user }, 2)
    if (holdChatReply) await holdChatReply
    saveTurn(terminal, [user, assistant]); sendEvent({ content: assistant.content }, 3); sendEvent({ run: terminal }, 4)
    response.end('data: [DONE]\n\n'); return
  }
  if (path === '/api/v1/chat/stream') {
    streamRequests.push({ sessionId: id, lastEventId: url.searchParams.get('lastEventId') })
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (current?.status !== 'running') { response.end('data: [DONE]\n\n'); return }
    // Recovery must attach to a live cursor; ending an executing run's stream would immediately request recovery again.
    const streams = liveStreams.get(id) ?? new Set<ServerResponse>()
    liveStreams.set(id, streams); streams.add(response)
    response.on('close', () => {
      streams.delete(response)
      if (!streams.size && liveStreams.get(id) === streams) liveStreams.delete(id)
    })
    response.write(': connected\n\n'); return
  }
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId,
      preview: row.content, createdAt: row.createdAt })), messages: rows, loadedTurnIds: users.map(row => row.id),
      revision: `${generation}-${id}-${rows.length}`, mutationRevision: `${generation}`, backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') {
    if (input.systemPrompt === SESSION_TITLE_SYSTEM_PROMPT) {
      titleRequests.push(input)
      response.once('close', () => titleResponses.push(response.writableFinished ? 'finished' : 'closed'))
      const result = titleResult
      if (holdTitleResponse) await holdTitleResponse
      if (response.destroyed) return
      if (result === undefined) response.end(JSON.stringify({ code: 50201, message: '模拟标题模型不可用', data: null }))
      else response.end(envelope({ text: result }))
    } else response.end(envelope({ text: '[]' }))
    return
  }
  if (/^\/api\/v1\/sessions\/[^/]+$/.test(path) && request.method === 'DELETE' && url.searchParams.get('keepWorkspace') === 'true') {
    const owner = decodeURIComponent(path.split('/').at(-1) ?? '')
    deletedSessions.push(owner)
    runs.delete(owner); histories.delete(owner)
    for (const [key, value] of admissions) if (value.run.sessionId === owner) admissions.delete(key)
    response.end(envelope({ deleted: true, sessionId: owner })); return
  }
  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method !== 'GET') { forbidden.push(`${request.method} ${path}`); throw new Error(`Unexpected mutation ${path}`) }
  if (path === '/api/v1/chat/snapshot' && id === homeId && holdInitialRestore) await holdInitialRestore
  const active = current && ['running', 'waiting'].includes(current.status)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'c'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'work-home-fixture' }
    : path === '/api/v1/model-gateways/capabilities' ? { standaloneImageGeneration: true, ...(mediaTurnSupported ? {
      mediaTurnOverridesV1: true, mediaTurnOverridesSlots: ['image', 'video', 'audioTts', 'audioMusic'],
      delegatedVideoGeneration: true, delegatedAudioGeneration: true, delegatedAudioMusicGeneration: true
    } : {}) }
    : path === '/api/v1/models' ? [
      { id: modelId, modelId, provider: 'openai', displayName: modelName, isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } },
      { id: utilityModelId, modelId: utilityModelId, provider: 'openai', modelKind: 'chat', isEnabled: true },
      ...(mediaTurnSupported ? [
        { id: imageConnectionId, modelId: 'fixture-image-generation', provider: 'openai', modelKind: 'image', displayName: '首页出图连接',
          isEnabled: true, mediaConfig: { aspectRatio: '5:3', size: '2560x1536', quality: 'medium' } },
        { id: videoConnectionId, modelId: 'fixture-veo', provider: 'fal', modelKind: 'video', displayName: '首页视频连接', isEnabled: true,
          mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', aspectRatio: '16:9', resolution: '1080p', duration: '8s' } },
        { id: voiceConnectionId, modelId: 'eleven-multilingual-v2', provider: 'elevenlabs', modelKind: 'audio', displayName: '首页配音连接', isEnabled: true,
          mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'default-voice' } },
        { id: musicConnectionId, modelId: 'fixture-minimax-music', provider: 'fal', modelKind: 'audio', displayName: '首页音乐连接', isEnabled: true,
          mediaConfig: { protocol: 'fal-queue', operation: 'text-to-music', duration: '30s', outputFormat: 'mp3' } }
      ] : [])
    ]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: current?.status === 'running' ? 'live' : 'persisted', eventId: current?.status === 'running' ? streamCursor(current) : null, finished: !active,
      history: rows, projection: [], run: current, runs: runs.get(id) ?? [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: Boolean(active), finished: !active, run: current, lastEventId: current?.status === 'running' ? streamCursor(current) : null }
    : path === '/api/v1/chat/runs' ? { runs: runs.get(id) ?? [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? []
    : path === '/api/v1/agents' ? [{ id: 'builtin:developer', name: '开发助手', description: '完成开发并验证。',
      builtIn: true, readOnly: true, allowedTools: ['read_file', 'write_file', 'run_command'] }]
    : path === '/api/v1/agents/builtin%3Adeveloper' ? { id: 'builtin:developer', name: '开发助手', builtIn: true, readOnly: true }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(current), agentId: null, metadata: null, agent: null }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
    : path === '/api/v1/memory/preferences' ? { enabled: false, globalEnabled: false, sessionDefaultEnabled: false }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const home = (): Locator => page.locator('.work-home')
const composer = (): Locator => home().getByRole('textbox', { name: '任务目标', exact: true })
const conversation = (): Locator => page.locator('.work-conversation')
const conversationComposer = (): Locator => conversation().getByRole('textbox', { name: '继续对话', exact: true })
const mediaMore = (slot: string): Locator => page.getByRole('button', { name: `本轮${slot}更多参数`, exact: true })
const mediaMoreDialog = (slot: string): Locator => page.getByRole('dialog', { name: `本轮${slot}更多参数`, exact: true })
const closeMediaMore = (slot: string): Promise<void> => mediaMoreDialog(slot).getByRole('button', { name: `关闭本轮${slot}更多参数`, exact: true }).click()
const taskHeading = (): Locator => page.locator('.work-task-heading')
const sidebarTask = (id: string): Locator => page.locator(`.work-sidebar__task-row[data-task-id="${id}"]`)
const savedTask = async (id = homeId): Promise<SessionTask | undefined> => (await savedHome()).tasks.find(task => task.id === id)
async function taskAction(name: string): Promise<void> {
  await taskHeading().getByRole('button', { name: '任务更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}
async function savedHome(key = storageKey): Promise<SessionState> {
  return page.evaluate(key => { window.dispatchEvent(new Event('blur')); return JSON.parse(localStorage.getItem(key) ?? '{}') as SessionState }, key)
}
async function seed(options: Partial<Pick<SessionState, 'homeDraft' | 'homeWorkspacePath' | 'homeAttachments' | 'homeMentions' | 'homeSources' | 'homeAgentId'>> = {}, workspaceHistory: WorkspaceHistoryEntry[] = [], fixtureTasks: readonly SessionTask[] = tasks): Promise<void> {
  resetFixture(fixtureTasks)
  if (options.homeWorkspacePath === null) bindings.delete(homeId)
  await page.evaluate(({ key, tasks, modelId, workspaceRoot, homeId, options, workspaceHistoryKey, foreignHistoryKey, workspaceHistory, foreignWorkspace }) => {
    window.dispatchEvent(new Event('blur'))
    localStorage.setItem(key, JSON.stringify({ tasks, activeTaskId: null, homeDraft: '', homeModelId: modelId,
      homeWorkspacePath: workspaceRoot, homeSessionId: homeId, homeAttachments: [], homeSources: [], ...options }))
    localStorage.setItem('aether.app.mode', 'work')
    localStorage.setItem(workspaceHistoryKey, JSON.stringify(workspaceHistory))
    localStorage.setItem(foreignHistoryKey, JSON.stringify([{ path: foreignWorkspace, updatedAt: Date.now() }]))
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 50 }))
  }, { key: storageKey, tasks: fixtureTasks.slice().reverse(), modelId, workspaceRoot, homeId, options, workspaceHistoryKey, foreignHistoryKey, workspaceHistory, foreignWorkspace })
  await page.reload(); await expect(home()).toBeVisible(); await expect(composer()).toBeVisible()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
}
async function setWindow(width: number, height = 900): Promise<void> {
  await app!.evaluate(({ BrowserWindow }, size) => { const win = BrowserWindow.getAllWindows()[0]; win.setMinimumSize(520, 600); win.setContentSize(size.width, size.height) }, { width, height })
  // Electron can round the content size by one CSS pixel under display scaling.
  await expect.poll(() => page.evaluate(size => Math.max(Math.abs(innerWidth - size.width), Math.abs(innerHeight - size.height)), { width, height }),
    { message: `Content size should be within one pixel of ${width}x${height}` }).toBeLessThanOrEqual(1)
}
async function settleLayout(): Promise<void> {
  await page.evaluate(async () => {
    // Resize observers and presence transitions can start on the next frame.
    // Wait for their real completion before measuring or capturing the page.
    for (let pass = 0; pass < 10; pass++) {
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      const animations = document.getAnimations().filter(animation => (animation.pending || animation.playState === 'running') &&
        animation.effect?.getTiming().iterations !== Infinity)
      if (!animations.length) return
      await Promise.allSettled(animations.map(animation => animation.finished))
    }
    throw new Error('Home layout did not settle after finite transitions')
  })
}
async function openSidebarMoreCard(sidebar: Locator): Promise<Locator> {
  const card = sidebar.getByRole('region', { name: '更多功能', exact: true })
  if (!(await card.isVisible())) {
    await sidebar.getByRole('button', { name: '更多', exact: true }).click()
    await expect(card).toBeVisible()
  }
  return card
}
async function setAppearance(appearance: 'light' | 'dark'): Promise<void> {
  // A dismissed dialog can remain mounted during its exit animation.
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeHidden()
  const sidebar = page.getByRole('complementary', { name: '应用导航', exact: true })
  const moreCard = await openSidebarMoreCard(sidebar)
  await moreCard.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings).toBeVisible()
  await settings.getByRole('tab', { name: '外观', exact: true }).click()
  await settings.getByRole('radio', { name: appearance === 'dark' ? '深色' : '浅色', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance)
  await settings.getByRole('button', { name: '关闭', exact: true }).click(); await expect(settings).toHaveCount(0)
  await expect(page.locator('.modal-overlay')).toHaveCount(0)
  await settleLayout()
}
async function expectOutlineIcons(container: Locator, minimum = 1): Promise<void> {
  const icons = await container.locator('svg[data-icon]:visible').evaluateAll(elements => elements.map(element => ({
    name: element.getAttribute('data-icon'), style: element.getAttribute('data-icon-style'),
    hidden: element.getAttribute('aria-hidden'), viewBox: element.getAttribute('viewBox'),
    shapes: [...element.querySelectorAll('path, circle, rect, line, polyline, polygon')].map(shape => {
      const style = getComputedStyle(shape)
      return { fill: style.fill, stroke: style.stroke, width: Number.parseFloat(style.strokeWidth), cap: style.strokeLinecap, join: style.strokeLinejoin }
    }),
  })))
  expect(icons.length).toBeGreaterThanOrEqual(minimum)
  for (const icon of icons.filter(icon => icon.name !== 'vscode')) {
    expect(icon.style, `${icon.name} must inherit the Work icon style`).toBe('outline')
    expect(icon.hidden).toBe('true'); expect(icon.viewBox).toBe('0 0 24 24')
    expect(icon.shapes.length, `${icon.name} must contain visible geometry`).toBeGreaterThan(0)
    for (const shape of icon.shapes) {
      expect(shape.fill, `${icon.name} must not fall back to the old solid glyph`).toBe('none')
      expect(shape.stroke).not.toBe('none'); expect(shape.width).toBeCloseTo(1.5, 2)
      expect(shape.cap).toBe('round'); expect(shape.join).toBe('round')
    }
  }
}

test.describe.serial('Work 首页', () => {
  test.beforeAll(async ({}, info) => {
    mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'work-home-profile-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    const source = engineStorageKey({ mode: 'remote', baseUrl: origin })
    genericSessionStorageKey = sessionStorageKey('aether:lastSessionId', source)
    storageKey = sessionStorageKey('aether.work.state.v1', source)
    workspaceHistoryKey = sessionStorageKey('aether.work.workspace-history.v1', source)
    foreignHistoryKey = sessionStorageKey('aether.work.workspace-history.v1', engineStorageKey({ mode: 'remote', baseUrl: 'http://127.0.0.1:65500' }))
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: legacyWorkspace,
      autoStartEngine: true, lastFolder: '', lastModelId: modelId, utilityModelId, appearance: 'light', thinkingMode: 'off' }))
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL = origin; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    const startupConsole: string[] = [], failedResources: string[] = []
    page.on('console', message => { if (message.type() === 'error') startupConsole.push(message.text()) })
    page.on('requestfailed', request => failedResources.push(`${request.url()}: ${request.failure()?.errorText}`))
    await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setContentSize(1440, 900); win.show(); win.focus() })
    try {
      // Shell loading and engine readiness fail differently; capture a blank renderer promptly.
      await expect(page.locator('.status-bar')).toBeVisible({ timeout: 10_000 })
      await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
    } catch (error) {
      const diagnostic = { url: page.url(), errors, startupConsole, failedResources,
        page: await page.evaluate(() => ({ title: document.title, body: document.body?.innerText,
          html: document.body?.innerHTML.slice(0, 4000), bridge: typeof window.aether, scripts: [...document.scripts].map(script => script.src) })) }
      const diagnosticPath = info.outputPath('startup-diagnostic.json')
      writeFileSync(diagnosticPath, JSON.stringify(diagnostic, null, 2))
      await info.attach('startup-diagnostic', { path: diagnosticPath, contentType: 'application/json' })
      const screenshot = info.outputPath('startup-failure.png')
      await page.screenshot({ path: screenshot }); await info.attach('startup-failure', { path: screenshot, contentType: 'image/png' })
      throw error
    }
  })
  test.beforeEach(async () => { await setWindow(1440); await seed() })
  test.afterEach(async ({}, info) => {
    if (page && !page.isClosed()) {
      if (await home().count()) {
        const layoutPath = info.outputPath('home-layout.json')
        writeFileSync(layoutPath, JSON.stringify(await home().evaluate(element => ({
          home: element.getBoundingClientRect().toJSON(), scrollTop: element.scrollTop,
          scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
          overflowY: getComputedStyle(element).overflowY, paddingTop: getComputedStyle(element).paddingTop
        })), null, 2))
        await info.attach('home-layout', { path: layoutPath, contentType: 'application/json' })
      }
      const path = info.outputPath('work-home.png'); await page.screenshot({ path }); await info.attach('work-home', { path, contentType: 'image/png' })
    }
    await info.attach('home-fixture-requests', { body: JSON.stringify({ errors, forbidden, chats, chatWorkspaces, bindingEvents, directoryReads, streamRequests, uploads: uploads.map(file => ({ ...file, bytes: file.bytes.toString('utf8') })) }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([]); expect(forbidden).toEqual([])
  })
  test.afterAll(async () => {
    try { await app?.close() } finally {
      closeLiveStreams(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtureRoot || !basename(target).startsWith('work-home-profile-')) throw new Error('Unsafe home fixture cleanup')
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('移除运行列表专项：侧栏保留运行状态和会话切换', async () => {
    const noRunList = async (): Promise<void> => {
      await expect(page.locator('[class*="work-run-list"]')).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^查看运行列表/ })).toHaveCount(0)
      await expect(page.getByRole('dialog', { name: '运行列表', exact: true })).toHaveCount(0)
    }
    const returnHome = async (): Promise<void> => {
      await page.locator('.work-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
      await expect(home()).toBeVisible()
      expect((await savedHome()).activeTaskId).toBeNull()
      await noRunList()
    }
    const expectOpened = async (task: SessionTask): Promise<void> => {
      await expect.poll(async () => (await savedHome()).activeTaskId).toBe(task.id)
      await expect(page.locator('.work-task-heading h1')).toHaveText(task.title)
      await expect(page.locator('.work-conversation')).toContainText(`HOME_OPENED:${task.id}`)
      await noRunList()
    }
    await noRunList()
    await expect(sidebarTask(tasks[0].id).getByRole('img', { name: '运行中', exact: true })).toBeVisible()
    await expect(sidebarTask(tasks[1].id).getByRole('img', { name: '待处理', exact: true })).toBeVisible()
    await expect(page.locator('.work-navigation .work-count')).toHaveText('1')
    await expect(page.locator('.work-navigation .work-count')).toHaveAttribute('aria-label', '1 个任务等待处理')

    await sidebarTask(tasks[0].id).locator('.work-sidebar__task').click()
    await expectOpened(tasks[0])
    await expect.poll(() => liveStreams.get(tasks[0].id)?.size ?? 0).toBeGreaterThan(0)
    await returnHome()
    await sidebarTask(tasks[1].id).locator('.work-sidebar__task').click()
    await expectOpened(tasks[1])
    await returnHome()

    // The removed switcher must not have owned polling for the remaining task surfaces.
    const running = latest(tasks[0].id)!, finishedAt = Date.now()
    runs.set(tasks[0].id, [{ ...running, status: 'succeeded', version: running.version + 1, updatedAt: finishedAt, finishedAt }])
    await expect.poll(async () => (await savedHome()).tasks.find(task => task.id === tasks[0].id)?.status).toBe('done')
    await expect(sidebarTask(tasks[0].id)).toBeVisible()
    await expect(sidebarTask(tasks[0].id).getByRole('img', { name: '运行中', exact: true })).toHaveCount(0)
    await expect(sidebarTask(tasks[1].id).getByRole('img', { name: '待处理', exact: true })).toBeVisible()
    await noRunList()
    expect(chats).toHaveLength(0)
  })

  test('移除运行列表专项：深浅宽窄首页无重复入口或顶部占位', async ({}, info) => {
    const noRunList = async (): Promise<void> => {
      await expect(page.locator('[class*="work-run-list"]')).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^查看运行列表/ })).toHaveCount(0)
      await expect(page.getByRole('dialog', { name: '运行列表', exact: true })).toHaveCount(0)
    }
    try {
      for (const appearance of ['light', 'dark'] as const) {
        await setWindow(1440); await setAppearance(appearance)
        for (const width of [1440, 540]) {
          await setWindow(width, width === 540 ? 650 : 900)
          await home().evaluate(element => { element.scrollTop = 0 })
          await page.mouse.move(5, 5); await settleLayout()
          await noRunList()
          await expect(composer()).toBeVisible()
          await expect(home().getByRole('region', { name: '最近任务', exact: true })).toHaveCount(0)
          const geometry = await home().evaluate(element => {
            const main = element.closest('.work-main')!, mainBounds = main.getBoundingClientRect(), bounds = element.getBoundingClientRect()
            // Homepage breathing room belongs inside its scroll content, not an orphaned header row.
            return { firstChildIsHome: main.firstElementChild === element, topGap: bounds.top - mainBounds.top,
              leftGap: bounds.left - mainBounds.left, rightGap: mainBounds.right - bounds.right,
              overflow: element.scrollWidth - element.clientWidth }
          })
          expect(geometry.firstChildIsHome).toBe(true)
          expect(Math.abs(geometry.topGap)).toBeLessThanOrEqual(1)
          expect(Math.abs(geometry.leftGap)).toBeLessThanOrEqual(1)
          expect(Math.abs(geometry.rightGap)).toBeLessThanOrEqual(1)
          expect(geometry.overflow).toBe(0)
          const screenshot = info.outputPath(`remove-run-list-${appearance}-${width}.png`)
          await page.screenshot({ path: screenshot, animations: 'disabled' })
          await info.attach(`移除重复入口-${appearance}-${width}`, { path: screenshot, contentType: 'image/png' })
        }
      }
      // The compact navigation drawer remains the session entry point on a narrow window.
      const sidebar = page.locator('.work-sidebar')
      await sidebar.getByRole('button', { name: '展开 应用导航', exact: true }).click()
      const waiting = sidebar.locator(`.work-sidebar__task-row[data-task-id="${tasks[1].id}"]`)
      await expect(waiting.getByRole('img', { name: '待处理', exact: true })).toBeVisible()
      await waiting.locator('.work-sidebar__task').click()
      await expect(page.locator('.work-task-heading h1')).toHaveText(tasks[1].title)
      await noRunList()
      await sidebar.getByRole('button', { name: '新任务', exact: true }).click()
      await expect(home()).toBeVisible(); await noRunList()
      expect((await savedHome()).activeTaskId).toBeNull()
      expect(chats).toHaveLength(0)
    } finally {
      await page.keyboard.press('Escape'); await setWindow(1440); await setAppearance('light')
    }
  })

  test('Work 图标：导航语义、跨门户一致性与浅深主题', async ({}, info) => {
    const sidebar = page.getByRole('complementary', { name: '应用导航', exact: true })
    const primaryNavigation = [
      ['工作台', 'dashboard'], ['项目', 'folder-outline'],
    ]
    const moreNavigation = [
      ['Agent', 'account-outline'], ['Skill', 'book-open'], ['MCP', 'plug'],
      ['插件', 'puzzle'], ['自动化', 'clock-outline'], ['引擎监控', 'engine'], ['设置', 'settings'],
    ]
    await expect(sidebar.locator('.work-navigation > button')).toHaveCount(primaryNavigation.length)
    for (const [label, icon] of primaryNavigation) {
      const glyph = sidebar.locator('.work-navigation').getByTitle(label, { exact: true }).locator('svg[data-icon]')
      await expect(glyph).toHaveAttribute('data-icon', icon)
      await expect(glyph).toHaveAttribute('width', '18'); await expect(glyph).toHaveAttribute('height', '18')
    }
    // 7 项能力与系统入口收纳在底部「更多」上滑卡片中。
    const moreTrigger = sidebar.locator('.work-sidebar__bottom').getByRole('button', { name: '更多', exact: true })
    const moreGlyph = moreTrigger.locator('svg[data-icon="panels"]')
    await expect(moreGlyph).toHaveAttribute('width', '18'); await expect(moreGlyph).toHaveAttribute('height', '18')
    await expect(sidebar.getByRole('button', { name: '新任务', exact: true }).locator('svg[data-icon="plus"]')).toHaveAttribute('width', '16')
    for (const appearance of ['light', 'dark'] as const) {
      await setAppearance(appearance)
      await expectOutlineIcons(sidebar, 5)
      await expectOutlineIcons(home(), 6)
      const moreCard = await openSidebarMoreCard(sidebar)
      for (const [label, icon] of moreNavigation) {
        const glyph = moreCard.getByRole('button', { name: label, exact: true }).locator('svg[data-icon]')
        await expect(glyph).toHaveAttribute('data-icon', icon)
        await expect(glyph).toHaveAttribute('width', '16'); await expect(glyph).toHaveAttribute('height', '16')
      }
      await expectOutlineIcons(moreCard, 7)
      await settleLayout()
      const screenshot = info.outputPath(`work-icons-navigation-${appearance}.png`)
      await sidebar.screenshot({ path: screenshot, animations: 'disabled' })
      await info.attach(`work-icons-navigation-${appearance}`, { path: screenshot, contentType: 'image/png' })
      await page.screenshot({ path: info.outputPath(`work-icons-surface-${appearance}.png`), animations: 'disabled' })
      await page.keyboard.press('Escape'); await expect(moreCard).toHaveCount(0)
      await home().locator('.work-composer-workspace__trigger').click()
      const picker = page.getByRole('dialog', { name: '选择工作区', exact: true })
      await expect(picker).toBeVisible(); await settleLayout()
      expect(await picker.evaluate(element => element.closest('.work-view') === null)).toBe(true)
      await expectOutlineIcons(picker)
      const portalScreenshot = info.outputPath(`work-icons-portal-${appearance}.png`)
      await picker.screenshot({ path: portalScreenshot, animations: 'disabled' })
      await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0)
      const reopenedCard = await openSidebarMoreCard(sidebar)
      await reopenedCard.getByRole('button', { name: '设置', exact: true }).click()
      await expect(reopenedCard).toHaveCount(0)
      const settings = page.getByRole('dialog', { name: '设置', exact: true })
      await expect(settings).toBeVisible(); await settleLayout()
      expect(await settings.evaluate(element => element.closest('.work-view') === null)).toBe(true)
      await expectOutlineIcons(settings, 8)
      await settings.getByRole('button', { name: '关闭', exact: true }).click(); await expect(settings).toHaveCount(0)
      await expect(page.locator('.modal-overlay')).toHaveCount(0)
      await settleLayout()
    }
    await setAppearance('light')
    await expect(home()).toBeVisible(); await expectOutlineIcons(sidebar, 5)
  })

  test('Work 图标：全目录路径边界与浅深色图谱', async ({}, info) => {
    const entries = Object.entries(OUTLINE_ICON_PATHS)
    expect(entries.length).toBeGreaterThan(80)
    expect(entries.some(([name]) => name === 'vscode')).toBe(false)
    await setWindow(1440, 1200)
    try {
      for (const appearance of ['light', 'dark'] as const) {
        await setAppearance(appearance)
        await page.evaluate(entries => {
          const sheet = document.createElement('div')
          sheet.id = 'work-icon-contact-sheet'
          sheet.style.cssText = 'position:fixed;left:24px;top:24px;width:calc(100vw - 48px);z-index:2147483647;box-sizing:border-box;padding:24px;display:grid;grid-template-columns:repeat(10,minmax(0,1fr));gap:16px 8px;background:var(--bg-panel);color:var(--fg);font-family:var(--font-ui);border:1px solid var(--border);border-radius:12px'
          for (const [name, geometry] of entries) {
            const tile = document.createElement('div')
            tile.style.cssText = 'display:flex;min-width:0;min-height:64px;align-items:center;justify-content:flex-start;flex-direction:column;gap:8px;text-align:center'
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
            svg.setAttribute('width', '24'); svg.setAttribute('height', '24'); svg.setAttribute('viewBox', '0 0 24 24')
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
            path.setAttribute('d', geometry); path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor')
            path.setAttribute('stroke-width', '1.5'); path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round')
            path.dataset.icon = name; svg.appendChild(path)
            const label = document.createElement('span')
            label.style.cssText = 'font-size:11px;line-height:14px;overflow-wrap:anywhere'
            label.textContent = name; tile.append(svg, label); sheet.appendChild(tile)
          }
          document.body.appendChild(sheet)
        }, entries)
        const sheet = page.locator('#work-icon-contact-sheet')
        try {
          const geometry = await sheet.locator('path').evaluateAll(paths => paths.map(path => {
            const svgPath = path as SVGPathElement, box = svgPath.getBBox()
            return { name: path.getAttribute('data-icon'), length: svgPath.getTotalLength(), x: box.x, y: box.y, right: box.x + box.width, bottom: box.y + box.height }
          }))
          expect(geometry).toHaveLength(entries.length)
          for (const glyph of geometry) {
            expect(glyph.length, `${glyph.name} must draw a non-empty SVG path`).toBeGreaterThan(0)
            expect(glyph.x, `${glyph.name} left edge`).toBeGreaterThanOrEqual(-0.1)
            expect(glyph.y, `${glyph.name} top edge`).toBeGreaterThanOrEqual(-0.1)
            expect(glyph.right, `${glyph.name} right edge`).toBeLessThanOrEqual(24.1)
            expect(glyph.bottom, `${glyph.name} bottom edge`).toBeLessThanOrEqual(24.1)
          }
          const screenshot = info.outputPath(`work-icon-catalogue-${appearance}.png`)
          await sheet.screenshot({ path: screenshot, animations: 'disabled' })
          await info.attach(`work-icon-catalogue-${appearance}`, { path: screenshot, contentType: 'image/png' })
        } finally { await sheet.evaluate(element => element.remove()) }
      }
    } finally { await setWindow(1440); await setAppearance('light') }
  })

  test('点击模板替换当前草稿，清空旧引用并保留新模板', async () => {
    const initial = `请保留已有说明 @${attachments[0].path}`
    const mention = { source: 'file' as const, origin: 'attachment' as const, displayText: '附件1', path: attachments[0].path,
      attachmentId: attachments[0].attachmentId, textOffset: '请保留已有说明 '.length }
    await seed({ homeDraft: initial, homeAttachments: attachments, homeMentions: [mention] })
    await expect(composer().locator('.mention-chip--attachment .mention-chip__label')).toHaveText(attachments.map(file => file.name))
    await home().getByRole('button', { name: '开始一个任务', exact: true }).click()
    await expect(composer()).toBeFocused()
    let saved = await savedHome()
    expect(saved.homeDraft).toBe('请帮我完成以下任务，先确认目标和约束，再给出清晰、可执行的结果。\n\n任务目标：\n补充背景：\n期望结果：\n')
    expect(saved.homeDraft).not.toContain(initial)
    expect(saved.homeMentions).toEqual([])
    await home().getByRole('button', { name: '分析资料', exact: true }).click()
    saved = await savedHome()
    expect(saved.homeDraft).toBe('请分析我提供的资料，提取关键数据、变化趋势和需要关注的问题。\n重点关注：')
    expect(saved.homeMentions).toEqual([])
    await home().getByRole('button', { name: '生成一张图片', exact: true }).click()
    saved = await savedHome()
    expect(saved.homeDraft).toBe('请生成一张图片。\n画面主体：\n风格与氛围：\n画幅比例：\n如需参考图，请附上图片：')
    expect(saved.homeMentions).toEqual([])
    expect(chats).toHaveLength(0)
  })

  test('首页不再显示最近任务，仍可从侧栏打开历史会话', async () => {
    await expect(home().getByRole('region', { name: '最近任务', exact: true })).toHaveCount(0)
    await expect(home().getByRole('searchbox', { name: '搜索 Work 任务', exact: true })).toHaveCount(0)
    await expect(composer()).toBeVisible()
    await expect(home().getByRole('group', { name: '任务模板', exact: true }).getByRole('button')).toHaveCount(6)

    const sidebar = page.locator('.work-sidebar')
    await expect(sidebar.getByRole('tab', { name: '最近', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(sidebar.getByRole('tab', { name: '项目', exact: true })).toBeVisible()
    await expect(sidebar.getByRole('tab', { name: '归档', exact: true })).toBeVisible()
    const olderTask = tasks[15]
    const olderRow = sidebarTask(olderTask.id)
    await expect(olderRow).toHaveCount(0)
    await sidebar.getByRole('tabpanel', { name: '最近任务', exact: true }).getByRole('button', { name: '展开显示', exact: true }).click()
    await olderRow.locator('.work-sidebar__task').click()
    await expect(home()).toHaveCount(0)
    await expect.poll(async () => (await savedHome()).activeTaskId).toBe(olderTask.id)
    await expect(conversation()).toContainText(`HOME_OPENED:${olderTask.id}`)
    expect(chats).toHaveLength(0)
  })

  test('开发助手 由引擎提供但默认不选中，显式选择后首轮发送其稳定 ID', async () => {
    await home().getByRole('button', { name: '管理与选择 Agent', exact: true }).click()
    const system = page.getByRole('region', { name: '系统', exact: true })
    await expect(system.getByRole('button', { name: '使用 Agent 开发助手', exact: true })).toBeVisible()
    await expect(system.locator('.is-selected')).toContainText('默认助手')
    await page.getByRole('button', { name: '完成', exact: true }).click()
    await expect(page.getByRole('dialog', { name: '自定义 Agent', exact: true })).toHaveCount(0)
    await composer().fill('使用默认助手开发')
    await composer().press('Enter')
    await expect.poll(() => chats.length).toBe(1)
    expect(chats[0].agentId).toBeUndefined()
    await page.getByRole('button', { name: '新任务', exact: true }).click()
    await home().getByRole('button', { name: '管理与选择 Agent', exact: true }).click()
    await page.getByRole('button', { name: '使用 Agent 开发助手', exact: true }).click()
    await composer().fill('使用开发助手 开发')
    await composer().press('Enter')
    await expect.poll(() => chats.length).toBe(2)
    expect(chats[1].agentId).toBe('builtin:developer')
    const input = conversationComposer()
    await input.fill('整理本项目的管理配置 @Agent 管理')
    const picker = page.locator('.mention-ref-picker:visible')
    const option = picker.locator('[data-toolkit-id="agent-management"]')
    await expect(option).not.toHaveAttribute('aria-disabled', 'true')
    await expect(option).toHaveText(/Agent 管理/)
    await page.keyboard.press('Enter')
    await expect(input.locator('.mention-chip--toolkit')).toHaveCount(1)
    await input.press('Enter')
    await expect.poll(() => chats.length).toBe(3)
    expect(chats[2].agentId).toBe('builtin:developer')
    expect(chats[2].toolkits).toEqual(['agent-management'])
    expect(chats[2].message).toContain('整理本项目的管理配置')
  })

  test('首次启动准备期间停止后不延迟发送，重新发送仍可启动', async () => {
    const history = gate()
    holdInitialRestore = history.promise
    try {
      await composer().fill('首次启动期间停止')
      await home().getByRole('button', { name: '开始任务', exact: true }).click()
      const stop = conversation().getByRole('button', { name: '停止任务', exact: true })
      await expect(stop).toBeVisible()
      await expect(conversationComposer()).toBeEmpty()
      expect(chats).toHaveLength(0)
      await stop.click()
      await expect.poll(async () => (await savedTask())?.status).toBe('stopped')
      await expect(conversationComposer()).toHaveText('首次启动期间停止')
      history.release()
      await expect(conversation().getByRole('textbox', { name: '继续对话', exact: true })).toBeVisible()
      await expect.poll(() => chats.length).toBe(0)
      expect(titleRequests).toHaveLength(0)
      await conversationComposer().fill('停止后重新发送')
      await conversation().getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => chats.length).toBe(1)
      expect(stripOriginalDeliveryGuidance(String(chats[0].message))).toBe('停止后重新发送')
    } finally {
      history.release()
      holdInitialRestore = undefined
    }
  })

  test('实际添加资料后 Enter 只发送一次，资料字节及草稿会话保持一致', async () => {
    const contents = '真实上传资料\r\n需要保留中文、换行和末尾空格。  \r\n'
    const path = join(fixture, '首页上传资料.txt'); writeFileSync(path, contents)
    await expect(home().getByRole('button', { name: '添加附件', exact: true })).toBeEnabled()
    await home().locator('input[type="file"]').setInputFiles(path)
    await expect.poll(() => uploads.length).toBe(1)
    expect(uploads[0].sessionId).toBe(homeId); expect(uploads[0].bytes.equals(Buffer.from(contents))).toBe(true)
    await expect(home().locator('.attach-chip')).toHaveCount(0)
    await expect(composer().locator('.mention-chip--attachment .mention-chip__label')).toHaveText('首页上传资料.txt')
    await composer().focus(); await composer().press('Control+End'); await composer().pressSequentially('请整理这份资料')
    await composer().press('Shift+Enter'); await composer().pressSequentially('保留关键结论')
    const tail = '不发送给标题模型的末尾标记'
    const authored = '请整理这份资料\n保留关键结论。' + '补充背景'.repeat(515) + tail
    await page.keyboard.insertText('。' + '补充背景'.repeat(515) + tail)
    expect(chats).toHaveLength(0); expect(titleRequests).toHaveLength(0)
    const pending = await savedHome()
    const reply = gate(), title = gate()
    holdChatReply = reply.promise; holdTitleResponse = title.promise
    titleResult = '整理资料关键结论'
    try {
      await expect(home().getByRole('button', { name: '开始任务', exact: true })).toBeEnabled()
      await composer().press('Enter')
      await expect.poll(() => titleRequests.length).toBe(1)
      expect(chats).toHaveLength(1)
      expect(chats[0].sessionId).toBe(homeId)
      expect(String(chats[0].message)).toContain(authored)
      expect(chats[0].attachments).toEqual(expect.arrayContaining([expect.objectContaining({ name: uploads[0].path })]))
      expect(titleRequests[0]).toEqual({ model: utilityModelId, systemPrompt: SESSION_TITLE_SYSTEM_PROMPT,
        userPrompt: authored.slice(0, 2000), temperature: 0, maxTokens: 128 })
      expect(histories.get(homeId)?.map(row => row.role)).toEqual(['user'])
      await expect(conversation()).not.toContainText('HOME_SEND_OK')
      await expect(taskHeading().locator('h1')).not.toHaveText(titleResult)
      reply.release()
      await expect(conversation()).toContainText('HOME_SEND_OK')
      await expect.poll(async () => (await savedTask())?.status).toBe('done')
      await expect.poll(async () => (await savedTask())?.sources.map(file => file.path))
        .toEqual(expect.arrayContaining(pending.homeAttachments.map(file => file.path)))
      const before = await savedTask()
      const rename = taskHeading().getByRole('textbox', { name: '任务名称', exact: true })
      await taskAction('重命名任务')
      await rename.fill('尚未提交的手动标题')
      title.release()
      await expect(taskHeading().locator('h1')).toHaveText(titleResult)
      await expect(sidebarTask(homeId)).toContainText(titleResult)
      await expect(rename).toHaveValue('尚未提交的手动标题')
      await rename.press('Escape')
      await expect(rename).toHaveCount(0)
      const state = await savedHome(), created = state.tasks.find(task => task.id === homeId)
      expect(state.activeTaskId).toBe(homeId)
      expect(created).toMatchObject({ title: titleResult, workspacePath: workspaceRoot, updatedAt: before?.updatedAt })
      expect(state.homeDraft).toBe(''); expect(state.homeAttachments).toEqual([])
      await page.reload()
      await expect(taskHeading().locator('h1')).toHaveText(titleResult)
      await expect(conversation()).toContainText('HOME_SEND_OK')
      expect(titleRequests).toHaveLength(1); expect(chats).toHaveLength(1)
    } finally { reply.release(); title.release() }
  })

  test('首页本轮出图参数首发被拒后保留，重试接纳才清空且不带入下一轮', async () => {
    const text = '给竖屏海报画一只猫'
    const aDraft = { image: { connectionId: imageConnectionId, values: { aspectRatio: '9:16', size: '1152x2048' } } }
    const overrides = { version: 1, image: { connectionId: imageConnectionId, aspectRatio: '9:16', size: '1152x2048' } }
    mediaTurnSupported = true
    await page.reload()
    await expect(home()).toBeVisible()
    await home().getByRole('button', { name: '使用的模型', exact: true }).click()
    await page.getByRole('menuitem', { name: /^图像模型 首页出图连接 / }).click()
    await composer().fill(text)
    const field = (label: string): Locator => page.getByLabel(`本轮图像${label}`, { exact: true })
    await field('画幅').fill('9:16')
    await field('像素尺寸').fill('1152x2048')
    rejectChatOnce = true
    await home().getByRole('button', { name: '生成图片', exact: true }).click()
    await expect(page.getByText('HOME_FIRST_MESSAGE_REJECTED', { exact: true }).first()).toBeVisible()
    expect(await savedTask()).toMatchObject({ draft: text, mediaTurnDraft: aDraft })
    expect((await savedHome()).homeMediaTurnDraft).toBeUndefined()
    await expect(conversationComposer()).toHaveText(text)
    await expect(field('像素尺寸')).toHaveValue('1152x2048')
    expect(chats).toHaveLength(1)
    expect(chats[0]).toMatchObject({ sessionId: homeId, message: text, model: imageConnectionId,
      requiredModelKind: 'image', mediaTurnOverrides: overrides })

    const admission = gate()
    holdChatAdmission = admission.promise
    try {
      await conversation().getByRole('button', { name: '生成图片', exact: true }).click()
      await expect.poll(() => chats.length).toBe(2)
      expect(chats[1]).toMatchObject({ sessionId: homeId, message: text, mediaTurnOverrides: overrides })
      expect(runs.has(homeId)).toBe(false)
      expect(await savedTask()).toMatchObject({ draft: text, mediaTurnDraft: aDraft })
      admission.release()
      await expect(conversation()).toContainText('HOME_SEND_OK')
      await expect(conversationComposer()).toBeEmpty()
      await expect(field('像素尺寸')).toHaveValue('')
      await expect(field('像素尺寸')).toHaveAttribute('placeholder', '默认：2560x1536')
      expect((await savedTask())?.mediaTurnDraft).toBeUndefined()
      await conversationComposer().fill('给下一张海报画一只狗')
      await conversation().getByRole('button', { name: '生成图片', exact: true }).click()
      await expect.poll(() => chats.length).toBe(3)
      expect(chats[2]).toMatchObject({ sessionId: homeId, message: '给下一张海报画一只狗', model: imageConnectionId })
      expect(chats[2]).not.toHaveProperty('mediaTurnOverrides')
    } finally { admission.release(); holdChatAdmission = undefined }
  })

  test('上一轮接纳回执不会清除等待期间编辑的出图参数', async () => {
    const text = '先给竖屏海报画一只猫'
    const imageParams = (size: string) => ({ connectionId: imageConnectionId, aspectRatio: '9:16', size })
    const initial = '1152x2048', edited = '1728x3072'
    mediaTurnSupported = true
    await page.reload()
    await expect(home()).toBeVisible()
    await home().getByRole('button', { name: '使用的模型', exact: true }).click()
    await page.getByRole('menuitem', { name: /^图像模型 首页出图连接 / }).click()
    await composer().fill(text)
    const size = page.getByLabel('本轮图像像素尺寸', { exact: true })
    await page.getByLabel('本轮图像画幅', { exact: true }).fill('9:16')
    await size.fill(initial)

    const admission = gate()
    holdChatAdmission = admission.promise
    try {
      await home().getByRole('button', { name: '生成图片', exact: true }).click()
      await expect.poll(() => chats.length).toBe(1)
      expect(chats[0]).toMatchObject({ sessionId: homeId, message: text, mediaTurnOverrides: { version: 1, image: imageParams(initial) } })
      expect(runs.has(homeId)).toBe(false)
      await size.fill(edited)
      await expect.poll(async () => (await savedTask())?.mediaTurnDraft).toEqual({
        image: { connectionId: imageConnectionId, values: { aspectRatio: '9:16', size: edited } }
      })

      admission.release()
      await expect(conversation()).toContainText('HOME_SEND_OK')
      await expect(conversationComposer()).toBeEmpty()
      await expect(size).toHaveValue(edited)
      const followup = '再画一只狗'
      await conversationComposer().fill(followup)
      await conversation().getByRole('button', { name: '生成图片', exact: true }).click()
      await expect.poll(() => chats.length).toBe(2)
      expect(chats[1]).toMatchObject({ sessionId: homeId, message: followup, mediaTurnOverrides: { version: 1, image: imageParams(edited) } })
      await expect(size).toHaveValue('')
      expect((await savedTask())?.mediaTurnDraft).toBeUndefined()
    } finally { admission.release(); holdChatAdmission = undefined }
  })

  test('首页选定的视频、配音和音乐参数只随本轮对话发送', async () => {
    mediaTurnSupported = true
    await page.reload()
    await expect(home()).toBeVisible()
    const media = page.getByRole('group', { name: '本轮媒体参数', exact: true })
    await expect(media).toHaveCount(0)

    const picker = home().getByRole('button', { name: '使用的模型', exact: true })
    for (const name of [/^视频模型 首页视频连接 /, /^音频模型 · 配音 首页配音连接 /, /^音频模型 · 音乐 首页音乐连接 /]) {
      await picker.click()
      await page.getByRole('menuitem', { name }).click()
    }
    const field = (name: string): Locator => media.getByLabel(`本轮${name}`, { exact: true })
    const resolution = mediaMoreDialog('视频').getByLabel('本轮视频清晰度', { exact: true })
    const format = mediaMoreDialog('音乐').getByLabel('本轮音乐输出格式', { exact: true })
    const voice = field('配音音色 ID')
    await expect(field('视频时长')).toHaveAttribute('placeholder', '默认：8s')
    await expect(field('音乐时长')).toHaveAttribute('placeholder', '默认：30s')
    await field('视频画幅').fill('9：16')
    await mediaMore('视频').click()
    await resolution.fill('720p')
    await closeMediaMore('视频')
    await voice.fill('alternate-voice')
    await mediaMore('配音').click()
    await mediaMoreDialog('配音').getByLabel('本轮配音语速', { exact: true }).fill('1.25')
    await closeMediaMore('配音')
    await mediaMore('音乐').click()
    await format.fill('wav')
    await closeMediaMore('音乐')

    const routes = { videoGenerationModelRef: videoConnectionId, audioTtsModelRef: voiceConnectionId, audioMusicModelRef: musicConnectionId }
    const first = '做一段竖屏短片，配上旁白和音乐'
    await composer().fill(first)
    await composer().press('Enter')
    await expect.poll(() => chats.length).toBe(1)
    expect(chats[0]).toMatchObject({ sessionId: homeId, model: modelId, ...routes })
    expect(stripOriginalDeliveryGuidance(String(chats[0].message))).toBe(first)
    expect(chats[0]).not.toHaveProperty('requiredModelKind')
    expect(chats[0].mediaTurnOverrides).toEqual({
      version: 1,
      video: { connectionId: videoConnectionId, aspectRatio: '9:16', resolution: '720p' },
      audioTts: { connectionId: voiceConnectionId, voiceId: 'alternate-voice', speed: 1.25 },
      audioMusic: { connectionId: musicConnectionId, outputFormat: 'wav' }
    })
    await expect(conversation()).toContainText('HOME_SEND_OK')
    await expect(conversationComposer()).toBeEmpty()
    await mediaMore('视频').click()
    await expect(resolution).toHaveValue('')
    await closeMediaMore('视频')
    await expect(voice).toHaveAttribute('placeholder', '默认：default-voice')
    await mediaMore('音乐').click()
    await expect(format).toHaveAttribute('placeholder', '默认：mp3')
    await closeMediaMore('音乐')
    expect((await savedTask())?.mediaTurnDraft).toBeUndefined()

    const second = '下一轮继续使用这些模型的默认参数'
    await conversationComposer().fill(second)
    await conversationComposer().press('Enter')
    await expect.poll(() => chats.length).toBe(2)
    expect(chats[1]).toMatchObject({ sessionId: homeId, model: modelId, ...routes })
    expect(stripOriginalDeliveryGuidance(String(chats[1].message))).toBe(second)
    expect(chats[1]).not.toHaveProperty('mediaTurnOverrides')
    await expect(conversationComposer()).toBeEmpty()
  })

  test('排队投递使用入队时的视频参数，不清除之后填写的草稿', async () => {
    mediaTurnSupported = true
    await page.reload()
    await expect(home()).toBeVisible()

    const firstReply = gate(), queuedReply = gate()
    holdChatReply = firstReply.promise
    try {
      await composer().fill('先整理短片的分镜')
      await composer().press('Enter')
      await expect.poll(() => latest(homeId)?.status).toBe('running')
      const firstRunId = latest(homeId)!.runId
      await expect(conversationComposer()).toBeEmpty()

      const delivery = conversation().getByRole('button', { name: '发送方式', exact: true })
      await delivery.click()
      await page.getByRole('menuitem', { name: /^排到下一轮(?:\s|$)/ }).click()
      await expect(delivery).toHaveText('排到下一轮')
      await conversation().getByRole('button', { name: '使用的模型', exact: true }).click()
      await page.getByRole('menuitem', { name: /^视频模型 首页视频连接 / }).click()
      const resolution = mediaMoreDialog('视频').getByLabel('本轮视频清晰度', { exact: true })
      const aspect = conversation().getByLabel('本轮视频画幅', { exact: true })
      const queued = '按分镜生成一段预览视频'
      await mediaMore('视频').click()
      await resolution.fill('720p')
      await closeMediaMore('视频')
      await conversationComposer().fill(queued)
      await conversationComposer().press('Enter')

      const queue = conversation().getByRole('region', { name: '下一轮消息队列', exact: true })
      const summary = queue.locator('.work-next-turn__summary')
      await expect(summary).toContainText('1 条待发')
      await expect(summary).toContainText(queued)
      await expect(conversationComposer()).toBeEmpty()
      await mediaMore('视频').click()
      await expect(resolution).toHaveValue('')
      await closeMediaMore('视频')
      expect(chats).toHaveLength(1)
      await summary.click()

      const unsent = '下一条草稿准备做竖屏短片'
      await conversationComposer().fill(unsent)
      await aspect.fill('9:16')
      holdChatReply = queuedReply.promise
      firstReply.release()
      await expect.poll(() => chats.length).toBe(2)
      const predecessor = succeededPredecessors.get(firstRunId)
      expect(predecessor).toBeDefined()
      expect(chats[1]).toMatchObject({ sessionId: homeId, model: modelId, videoGenerationModelRef: videoConnectionId,
        admission: { predecessor } })
      expect(stripOriginalDeliveryGuidance(String(chats[1].message))).toBe(queued)
      expect(chats[1].mediaTurnOverrides).toEqual({ version: 1, video: { connectionId: videoConnectionId, resolution: '720p' } })
      await expect(queue).toHaveCount(0)
      await expect(delivery).toHaveText('立即补充')
      await expect(conversation().getByRole('group', { name: '本轮媒体参数', exact: true }))
        .toContainText('本轮媒体参数只能用于新一轮')
      await expect(aspect).toHaveCount(0)
      await delivery.click()
      await page.getByRole('menuitem', { name: /^排到下一轮(?:\s|$)/ }).click()
      await expect(aspect).toHaveValue('9:16')

      queuedReply.release()
      await expect(queue).toHaveCount(0)
      await expect(conversation().getByText(queued, { exact: true })).toBeVisible()
      await expect(conversationComposer()).toHaveText(unsent)
      await expect(aspect).toHaveValue('9:16')
      await conversation().getByRole('button', { name: '本轮视频更多参数', exact: true }).click()
      await expect(resolution).toHaveValue('')
      await expect.poll(async () => {
        const task = await savedTask()
        return { draft: task?.draft, mediaTurnDraft: task?.mediaTurnDraft }
      }).toEqual({ draft: unsent, mediaTurnDraft: { video: { connectionId: videoConnectionId, values: { aspectRatio: '9:16' } } } })
      expect(chats).toHaveLength(2)
    } finally { firstReply.release(); queuedReply.release(); holdChatReply = undefined }
  })

  for (const scenario of ['默认合并发出', '参数不兼容时逐条发出', '键盘切换逐条发出']) test(`队列发送模式：${scenario}`, async () => {
    const incompatible = scenario === '参数不兼容时逐条发出'
    const firstReply = gate()
    holdChatReply = firstReply.promise
    try {
      await composer().fill('先整理验收范围')
      await composer().press('Enter')
      await expect.poll(() => latest(homeId)?.status).toBe('running')
      const input = conversationComposer()
      await expect(input).toBeEmpty()
      const delivery = conversation().getByRole('button', { name: '发送方式', exact: true })
      await delivery.click()
      await page.getByRole('menuitem', { name: /^排到下一轮(?:\s|$)/ }).click()
      await expect(delivery).toHaveText('排到下一轮')
      const queue = conversation().getByRole('region', { name: '下一轮消息队列' })
      const summary = queue.locator('.work-next-turn__summary')
      const messages = ['列出验收重点', '补上验收步骤']
      for (const [index, text] of messages.entries()) {
        if (incompatible && index === 1) {
          await conversation().getByRole('button', { name: '使用的模型', exact: true }).click()
          await page.getByRole('menuitem', { name: /work-home-utility/ }).click()
        }
        if ((await delivery.textContent())?.trim() !== '排到下一轮') {
          await delivery.click()
          await page.getByRole('menuitem', { name: /^排到下一轮(?:\s|$)/ }).click()
        }
        await input.fill(text)
        await input.press('Enter')
        await expect(input).toBeEmpty()
      }
      const merge = queue.getByRole('radio', { name: '合并' })
      await expect(merge).toBeChecked()
      await expect(summary).toContainText(incompatible ? '2 条不兼容，将逐条发出' : '2 条将合并发出')
      if (scenario === '键盘切换逐条发出') {
        await expect(merge).toBeEnabled()
        await merge.press('ArrowRight')
        const separate = queue.getByRole('radio', { name: '逐条' })
        await expect(separate).toBeChecked()
        await expect(separate).toBeFocused()
        await expect(summary).toContainText('2 条将逐条发出')
      }
      expect(chats).toHaveLength(1)
      holdChatReply = undefined
      firstReply.release()
      await expect(queue).toHaveCount(0)
      const sent = chats.slice(1).map(chat => stripOriginalDeliveryGuidance(String(chat.message)))
      if (scenario === '默认合并发出') expect(sent).toEqual(['1. 列出验收重点\n\n2. 补上验收步骤'])
      else expect(sent).toEqual(messages)
      if (incompatible) expect(chats.slice(1).map(chat => chat.model)).toEqual([modelId, utilityModelId])
    } finally { firstReply.release(); holdChatReply = undefined }
  })

  test('待发摘要和展开正文保留引用名称，编辑后投递仍保留原始引用', async () => {
    const path = 'notes/queue-preview-note.txt', label = path
    const firstReply = gate()
    referenceFiles.set(workspaceRoot, [path])
    holdChatReply = firstReply.promise
    try {
      await composer().fill('先整理验收范围')
      await composer().press('Enter')
      await expect.poll(() => latest(homeId)?.status).toBe('running')
      const input = conversationComposer()
      await expect(input).toBeEmpty()
      const delivery = conversation().getByRole('button', { name: '发送方式', exact: true })
      await delivery.click()
      await page.getByRole('menuitem', { name: /^排到下一轮(?:\s|$)/ }).click()
      await expect(delivery).toHaveText('排到下一轮')

      await input.fill('请查看 @queue-preview-note')
      const picker = page.getByRole('listbox', { name: '选择引用或工具包' })
      await picker.getByRole('option', { name: /queue-preview-note\.txt/ }).click()
      await expect(input.locator('.mention-chip__label')).toHaveText(label)
      await input.press('Enter')
      const queue = conversation().getByRole('region', { name: '下一轮消息队列', exact: true })
      const summary = queue.locator('.work-next-turn__summary')
      const preview = summary.locator('.work-next-turn__preview')
      await expect(preview).toHaveText(`请查看 ${label}`)
      expect(chats).toHaveLength(1)
      await summary.click()
      const rowText = queue.locator('.work-next-turn__text')
      await expect(rowText).toBeVisible()
      await expect(rowText).toHaveText(`请查看 ${label}`)
      expect((await rowText.getAttribute('title'))?.trimEnd()).toBe(`请查看 ${label}`)

      await queue.getByRole('button', { name: '编辑待发正文', exact: true }).click()
      const editor = queue.getByRole('textbox', { name: '编辑待发消息正文', exact: true })
      await expect(editor.locator('.mention-chip__label')).toHaveText(label)
      await editor.press('Control+End')
      await page.keyboard.insertText(' 请核对最终版')
      await queue.getByRole('button', { name: '保存正文', exact: true }).click()
      const edited = `请查看 ${label} 请核对最终版`
      await expect(preview).toHaveText(edited)
      await expect(rowText).toHaveText(edited)
      expect((await rowText.getAttribute('title'))?.replace(/\s+/g, ' ').trim()).toBe(edited)
      expect(chats).toHaveLength(1)

      holdChatReply = undefined
      firstReply.release()
      await expect.poll(() => chats.length).toBe(2)
      const { body, refs } = parseMentionContent(String(chats[1].message))
      expect(body).toContain('请核对最终版')
      expect(refs.map(ref => [ref.t, ref.p, ref.d])).toEqual([['file', path, label]])
      await expect(queue).toHaveCount(0)
    } finally { firstReply.release(); holdChatReply = undefined }
  })

  test('等待入队确认时改写正文，确认只清空已提交的媒体参数', async () => {
    mediaTurnSupported = true
    await page.reload()
    await expect(home()).toBeVisible()

    const main = app!, queued = '按分镜生成清晰度对比样片', edited = '下一条消息准备核对片尾字幕'
    const firstReply = gate(), initial = '720p'
    const overrides = { version: 1, video: { connectionId: videoConnectionId, resolution: initial } }
    const mediaTurnDraft = { video: { connectionId: videoConnectionId, values: { resolution: initial } } }
    const readDraft = async () => {
      const task = await savedTask()
      return { draft: task?.draft, mediaTurnDraft: task?.mediaTurnDraft }
    }
    holdChatReply = firstReply.promise
    try {
      await composer().fill('先整理短片的素材')
      await composer().press('Enter')
      await expect.poll(() => latest(homeId)?.status).toBe('running')
      await expect(conversationComposer()).toBeEmpty()
      await conversation().getByRole('button', { name: '发送方式', exact: true }).click()
      await page.getByRole('menuitem', { name: /^排到下一轮(?:\s|$)/ }).click()
      await conversation().getByRole('button', { name: '使用的模型', exact: true }).click()
      await page.getByRole('menuitem', { name: /^视频模型 首页视频连接 / }).click()
      const resolution = mediaMoreDialog('视频').getByLabel('本轮视频清晰度', { exact: true })

      await main.evaluate(({ ipcMain }, { channel, taskId, queued }) => {
        const state = globalThis as HomeQueueMain
        const { _invokeHandlers } = ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, HomeQueueHandler> }
        const original = _invokeHandlers.get(channel)
        if (!original || state.__heldHomeQueueAck) throw new Error('Cannot hold the production queue acknowledgement')
        let release = (): void => {}
        const pending = new Promise<void>(resolve => { release = resolve })
        const held: HeldHomeQueueAck = { release, restore: () => {
          release()
          ipcMain.removeHandler(channel)
          ipcMain.handle(channel, original)
          delete state.__heldHomeQueueAck
        } }
        state.__heldHomeQueueAck = held
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, async (event, input: SessionQueueRequest) => {
          const result = await original(event, input)
          const { action } = input
          if (input.taskId !== taskId || action.kind !== 'enqueue' || action.submission.draft.text !== queued) return result
          const entry = result.ok ? result.value.state.entries.find(row => row.id === action.id) : undefined
          held.observed = entry ? { phase: entry.phase, text: entry.envelope.draft.text, mediaTurnOverrides: entry.envelope.mediaTurnOverrides }
            : { error: result.ok ? 'Committed queue entry is missing' : result.message }
          await pending
          return result
        })
      }, { channel: SESSION_QUEUE_IPC.invoke, taskId: homeId, queued })

      await mediaMore('视频').click()
      await resolution.fill(initial)
      await closeMediaMore('视频')
      await conversationComposer().fill(queued)
      await conversationComposer().press('Enter')
      await expect.poll(() => main.evaluate(() => (globalThis as HomeQueueMain).__heldHomeQueueAck?.observed))
        .toEqual({ phase: 'pending', text: queued, mediaTurnOverrides: overrides })
      expect(chats).toHaveLength(1)
      await expect(conversationComposer()).toHaveText(queued)
      await expect(mediaMore('视频')).toBeDisabled()
      await expect.poll(readDraft).toEqual({ draft: queued, mediaTurnDraft })
      await conversationComposer().fill(edited)
      await expect.poll(readDraft).toEqual({ draft: edited, mediaTurnDraft })

      await main.evaluate(() => (globalThis as HomeQueueMain).__heldHomeQueueAck?.release())
      await mediaMore('视频').click()
      await expect(resolution).toBeEditable()
      await expect(resolution).toHaveValue('')
      await closeMediaMore('视频')
      await expect(conversationComposer()).toHaveText(edited)
      await expect.poll(readDraft).toEqual({ draft: edited, mediaTurnDraft: undefined })

      holdChatReply = undefined
      firstReply.release()
      await expect.poll(() => chats.length).toBe(2)
      expect(chats[1]).toMatchObject({ sessionId: homeId, videoGenerationModelRef: videoConnectionId })
      expect(stripOriginalDeliveryGuidance(String(chats[1].message))).toBe(queued)
      expect(chats[1].mediaTurnOverrides).toEqual(overrides)
      await expect(conversation().getByRole('region', { name: '下一轮消息队列', exact: true })).toHaveCount(0)
      await expect(conversationComposer()).toHaveText(edited)
      await expect.poll(readDraft).toEqual({ draft: edited, mediaTurnDraft: undefined })
      expect(chats).toHaveLength(2)
    } finally {
      holdChatReply = undefined
      firstReply.release()
      await main.evaluate(() => (globalThis as HomeQueueMain).__heldHomeQueueAck?.restore())
    }
  })

  test('自动标题：项目首发被拒不命名，重发接纳后生成失败保留本地标题', async () => {
    const text = '请整理项目交付要求。' + '先梳理客户资料和背景。'.repeat(8)
    await seed({ homeDraft: '首页保留的草稿' }, [], [{ ...tasks[4], workspacePath: otherWorkspace }])
    await page.locator('.work-sidebar').getByTitle('项目', { exact: true }).click()
    await page.locator(`.work-project-nav-item[data-project-path=${JSON.stringify(otherWorkspace)}]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '在此项目中新建任务', exact: true }).click()
    await expect(taskHeading().locator('h1')).toHaveText('新任务')
    projectDraftId = (await savedHome()).activeTaskId ?? ''
    expect(projectDraftId).toMatch(/^work-/)
    expect(titleRequests).toHaveLength(0)

    rejectChatOnce = true
    await conversationComposer().fill(text)
    await conversationComposer().press('Enter')
    await expect(page.getByText('HOME_FIRST_MESSAGE_REJECTED', { exact: true }).first()).toBeVisible()
    expect(runs.has(projectDraftId)).toBe(false)
    expect(titleRequests).toHaveLength(0)
    expect(await savedTask(projectDraftId)).toMatchObject({ title: '新任务', draft: text, autoTitle: 'eligible' })

    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
    await conversationComposer().press('Enter')
    await expect(conversation()).toContainText('HOME_SEND_OK')
    await expect.poll(async () => (await savedTask(projectDraftId))?.autoTitle).toBe('settled')
    await expect(taskHeading().locator('h1')).toHaveText(text.slice(0, 52))
    expect(chatWorkspaces).toEqual(Array.from({ length: 2 }, () => ({ sessionId: projectDraftId, root: otherWorkspace })))
    expect(titleRequests.map(request => request.userPrompt)).toEqual([text])
    expect((await savedHome()).homeDraft).toBe('首页保留的草稿')
  })

  test('自动标题：同名手动确认优先，下一轮不会再次请求标题', async () => {
    const text = '核对交付范围与预算说明'
    const title = gate()
    holdTitleResponse = title.promise; titleResult = '不应覆盖手动标题'
    try {
      await composer().fill(text)
      await composer().press('Enter')
      await expect.poll(() => titleRequests.length).toBe(1)
      await expect(conversation()).toContainText('HOME_SEND_OK')
      await expect(taskHeading().locator('h1')).toHaveText(text)
      expect((await savedTask())?.autoTitle).toMatchObject({ runId: expect.any(String) })
      await taskAction('重命名任务')
      const rename = taskHeading().getByRole('textbox', { name: '任务名称', exact: true })
      await expect(rename).toHaveValue(text)
      await rename.press('Enter')
      await expect(rename).toHaveCount(0)
      await expect.poll(async () => (await savedTask())?.autoTitle).toBe('settled')
      title.release()
      const followUp = '再提供一份简明摘要'
      await conversationComposer().fill(followUp)
      await conversationComposer().press('Enter')
      await expect.poll(() => histories.get(homeId)?.filter(row => row.role === 'assistant').length).toBe(2)
      await expect(conversation()).toContainText(followUp)
      await expect(taskHeading().locator('h1')).toHaveText(text)
      expect((await savedTask())?.title).toBe(text)
      expect(titleRequests).toHaveLength(1)
    } finally { title.release() }
  })

  test('自动标题：删除会话后，迟到的标题不会恢复原会话', async () => {
    const title = gate()
    holdTitleResponse = title.promise; titleResult = '已删除会话不能重新出现'
    try {
      await composer().fill('检查已完成的验收事项')
      await composer().press('Enter')
      await expect.poll(() => titleRequests.length).toBe(1)
      await expect(conversation()).toContainText('HOME_SEND_OK')
      await taskAction('删除任务')
      await page.getByRole('dialog', { name: '删除任务', exact: true }).getByRole('button', { name: '删除', exact: true }).click()
      await expect.poll(() => deletedSessions).toEqual([homeId])
      await expect(sidebarTask(homeId)).toHaveCount(0)
      title.release()
      await expect(home()).toBeVisible()
      expect(await savedTask()).toBeUndefined()
      await page.reload()
      await expect(home()).toBeVisible()
      expect(await savedTask()).toBeUndefined()
      expect(titleRequests).toHaveLength(1)
    } finally { title.release() }
  })

  test('自动标题：切换引擎会取消旧请求，两边的会话标题互不影响', async () => {
    const candidate = new EngineCandidateFixture()
    const originalConnection = await page.evaluate(async () => {
      const { preferredPort, remoteBaseUrl, remoteWorkspaceRoot, autoStartEngine } = await window.aether.settings.get()
      return { engineMode: 'remote' as const, preferredPort, remoteBaseUrl, remoteWorkspaceRoot, autoStartEngine }
    })
    const text = '汇总原引擎上的项目验收事项'
    const otherTitle = '另一个引擎上的同 ID 会话'
    const title = gate()
    holdTitleResponse = title.promise; titleResult = '旧引擎生成的标题'
    try {
      await candidate.start()
      await composer().fill(text)
      await composer().press('Enter')
      await expect.poll(() => titleRequests.map(request => request.userPrompt)).toEqual([text])
      await expect(conversation()).toContainText('HOME_SEND_OK')
      const original = await savedTask()
      expect(original).toMatchObject({ title: text, autoTitle: { runId: expect.any(String) } })
      expect(titleResponses).toEqual([])

      const candidateKey = sessionStorageKey('aether.work.state.v1', engineStorageKey({ mode: 'remote', baseUrl: candidate.origin }))
      await page.evaluate(({ key, task }) => {
        localStorage.setItem(key, JSON.stringify({ tasks: [task], activeTaskId: null }))
      }, { key: candidateKey, task: { ...original, title: otherTitle, autoTitle: 'settled', workspacePath: null } })
      const receipt = await page.evaluate(input => window.aether.engine.applyConnection(input), {
        ...originalConnection, remoteBaseUrl: candidate.origin, remoteWorkspaceRoot: ''
      })
      expect(receipt).toMatchObject({ phase: 'ready', baseUrl: candidate.origin, instanceId: 'fixture-engine-b' })
      await expect(sidebarTask(homeId)).toContainText(otherTitle)
      await expect.poll(() => titleResponses).toEqual(['closed'])
      title.release()

      expect((await savedTask())?.title).toBe(text)
      expect((await savedHome(candidateKey)).tasks.find(task => task.id === homeId)?.title).toBe(otherTitle)
      expect(candidate.requests.filter(request => request.path === '/api/v1/utility/chat')).toHaveLength(0)
    } finally {
      title.release()
      try {
        const restored = await page.evaluate(input => window.aether.engine.applyConnection(input), { ...originalConnection, instanceToken: token })
        expect(restored).toMatchObject({ phase: 'ready', baseUrl: originalConnection.remoteBaseUrl })
      } finally { await candidate.close() }
    }
    await expect(sidebarTask(homeId)).toContainText(text)
    expect(titleRequests).toHaveLength(1)
  })

  test('打开或刷新工作台不读通用工作区，输入 @ 只列当前会话的文件', async () => {
    const genericId = () => page.evaluate(key => localStorage.getItem(key), genericSessionStorageKey)
    await expect.poll(genericId).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i)
    const generic = await genericId()
    await page.reload(); await expect(home()).toBeVisible(); await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
    await expect.poll(genericId).toBe(generic)
    const list = page.getByRole('listbox', { name: '选择引用或工具包' })
    referenceFiles.set(workspaceRoot, ['notes/only-work.txt', 'node_modules/package/must-skip.txt'])
    referenceFiles.set(legacyWorkspace, ['notes/only-legacy.txt'])
    await composer().focus(); await page.keyboard.insertText('@only-')
    const item = list.getByRole('option', { name: /only-work\.txt/ })
    await expect(item).toBeVisible()
    await expect(list.getByRole('option', { name: /only-legacy\.txt/ })).toHaveCount(0)
    await page.keyboard.insertText('work'); await expect(item).toBeVisible()
    await item.click(); await expect(composer().locator('[data-mention-key]')).toContainText('only-work.txt')
    expect(directoryReads.filter(event => event.sessionId === homeId && event.path === 'notes')).toHaveLength(1)
    expect(directoryReads.some(event => event.sessionId === generic || event.path.includes('node_modules'))).toBe(false)
    expect(bindingEvents).toEqual([])
  })

  test('卡片外的工作区菜单隔离来源，切换和清除保留草稿并使用正确目录发送', async ({}, info) => {
    const initial = '请保留这份工作目标，再到选定目录整理资料。'
    const history = [otherWorkspace, workspaceRoot, ...Array.from({ length: 5 }, (_, index) => `/remote/home-ui/history-${index}`)]
      .map((path, index) => ({ path, updatedAt: now + 10_000 - index }))
    await seed({ homeDraft: initial }, history)
    const trigger = home().locator('.work-composer-workspace__trigger')
    const picker = page.getByRole('dialog', { name: '选择工作区', exact: true })
    const choose = (path: string): Locator => picker.getByRole('button', { name: `使用工作区：${path}`, exact: true })
    await expect(home().locator('.input-composer .work-composer-workspace')).toHaveCount(0)
    await expect(trigger).toHaveAttribute('aria-label', `当前工作区：${workspaceRoot}`)
    await composer().press('Control+End'); await composer().press('Shift+Enter'); await composer().pressSequentially('保留补充说明')
    const draft = `${initial}\n保留补充说明`
    await expect(composer()).toHaveText(draft)
    await trigger.focus(); await trigger.press('Enter'); await expect(picker).toBeVisible()
    await expect(choose(workspaceRoot)).toHaveAttribute('aria-pressed', 'true')
    await expect(choose(otherWorkspace)).toContainText(otherWorkspace)
    await expect(picker.getByRole('button', { name: `使用工作区：${foreignWorkspace}`, exact: true })).toHaveCount(0)
    await expect(choose(legacyWorkspace)).toHaveCount(0)
    const search = picker.getByRole('searchbox', { name: '搜索工作区', exact: true })
    await expect(search).toBeFocused()
    await search.fill('客户研究项目'); await expect(choose(otherWorkspace)).toBeVisible(); await expect(choose(workspaceRoot)).toHaveCount(0)
    await search.fill(''); await settleLayout()
    const menuPath = info.outputPath('home-workspace-menu.png')
    await page.screenshot({ path: menuPath }); await info.attach('home-workspace-menu', { path: menuPath, contentType: 'image/png' })
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0); await expect(trigger).toBeFocused()
    await setWindow(540, 600); await settleLayout()
    await trigger.press('Enter'); await expect(search).toBeFocused()
    await picker.getByRole('button', { name: '输入工作区路径…', exact: true }).click()
    const pathInput = picker.getByRole('textbox', { name: '远端工作区路径', exact: true })
    await expect(pathInput).toBeFocused(); await pathInput.fill(otherWorkspace)
    const applyPath = picker.getByRole('button', { name: '使用此工作区', exact: true })
    await applyPath.scrollIntoViewIfNeeded(); await expect(applyPath).toBeInViewport()
    const pickerFits = await picker.evaluate(element => { const rect = element.getBoundingClientRect(); return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight })
    expect(pickerFits).toBe(true); await settleLayout()
    const smallMenuPath = info.outputPath('home-workspace-small.png')
    await page.screenshot({ path: smallMenuPath }); await info.attach('home-workspace-small', { path: smallMenuPath, contentType: 'image/png' })
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0); await expect(trigger).toBeFocused()
    await setWindow(1440); await settleLayout()
    await trigger.press('Enter'); await expect(search).toBeFocused()
    await choose(otherWorkspace).click(); await expect(picker).toHaveCount(0)
    await expect.poll(() => bindings.get(homeId)).toBe(otherWorkspace)
    let saved = await savedHome()
    expect(saved.homeWorkspacePath).toBe(otherWorkspace); expect(saved.homeDraft).toBe(draft); expect(saved.homeSessionId).toBe(homeId)
    expect(saved.homeAttachments).toEqual([]); expect(saved.homeMentions).toEqual([])
    await page.reload(); await expect(trigger).toHaveAttribute('aria-label', `当前工作区：${otherWorkspace}`)
    await trigger.click(); await expect(choose(otherWorkspace)).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0)
    await home().getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true }).click()
    await expect.poll(async () => (await savedHome()).homeSessionId).not.toBe(homeId)
    saved = await savedHome()
    const scratchId = saved.homeSessionId!
    expect(isHomeSession(scratchId)).toBe(true)
    expect(saved.homeWorkspacePath).toBeNull(); expect(saved.homeDraft).toBe(draft)
    expect(bindings.get(homeId)).toBe(otherWorkspace); expect(bindings.has(scratchId)).toBe(false)
    await trigger.click(); await expect(picker.getByRole('button', { name: '使用默认工作区', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await choose(otherWorkspace).click(); await expect(picker).toHaveCount(0)
    await expect.poll(() => bindings.get(scratchId)).toBe(otherWorkspace)
    saved = await savedHome()
    expect(saved.homeDraft).toBe(draft); expect(saved.homeSessionId).toBe(scratchId)
    expect(bindingEvents).toEqual([{ sessionId: homeId, workspaceRoot: otherWorkspace }, { sessionId: scratchId, workspaceRoot: otherWorkspace }])
    const storedHistory = await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '[]') as WorkspaceHistoryEntry[], workspaceHistoryKey)
    expect(storedHistory[0].path).toBe(otherWorkspace); expect(storedHistory.some(entry => entry.path === foreignWorkspace)).toBe(false)

    const contents = '切换工作区后上传的真实资料。\r\n', path = join(fixture, '选定目录资料.txt')
    writeFileSync(path, contents); await home().locator('input[type="file"]').setInputFiles(path)
    await expect.poll(() => uploads.length).toBe(1)
    expect(uploads[0]).toMatchObject({ sessionId: scratchId, root: otherWorkspace }); expect(uploads[0].bytes.equals(Buffer.from(contents))).toBe(true)
    expect(bindings.get(scratchId)).toBe(otherWorkspace)
    await expect(home().getByRole('button', { name: '开始任务', exact: true })).toBeEnabled()
    await composer().press('Enter'); await expect.poll(() => chats.length).toBe(1)
    expect(chats[0].sessionId).toBe(scratchId)
    // New remote Work runs send no client roots; their prior explicit bind is authoritative.
    expect(chats[0].workspacePaths).toEqual([])
    expect(chatWorkspaces).toEqual([{ sessionId: scratchId, root: otherWorkspace }])
    expect(latest(scratchId)?.workspacePaths).toEqual([otherWorkspace])
    expect(String(chats[0].message)).toContain(draft)
    await expect(page.locator('.work-conversation')).toContainText('HOME_SEND_OK')
    saved = await savedHome()
    expect(saved.tasks.find(task => task.id === scratchId)?.workspacePath).toBe(otherWorkspace)
    expect(saved.tasks.filter(task => task.id !== scratchId).every(task => task.workspacePath === workspaceRoot)).toBe(true)
    const startedTrigger = page.locator('.work-conversation .work-composer-workspace__trigger')
    await expect(startedTrigger).toHaveAttribute('aria-label', `当前工作区：${otherWorkspace}`)
    const bindingCount = bindingEvents.length
    await startedTrigger.click()
    const readonly = page.getByRole('dialog', { name: '当前工作区', exact: true })
    await expect(readonly).toContainText(otherWorkspace)
    await expect(readonly.getByRole('button', { name: /^使用工作区：/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape'); await expect(readonly).toHaveCount(0)
    expect(bindingEvents).toHaveLength(bindingCount)
    expect(bindings.get(homeId)).toBe(otherWorkspace); expect(latest(homeId)).toBeUndefined()
  })

  test('有资料和引用的草稿锁定工作区，菜单查看不改变附件、引用或会话', async ({}, info) => {
    const draft = `请保留已有说明 @${attachments[0].path}`
    const mention = { source: 'file' as const, origin: 'attachment' as const, displayText: '附件1', path: attachments[0].path,
      attachmentId: attachments[0].attachmentId, textOffset: '请保留已有说明 '.length }
    await seed({ homeDraft: draft, homeAttachments: [attachments[0]], homeSources: [attachments[1]], homeMentions: [mention] },
      [{ path: otherWorkspace, updatedAt: now + 10_000 }])
    await expect(composer().locator('[data-mention-key]')).toHaveCount(1)
    await home().locator('.work-composer-workspace__trigger').click()
    const picker = page.getByRole('dialog', { name: '选择工作区', exact: true })
    await expect(picker).toContainText('移除草稿中的附件或文件引用后可切换')
    await expect(picker.getByRole('button', { name: `使用工作区：${otherWorkspace}`, exact: true })).toBeDisabled()
    await expect(picker.getByRole('button', { name: '使用默认工作区', exact: true })).toBeDisabled()
    await expect(home().getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true })).toBeDisabled()
    await settleLayout()
    const lockedPath = info.outputPath('home-workspace-locked.png')
    await page.screenshot({ path: lockedPath }); await info.attach('home-workspace-locked', { path: lockedPath, contentType: 'image/png' })
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0)
    await page.reload(); await expect(composer().locator('[data-mention-key]')).toHaveCount(1)
    const saved = await savedHome()
    expect(saved.homeWorkspacePath).toBe(workspaceRoot); expect(saved.homeDraft).toBe(draft); expect(saved.homeSessionId).toBe(homeId)
    expect(saved.homeAttachments).toEqual([{ ...attachments[0], inlineReference: true }]); expect(saved.homeSources).toEqual([attachments[1]])
    expect(saved.homeMentions).toEqual([{ ...mention, displayText: attachments[0].name }])
    expect(bindingEvents.filter(event => event.sessionId === homeId)).toEqual([]); expect(chats).toEqual([])
  })

  test('保留旧版全局目录时清除工作区创建独立沙箱，上传和发送不沿用旧绑定', async () => {
    const draft = '清除目录后请在独立工作区执行这个新任务。'
    await seed({ homeDraft: draft }, [{ path: otherWorkspace, updatedAt: now + 10_000 }])
    const trigger = home().locator('.work-composer-workspace__trigger')
    await trigger.click()
    const picker = page.getByRole('dialog', { name: '选择工作区', exact: true })
    await picker.getByRole('button', { name: `使用工作区：${otherWorkspace}`, exact: true }).click()
    await expect.poll(() => bindings.get(homeId)).toBe(otherWorkspace)
    const bindingCount = bindingEvents.length
    await home().getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true }).click()
    await expect.poll(async () => (await savedHome()).homeSessionId).not.toBe(homeId)
    const saved = await savedHome(), scratchId = saved.homeSessionId!
    expect(scratchId).toMatch(/^work-home-[a-f\d-]{36}$/i)
    expect(saved.homeWorkspacePath).toBeNull(); expect(saved.homeDraft).toBe(draft)
    expect(saved.homeAttachments).toEqual([]); expect(saved.homeMentions).toEqual([])
    expect(bindings.get(homeId)).toBe(otherWorkspace); expect(bindings.has(scratchId)).toBe(false)
    expect(bindingEvents).toHaveLength(bindingCount)
    await expect(trigger).toHaveAttribute('aria-label', '当前工作区：默认工作区')
    await trigger.click(); await expect(picker.getByRole('button', { name: '使用默认工作区', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0)
    const bytes = Buffer.from('独立工作区的附件内容\r\n')
    await home().locator('input[type="file"]').setInputFiles({ name: '独立工作区附件.txt', mimeType: 'text/plain', buffer: bytes })
    await expect.poll(() => uploads.length).toBe(1)
    expect(uploads[0]).toMatchObject({ sessionId: scratchId, root: `/remote/home-ui/scratch/${scratchId}` })
    expect(uploads[0].bytes.equals(bytes)).toBe(true); expect(bindingEvents).toHaveLength(bindingCount)
    await expect(composer().locator('.mention-chip--attachment .mention-chip__label')).toHaveText('独立工作区附件.txt')
    await expect(home().getByRole('button', { name: '开始任务', exact: true })).toBeEnabled()
    await composer().press('Enter'); await expect.poll(() => chats.length).toBe(1)
    expect(chats[0].sessionId).toBe(scratchId); expect(chats[0].workspacePaths).toEqual([])
    expect(chats[0].attachments).toEqual(expect.arrayContaining([expect.objectContaining({ name: uploads[0].path })]))
    expect(chatWorkspaces).toEqual([{ sessionId: scratchId, root: `/remote/home-ui/scratch/${scratchId}` }])
    await expect(page.locator('.work-conversation')).toContainText('HOME_SEND_OK')
    const started = (await savedHome()).tasks.find(task => task.id === scratchId)
    expect(started?.workspacePath).toBeNull(); expect(bindings.has(scratchId)).toBe(false)
    expect(latest(scratchId)?.workspacePaths).toEqual([`/remote/home-ui/scratch/${scratchId}`])
    await expect(page.locator('.work-conversation .work-composer-workspace__trigger'))
      .toHaveAttribute('aria-label', `当前工作区：/remote/home-ui/scratch/${scratchId}`)
    expect(bindings.get(homeId)).toBe(otherWorkspace)
  })

  test('恢复旧版已上传资料的草稿仍在原绑定内发送并能读取原文件', async () => {
    await seed({ homeDraft: '请继续检查上次上传的资料。', homeWorkspacePath: otherWorkspace })
    const bytes = Buffer.from('保留旧会话的资料与绑定。\r\n')
    await home().locator('input[type="file"]').setInputFiles({ name: '旧草稿资料.txt', mimeType: 'text/plain', buffer: bytes })
    await expect(composer().locator('.mention-chip--attachment .mention-chip__label')).toHaveText('旧草稿资料.txt')
    expect(uploads).toHaveLength(1); expect(uploads[0]).toMatchObject({ sessionId: homeId, root: otherWorkspace })
    // Old clients could upload into an already-bound project while persisting no home selection.
    // Restore that persisted shape without touching the server's original file or binding.
    await page.evaluate(key => {
      window.dispatchEvent(new Event('blur'))
      const stored = JSON.parse(localStorage.getItem(key)!) as SessionState
      localStorage.setItem(key, JSON.stringify({ ...stored, homeWorkspacePath: null }))
    }, storageKey)
    await page.reload(); await expect(composer().locator('.mention-chip--attachment .mention-chip__label')).toHaveText('旧草稿资料.txt')
    expect((await savedHome()).homeWorkspacePath).toBeNull()
    const before = bindingEvents.length
    await expect(home().getByRole('button', { name: '开始任务', exact: true })).toBeEnabled(); await composer().press('Enter')
    await expect(page.locator('.work-conversation')).toContainText('HOME_SEND_OK')
    expect(chats).toHaveLength(1); expect(chats[0]).toMatchObject({ sessionId: homeId, workspacePaths: [] })
    expect(chats[0].attachments).toEqual(expect.arrayContaining([expect.objectContaining({ name: uploads[0].path })]))
    expect(chatWorkspaces).toEqual([{ sessionId: homeId, root: otherWorkspace }]); expect(bindingEvents).toHaveLength(before)
    await expect(page.locator('.work-conversation .work-composer-workspace__trigger')).toHaveAttribute('aria-label', `当前工作区：${otherWorkspace}`)
    const receipt = await page.evaluate(({ sessionId, path }) => window.aether.engine.request<{ content: string; root: string }>({
      method: 'GET', path: '/workspace/file/content', query: { sessionId, path }
    }), { sessionId: homeId, path: uploads[0].path })
    expect(receipt).toMatchObject({ ok: true, data: { root: otherWorkspace, content: bytes.toString('utf8') } })
  })

  test('绑定读取失败时回滚显式目录，独立草稿回滚失败时隔离旧会话', async () => {
    const draft = '工作区请求失败后仍需保留的任务正文。'
    await seed({ homeDraft: draft }, [{ path: otherWorkspace, updatedAt: now + 10_000 }])
    bindingFault = { sessionId: homeId, targetRoot: otherWorkspace, previousRoot: workspaceRoot, rollbackFails: false, stage: 'armed' }
    const trigger = home().locator('.work-composer-workspace__trigger')
    const picker = page.getByRole('dialog', { name: '选择工作区', exact: true })
    await trigger.click(); await picker.getByRole('button', { name: `使用工作区：${otherWorkspace}`, exact: true }).click()
    await expect.poll(() => bindingFault?.stage).toBe('complete')
    await expect(picker.getByRole('alert')).toContainText('未能切换工作区')
    expect(bindings.get(homeId)).toBe(workspaceRoot)
    let saved = await savedHome()
    expect(saved.homeWorkspacePath).toBe(workspaceRoot); expect(saved.homeSessionId).toBe(homeId); expect(saved.homeDraft).toBe(draft)
    expect(bindingEvents.filter(event => event.sessionId === homeId).map(event => event.workspaceRoot)).toEqual([otherWorkspace, workspaceRoot])
    await page.keyboard.press('Escape'); await expect(picker).toHaveCount(0)

    await seed({ homeDraft: draft, homeWorkspacePath: null }, [{ path: otherWorkspace, updatedAt: now + 10_000 }])
    const previousRoot = workspaceFor(homeId)
    bindingFault = { sessionId: homeId, targetRoot: otherWorkspace, previousRoot, rollbackFails: true, stage: 'armed' }
    await trigger.click(); await picker.getByRole('button', { name: `使用工作区：${otherWorkspace}`, exact: true }).click()
    await expect.poll(() => bindingFault?.stage).toBe('complete')
    await expect.poll(async () => (await savedHome()).homeSessionId).not.toBe(homeId)
    saved = await savedHome()
    const safeSessionId = saved.homeSessionId!
    expect(safeSessionId).toMatch(/^work-home-[a-f\d-]{36}$/i)
    expect(saved.homeWorkspacePath).toBeNull(); expect(saved.homeDraft).toBe(draft); expect(saved.homeModelId).toBe(modelId)
    expect(saved.homeAttachments).toEqual([]); expect(saved.homeSources).toEqual([]); expect(saved.homeMentions).toEqual([])
    expect(bindings.get(homeId)).toBe(otherWorkspace); expect(bindings.has(safeSessionId)).toBe(false)
    await expect(home().getByRole('button', { name: '开始任务', exact: true })).toBeEnabled()
    await composer().press('Enter'); await expect.poll(() => chats.length).toBe(1)
    expect(chats[0].sessionId).toBe(safeSessionId); expect(chats[0].workspacePaths).toEqual([])
    expect(stripOriginalDeliveryGuidance(String(chats[0].message))).toBe(draft)
    expect(chatWorkspaces).toEqual([{ sessionId: safeSessionId, root: `/remote/home-ui/scratch/${safeSessionId}` }])
    await expect(page.locator('.work-conversation')).toContainText('HOME_SEND_OK')
    expect(latest(safeSessionId)?.workspacePaths).toEqual([`/remote/home-ui/scratch/${safeSessionId}`])
    expect(bindings.get(homeId)).toBe(otherWorkspace)
  })

  test('从已打开右侧工作区的会话新建并发送后不再自动展开右侧工作区', async () => {
    await seed()
    const sidebar = page.locator('.work-sidebar')
    await sidebar.getByRole('button', { name: /正在整理会议纪要/ }).click()
    await expect(page.locator('.work-conversation')).toContainText('HOME_OPENED:work-home-task-0')
    await page.getByRole('button', { name: '更多工作区', exact: true }).click()
    await page.getByRole('menuitem', { name: '展开工作区', exact: true }).click()
    await expect(page.locator('.work-workspace')).toBeVisible()

    // Returning from Home to an existing task still restores its open workspace panel.
    await sidebar.getByRole('button', { name: '新任务', exact: true }).click()
    await expect(home()).toBeVisible()
    await expect(page.locator('.work-workspace')).toHaveCount(0)
    await sidebar.getByRole('button', { name: /正在整理会议纪要/ }).click()
    await expect(page.locator('.work-workspace')).toBeVisible()

    // Creating a new session from Home must keep the right workspace closed instead of inheriting it.
    await sidebar.getByRole('button', { name: '新任务', exact: true }).click()
    await expect(home()).toBeVisible()
    await composer().fill('新建会话后不应自动打开右侧工作区')
    await composer().press('Enter')
    await expect(page.locator('.work-conversation')).toContainText('HOME_SEND_OK')
    await expect(page.locator('.work-workspace')).toHaveCount(0)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('aether.work.view.v1')!).workspace)).toBe(false)
  })

  test('长内容和多附件在浅深主题及窄窗中保持布局', async ({}, info) => {
    await seed({ homeDraft: '请基于所附资料整理项目介绍，说明关键功能、交付物与后续计划。', homeAttachments: attachments })
    await expect(home().locator('.model-picker')).toContainText(modelName)
    for (const appearance of ['light', 'dark'] as const) {
      await setAppearance(appearance)
      for (const width of [1440, 760, 540]) {
        await setWindow(width)
        await page.mouse.move(5, 5)
        await settleLayout()
        await home().evaluate(element => { element.scrollTop = 0 })
        await expect(composer()).toBeVisible(); await expect(home().locator('.attach-chip')).toHaveCount(0)
        await expect(composer().locator('.mention-chip--attachment .mention-chip__label')).toHaveText(attachments.map(file => file.name))
        await expect(home().locator('.input-composer .work-composer-workspace')).toHaveCount(0)
        const footerGeometry = await home().evaluate(element => {
          const card = element.querySelector('.input-composer')!.getBoundingClientRect()
          const footer = element.querySelector('.input-composer__followup')!.getBoundingClientRect()
          const workspace = element.querySelector('.work-composer-workspace')!.getBoundingClientRect()
          return { footerOutside: footer.top >= card.bottom - 1, workspaceOutside: workspace.top >= card.bottom - 1 }
        })
        expect(footerGeometry).toEqual({ footerOutside: true, workspaceOutside: true })
        const geometry = await home().evaluate(element => {
          const bounds = element.getBoundingClientRect()
          return { overflow: element.scrollWidth - element.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth,
            outside: Array.from(element.querySelectorAll('.work-composer-wrap, .work-templates')).filter(item => {
              const rect = item.getBoundingClientRect(); return rect.left < bounds.left - 1 || rect.right > bounds.right + 1
            }).length }
        })
        expect(geometry).toEqual({ overflow: 0, pageOverflow: 0, outside: 0 })
        const topPath = info.outputPath(`home-${appearance}-${width}.png`)
        await page.screenshot({ path: topPath }); await info.attach(`home-${appearance}-${width}`, { path: topPath, contentType: 'image/png' })
      }
    }
  })
})
