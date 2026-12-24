import { expect, test } from 'vitest'
import { backgroundNextStepContext, recommendationVersion } from '../sessions/background-next-step'
import type { SessionTask } from '../sessions/state'
import { stableNextStepAnswerKey } from '../conversation/next-step-recommendations'

const task: SessionTask = { id: 'work-completed', draft: '', title: '已完成', status: 'done', createdAt: 1, updatedAt: 2,
  workspacePath: null, modelId: 'fixture', attachments: [], sources: [], activity: {
    runId: 'run', attemptId: 'attempt', seq: 77, version: 3, status: 'succeeded', updatedAt: 2, pendingPermission: 0, pendingAsk: 0
  } }
const run = { ...task.activity, schemaVersion: 1, sessionId: task.id, turnId: 'turn', userMessageId: 'user',
  assistantMessageId: 'answer', pending: [] }
const finalResult = { schemaVersion: 1, sessionId: task.id, turnId: 'turn', runId: 'run', assistantMessageId: 'answer',
  text: '最终结论', items: [], publishedAt: 2 }
const page = {
  schemaVersion: 1, grouping: 'root', revision: 'r1', mutationRevision: 'm1', backend: 'jsonl', completeness: 'complete',
  turns: [{ userMessageId: 'prev', preview: '历史' }, { userMessageId: 'user', preview: '最新' }],
  loadedTurnIds: ['prev', 'user'], rootRuns: [run],
  messages: [
    { id: 'prev', role: 'user', content: '历史', conversationId: 'old' },
    { id: 'prior', role: 'assistant', content: '已有回答', conversationId: 'old' },
    { id: 'user', role: 'user', content: '最新', conversationId: 'turn' },
    { id: 'answer', role: 'assistant', content: '中间文本', conversationId: 'turn', metadata: { rootRunId: 'run', finalResult } }
  ]
}

test('a bounded background page preserves the final answer and previous context used by the foreground', () => {
  const previousRounds = [{ userPrompt: '历史', assistantResponse: '已有回答' }]
  expect(backgroundNextStepContext(page, task)).toEqual({ messageId: 'answer', userPrompt: '最新', assistantResponse: '最终结论',
    previousRounds, answerKey: stableNextStepAnswerKey(previousRounds, '最新', '最终结论') })
  expect(recommendationVersion({ ...task, updatedAt: 500, draft: 'draft' })).toBe(recommendationVersion(task))
  expect(recommendationVersion({ ...task, archived: true })).toBeUndefined()
  expect(recommendationVersion({ ...task, status: 'running' })).toBeUndefined()
})

test('do not recommend an older turn on a missing, unrelated, superseded or media result', () => {
  expect(backgroundNextStepContext({ ...page, rootRuns: undefined }, task)).toBeNull()
  expect(backgroundNextStepContext({ ...page, messages: page.messages.slice(0, -1) }, task)).toBeNull()
  for (const change of [{ sessionId: 'other' }, { attemptId: 'other' }, { seq: 76 }, { version: 4 },
    { userMessageId: 'prev' }, { status: 'waiting' }, { requestConfig: { modelKind: 'image' } }]) {
    expect(backgroundNextStepContext({ ...page, rootRuns: [{ ...run, ...change }] }, task)).toBeNull()
  }
})
