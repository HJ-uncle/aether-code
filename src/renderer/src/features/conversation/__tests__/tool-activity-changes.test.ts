import { describe, expect, it } from 'vitest'
import {
  COMMAND_FILE_CHANGES_COLLAPSE_THRESHOLD,
  recordedFileChangeState
} from '../ToolActivity'

describe('recordedFileChangeState', () => {
  it('treats recorded file changes as done even when the parent command or batch failed', () => {
    expect(recordedFileChangeState('error')).toBe('done')
    expect(recordedFileChangeState('interrupted')).toBe('done')
    expect(recordedFileChangeState('cancelled')).toBe('done')
    expect(recordedFileChangeState('unknown')).toBe('done')
    expect(recordedFileChangeState('done')).toBe('done')
  })

  it('preserves active in-flight states', () => {
    expect(recordedFileChangeState('running')).toBe('running')
    expect(recordedFileChangeState('waiting')).toBe('waiting')
  })

  it('collapses large command side-effect file lists by default', () => {
    expect(COMMAND_FILE_CHANGES_COLLAPSE_THRESHOLD).toBe(3)
  })
})
