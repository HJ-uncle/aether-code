import { expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { finishTool } from '../engine/chat-history'
import { isVisibleToolActivity, taskPlanTranscriptRows } from '../engine/task-plan'
import { CompactToolRow } from '../../features/conversation/shared/CompactToolRow'
import { sessionToolFeedback } from '../../features/conversation/tool-feedback'

vi.mock('../app-context', () => ({ useApp: () => ({ engine: { snapshot: {} } }) }))
vi.mock('../../features/conversation/shared/useCollapseMemory', () => ({ useCollapseMemory: () => [true, vi.fn()] }))


const plan = { id: 't', name: 'plan_update', args: '{}', state: 'running' as const, result: '' }
it.each(['user_input_pending', 'collaboration_pending'])('omits only yielded plan controls for %s', reason => {
  const metadata = { notExecuted: true, notExecutedReason: reason, status: 'cancelled', success: false, error: reason.toUpperCase() }
  const tool = finishTool(plan, { ...metadata, metadata, output: 'internal output' })
  expect(isVisibleToolActivity(tool)).toBe(false)
  const call = { role: 'assistant', content: '继续处理', toolCall: { name: plan.name, id: plan.id } }
  const row = { role: 'tool', toolCallId: plan.id, metadata, content: tool.result }
  expect(taskPlanTranscriptRows([call, row])).toEqual([{ role: 'assistant', content: '继续处理' }])
  expect(call.toolCall.id).toBe('t')
  expect(row.content).toBe('internal output')
  for (const error of ['PLAN_REVISION_CONFLICT', 'TOOL_NOT_ALLOWED', 'USER_INPUT_CHECK_FAILED']) {
    expect(isVisibleToolActivity({ ...tool, error })).toBe(true)
    expect(sessionToolFeedback({ ...tool, state: 'error', error })?.kind).not.toBe('not-executed')
    const failed = { ...row, metadata: { ...metadata, error: { code: error } } }
    expect(taskPlanTranscriptRows([call, failed])).toEqual([call, failed])
  }
  const ordinary = { ...tool, name: 'read_file' }
  expect(isVisibleToolActivity(ordinary)).toBe(true)
  for (const quiet of [true, false]) {
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: ordinary, quiet, deferredStatus: 'internal loading', detailFooter: 'internal footer' }))
    expect(html).toContain('未执行')
    expect(html).toContain(reason === 'user_input_pending' ? '先处理你的新消息' : '先处理新的协作消息')
    expect(html).not.toMatch(/internal|PENDING|诊断|这一步未执行/)
  }
})

it.each([
  ['PLAN_REVISION_CONFLICT', '版本冲突'], ['TOOL_NOT_ALLOWED', '已拒绝'], ['USER_INPUT_CHECK_FAILED', '检查新消息时出错'], ['PENDING_PERSIST_FAILED', '保存等待请求时出错']
])('renders a safe error even over cancellation and stale flags: %s', (code, expected) => {
  const tool = { ...plan, state: 'cancelled' as const, hidden: true, result: 'internal output', args: '{"path":"internal"}', error: 'USER_INPUT_PENDING',
    metadata: { notExecuted: true, notExecutedReason: 'user_input_pending', error: { code, message: 'internal reason' } } }
  expect(isVisibleToolActivity(tool)).toBe(true)
  for (const name of ['ask_user', 'subagent', 'read_file']) expect(isVisibleToolActivity({ ...tool, name })).toBe(false)
  expect(isVisibleToolActivity({ ...tool, subagentDeletion: {} })).toBe(false)
  for (const quiet of [true, false]) {
    for (const receipt of [tool, { ...tool, name: 'read_file', hidden: false }]) {
      const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: receipt, quiet, summary: 'internal summary', summaryDetail: 'internal hover', deferredStatus: 'internal loading', detailFooter: 'internal footer' }))
      expect(html).toContain(expected)
      expect(html).not.toMatch(/internal|PENDING|复制诊断|先处理|未执行|已取消/)
    }
  }
})

it('does not infer a normal yield over other statuses or failure evidence', () => {
  const metadata = { notExecuted: true, notExecutedReason: 'collaboration_pending' }
  const cancelled = { ...plan, state: 'cancelled' as const, metadata }
  expect(isVisibleToolActivity(cancelled)).toBe(false)
  expect(isVisibleToolActivity({ ...cancelled, state: 'error' })).toBe(true)
  expect(isVisibleToolActivity({ ...cancelled, metadata: { ...metadata, status: 'failed' } })).toBe(true)
  expect(isVisibleToolActivity({ ...cancelled, metadata: { ...metadata, code: 'PLAN_REVISION_CONFLICT' } })).toBe(true)
  expect(isVisibleToolActivity({ ...cancelled, metadata: { notExecuted: true } })).toBe(true)
  expect(isVisibleToolActivity({ ...plan, hidden: true, state: 'error' })).toBe(true)
  expect(isVisibleToolActivity({ ...plan, hidden: true, state: 'done', metadata: { success: false } })).toBe(true)
  expect(isVisibleToolActivity({ ...plan, hidden: true, state: 'done' })).toBe(false)
})

it('keeps real plan failures, cancellations and denials visible', () => {
  for (const error of ['PLAN_REVISION_CONFLICT', 'USER_INPUT_PENDING', 'other']) {
    expect(isVisibleToolActivity({ ...plan, state: 'error', error })).toBe(true)
  }
  expect(isVisibleToolActivity({ ...plan, state: 'cancelled' })).toBe(true)
  const denied = { ...plan, state: 'error' as const, error: 'TOOL_NOT_ALLOWED', metadata: { notExecuted: true } }
  expect(sessionToolFeedback(denied)?.kind).toBe('denied')
})
