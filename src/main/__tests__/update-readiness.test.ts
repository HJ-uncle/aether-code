import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { updateFrozen, assertUpdateAdmission } from '../updates/admission'
import { acquireUpdateGate, inspectUpdateBlocker } from '../updates/readiness'
import { createSessionNextTurnOwner, type SessionQueueOwnerPorts } from '../session-next-turn-owner'

const mocks = vi.hoisted(() => ({
  child: vi.fn(),
  snapshot: vi.fn(),
  token: vi.fn(),
  local: vi.fn(),
  remote: vi.fn(),
  queue: vi.fn(),
  fetch: vi.fn(),
  signal: new AbortController()
}))
vi.mock('../engine/host', () => ({
  engineHost: {
    ownedUpdateChild: mocks.child,
    getSnapshot: mocks.snapshot,
    ownedAdminAccess: () => ({ token: mocks.token }),
    get requestSignal() {
      return mocks.signal.signal
    }
  }
}))
vi.mock('../terminal/pty-service', () => ({ hasLocalTerminals: mocks.local }))
vi.mock('../terminal/remote-terminal', () => ({
  remoteTerminalService: { hasActivity: mocks.remote }
}))
vi.mock('../session-next-turn-ipc', () => ({ inspectQueueIdle: mocks.queue }))
const state = {
  phase: 'ready',
  mode: 'embedded',
  instanceId: 'local',
  baseUrl: 'http://127.0.0.1:8111'
}
const idle = { version: 1, instanceId: 'local', idle: true }
const result = (data: unknown): Response => Response.json({ code: 200, data })
beforeEach(() => {
  vi.resetAllMocks()
  mocks.signal = new AbortController()
  mocks.snapshot.mockReturnValue(state)
  mocks.token.mockReturnValue('fixture')
  mocks.local.mockReturnValue(false)
  mocks.remote.mockReturnValue(false)
  mocks.queue.mockResolvedValue(() => true)
  mocks.fetch.mockImplementation(async () => result(idle))
  vi.stubGlobal('fetch', mocks.fetch)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
function childPipe(ack?: boolean): EventEmitter & { connected: boolean; send: ReturnType<typeof vi.fn> } {
  const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() })
  child.send.mockImplementation((message) => {
    if (message.action === 'freeze' && ack !== undefined)
      child.emit('message', { ...message, action: 'frozen', accepted: ack })
  })
  mocks.child.mockReturnValue(child)
  return child
}
it('freezes before inspection and holds both gates through a second check until explicit release', async () => {
  const child = childPipe(true)
  const attempt = new AbortController()
  mocks.queue.mockImplementation(async () => {
    expect(updateFrozen()).toBe(true)
    return () => true
  })
  const release = await acquireUpdateGate(attempt.signal)
  try {
    expect(assertUpdateAdmission).toThrow(/更新/)
    expect(await inspectUpdateBlocker()).toBeNull()
    await expect(acquireUpdateGate(attempt.signal)).rejects.toThrow(/更新/)
    expect(child.send).toHaveBeenCalledTimes(1)
  } finally {
    release()
    release()
  }
  expect(updateFrozen()).toBe(false)
  expect(child.send.mock.calls[1][0]).toEqual({ ...child.send.mock.calls[0][0], action: 'release' })
  expect(child.send).toHaveBeenCalledTimes(2)
})
it.each(['denied', 'disconnect', 'aborted', 'busy', 'timeout'])(
  'rolls back a %s reservation',
  async (reason) => {
    const child = childPipe(reason === 'busy' ? true : reason === 'denied' ? false : undefined)
    const attempt = new AbortController(),
      timeout = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    mocks.local.mockReturnValue(true)
    const gate = acquireUpdateGate(attempt.signal)
    if (reason === 'aborted') attempt.abort()
    if (reason === 'timeout') timeout.abort()
    if (reason === 'disconnect') child.emit('disconnect')
    await expect(gate).rejects.toThrow()
    expect(updateFrozen()).toBe(false)
    expect(child.listenerCount('message')).toBe(0)
    expect(child.send.mock.calls.at(-1)?.[0].action).toBe('release')
  }
)
it.each([
  ['full', 45, true],
  ['coordination-only', 38, true],
  ['full', 38, false],
  ['coordination-only', 45, false],
  [null, null, false],
  ['full', null, false]
])(
  'checks signed format against active %s migration %s',
  async (engineProfile, engineSchema, ok) => {
    mocks.fetch.mockResolvedValue(result({ ...idle, engineProfile, engineSchema }))
    const reason = await inspectUpdateBlocker({
      desktop: 1,
      full: 45,
      coordinationOnly: 38,
      migration: 'none',
      rollbackSupported: true
    })
    if (ok) expect(reason).toBeNull()
    else expect(reason).toMatch(/数据格式/)
  }
)
it('allows only verified idle owned engine and unchanged local activity', async () => {
  expect(await inspectUpdateBlocker()).toBeNull()
  expect(mocks.fetch).toHaveBeenCalledWith(
    state.baseUrl + '/desktop/update-readiness',
    expect.objectContaining({ redirect: 'error', cache: 'no-store' })
  )
})
it.each([
  { mode: 'remote' },
  { adopted: true },
  { phase: 'starting' },
  { baseUrl: 'https://example.org' }
])('refuses unowned or unavailable %o', async (patch) => {
  mocks.snapshot.mockReturnValue({ ...state, ...patch })
  expect(await inspectUpdateBlocker()).toMatch(/无法确认/)
  expect(mocks.fetch).not.toHaveBeenCalled()
})
it.each([
  {},
  null,
  { ...idle, version: 2 },
  { ...idle, idle: 'true' },
  { ...idle, instanceId: 'other' }
])('rejects malformed or stale snapshot %o', async (data) => {
  mocks.fetch.mockResolvedValue(result(data))
  expect(await inspectUpdateBlocker()).toMatch(/无法确认/)
})
it('reports busy, failed and revoked inspections without leaking error details', async () => {
  mocks.fetch
    .mockResolvedValueOnce(result({ ...idle, idle: false }))
    .mockRejectedValueOnce(new Error('private'))
  expect(await inspectUpdateBlocker()).toMatch(/审批/)
  expect(await inspectUpdateBlocker()).toMatch(/^无法确认[^a-z]+$/)
  mocks.fetch.mockImplementation(async () => {
    mocks.signal.abort()
    return result(idle)
  })
  expect(await inspectUpdateBlocker()).toMatch(/无法确认/)
})
it('requires completed queue restoration, no durable work and a still-current epoch', async () => {
  const listScopes = vi.fn().mockResolvedValue([])
  const owner = createSessionNextTurnOwner({
    store: { listScopes },
    gateway: {},
    ipc: { handle: vi.fn(), removeHandler: vi.fn() },
    engine: { snapshot: () => state, signal: () => mocks.signal.signal, subscribe: () => () => {} }
  } as unknown as SessionQueueOwnerPorts)
  try {
    expect((await owner.inspectIdle())()).toBe(false)
    await vi.waitFor(() => expect(owner.diagnostics().enumerating).toBe(false))
    listScopes.mockResolvedValueOnce([{ owner: 'work' }])
    expect((await owner.inspectIdle())()).toBe(false)
    const current = await owner.inspectIdle()
    expect(current()).toBe(true)
    mocks.signal.abort()
    expect(current()).toBe(false)
  } finally {
    await owner.close()
  }
})
it('rechecks terminal and queue on completion', async () => {
  mocks.local.mockReturnValueOnce(true)
  expect(await inspectUpdateBlocker()).toMatch(/终端/)
  mocks.remote.mockReturnValueOnce(false).mockReturnValueOnce(true)
  expect(await inspectUpdateBlocker()).toMatch(/终端/)
  mocks.queue.mockResolvedValueOnce(vi.fn().mockReturnValueOnce(true).mockReturnValue(false))
  expect(await inspectUpdateBlocker()).toMatch(/队列/)
  mocks.queue.mockRejectedValueOnce(new Error('broken'))
  expect(await inspectUpdateBlocker()).toMatch(/无法确认/)
})
