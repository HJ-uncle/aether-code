/**
 * Pure tests for next-step recommendation extraction, strict JSON parsing,
 * model selection, detail formatting, and in-memory session store lifecycle.
 */
import { expect, test, afterEach } from 'vitest'
import type { ChatMessage } from '../../renderer/src/core/engine/useChat'
import type { EngineModel } from '../../renderer/src/core/engine/models'
import { resolveUtilityChatModel } from '../../renderer/src/core/engine/model-selection'
import {
  buildNextStepUserPrompt,
  canRequestNextStepSuggestions,
  extractCompletedNextStepContext,
  extractNextStepContextForMessage,
  formatRecommendationDetail,
  isUnsentUserAction,
  NEXT_STEP_MANUAL_SYSTEM_PROMPT,
  NEXT_STEP_SYSTEM_PROMPT,
  parseNextStepRecommendationsStrict,
  stableNextStepAnswerKey
} from '../../renderer/src/features/conversation/next-step-recommendations'
import {
  clearAllNextStepRecommendations,
  deleteNextStepRecommendations,
  getManualNextStepSnapshot,
  getNextStepSnapshot,
  hydrateNextStepRecommendations,
  invalidateNextStepRecommendations,
  nextStepEngineScope,
  nextStepScopeKey,
  requestManualNextStepRecommendations,
  requestNextStepRecommendations,
  retryNextStepRecommendations,
  setNextStepCacheForTest,
  setNextStepGeneratorForTest,
  type NextStepCacheBridge
} from '../../renderer/src/features/conversation/next-step-store'
import { replayMessages } from '../../renderer/src/core/engine/chat-history'
import { restoreChatSnapshot, type ChatRecoverySnapshot } from '../../renderer/src/core/engine/chat-recovery'
import { engineStorageKey } from '../../renderer/src/core/engine/source'
import { sessionConnectionPresentation } from '../../renderer/src/features/conversation/shared/session-connection-presentation'
import { visibleQueueEntries } from '../../renderer/src/features/conversation/next-turn-queue'
import type { NextTurnQueueState } from '../next-turn-queue'

function msg(id: string, role: ChatMessage['role'], content: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    role,
    content,
    thinking: '',
    tools: [],
    items: content ? [{ kind: 'content', text: content }] : [],
    status: 'done',
    createdAt: 100,
    ...overrides
  }
}

afterEach(() => {
  setNextStepGeneratorForTest(undefined)
  setNextStepCacheForTest(undefined)
  clearAllNextStepRecommendations()
})

test('parseNextStepRecommendationsStrict parses fenced JSON, filters user actions, truncates and deduplicates', () => {
  const raw = '```json\n' + JSON.stringify([
    { id: 'a', label: '  给出悬停底色候选  ', userMessage: '请给出几档模型菜单悬停底色的候选方案，先只出方案不改代码。' },
    { id: 'b', label: '我打开页面确认', userMessage: '我打开页面确认一下深色主题下的对比度。' },
    { id: 'a', label: '重复 id', userMessage: '这条因为 id 重复应被丢弃。' },
    { id: 'c', label: '重复消息', userMessage: '请给出几档模型菜单悬停底色的候选方案，先只出方案不改代码。' },
    { id: 'd', label: '评估深色下对比度'.repeat(4), userMessage: '请评估深色模式下菜单悬停底色的对比度，说明文字与图标的可读性。' },
    { id: 'e', label: '第三条', userMessage: '请对比浅色与深色主题下的悬停色差异。' },
    { id: 'f', label: '第四条超限', userMessage: '最多保留三条建议，这条应截断。' }
  ]) + '\n```'

  const parsed = parseNextStepRecommendationsStrict(raw)
  expect(parsed).toHaveLength(3)
  expect(parsed[0]).toEqual({
    id: 'a',
    label: '给出悬停底色候选',
    userMessage: '请给出几档模型菜单悬停底色的候选方案，先只出方案不改代码。'
  })
  expect(parsed[1].id).toBe('d')
  expect(parsed[1].label.length).toBeLessThanOrEqual(24)
  expect(parsed[2].id).toBe('e')
})

