import { describe, expect, it } from 'vitest'
import type { ChatMessage, ToolActivity } from '../engine/types'
import { finishTransport } from '../engine/root-run-state'
import { exportSubagentDetails, toolStatusLabel } from '../engine/subagent-state'
import { partialBatchFeedback, partialBatchSummary } from '../../features/conversation/tool-feedback'
import { batchFileSummary } from '../../features/conversation/shared/tool-file-args'
import { toolParamSummary, toolPathArg } from '../../features/conversation/shared/tool-names'
import { sessionToolTarget } from '../../features/conversation/message-timeline'

function makeTool(overrides: Partial<ToolActivity>): ToolActivity {
  return {
    id: 'tool-1',
    name: 'edit_file',
    args: '{}',
    state: 'done',
    ...overrides,
  }
}

describe('batch tool UI and transport convergence regressions', () => {
  it('converges lingering running/waiting tools when transport finishes without a terminal rootRun', () => {
    const message: ChatMessage = {
      id: 'msg-1',
      role: 'assistant',
      content: '',
      thinking: '',
      status: 'streaming',
      createdAt: 1,
      items: [],
      tools: [
        makeTool({ id: 't-done', name: 'grep', state: 'done' }),
        makeTool({ id: 't-run', name: 'grep', state: 'running' }),
        makeTool({ id: 't-wait', name: 'edit_file', state: 'waiting' }),
      ],
    }

    const interrupted = finishTransport(message, undefined, 42)
    expect(interrupted.status).toBe('interrupted')
    expect(interrupted.tools.map(t => [t.id, t.state])).toEqual([
      ['t-done', 'done'],
      ['t-run', 'interrupted'],
      ['t-wait', 'interrupted'],
    ])

    const errored = finishTransport(message, 'SSE disconnected', 43)
    expect(errored.status).toBe('error')
    expect(errored.tools.map(t => [t.id, t.state])).toEqual([
      ['t-done', 'done'],
      ['t-run', 'error'],
      ['t-wait', 'error'],
    ])
  })

  it('recognizes edit_file and delete_file partial_success across feedback and status labels', () => {
    const editTool = makeTool({
      name: 'edit_file',
      state: 'error',
      result: JSON.stringify({
        batch: true,
        batchStatus: 'partial_success',
        succeededCount: 2,
        failedCount: 1,
        files: [
          { path: 'a.ts', success: true },
          { path: 'b.ts', success: false, error: 'EDIT_NO_MATCH', output: { message: 'oldText not found' } },
          { path: 'c.ts', success: true },
        ],
      }),
      metadata: { batch: true, batchStatus: 'partial_success' },
    })
    expect(partialBatchSummary(editTool)).toEqual({
      succeeded: 2,
      total: 3,
      failures: [{ path: 'b.ts', reason: 'oldText not found' }],
    })
    expect(partialBatchFeedback(editTool)).toMatchObject({
      kind: 'partial-success',
      label: '部分完成（2/3）',
    })
    expect(toolStatusLabel(editTool)).toBe('部分完成（2/3）')

    const deleteTool = makeTool({
      name: 'delete_file',
      state: 'error',
      result: JSON.stringify({
        batch: true,
        batchStatus: 'partial_success',
        succeededCount: 1,
        failedCount: 1,
        files: [
          { path: 'gone.txt', success: true },
          { path: 'missing.txt', success: false, error: 'ENOENT' },
        ],
      }),
      metadata: { batch: true, batchStatus: 'partial_success' },
    })
    expect(partialBatchFeedback(deleteTool)?.label).toBe('部分完成（1/2）')
    expect(toolStatusLabel(deleteTool)).toBe('部分完成（1/2）')
  })

  it('formats delete_file batch paths across summary, timeline target, and path-open guard', () => {
    const paths = Array.from({ length: 25 }, (_, i) => `dir/file-${i + 1}.lock`)
    const argsJson = JSON.stringify({ paths })

    expect(batchFileSummary({ paths })).toBe('file-1.lock 等 25 个文件')
    expect(toolParamSummary(argsJson, 'delete_file')).toBe('file-1.lock 等 25 个文件')
    expect(toolPathArg(argsJson)).toBeNull()
    expect(sessionToolTarget(makeTool({ name: 'delete_file', args: argsJson }))).toBe('file-1.lock 等 25 个文件')
    expect(sessionToolTarget(makeTool({ name: 'delete_file', args: argsJson }), undefined, true)).toBe(paths.join('\n'))
  })

  it('never exports unfinished child tool calls as 运行中 after the subagent run is terminal', () => {
    const exported = exportSubagentDetails(
      makeTool({
        name: 'subagent_start',
        state: 'interrupted',
        subagent: {
          schemaVersion: 1,
          runId: 'run-1',
          childSessionId: 'child-1',
          parentToolCallId: 'tool-1',
          task: '调研任务',
          status: 'failed',
          toolCalls: [
            { id: 'c1', name: 'grep', status: 'succeeded' },
            { id: 'c2', name: 'grep', status: 'running' },
          ],
          usage: { unknown: true },
        } as never,
      }),
    )
    expect(exported).toContain('搜索内容（成功）')
    expect(exported).toContain('搜索内容（已中断）')
    expect(exported).not.toContain('运行中')
  })
})
