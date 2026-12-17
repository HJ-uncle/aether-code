/** Real Electron + authenticated HTTP/SSE: a root turn's running process and
 * thinking choices must not pin its completed process open. Covers waiting,
 * repeated activity reveal, complete command argv, failed receipts, settled reading, later turns and
 * offscreen completion, persistent conversation thinking visibility and the compact answer
 * footer. Build first; this owns a profile and ephemeral port and
 * must run with workers: 1 because Electron holds a single-instance lock. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const token = 'process-lifecycle-token', modelId = 'process-lifecycle-model', workspaceRoot = '/remote/process-lifecycle'
const prompts = ['核对过程完成后的折叠', '核对失败工具和旧轮次', '核对离开任务期间完成', '核对离页取消活动定位']
const errors: string[] = [], chats: Record<string, unknown>[] = [], history: EngineHistoryRow[] = []
const truncateCalls: Array<{ sessionId: string; messageId: string; removedIds: string[] }> = [], fileReverts: string[] = []
const deleteCalls: Array<{ sessionId: string; turnId: string; at: number }> = []
let rejectDelete = false
let emptySession: { sessionId: string; title: string; lastAt: number; messageCount: number } | undefined
const originalAttachment = { name: 'lifecycle-original.txt', type: 'text/plain', size: 24 }
const roots: RootRun[] = [], projection: ChatSsePayload[] = [], events: Array<{ runId: string; payload: ChatSsePayload }> = []
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
type FooterRect = { x: number; y: number; width: number; height: number; opacity: number }
type FooterGeometry = Record<'row' | 'usage' | 'copy' | 'regenerate' | 'body' | 'composer', FooterRect>
const footerGeometry: Array<{ label: string; frames: FooterGeometry[] }> = []
const thinkingPreferences: Array<{ visible: boolean; chatRequests: number }> = []
let thinkingVisible = false
let current: RootRun | undefined, activeStream: ServerResponse | undefined
let holdInitialOutput: Promise<void> | undefined
let releaseInitialOutput: (() => void) | undefined
let nextRun = 0, mutationRevision = 0
let app: ElectronApplication | undefined, page: Page, fixture = ''
let originalClipboard: { text: string; html: string; rtf: string; imageDataUrl: string } | undefined
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const toolId = (ordinal: number): string => `lifecycle-read-${ordinal}`
const finalText = (ordinal: number): string => `LIFECYCLE_FINAL_${ordinal}：这一轮已完成，最终回复应始终可见。`
const commandScript = `npm test -- ${'--project=running-command-evidence '.repeat(10)}LIFECYCLE_COMMAND_TAIL`
const commandInvocation = `cmd.exe /d /s /c ${JSON.stringify(commandScript)}`
const toolName = (ordinal: number): string => ordinal === 2 ? 'execute_cmd' : 'read_file'
const deferredId = 'lifecycle-deferred-1'
let releaseDeferredResult: (() => void) | undefined

function publish(payload: ChatSsePayload): void {
  if (!current) throw new Error('Missing owned root run')
  projection.push(payload); events.push({ runId: current.runId, payload })
  // Execution persists when its view unsubscribes; a returning client reads the snapshot.
  if (activeStream && !activeStream.destroyed && !activeStream.writableEnded)
    activeStream.write(`id: ${current.runId}:${projection.length}\ndata: ${JSON.stringify(payload)}\n\n`)
}
function updateRun(patch: Partial<RootRun>): RootRun {
  if (!current) throw new Error('Missing owned root run')
  current = { ...current, ...patch, version: current.version + 1, updatedAt: Date.now() }
  roots[roots.findIndex(run => run.runId === current!.runId)] = current
  return current
}
function finishStream(): void {
  activeStream?.end('data: [DONE]\n\n'); activeStream = undefined
}
function archiveAssistant(id: string, fields: Partial<EngineHistoryRow>): void {
  if (!current) throw new Error('Missing owned root run')
  history.push({ id, role: 'assistant', content: '', conversationId: current.turnId, createdAt: Date.now(),
    metadata: { rootRunId: current.runId, turnId: current.turnId }, ...fields })
}
function finishTool(success: boolean): void {
  if (!current) throw new Error('Missing owned root run')
  const id = toolId(current.seq), output = success ? `LIFECYCLE_READ_${current.seq}_OK` : 'LIFECYCLE_FAILED_RECEIPT：fixture command returned exit code 1'
  history.push({ id: `result-${id}`, role: 'tool', toolCallId: id, content: output, success,
    conversationId: current.turnId, createdAt: Date.now(), metadata: { rootRunId: current.runId, turnId: current.turnId, success } })
  publish({ toolEnd: { id, name: toolName(current.seq), output, success, metadata: { exitCode: success ? 0 : 1 }, finishedAt: Date.now() } })
}
function complete(): void {
  if (!current || current.status !== 'running') throw new Error('Only a running root may finish')
  const text = finalText(current.seq), now = Date.now()
  const finalResult = { schemaVersion: 1 as const, sessionId: current.sessionId, turnId: current.turnId,
    runId: current.runId, assistantMessageId: current.assistantMessageId, text, publishedAt: now, items: [] }
  const usage = { promptTokens: 1_400_000, completionTokens: 100_000, totalTokens: 1_500_000, modelId }
  archiveAssistant(current.assistantMessageId, { content: text, usage, modelId, metadata: { rootRunId: current.runId, turnId: current.turnId, finalResult } })
  publish({ content: text }); publish({ usage }); publish({ finalResult })
  publish({ run: updateRun({ status: 'succeeded', finishedAt: now }) }); finishStream()
}
function requestPermission(withDeferred = false): void {
  if (!current || current.status !== 'running') throw new Error('Expected a running root before permission')
  const commandApproval = current.seq === 2, toolCallId = commandApproval ? toolId(current.seq) : 'lifecycle-permission-tool'
  const description = commandApproval ? 'LIFECYCLE_PERMISSION：批准后实际执行这条命令。' : 'LIFECYCLE_PERMISSION：请处理这次测试操作，然后继续核对过程；fixture 不执行命令。'
  publish({ ask_user: { toolCallId, question: description, options: ['approved', 'rejected'] } })
  publish({ permissionRequest: { requestId: toolCallId, toolName: 'execute_command', args: { command: 'fixture-only' }, description } })
  if (withDeferred) {
    archiveAssistant('lifecycle-deferred-call', { toolCall: { id: deferredId, name: 'execute_cmd', args: { command: 'fixture-deferred' } } })
    publish({ toolStart: { id: deferredId, name: 'execute_cmd', args: { command: 'fixture-deferred' } } })
    publish({ toolResult: { toolCallId: deferredId, status: 'waiting', finishedAt: Date.now(),
      metadata: { status: 'waiting', deferred: true, waitingReason: 'batch_waiting' } } })
  }
  publish({ run: updateRun({ status: 'waiting', deferredToolCallIds: withDeferred ? [deferredId] : undefined,
    pending: [{ requestId: 'lifecycle-permission', toolCallId,
      toolName: 'execute_command', kind: 'permission', args: { command: 'fixture-only' }, description, status: 'pending' }] }) })
  finishStream()
}
function finishDeferred(): void {
  history.push({ id: 'lifecycle-deferred-result', role: 'tool', toolCallId: deferredId, content: 'LIFECYCLE_DEFERRED_DONE', success: true,
    conversationId: current!.turnId, metadata: { rootRunId: current!.runId, turnId: current!.turnId, success: true } })
  publish({ toolEnd: { id: deferredId, name: 'execute_cmd', output: 'LIFECYCLE_DEFERRED_DONE', success: true, finishedAt: Date.now() } })
  releaseDeferredResult?.(); releaseDeferredResult = undefined
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, sessionId = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  let raw = ''; for await (const part of request) raw += part.toString()
  const parsed: unknown = raw ? JSON.parse(raw) : {}, input = record(parsed) ? parsed : {}
  if (path.includes('/revert')) {
    fileReverts.push(`${request.method} ${path}`)
    throw new Error('Regeneration must not request any file rollback')
  }
  if (path.startsWith('/api/v1/conversation/turns/') && request.method === 'DELETE') {
    const turnId = decodeURIComponent(path.slice('/api/v1/conversation/turns/'.length))
    deleteCalls.push({ sessionId, turnId, at: Date.now() })
    if (!current || current.sessionId !== sessionId || current.turnId !== turnId || current.status !== 'succeeded' || roots.length !== 1)
      throw new Error('Expected deletion of the only completed turn in the active session')
    if (rejectDelete) {
      response.writeHead(409).end(JSON.stringify({ code: 409, message: 'LIFECYCLE_DELETE_REJECTED' })); return
    }
    emptySession = { sessionId, title: history[0].content, lastAt: current.updatedAt, messageCount: 0 }
    history.length = roots.length = projection.length = 0
    current = undefined; mutationRevision++
    response.end(envelope({ success: true })); return
  }
  if (path === '/api/v1/conversation/truncate' && request.method === 'POST') {
    if (!current || current.sessionId !== input.sessionId || ['running', 'waiting'].includes(current.status)) throw new Error('Invalid truncate ownership or active root')
    const index = history.findIndex(row => row.role === 'user' && row.id === input.messageId)
    if (index < 0) throw new Error('Truncate must use an existing original user message ID')
    const removed = history.splice(index)
    truncateCalls.push({ sessionId: String(input.sessionId), messageId: String(input.messageId), removedIds: removed.flatMap(row => row.id ? [row.id] : []) })
    const removedRuns = new Set(removed.map(row => row.metadata?.rootRunId))
    roots.splice(0, roots.length, ...roots.filter(run => !removedRuns.has(run.runId)))
    current = roots.at(-1); projection.length = 0; mutationRevision++
    response.end(envelope({ success: true })); return
  }
  if (path === '/api/v1/chat/admission/context') {
    const matching = current?.sessionId === sessionId ? { ...current, attemptId: `attempt-${current.runId}` } : null
    response.end(envelope({ protocolVersion: 1, tenantId: 'lifecycle-tenant', sessionId,
      namespace: { id: 'lifecycle-db', generation: 'one' }, transport: {
        toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: matching, predecessor: matching ? { runId: matching.runId, attemptId: matching.attemptId, version: matching.version } : null })); return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    const accepted = admissions.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission,
      sessionId: accepted.run.sessionId, rootRunId: accepted.run.runId, turnId: accepted.run.turnId,
      userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId }, run: accepted.run,
      projection: { rootVersion: accepted.run.version, rootAttemptId: `attempt-${accepted.run.runId}`,
        user: { messageId: accepted.run.userMessageId, state: 'projected' },
        assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    chats.push(input)
    if (activeStream && !activeStream.destroyed && !activeStream.writableEnded) throw new Error('Unexpected overlapping chat stream')
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    activeStream = response
    response.once('close', () => { if (activeStream === response) activeStream = undefined })
    if (record(input.toolResponse)) {
      if (!current || current.status !== 'waiting' || input.sessionId !== current.sessionId || input.runId !== current.runId ||
        input.toolResponse.requestId !== 'lifecycle-permission' || !['approved', 'rejected'].includes(String(input.toolResponse.output))) throw new Error('Unexpected permission response')
      const decision = String(input.toolResponse.output)
      publish({ run: updateRun({ status: 'running', pending: current.pending.map(item => ({ ...item, status: 'answered', output: decision })) }) })
      if (current.seq === 1) {
        if (decision === 'rejected') {
          const metadata = { status: 'cancelled', success: false, notExecuted: true, notExecutedReason: 'sibling_rejected' }
          history.push({ id: 'lifecycle-deferred-result', role: 'tool', toolCallId: deferredId, content: '', success: false,
            conversationId: current.turnId, metadata: { rootRunId: current.runId, turnId: current.turnId, ...metadata } })
          publish({ toolResult: { toolCallId: deferredId, output: '', ...metadata, metadata } })
        } else {
          publish({ toolStart: { id: deferredId, name: 'execute_cmd', args: { command: 'fixture-deferred' } } })
          await new Promise<void>(resolve => { releaseDeferredResult = resolve })
          finishDeferred()
        }
      }
      if (current.seq === 2) {
        publish({ toolStart: { id: toolId(current.seq), name: 'execute_cmd', args: { command: 'cmd.exe', args: ['/d', '/s', '/c', commandScript] } } })
        finishTool(false)
        return
      }
      const resumed = 'LIFECYCLE_RESUMED：已收到选择，原轮次继续执行。'
      archiveAssistant(`resumed-${current.runId}`, { content: resumed }); publish({ content: resumed })
      return
    }
    if (current && ['running', 'waiting'].includes(current.status)) throw new Error('A new root cannot replace active work')
    const ordinal = ++nextRun, now = Date.now(), id = String(input.sessionId)
    current = { schemaVersion: 1, runId: `lifecycle-run-${ordinal}`, sessionId: id, turnId: `lifecycle-turn-${ordinal}`,
      userMessageId: `lifecycle-user-${ordinal}`, assistantMessageId: `lifecycle-assistant-${ordinal}`,
      seq: ordinal, version: 1, status: 'running', modelId, pending: [], workspacePaths: [workspaceRoot], createdAt: now, updatedAt: now, startedAt: now }
    roots.push(current); projection.length = 0
    const user: EngineHistoryRow = { id: current.userMessageId, role: 'user', content: String(input.message), createdAt: now,
      conversationId: current.turnId, metadata: { rootRunId: current.runId, turnId: current.turnId,
        ...(ordinal === 3 ? { attachments: [originalAttachment] } : Array.isArray(input.attachments) ? { attachments: input.attachments } : {}) } }
    history.push(user); publish({ run: current }); publish({ userMessage: user })
    if (holdInitialOutput) {
      await holdInitialOutput
      holdInitialOutput = undefined
      releaseInitialOutput = undefined
    }
    const thinking = `LIFECYCLE_THINKING_${ordinal}：先核对输入，再读取文件并汇总结果。`
    const content = `LIFECYCLE_PROCESS_${ordinal}：正在读取参考资料。`
    const tool = { id: toolId(ordinal), name: toolName(ordinal), args: ordinal === 2
      ? { command: 'cmd.exe', args: ['/d', '/s', '/c', commandScript] }
      : { path: `${workspaceRoot}/input-${ordinal}.txt` } }
    archiveAssistant(`lifecycle-step-${ordinal}`, { reasoningContent: thinking, content, toolCall: tool })
    publish({ thinking }); publish({ content }); publish({ toolStart: tool })
    if (record(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: current })
    return
  }
  if (path === '/api/v1/chat/stream') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (current?.sessionId === sessionId && current.status === 'running') {
      if (activeStream && !activeStream.destroyed && !activeStream.writableEnded) throw new Error('Unexpected duplicate subscription')
      activeStream = response; response.once('close', () => { if (activeStream === response) activeStream = undefined })
    } else response.end('data: [DONE]\n\n')
    return
  }
  const matching = current?.sessionId === sessionId ? current : undefined, rows = matching ? history : []
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows,
      loadedTurnIds: users.map(row => row.id), revision: `lifecycle-${rows.length}-${matching?.version ?? 0}`,
      mutationRevision: `lifecycle-mutation-${mutationRevision}`, backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') {
    response.end(envelope({ text: '[]' })); return
  }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method !== 'GET' && path !== '/api/v1/workspace/bind') throw new Error(`Unexpected fixture mutation ${request.method} ${path}`)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'f'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'lifecycle-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '过程状态测试模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId, source: matching && projection.length ? 'live' : 'persisted',
      eventId: matching && projection.length ? `${matching.runId}:${projection.length}` : null, finished: matching?.status !== 'running',
      projection: matching ? projection : [], history: rows, run: matching, runs: matching ? roots : [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: matching?.status === 'running', finished: matching?.status !== 'running', run: matching,
      lastEventId: matching && projection.length ? `${matching.runId}:${projection.length}` : null }
    : path === '/api/v1/chat/runs' ? { runs: matching ? roots : [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? current ? [{ sessionId: current.sessionId, title: history[0].content, lastAt: current.updatedAt, messageCount: history.length }] : emptySession ? [emptySession] : []
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(matching), agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'safe', sessionId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId }
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [] }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const conversation = (): Locator => work().getByRole('region', { name: '协作对话', exact: true })
const turn = (ordinal: number): Locator => conversation().locator('.work-conversation-turn').filter({ hasText: prompts[ordinal - 1] })
const toggle = (ordinal: number): Locator => turn(ordinal).locator('.work-message__process-toggle')
const thinking = (ordinal: number): Locator => turn(ordinal).locator('.work-message__thinking')
const receipt = (ordinal: number): Locator => turn(ordinal).locator(`[data-work-tool-id="${toolId(ordinal)}"]`)
async function expectProcess(ordinal: number, open: boolean): Promise<void> {
  await expect(toggle(ordinal)).toHaveCount(1)
  await expect(toggle(ordinal)).toHaveAttribute('aria-expanded', String(open))
  await expect(turn(ordinal).locator('.work-message__thinking-toggle')).toHaveCount(0)
  const process = turn(ordinal).locator('.work-message__process')
  const notes = process.locator('.work-message__process-note')
  const initialNote = notes.filter({ hasText: `LIFECYCLE_PROCESS_${ordinal}：` })
  const answer = turn(ordinal).locator('.work-message__answer')
  const settled = roots.find(run => run.seq === ordinal)?.status === 'succeeded'
  await expect(turn(ordinal).locator('.work-message__body')).toHaveCount(0)
  await expect(answer).toHaveCount(settled ? 1 : 0)
  await expect(turn(ordinal).locator('.work-message__process-divider')).toHaveCount(settled ? 1 : 0)
  if (settled) {
    await expect(answer).toHaveText(finalText(ordinal))
    await expect(turn(ordinal).getByText(finalText(ordinal), { exact: true })).toHaveCount(1)
  }
  if (open) {
    await expect(receipt(ordinal)).toBeVisible()
    await expect(initialNote).toHaveCount(1)
    await expect(initialNote).toContainText(`LIFECYCLE_PROCESS_${ordinal}：正在读取参考资料。`)
    expect(await initialNote.evaluate(note => {
      const tool = note.closest('.work-message__process')?.querySelector('[data-work-tool-id]')
      if (!tool) throw new Error('Missing tool after the lifecycle process note')
      return Boolean(note.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING)
    })).toBe(true)
    await expect(process).not.toContainText(finalText(ordinal))
    await expect(thinking(ordinal)).toHaveCount(thinkingVisible ? 1 : 0)
  } else {
    await expect(receipt(ordinal)).toBeHidden()
    await expect(notes).toHaveCount(0)
    await expect(turn(ordinal)).not.toContainText(`LIFECYCLE_PROCESS_${ordinal}：`)
    await expect(turn(ordinal)).not.toContainText('LIFECYCLE_RESUMED')
    await expect(thinking(ordinal)).toHaveCount(0)
  }
}
async function setThinkingVisibility(visible: boolean, keyboard = false): Promise<void> {
  await conversation().getByRole('button', { name: '对话偏好', exact: true }).click()
  const preferences = page.getByRole('dialog', { name: '对话偏好', exact: true })
  const control = preferences.getByRole('switch', { name: '显示思考', exact: true })
  await expect(control).toHaveAttribute('aria-checked', String(thinkingVisible))
  const requests = chats.length
  if (visible !== thinkingVisible) {
    if (keyboard) { await control.focus(); await page.keyboard.press('Space') }
    else await control.click()
  }
  await expect(control).toHaveAttribute('aria-checked', String(visible))
  thinkingVisible = visible
  await preferences.getByRole('button', { name: '关闭对话偏好', exact: true }).click()
  await expect(preferences).toHaveCount(0)
  expect(chats.length).toBe(requests)
  thinkingPreferences.push({ visible, chatRequests: chats.length })
}
async function expectThinkingPreference(ordinal: number): Promise<void> {
  await expect(thinking(ordinal)).toHaveCount(0)
  await setThinkingVisibility(true, true)
  await expect(thinking(ordinal)).toBeVisible()
  await toggle(ordinal).click(); await expectProcess(ordinal, false)
  await toggle(ordinal).click(); await expectProcess(ordinal, true)
  await setThinkingVisibility(false, true)
  await expect(thinking(ordinal)).toHaveCount(0)
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await setThinkingVisibility(true)
    await expect(thinking(ordinal)).toBeVisible()
    await setThinkingVisibility(false)
    await expect(thinking(ordinal)).toHaveCount(0)
  } finally { await page.emulateMedia({ reducedMotion: 'no-preference' }) }
}
async function sendNext(ordinal: number): Promise<void> {
  const composer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await composer.fill(prompts[ordinal - 1]); await composer.press('Enter')
  await expect.poll(() => roots.length).toBe(ordinal)
  await expectProcess(ordinal, true)
}
async function setAppearance(appearance: 'light' | 'dark'): Promise<void> {
  if (await page.locator('html').getAttribute('data-appearance') === appearance) return
  const menuSettings = page.locator('.menu-bar').getByRole('button', { name: '设置', exact: true })
  if (await menuSettings.isVisible()) {
    await menuSettings.click()
    await page.getByRole('menuitem', { name: /^打开设置/ }).click()
  } else {
    await page.getByRole('button', { name: '设置', exact: true }).first().click()
  }
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('tab', { name: '外观', exact: true }).click()
  await settings.getByRole('radio', { name: appearance === 'dark' ? '深色' : '浅色', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance)
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.locator('.modal-overlay:has([role="dialog"][aria-label="设置"])')).toHaveCount(0)
}
async function sampleFooterGeometry(footer: Locator, label: string): Promise<FooterGeometry[]> {
  const frames = await footer.evaluate(element => new Promise<FooterGeometry[]>((resolve, reject) => {
    const answer = element.closest('.work-message--assistant')
    const elements = {
      row: element,
      usage: element.querySelector('.turn-usage__trigger'),
      copy: element.querySelector('.message__action[aria-label$="复制回复"]'),
      regenerate: element.querySelector('[aria-label="重新生成"]'),
      body: answer ? Array.from(answer.querySelectorAll('.work-assistant-content')).at(-1) : undefined,
      composer: document.querySelector('.work-view [aria-label="继续对话"]')
    }
    if (Object.values(elements).some(value => !value)) { reject(new Error('Missing footer geometry target')); return }
    const samples: FooterGeometry[] = []
    let stable = 0
    const next = (): void => {
      const geometry = Object.fromEntries(Object.entries(elements).map(([key, target]) => {
        const rect = target!.getBoundingClientRect()
        let opacity = 1
        for (let node: Element | null = target!; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity)
        return [key, { x: rect.x, y: rect.y, width: rect.width, height: rect.height, opacity }]
      })) as FooterGeometry
      const previous = samples.at(-1)
      stable = previous && Object.keys(geometry).every(key => {
        const name = key as keyof FooterGeometry
        return (['x', 'y', 'width', 'height'] as const).every(field => Math.abs(geometry[name][field] - previous[name][field]) <= 0.01)
      }) ? stable + 1 : 0
      samples.push(geometry)
      // Keep intermediate animation frames as evidence, then wait for stable
      // layout instead of assuming a CSS duration or checking computed styles.
      if (samples.length >= 18 && stable >= 6) resolve(samples)
      else if (samples.length >= 120) reject(new Error('Footer geometry did not settle'))
      else requestAnimationFrame(next)
    }
    requestAnimationFrame(next)
  }))
  footerGeometry.push({ label, frames })
  return frames
}
async function expectFooterStable(ordinal: number, size: 'wide' | 'narrow'): Promise<void> {
  const answer = turn(ordinal).locator('.work-message--assistant').filter({ has: page.getByText(finalText(ordinal), { exact: true }) })
  const footer = answer.locator('.work-message__reply-actions')
  const usage = footer.locator('.turn-usage__trigger'), copy = footer.locator('.message__action[aria-label$="复制回复"]')
  const regenerate = footer.getByRole('button', { name: '重新生成', exact: true })
  const controls = footer.getByRole('group', { name: '回复操作', exact: true })
  const composer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await expect(regenerate).toBeEnabled()
  for (const appearance of ['light', 'dark'] as const) {
    await setAppearance(appearance)
    await footer.scrollIntoViewIfNeeded()
    await composer.focus(); await composer.hover()
    const baselineFrames = await sampleFooterGeometry(footer, `${size}-${appearance}-before`)
    const baseline = baselineFrames.at(-1)!
    await expect(controls).toHaveCSS('opacity', '0')
    expect(baseline.usage.opacity).toBe(1)
    expect(baseline.copy.opacity).toBe(0); expect(baseline.regenerate.opacity).toBe(0)
    const check = async (phase: string, revealed: boolean): Promise<void> => {
      const frames = await sampleFooterGeometry(footer, `${size}-${appearance}-${phase}`)
      for (const name of ['row', 'usage', 'copy', 'regenerate', 'body', 'composer'] as const) {
        for (const field of ['x', 'y', 'width', 'height'] as const) {
          const delta = Math.max(...frames.map(frame => Math.abs(frame[name][field] - baseline[name][field])))
          // Half a CSS pixel tolerates DPR rounding but still rejects the 2px hover shift.
          expect(delta, `${size}/${appearance}/${phase}: ${name}.${field} moved`).toBeLessThanOrEqual(0.5)
        }
      }
      expect(frames.every(frame => frame.usage.opacity === 1), `${phase}: usage must remain visible`).toBe(true)
      expect(frames.every(frame => frame.copy.opacity === Number(revealed) && frame.regenerate.opacity === Number(revealed)),
        `${phase}: reply controls must switch immediately without fading`).toBe(true)
      await expect(controls).toHaveCSS('opacity', revealed ? '1' : '0')
    }
    await answer.getByText(finalText(ordinal), { exact: true }).hover(); await check('hover-reply', true)
    await usage.hover(); await check('hover-usage', true)
    await copy.hover(); await check('hover-copy', true)
    await regenerate.hover(); await check('hover-regenerate', true)
    await composer.hover(); await check('after-hover', false)
    // A collapsed process has no thinking control in the tab order.
    // Enter the footer with Tab, leaving the pointer outside.
    await toggle(ordinal).focus(); await page.keyboard.press('Tab')
    await expect(usage).toBeFocused(); await check('keyboard-usage', true)
    await page.keyboard.press('Tab')
    await expect(copy).toBeFocused(); await check('keyboard-copy', true)
    await page.keyboard.press('Tab')
    await expect(regenerate).toBeFocused(); await check('keyboard-regenerate', true)
    await composer.focus(); await check('after-focus', false)
  }
  await setAppearance('light')
}

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'work-process-profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: `http://127.0.0.1:${address.port}`,
    remoteWorkspaceRoot: workspaceRoot, autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, thinkingMode: 'off', appearance: 'light' }))
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
    'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
  originalClipboard = await app.evaluate(({ clipboard }) => {
    const image = clipboard.readImage()
    return { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF(), imageDataUrl: image.isEmpty() ? '' : image.toDataURL() }
  })
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 1000); window.show(); window.focus() })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
})
test.afterEach(async ({}, info) => {
  if (page && !page.isClosed() && info.status !== info.expectedStatus) {
    const path = info.outputPath('work-process-failure.png')
    await page.screenshot({ path }); await info.attach('过程状态失败窗口', { path, contentType: 'image/png' })
  }
  const path = info.outputPath('work-process-receipts.json')
  writeFileSync(path, JSON.stringify({ chats, roots, events, truncateCalls, deleteCalls, fileReverts, footerGeometry, thinkingPreferences, errors }, null, 2))
  await info.attach('轮次状态与真实传输记录', { path, contentType: 'application/json' })
  expect(errors).toEqual([])
})
test.afterAll(async () => {
  releaseDeferredResult?.()
  try {
    try {
      if (app && originalClipboard) await app.evaluate(({ clipboard, nativeImage }, saved) => {
        clipboard.write({ text: saved.text, html: saved.html, rtf: saved.rtf,
          ...(saved.imageDataUrl ? { image: nativeImage.createFromDataURL(saved.imageDataUrl) } : {}) })
      }, originalClipboard)
    } finally { await app?.close() }
  }
  finally {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
    if (fixture) {
      const target = resolve(fixture)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('work-process-profile-')) throw new Error(`Unsafe fixture cleanup: ${target}`)
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('Work process folds on completion while conversation thinking visibility survives phases and remounts', async ({}, info) => {
  await test.step('running choices survive waiting and repeated explicit activity reveal', async () => {
    await work().getByRole('button', { name: '新任务', exact: true }).click()
    await work().getByRole('textbox', { name: '任务目标', exact: true }).fill(prompts[0])
    holdInitialOutput = new Promise<void>(resolve => { releaseInitialOutput = resolve })
    await work().getByRole('button', { name: '开始任务', exact: true }).click()
    await expect.poll(() => roots.length).toBe(1)
    const processing = conversation().locator('.work-message--assistant .work-message__processing')
    await expect(processing).toHaveCount(1)
    await expect(processing).toHaveText('处理中…')
    await expect(processing.locator('.ui-spinner')).toBeVisible()
    await expect(conversation().locator('[data-current-run-feedback="true"]')).toHaveCount(1)
    for (const appearance of ['light', 'dark'] as const) {
      await setAppearance(appearance)
      const path = info.outputPath(`empty-running-turn-${appearance}.png`)
      await page.screenshot({ path, animations: 'disabled' })
      await info.attach(`首个输出前 ${appearance}`, { path, contentType: 'image/png' })
    }
    await setAppearance('light')
    releaseInitialOutput?.()
    await expectProcess(1, true)
    await expect(processing).toHaveCount(0)
    await expectThinkingPreference(1)
    await toggle(1).click(); await expectProcess(1, false)
    await expect(processing).toHaveCount(1)
    await expect(processing).toBeVisible()
    await toggle(1).click(); await expectProcess(1, true)
    await expect(processing).toHaveCount(0)
    await setThinkingVisibility(true); await expect(thinking(1)).toBeVisible()
    await turn(1).locator('.work-message__thinking .logline').click()
    await expect(turn(1).locator('.logline__detail--thinking')).toContainText('LIFECYCLE_THINKING_1')
    await toggle(1).click(); await expectProcess(1, false)
    await expect(turn(1).locator('.logline__detail--thinking')).toBeHidden()
    await toggle(1).click(); await expectProcess(1, true)
    await expect(thinking(1)).toBeVisible()
    await expect(turn(1).locator('.logline__detail--thinking')).toContainText('LIFECYCLE_THINKING_1')

    requestPermission(true)
    const pending = conversation().locator('.work-pending')
    const deferred = turn(1).locator(`[data-work-tool-id="${deferredId}"]`)
    await expect(pending).toContainText('fixture-only')
    await expect(processing).toHaveCount(0)
    await expectProcess(1, true); await expect(thinking(1)).toBeVisible()
    await expect(deferred).toHaveCount(1)
    await expect(deferred.locator('.compact-tool-row')).toHaveAttribute('data-tool-state', 'waiting')
    await expect(deferred).toContainText('待继续')
    await expect(toggle(1)).not.toContainText('步未通过')
    await deferred.locator('button.logline').click()
    await expect(deferred.locator('.work-tool-outcome')).toHaveText('等待同批提问或确认完成后继续执行')
    await expect(deferred).not.toContainText(/复制诊断|诊断详情/)
    await deferred.locator('button.logline').click()
    await pending.getByRole('button', { name: '允许执行', exact: true }).click()
    await expect.poll(() => chats.length).toBe(2)
    expect(chats[1].toolResponse).toMatchObject({ requestId: 'lifecycle-permission', output: 'approved' })
    await expect(pending).toHaveCount(0)
    await expect(deferred).toHaveCount(1)
    await expect(deferred.locator('.compact-tool-row')).toHaveAttribute('data-tool-state', 'running')
    await expect(deferred).toContainText('运行中')
    releaseDeferredResult?.()
    await expect(deferred.locator('.compact-tool-row')).toHaveAttribute('data-tool-state', 'done')
    await deferred.locator('button.logline').click()
    await expect(deferred.locator('.logline__detail')).toContainText('LIFECYCLE_DEFERRED_DONE')
    await deferred.locator('button.logline').click()
    await expect(toggle(1)).not.toContainText('步未通过')
    const resumed = turn(1).locator('.work-message__process-note').filter({ hasText: 'LIFECYCLE_RESUMED' })
    await expect(resumed).toHaveCount(1)
    await expect(resumed).toContainText('LIFECYCLE_RESUMED：已收到选择，原轮次继续执行。')
    expect(await resumed.evaluate(note => {
      const tool = note.closest('.work-message__process')?.querySelector('[data-work-tool-id]')
      if (!tool) throw new Error('Missing tool before the resumed process note')
      return Boolean(tool.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING)
    })).toBe(true)
    await expectProcess(1, true); await expect(thinking(1)).toBeVisible()
    for (let request = 0; request < 2; request++) {
      await toggle(1).click(); await expectProcess(1, false)
      await expect(conversation().getByRole('button', { name: '查看正在执行的活动', exact: true })).toHaveCount(0)
      await toggle(1).click()
      await expectProcess(1, true); await expect(receipt(1)).toBeVisible()
    }
  })

  await test.step('completion closes live inspection; settled manual choices survive Code/Work', async () => {
    finishTool(true); complete()
    await expectProcess(1, false)
    await expect(turn(1).getByText(finalText(1), { exact: true })).toBeVisible()
    await expect(conversation().getByRole('button', { name: '查看正在执行的活动', exact: true })).toHaveCount(0)
    const path = info.outputPath('work-process-completed-collapsed.png')
    await page.screenshot({ path }); await info.attach('本轮完成后过程收起', { path, contentType: 'image/png' })
    const answer = turn(1).locator('.work-message--assistant').filter({ has: page.getByText(finalText(1), { exact: true }) })
    const footer = answer.locator('.work-message__reply-actions')
    await expect(turn(1).locator('.turn-usage')).toHaveCount(1)
    await expect(footer.locator('.turn-usage')).toHaveCount(1)
    await expect(footer.locator('.turn-usage__value')).toHaveText('1.5M')
    await expect(footer.locator('.turn-usage__unit')).toHaveText('tokens')
    const metadataLines = await footer.locator('.turn-usage__text > span').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().top))
    expect(Math.max(...metadataLines) - Math.min(...metadataLines)).toBeLessThanOrEqual(2)
    await footer.locator('.turn-usage__trigger').click()
    const detail = page.getByRole('dialog', { name: '本次问答用量', exact: true, includeHidden: true })
    await expect(detail).toBeVisible()
    await expect(detail.locator('.usage-detail__row--model .usage-detail__value')).toHaveText(modelId)
    await page.keyboard.press('Escape')
    await expect(detail).toHaveCount(0)
    const copy = footer.getByRole('button', { name: '复制回复', exact: true })
    await expect(copy).toBeVisible()
    const placement = await footer.evaluate(element => {
      const usage = element.querySelector('.turn-usage')!.getBoundingClientRect()
      const copy = element.querySelector('.message__action')!.getBoundingClientRect()
      const row = element.getBoundingClientRect()
      return { gap: copy.left - usage.right, centerDelta: Math.abs(copy.top + copy.height / 2 - usage.top - usage.height / 2),
        usageInset: usage.left - row.left, trailingSpace: row.right - copy.right }
    })
    expect(placement.gap).toBeGreaterThanOrEqual(4)
    expect(placement.gap).toBeLessThanOrEqual(16)
    expect(placement.centerDelta).toBeLessThanOrEqual(2)
    expect(placement.usageInset).toBeLessThanOrEqual(4)
    expect(placement.trailingSpace).toBeGreaterThan(100)
    await expectFooterStable(1, 'wide')
    await answer.hover()
    await copy.click()
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText().replace(/\r\n/g, '\n'))).toBe(finalText(1))
    await expect(footer.getByRole('button', { name: '已复制回复', exact: true })).toBeVisible()
    const widePath = info.outputPath('work-reply-footer-wide.png')
    await page.screenshot({ path: widePath }); await info.attach('回复底部用量与复制同行', { path: widePath, contentType: 'image/png' })
    await app!.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(600, 600); window.setContentSize(760, 900) })
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(760)
    await footer.scrollIntoViewIfNeeded()
    const narrow = await footer.evaluate(element => {
      const row = element.getBoundingClientRect()
      const controls = Array.from(element.querySelectorAll('.turn-usage, .message__action')).map(control => control.getBoundingClientRect())
      const scroll = element.closest('.work-conversation__scroll')!
      return { rowWidth: row.width, overflow: element.scrollWidth - element.clientWidth, conversationOverflow: scroll.scrollWidth - scroll.clientWidth,
        controlsInside: controls.every(control => control.left >= row.left - 1 && control.right <= row.right + 1 && control.bottom <= row.bottom + 1) }
    })
    expect(narrow.rowWidth).toBeGreaterThan(0)
    expect(narrow.overflow).toBeLessThanOrEqual(1)
    expect(narrow.conversationOverflow).toBeLessThanOrEqual(1)
    expect(narrow.controlsInside).toBe(true)
    await expectFooterStable(1, 'narrow')
    const narrowPath = info.outputPath('work-reply-footer-narrow.png')
    await page.screenshot({ path: narrowPath }); await info.attach('窄窗口回复底部无溢出', { path: narrowPath, contentType: 'image/png' })
    await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
    await toggle(1).click(); await expectProcess(1, true)
    await expect(thinking(1)).toBeVisible()
    await setThinkingVisibility(true); await expect(thinking(1)).toBeVisible()
    await toggle(1).click(); await expectProcess(1, false)
    await toggle(1).click(); await expectProcess(1, true)
    await expect(thinking(1)).toBeVisible()
    await expectProcess(1, true); await expect(thinking(1)).toBeVisible()
    await expect(turn(1).getByText(finalText(1), { exact: true })).toBeVisible()
  })

  await test.step('failed receipts add a badge without opening process or changing older turns', async () => {
    await sendNext(2)
    await expectProcess(1, true)
    await toggle(2).click(); await expectProcess(2, false)
    const activity = conversation().locator('.work-run-status__detail')
    await expect(turn(2).locator('.work-message__process')).toHaveCount(0)
    await expect(activity).toHaveText(commandInvocation.slice(0, 177) + '…')
    await expect(activity).toHaveAttribute('title', commandInvocation)
    await expect(activity).toHaveCSS('white-space', 'nowrap')
    await expect(activity).toHaveCSS('text-overflow', 'ellipsis')
    await expect(conversation().getByRole('button', { name: '查看正在执行的活动', exact: true })).toHaveCount(0)
    await activity.hover()
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await expectProcess(2, false)
    const path = info.outputPath('work-running-command-full-arguments.png')
    await page.screenshot({ path, animations: 'disabled' }); await info.attach('运行命令完整参数', { path, contentType: 'image/png' })
    await toggle(2).click(); await expectProcess(2, true)
    await expect(receipt(2).locator('.logline__summary')).toHaveText(commandInvocation.slice(0, 177) + '…')
    requestPermission()
    const dockedPending = page.locator('.work-pending-dock .work-pending')
    await expect(dockedPending).toBeVisible()
    await expect(dockedPending).toContainText('fixture-only')
    await expect(page.locator('.work-pending')).toHaveCount(1)
    await expect(turn(2).locator('.work-pending')).toHaveCount(0)
    await expect(turn(2).locator('[data-work-tool-id="lifecycle-read-2"]')).toContainText('执行命令')
    const approvalRequestCount = chats.length
    await dockedPending.getByRole('button', { name: '允许执行', exact: true }).click()
    await expect.poll(() => chats.length).toBe(approvalRequestCount + 1)
    expect(chats[approvalRequestCount].toolResponse).toMatchObject({ requestId: 'lifecycle-permission', output: 'approved' })
    await expect(page.locator('.work-pending')).toHaveCount(0)
    await expect(receipt(2).locator('.compact-tool-row')).toHaveAttribute('data-tool-state', 'error')
    await receipt(2).locator('button.logline').click()
    await expect(receipt(2)).toContainText('命令已结束，退出码 1')
    await expect(receipt(2).locator('.logline__summary')).toHaveText(commandInvocation.slice(0, 177) + '…')
    await toggle(2).click(); await expectProcess(2, false)
    await expect(toggle(2)).not.toContainText('步未通过')
    await expectProcess(2, false)
    complete()
    await expectProcess(2, false); await expect(toggle(2)).not.toContainText('步未通过')
    await expect(turn(2).getByText(finalText(2), { exact: true })).toBeVisible()
    await expectProcess(1, true); await expect(thinking(1)).toBeVisible()
  })

  await test.step('completion while the task is unmounted also starts settled process closed', async () => {
    await sendNext(3)
    await toggle(3).click(); await expectProcess(3, false)
    await toggle(3).click(); await expectProcess(3, true)
    await setThinkingVisibility(true); await expect(thinking(3)).toBeVisible()
    await work().getByRole('button', { name: '新任务', exact: true }).click()
    await expect(work().getByRole('textbox', { name: '任务目标', exact: true })).toBeVisible()
    await expect(turn(3)).toHaveCount(0)
    finishTool(true); complete()
    await work().locator('.work-sidebar__task').filter({ hasText: prompts[0] }).click()
    await expect(turn(3).getByText(finalText(3), { exact: true })).toBeVisible()
    await expectProcess(3, false)
    await toggle(3).click(); await expectProcess(3, true)
    await expect(thinking(3)).toBeVisible()
    await toggle(3).click(); await expectProcess(3, false)
    await expectProcess(1, true); await expectProcess(2, false)
  })
  await test.step('leaving while a process is running preserves its collapsed state', async () => {
    await sendNext(4)
    await toggle(4).click(); await expectProcess(4, false)
    await page.locator('.work-navigation__item').filter({ hasText: '项目' }).click()
    await expect(conversation()).toHaveCount(0)
    finishTool(true); complete()
    await work().locator('.work-sidebar__task').filter({ hasText: prompts[0] }).click()
    await expect(turn(4).getByText(finalText(4), { exact: true })).toBeVisible()
    await expectProcess(4, false)
  })
  expect(roots.map(run => run.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded'])
  expect(chats).toHaveLength(6)
  await test.step('regeneration confirms once, resends the original turn and preserves files and draft', async () => {
    const original = roots[2], later = roots[3]
    const composer = conversation().getByRole('textbox', { name: '继续对话', exact: true })
    const draft = 'LIFECYCLE_UNSENT_DRAFT：这是尚未发送的草稿，请保留。'
    await composer.fill(draft)
    const answer = turn(3).locator('.work-message--assistant').filter({ has: page.getByText(finalText(3), { exact: true }) })
    const regenerate = answer.getByRole('button', { name: '重新生成', exact: true })
    await expect(turn(3).getByText(originalAttachment.name, { exact: true })).toBeVisible()
    await answer.hover(); await expect(regenerate).toBeEnabled(); await regenerate.click()
    const confirmation = page.getByRole('dialog', { name: '重新生成', exact: true })
    await expect(confirmation).toContainText('删除本轮及之后的对话')
    await expect(confirmation).toContainText('原指令和附件')
    await expect(confirmation).toContainText('文件保持原样')
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    await expect(confirmation).toHaveCount(0)
    expect(truncateCalls).toHaveLength(0); expect(chats).toHaveLength(6)
    expect(roots.map(run => run.runId)).toEqual(['lifecycle-run-1', 'lifecycle-run-2', original.runId, later.runId])
    await expect.poll(() => composer.innerText()).toBe(draft)

    await answer.hover(); await regenerate.click()
    await expect(confirmation).toBeVisible()
    // A double click on one confirmation must still authorize just one replay.
    await confirmation.getByRole('button', { name: '重新生成', exact: true }).dblclick()
    await expect.poll(() => nextRun).toBe(5)
    await expect.poll(() => chats.length).toBe(7)
    expect(truncateCalls).toHaveLength(1)
    expect(truncateCalls[0]).toMatchObject({ sessionId: original.sessionId, messageId: original.userMessageId })
    expect(truncateCalls[0].removedIds).toContain(original.userMessageId)
    expect(truncateCalls[0].removedIds).toContain(later.userMessageId)
    expect(chats[6]).toMatchObject({ sessionId: original.sessionId, message: prompts[2],
      attachments: [{ name: originalAttachment.name, type: originalAttachment.type }] })
    expect(history.filter(row => row.role === 'user').map(row => row.id)).toEqual(['lifecycle-user-1', 'lifecycle-user-2', 'lifecycle-user-5'])
    expect(roots.map(run => run.runId)).toEqual(['lifecycle-run-1', 'lifecycle-run-2', 'lifecycle-run-5'])
    await expect(turn(4)).toHaveCount(0)
    await expect(conversation().getByText(finalText(3), { exact: true })).toHaveCount(0)
    await expect(conversation().getByText(finalText(4), { exact: true })).toHaveCount(0)
    await expect(turn(1).getByText(finalText(1), { exact: true })).toBeVisible()
    await expect(turn(2).getByText(finalText(2), { exact: true })).toBeVisible()
    await expect.poll(() => composer.innerText()).toBe(draft)
    const previousReply = turn(1).locator('.work-message--assistant').filter({ has: page.getByText(finalText(1), { exact: true }) })
    const previousRegenerate = previousReply.getByRole('button', { name: '重新生成', exact: true })
    await previousReply.hover(); await expect(previousRegenerate).toBeDisabled()
    await previousRegenerate.evaluate(button => { if (!(button instanceof HTMLButtonElement)) throw new Error('Expected regenerate button'); button.click(); button.click() })
    await expect(confirmation).toHaveCount(0)
    finishTool(true); complete()
    await expect(turn(3).getByText(finalText(5), { exact: true })).toBeVisible()
    await expect(turn(3).locator('.work-message__process-toggle')).toHaveAttribute('aria-expanded', 'false')
    await expect.poll(() => composer.innerText()).toBe(draft)
    expect(truncateCalls).toHaveLength(1); expect(chats).toHaveLength(7)
    expect(fileReverts).toEqual([])
    expect(roots.map(run => run.status)).toEqual(['succeeded', 'succeeded', 'succeeded'])
  })
})

test('Work last turn deletion stays empty until undo or failed commit', async () => {
  await work().getByRole('button', { name: '新任务', exact: true }).click()
  // The mock serves a single session. Start fresh even when the lifecycle test ran first.
  history.length = roots.length = projection.length = 0
  current = undefined
  const prompt = '核对删除唯一一轮对话'
  await work().getByRole('textbox', { name: '任务目标', exact: true }).fill(prompt)
  await work().getByRole('button', { name: '开始任务', exact: true }).click()
  const turns = conversation().locator('.work-conversation-turn')
  await expect(turns.locator('.work-message__process-toggle')).toBeVisible()
  finishTool(true); complete()
  const { sessionId, turnId, seq } = roots[0]
  const user = turns.locator('.work-message--user').filter({ hasText: prompt })
  const reply = turns.getByText(finalText(seq), { exact: true })
  const welcome = conversation().getByRole('heading', { name: '一起完成这项工作', exact: true })
  const undo = page.getByRole('button', { name: '撤销', exact: true })
  const expectRestored = async (): Promise<void> => {
    await expect(user).toBeVisible()
    await expect(reply).toBeVisible()
    await expect(turns).toHaveCount(1)
    await expect(welcome).toHaveCount(0)
  }
  const remove = async (): Promise<number> => {
    await user.hover()
    await user.getByRole('button', { name: '删除本轮', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '删除本轮', exact: true })
    const start = Date.now()
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
    await expect(welcome).toBeVisible({ timeout: 1000 })
    await expect(turns).toHaveCount(0, { timeout: 1000 })
    await expect(undo).toBeVisible({ timeout: 1000 })
    return start
  }
  await expectRestored()
  await test.step('undo near the deadline while the engine still serves the original history', async () => {
    await remove()
    // Detect even a transient reappearance, not just the state at the end of the wait.
    await expect(turns.first().waitFor({ state: 'attached', timeout: 3800 })).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(history.some(row => row.conversationId === turnId)).toBe(true)
    await expect(welcome).toBeVisible()
    await undo.click()
    await expectRestored()
    await expect(undo).toHaveCount(0)
    expect(deleteCalls).toHaveLength(0)
  })
  await test.step('failed five-second commit restores the prompt and answer with a notice', async () => {
    rejectDelete = true
    const start = await remove()
    await expect.poll(() => deleteCalls.length, { timeout: 8000 }).toBe(1)
    expect(deleteCalls[0]).toMatchObject({ sessionId, turnId })
    expect(deleteCalls[0].at - start).toBeGreaterThanOrEqual(4900)
    await expect(page.getByText(/删除失败.*已恢复本轮对话/)).toBeVisible()
    await expectRestored()
  })
  await test.step('successful commit leaves an empty conversation after reopening', async () => {
    rejectDelete = false
    await remove()
    await expect.poll(() => deleteCalls.length, { timeout: 8000 }).toBe(2)
    expect(deleteCalls[1]).toMatchObject({ sessionId, turnId })
    expect(history).toHaveLength(0)
    await expect(undo).toHaveCount(0)
    await expect(welcome).toBeVisible()
    await page.locator('.work-navigation__item').filter({ hasText: '项目' }).click()
    await expect(conversation()).toHaveCount(0)
    await work().locator('.work-sidebar__task').filter({ hasText: prompt }).click()
    await expect(welcome).toBeVisible()
    await expect(turns).toHaveCount(0)
    expect(deleteCalls).toHaveLength(2)
  })
})
