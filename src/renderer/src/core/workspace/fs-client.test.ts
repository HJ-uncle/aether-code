import { beforeEach, expect, it, vi } from 'vitest'
import { bindSessionWorkspace, captureSessionFileTarget, isOutsideWorkspaceError, readFile, resolveExistingSessionFilePath, sessionWorkspaceContext, unbindSessionWorkspace, waitForSessionBinding, writeExternalFile, writeFile, type SessionFileTarget } from './fs-client'

const request = vi.hoisted(() => vi.fn())
const engineState = vi.hoisted(() => ({ remote: false }))
const mockFs = vi.hoisted(() => ({
  readFile: vi.fn(),
  readExternalFile: vi.fn(),
  writeFile: vi.fn(),
  writeExternalFile: vi.fn(),
  openInSystem: vi.fn(),
}))
vi.mock('../engine/client', () => ({ requestOrThrow: request }))
vi.mock('../engine/source', () => ({
  getEngineSource: () => 1,
  getExpectedEngine: () => ({ mode: engineState.remote ? 'remote' : 'embedded' }),
  isRemoteEngine: () => engineState.remote,
  assertEngineSource: vi.fn(),
}))
vi.mock('./connection', () => ({}))

function gate() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

beforeEach(() => {
  engineState.remote = false
  Object.values(mockFs).forEach(fn => fn.mockReset())
  ;(globalThis as unknown as { window?: { aether: { fs: typeof mockFs } } }).window = { aether: { fs: mockFs } }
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

it('resolves existing session file path via engine info and falls back across missing aliases', async () => {
  request.mockImplementation(async ({ path, query }) => {
    if (path === '/workspace/directory') {
      return { root: 'C:/run/company', bindingEpoch: '1', entries: [] }
    }
    if (path === '/workspace/file/info') {
      if (query?.path === 'scratch/default/work-reveal/.ae/attachments/preview.html') {
        throw new Error('File not found')
      }
      if (query?.path === '.ae/attachments/preview.html') {
        return { workspacePath: 'C:/run/company/.ae/attachments/preview.html', isDirectory: false, size: 37287 }
      }
    }
    throw new Error(`Unexpected request: ${path} ${JSON.stringify(query)}`)
  })
  const resolved = await resolveExistingSessionFilePath(
    'work-reveal',
    'C:/run/scratch/default/work-reveal/.ae/attachments/preview.html',
    'C:/run/scratch/default/work-reveal'
  )
  expect(resolved.path).toBe('C:/run/company/.ae/attachments/preview.html')
  expect(resolved.root).toBe('C:/run/company')
})

it('does not swallow non-missing errors when resolving existing session file path', async () => {
  request.mockImplementation(async ({ path }) => {
    if (path === '/workspace/directory') {
      return { root: 'C:/run/company', bindingEpoch: '1', entries: [] }
    }
    if (path === '/workspace/file/info') {
      throw new Error('权限不足')
    }
    throw new Error(`Unexpected request: ${path}`)
  })
  await expect(resolveExistingSessionFilePath(
    'work-reveal-err',
    'C:/run/scratch/default/work-reveal-err/.ae/attachments/preview.html',
    'C:/run/scratch/default/work-reveal-err'
  )).rejects.toThrow('权限不足')
})

it('allows reading and writing outside-workspace files on local engine while keeping remote engine strictly isolated', async () => {
  expect(isOutsideWorkspaceError(new Error('文件不在当前任务工作区'))).toBe(true)
  expect(isOutsideWorkspaceError(new Error('文件不属于当前任务工作区'))).toBe(true)
  expect(isOutsideWorkspaceError(new Error('拒绝访问工作区之外的路径'))).toBe(true)
  expect(isOutsideWorkspaceError(new Error('Access denied: path is outside workspace'))).toBe(true)
  expect(isOutsideWorkspaceError(new Error('权限不足'))).toBe(false)

  const localTarget: SessionFileTarget = {
    key: '1:embedded:task-1:C:/work/inline-links-a',
    source: 1,
    expectedEngine: { mode: 'embedded' },
    sessionId: 'task-1',
    root: 'C:/work/inline-links-a',
    bindingEpoch: '1',
  }
  const outsidePath = 'C:/other/.oxlintrc.json'

  mockFs.readExternalFile.mockResolvedValue({ path: outsidePath, content: '{"a":1}', isBinary: false, size: 7 })
  mockFs.writeExternalFile.mockResolvedValue({ path: outsidePath, isDirectory: false, size: 7, mtimeMs: 123 })

  const readResult = await readFile(outsidePath, localTarget)
  expect(readResult.content).toBe('{"a":1}')
  expect(mockFs.readExternalFile).toHaveBeenCalledWith(outsidePath)

  const writeResult = await writeFile(outsidePath, '{"a":2}', localTarget)
  expect(writeResult.path).toBe(outsidePath)
  expect(mockFs.writeExternalFile).toHaveBeenCalledWith(outsidePath, '{"a":2}')

  // Local engine without session target also falls back cleanly when outside allowed workspace roots.
  mockFs.readFile.mockRejectedValueOnce(new Error('拒绝访问工作区之外的路径'))
  await readFile(outsidePath)
  expect(mockFs.readExternalFile).toHaveBeenCalledTimes(2)

  mockFs.writeFile.mockRejectedValueOnce(new Error('拒绝访问工作区之外的路径'))
  await writeFile(outsidePath, '{"a":3}')
  expect(mockFs.writeExternalFile).toHaveBeenCalledTimes(2)

  // Remote engine keeps strict workspace boundary isolation for both reads and writes.
  engineState.remote = true
  const remoteTarget: SessionFileTarget = {
    ...localTarget,
    key: '1:remote:task-1:C:/work/inline-links-a',
    expectedEngine: { mode: 'remote' },
  }
  await expect(readFile(outsidePath, remoteTarget)).rejects.toThrow('文件不在当前任务工作区')
  await expect(writeFile(outsidePath, '{"a":4}', remoteTarget)).rejects.toThrow('文件不在当前任务工作区')
  await expect(writeExternalFile(outsidePath, '{"a":4}')).rejects.toThrow('远端引擎不能编辑本机外部文件')
  expect(mockFs.readExternalFile).toHaveBeenCalledTimes(2)
  expect(mockFs.writeExternalFile).toHaveBeenCalledTimes(2)
})
