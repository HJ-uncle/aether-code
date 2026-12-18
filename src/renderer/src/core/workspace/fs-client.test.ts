import { beforeEach, expect, it, vi } from 'vitest'
import { bindSessionWorkspace, captureSessionFileTarget, sessionWorkspaceContext, unbindSessionWorkspace, waitForSessionBinding } from './fs-client'

const request = vi.hoisted(() => vi.fn())
vi.mock('../engine/client', () => ({ requestOrThrow: request }))
vi.mock('../engine/source', () => ({
  getEngineSource: () => 1,
  getExpectedEngine: () => ({ mode: 'embedded' }),
  assertEngineSource: vi.fn(),
}))
vi.mock('./connection', () => ({}))

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

beforeEach(() => {
  let root = '/scratch'
  let epoch = 0
  request.mockReset().mockImplementation(async ({ method, body }) => {
    if (method === 'POST') {
      root = body.workspaceRoot ?? '/scratch'
      return { workspaceRoot: root, bindingEpoch: String(++epoch), bound: body.workspaceRoot !== null }
    }
    return { root, bindingEpoch: String(epoch), entries: [] }
  })
})

it('coalesces adjacent requests only and preserves A → B → A → unbind', async () => {
  const change = (root: string) => bindSessionWorkspace('work-order', root, { rebind: true, verifyReceipt: true })
  const results = await Promise.all([change('/A'), change('/A'), change('/B'), change('/A'),
    unbindSessionWorkspace('work-order', { verifyReceipt: true })])
  expect(results.map(r => r.epoch)).toEqual(['1', '1', '2', '3', '4'])
  expect(request.mock.calls.map(([input]) => input.path)).toEqual(Array(4).fill(['/workspace/rebind', '/workspace/directory']).flat())
  await change('/A')
  expect(request).toHaveBeenCalledTimes(10)
})

it('does not let a stale directory response confirm a mutation or replace the new target', async () => {
  const old = gate()
  request.mockImplementationOnce(async () => {
    await old.ready
    return { root: '/old', bindingEpoch: '0', entries: [] }
  })
  const snapshot = captureSessionFileTarget(' work-snapshot ')
  const concurrent = sessionWorkspaceContext('work-snapshot')
  expect(request).toHaveBeenCalledTimes(1)
  const result = await bindSessionWorkspace('work-snapshot', '/new', { verifyReceipt: true })
  expect(result.root).toBe('/new')
  old.release()
  expect((await snapshot).root).toBe('/old')
  expect((await concurrent).root).toBe('/old')
  expect((await captureSessionFileTarget('work-snapshot')).root).toBe('/new')
})

it('cancels only the waiter and snapshots only the already queued operations', async () => {
  const first = gate(), later = gate()
  request.mockImplementationOnce(() => first.ready).mockResolvedValueOnce({ root: '/A', entries: [] }).mockImplementationOnce(() => later.ready)
  const op = bindSessionWorkspace('work-wait', '/A')
  const signal = new AbortController()
  const cancelled = waitForSessionBinding('work-wait', signal.signal)
  const waiting = waitForSessionBinding(' work-wait ')
  const next = unbindSessionWorkspace('work-wait')
  signal.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  await expect(waitForSessionBinding('other', signal.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await waitForSessionBinding('other')
  expect(request).toHaveBeenCalledTimes(1)
  first.release()
  await waiting
  expect((await op).root).toBe('/A')
  later.release()
  await next
})

it('reports receipt failures to waiters without poisoning the next switch', async () => {
  request.mockResolvedValueOnce({ workspaceRoot: '/scratch', bindingEpoch: 'stale' })
  const failed = bindSessionWorkspace('work-retry', '/scratch', { verifyReceipt: true })
  const waiter = waitForSessionBinding('work-retry')
  const next = bindSessionWorkspace('work-retry', '/new', { rebind: true })
  await expect(failed).rejects.toThrow('引擎未确认')
  await expect(waiter).rejects.toThrow('引擎未确认')
  expect((await next).root).toBe('/new')
})
