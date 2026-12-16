/** Command reads retain their cursor; checking a stop uses a GET, never a second POST. */
import { test, expect } from '@playwright/test'
import type { CommandJobSnapshot } from '../src/shared/command-job'
import type { EngineRequestInput } from '../src/shared/ipc'
import { publishEngineSource } from '../src/renderer/src/core/engine/source'
import { activateCommandSession, cancelCommandJob, getCommandJobs, ingestCommandJob, refreshCommandJobs,
  refreshCommandOutput } from '../src/renderer/src/core/engine/command-job-store'
import { presentClientIssue } from '../src/renderer/src/core/errors/client-issue'
import { nextReadDelay } from '../src/renderer/src/core/errors/read-recovery'

const job: CommandJobSnapshot = { schemaVersion: 1, jobId: 'feedback', sessionId: 'session', ownerSessionId: 'session',
  version: 1, status: 'running', command: 'node', args: [], cwd: '/fixture', background: true, createdAt: 1, updatedAt: 1,
  exitCode: null, signal: null, cursor: 2, earliestCursor: 0 }
let original: PropertyDescriptor | undefined
let respond: (input: EngineRequestInput) => unknown
const calls: EngineRequestInput[] = []
test.beforeEach(() => {
  original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  calls.length = 0
  publishEngineSource({ mode: 'remote', baseUrl: 'http://command.fixture', phase: 'ready', instanceId: test.info().title })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { aether: { engine: {
    request: async (input: EngineRequestInput) => { calls.push(input); return respond(input) }
  } } } })
  activateCommandSession(job.sessionId, 'work')
  ingestCommandJob(job)
})
test.afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original)
  else Reflect.deleteProperty(globalThis, 'window')
  publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle' })
})

test('输出连续两次失败才提示延迟，恢复后从原游标续读', async () => {
  const read = () => refreshCommandOutput(job.sessionId, job.jobId)
  const page = (seq: number) => ({ ok: true, code: 200, data: { job, nextCursor: seq, nextOffset: 0,
    earliestCursor: 0, truncated: false, hasMore: false, entries: [{ seq, stream: 'stdout', text: `line${seq}\n` }] } })
  respond = () => page(1)
  await read()
  respond = () => ({ ok: false, code: 503, message: 'timeout token=fixture-value' })
  for (const consecutiveFailures of [1, 2]) {
    const cause: unknown = await read().catch(error => error)
    expect(cause).toBeInstanceOf(Error)
    const issue = presentClientIssue(cause, { operation: 'command-output', intent: 'background-read', hasContent: true, consecutiveFailures })
    expect(issue).toMatchObject({ level: consecutiveFailures === 1 ? 'recovering' : 'notice', recovery: 'read', message: '输出更新延迟' })
    expect(issue.diagnostic).not.toContain('fixture-value')
  }
  expect([0, 1, 2, 10].map(n => nextReadDelay(1000, n, 15000))).toEqual([1000, 2000, 4000, 15000])
  respond = () => page(2)
  expect((await read()).output.entries.map(entry => entry.text)).toEqual(['line1\n', 'line2\n'])
  expect(calls.slice(1).map(call => call.query?.cursor)).toEqual([1, 1, 1])
})

test('停止回执超时只核对状态，执行失败不提供重放', async () => {
  respond = () => ({ ok: false, code: 504, message: 'timeout' })
  const cause: unknown = await cancelCommandJob(job.sessionId, job.jobId).catch(error => error)
  expect(cause).toBeInstanceOf(Error)
  expect(presentClientIssue(cause, { operation: 'command-stop', intent: 'mutation', hasContent: true }))
    .toMatchObject({ recovery: 'reconcile', message: '停止结果暂未确认' })
  respond = () => ({ ok: true, code: 200, data: { jobs: [{ ...job, version: 2, updatedAt: 2, status: 'cancelled' }] } })
  await refreshCommandJobs(job.sessionId, { force: true })
  expect(calls.map(call => [call.method, call.path])).toEqual([['POST', '/command-jobs/feedback/cancel'], ['GET', '/command-jobs']])
  expect(getCommandJobs(job.sessionId)).toMatchObject([{ status: 'cancelled' }])
  expect(presentClientIssue('timeout', { operation: 'command-run', intent: 'execution', hasContent: true }))
    .toMatchObject({ level: 'critical', recovery: 'none' })
})
