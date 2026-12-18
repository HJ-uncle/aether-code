// Public feedback boundaries: race, read recovery, writes and diagnostics.
import { test, expect } from '@playwright/test'
import { presentClientIssue } from '../src/renderer/src/core/errors/client-issue'
import { sanitizeDiagnostic } from '../src/renderer/src/core/errors/issue-diagnostics'
import { advanceReadRecovery, nextReadDelay } from '../src/renderer/src/core/errors/read-recovery'

import { presentSessionError } from '../src/renderer/src/features/conversation/error-presenter'

test('Azure 流式服务错误不覆盖停止、超时或其他故障', () => {
  const message = 'LLM call failed - azureai_error_chunk code:server_error, message:request ID abc'
  const run = { status: 'failed', runId: 'azure', error: { code: 'PROVIDER_ERROR', message }, stopReason: 'provider_error' } as const
  const result = presentSessionError('任务执行失败', run)
  expect(result.summary).toContain('模型服务暂时出错')
  expect(result.detail).toContain('request ID abc')
  expect(presentSessionError(message, { ...run, status: 'cancelled' }).summary).toContain('已停止')
  expect(presentSessionError(message, { ...run, stopReason: 'timeout' }).summary).toContain('超时')
  expect(presentSessionError(message, { ...run, error: { code: 'OTHER', message } }).summary).not.toBe(result.summary)
})

test('模型服务容量不足显示中文建议，保留诊断并尊重任务状态', () => {
  const message = 'azureai_error_chunk code:capacity_exceeded, message:Model capacity is unavailable.'
  const run = { status: 'failed', runId: 'capacity', error: { code: 'PROVIDER_ERROR', message }, stopReason: 'provider_error' } as const
  const notice = presentSessionError('任务执行失败', run)
  expect(notice.summary).toBe('当前模型服务容量不足，请稍后重试或切换其他模型。')
  expect(notice.detail).toContain(message)
  expect(presentSessionError('Model capacity is unavailable.').summary).toBe(notice.summary)
  expect(presentSessionError('503 event:error\ndata:{"code":"capacity_exceeded"}').summary).toBe(notice.summary)
  expect(presentSessionError('失败', { ...run, error: { code: 'CAPACITY_EXCEEDED', message: '' } }).summary).toBe(notice.summary)
  expect(presentSessionError(message, { ...run, stopReason: 'timeout' }).summary).toContain('超时')
  expect(presentSessionError(message, { ...run, status: 'cancelled' }).summary).toContain('已停止')
  expect(presentSessionError('disk_capacity_exceeded').summary).not.toBe(notice.summary)
})

test('MAX_STEPS / max_steps 展示明确中文提示而非兜底文案', () => {
  const run = { status: 'failed', runId: 'steps-1', error: { code: 'MAX_STEPS', message: 'Maximum iterations exceeded' }, stopReason: 'max_steps' } as const
  const notice = presentSessionError('Maximum iterations exceeded', run)
  expect(notice.summary).toBe('任务达到单轮最大执行步数，已停止继续运行。请基于当前进度继续或拆分任务。')
  expect(notice.summary).not.toContain('引擎未提供具体原因')
  expect(presentSessionError('Maximum iterations exceeded').summary).toBe(notice.summary)
})

const read = { operation: 'subagent-sync', intent: 'background-read', hasContent: true } as const

test('后台整轮失败计数，过期响应不改变状态，恢复即复位', () => {
  const first = advanceReadRecovery({ failures: 0, delayed: false }, 'transient-failure')
  expect(advanceReadRecovery(first, 'superseded')).toBe(first)
  const second = advanceReadRecovery(first, 'transient-failure')
  expect(second).toEqual({ failures: 2, delayed: true })
  expect(advanceReadRecovery(second, 'success')).toEqual({ failures: 0, delayed: false })
  expect([0, 1, 2, 3, 4, 10].map(n => nextReadDelay(1000, n, 15000))).toEqual([1000, 2000, 4000, 8000, 15000, 15000])
})

test('同一冲突按场景处理，未决写入不能变成读取重试', () => {
  const cause = new Error('identity-or-version-conflict')
  expect(presentClientIssue(cause, read).level).toBe('recovering')
  expect(presentClientIssue(cause, { ...read, consecutiveFailures: 2 })).toMatchObject({ level: 'notice', message: '状态同步延迟' })
  expect(presentClientIssue(cause, { ...read, hasContent: false }).level).toBe('action')
  expect(presentClientIssue(cause, { ...read, superseded: true }).level).toBe('silent')
  expect(presentClientIssue(cause, { ...read, code: 403 }).recovery).toBe('none')
  expect(presentClientIssue(cause, { ...read, operation: 'subagent-followup', intent: 'mutation', code: 409 }).recovery).toBe('reconcile')
})

test('技术信息不进主文案，诊断清除凭据并限制长度', () => {
  const issue = presentClientIssue(new Error('INTERNAL_FAILURE\nAuthorization: Bearer hidden1\n{"apiKey":"hidden2"}\nCookie: hidden3'), { ...read, intent: 'user-read' })
  expect(issue.message).not.toContain('INTERNAL_FAILURE')
  expect(issue.diagnostic).toContain('INTERNAL_FAILURE')
  expect(issue.diagnostic).not.toContain('hidden')
  expect(sanitizeDiagnostic('x'.repeat(20000))).toContain('已截断')
})
