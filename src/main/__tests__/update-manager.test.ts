import { describe, expect, it, vi } from 'vitest'
import { defaults, UpdateManager } from '../updates/manager'

const fixture = vi.fn(() => {
  const previous = { version: '1.1.2', size: 3, sha512: 'a', url: 'a' }
  const release = {
    ...previous,
    version: '1.1.3',
    sha512: 'b',
    rollback: previous,
    compatibility: {
      desktop: 1,
      full: 45,
      coordinationOnly: 38,
      migration: 'none',
      rollbackSupported: true
    } as const
  }
  const finish = vi.fn()
  const releaseGate = vi.fn()
  const deps = {
    acquire: vi.fn(async () => releaseGate),
    interrupted: vi.fn(async (): Promise<string | null> => null),
    provider: { check: vi.fn(async () => release), download: vi.fn(async (item) => item.version) },
    prepare: vi.fn(async () => finish),
    blocked: vi.fn(async (): Promise<string | null> => null),
    quarantined: vi.fn(() => false),
    publish: vi.fn(),
    save: vi.fn(),
    quit: vi.fn()
  }
  return { service: new UpdateManager('1.1.2', defaults, deps), finish, deps, release, releaseGate }
})
const request = { mode: 'restart', expectedVersion: '1.1.3' } as const

describe('desktop update manager', () => {
  it('prepares only after both downloads; authorization is single-use', async () => {
    const { service, deps, finish } = fixture()
    expect((await service.check(true)).phase).toBe('ready')
    expect(deps.provider.download.mock.calls.map(([item]) => item.version)).toEqual([
      '1.1.2',
      '1.1.3'
    ])
    expect(await service.prepareExit()).toBe(true)
    expect(deps.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ restart: false, targetSha512: 'b', previousSha512: 'a' })
    )
    expect(finish).not.toHaveBeenCalled()
    service.finishExit(false)
    service.finishExit(true)
    expect(finish.mock.calls).toEqual([[false]])
  })
  it('rechecks blockers after restart intent and refuses stale versions', async () => {
    const { service, deps } = fixture()
    await service.check(true)
    await service.install({ ...request, expectedVersion: '2' })
    expect(deps.quit).not.toHaveBeenCalled()
    deps.blocked.mockResolvedValueOnce('任务未完成')
    expect((await service.install(request)).phase).toBe('deferred')
    expect(deps.quit).not.toHaveBeenCalled()
    await service.install(request)
    expect(deps.quit).toHaveBeenCalledOnce()
    deps.blocked.mockResolvedValueOnce('队列有变更')
    expect(await service.prepareExit()).toBe(false)
    expect(deps.prepare).not.toHaveBeenCalled()
  })
  it('does not install quarantined versions or incompatible rollback pairs', async () => {
    const { service, deps, release } = fixture()
    deps.quarantined.mockReturnValueOnce(true)
    expect((await service.check(true)).phase).toBe('failed')
    release.rollback.version = '1.0.0'
    expect((await service.check(true)).phase).toBe('failed')
    expect(deps.provider.download).not.toHaveBeenCalled()
  })
  it('respects settings and discards stale channel results', async () => {
    const { service, deps } = fixture()
    service.configure({ autoCheck: false })
    await service.check(true)
    expect(deps.provider.check).not.toHaveBeenCalled()
    const check = service.check()
    service.configure({ channel: 'beta' })
    expect((await check).phase).toBe('idle')
    expect(() => service.configure({ url: 'file:' })).toThrow()
    expect(() => service.configure({ autoDownload: 1 })).toThrow()
  })
  it('aborts download without preparing partial packages', async () => {
    const { service, deps } = fixture()
    await service.check()
    const transfer = service.download()
    service.cancel()
    expect((await transfer).phase).toBe('available')
    expect(deps.provider.download).toHaveBeenCalledOnce()
    expect(await service.prepareExit()).toBe(false)
  })
  it('holds admission from restart through final clean exit', async () => {
    const { service, deps, releaseGate, finish } = fixture()
    await service.check(true)
    await service.install(request)
    expect(deps.acquire).toHaveBeenCalledBefore(deps.quit)
    expect(await service.prepareExit()).toBe(true)
    expect(deps.acquire).toHaveBeenCalledOnce()
    service.finishExit(true)
    expect(finish).toHaveBeenCalledWith(true)
    expect(releaseGate).not.toHaveBeenCalled()
  })
  it('fails closed on interrupted transactions and rechecks after health', async () => {
    const { service, deps } = fixture()
    deps.interrupted.mockRejectedValueOnce(new Error('unreadable'))
    expect((await service.check(true)).phase).toBe('failed')
    expect(deps.provider.check).not.toHaveBeenCalled()
    await service.reconcile()
    expect(service.snapshot().phase).toBe('idle')
    await service.check(true)
    deps.interrupted.mockResolvedValueOnce('安装中断')
    expect(await service.prepareExit()).toBe(false)
    expect(deps.prepare).not.toHaveBeenCalled()
  })
  it.each([
    undefined,
    { migration: 'irreversible' },
    { desktop: 2 },
    { rollbackSupported: false },
    { full: 0 }
  ])('refuses unreviewed persistence changes %j', async (patch) => {
    const { release, deps, service } = fixture()
    Object.assign(release, { compatibility: patch && { ...release.compatibility, ...patch } })
    expect((await service.check(true)).error).toMatch(/兼容性/)
    expect(deps.provider.download).not.toHaveBeenCalled()
  })
  it('never quits if admission cannot be frozen', async () => {
    const { service, deps } = fixture()
    await service.check(true)
    deps.acquire.mockRejectedValueOnce(new Error('busy'))
    expect((await service.install(request)).phase).toBe('deferred')
    expect(deps.quit).not.toHaveBeenCalled()
  })
  it('revokes late helper readiness on timeout', async () => {
    vi.useFakeTimers()
    try {
      const { service, deps, finish } = fixture()
      await service.check(true)
      deps.prepare.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 7000))
        return finish
      })
      const pending = service.prepareExit()
      await vi.advanceTimersByTimeAsync(6001)
      expect(await pending).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      expect(finish.mock.calls).toEqual([[false]])
    } finally {
      vi.useRealTimers()
    }
  })
})
