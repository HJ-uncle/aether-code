import { expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { finishTool } from '../engine/chat-history'
import { isVisibleToolActivity, taskPlanTranscriptRows } from '../engine/task-plan'
import { sessionMessageTimeline } from '../../features/conversation/message-timeline'
import { serializeMessages } from '../../features/conversation/shared/message-export'
import type { ChatMessage } from '../engine/useChat'
import { OpenTurnDeliverables } from '../../features/conversation/shared/DeliveryReceipt'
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

it('shows the delivery title and a results link without expanding the raw receipt outside downloads', () => {
  const result = JSON.stringify({ status: 'staged', items: [{ name: '报告.pdf' }], note: 'internal note' })
  const tool = { ...plan, name: 'deliver_files', state: 'done' as const, result }
  const message: ChatMessage = { id: 'a', role: 'assistant', content: '已完成', thinking: '', createdAt: 1, status: 'done',
    tools: [tool], items: [{ kind: 'tool', id: tool.id }, { kind: 'content', text: '已完成' }] }
  expect(sessionMessageTimeline(message).map(item => item.kind)).toEqual(['tools', 'content'])
  const render = (result: string) => renderToStaticMarkup(createElement(CompactToolRow, { tool: { ...tool, result }, quiet: true }))
  const html = render(result)
  expect(html).toContain('已登记 1 个文件，在「成果」中查看')
  expect(html).toContain('登记交付文件')
  expect(html).not.toMatch(/<button|aria-expanded|技术详情|internal note|报告.pdf/)
  const linked = renderToStaticMarkup(createElement(OpenTurnDeliverables.Provider, { value: vi.fn() },
    createElement(CompactToolRow, { tool, quiet: true })))
  expect(linked).toMatch(/已登记 1 个文件，在「<button[^>]*>成果<\/button>」中查看/)
  expect(linked).not.toMatch(/aria-expanded|技术详情|internal note|报告.pdf/)
  expect(render(JSON.stringify({ status: 'staged', items: [{ name: 'a' }, { name: 'b' }] }))).toContain('已登记 2 个文件')
  expect(render('{"status":"staged","items":[]}')).toContain('已清空交付清单')
  expect(render('malformed')).toContain('未能确认登记结果')
  expect(serializeMessages([message])).not.toMatch(/登记交付文件|internal note|工具调用/)
  expect(serializeMessages([message], { includeDeliveryReceipts: true })).toContain(result)
  expect(serializeMessages([{ ...message, tools: [{ ...tool, hidden: true }] }], { includeDeliveryReceipts: true })).not.toContain(result)
  for (const state of ['error', 'interrupted', 'cancelled', 'waiting']) expect(isVisibleToolActivity({ ...tool, state })).toBe(true)
  expect(isVisibleToolActivity({ ...tool, metadata: { success: false } })).toBe(true)
  expect(isVisibleToolActivity({ ...tool, name: 'read_file' })).toBe(true)
})

it('keeps real plan failures, cancellations and denials visible', () => {
  for (const error of ['PLAN_REVISION_CONFLICT', 'USER_INPUT_PENDING', 'other']) {
    expect(isVisibleToolActivity({ ...plan, state: 'error', error })).toBe(true)
  }
  expect(isVisibleToolActivity({ ...plan, state: 'cancelled' })).toBe(true)
  const denied = { ...plan, state: 'error' as const, error: 'TOOL_NOT_ALLOWED', metadata: { notExecuted: true } }
  expect(sessionToolFeedback(denied)?.kind).toBe('denied')
})