test('parseNextStepRecommendationsStrict distinguishes legal empty array from invalid or all-filtered responses', () => {
  expect(parseNextStepRecommendationsStrict('[]')).toEqual([])
  expect(() => parseNextStepRecommendationsStrict('not json')).toThrow()
  expect(() => parseNextStepRecommendationsStrict(JSON.stringify([
    { id: 'bad', label: '自行验证', userMessage: '我刷新页面确认效果是否正常。' }
  ]))).toThrow()
  expect(isUnsentUserAction('打开页面查看深色模式效果')).toBe(true)
  expect(isUnsentUserAction('请按方案一实施修改')).toBe(false)
})

test('extractCompletedNextStepContext collects up to 5 previous completed rounds and skips incomplete or image turns', () => {
  const messages: ChatMessage[] = []
  for (let i = 1; i <= 7; i += 1) {
    messages.push(msg(`u-${i}`, 'user', `第 ${i} 轮提问`, { conversationId: `t-${i}` }))
    messages.push(msg(`a-${i}`, 'assistant', `<think>思考内容</think>第 ${i} 轮答复`, { conversationId: `t-${i}` }))
  }
  const context = extractCompletedNextStepContext(messages, 'session-1')
  expect(context).not.toBeNull()
  expect(context!.messageId).toBe('a-7')
  expect(context!.userPrompt).toBe('第 7 轮提问')
  expect(context!.assistantResponse).toBe('第 7 轮答复')
  expect(context!.previousRounds).toHaveLength(5)
  expect(context!.previousRounds[0].userPrompt).toBe('第 2 轮提问')
  expect(context!.answerKey).toBe(
    stableNextStepAnswerKey(context!.previousRounds, context!.userPrompt, context!.assistantResponse)
  )

  const prompt = buildNextStepUserPrompt(context!)
  expect(prompt).toContain('【同一对话历史（仅背景，由旧到新）】')
  expect(prompt).toContain('【当前轮用户请求】\n第 7 轮提问')
  expect(prompt).not.toContain('思考内容')

  const aborted = [...messages.slice(0, -1), msg('a-7', 'assistant', '中断', { status: 'aborted', conversationId: 't-7' })]
  expect(extractCompletedNextStepContext(aborted, 'session-1')).toBeNull()

  const imageTurn = [
    msg('u-img', 'user', '画一只猫', { conversationId: 't-img' }),
    msg('a-img', 'assistant', '已生成图片', {
      conversationId: 't-img',
      run: {
        schemaVersion: 1,
        runId: 'r-1',
        turnId: 't-img',
        sessionId: 'session-1',
        status: 'succeeded',
        version: 1,
        seq: 1,
        requestConfig: { modelKind: 'image' },
        pending: []
      } as ChatMessage['run']
    })
  ]
  expect(extractCompletedNextStepContext(imageTurn, 'session-1')).toBeNull()
})

test('resolveUtilityChatModel prefers chat utility model and resolves gateway record id', () => {
  const models: EngineModel[] = [
    { id: 'gw-rec-1', tenantId: 't', provider: 'gateway:wuzu', modelId: 'gpt-4o-mini', modelKind: 'chat', isEnabled: true } as EngineModel,
    { id: 'img-rec-1', tenantId: 't', provider: 'openai', modelId: 'gpt-image-1', modelKind: 'image', isEnabled: true } as EngineModel,
    { id: 'chat-rec-1', tenantId: 't', provider: 'openai', modelId: 'deepseek-chat', modelKind: 'chat', isEnabled: true } as EngineModel
  ]
  const catalog = { models, loaded: true }

  expect(resolveUtilityChatModel(catalog, ['deepseek-chat', 'gw-rec-1'])).toBe('deepseek-chat')
  expect(resolveUtilityChatModel(catalog, ['', 'gpt-image-1', 'gw-rec-1'])).toBe('gw-rec-1')
  expect(resolveUtilityChatModel(catalog, ['', 'gpt-image-1'])).toBeUndefined()
  const disabled = { ...models[2], isEnabled: false }
  const unavailable = { ...models[2], credentialStatus: 'unavailable' as const }
  for (const chat of [disabled, unavailable]) {
    expect(resolveUtilityChatModel({ ...catalog, models: [models[0], chat] }, [chat.id, 'gw-rec-1'],
      { requireEnabled: true })).toBe('gw-rec-1')
  }
  expect(resolveUtilityChatModel({ models: [], loaded: false }, ['unknown'], { requireEnabled: true })).toBeUndefined()
})

