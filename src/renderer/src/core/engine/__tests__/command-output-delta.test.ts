import { describe, expect, it } from 'vitest'
import type { CommandJobSnapshot } from '@shared/command-job'
import type { EngineCommandOutputDelta } from '@shared/ipc'
import type { ChatMessage, ToolActivity } from '../useChat'
import { finishTool } from '../chat-history'
import { settleOrphanRunningTools } from '../chat-timeline'
import {
  DEFAULT_LIVE_TOOL_OUTPUT_LIMIT,
  appendLiveToolOutput,
  commandOutputDeltaKey,
  mergeCommandOutputDelta,
  reducePayload
} from '../chat-payload'

function makeMessage(tools: ToolActivity[]): ChatMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    thinking: '',
    tools,
    items: tools.map((tool) => ({ kind: 'tool' as const, id: tool.id }))
  }
}

function makeRunningCommandTool(overrides: Partial<ToolActivity> = {}): ToolActivity {
  return {
    id: 'call-cmd-1',
    name: 'execute_cmd',
    args: '{"command":"npm","args":["test"]}',
    result: '',
    state: 'running',
    ...overrides
  }
}

describe('appendLiveToolOutput', () => {
  it('appends without truncation when within limit', () => {
    expect(appendLiveToolOutput('hello ', 'world', 64)).toEqual({
      text: 'hello world',
      truncated: false
    })
  })

  it('keeps the 64KB tail by default and aligns to the first newline after the cut point', () => {
    const line = `${'x'.repeat(1023)}\n` // 1024 bytes per line
    const full = Array.from({ length: 70 }, (_, idx) => `L${String(idx).padStart(2, '0')}-${line.slice(4)}`).join('')
    const res = appendLiveToolOutput('', full)
    expect(res.truncated).toBe(true)
    expect(res.text.length).toBeLessThanOrEqual(DEFAULT_LIVE_TOOL_OUTPUT_LIMIT)
    expect(res.text.startsWith('L06-')).toBe(true)
    expect(res.text.endsWith(`L69-${line.slice(4)}`)).toBe(true)
  })

  it('skips broken first half-line when the cut point lands mid-line', () => {
    const prev = 'first-line\nsecond-line\n'
    const res = appendLiveToolOutput(prev, 'third-line\n', 20)
    expect(res.truncated).toBe(true)
    expect(res.text).toBe('third-line\n')
  })

  it('keeps intact line when cut point lands immediately after a newline', () => {
    const res = appendLiveToolOutput('aaaa\n', 'bbbb\ncccc\n', 10)
    expect(res.truncated).toBe(true)
    expect(res.text).toBe('bbbb\ncccc\n')
  })

  it('never empties single-line output exceeding limit', () => {
    const res = appendLiveToolOutput('', 'abcdefghij', 4)
    expect(res).toEqual({ text: 'ghij', truncated: true })
  })
})

describe('mergeCommandOutputDelta & commandOutputDeltaKey', () => {
  it('merges deltas for the same frame preserving latest seq/offset, accumulated droppedBytes and pty flag', () => {
    const first: EngineCommandOutputDelta = {
      toolCallId: 'call-1',
      jobId: 'job-1',
      stream: 'pty',
      delta: 'step 1\n',
      offset: 7,
      seq: 1,
      droppedBytes: 512,
      pty: true
    }
    const second: EngineCommandOutputDelta = {
      toolCallId: 'call-1',
      jobId: 'job-1',
      stream: 'pty',
      delta: 'step 2\n',
      offset: 14,
      seq: 2,
      droppedBytes: 1024
    }
    expect(commandOutputDeltaKey(first)).toBe('call:call-1')
    expect(commandOutputDeltaKey({ ...first, toolCallId: undefined })).toBe('job:job-1')
    expect(mergeCommandOutputDelta(first, second)).toEqual({
      toolCallId: 'call-1',
      jobId: 'job-1',
      stream: 'pty',
      delta: 'step 1\nstep 2\n',
      offset: 14,
      seq: 2,
      droppedBytes: 1536,
      pty: true
    })
  })
})

