import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaults, UpdateManager } from './manager'
import { createLocalTestProvider, createProvider } from './provider'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const payload = Buffer.alloc(200000, 42)
const sha512 = createHash('sha512').update(payload).digest('base64')
const signal = new AbortController().signal
const ranges: (string | undefined)[] = []
let directory: string
let url: string
let data: Record<string, unknown>
let mode: 'normal' | 'bad-signature' | 'bad-range' | 'ignore-range' | 'redirect' | 'corrupt'
const server = createServer((req, res) => {
  if (req.url === '/updates/stable.json' || req.url === '/updates/beta.json') {
    const bytes = Buffer.from(JSON.stringify(data))
    const signature = sign(null, bytes, privateKey)
    if (mode === 'bad-signature') signature[0] ^= 1
    res.end(
      JSON.stringify({ payload: bytes.toString('base64'), signature: signature.toString('base64') })
    )
    return
  }
  if (req.url === '/updates/previous.exe') {
    res.end('previous')
    return
  }
  ranges.push(req.headers.range)
  if (mode === 'redirect') {
    res.writeHead(302, { Location: url + '/elsewhere' }).end()
    return
  }
  const offset = mode === 'ignore-range' ? 0 : Number(req.headers.range?.slice(6, -1) || 0)
  if (offset) {
    const start = mode === 'bad-range' ? 0 : offset
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`
    })
  }
  res.end(mode === 'corrupt' ? Buffer.alloc(payload.length) : payload.subarray(offset))
})

beforeEach(async () => {
  await mkdir('.e2e-tmp/update-provider', { recursive: true })
  directory = await mkdtemp('.e2e-tmp/update-provider/cache-')
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试服务启动失败')
  url = `http://127.0.0.1:${address.port}/updates`
  data = {
    schemaVersion: 1,
    platform: 'win32-x64',
    channel: 'stable',
    version: '1.10.0',
    size: payload.length,
    sha512,
    url: url + '/setup.exe'
  }
  ranges.length = 0
  mode = 'normal'
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(directory, { recursive: true, force: true })
})

function provider(): ReturnType<typeof createProvider> {
  return createLocalTestProvider({ url, publicKey: pem, directory })
}

it('uses signed target and rollback bytes through clean handoff and defers the next interrupted start', async () => {
  data.compatibility = {
    desktop: 1,
    full: 45,
    coordinationOnly: 38,
    migration: 'none',
    rollbackSupported: true
  }
  const previousSha512 = createHash('sha512').update('previous').digest('base64')
  data.rollback = { version: '1.0.0', url: url + '/previous.exe', size: 8, sha512: previousSha512 }
  const finish = vi.fn()
  const deps = {
    provider: provider(),
    publish: vi.fn(),
    save: vi.fn(),
    quit: vi.fn(),
    blocked: async (): Promise<null> => null,
    interrupted: vi.fn(async (): Promise<string | null> => null),
    acquire: async (): Promise<() => void> => vi.fn(),
    quarantined: (): boolean => false,
    prepare: vi.fn(
      async (input: {
        target: string
        previous: string
        previousSha512: string
        targetSha512: string
      }) => {
        expect(input.previousSha512).toBe(previousSha512)
        expect(input.targetSha512).toBe(sha512)
        expect(await readFile(input.previous, 'utf8')).toBe('previous')
        expect((await readFile(input.target)).equals(payload)).toBe(true)
        return finish
      }
    )
  }
  const manager = new UpdateManager('1.0.0', defaults, deps)
  expect((await manager.check(true)).phase).toBe('ready')
  expect(await manager.prepareExit()).toBe(true)
  manager.finishExit(true)
  expect(finish.mock.calls).toEqual([[true]])
  deps.interrupted.mockResolvedValue('结果未知')
  const restarted = new UpdateManager('1.0.0', defaults, deps)
  expect((await restarted.check(true)).error).toBe('结果未知')
  expect(await restarted.prepareExit()).toBe(false)
  expect(deps.prepare).toHaveBeenCalledOnce()
})

it('隔离本地 HTTP 工厂，拒绝不可信签名和元数据', async () => {
  expect(() => createProvider({ url, publicKey: pem, directory })).toThrow(/HTTPS/)
  expect(() =>
    createLocalTestProvider({ url: 'http://example.org', publicKey: pem, directory })
  ).toThrow()
  const p = provider()
  mode = 'bad-signature'
  await expect(p.check('stable', '1.0.0', signal)).rejects.toThrow(/签名/)
  mode = 'normal'
  const good = data
  for (const patch of [
    { platform: 'linux-x64' },
    { channel: 'beta' },
    { version: '1.2.3-beta.1' },
    { version: '1.02.3' },
    { size: -1 },
    { sha512: 'x' },
    { url: 'http://example.org' }
  ]) {
    data = { ...good, ...patch }
    await expect(p.check('stable', '1.0.0', signal)).rejects.toThrow()
  }
  expect(ranges).toEqual([])
})

it('按数字比较正式版、beta 和回滚包；不允许复制后替换地址', async () => {
  data.rollback = { version: '1.9.0', size: payload.length, sha512, url: url + '/old.exe' }
  const p = provider()
  const release = (await p.check('stable', '1.9.0', signal))!
  expect(await p.check('stable', '1.10.0', signal)).toBeNull()
  expect(await p.check('stable', '2.0.0', signal)).toBeNull()
  await expect(p.download({ ...release, url: url + '/other' }, signal, vi.fn())).rejects.toThrow(
    /签名/
  )
  expect(
    (await readFile(await p.download(release.rollback!, signal, vi.fn()))).equals(payload)
  ).toBe(true)
  data.channel = 'beta'
  data.version = '1.10.0-beta.10'
  expect(await p.check('beta', '1.10.0-beta.9', signal)).not.toBeNull()
  expect(await p.check('beta', '1.10.0', signal)).toBeNull()
})

it.each(['normal', 'ignore-range'] as const)(
  '取消后验证范围、续传或重启，重新校验缓存 %s',
  async (retryMode) => {
    const p = provider()
    const release = (await p.check('stable', '1.9.0', signal))!
    const abort = new AbortController()
    let prefix = 0
    await expect(
      p.download(release, abort.signal, (received) => {
        if (received) {
          prefix = received
          abort.abort()
        }
      })
    ).rejects.toThrow()
    expect(prefix).toBeGreaterThan(0)
    expect(prefix).toBeLessThan(payload.length)
    mode = 'bad-range'
    await expect(p.download(release, signal, vi.fn())).rejects.toThrow(/范围/)
    mode = retryMode
    const progress = vi.fn()
    const path = await p.download(release, signal, progress)
    expect(progress).toHaveBeenLastCalledWith(payload.length, payload.length)
    expect((await readFile(path)).equals(payload)).toBe(true)
    await p.download(release, signal, progress)
    expect(ranges).toEqual([undefined, `bytes=${prefix}-`, `bytes=${prefix}-`])
    await writeFile(path, Buffer.alloc(payload.length))
    await p.download(release, signal, progress)
    expect(ranges).toHaveLength(4)
    expect((await readFile(path)).equals(payload)).toBe(true)
  }
)

it('磁盘不足、重定向和摘要错误均不产出可安装文件', async () => {
  const p = provider()
  data.size = Number.MAX_SAFE_INTEGER
  const large = (await p.check('stable', '1.0.0', signal))!
  await expect(p.download(large, signal, vi.fn())).rejects.toThrow(/磁盘/)
  expect(ranges).toEqual([])
  data.size = payload.length
  const release = (await p.check('stable', '1.0.0', signal))!
  mode = 'redirect'
  await expect(p.download(release, signal, vi.fn())).rejects.toThrow(/302/)
  mode = 'corrupt'
  await expect(p.download(release, signal, vi.fn())).rejects.toThrow(/SHA-512/)
  expect(await readdir(directory)).toEqual([])
})

it('离线校验真实文件、发行记录和 latest.yml 后才输出待签名字节', async () => {
  const installer = 'aether-code-1.10.0-setup.exe'
  await writeFile(join(directory, installer), payload)
  await writeFile(
    join(directory, 'windows-release-manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      platform: 'win32-x64',
      name: 'aether-code',
      version: '1.10.0',
      sha256: { installer: `sha256:${createHash('sha256').update(payload).digest('hex')}` }
    })
  )
  const latest = `version: 1.10.0\npath: ${installer}\nsha512: ${sha512}\nfiles:\n  - url: ${installer}\n    sha512: ${sha512}\n    size: ${payload.length}\n`
  const meta = join(directory, 'latest.yml')
  await writeFile(meta, latest)
  const run = (): SpawnSyncReturns<string> =>
    spawnSync(
      process.execPath,
      ['scripts/verify-update-release.mjs', directory, 'https://example.org/release'],
      { encoding: 'utf8' }
    )
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({
    ...data,
    url: `https://example.org/release/${installer}`
  })
  await writeFile(meta, latest.replace('1.10.0', '1.0.0'))
  expect(run().stderr).toContain('latest.yml 版本')
  await writeFile(meta, latest)
  await writeFile(join(directory, installer), Buffer.alloc(payload.length))
  expect(run().stderr).toContain('SHA-256 不一致')
})