test('formatRecommendationDetail splits inline numbered items and preserves code blocks', () => {
  const paragraphs = formatRecommendationDetail('请按以下范围整理：1）浅色主题 2）深色主题。要求：先不改代码。')
  expect(paragraphs).toEqual([
    '请按以下范围整理：\n1） 浅色主题\n2） 深色主题。',
    '要求：先不改代码。'
  ])
})

test('in-memory store handles caching, invalidation, error retry, and single-flight deduplication', async () => {
  const scope = '1:local:session-a'
  const context = extractCompletedNextStepContext(
    [msg('u-1', 'user', '修复菜单悬停颜色'), msg('a-1', 'assistant', '已改为浅灰背景。')],
    'session-a'
  )!

  let calls = 0
  setNextStepGeneratorForTest(async () => {
    calls += 1
    if (calls === 1) throw new Error('network failed')
    return {
      text: JSON.stringify([
        { id: '1', label: '评估深色下对比度', userMessage: '请评估深色主题下的菜单悬停底色对比度。' }
      ])
    }
  })

  await requestNextStepRecommendations(scope, { context })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('error')
  expect(getNextStepSnapshot(scope, 'a-1').notice).toBe('下一步建议暂未生成')

  // Repeated non-forced requests for the same failed answerKey must not auto-retry.
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(1)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('error')

  await retryNextStepRecommendations(scope, 'a-1')
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('ready')
  expect(getNextStepSnapshot(scope, 'a-1').items).toHaveLength(1)

  // Cached hit should not call generator again.
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)

  // Invalidation clears recommendations and prevents re-generation for the same answerKey.
  invalidateNextStepRecommendations(scope)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('idle')
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)
})

test('a transient busy phase can resume the same answer without reviving an explicitly invalidated answer', async () => {
  const scope = '1:local:session-resume'
  const context = extractCompletedNextStepContext(
    [msg('u-1', 'user', '整理当前方案'), msg('a-1', 'assistant', '方案已整理完成。')],
    'session-resume'
  )!
  let resolveGeneration: (() => void) | undefined
  let calls = 0
  setNextStepGeneratorForTest(async () => {
    calls += 1
    if (calls === 1) {
      await new Promise<void>(resolve => { resolveGeneration = resolve })
      throw new Error('stale response')
    }
    return { text: JSON.stringify([{ id: '1', label: '继续完善方案', userMessage: '请继续完善当前方案。' }]) }
  })

  const first = requestNextStepRecommendations(scope, { context })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('pending')
  invalidateNextStepRecommendations(scope, undefined, { resumePending: true })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('idle')
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('ready')
  resolveGeneration?.()
  await first
  expect(getNextStepSnapshot(scope, 'a-1').items[0].label).toBe('继续完善方案')

  invalidateNextStepRecommendations(scope, undefined, { resumePending: true })
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'a-1').items[0].label).toBe('继续完善方案')

  invalidateNextStepRecommendations(scope)
  invalidateNextStepRecommendations(scope, undefined, { resumePending: true })
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('idle')
})

test('stableNextStepAnswerKey ignores streaming vs replay whitespace differences without collapsing distinct text', () => {
  const streamed = extractCompletedNextStepContext(
    [
      msg('u-1', 'user', '检查菜单悬停色'),
      msg('a-1', 'assistant', '第一段结论。第二段补充。')
    ],
    'session-ws'
  )!
  const replayed = extractCompletedNextStepContext(
    [
      msg('u-1', 'user', '检查菜单悬停色'),
      msg('a-1-persisted', 'assistant', '第一段结论。\n\n第二段补充。')
    ],
    'session-ws'
  )!
  const changed = extractCompletedNextStepContext(
    [
      msg('u-1', 'user', '检查菜单悬停色'),
      msg('a-1-other', 'assistant', '第一段结论。\n\n另一段结论。')
    ],
    'session-ws'
  )!

  expect(streamed.answerKey).toBe(replayed.answerKey)
  expect(streamed.answerKey).not.toBe(changed.answerKey)
})

