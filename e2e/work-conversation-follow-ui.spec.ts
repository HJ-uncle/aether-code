/** Real Electron + authenticated HTTP/SSE: Work follows layout changes only
 * while reading the live tail; upward wheel pauses, manual bottom/latest resume.
 * Overlay scrollbar drags capture pointer ownership and skipped-paint diagnostics.
 * Cold history is fully readable through a bounded, measured window.
 * This fixture owns its profile and port. Build first; never run alongside
 * another Electron spec because the app holds a single-instance lock. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp/conversation-scroll/fixtures')
const token = 'work-conversation-follow-token', modelId = 'work-conversation-follow-model'
const workspaceRoot = '/remote/follow-fixture'
const errors: string[] = [], chats: Record<string, unknown>[] = [], history: EngineHistoryRow[] = []
const roots: RootRun[] = [], projection: ChatSsePayload[] = []
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
const geometry: Array<Record<string, unknown>> = []
const scrollbarDiagnostics: unknown[] = []
let current: RootRun | undefined, activeStream: ServerResponse | undefined
let app: ElectronApplication | undefined, page: Page, fixture = ''
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const paragraphs = (label: string, count: number): string => Array.from({ length: count }, (_, index) =>
  `${label}_${index + 1}：这是已经收到的真实会话正文，用于核对窗口变化和新内容到达后的阅读位置。`).join('\n\n')

function publish(payload: ChatSsePayload): void {
  if (!current || !activeStream || activeStream.writableEnded) throw new Error('Missing owned SSE stream')
  projection.push(payload)
  activeStream.write(`id: ${current.runId}:${projection.length}\ndata: ${JSON.stringify(payload)}\n\n`)
}
function updateRun(patch: Partial<RootRun>): RootRun {
  if (!current) throw new Error('Missing parent run')
  current = { ...current, ...patch, version: current.version + 1, updatedAt: Date.now() }
  roots[roots.findIndex(run => run.runId === current!.runId)] = current
  return current
}
function appendContent(text: string): void {
  if (!current) throw new Error('Missing parent run')
  const row = history.find(message => message.id === current!.assistantMessageId)
  if (!row || typeof row.content !== 'string') throw new Error('Missing assistant archive')
  row.content += text
  publish({ content: text })
}
function publishCompletedProcess(run: RootRun, timestamp: number): void {
  const metadata = { rootRunId: run.runId, turnId: run.turnId }
  let ordinal = 0
  // Match a long completed run with folded tool groups separated by prose;
  // read-only receipts avoid introducing a second pending permission control.
  for (const [group, count] of [97, 5, 7, 14].entries()) {
    for (let index = 0; index < count; index++) {
      const id = `follow-history-tool-${ordinal++}`, name = 'read_file'
      const args = { path: `${workspaceRoot}/check-${ordinal}.txt` }
      const output = `FOLLOW_PROCESS_RECEIPT_${ordinal}：该项只读检查已完成。`
      history.push({ id: `${id}-call`, role: 'assistant', content: '', createdAt: timestamp,
        conversationId: run.turnId, metadata, toolCall: { id, name, args } },
      { id: `${id}-result`, role: 'tool', content: output, createdAt: timestamp,
        conversationId: run.turnId, metadata: { ...metadata, success: true }, toolCallId: id, success: true })
      publish({ toolStart: { id, name, args, startedAt: timestamp } })
      publish({ toolEnd: { id, name, output, success: true, finishedAt: timestamp } })
    }
    if (group < 3) {
      const content = `FOLLOW_PROCESS_STAGE_${group + 1}：这一阶段的工具检查已经完成，保留完整说明并继续验证下一组。\n\n`
      history.push({ id: `follow-history-note-${group}`, role: 'assistant', content, createdAt: timestamp,
        conversationId: run.turnId, metadata })
      publish({ content })
    }
  }
}
function requestPermission(): void {
  const description = 'FOLLOW_SAFETY_CONFIRM：安全策略需要确认这次操作。\n这张卡片在已经到达底部之后才由 SSE 到达。\n拒绝操作后继续观察滚动；夹具不会执行命令。'
  publish({ ask_user: { toolCallId: 'follow-tool', question: description, options: ['approved', 'rejected'] } })
  publish({ permissionRequest: { requestId: 'follow-tool', toolName: 'execute_command', args: { command: 'fixture-only' }, description } })
  publish({ run: updateRun({ status: 'waiting', pending: [{ requestId: 'follow-permission', toolCallId: 'follow-tool',
    toolName: 'execute_command', kind: 'permission', args: { command: 'fixture-only' }, description, status: 'pending' }] }) })
  activeStream!.end('data: [DONE]\n\n'); activeStream = undefined
}
function seedColdHistory(sessionId: string): void {
  if (activeStream && !activeStream.writableEnded) {
    publish({ run: updateRun({ status: 'succeeded', finishedAt: Date.now(), pending: [] }) })
    activeStream.end('data: [DONE]\n\n'); activeStream = undefined
  }
  history.length = 0; roots.length = 0; projection.length = 0; admissions.clear()
  const createdAt = Date.now() - 3600000
  // A separate initial user row survives replay without merging adjacent
  // assistant segments: 1 + 32 complete turns produces exactly 65 messages.
  history.push({ id: 'cold-introduction', role: 'user', content: 'COLD_INTRODUCTION：先记录一条说明。',
    conversationId: 'cold-introduction-turn', createdAt })
  for (let index = 1; index <= 32; index++) {
    const timestamp = createdAt + index * 1000
    const run: RootRun = { schemaVersion: 1, runId: `cold-run-${index}`, sessionId, turnId: `cold-turn-${index}`,
      userMessageId: `cold-user-${index}`, assistantMessageId: `cold-assistant-${index}`, seq: index, version: 1,
      status: 'succeeded', modelId, pending: [], workspacePaths: [workspaceRoot],
      createdAt: timestamp, updatedAt: timestamp + 20, startedAt: timestamp, finishedAt: timestamp + 20 }
    const text = index === 32 ? paragraphs('COLD_FINAL', 60) : `COLD_REPLY_${index}：已确认。`
    const metadata = { rootRunId: run.runId, turnId: run.turnId }
    history.push({ id: run.userMessageId, role: 'user', content: `COLD_REQUEST_${index}：确认这项内容。`,
      conversationId: run.turnId, createdAt: timestamp, metadata },
    { id: run.assistantMessageId, role: 'assistant', content: text, conversationId: run.turnId, createdAt: timestamp + 20,
      metadata: { ...metadata, finalResult: { schemaVersion: 1, sessionId, turnId: run.turnId, runId: run.runId,
        assistantMessageId: run.assistantMessageId, text, publishedAt: timestamp + 20, items: [] } } })
    roots.push(run)
  }
  current = roots.at(-1)
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname
  const sessionId = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  let raw = ''; for await (const part of request) raw += part.toString()
  const value: unknown = raw ? JSON.parse(raw) : {}, input = record(value) ? value : {}
  if (path === '/api/v1/chat/admission/context') {
    const matching = current?.sessionId === sessionId ? { ...current, attemptId: `attempt-${current.runId}` } : null
    response.end(envelope({ protocolVersion: 1, tenantId: 'follow-tenant', sessionId,
      namespace: { id: 'follow-db', generation: 'one' }, transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general',
        runLifetime: 'durable', subagentProtocol: 2 }, root: matching,
      predecessor: matching ? { runId: matching.runId, attemptId: matching.attemptId, version: matching.version } : null })); return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    const accepted = admissions.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission, sessionId: accepted.run.sessionId,
      rootRunId: accepted.run.runId, turnId: accepted.run.turnId, userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId },
      run: accepted.run, projection: { rootVersion: accepted.run.version, rootAttemptId: `attempt-${accepted.run.runId}`,
        user: { messageId: accepted.run.userMessageId, state: 'projected' }, assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    chats.push(input)
    if (activeStream) throw new Error('A second chat was submitted before the current stream finished')
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    activeStream = response
    if (record(input.toolResponse)) {
      if (!current || current.status !== 'waiting' || input.sessionId !== current.sessionId || input.runId !== current.runId ||
        input.toolResponse.requestId !== 'follow-permission' || input.toolResponse.output !== 'rejected') throw new Error('Unexpected permission response')
      publish({ run: updateRun({ status: 'running', pending: current.pending.map(item => ({ ...item, status: 'answered', output: 'rejected' })) }) })
      appendContent('\n\nFOLLOW_RESUMED：已拒绝测试操作，继续输出只读核对结果。')
      return
    }
    const ordinal = roots.length + 1, now = Date.now(), id = String(input.sessionId)
    current = { schemaVersion: 1, runId: `follow-run-${ordinal}`, sessionId: id, turnId: `follow-turn-${ordinal}`,
      userMessageId: `follow-user-${ordinal}`, assistantMessageId: `follow-assistant-${ordinal}`, seq: ordinal, version: 1,
      status: 'running', modelId, pending: [], workspacePaths: [workspaceRoot], createdAt: now, updatedAt: now, startedAt: now }
    roots.push(current); projection.length = 0
    const user: EngineHistoryRow = { id: current.userMessageId, role: 'user', content: String(input.message), createdAt: now,
      conversationId: current.turnId, metadata: { rootRunId: current.runId, turnId: current.turnId } }
    const assistant: EngineHistoryRow = { id: current.assistantMessageId, role: 'assistant', content: '', createdAt: now + 1,
      conversationId: current.turnId, metadata: { rootRunId: current.runId, turnId: current.turnId } }
    history.push(user)
    publish({ run: current }); publish({ userMessage: user })
    if (ordinal === 1) publishCompletedProcess(current, now + 1)
    history.push(assistant)
    appendContent(ordinal === 1 ? paragraphs('FOLLOW_BASELINE', 60) : 'FOLLOW_ACTIVE：正在核对下一项操作。')
    if (ordinal === 1) {
      const finalResult = { schemaVersion: 1 as const, sessionId: id, turnId: current.turnId, runId: current.runId,
        assistantMessageId: current.assistantMessageId, text: String(assistant.content), publishedAt: now + 2, items: [] }
      assistant.metadata = { ...assistant.metadata, finalResult }
      publish({ finalResult }); publish({ run: updateRun({ status: 'succeeded', finishedAt: now + 2 }) })
    }
    if (record(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: current })
    if (ordinal === 1) { response.end('data: [DONE]\n\n'); activeStream = undefined }
    return
  }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  if (path === '/api/v1/conversation/display') {
    const rows = current?.sessionId === sessionId ? history : [], users = rows.filter(row => row.role === 'user')
    const anchor = url.searchParams.get('anchorMessageId'), limit = Number(url.searchParams.get('limit') ?? 2)
    const start = anchor ? users.findIndex(row => row.id === anchor) : Math.max(0, users.length - limit)
    if (start < 0) throw new Error(`Missing display anchor ${anchor}`)
    const selected = users.slice(start, start + limit), turns = new Set(selected.map(row => row.conversationId))
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows.filter(row => turns.has(row.conversationId)),
      loadedTurnIds: selected.map(row => row.id), revision: `follow-history-${rows.length}`, mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  const matching = current?.sessionId === sessionId ? current : undefined
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'e'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'follow-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '滚动测试模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId, source: matching ? 'live' : 'persisted', eventId: matching ? `${matching.runId}:${projection.length}` : null,
      finished: matching?.status !== 'running', projection: matching ? projection : [], history: matching ? history : [], run: matching,
      runs: matching ? roots : [], subagentRuns: [], todos: [], changes: [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: matching?.status === 'running', finished: matching?.status !== 'running', run: matching,
      lastEventId: matching ? `${matching.runId}:${projection.length}` : null }
    : path === '/api/v1/chat/runs' ? { runs: matching ? roots : [] }
    : path === '/api/v1/conversation/history' ? matching ? history : []
    : path === '/api/v1/conversation/sessions' ? []
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'safe', sessionId }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId }
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [] }
    : path === '/api/v1/workspace/bind' ? { workspaceRoot } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const conversation = (): Locator => work().getByRole('region', { name: '协作对话', exact: true })
const scroll = (): Locator => conversation().locator('.work-conversation__scroll')
const latest = (): Locator => conversation().getByRole('button', { name: '回到最新', exact: true })
const composer = (): Locator => conversation().getByRole('textbox', { name: '继续对话', exact: true })
async function metrics() {
  return scroll().evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight,
    gap: element.scrollHeight - element.clientHeight - element.scrollTop }))
}
async function settleLayout(): Promise<void> {
  // ResizeObserver and React can schedule the next frame; wait for rendering
  // work and stable geometry rather than assuming a wheel or transition is
  // finished after an arbitrary delay (or a fixed number of fast frames).
  await scroll().evaluate(element => new Promise<void>((resolve, reject) => {
    let frames = 0, stable = 0, previous = ''
    const next = (): void => {
      const geometry = `${element.scrollTop}:${element.scrollHeight}:${element.clientHeight}`
      stable = geometry === previous ? stable + 1 : 0; previous = geometry; frames++
      if (frames >= 12 && stable >= 6) resolve()
      else if (frames >= 120) reject(new Error('Conversation geometry did not settle'))
      else requestAnimationFrame(next)
    }
    requestAnimationFrame(next)
  }))
}
async function expectBottom(label: string): Promise<void> {
  await expect.poll(async () => Math.abs((await metrics()).gap), { message: `${label}: conversation must stay at the live tail` }).toBeLessThanOrEqual(4)
  await settleLayout()
  const current = await metrics(); geometry.push({ label, ...current })
  expect(Math.abs(current.gap), label).toBeLessThanOrEqual(4)
  await expect(latest()).toBeHidden()
}
async function growAtBottom(label: string): Promise<void> {
  const previous = await metrics()
  appendContent(`\n\n${paragraphs(label, 5)}`)
  await expect(conversation()).toContainText(`${label}_5`)
  await expect.poll(async () => (await metrics()).height).toBeGreaterThan(previous.height + 80)
  await expectBottom(label)
}
async function wheelAway(): Promise<number> {
  const box = await scroll().boundingBox(); if (!box) throw new Error('Missing conversation viewport')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, -600)
  await expect.poll(async () => (await metrics()).gap).toBeGreaterThan(150)
  await expect(latest()).toBeVisible(); await settleLayout()
  return (await metrics()).top
}
async function dragOverlayScrollbar(label: string): Promise<void> {
  const probe = await scroll().evaluateHandle(element => {
    const started = performance.now()
    const events: Array<Record<string, unknown>> = []
    const frames: Array<{ at: number; phase: string; top: number; height: number; client: number; trayHeight: number; footerHeight: number; pinned: boolean }> = []
    const state = { phase: 'before-drag', running: true, frame: 0 }
    const footer = element.closest('.work-conversation')?.querySelector<HTMLElement>('.work-conversation__footer')
    const snapshot = () => ({ at: Math.round(performance.now() - started), phase: state.phase,
      top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight,
      trayHeight: footer?.querySelector<HTMLElement>('.work-run-status-tray')?.offsetHeight ?? 0,
      footerHeight: footer?.offsetHeight ?? 0, pinned: Boolean(footer?.querySelector('.work-run-status')) })
    const record = (event: Event): void => {
      const target = event.target instanceof Element ? event.target : null
      events.push({ ...snapshot(), type: event.type, target: target?.className,
        ...(event instanceof MouseEvent ? { x: event.clientX, y: event.clientY, button: event.button } : {}),
        ...(event instanceof PointerEvent ? { pointerId: event.pointerId, pointerType: event.pointerType } : {}),
        ...('skipped' in event ? { skipped: event.skipped, messageId: target?.getAttribute('data-message-id') } : {}) })
    }
    const types = ['pointerdown', 'pointermove', 'pointercancel', 'pointerup', 'mousedown', 'mousemove', 'mouseup']
    for (const type of types) window.addEventListener(type, record, true)
    const messages = Array.from(element.querySelectorAll('.work-message'))
    for (const message of messages) message.addEventListener('contentvisibilityautostatechange', record)
    // Overlay dragging uses the same setter as automatic follow. Preserve the original
    // descriptor so a diagnostic must never alter later follow assertions.
    const ownScrollTop = Object.getOwnPropertyDescriptor(element, 'scrollTop')
    const nativeScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    if (!nativeScrollTop?.get || !nativeScrollTop.set) throw new Error('Missing native scrollTop descriptor')
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get() { return nativeScrollTop.get!.call(this) },
      set(value: number) {
        const before = snapshot()
        nativeScrollTop.set!.call(this, value)
        events.push({ ...before, type: 'scrollTop-write', requested: value, resultingTop: element.scrollTop,
          stack: new Error().stack?.split('\n').slice(1, 7).join('\n') })
      }
    })
    const tick = (): void => {
      if (!state.running) return
      if (frames.length < 600) frames.push(snapshot())
      state.frame = requestAnimationFrame(tick)
    }
    state.frame = requestAnimationFrame(tick)
    return { state, events, frames, checkpoint() { frames.push(snapshot()) },
      initial: { ...snapshot(), browsing: element.getAttribute('data-browsing-history'),
        messages: messages.map(message => ({ id: message.getAttribute('data-message-id'),
          visibility: getComputedStyle(message).contentVisibility,
          intrinsic: getComputedStyle(message).containIntrinsicSize,
          processExpanded: message.getAttribute('data-process-expanded') })) },
      stop() {
        state.running = false; cancelAnimationFrame(state.frame)
        for (const type of types) window.removeEventListener(type, record, true)
        for (const message of messages) message.removeEventListener('contentvisibilityautostatechange', record)
        if (ownScrollTop) Object.defineProperty(element, 'scrollTop', ownScrollTop)
        else Reflect.deleteProperty(element, 'scrollTop')
      }
    }
  })
  let heldTop = 0, settledTop = 0
  let released: Awaited<ReturnType<typeof metrics>> | undefined
  let viewportHeights: number[] = []
  try {
    await scroll().hover({ position: { x: 20, y: 120 } })
    const bar = page.locator('.overlay-scrollbar--y.is-visible')
    const grip = bar.locator('.overlay-scrollbar__thumb')
    await expect(grip).toBeVisible()
    const [pane, track, thumb] = await Promise.all([scroll().boundingBox(), bar.boundingBox(), grip.boundingBox()])
    if (!pane || !track || !thumb) throw new Error('Missing scrollbar bounds')
    expect(Math.abs(track.x + track.width - pane.x - pane.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(track.y - pane.y)).toBeLessThanOrEqual(1)
    const thumbCenter = (ratio: number): number => track.y + thumb.height / 2 + (track.height - thumb.height) * ratio
    await grip.hover()
    await probe.evaluate(value => { value.state.phase = 'grab-bottom' })
    await page.mouse.down()
    await expect(bar).toHaveClass(/is-dragging/)
    for (const ratio of [0.25, 1, 0.15, 0, 0.7, 0.985, 1, 0.97, 1, 0.985, 0.45]) {
      await probe.evaluate((value, ratio) => { value.state.phase = `drag-${ratio}` }, ratio)
      await page.mouse.move(track.x + track.width / 2, thumbCenter(ratio), { steps: 12 })
      await scroll().evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    }
    await probe.evaluate(value => { value.state.phase = 'hold-middle' })
    heldTop = (await metrics()).top
    await settleLayout()
    settledTop = (await metrics()).top
    await probe.evaluate(value => { value.checkpoint(); value.state.phase = 'released-middle' })
    await page.mouse.up()
    await expect(bar).not.toHaveClass(/is-dragging/)
    await settleLayout()
    released = await metrics()
    await probe.evaluate(value => value.checkpoint())
  } finally {
    await page.mouse.up()
    const diagnostic = await probe.evaluate(value => {
      value.stop()
      return { initial: value.initial, events: value.events, frames: value.frames }
    })
    // The run tray is allowed to appear after release, but never while the
    // pointer owns the track. No other layout change may resize this viewport.
    viewportHeights = [diagnostic.initial.client, ...diagnostic.frames.map(frame =>
      frame.phase === 'released-middle' ? frame.client + frame.trayHeight - diagnostic.initial.trayHeight : frame.client)]
    scrollbarDiagnostics.push({ label, ...diagnostic })
    console.log('SCROLLBAR_DIAGNOSTIC', JSON.stringify({
      label,
      pointerEvents: diagnostic.events.filter(event => /^(pointerdown|pointercancel|pointerup|mousedown|mouseup)$/.test(String(event.type))).map(event => event.type),
      mouseMoves: diagnostic.events.filter(event => event.type === 'mousemove').length,
      programmaticWrites: diagnostic.events.filter(event => event.type === 'scrollTop-write').length,
      skippedPaintEvents: diagnostic.events.filter(event => event.type === 'contentvisibilityautostatechange').length,
      frameCount: diagnostic.frames.length,
      heightRange: [Math.min(...diagnostic.frames.map(frame => frame.height)), Math.max(...diagnostic.frames.map(frame => frame.height))],
      viewportRange: [Math.min(...diagnostic.frames.map(frame => frame.client)), Math.max(...diagnostic.frames.map(frame => frame.client))],
      dragViewportRange: [Math.min(...viewportHeights), Math.max(...viewportHeights)],
      footerRange: [Math.min(...diagnostic.frames.map(frame => frame.footerHeight)), Math.max(...diagnostic.frames.map(frame => frame.footerHeight))]
    }))
    await probe.dispose()
  }
  expect(Math.abs(settledTop - heldTop), 'holding a scrollbar drag must not pull the reader elsewhere').toBeLessThanOrEqual(4)
  if (!released) throw new Error('Missing released scrollbar geometry')
  expect(released.top, 'the overlay scrollbar must move away from the top').toBeGreaterThan(100)
  expect(released.gap, 'the drag must finish away from the live tail').toBeGreaterThan(100)
  expect(Math.abs(released.top - heldTop), 'releasing the scrollbar in the middle must preserve the reading position').toBeLessThanOrEqual(4)
  await expect(latest()).toBeVisible()
  expect(Math.max(...viewportHeights) - Math.min(...viewportHeights),
    `${label}: only dragging the scrollbar must not resize its viewport`).toBeLessThanOrEqual(1)
}
async function setWindow(width: number, height: number): Promise<void> {
  await app!.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(size.width, size.height); window.show(); window.focus()
  }, { width, height })
  await expect.poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width, height })
}

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'work-follow-profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: `http://127.0.0.1:${address.port}`,
    remoteWorkspaceRoot: workspaceRoot, autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, thinkingMode: 'off', appearance: 'light' }))
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
    'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`, '--force-device-scale-factor=1'], cwd: root, env })
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
  await setWindow(1440, 900)
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
})
test.afterEach(async ({}, info) => {
  if (page && !page.isClosed()) {
    geometry.push({ label: 'after-test', ...await metrics().catch(() => ({})) })
    if (info.status !== info.expectedStatus) {
      const path = info.outputPath('work-follow-failure.png')
      await page.screenshot({ path }); await info.attach('失败时滚动位置', { path, contentType: 'image/png' })
    }
  }
  const path = info.outputPath('work-follow-receipts.json')
  writeFileSync(path, JSON.stringify({ chats, roots, geometry, scrollbarDiagnostics, errors }, null, 2))
  await info.attach('滚动几何与HTTP回执', { path, contentType: 'application/json' })
  expect(errors).toEqual([])
})
test.afterAll(async () => {
  try { await app?.close() }
  finally {
    server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
    if (fixture) {
      const target = resolve(fixture)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('work-follow-profile-')) throw new Error(`Unsafe fixture cleanup: ${target}`)
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    if (existsSync(fixtureRoot) && !lstatSync(fixtureRoot).isSymbolicLink() && readdirSync(fixtureRoot).length === 0) rmdirSync(fixtureRoot)
  }
})

test('Work live tail survives pending cards, viewport and composer changes while explicit reading stays put', async ({}, info) => {
  await work().getByRole('button', { name: '新任务', exact: true }).click()
  await work().getByRole('textbox', { name: '任务目标', exact: true }).fill('准备一段完整结果，随后核对滚动跟随')
  await work().getByRole('button', { name: '开始任务', exact: true }).click()
  await expect.poll(() => chats.length).toBe(1)
  await expect(conversation()).toContainText('FOLLOW_BASELINE_60')
  await expect.poll(async () => (await metrics()).height - (await metrics()).client).toBeGreaterThan(800)
  await expectBottom('completed-baseline')
  const completedMessage = conversation().locator('.work-message--assistant').filter({ has: page.locator('.work-message__process-toggle') }).first()
  const processToggle = completedMessage.getByRole('button', { name: '展开过程', exact: true })
  await expect(processToggle).toBeVisible()
  await processToggle.click()
  await expect(completedMessage).toHaveAttribute('data-process-expanded', 'true')
  await expect(completedMessage.locator('.work-message__process-viewport')).toBeVisible()
  await expect(completedMessage).toContainText('FOLLOW_PROCESS_STAGE_3')
  const stageToggles = completedMessage.locator('.work-process-section__toggle')
  await expect(stageToggles).toHaveCount(4)
  for (const toggle of await stageToggles.all()) {
    if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  }
  await settleLayout()
  await latest().click()
  await expectBottom('completed-expanded-process')
  await dragOverlayScrollbar('completed-expanded-process')
  await latest().click()
  await expectBottom('completed-after-scrollbar')
  await composer().fill('继续核对，需要确认时先等我选择')
  await composer().press('Enter')
  await expect.poll(() => chats.length).toBe(2)
  await expect(conversation()).toContainText('FOLLOW_ACTIVE')
  await expectBottom('active-before-permission')
  appendContent(`\n\n${paragraphs('FOLLOW_SECOND_LONG', 45)}`)
  await expect(conversation()).toContainText('FOLLOW_SECOND_LONG_45')
  await expectBottom('active-long-second-turn')
  await dragOverlayScrollbar('active-long-second-turn')
  await conversation().getByRole('button', { name: '停止任务', exact: true }).click({ trial: true })
  await page.screenshot({ path: info.outputPath('scroll-controls-wide.png') })
  await latest().click()
  await expectBottom('active-after-scrollbar')

  const beforePermission = await metrics()
  requestPermission()
  const card = conversation().locator('.work-conversation__footer .work-pending')
  await expect(card.locator('.work-permission__command')).toHaveText('fixture-only')
  await card.getByRole('button', { name: '查看命令详情', exact: true }).click()
  await expect(card).toContainText('FOLLOW_SAFETY_CONFIRM')
  await expect(conversation().locator('.work-conversation__scroll .work-pending')).toHaveCount(0)
  await expect(card.getByRole('button', { name: '拒绝', exact: true })).toBeEnabled()
  await expect.poll(async () => (await metrics()).client).toBeLessThan(beforePermission.client - 40)
  await expectBottom('permission-arrived')
  await expect(card.getByRole('button', { name: '允许执行', exact: true })).toBeInViewport({ ratio: 1 })

  const beforeResize = await metrics()
  await setWindow(1120, 720)
  await expect.poll(async () => (await metrics()).client).toBeLessThan(beforeResize.client - 50)
  await expectBottom('window-shorter')
  const beforeDraft = await metrics(), draft = paragraphs('未发送草稿', 8)
  await composer().fill(draft)
  await expect.poll(async () => (await metrics()).client).toBeLessThan(beforeDraft.client - 70)
  await expectBottom('composer-grows')
  await composer().fill('')
  await expect.poll(async () => (await metrics()).client).toBeGreaterThan(beforeDraft.client - 10)
  await expectBottom('composer-clears')
  await card.getByRole('button', { name: '拒绝', exact: true }).click()
  await expect.poll(() => chats.length).toBe(3)
  expect(chats[2].toolResponse).toMatchObject({ requestId: 'follow-permission', toolCallId: 'follow-tool', name: 'execute_command', output: 'rejected' })
  await expect(card).toHaveCount(0)
  await expect(conversation()).toContainText('FOLLOW_RESUMED')
  await expectBottom('permission-answered')

  const workspace = work().getByRole('button', { name: `当前工作区：${workspaceRoot}`, exact: true })
  await workspace.click()
  await expect(page.getByRole('dialog', { name: '当前工作区', exact: true })).toBeVisible()
  await growAtBottom('FOLLOW_POPOVER_OPEN')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: '当前工作区', exact: true })).toHaveCount(0)
  await growAtBottom('FOLLOW_POPOVER_CLOSED')

  const readingTop = await wheelAway(), previousHeight = (await metrics()).height
  await conversation().getByRole('button', { name: '停止任务', exact: true }).click({ trial: true })
  await page.screenshot({ path: info.outputPath('scroll-controls-short.png') })
  appendContent(`\n\n${paragraphs('FOLLOW_WHILE_READING', 5)}`)
  await expect(conversation()).toContainText('FOLLOW_WHILE_READING_5')
  await expect.poll(async () => (await metrics()).height).toBeGreaterThan(previousHeight + 80)
  await settleLayout()
  expect(Math.abs((await metrics()).top - readingTop), 'new SSE content must not pull the reader back').toBeLessThanOrEqual(4)
  await expect(latest()).toBeVisible()

  const pausedViewport = (await metrics()).client
  await composer().fill(paragraphs('阅读期间未发送草稿', 8))
  await expect.poll(async () => (await metrics()).client).toBeLessThan(pausedViewport - 70)
  await settleLayout()
  expect(Math.abs((await metrics()).top - readingTop), 'growing the composer must preserve the reading anchor').toBeLessThanOrEqual(4)
  await expect(latest()).toBeVisible()
  await composer().fill('')
  await expect.poll(async () => (await metrics()).client).toBeGreaterThan(pausedViewport - 10)
  await settleLayout()
  expect(Math.abs((await metrics()).top - readingTop), 'clearing the draft must not resume following').toBeLessThanOrEqual(4)
  expect((await metrics()).gap).toBeGreaterThan(150)
  await expect(latest()).toBeVisible()

  // Returning by wheel is a real change of reading intent. Merely clicking the
  // explicit latest button would miss the original stuck-follow regression.
  // The trial click above deliberately moved the pointer over a floating control.
  await scroll().hover({ position: { x: 8, y: 32 } })
  await page.mouse.wheel(0, 100000)
  await expect.poll(async () => Math.abs((await metrics()).gap)).toBeLessThanOrEqual(4)
  await settleLayout()
  await growAtBottom('FOLLOW_MANUAL_BOTTOM')
  await wheelAway()
  await latest().click()
  await expectBottom('explicit-latest')
  await growAtBottom('FOLLOW_EXPLICIT_LATEST')
  expect(chats).toHaveLength(3)
})

test('Work cold history exposes all 65 messages through a bounded window without scrollbar jumps', async () => {
  if (!current) {
    await work().getByRole('button', { name: '新任务', exact: true }).click()
    await work().getByRole('textbox', { name: '任务目标', exact: true }).fill('核对冷历史记录的滚动高度')
    await work().getByRole('button', { name: '开始任务', exact: true }).click()
    await expect.poll(() => chats.length).toBe(1)
    await expect(conversation()).toContainText('FOLLOW_BASELINE_60')
    await expectBottom('cold-history-owner-created')
  }
  seedColdHistory(current!.sessionId)
  await setWindow(1440, 900)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  await expect(conversation()).toContainText('COLD_FINAL_60')
  await expectBottom('cold-history-initial-tail')
  const content = conversation().locator('.work-conversation__content')
  // The logical history must be complete even before most of it mounts.
  const initialRange = await content.evaluate(element => ({ start: element.getAttribute('data-history-start'), end: element.getAttribute('data-history-end') }))
  expect(initialRange, 'cold history must contain all 65 replayed messages').toEqual({ start: '0', end: '65' })
  await expect(conversation().locator('.work-history-load')).toHaveCount(0)
  const turns = content.locator('.conversation-turn-window')
  await expect(turns).toHaveAttribute('data-virtualized', 'true')
  await expect(turns).toHaveAttribute('data-window-count', '33')
  const probe = await scroll().evaluateHandle(element => {
    const content = element.querySelector<HTMLElement>('.work-conversation__content')!
    const started = performance.now(), state = { phase: 'cold-tail', running: true, frame: 0 }
    // Frame sampling does not force offscreen layout. Check actual intersections
    // separately, once the window settles after each wheel gesture.
    const snapshot = () => ({ at: Math.round(performance.now() - started), phase: state.phase,
      top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight,
      start: content.dataset.historyStart, end: content.dataset.historyEnd,
      messageCount: content.querySelectorAll('.work-message').length })
    const frames: Array<ReturnType<typeof snapshot>> = [], events: Array<Record<string, unknown>> = []
    const record = (event: Event): void => {
      const target = event.target instanceof Element ? event.target : null
      events.push({ ...snapshot(), type: event.type, messageId: target?.getAttribute('data-message-id'),
        ...('skipped' in event ? { skipped: event.skipped } : {}) })
    }
    content.addEventListener('contentvisibilityautostatechange', record, true)
    const initial = snapshot()
    const tick = (): void => {
      if (!state.running) return
      if (frames.length < 1200) frames.push(snapshot())
      state.frame = requestAnimationFrame(tick)
    }
    state.frame = requestAnimationFrame(tick)
    return { state, initial, frames, events, stop() {
      frames.push(snapshot()); state.running = false; cancelAnimationFrame(state.frame)
      content.removeEventListener('contentvisibilityautostatechange', record, true)
    } }
  })
  let heightRange: number[] = [], viewportRange: number[] = [], rangeKeys: string[] = [], messageCounts: number[] = []
  try {
    // Overlapping viewports must cover every row, not just move the scrollbar.
    // The first pass replaces estimates; the second must reuse the measured heights.
    for (const pass of ['cold', 'measured']) {
      const seen = new Set<string>()
      await scroll().hover()
      await probe.evaluate((value, pass) => { value.state.phase = pass }, pass)
      for (let step = 0; step < 60; step++) {
        const visible = await scroll().evaluate(element => {
          const viewport = element.getBoundingClientRect()
          return Array.from(element.querySelectorAll<HTMLElement>('.work-message[data-message-id]')).flatMap(message => {
            const rect = message.getBoundingClientRect()
            return rect.top < viewport.bottom && rect.bottom > viewport.top && message.innerText.trim() ? [message.dataset.messageId!] : []
          })
        })
        expect(visible.length, pass + ': no blank viewport').toBeGreaterThan(0)
        visible.forEach(id => seen.add(id))
        const before = await metrics()
        if (before.top <= 1) break
        await page.mouse.wheel(0, -Math.floor(before.client * 0.6))
        await settleLayout()
        expect((await metrics()).top, pass + ': wheel must advance toward the first row').toBeLessThan(before.top)
      }
      expect((await metrics()).top).toBeLessThanOrEqual(1)
      expect([...seen].sort()).toEqual(history.map(row => row.id).sort())
      await expect(content.locator('[data-message-id="cold-introduction"]')).toBeInViewport()
      if (pass === 'cold') {
        await latest().click()
        await expectBottom('cold-history-measured-tail')
      }
    }
  } finally {
    const diagnostic = await probe.evaluate(value => {
      value.stop()
      return { initial: value.initial, events: value.events, frames: value.frames }
    })
    const samples = [diagnostic.initial, ...diagnostic.frames]
    const measured = samples.filter(frame => frame.phase === 'measured')
    heightRange = [Math.min(...measured.map(frame => frame.height)), Math.max(...measured.map(frame => frame.height))]
    viewportRange = [Math.min(...samples.map(frame => frame.client)), Math.max(...samples.map(frame => frame.client))]
    rangeKeys = [...new Set(samples.map(frame => `${frame.start}:${frame.end}`))]
    messageCounts = [...new Set(samples.map(frame => frame.messageCount))]
    scrollbarDiagnostics.push({ label: 'cold-history', ...diagnostic })
    console.log('COLD_HISTORY_DIAGNOSTIC', JSON.stringify({ heightRange, viewportRange, rangeKeys, messageCounts,
      frameCount: diagnostic.frames.length, skippedPaintEvents: diagnostic.events.length }))
    await probe.dispose()
  }
  await expect(content).toHaveAttribute('data-history-start', '0')
  await expect(content).toHaveAttribute('data-history-end', '65')
  await expect(conversation()).toContainText('COLD_INTRODUCTION')
  await settleLayout()
  geometry.push({ label: 'cold-history-at-top', ...await metrics() })
  expect(rangeKeys, 'scrolling alone must preserve the complete history range').toEqual(['0:65'])
  expect(Math.min(...messageCounts)).toBeGreaterThan(0)
  expect(Math.max(...messageCounts), 'at most 24 mounted turns of 2 messages').toBeLessThanOrEqual(48)
  expect(viewportRange[1] - viewportRange[0], 'scrolling cold history must not resize the viewport').toBeLessThanOrEqual(1)
  expect(heightRange[0]).toBeGreaterThan(viewportRange[1])
  expect(heightRange[1] - heightRange[0], 'scrolling measured history must not change the total content height').toBeLessThanOrEqual(2)
  await latest().click()
  await expectBottom('cold-history-return-latest')
  await expect(conversation()).toContainText('COLD_FINAL_60')
  expect(await turns.locator('[data-window-turn]').count()).toBeLessThanOrEqual(24)
  await dragOverlayScrollbar('cold-history-complete-transcript')
})

async function loadCodeHistory(layout: 'virtual' | 'single-reply'): Promise<void> {
  if (!current) {
    await work().getByRole('button', { name: '新任务', exact: true }).click()
    await work().getByRole('textbox', { name: '任务目标', exact: true }).fill('核对屏幕外代码块与内联预览减负')
    await work().getByRole('button', { name: '开始任务', exact: true }).click()
    await expect.poll(() => chats.length).toBeGreaterThanOrEqual(1)
    await expectBottom('offscreen-owner-created')
  }
  const sessionId = current!.sessionId
  if (activeStream && !activeStream.writableEnded) {
    publish({ run: updateRun({ status: 'succeeded', finishedAt: Date.now(), pending: [] }) })
    activeStream.end('data: [DONE]\n\n'); activeStream = undefined
  }
  history.length = 0; roots.length = 0; projection.length = 0; admissions.clear()
  const createdAt = Date.now() - 3600000
  const topHtmlDoc = [
    '```html',
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><meta name="aether-preview-height" content="220"><title>Offscreen Preview</title></head>',
    '<body><main id="offscreen-html-root"><h1>OFFSCREEN_HTML_READY</h1></main></body>',
    '</html>',
    '```',
  ].join('\n')
  const makeCodeReply = (index: number): string => [
    `OFFSCREEN_CODE_TURN_${index}：以下为历史代码示例。`,
    '',
    '```ts',
    `// Comment line ${index}: italic comment must not alter block height`,
    `export function summarizeTurn${index}(values: readonly number[]): number {`,
    `  const total = values.reduce((acc, item) => acc + item, ${index})`,
    '  return total > 0 ? total : 0',
    '}',
    '```',
    ...(index === 1 ? ['', topHtmlDoc] : []),
  ].join('\n')
  // Keep all 23 samples in both cases. Grouping them into one answer isolates
  // the deferred renderer from the separate lifetime of a virtualized turn.
  const count = layout === 'virtual' ? 24 : 2
  for (let index = 1; index <= count; index++) {
    const timestamp = createdAt + index * 1000
    const run: RootRun = { schemaVersion: 1, runId: `offscreen-run-${index}`, sessionId, turnId: `offscreen-turn-${index}`,
      userMessageId: `offscreen-user-${index}`, assistantMessageId: `offscreen-assistant-${index}`, seq: index, version: 1,
      status: 'succeeded', modelId, pending: [], workspacePaths: [workspaceRoot],
      createdAt: timestamp, updatedAt: timestamp + 20, startedAt: timestamp, finishedAt: timestamp + 20 }
    const text = index === count ? paragraphs('OFFSCREEN_TAIL', 60) : layout === 'virtual' ? makeCodeReply(index)
      : Array.from({ length: 23 }, (_, i) => makeCodeReply(i + 1)).join('\n\n')
    const metadata = { rootRunId: run.runId, turnId: run.turnId }
    history.push(
      { id: run.userMessageId, role: 'user', content: `OFFSCREEN_REQ_${index}`, conversationId: run.turnId, createdAt: timestamp, metadata },
      { id: run.assistantMessageId, role: 'assistant', content: text, conversationId: run.turnId, createdAt: timestamp + 20,
        metadata: { ...metadata, finalResult: { schemaVersion: 1, sessionId, turnId: run.turnId, runId: run.runId,
          assistantMessageId: run.assistantMessageId, text, publishedAt: timestamp + 20, items: [] } } },
    )
    roots.push(run)
  }
  current = roots.at(-1)

  await setWindow(1440, 900)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  await expect(conversation()).toContainText('OFFSCREEN_TAIL_60')
  await expectBottom('offscreen-initial-tail')
}

async function scrollCodeHistoryToTop(heightSamples?: number[]): Promise<void> {
  const box = await scroll().boundingBox()
  if (!box) throw new Error('Missing scroll viewport for offscreen code test')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let step = 0; step < 30; step++) {
    await page.mouse.wheel(0, -900)
    await settleLayout()
    const currentMetrics = await metrics()
    heightSamples?.push(currentMetrics.height)
    if (currentMetrics.top <= 1) break
  }
  expect((await metrics()).top).toBeLessThanOrEqual(1)
}

test('Virtualized history wakes the first code and HTML preview only near the viewport and releases both at the tail', async () => {
  await loadCodeHistory('virtual')
  const turns = conversation().locator('.conversation-turn-window')
  await expect(turns).toHaveAttribute('data-window-count', '24')
  await expect(turns).toHaveAttribute('data-virtualized', 'true')
  const first = turns.locator('[data-message-id="offscreen-assistant-1"]')
  await expect(first).toHaveCount(0)
  await expect(turns.locator('iframe')).toHaveCount(0)
  await scrollCodeHistoryToTop()
  await expect(first.locator('.md-code').first()).toHaveAttribute('data-highlight-state', 'highlighted')
  await expect(first.locator('.hljs-keyword').first()).toBeVisible()
  await expect(first.frameLocator('iframe.inline-preview__frame').locator('#offscreen-html-root h1')).toHaveText('OFFSCREEN_HTML_READY')
  await settleLayout()
  const measured = (await metrics()).height
  await latest().click()
  await expectBottom('offscreen-virtual-return-tail')
  await expect(first).toHaveCount(0)
  await expect(turns.locator('iframe')).toHaveCount(0)
  expect(Math.abs((await metrics()).height - measured)).toBeLessThanOrEqual(2)
})

test('Offscreen code blocks defer highlight and HTML previews hibernate without scrollHeight jumps', async () => {
  await loadCodeHistory('single-reply')

  // Topmost code block and HTML preview start far above viewport: code block must stay plain text
  // (deferred) and HTML preview must stay hibernated (no iframe mounted yet).
  const firstCodeBlock = conversation().locator('.md-code').first()
  await expect(firstCodeBlock).toHaveAttribute('data-highlight-state', 'deferred')
  await expect(firstCodeBlock.locator('.hljs-keyword')).toHaveCount(0)
  const firstHtmlPreview = conversation().locator('[data-inline-preview="html"]').first()
  await expect(firstHtmlPreview.locator('[data-inline-preview-hibernated="true"]')).toHaveCount(1)
  await expect(firstHtmlPreview.locator('iframe')).toHaveCount(0)

  const initialHeight = (await metrics()).height
  const firstCodeHeightBefore = await firstCodeBlock.evaluate(el => Math.round(el.getBoundingClientRect().height))
  const firstHtmlHeightBefore = await firstHtmlPreview.evaluate(el => Math.round(el.getBoundingClientRect().height))

  // Sample scrollHeight across the entire upward scroll to the top.
  const heightSamples: number[] = [initialHeight]
  await scrollCodeHistoryToTop(heightSamples)

  // Once near/in viewport, code block upgrades to syntax highlight and HTML preview mounts iframe.
  await expect(firstCodeBlock).toHaveAttribute('data-highlight-state', 'highlighted', { timeout: 10_000 })
  await expect(firstCodeBlock.locator('.hljs-keyword').first()).toBeVisible()
  await expect(firstHtmlPreview.locator('iframe.inline-preview__frame')).toBeVisible({ timeout: 10_000 })
  await expect(firstHtmlPreview.frameLocator('iframe.inline-preview__frame').locator('#offscreen-html-root h1')).toHaveText('OFFSCREEN_HTML_READY')

  await settleLayout()
  const finalHeight = (await metrics()).height
  heightSamples.push(finalHeight)
  const firstCodeHeightAfter = await firstCodeBlock.evaluate(el => Math.round(el.getBoundingClientRect().height))
  const firstHtmlHeightAfter = await firstHtmlPreview.evaluate(el => Math.round(el.getBoundingClientRect().height))

  console.log('OFFSCREEN_OPT_DIAGNOSTIC', JSON.stringify({
    minHeight: Math.min(...heightSamples),
    maxHeight: Math.max(...heightSamples),
    firstCodeHeightBefore,
    firstCodeHeightAfter,
    firstHtmlHeightBefore,
    firstHtmlHeightAfter,
  }))

  expect(Math.max(...heightSamples) - Math.min(...heightSamples), 'scrollHeight must stay stable while upgrading offscreen code blocks and previews').toBeLessThanOrEqual(2)
  expect(Math.abs(firstCodeHeightAfter - firstCodeHeightBefore), 'code block height must stay identical after syntax highlight upgrade').toBeLessThanOrEqual(1)
  expect(Math.abs(firstHtmlHeightAfter - firstHtmlHeightBefore), 'HTML preview card height must stay identical when waking from hibernation').toBeLessThanOrEqual(1)

  // Returning to the tail must hibernate the far-offscreen HTML preview again without height jumps.
  await latest().click()
  await expectBottom('offscreen-return-tail')
  await expect(firstHtmlPreview.locator('[data-inline-preview-hibernated="true"]')).toHaveCount(1, { timeout: 10_000 })
  await expect(firstHtmlPreview.locator('iframe')).toHaveCount(0)
  expect(Math.abs((await metrics()).height - initialHeight), 'hibernating HTML preview back offscreen must preserve exact height').toBeLessThanOrEqual(2)
})
