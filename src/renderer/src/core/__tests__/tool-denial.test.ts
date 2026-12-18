import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { finishTool, normalizeTool } from '../engine/chat-history'
import { exportToolDiagnostics } from '../engine/tool-feedback'
import type { ToolActivity } from '../engine/useChat'
import { presentSessionError } from '../../features/conversation/error-presenter'
import { sessionToolFeedback } from '../../features/conversation/tool-feedback'
import { ToolOutcome } from '../../features/conversation/ToolOutcome'

const code = 'TOOL_NOT_ALLOWED'
const legacy = 'Tool execution was blocked'
const message = 'execute_cmd：命令被策略拒绝: 禁止删除 token=private-value'
const previous: ToolActivity = { id: 't1', name: 'execute_cmd', args: '{}', state: 'running', result: '' }

describe('session error summaries', () => {
  it('keeps identifiers in readable reasons without promoting raw diagnostics', () => {
    const reason = '当前只读调研工具无 SQLite 查询接口，且禁止执行 Node 脚本。请使用 node:sqlite readOnly:true。'
    expect(presentSessionError(reason).summary).toBe(reason)
    expect(presentSessionError(`子代理未完成：${reason}\n1. 其他选项`).summary).toBe(reason)
    expect(presentSessionError('请求异常 token:private-value').summary).not.toContain('private-value')
    expect(presentSessionError('data: {"message":"内部诊断"}').summary).not.toContain('内部诊断')
  })
})

describe('tool denial feedback', () => {
  it('retains the frame code and original output but renders and copies only redacted diagnostics', () => {
    const output = '命令被策略拒绝: 禁止删除 password=second-value'
    const tool = finishTool(previous, { success: false, output, error: { code, message }, metadata: { another: true } })
    expect(tool.metadata).toEqual({ another: true, error: { code, message } })
    expect(tool.result).toBe(output)
    expect(sessionToolFeedback(tool)).toMatchObject({ kind: 'denied', diagnosticOnly: true, label: '已拒绝' })
    const html = renderToStaticMarkup(createElement(ToolOutcome, { tool }))
    for (const text of [html, exportToolDiagnostics(tool)]) {
      expect(text).toContain('禁止删除')
      expect(text).toContain(code)
      expect(text).toContain('[已隐藏]')
      expect(text).not.toMatch(/private-value|second-value/)
    }
    expect(html).toContain('诊断详情')
    expect(normalizeTool({ error: { code: 'OTHER', message } }).metadata).toBeUndefined()
  })

  it('shows dispatch errors without child output', () => {
    const tool = finishTool({ ...previous, name: 'subagent_start' }, { success: false,
      error: { code, message: 'subagent_start：已停用新子代理' }, output: 'child reply' })
    expect(sessionToolFeedback(tool)?.detail).toContain('已停用新子代理')
    expect(exportToolDiagnostics(tool)).not.toContain('child reply')
  })

  it('keeps legacy refusals distinct from quoted text, other failures and pending approvals', () => {
    const tool = { ...previous, state: 'error' as const, error: legacy }
    expect(sessionToolFeedback(tool)?.kind).toBe('denied')
    expect(sessionToolFeedback({ ...tool, state: 'waiting' })).toBeNull()
    expect(sessionToolFeedback({ ...tool, state: 'done' })).toBeNull()
    expect(sessionToolFeedback({ ...tool, error: `quoted: ${legacy}` })?.kind).not.toBe('denied')
    expect(sessionToolFeedback({ ...tool, metadata: { code: 'COMMAND_TIMEOUT' } })?.label).toBe('命令已超时')
    const old = presentSessionError(`[子任务状态] ${JSON.stringify({ status: 'blocked', stopReason: 'permission', errorCode: code })}\n${legacy}`)
    expect(old).toMatchObject({ title: '工具调用被拒绝', retryable: false })
    expect(presentSessionError(legacy).summary).toContain('工具调用被拒绝')
    expect(presentSessionError(`引用 ${legacy}`).summary).not.toContain('被拒绝')
    for (const status of ['waiting', 'succeeded'] as const) {
      expect(presentSessionError(legacy, { status, runId: 'r', error: { code, message } }).summary).not.toContain('被拒绝')
    }
  })

  it('uses the durable reason and redacts the root summary and diagnostic', () => {
    const notice = presentSessionError(legacy, { status: 'failed', runId: 'r', stopReason: 'permission', error: { code, message } })
    expect(notice.summary).toContain('禁止删除')
    expect(notice.detail).toContain(code)
    expect(notice.retryable).toBe(false)
    expect(JSON.stringify(notice)).not.toContain('private-value')
  })
})