test('in-flight request rebinds messageId when history replay replaces optimistic message id', async () => {
  const scope = '1:local:session-rebind'
  const optimisticContext = extractCompletedNextStepContext(
    [msg('u-1', 'user', '排查闪烁问题'), msg('assistant-optimistic', 'assistant', '第一段说明。第二段结论。')],
    'session-rebind'
  )!
  const replayedContext = extractCompletedNextStepContext(
    [msg('u-1', 'user', '排查闪烁问题'), msg('assistant-persisted', 'assistant', '第一段说明。\n\n第二段结论。')],
    'session-rebind'
  )!
  expect(replayedContext.answerKey).toBe(optimisticContext.answerKey)

  let releaseFirst!: () => void
  let calls = 0
  setNextStepGeneratorForTest(async () => {
    calls += 1
    if (calls === 1) {
      await new Promise<void>(resolve => { releaseFirst = resolve })
      throw new Error('temporary failure')
    }
    return {
      text: JSON.stringify([{ id: 'retry-ok', label: '按方案修复', userMessage: '请按排查方案实施修复。' }])
    }
  })

  const first = requestNextStepRecommendations(scope, { context: optimisticContext })
  expect(getNextStepSnapshot(scope, 'assistant-optimistic').phase).toBe('pending')

  // History replay arrives mid-flight with a persisted messageId and normalized whitespace.
  const deduped = requestNextStepRecommendations(scope, { context: replayedContext })
  expect(calls).toBe(1)
  expect(getNextStepSnapshot(scope, 'assistant-persisted').phase).toBe('pending')
  expect(getNextStepSnapshot(scope, 'assistant-optimistic').phase).toBe('idle')

  releaseFirst()
  await Promise.all([first, deduped])
  expect(getNextStepSnapshot(scope, 'assistant-persisted').phase).toBe('error')

  // Manual retry on the rebound persisted messageId succeeds with updated lastParams.
  await retryNextStepRecommendations(scope, 'assistant-persisted')
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'assistant-persisted').phase).toBe('ready')
  expect(getNextStepSnapshot(scope, 'assistant-persisted').items[0].id).toBe('retry-ok')
})

test('sessionConnectionPresentation leaves initial connecting to the inline placeholder and shows faults immediately', () => {
  const scope = { source: 1, sessionId: 'session-conn', viewEpoch: 1 }
  expect(sessionConnectionPresentation({
    ready: false, sessionId: 'session-conn', source: 1, connection: null, active: false
  })).toEqual({ label: '引擎尚未就绪，可以先编辑草稿', busy: false, retry: false })

  // 首次读取由正文的「正在读取任务…」占位负责，顶部不再出现第二个加载提示。
  expect(sessionConnectionPresentation({
    ready: true, sessionId: 'session-conn', source: 1,
    connection: { scope, phase: 'connecting', failures: 0 }, active: false
  })).toBeNull()

  expect(sessionConnectionPresentation({
    ready: true, sessionId: 'session-conn', source: 1,
    connection: { scope, phase: 'retrying', failures: 1 }, active: true
  })).toEqual({ label: '连接中断，正在恢复；任务状态待确认', busy: true, retry: false })

  expect(sessionConnectionPresentation({
    ready: true, sessionId: 'session-conn', source: 1,
    connection: { scope, phase: 'blocked', failures: 3, reason: 'timeout' }, active: false
  })).toEqual({ label: '会话同步未完成，请检查连接后重试', busy: false, retry: true })

  expect(sessionConnectionPresentation({
    ready: true, sessionId: 'session-conn', source: 1,
    connection: { scope, phase: 'idle', failures: 0 }, active: false
  })).toBeNull()
})

