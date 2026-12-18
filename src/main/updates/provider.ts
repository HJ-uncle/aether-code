import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, rename, statfs, unlink } from 'node:fs/promises'
import { get as getHttp, type IncomingMessage } from 'node:http'
import { get as getHttps } from 'node:https'
import { join } from 'node:path'

import { parseCompatibility, type DataCompatibility } from './compatibility'

export interface Release {
  compatibility?: DataCompatibility
  version: string
  size: number
  sha512: string
  url: string
  rollback?: Release
}

type Config = { url: string; publicKey: string; directory: string; localCertificate?: string }
type Channel = 'stable' | 'beta'
type Progress = (received: number, total: number) => void

interface Provider {
  check(channel: Channel, currentVersion: string, signal: AbortSignal): Promise<Release | null>
  download(release: Release, signal: AbortSignal, progress: Progress): Promise<string>
}

function versionParts(version: string): number[] {
  const match =
    typeof version === 'string' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(version)
  if (!match) throw new Error('更新版本号无效')
  const parts = match.slice(1, match[4] === undefined ? 4 : 5).map(Number)
  if (!parts.every(Number.isSafeInteger)) throw new Error('更新版本号过大')
  if (parts.length === 3) parts.push(Infinity)
  return parts
}

function newer(next: string, current: string): boolean {
  const a = versionParts(next)
  const b = versionParts(current)
  const index = a.findIndex((n, i) => n !== b[i])
  return index !== -1 && a[index] > b[index]
}

function decode(value: unknown): Buffer {
  if (typeof value === 'string' && value.length) {
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64') === value) return bytes
  }
  throw new Error('更新清单编码无效')
}

function request(url: URL, signal: AbortSignal, offset = 0, ca?: string): Promise<IncomingMessage> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const get = url.protocol === 'https:' ? getHttps : getHttp
    const req = get(
      url,
      {
        signal,
        ...(ca ? { ca, rejectUnauthorized: true } : {}),
        headers: offset ? { Range: `bytes=${offset}-` } : {}
      },
      resolve
    )
    req.setTimeout(30000, () => req.destroy(new Error('更新连接超时')))
    req.on('error', reject)
  })
}

async function manifest(
  url: URL,
  publicKey: string,
  signal: AbortSignal,
  ca?: string
): Promise<(Release & { schemaVersion: number; platform: string; channel: Channel }) | null> {
  if (!publicKey.trim().startsWith('-----BEGIN PUBLIC KEY-----'))
    throw new Error('更新公钥格式无效')
  const key = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('更新公钥必须是 Ed25519')
  const response = await request(url, AbortSignal.any([signal, AbortSignal.timeout(30000)]), 0, ca)
  try {
    if (ca && response.statusCode === 204) return null
    if (response.statusCode !== 200) throw new Error(`更新清单请求失败 (${response.statusCode})`)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > 65536) throw new Error('更新清单过大')
      chunks.push(chunk)
    }
    const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const payload = decode(envelope.payload)
    if (!verify(null, payload, key, decode(envelope.signature))) throw new Error('更新清单签名无效')
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
  } finally {
    response.destroy()
  }
}

async function fileSize(path: string): Promise<number | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1) throw new Error('更新缓存文件无效')
    return info.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function digest(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('base64')
}