describe('reducePayload commandOutputDelta & finishTool transient cleanup', () => {
  it('merges incremental commandOutputDelta by toolCallId and accumulates droppedBytes/pty', () => {
    let msg = makeMessage([makeRunningCommandTool()])

    msg = reducePayload(msg, {
      commandOutputDelta: {
        toolCallId: 'call-cmd-1',
        jobId: 'job-1',
        stream: 'pty',
        delta: 'line 1\n',
        offset: 7,
        seq: 1,
        droppedBytes: 256,
        pty: true
      }
    })
    msg = reducePayload(msg, {
      commandOutputDelta: {
        toolCallId: 'call-cmd-1',
        jobId: 'job-1',
        stream: 'pty',
        delta: 'line 2\n',
        offset: 14,
        seq: 2,
        droppedBytes: 1024
      }
    })

    expect(msg.tools[0].liveOutput).toBe('line 1\nline 2\n')
    expect(msg.tools[0].liveOutputTruncated).toBe(false)
    expect(msg.tools[0].liveOutputDroppedBytes).toBe(1280)
    expect(msg.tools[0].liveOutputPty).toBe(true)
  })

  it('falls back to matching jobId or the last running execute_cmd when toolCallId is omitted', () => {
    const toolA = makeRunningCommandTool({ id: 'call-a' })
    const toolB = makeRunningCommandTool({ id: 'call-b' })
    let msg = makeMessage([toolA, toolB])

    msg = reducePayload(msg, {
      commandOutputDelta: {
        jobId: 'job-unknown',
        stream: 'stdout',
        delta: 'tail output\n',
        offset: 12,
        seq: 1
      }
    })

    expect(msg.tools[0].liveOutput).toBeUndefined()
    expect(msg.tools[1].liveOutput).toBe('tail output\n')
  })

  it('clears all transient liveOutput fields on finishTool and ignores late deltas for finished tools', () => {
    const running = makeRunningCommandTool({
      liveOutput: 'streaming...\n',
      liveOutputTruncated: true,
      liveOutputDroppedBytes: 4096,
      liveOutputPty: true
    })

    const finished = finishTool(running, {
      id: 'call-cmd-1',
      name: 'execute_cmd',
      success: true,
      output: 'final result'
    })

    expect(finished.state).toBe('done')
    expect(finished.result).toBe('final result')
    expect(finished.liveOutput).toBeUndefined()
    expect(finished.liveOutputTruncated).toBeUndefined()
    expect(finished.liveOutputDroppedBytes).toBeUndefined()
    expect(finished.liveOutputPty).toBeUndefined()
    expect('liveOutput' in finished).toBe(false)

    // Late delta targeting finished (done or error) tool must be ignored
    const msgDone = makeMessage([finished])
    const afterDoneDelta = reducePayload(msgDone, {
      commandOutputDelta: {
        toolCallId: 'call-cmd-1',
        jobId: 'job-1',
        stream: 'stdout',
        delta: 'late chunk',
        offset: 99,
        seq: 9
      }
    })
    expect(afterDoneDelta).toBe(msgDone)
    expect(afterDoneDelta.tools[0].liveOutput).toBeUndefined()

    const errored = finishTool(running, {
      id: 'call-cmd-1',
      name: 'execute_cmd',
      isError: true,
      error: 'failed'
    })
    expect(errored.state).toBe('error')
    expect(errored.liveOutput).toBeUndefined()

    const msgErr = makeMessage([errored])
    const afterErrDelta = reducePayload(msgErr, {
      commandOutputDelta: {
        toolCallId: 'call-cmd-1',
        jobId: 'job-1',
        stream: 'stderr',
        delta: 'late stderr',
        offset: 120,
        seq: 10
      }
    })
    expect(afterErrDelta).toBe(msgErr)
    expect(afterErrDelta.tools[0].liveOutput).toBeUndefined()
  })

  it('attaches live foreground commandJob snapshots, ignores late frames on finished tools, and settles cleanly on abort/orphan', () => {
    const fgJob: CommandJobSnapshot = {
      schemaVersion: 1,
      jobId: 'job-fg-1',
      sessionId: 'sess-1',
      ownerSessionId: 'sess-1',
      toolCallId: 'call-cmd-1',
      version: 1,
      status: 'running',
      command: 'npm',
      args: ['test'],
      cwd: '/repo',
      background: false,
      createdAt: 1000,
      updatedAt: 1000,
      exitCode: null,
      signal: null,
      cursor: 0,
      earliestCursor: 0,
      outputBytes: 0
    }

    let msg = makeMessage([makeRunningCommandTool({ state: 'waiting' })])
    msg = reducePayload(msg, { commandJob: fgJob })
    expect(msg.tools[0].commandJob?.jobId).toBe('job-fg-1')
    expect(msg.tools[0].state).toBe('running')

    // Foreground tool finishing without an updated commandJob (e.g. abort) must NOT stay stuck on "running"
    const aborted = finishTool(msg.tools[0], {
      id: 'call-cmd-1',
      name: 'execute_cmd',
      status: 'cancelled',
      error: 'AbortError'
    })
    expect(aborted.state).toBe('cancelled')
    expect(aborted.commandJob?.status).toBe('cancelled')

    // Late live commandJob frame targeting an already terminal tool is ignored
    const msgAborted = makeMessage([aborted])
    expect(reducePayload(msgAborted, { commandJob: { ...fgJob, version: 2 } })).toBe(msgAborted)

    // Orphan cleanup settles foreground commandJob (background: false) while preserving background jobs
    const bgJob: CommandJobSnapshot = { ...fgJob, jobId: 'job-bg-1', toolCallId: 'call-bg-1', background: true }
    const settled = settleOrphanRunningTools([
      makeRunningCommandTool({ id: 'call-cmd-1', commandJob: fgJob }),
      makeRunningCommandTool({ id: 'call-bg-1', commandJob: bgJob })
    ], 'interrupted')
    expect(settled[0].state).toBe('interrupted')
    expect(settled[0].commandJob?.status).toBe('interrupted')
    expect(settled[1].state).toBe('running')
    expect(settled[1].commandJob?.status).toBe('running')
  })
})
