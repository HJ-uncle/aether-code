import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ToolActivity } from '@renderer/core/engine/useChat'

let mockedMemory: boolean | undefined

vi.mock('../useCollapseMemory', () => ({ useCollapseMemory: () => [mockedMemory, vi.fn()] }))

import { CompactToolRow, resolveToolGuardianBadge } from '../CompactToolRow'

const runningCommand: ToolActivity = {
  id: 'cmd-1',
  name: 'execute_cmd',
  args: JSON.stringify({ command: 'npm', args: ['run', 'build'] }),
  state: 'running',
  result: '',
  liveOutput: '> aether-code@1.2.2 build\n> npm run docs:check\n'
}

describe('CompactToolRow live command output disclosure', () => {
  beforeEach(() => {
    mockedMemory = undefined
  })

  it.each([undefined, false])('keeps live output collapsed with saved expansion %s', saved => {
    mockedMemory = saved
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: runningCommand }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('data-live-output="true"')
    expect(html).not.toContain('aether-code@1.2.2 build')
  })

  it('renders live command output inside logline__detail only when explicitly expanded', () => {
    mockedMemory = true
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: runningCommand }))
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('class="logline__detail"')
    expect(html).toContain('data-live-output="true"')
    expect(html).toContain('aether-code@1.2.2 build')
  })

  it('does not render live output preview after the command settles', () => {
    mockedMemory = true
    const settled: ToolActivity = { ...runningCommand, state: 'done', result: 'ok', liveOutput: undefined }
    const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: settled }))
    expect(html).not.toContain('data-live-output="true"')
  })

  it('renders Guardian reviewing pill while started and transitions to approved badge on completion', () => {
    const reviewing: ToolActivity = {
      ...runningCommand,
      guardianReview: {
        phase: 'started',
        startedAt: 1700000000000
      }
    }
    const reviewingHtml = renderToStaticMarkup(createElement(CompactToolRow, { tool: reviewing }))
    expect(reviewingHtml).toContain('logline__guardian-badge--reviewing')
    expect(reviewingHtml).toContain('Guardian 正在安全评估…')

    const approved: ToolActivity = {
      ...runningCommand,
      guardianReview: {
        phase: 'completed',
        startedAt: 1700000000000,
        decision: 'approve',
        riskLevel: 'low',
        reason: '只读命令安全',
        durationMs: 420,
        fallback: false,
        reviewedAt: 1700000000420
      }
    }
    const approvedHtml = renderToStaticMarkup(createElement(CompactToolRow, { tool: approved }))
    expect(approvedHtml).not.toContain('logline__guardian-badge--reviewing')
    expect(approvedHtml).toContain('logline__guardian-badge--approved')
    expect(approvedHtml).toContain('Guardian 已放行')
    expect(approvedHtml).toContain('420ms')

    const escalated: ToolActivity = {
      ...runningCommand,
      guardianReview: {
        phase: 'completed',
        startedAt: 1700000000000,
        decision: 'escalate',
        riskLevel: 'high',
        reason: '可能修改生产数据',
        durationMs: 1200,
        reviewedAt: 1700000001200
      }
    }
    expect(resolveToolGuardianBadge(escalated)).toBeNull()
    const escalatedHtml = renderToStaticMarkup(createElement(CompactToolRow, { tool: escalated }))
    expect(escalatedHtml).not.toContain('Guardian 正在安全评估…')
    expect(escalatedHtml).not.toContain('Guardian 已放行')
  })
})
