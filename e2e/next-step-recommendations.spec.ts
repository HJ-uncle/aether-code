/**
 * Pure tests for next-step recommendation extraction, strict JSON parsing,
 * model selection, detail formatting, and in-memory session store lifecycle.
 */
import { expect, test } from '@playwright/test'
import type { ChatMessage } from '../src/renderer/src/core/engine/useChat'
import type { EngineModel } from '../src/renderer/src/core/engine/models'
import {
  buildNextStepUserPrompt,
  extractCompletedNextStepContext,
  formatRecommendationDetail,
  isUnsentUserAction,
  parseNextStepRecommendationsStrict,
  resolveRecommendationUtilityModel,
  stableNextStepAnswerKey
} from '../src/renderer/src/features/conversation/next-step-recommendations'
import {
  clearAllNextStepRecommendations,
  getNextStepSnapshot,
  invalidateNextStepRecommendations,
  requestNextStepRecommendations,
  retryNextStepRecommendations,
  setNextStepGeneratorForTest
} from '../src/renderer/src/features/conversation/next-step-store'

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

test.afterEach(() => {
  setNextStepGeneratorForTest(undefined)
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

test('resolveRecommendationUtilityModel prefers chat utility model and resolves gateway record id', () => {
  const models: EngineModel[] = [
    { id: 'gw-rec-1', tenantId: 't', provider: 'gateway:wuzu', modelId: 'gpt-4o-mini', modelKind: 'chat', isEnabled: true } as EngineModel,
    { id: 'img-rec-1', tenantId: 't', provider: 'openai', modelId: 'gpt-image-1', modelKind: 'image', isEnabled: true } as EngineModel,
    { id: 'chat-rec-1', tenantId: 't', provider: 'openai', modelId: 'deepseek-chat', modelKind: 'chat', isEnabled: true } as EngineModel
  ]
  const catalog = { models, loaded: true }

  expect(resolveRecommendationUtilityModel(catalog, ['deepseek-chat', 'gw-rec-1'])).toBe('deepseek-chat')
  expect(resolveRecommendationUtilityModel(catalog, ['', 'gpt-image-1', 'gw-rec-1'])).toBe('gw-rec-1')
  expect(resolveRecommendationUtilityModel(catalog, ['', 'gpt-image-1'])).toBeUndefined()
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

  invalidateNextStepRecommendations(scope)
  invalidateNextStepRecommendations(scope, undefined, { resumePending: true })
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('idle')
  await requestNextStepRecommendations(scope, { context })
  expect(calls).toBe(2)
  expect(getNextStepSnapshot(scope, 'a-1').phase).toBe('idle')
})
