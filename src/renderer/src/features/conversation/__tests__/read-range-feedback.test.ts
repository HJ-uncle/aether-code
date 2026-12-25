import { describe, expect, it } from 'vitest'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { isInvalidArgumentFailure, recoveredInvalidArgumentToolIds, sessionToolFeedback } from '../tool-feedback'

describe('INVALID_READ_RANGE feedback compatibility', () => {
  const failedRead: ToolActivity = {
    id: 'read-1',
    name: 'read_file',
    args: JSON.stringify({ path: 'root-continuation.test.ts', start_line: 500 }),
    state: 'error',
    error: 'INVALID_READ_RANGE',
    result: JSON.stringify({ code: 'INVALID_READ_RANGE', message: 'start_line is beyond the file or end_line is before start_line.' })
  }

  it('shows a localized summary and treats INVALID_READ_RANGE as a recoverable argument failure', () => {
    expect(sessionToolFeedback(failedRead)).toMatchObject({
      label: '未完成',
      detail: '读取范围参数无效，请检查起止行号或列偏移。',
      diagnosticOnly: true
    })
    expect(isInvalidArgumentFailure(failedRead)).toBe(true)
    const retried: ToolActivity = { id: 'read-2', name: 'read_file', args: JSON.stringify({ path: 'root-continuation.test.ts' }), state: 'done', result: 'ok' }
    expect(recoveredInvalidArgumentToolIds([failedRead, retried])).toEqual(new Set(['read-1']))
  })
})