test('visibleQueueEntries ignores retained terminal, accepted, and recovery entries', () => {
  const makeEntry = (id: string, phase: 'pending' | 'accepted' | 'terminal', recovery = false) => ({
    id,
    phase,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    envelope: {
      draft: { text: id, mentions: [], revision: 1 },
      model: { kind: 'engine-default' as const },
      resources: {},
      thinking: { kind: 'inherit' as const },
      attachments: [],
      ...(recovery ? { recovery: { runId: 'r1', attemptId: 'a1', version: 1, turnId: 't1' } } : {})
    },
    ...(phase === 'terminal' ? { outcome: 'succeeded' as const, receipt: { runId: 'r1', attemptId: 'a1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'm1' } } : {})
  })
  const state = {
    entries: [
      makeEntry('done-normal', 'terminal', false),
      makeEntry('done-recovery', 'terminal', true),
      makeEntry('active-recovery', 'accepted', true),
      makeEntry('accepted-normal', 'accepted', false),
      makeEntry('queued-normal', 'pending', false)
    ]
  } as unknown as NextTurnQueueState

  expect(visibleQueueEntries(state).map(entry => entry.id)).toEqual(['queued-normal'])
  expect(visibleQueueEntries({ entries: [makeEntry('done-normal', 'terminal', false)] } as unknown as NextTurnQueueState)).toEqual([])
})

test('persistent cache roundtrips across engine modes with consistent scope keys and deletion', async () => {
  const rows = new Map<string, { answerKey: string; status: 'active' | 'invalidated'; items: Array<{ id: string; label: string; userMessage: string }> }>()
  const ops: Array<{ op: string; engineScope: string; sessionId: string; answerKey?: string }> = []
  const assertValidPart = (value: string, name: string): void => {
    if (!value || value.length > 256) throw new Error(`invalid ${name}: ${JSON.stringify(value)}`)
  }
  const bridge: NextStepCacheBridge = {
    async read(target) {
      assertValidPart(target.engineScope, 'engineScope')
      assertValidPart(target.sessionId, 'sessionId')
      assertValidPart(target.answerKey, 'answerKey')
      ops.push({ op: 'read', ...target })
      const row = rows.get(`${target.engineScope}\0${target.sessionId}`)
      if (!row || row.answerKey !== target.answerKey) return { hit: false }
      return { hit: true, status: row.status, items: row.items }
    },
    async write(target, items) {
      assertValidPart(target.engineScope, 'engineScope')
      assertValidPart(target.sessionId, 'sessionId')
      assertValidPart(target.answerKey, 'answerKey')
      ops.push({ op: 'write', ...target })
      rows.set(`${target.engineScope}\0${target.sessionId}`, { answerKey: target.answerKey, status: 'active', items: [...items] })
    },
    async invalidate(target) {
      assertValidPart(target.engineScope, 'engineScope')
      assertValidPart(target.sessionId, 'sessionId')
      assertValidPart(target.answerKey, 'answerKey')
      ops.push({ op: 'invalidate', ...target })
      rows.set(`${target.engineScope}\0${target.sessionId}`, { answerKey: target.answerKey, status: 'invalidated', items: [] })
    },
    async deleteSession(engineScope, sessionId) {
      assertValidPart(engineScope, 'engineScope')
      assertValidPart(sessionId, 'sessionId')
      ops.push({ op: 'delete', engineScope, sessionId })
      rows.delete(`${engineScope}\0${sessionId}`)
    }
  }
  setNextStepCacheForTest(bridge)

  const cases = [
    {
      name: 'embedded without account',
      source: engineStorageKey({ mode: 'embedded', baseUrl: '' }),
      expectedScope: 'embedded',
      sessionId: 'sess-embedded'
    },
    {
      name: 'embedded with account',
      source: engineStorageKey({ mode: 'embedded', baseUrl: '', accountId: 'acc-1' }),
      expectedScope: ':account:acc-1',
      sessionId: 'sess-acc'
    },
    {
      name: 'remote without account',
      source: engineStorageKey({ mode: 'remote', baseUrl: 'https://example.com:8443/' }),
      expectedScope: 'remote:https://example.com:8443',
      sessionId: 'sess-remote'
    },
    {
      name: 'remote with account and colon session id',
      source: engineStorageKey({ mode: 'remote', baseUrl: 'https://example.com:8443/', accountId: 'acc-2' }),
      expectedScope: 'remote:https://example.com:8443:account:acc-2',
      sessionId: 'sess:colon'
    }
  ]

  let calls = 0
  setNextStepGeneratorForTest(async () => {
    calls += 1
    return {
      text: JSON.stringify([
        { id: `item-${calls}`, label: `建议${calls}`, userMessage: `请继续处理第 ${calls} 项。` }
      ])
    }
  })

  for (const item of cases) {
    ops.length = 0
    expect(nextStepEngineScope(item.source)).toBe(item.expectedScope)
    const scopeKey = nextStepScopeKey(item.source, item.sessionId, 0)
    const context = extractCompletedNextStepContext(
      [msg('u-1', 'user', `请求 ${item.name}`), msg('a-1', 'assistant', `回复 ${item.name}`)],
      item.sessionId
    )!

    await requestNextStepRecommendations(scopeKey, { context })
    // Flush fire-and-forget cache write promise.
    await Promise.resolve()
    expect(getNextStepSnapshot(scopeKey, 'a-1').phase).toBe('ready')
    expect(ops.find(op => op.op === 'write')).toEqual({
      op: 'write',
      engineScope: item.expectedScope,
      sessionId: item.sessionId,
      answerKey: context.answerKey
    })

    // Simulate app restart: clear in-memory store, then hydrate from cache without regenerating.
    const callsBeforeRestart = calls
    clearAllNextStepRecommendations()
    expect(getNextStepSnapshot(scopeKey, 'a-1').phase).toBe('idle')
    await hydrateNextStepRecommendations(scopeKey, context)
    expect(calls).toBe(callsBeforeRestart)
    expect(getNextStepSnapshot(scopeKey, 'a-1').phase).toBe('ready')
    expect(getNextStepSnapshot(scopeKey, 'a-1').items[0].id).toBe(`item-${callsBeforeRestart}`)

    // Invalidate writes a tombstone under the exact same scope and sessionId.
    invalidateNextStepRecommendations(scopeKey)
    await Promise.resolve()
    expect(ops.find(op => op.op === 'invalidate')).toEqual({
      op: 'invalidate',
      engineScope: item.expectedScope,
      sessionId: item.sessionId,
      answerKey: context.answerKey
    })

    // Delete removes the exact same record.
    deleteNextStepRecommendations(scopeKey)
    await Promise.resolve()
    expect(ops.find(op => op.op === 'delete')).toEqual({
      op: 'delete',
      engineScope: item.expectedScope,
      sessionId: item.sessionId
    })
    expect(rows.has(`${item.expectedScope}\0${item.sessionId}`)).toBe(false)
  }

  // Malformed scopeKey or invalid URI escape must be ignored safely without throwing or touching bridge.
  ops.length = 0
  const fallbackContext = extractCompletedNextStepContext(
    [msg('u-x', 'user', '测试'), msg('a-x', 'assistant', '回复')],
    'sess-x'
  )!
  await hydrateNextStepRecommendations('0:bad', fallbackContext)
  await hydrateNextStepRecommendations('0:%E0%A4%A:sess-x', fallbackContext)
  await hydrateNextStepRecommendations('0:embedded:', fallbackContext)
  expect(ops).toEqual([])
})

test('restoreChatSnapshot keeps background pre-generation answerKey aligned with foreground finalResult and skips image runs', async () => {
  const sessionId = 'sess-bg-align'
  const finalResult = {
    schemaVersion: 1 as const,
    sessionId,
    turnId: 'turn-1',
    runId: 'run-1',
    assistantMessageId: 'a-1',
    text: '最终结论：已完成修改。',
    items: [],
    publishedAt: 200
  }
  const run = {
    schemaVersion: 1 as const,
    runId: 'run-1',
    turnId: 'turn-1',
    sessionId,
    userMessageId: 'u-1',
    assistantMessageId: 'a-1',
    status: 'succeeded' as const,
    version: 1,
    seq: 1,
    pending: []
  }
  const snapshot: ChatRecoverySnapshot = {
    schemaVersion: 1,
    source: 'persisted',
    sessionId,
    eventId: null,
    finished: true,
    projection: [],
    run,
    runs: [run],
    history: [
      { id: 'u-1', role: 'user', content: '请修复这个问题', conversationId: 'turn-1', createdAt: 100 },
      {
        id: 'a-1',
        role: 'assistant',
        content: '我先排查相关代码。',
        conversationId: 'turn-1',
        createdAt: 110,
        metadata: { runId: 'run-1', turnId: 'turn-1' }
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: '最终结论：已完成修改。',
        conversationId: 'turn-1',
        createdAt: 120,
        metadata: { runId: 'run-1', turnId: 'turn-1', finalResult }
      }
    ],
    todos: [],
    changes: []
  }

  // Raw replayMessages without sessionId/runs falls back to concatenated process + final text.
  const staleBgContext = extractCompletedNextStepContext(replayMessages(snapshot.history), sessionId)!
  const restoredMessages = restoreChatSnapshot(snapshot).messages
  const alignedBgContext = extractCompletedNextStepContext(restoredMessages, sessionId)!
  expect(alignedBgContext.assistantResponse).toBe('最终结论：已完成修改。')
  expect(staleBgContext.answerKey).not.toBe(alignedBgContext.answerKey)

  // Foreground receives the same message with run + finalResult and reuses the pre-generated result without calling generator again.
  let calls = 0
  setNextStepGeneratorForTest(async () => {
    calls += 1
    return {
      text: JSON.stringify([{ id: 'next-1', label: '继续完善', userMessage: '请继续完善后续细节。' }])
    }
  })
  const scopeKey = nextStepScopeKey('', sessionId, 0)
  await requestNextStepRecommendations(scopeKey, { context: alignedBgContext })
  expect(calls).toBe(1)

  const foregroundContext = extractCompletedNextStepContext(restoredMessages, sessionId)!
  expect(foregroundContext.answerKey).toBe(alignedBgContext.answerKey)
  await requestNextStepRecommendations(scopeKey, { context: foregroundContext })
  expect(calls).toBe(1)
  expect(getNextStepSnapshot(scopeKey, 'a-1').items[0].id).toBe('next-1')

  // Restoring runs also prevents background pre-generation on image turns.
  const imageSnapshot: ChatRecoverySnapshot = {
    ...snapshot,
    run: { ...run, requestConfig: { modelKind: 'image' } },
    runs: [{ ...run, requestConfig: { modelKind: 'image' } }]
  }
  expect(extractCompletedNextStepContext(restoreChatSnapshot(imageSnapshot).messages, sessionId)).toBeNull()
})

test('extractNextStepContextForMessage extracts historical turns and canRequestNextStepSuggestions filters ineligible messages', () => {
  const messages: ChatMessage[] = []
  for (let i = 1; i <= 4; i += 1) {
    messages.push(msg(`u-${i}`, 'user', `第 ${i} 轮提问`, { conversationId: `t-${i}` }))
    messages.push(msg(`a-${i}`, 'assistant', `第 ${i} 轮回答`, { conversationId: `t-${i}` }))
  }
  const historical = extractNextStepContextForMessage(messages, 'session-h', 'a-2')
  expect(historical).not.toBeNull()
  expect(historical!.messageId).toBe('a-2')
  expect(historical!.userPrompt).toBe('第 2 轮提问')
  expect(historical!.assistantResponse).toBe('第 2 轮回答')
  expect(historical!.previousRounds).toHaveLength(1)
  expect(historical!.previousRounds[0].userPrompt).toBe('第 1 轮提问')
  expect(extractNextStepContextForMessage(messages, 'session-h', 'missing')).toBeNull()

  expect(canRequestNextStepSuggestions(msg('ok', 'assistant', '完成'))).toBe(true)
  expect(canRequestNextStepSuggestions(msg('u', 'user', '提问'))).toBe(false)
  expect(canRequestNextStepSuggestions(msg('run', 'assistant', '进行中', { status: 'streaming' }))).toBe(false)
  expect(canRequestNextStepSuggestions(msg('err', 'assistant', '出错', { error: 'boom' }))).toBe(false)
  expect(canRequestNextStepSuggestions(msg('peer', 'assistant', '协作', {
    collaborationOrigin: { participantId: 'child:1', kind: 'subagent' } as ChatMessage['collaborationOrigin']
  }))).toBe(false)
  expect(canRequestNextStepSuggestions(msg('img', 'assistant', '画图', {
    run: {
      schemaVersion: 1,
      runId: 'r-img',
      turnId: 't-img',
      sessionId: 'session-h',
      status: 'succeeded',
      version: 1,
      seq: 1,
      requestConfig: { modelKind: 'image' },
      pending: []
    } as ChatMessage['run']
  }))).toBe(false)
})

test('manual mode uses relaxed prompt and temperature and retryNextStepRecommendations honors fallbackParams after hydrate', async () => {
  const scope = '1:local:session-manual-latest'
  const context = extractCompletedNextStepContext(
    [msg('u-1', 'user', '对比两个方案'), msg('a-1', 'assistant', '方案一轻量，方案二扩展性强。')],
    'session-manual-latest'
  )!

  const captured: Array<{ systemPrompt: string; temperature: number }> = []
  setNextStepGeneratorForTest(async (input) => {
    captured.push({ systemPrompt: input.systemPrompt, temperature: input.temperature })
    if (captured.length === 1) return { text: '[]' }
    if (captured.length === 2) {
      return { text: JSON.stringify([{ id: 'm1', label: '细化方案一', userMessage: '请细化方案一的实现步骤。' }]) }
    }
    return { text: '[]' }
  })

  await requestNextStepRecommendations(scope, { context })
  expect(captured[0]).toEqual({ systemPrompt: NEXT_STEP_SYSTEM_PROMPT, temperature: 0 })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('empty')
  expect(getNextStepSnapshot(scope, 'a-1').notice).toBe('暂时没有下一步建议')

  await requestNextStepRecommendations(scope, { context }, { forceRetry: true, manual: true })
  expect(captured[1]).toEqual({ systemPrompt: NEXT_STEP_MANUAL_SYSTEM_PROMPT, temperature: 0.4 })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('ready')
  expect(getNextStepSnapshot(scope, 'a-1').items[0].id).toBe('m1')

  await requestNextStepRecommendations(scope, { context }, { forceRetry: true, manual: true })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('empty')
  expect(getNextStepSnapshot(scope, 'a-1').notice).toBe('暂未生成合适建议，可重新生成')

  const cache: NextStepCacheBridge = {
    async read() { return { hit: true, status: 'ready', items: [] } },
    async write() {},
    async invalidate() {},
    async deleteSession() {}
  }
  setNextStepCacheForTest(cache)
  clearAllNextStepRecommendations()
  await hydrateNextStepRecommendations(scope, context)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('empty')

  setNextStepGeneratorForTest(async () => ({
    text: JSON.stringify([{ id: 'r1', label: '重试恢复', userMessage: '请补充对比表。' }])
  }))
  await retryNextStepRecommendations(scope, 'a-1', { context })
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('ready')
  expect(getNextStepSnapshot(scope, 'a-1').items[0].id).toBe('r1')
})

test('requestManualNextStepRecommendations isolates historical turns from latest auto bar, caches, forces refresh, and cleans up', async () => {
  const scope = '1:local:session-history-suggest'
  const messages = [
    msg('u-1', 'user', '设计缓存键', { conversationId: 't-1' }),
    msg('a-1', 'assistant', '使用 answerKey 哈希。', { conversationId: 't-1' }),
    msg('u-2', 'user', '补充测试', { conversationId: 't-2' }),
    msg('a-2', 'assistant', '已补充单测。', { conversationId: 't-2' })
  ]
  const histContext = extractNextStepContextForMessage(messages, 'session-history-suggest', 'a-1')!
  const latestContext = extractCompletedNextStepContext(messages, 'session-history-suggest')!

  let calls = 0
  setNextStepGeneratorForTest(async (input) => {
    calls += 1
    if (input.userPrompt.includes('已补充单测')) {
      return { text: JSON.stringify([{ id: 'auto-1', label: '自动建议', userMessage: '继续完善文档。' }]) }
    }
    if (calls === 2) {
      return { text: JSON.stringify([{ id: 'hist-1', label: '历史建议一', userMessage: '分析哈希碰撞概率。' }]) }
    }
    if (calls === 3) throw new Error('temporary error')
    return { text: JSON.stringify([{ id: 'hist-2', label: '历史建议二', userMessage: '对比 SHA-256 与 FNV。' }]) }
  })

  await requestNextStepRecommendations(scope, { context: latestContext })
  expect(getNextStepSnapshot(scope, 'a-2').items[0].id).toBe('auto-1')

  await requestManualNextStepRecommendations(scope, { context: histContext })
  expect(getManualNextStepSnapshot(scope, 'a-1').phase).toBe('ready')
  expect(getManualNextStepSnapshot(scope, 'a-1').items[0].id).toBe('hist-1')
  expect(getNextStepSnapshot(scope, 'a-2').items[0].id).toBe('auto-1')

  // Repeated open reuses cached historical result without invoking generator again.
  await requestManualNextStepRecommendations(scope, { context: histContext })
  expect(calls).toBe(2)

  // Force refresh handles error cleanly.
  await requestManualNextStepRecommendations(scope, { context: histContext }, { force: true })
  expect(getManualNextStepSnapshot(scope, 'a-1').phase).toBe('error')
  expect(getManualNextStepSnapshot(scope, 'a-1').notice).toBe('AI 建议生成失败')

  // Subsequent force refresh recovers.
  await requestManualNextStepRecommendations(scope, { context: histContext }, { force: true })
  expect(getManualNextStepSnapshot(scope, 'a-1').phase).toBe('ready')
  expect(getManualNextStepSnapshot(scope, 'a-1').items[0].id).toBe('hist-2')

  deleteNextStepRecommendations(scope)
  expect(getManualNextStepSnapshot(scope, 'a-1').phase).toBe('idle')
})