async function transfer(
  directory: string,
  release: Release,
  signal: AbortSignal,
  progress: Progress,
  ca?: string
): Promise<string> {
  const { size, sha512, url } = release
  const id = Buffer.from(sha512, 'base64').toString('hex').slice(0, 32)
  const target = join(directory, `aether-${release.version}-${id}.exe`)
  const part = `${target}.part`
  await mkdir(directory, { recursive: true })
  const cached = await fileSize(target)
  if (cached !== undefined) {
    if (cached === size && (await digest(target, signal)) === sha512) {
      progress(size, size)
      signal.throwIfAborted()
      return target
    }
    await unlink(target)
  }
  let received = (await fileSize(part)) ?? 0
  if (received > size) {
    await unlink(part)
    received = 0
  }
  if (received === size) progress(received, size)
  if (received < size) {
    const space = await statfs(directory)
    if (space.bavail * space.bsize < size - received) throw new Error('磁盘可用空间不足')
    const response = await request(new URL(url), signal, received, ca)
    try {
      if (response.statusCode === 200) {
        // A server ignoring Range sent a complete replacement; never append it.
        received = 0
      } else if (response.statusCode === 206 && received > 0) {
        if (response.headers['content-range'] !== `bytes ${received}-${size - 1}/${size}`) {
          throw new Error('更新包续传范围不匹配')
        }
      } else {
        throw new Error(`更新包请求失败 (${response.statusCode})`)
      }
      const length = response.headers['content-length']
      if (length !== undefined && Number(length) !== size - received)
        throw new Error('更新包长度不匹配')
      signal.throwIfAborted()
      const file = await open(part, received ? 'a' : 'w', 0o600)
      try {
        progress(received, size)
        for await (const chunk of response) {
          signal.throwIfAborted()
          if (received + chunk.length > size) throw new Error('更新包超出预期大小')
          await file.writeFile(chunk)
          received += chunk.length
          progress(received, size)
        }
      } finally {
        await file.close()
      }
    } finally {
      response.destroy()
    }
  }
  signal.throwIfAborted()
  if (received !== size) throw new Error('更新包下载不完整')
  // Hash the actual file, including any prefix left by an earlier process.
  if ((await digest(part, signal)) !== sha512) {
    await unlink(part)
    throw new Error('更新包 SHA-512 校验失败')
  }
  signal.throwIfAborted()
  await rename(part, target)
  return target
}

function provider(
  { url, publicKey, directory, localCertificate: ca }: Config,
  local: boolean
): Provider {
  const base = new URL(url)
  if (
    (ca !== undefined &&
      (!ca || local || base.hostname !== '127.0.0.1' || base.pathname !== '/')) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (local
      ? base.protocol !== 'http:' || base.hostname !== '127.0.0.1'
      : base.protocol !== 'https:')
  ) {
    throw new Error('更新源必须为 HTTPS 目录')
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const trusted = new WeakSet<Release>()
  const active = new Set<string>()

  function artifact({ version, size, sha512, url }: Release): Release {
    versionParts(version)
    if (!Number.isSafeInteger(size) || size <= 0 || decode(sha512).length !== 64)
      throw new Error('更新包元数据无效')
    const location = new URL(url)
    if (
      (ca && location.origin !== base.origin) ||
      location.username ||
      location.password ||
      location.hash ||
      (local
        ? location.protocol !== 'http:' || location.origin !== base.origin
        : location.protocol !== 'https:')
    ) {
      throw new Error('更新包地址无效')
    }
    return { version, size, sha512, url: location.href }
  }

  return {
    async check(
      channel: Channel,
      currentVersion: string,
      signal: AbortSignal
    ): Promise<Release | null> {
      if (channel !== 'stable' && channel !== 'beta') throw new Error('更新通道无效')
      const endpoint = new URL(`${channel}.json`, base)
      if (ca) endpoint.searchParams.set('from', currentVersion)
      const data = await manifest(endpoint, publicKey, signal, ca)
      signal.throwIfAborted()
      if (!data) return null
      if (data.schemaVersion !== 1 || data.platform !== 'win32-x64' || data.channel !== channel) {
        throw new Error('更新清单格式、平台或通道不匹配')
      }
      const release = artifact(data)
      release.compatibility = parseCompatibility(data.compatibility)
      if (channel === 'stable' && release.version.includes('-'))
        throw new Error('稳定通道不接受预发行版')
      if (!newer(release.version, currentVersion)) return null
      if (data.rollback !== undefined) {
        const rollback = artifact(data.rollback)
        if (!newer(release.version, rollback.version)) throw new Error('回滚版本无效')
        release.rollback = Object.freeze(rollback)
        trusted.add(rollback)
      }
      trusted.add(release)
      return Object.freeze(release)
    },
    async download(release: Release, signal: AbortSignal, progress: Progress): Promise<string> {
      signal.throwIfAborted()
      if (!trusted.has(release)) throw new Error('未经签名验证的更新包')
      if (active.has(release.sha512)) throw new Error('更新包正在下载')
      active.add(release.sha512)
      try {
        return await transfer(directory, release, signal, progress, ca)
      } finally {
        active.delete(release.sha512)
      }
    }
  }
}

export function createProvider(config: Config): Provider {
  return provider(config, false)
}

export function createLocalTestProvider(config: Config): Provider {
  return provider(config, true)
}
