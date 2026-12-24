/** Real Electron + authenticated HTTP: execution duration excludes idle gaps,
 * survives history reload, advances only for active runs, and shares the same
 * semantics in the default workspace. Percentage rows disclose exact tokens and their
 * denominator by hover/keyboard in both themes. Side details remain readable
 * outside the owning popup and stay inside resized viewports. Build before running. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { SubagentRunV1 } from '../src/shared/subagent'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const token = 'usage-duration-token', model = 'usage-duration-model', longModel = 'deepseek-v4.1-flash-1017-extended-preview', now = Date.now()
const settled = 'work-usage-three-turns', live = 'work-usage-live-turn', long = 'work-usage-long-turn', unknown = 'work-usage-unknown', partial = 'work-usage-partial', withSubagent = 'work-usage-subagent-turn'
const durationOnly = 'work-usage-duration-only', cacheOnly = 'work-usage-cache-only', empty = 'work-usage-empty'
const titles = new Map([[settled, '三个简短回合'], [live, '继续执行的会话'], [long, '超过三十分钟的会话'], [unknown, '缺少计时的历史'], [partial, '部分计时的历史'], [withSubagent, '含子代理与长模型名'],
  [durationOnly, '只有耗时'], [cacheOnly, '只有缓存分项'], [empty, '无用量和计时']])
const prompts = ['你是谁', '项目需要生成 Excel 和文档、PPT', '你好']
const histories = new Map<string, EngineHistoryRow[]>(), roots = new Map<string, RootRun[]>(), subagentRunsBySession = new Map<string, SubagentRunV1[]>()
const errors: string[] = [], requests: string[] = []
let app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = '', source = ''
let activeStream: ServerResponse | undefined, eventSequence = 0
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const latestRun = (id: string): RootRun | undefined => roots.get(id)?.at(-1)

function appendRun(id: string, index: number, start: number | undefined, finish: number | undefined, status: RootRun['status'],
  overrides?: Pick<EngineHistoryRow, 'usage'>): void {
  const at = start ?? now - 120_000
  const run: RootRun = { schemaVersion: 1, runId: `${id}-root-${index}`, sessionId: id,
    turnId: `${id}-turn-${index}`, userMessageId: `${id}-user-${index}`, assistantMessageId: `${id}-assistant-${index}`,
    seq: index, version: status === 'running' ? 1 : 2, status, modelId: model, pending: [],
    createdAt: at, updatedAt: finish ?? at, workspacePaths: ['/remote/usage-test'],
    ...(start === undefined ? {} : { startedAt: start }), ...(finish === undefined ? {} : { finishedAt: finish }) }
  roots.set(id, [...(roots.get(id) ?? []), run])
  const metadata = { rootRunId: run.runId }, conversationId = run.turnId
  const usage = overrides ? overrides.usage : {
    promptTokens: 7000, completionTokens: index === 3 ? 400 : 300, totalTokens: index === 3 ? 7400 : 7300,
    systemPromptTokens: 1400, messagesTokens: 2800, toolResultsTokens: 1400, builtinToolsTokens: 700,
    mcpToolsTokens: 350, skillTokens: 350, cacheHitTokens: 4200, cacheMissTokens: 2800, reasoningTokens: 100
  }
  const rows: EngineHistoryRow[] = [
    { id: run.userMessageId, role: 'user', content: prompts[index - 1] ?? '继续处理', conversationId, metadata, createdAt: at },
    { id: run.assistantMessageId, role: 'assistant', content: status === 'running' ? 'LIVE_EXECUTION' : `FINAL_${id}_${index}`,
      conversationId, metadata, createdAt: finish ?? at, usage }
  ]
  histories.set(id, [...(histories.get(id) ?? []), ...rows])
}

function closeStream(): void {
  if (activeStream && !activeStream.destroyed && !activeStream.writableEnded) activeStream.end('data: [DONE]\n\n')
  activeStream = undefined
}

function resetHistory(): void {
  closeStream(); histories.clear(); roots.clear(); subagentRunsBySession.clear(); eventSequence = 0
  for (const id of [settled, live, partial]) {
    // Nearly seven hours separate the first question from the last answer,
    // while each root really ran for ten seconds.
    for (const [index, offset] of [-7 * 3600_000, -3 * 3600_000, -600_000].entries())
      appendRun(id, index + 1, now + offset, now + offset + 10_000, 'succeeded')
  }
  appendRun(live, 4, now - 5000, undefined, 'running')
  appendRun(long, 1, now - (31 * 60_000), now, 'succeeded')
  appendRun(unknown, 1, undefined, undefined, 'succeeded')
  appendRun(partial, 4, undefined, undefined, 'succeeded')
  appendRun(durationOnly, 1, now - 7000, now, 'succeeded', {})
  appendRun(cacheOnly, 1, undefined, undefined, 'succeeded', { usage: { cacheHitTokens: 1200 } })
  appendRun(empty, 1, undefined, undefined, 'succeeded', {})
  const start = now - 22_000, finish = now
  const subRunRoot: RootRun = {
    schemaVersion: 1, runId: `${withSubagent}-root-1`, sessionId: withSubagent,
    turnId: `${withSubagent}-turn-1`, userMessageId: `${withSubagent}-user-1`, assistantMessageId: `${withSubagent}-assistant-1`,
    seq: 1, version: 2, status: 'succeeded', modelId: longModel, pending: [],
    createdAt: start, updatedAt: finish, startedAt: start, finishedAt: finish, workspacePaths: ['/remote/usage-test']
  }
  const childRun: SubagentRunV1 = {
    schemaVersion: 1, tenantId: 'usage-duration-tenant', runId: `${withSubagent}-child-1`,
    parentSessionId: withSubagent, rootSessionId: withSubagent, childSessionId: `${withSubagent}-child-session-1`,
    parentConversationId: subRunRoot.turnId, parentMessageId: `${withSubagent}-call-1`, parentToolCallId: `${withSubagent}-tool-1`,
    status: 'succeeded', task: '核对子代理明细', description: '子代理用量拆解', modelId: longModel, agentName: '执行', lastSeq: 2,
    createdAt: start + 1000, startedAt: start + 1000, updatedAt: finish - 1000, finishedAt: finish - 1000, durationMs: 20_000,
    usage: { inputTokens: 18_000, cacheReadTokens: 12_000, outputTokens: 2_000, totalTokens: 20_000 },
    toolCalls: [], resultSummary: '子代理已完成'
  }
  const metadata = { rootRunId: subRunRoot.runId, turnId: subRunRoot.turnId }
  roots.set(withSubagent, [subRunRoot])
  subagentRunsBySession.set(withSubagent, [childRun])
  histories.set(withSubagent, [
    { id: subRunRoot.userMessageId, role: 'user', content: '核对子代理与长模型名', conversationId: subRunRoot.turnId, metadata, createdAt: start },
    { id: childRun.parentMessageId, role: 'assistant', content: '', conversationId: subRunRoot.turnId, metadata, createdAt: start + 1000,
      toolCall: { id: childRun.parentToolCallId, name: 'subagent_start', args: { task: childRun.task } } },
    { id: `result-${childRun.runId}`, role: 'tool', content: childRun.resultSummary ?? '', conversationId: subRunRoot.turnId,
      toolCallId: childRun.parentToolCallId, success: true, createdAt: finish - 1000, metadata: { ...metadata, subagent: childRun } },
    { id: subRunRoot.assistantMessageId, role: 'assistant', content: '子代理与模型名校验完成。', modelId: longModel,
      conversationId: subRunRoot.turnId, metadata, createdAt: finish,
      usage: { promptTokens: 78_000, completionTokens: 2_000, totalTokens: 80_000, cacheHitTokens: 60_000 } }
  ])
}

function finishLive(): void {
  const previous = latestRun(live)
  if (!previous || !activeStream) throw new Error('The live execution has not subscribed')
  const run: RootRun = { ...previous, status: 'succeeded', version: 2, updatedAt: now + 10_000, finishedAt: now + 10_000 }
  roots.set(live, [...roots.get(live)!.slice(0, -1), run])
  histories.set(live, histories.get(live)!.map(row => row.id === run.assistantMessageId ? { ...row, content: 'LIVE_FINISHED', createdAt: run.finishedAt } : row))
  const payload: ChatSsePayload = { run }
  activeStream.write(`id: ${run.runId}:${++eventSequence}\ndata: ${JSON.stringify(payload)}\n\n`)
  closeStream()
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  requests.push(`${request.method} ${path} ${id}`)
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  let raw = ''; for await (const chunk of request) raw += chunk.toString()
  const input: unknown = raw ? JSON.parse(raw) : {}
  const run = latestRun(id), rows = histories.get(id) ?? []
  if (path === '/api/v1/workspace/bind') {
    const workspaceRoot = input && typeof input === 'object' && 'workspaceRoot' in input ? input.workspaceRoot : '/remote/usage-test'
    response.end(envelope({ workspaceRoot })); return
  }
  if (path === '/api/v1/chat/stream') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (id === live && run?.status === 'running') {
      if (activeStream && !activeStream.destroyed && !activeStream.writableEnded) throw new Error('Duplicate live execution subscription')
      activeStream = response
      response.flushHeaders()
      response.once('close', () => { if (activeStream === response) activeStream = undefined })
    } else response.end('data: [DONE]\n\n')
    return
  }
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user')
    const anchor = url.searchParams.get('anchorMessageId'), limit = Number(url.searchParams.get('limit') ?? 2)
    const start = anchor ? users.findIndex(row => row.id === anchor) : Math.max(0, users.length - limit)
    if (start < 0) { response.writeHead(404).end(JSON.stringify({ code: 40400, message: 'Unknown display anchor', data: null })); return }
    const selected = users.slice(start, start + limit)
    const begin = selected.length ? rows.findIndex(row => row.id === selected[0].id) : 0
    const next = users[start + selected.length]
    const end = next ? rows.findIndex(row => row.id === next.id) : rows.length
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows.slice(begin, end),
      loadedTurnIds: selected.map(row => row.id), revision: `${id}-${rows.length}-${run?.version ?? 0}`,
      mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/codegraph/activate' && request.method === 'POST') { response.end(envelope({ leaseRequired: false })); return }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') { response.end(envelope({ text: '[]' })); return }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation: ${request.method} ${path}`)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'d'.repeat(64)}`, protocolVersion: 1,
      toolProfiles: ['general', 'code'], subagentSchemaVersion: 1, instanceId: 'usage-duration' }
    : path === '/api/v1/models' ? [
      { id: model, modelId: model, provider: 'openai', displayName: '耗时核对模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } },
      { id: longModel, modelId: longModel, provider: 'openai', displayName: longModel, isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }
    ]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: run?.status === 'running' ? 'live' : 'persisted',
      eventId: run?.status === 'running' ? `${run.runId}:${eventSequence}` : null, finished: run?.status !== 'running',
      history: rows, projection: [], run, runs: roots.get(id) ?? [], subagentRuns: subagentRunsBySession.get(id) ?? [], todos: [], changes: [], commandJobs: [],
      ...(id === withSubagent ? {
        sessionUsage: { promptTokens: 78_000, completionTokens: 2_000, totalTokens: 80_000, cacheHitTokens: 60_000 },
        sessionSubagentUsage: { totalTokens: 20_000, count: 1, unknown: 0 }
      } : {}) }
    : path === '/api/v1/chat/status' ? { running: run?.status === 'running', finished: run?.status !== 'running', run,
      lastEventId: run?.status === 'running' ? `${run.runId}:${eventSequence}` : null }
    : path === '/api/v1/chat/runs' ? { runs: roots.get(id) ?? [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [...titles].map(([sessionId, title]) => ({ sessionId, title, lastAt: now, messageCount: histories.get(sessionId)?.length ?? 0 }))
    : path === '/api/v1/chat/admission/context' ? { protocolVersion: 1, tenantId: 'usage-duration-tenant', sessionId: id,
      namespace: { id: 'usage-duration-db', generation: 'one' },
      transport: { toolProfile: request.headers['x-aether-tool-profile'] === 'code' ? 'code' : 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: null, predecessor: null }
    : path === '/api/v1/workspace/directory' ? { root: '/remote/usage-test', bindingEpoch: `binding-${id}`, entries: [] }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const meter = (owner = work()): Locator => owner.locator('.usage-meter')
const time = (owner = work()): Locator => meter(owner).locator('.usage-meter__time')
const popover = (): Locator => page.getByRole('dialog', { name: '会话用量明细', exact: true })
const detailRow = (label: string, owner: Locator = popover()): Locator => owner.locator('.usage-detail__row--interactive').filter({ has: page.getByText(label, { exact: true }) })
const detailTip = (label: string): Locator => page.getByRole('tooltip', { name: `${label}用量详情`, exact: true })
async function hoverUsageDetail(row: Locator, owner: Locator): Promise<void> {
  // Reopened panels can appear under the previous pointer position. Enter the
  // row afresh so this tests hover, not a transient browser mouse-boundary event.
  await page.mouse.move(0, 0)
  await expect(owner).toBeVisible()
  await expect(row).toBeVisible()
  // Popover entry animation briefly scales its rows. Wait for the layout to
  // settle before asking Playwright to verify a stable pointer target.
  await expect.poll(async () => {
    const first = await row.boundingBox()
    if (!first) return null
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const second = await row.boundingBox()
    return second ? JSON.stringify([first.x, first.y, first.width, first.height]) === JSON.stringify([second.x, second.y, second.width, second.height]) : false
  }).toBe(true)
  await row.hover()
}

async function detailGeometry(tip: Locator, owner: Locator = popover()) {
  const [detail, surface, viewport] = await Promise.all([
    tip.boundingBox(), owner.boundingBox(), page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  ])
  if (!detail || !surface) throw new Error('Usage detail and owning popup must both be visible')
  return { detail, surface, viewport }
}

async function expectDetailInViewport(tip: Locator, owner: Locator = popover()): Promise<void> {
  const { detail, viewport } = await detailGeometry(tip, owner)
  expect(detail.x).toBeGreaterThanOrEqual(7)
  expect(detail.y).toBeGreaterThanOrEqual(7)
  expect(detail.x + detail.width).toBeLessThanOrEqual(viewport.width - 7)
  expect(detail.y + detail.height).toBeLessThanOrEqual(viewport.height - 7)
}

async function expectSideDetail(tip: Locator, owner: Locator = popover(), side?: 'left' | 'right'): Promise<void> {
  await expect(tip).toHaveAttribute('data-placement', /^(left|right)$/)
  const { detail, surface, viewport } = await detailGeometry(tip, owner)
  const expectedSide = side ?? (viewport.width - surface.x - surface.width >= detail.width + 14 ? 'right' : 'left')
  await expect(tip).toHaveAttribute('data-placement', expectedSide)
  // A visible gap proves the tooltip clears the whole card, including its padding.
  const gap = expectedSide === 'left' ? surface.x - detail.x - detail.width : detail.x - surface.x - surface.width
  expect(gap).toBeGreaterThan(0)
  await expectDetailInViewport(tip, owner)
}

async function readHoveredDetail(tip: Locator, owner: Locator = popover()): Promise<void> {
  const { detail } = await detailGeometry(tip, owner)
  await page.mouse.move(detail.x + detail.width / 2, detail.y + detail.height / 2, { steps: 4 })
  // Observe longer than the pointer-leave grace period: a reader must be able
  // to cross the gap and remain over the detail without it disappearing.
  await page.waitForTimeout(250)
  await expect(tip).toBeVisible()
  await expect(owner).toBeVisible()
}

async function setAppearance(appearance: 'light' | 'dark'): Promise<void> {
  await page.getByRole('complementary', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('tab', { name: '外观', exact: true }).click()
  await settings.getByRole('radio', { name: appearance === 'light' ? '浅色' : '深色', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance)
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  // A closing modal is removed from the accessibility tree before its retained
  // surface unmounts. Wait for that exit before opening another popup.
  await expect(page.getByRole('dialog', { name: '设置', exact: true, includeHidden: true })).toHaveCount(0)
}

async function setUsageVisibility(visible: boolean): Promise<void> {
  await page.getByRole('complementary', { name: '应用导航', exact: true }).getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings.getByRole('region', { name: '会话显示', exact: true })).toBeVisible()
  const toggle = settings.getByRole('switch', { name: '显示会话用量', exact: true })
  if ((await toggle.getAttribute('aria-checked')) !== String(visible)) await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', String(visible))
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '设置', exact: true, includeHidden: true })).toHaveCount(0)
}

async function expectPercentages(): Promise<void> {
  await expect(popover().locator('.usage-popover__total-value')).toHaveText('22k')
  await expect(popover().locator('.usage-popover__total-value')).toHaveAttribute('title', '22,000 tokens')
  for (const [label, tokens, percentage] of [
    ['累计输入 Prompt', '21k', '95.5%'], ['缓存命中', '12.6k', '60%'], ['缓存未命中', '8.4k', '40%'], ['输出 Completion', '1k', '4.5%']
  ]) {
    await expect(detailRow(label)).toHaveAttribute('tabindex', '0')
    await expect(detailRow(label).locator('.usage-detail__tokens')).toHaveText(tokens)
    await expect(detailRow(label).locator('.usage-detail__value')).toHaveText(percentage)
  }
  const alignment = await popover().evaluate(container => {
    const rows = Array.from(container.querySelectorAll<HTMLElement>('.usage-detail__row--interactive'))
    return rows.map(row => {
      const tokensEl = row.querySelector<HTMLElement>('.usage-detail__tokens')
      const pctEl = row.querySelector<HTMLElement>('.usage-detail__value')
      const tokensRect = tokensEl?.getBoundingClientRect()
      const pctRect = pctEl?.getBoundingClientRect()
      return {
        tokensRight: tokensRect ? Math.round(tokensRect.right) : -1,
        pctLeft: pctRect ? Math.round(pctRect.left) : -1,
        pctRight: pctRect ? Math.round(pctRect.right) : -1
      }
    })
  })
  expect(alignment.length).toBeGreaterThanOrEqual(4)
  for (const item of alignment) {
    expect(Math.abs(item.tokensRight - alignment[0].tokensRight)).toBeLessThanOrEqual(1)
    expect(Math.abs(item.pctLeft - alignment[0].pctLeft)).toBeLessThanOrEqual(1)
    expect(Math.abs(item.pctRight - alignment[0].pctRight)).toBeLessThanOrEqual(1)
  }
  for (const hiddenLabel of [
    '系统提示词', '对话历史', '工具结果', '内置工具说明', 'MCP 工具说明', '技能 Prompt', '知识库 RAG', '其中推理'
  ]) {
    await expect(detailRow(hiddenLabel)).toHaveCount(0)
  }
}

async function focusDetail(label: string, exact: string, basis: string, denominator: string, percentage: string): Promise<void> {
  // Establish keyboard modality so the real focus-visible path opens details.
  await page.mouse.move(0, 0); await page.keyboard.press('Tab'); await detailRow(label).focus()
  await expect(detailRow(label)).toBeFocused()
  const tip = detailTip(label)
  await expect(tip).toBeVisible()
  await expect(tip.locator('.usage-detail-tip__amount')).toHaveText(`${exact} tokens`)
  await expect(tip).toContainText(`计算基数：${denominator} tokens`)
  await expect(tip).toContainText(new RegExp(`占${basis}\\s*${percentage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  await page.keyboard.press('Escape')
  await expect(tip).toHaveCount(0)
  await expect(popover()).toBeVisible()
  await expect(detailRow(label)).toBeFocused()
}

async function seed(): Promise<void> {
  resetHistory()
  await page.clock.setFixedTime(now)
  const tasks = [...titles].map(([id, title]) => ({ id, title, status: id === live ? 'running' : 'done', draft: '', mentions: [],
    createdAt: now - 7 * 3600_000, updatedAt: now, workspacePath: '/remote/usage-test', modelId: model, attachments: [], sources: [] }))
  await page.evaluate(async ({ key, tasks, activeTaskId }) => {
    window.dispatchEvent(new Event('blur'))
    await new Promise<void>((resolve, reject) => {
      const opening = indexedDB.open('aether-turn-output', 1)
      opening.onupgradeneeded = () => { opening.result.createObjectStore('turns', { keyPath: ['source', 'sessionId', 'turnId'] }) }
      opening.onerror = () => reject(opening.error)
      opening.onsuccess = () => {
        const db = opening.result
        db.transaction('turns', 'readwrite').objectStore('turns').put({ source: 'legacy', sessionId: 'legacy', turnId: 'legacy', firstOutputMs: 900 })
        db.close()
        resolve()
      }
    })
    const state = { tasks, activeTaskId, homeSources: [] }
    localStorage.setItem(key, JSON.stringify(state))
    if (window.aether?.storage?.set(key, state)) window.aether.storage.flush()
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }))
  }, { key: storageKey, tasks, activeTaskId: settled })
  await page.reload()
  await expect(work().getByRole('heading', { name: titles.get(settled)!, exact: true })).toBeVisible()
  await expect(meter().locator('.usage-meter__tokens')).toHaveText('22k')
  await expect.poll(() => page.evaluate(async () =>
    (await indexedDB.databases()).some(database => database.name === 'aether-turn-output')
  )).toBe(false)
}

async function selectTask(id: string): Promise<void> {
  await work().locator(`.work-sidebar__task-row[data-task-id="${id}"] .work-sidebar__task`).click()
  await expect(work().getByRole('heading', { name: titles.get(id)!, exact: true })).toBeVisible()
}

test.describe.serial('会话累计执行用时', () => {
  test.beforeAll(async () => {
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    source = engineStorageKey({ mode: 'remote', baseUrl: origin }); storageKey = 'aether.work.state.v1:' + encodeURIComponent(source)
    mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'usage-duration-profile-'))
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin,
      remoteWorkspaceRoot: '/remote/usage-test', autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: model, appearance: 'dark', thinkingMode: 'off' }))
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
      'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 900); window.show(); window.focus() })
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  })
  test.beforeEach(seed)
  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus && page && !page.isClosed()) {
      const path = info.outputPath('usage-duration-failure.png')
      await page.screenshot({ path }); await info.attach('失败时页面', { path, contentType: 'image/png' })
    }
    await info.attach('usage-duration-http', { body: JSON.stringify({ errors, requests }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([])
  })
  test.afterAll(async () => {
    closeStream()
    try { await app?.close() }
    finally {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtureRoot || !basename(target).startsWith('usage-duration-profile-')) throw new Error(`Unsafe cleanup: ${target}`)
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('显示用量时保留运行时间，重载保持 Token 总量', async ({}, info) => {
    await expect(meter().locator('.usage-meter__trigger svg[data-icon="usage-meter"]')).toBeVisible()
    await expect(work().locator('.turn-usage__trigger').last().locator('svg[data-icon="usage-meter"]')).toBeVisible()
    await expect(time()).toHaveText('30秒')
    await meter().locator('button').click()
    await expect(popover()).toContainText('已加载 3 轮')
    await expect(popover().locator('.usage-popover__head .usage-popover__meta')).toHaveText('已加载 3 轮 · 累计 30秒')
    await expect(popover().locator('.usage-popover__total-value')).toHaveAttribute('title', '22,000 tokens')
    await popover().screenshot({ path: info.outputPath('session-usage-duration-corrected.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    await page.reload()
    await expect(time()).toHaveText('30秒')
    await expect(meter().locator('.usage-meter__tokens')).toHaveText('22k')
  })

  test('设置隐藏用量明细后短会话不显示运行时间，并在重新加载后保持', async () => {
    await setUsageVisibility(false)
    await expect(meter()).toHaveCount(0)
    await expect(work().locator('.turn-usage--duration-only')).toHaveCount(0)
    await page.reload()
    await expect(work().getByRole('heading', { name: titles.get(settled)!, exact: true })).toBeVisible()
    await expect(meter()).toHaveCount(0)
    await expect(work().locator('.turn-usage--duration-only')).toHaveCount(0)
    await setUsageVisibility(true)
    await expect(meter()).toBeVisible()
  })

  test('隐藏用量时仅保留超过三十分钟的中文运行时间', async () => {
    await setUsageVisibility(false)
    await selectTask(long)
    await expect(meter()).toHaveCount(0)
    const durationOnly = work().locator('.turn-usage--duration-only')
    await expect(durationOnly).toHaveText('31分00秒')
    await expect(durationOnly).toHaveAttribute('aria-label', '本轮使用时间 31分00秒')
    await setUsageVisibility(true)
    await expect(meter()).toBeVisible()
    await expect(work().locator('.turn-usage__time')).toHaveText('31分00秒')
  })

  test('新一轮仅增加本轮执行时间，终态后时钟前进不再增加', async () => {
    await selectTask(live)
    await expect.poll(() => Boolean(activeStream)).toBe(true)
    await expect(time()).toHaveText('35秒')
    await page.clock.setFixedTime(now + 10_000)
    await expect(time()).toHaveText('45秒')
    finishLive()
    await expect(work().getByRole('button', { name: '发送', exact: true })).toBeVisible()
    await expect(time()).toHaveText('45秒')
    await page.clock.setFixedTime(now + 4 * 3600_000)
    await meter().locator('button').click()
    await expect(popover()).toContainText('已加载 4 轮')
    await expect(popover().locator('.usage-popover__head .usage-popover__meta')).toHaveText('已加载 4 轮 · 累计 45秒')
    await expect(time()).toHaveText('45秒')
    await page.keyboard.press('Escape')
    await selectTask(settled)
    await expect(time()).toHaveText('30秒')
    await selectTask(live)
    await expect(time()).toHaveText('45秒')
  })

  test('缺少可靠起止时间不沿用另一会话用时，部分计时明确为已知部分', async () => {
    await selectTask(unknown)
    await expect(meter().locator('.usage-meter__tokens')).toHaveText('7.3k')
    await expect(time()).toHaveCount(0)
    await meter().locator('button').click()
    await expect(popover()).toContainText('已加载 1 轮')
    await expect(popover().locator('.usage-popover__head .usage-popover__meta')).toHaveAttribute('title', /部分历史记录缺少起止时间/)
    await page.keyboard.press('Escape')
    await selectTask(partial)
    await expect(time()).toHaveText('≥30秒')
    await meter().locator('button').click()
    await expect(popover()).toContainText('已加载 4 轮')
    await expect(popover().locator('.usage-popover__head .usage-popover__meta')).toHaveText('已加载 4 轮 · 累计 ≥30秒')
    await page.keyboard.press('Escape')
    await selectTask(settled)
    await expect(time()).toHaveText('30秒')
  })

  test('已结束问答省略空字段，但保留可查看的耗时和明细', async () => {
    const trigger = work().locator('.turn-usage__trigger')
    const fields = trigger.locator('.turn-usage__text > span')
    const dialog = page.getByRole('dialog', { name: '本次问答用量', exact: true })

    await selectTask(durationOnly)
    await expect(fields).toHaveText(['7秒'])
    expect(await fields.evaluate(node => getComputedStyle(node, '::before').content)).toMatch(/^(none|normal)$/)
    await trigger.click()
    await expect(dialog.getByText('总 Token 未报告', { exact: true })).toBeVisible()
    await expect(dialog.getByText('首次 Token 等待', { exact: true })).toHaveCount(0)
    await expect(dialog.getByText('平均 Token 速度', { exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')

    await selectTask(cacheOnly)
    await expect(fields).toHaveText(['问答用量'])
    await trigger.click()
    await hoverUsageDetail(detailRow('缓存命中', dialog), dialog)
    await expect(detailTip('缓存命中').locator('.usage-detail-tip__amount')).toHaveText('1,200 tokens')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    await selectTask(empty)
    await expect(work().locator('.work-message--assistant')).toContainText(`FINAL_${empty}_1`)
    await expect(trigger).toHaveCount(0)
  })

  test('明暗主题的用量行默认显示占比，悬停与键盘详情说明精确量和分母', async ({}, info) => {
    for (const appearance of ['light', 'dark'] as const) {
      await setAppearance(appearance)
      await meter().locator('button').click()
      await expectPercentages()
      await page.mouse.move(0, 0)
      await expect(page.getByRole('tooltip')).toHaveCount(0)
      const listPath = info.outputPath(`usage-percentage-list-${appearance}.png`)
      await popover().screenshot({ path: listPath, animations: 'disabled' })
      await info.attach(`默认用量占比列表 ${appearance}`, { path: listPath, contentType: 'image/png' })
      const input = detailRow('累计输入 Prompt')
      await input.hover()
      const tip = detailTip('累计输入 Prompt')
      await expect(tip).toBeVisible()
      await expect(tip.locator('.usage-detail-tip__amount')).toHaveText('21,000 tokens')
      await expect(tip).toContainText(/占总用量\s*95\.5%/)
      await expect(tip).toContainText('计算基数：22,000 tokens')
      await expectSideDetail(tip, popover(), 'left')
      await readHoveredDetail(tip)
      const path = info.outputPath(`usage-percentage-${appearance}.png`)
      await page.screenshot({ path, animations: 'disabled' })
      await info.attach(`用量占比与精确明细 ${appearance}`, { path, contentType: 'image/png' })
      await page.keyboard.press('Escape')
      await expect(tip).toHaveCount(0); await expect(popover()).toBeVisible()
      await focusDetail('缓存命中', '12,600', '累计输入', '21,000', '60%')
      await focusDetail('输出 Completion', '1,000', '总用量', '22,000', '4.5%')
      await page.keyboard.press('Escape')
      await expect(popover()).toHaveCount(0)
      await expect(meter().locator('.usage-meter__tokens')).toHaveText('22k')
      await expect(time()).toHaveText('30秒')
    }
  })

  test('用量详情适应应用最小窗口，恢复宽窗后在单轮卡片右侧显示', async ({}, info) => {
    if (!app) throw new Error('Missing Electron fixture')
    const original = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return { minimum: window.getMinimumSize(), content: window.getContentSize() }
    })
    try {
      // Exercise the application's supported minimum, and read the content
      // viewport because native window bounds can include platform frame insets.
      const narrow = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]
        const [minimumWidth, minimumHeight] = window.getMinimumSize()
        window.setSize(minimumWidth, Math.max(minimumHeight, window.getSize()[1]))
        return window.getContentSize()
      })
      expect(narrow[0]).toBeLessThan(original.content[0])
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(narrow[0])
      const trigger = work().locator('.turn-usage__trigger').last()
      await trigger.click()
      const turn = page.getByRole('dialog', { name: '本次问答用量', exact: true })
      await expect(turn).toBeVisible()
      await hoverUsageDetail(detailRow('累计输入 Prompt', turn), turn)
      const tip = detailTip('累计输入 Prompt')
      await expect(tip).toBeVisible()
      const { detail, surface, viewport } = await detailGeometry(tip, turn)
      const sideFits = surface.x >= detail.width + 14 || viewport.width - surface.x - surface.width >= detail.width + 14
      if (sideFits) await expectSideDetail(tip, turn)
      else await expect(tip).toHaveAttribute('data-placement', /^(above|below)$/)
      await expectDetailInViewport(tip, turn)
      await expect(tip).toContainText('7,000 tokens')
      await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog', { name: '本次问答用量', exact: true, includeHidden: true })).toHaveCount(0)
      await app.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1])
      }, original.content)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(original.content[0])
      // Resizing moves the trigger away from the pointer. Start outside the
      // reopened panel so the same row receives a fresh pointer-enter event.
      await page.mouse.move(0, 0)
      await trigger.click()
      await expect(turn).toBeVisible()
      await hoverUsageDetail(detailRow('累计输入 Prompt', turn), turn)
      await expect(tip).toBeVisible()
      await expectSideDetail(tip, turn, 'right')
      await readHoveredDetail(tip, turn)
      const path = info.outputPath('work-turn-usage-right-side.png')
      await page.screenshot({ path, animations: 'disabled' })
      await info.attach('Work 单轮用量右侧详情', { path, contentType: 'image/png' })
    } finally {
      await app.evaluate(({ BrowserWindow }, saved) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setContentSize(saved.content[0], saved.content[1])
      }, original)
      await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
    }
  })

  test('子代理独立配色并展示悬停口径与单轮明细，长模型名宽窗不截断且窄窗不溢出', async ({}, info) => {
    if (!app) throw new Error('Missing Electron fixture')
    const original = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      return { content: window.getContentSize(), minimum: window.getMinimumSize() }
    })
    try {
      await selectTask(withSubagent)
      const footer = work().locator('.work-message__reply-actions').last()
      const turnTrigger = footer.locator('.turn-usage__trigger')
      const turnDialog = page.getByRole('dialog', { name: '本次问答用量', exact: true })
      const speed = turnTrigger.locator('.turn-usage__speed')
      await expect(turnTrigger.locator('.turn-usage__tokens + .turn-usage__time')).toBeVisible()
      await expect(speed).toHaveCount(0)
      const wideMetrics = await footer.evaluate(element => {
        const spans = Array.from(element.querySelectorAll<HTMLElement>('.turn-usage__text > span'))
        const tops = spans.map(node => node.getBoundingClientRect().top)
        return { lineSpread: Math.max(...tops) - Math.min(...tops), rowOverflow: element.scrollWidth - element.clientWidth }
      })
      expect(wideMetrics.lineSpread).toBeLessThanOrEqual(2)
      expect(wideMetrics.rowOverflow).toBeLessThanOrEqual(1)

      const expectModelName = async (): Promise<void> => {
        const value = turnDialog.locator('.usage-detail__row--model .usage-detail__value')
        await expect(value).toBeVisible()
        await expect(value).toHaveText(longModel)
        await expect.poll(() => value.evaluate(node => Math.max(
          node.scrollWidth - node.clientWidth, node.scrollHeight - node.clientHeight
        ))).toBeLessThanOrEqual(1)
      }

      const expectSubagentBreakdownRows = async (dialog: Locator, tag: string): Promise<void> => {
        const outputRow = detailRow('输出 Completion', dialog)
        const subagentRow = detailRow('子代理', dialog)
        const subInputRow = dialog.locator('.usage-detail__row--interactive[aria-label^="子代理 · 输入 Input："]')
        const subCacheRow = dialog.locator('.usage-detail__row--interactive[aria-label^="子代理 · 缓存命中："]')
        const subOutputRow = dialog.locator('.usage-detail__row--interactive[aria-label^="子代理 · 输出 Output："]')
        await expect(outputRow).toBeVisible()
        await expect(subagentRow).toBeVisible()
        await expect(subagentRow.locator('.usage-detail__value')).toHaveText('20%')
        await expect(subInputRow).toBeVisible()
        await expect(subInputRow.locator('.usage-detail__value')).toHaveText('90%')
        await expect(subCacheRow).toBeVisible()
        await expect(subCacheRow.locator('.usage-detail__value')).toHaveText('66.7%')
        await expect(subOutputRow).toBeVisible()
        await expect(subOutputRow.locator('.usage-detail__value')).toHaveText('10%')

        const layout = await dialog.evaluate(container => {
          const outputBar = container.querySelector('.usage-detail__bar--output')
          const subagentBar = container.querySelector('.usage-detail__bar--subagent')
          const subRow = container.querySelector<HTMLElement>('.usage-detail__row--interactive[aria-label^="子代理："]')
          const inputRow = container.querySelector<HTMLElement>('.usage-detail__row--interactive[aria-label^="子代理 · 输入 Input："]')
          const cacheRow = container.querySelector<HTMLElement>('.usage-detail__row--interactive[aria-label^="子代理 · 缓存命中："]')
          const outRow = container.querySelector<HTMLElement>('.usage-detail__row--interactive[aria-label^="子代理 · 输出 Output："]')
          return {
            outputColor: outputBar ? getComputedStyle(outputBar).backgroundColor : '',
            subagentColor: subagentBar ? getComputedStyle(subagentBar).backgroundColor : '',
            subPad: subRow ? parseFloat(getComputedStyle(subRow).paddingLeft) : -1,
            inputPad: inputRow ? parseFloat(getComputedStyle(inputRow).paddingLeft) : -1,
            cachePad: cacheRow ? parseFloat(getComputedStyle(cacheRow).paddingLeft) : -1,
            outPad: outRow ? parseFloat(getComputedStyle(outRow).paddingLeft) : -1,
            rowGap: parseFloat(getComputedStyle(container.querySelector('.usage-detail--percentages')!).rowGap),
            rowStyles: Array.from(container.querySelectorAll<HTMLElement>('.usage-detail__row--interactive')).map(row => {
              const style = getComputedStyle(row)
              return { background: style.backgroundColor, border: style.borderTopStyle, minHeight: parseFloat(style.minHeight) }
            })
          }
        })
        expect(layout.outputColor).not.toBe('')
        expect(layout.subagentColor).not.toBe('')
        expect(layout.subagentColor).not.toBe(layout.outputColor)
        expect(layout.inputPad).toBeGreaterThan(layout.subPad)
        expect(layout.cachePad).toBeGreaterThan(layout.inputPad)
        expect(layout.outPad).toBe(layout.inputPad)
        expect(layout.rowGap).toBeLessThanOrEqual(1)
        for (const row of layout.rowStyles) {
          expect(row.background).toBe('rgba(0, 0, 0, 0)')
          expect(row.border).toBe('none')
          expect(row.minHeight).toBeLessThanOrEqual(24)
        }

        await hoverUsageDetail(subagentRow, dialog)
        const tip = detailTip('子代理')
        await expect(tip).toBeVisible()
        await expect(tip.locator('.usage-detail-tip__amount')).toHaveText('20,000 tokens')
        await expect(tip).toContainText(/占总用量\s*20%/)
        await expect(tip).toContainText('计算基数：100,000 tokens')
        await expect(tip).toContainText('输入 Input')
        await expect(tip).toContainText('18,000 tokens')
        await expect(tip).toContainText('缓存命中')
        await expect(tip).toContainText('12,000 tokens')
        await expect(tip).toContainText('输出 Output')
        await expect(tip).toContainText('2,000 tokens')
        await expect(tip).toContainText('子代理总消耗（含子代理输入、缓存与输出），主代理输入与输出不含此项。')
        await expectSideDetail(tip, dialog)

        await subCacheRow.hover()
        const cacheTip = detailTip('子代理 · 缓存命中')
        await expect(cacheTip).toBeVisible()
        await expect(cacheTip.locator('.usage-detail-tip__amount')).toHaveText('12,000 tokens')
        await expect(cacheTip).toContainText(/占子代理输入\s*66\.7%/)
        await expect(cacheTip).toContainText('计算基数：18,000 tokens')
        await expectSideDetail(cacheTip, dialog)

        const path = info.outputPath(`subagent-usage-detail-${tag}.png`)
        await page.screenshot({ path, animations: 'disabled' })
        await info.attach(`子代理独立配色与明细 ${tag}`, { path, contentType: 'image/png' })
      }

      for (const appearance of ['light', 'dark'] as const) {
        await setAppearance(appearance)
        await turnTrigger.click()
        await expectModelName()
        await expectSubagentBreakdownRows(turnDialog, `turn-${appearance}`)
        await page.keyboard.press('Escape')
        await page.keyboard.press('Escape')
        await expect(turnDialog).toHaveCount(0)

        await meter().locator('button').click()
        const sessionDialog = popover()
        await expect(sessionDialog).toBeVisible()
        await expectSubagentBreakdownRows(sessionDialog, `session-${appearance}`)
        await page.keyboard.press('Escape')
        await page.keyboard.press('Escape')
        await expect(sessionDialog).toHaveCount(0)
      }

      await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(520, 600)
        window.setContentSize(560, 900)
      })
      await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(560)
      await footer.scrollIntoViewIfNeeded()
      await expect(turnTrigger.locator('.turn-usage__tokens + .turn-usage__time')).toBeVisible()
      await expect(speed).toHaveCount(0)
      const narrowMetrics = await footer.evaluate(element => {
        const row = element.getBoundingClientRect()
        const scroll = element.closest('.work-conversation__scroll')!
        const fields = Array.from(element.querySelectorAll<HTMLElement>('.turn-usage, .message__action, .turn-usage__text > span'))
        return {
          rowOverflow: element.scrollWidth - element.clientWidth,
          scrollOverflow: scroll.scrollWidth - scroll.clientWidth,
          fieldsInside: fields.every(node => {
            const rect = node.getBoundingClientRect()
            return rect.left >= row.left - 1 && rect.right <= row.right + 1 && rect.bottom <= row.bottom + 1
          })
        }
      })
      expect(narrowMetrics.rowOverflow).toBeLessThanOrEqual(1)
      expect(narrowMetrics.scrollOverflow).toBeLessThanOrEqual(1)
      expect(narrowMetrics.fieldsInside).toBe(true)
      await turnTrigger.click()
      await expectModelName()
    } finally {
      await app.evaluate(({ BrowserWindow }, saved) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(saved.minimum[0], saved.minimum[1])
        window.setContentSize(saved.content[0], saved.content[1])
      }, original)
      await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
    }
  })
})
