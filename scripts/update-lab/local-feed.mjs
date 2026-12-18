/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { createHash, sign, verify } from 'node:crypto'
import { createReadStream, watch } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:https'
import { once } from 'node:events'
import { join } from 'node:path'
import { serveFile } from './source.mjs'
import { localIdentity } from './identity.mjs'

export const origin = 'https://127.0.0.1:47831'
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const name = (v) => `aether-code-${v}-setup.exe`
const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true })
export async function localContext() {
  const root = join(process.env.LOCALAPPDATA, 'aether-code', 'local-update-feed')
  const releases = join(root, 'releases')
  await mkdir(releases, { recursive: true })
  return { root, releases, url: origin, identity: await localIdentity(root) }
}
export async function buildConfig() {
  const { identity } = await localContext()
  return {
    AETHER_UPDATE_URL: origin,
    AETHER_UPDATE_PUBLIC_KEY: identity.publicKey,
    AETHER_LOCAL_UPDATE_CERT: identity.cert
  }
}

// One immutable directory per approved transition. Do not strand an older client
// when the next build appears before it finishes downloading the previous one.
function describe(url, payload) {
  const from = payload.rollback?.version,
    to = payload.version
  if (
    !version.test(from) ||
    !version.test(to) ||
    compare(to, from) <= 0 ||
    payload.channel !== 'stable' ||
    payload.platform !== 'win32-x64' ||
    payload.schemaVersion !== 1
  )
    throw new Error('仅支持递增的 Windows x64 稳定版')
  const id = `${from}--${to}`
  for (const item of [payload, payload.rollback]) {
    if (
      item.url !== `${url}/${id}/${name(item.version)}` ||
      !Number.isSafeInteger(item.size) ||
      item.size <= 0 ||
      !/^[A-Za-z0-9+/]{86}==$/.test(item.sha512)
    )
      throw new Error('发布地址或文件记录不匹配')
  }
  return { from, to, id }
}
async function catalog(ctx) {
  const transitions = new Map(),
    files = new Map(),
    digests = new Map()
  const dirs = await readdir(ctx.releases, { withFileTypes: true })
  for (const entry of dirs) {
    if (!entry.isDirectory() || !entry.name.includes('--')) continue
    const directory = join(ctx.releases, entry.name)
    const manifest = await readFile(join(directory, 'stable.json'))
    const envelope = JSON.parse(manifest)
    const bytes = Buffer.from(envelope.payload, 'base64')
    if (!verify(null, bytes, ctx.identity.publicKey, Buffer.from(envelope.signature, 'base64')))
      throw new Error('本机发行记录签名无效')
    const payload = JSON.parse(bytes)
    const { from, to, id } = describe(ctx.url, payload)
    if (entry.name !== id) throw new Error('本机版本目录不匹配')
    for (const item of [payload, payload.rollback]) {
      const path = join(directory, name(item.version))
      const info = await lstat(path)
      if (!info.isFile() || info.nlink !== 1 || info.size !== item.size)
        throw new Error('本机发行包不完整')
      if (digests.has(item.version) && digests.get(item.version) !== item.sha512)
        throw new Error('同一版本不能对应不同安装包')
      digests.set(item.version, item.sha512)
      files.set(new URL(item.url).pathname, path)
    }
    const prior = transitions.get(from)
    if (!prior || compare(to, prior.to) > 0) transitions.set(from, { to, manifest })
  }
  return { transitions, files, digests }
}
export async function commitPair(ctx, payload, target, previous, verifyFile) {
  const { id, from, to } = describe(ctx.url, payload)
  const stage = await mkdtemp(join(ctx.root, 'pending-'))
  try {
    for (const [item, dir] of [
      [payload, target],
      [payload.rollback, previous]
    ]) {
      const file = join(stage, name(item.version))
      await copyFile(join(dir, name(item.version)), file)
      const hash = createHash('sha512')
      for await (const chunk of createReadStream(file)) hash.update(chunk)
      if (hash.digest('base64') !== item.sha512 || (await lstat(file)).size !== item.size)
        throw new Error('发布期间文件发生变化')
      await verifyFile(file)
    }
    const bytes = Buffer.from(JSON.stringify(payload))
    const envelope = {
      payload: bytes.toString('base64'),
      signature: sign(null, bytes, ctx.identity.privateKey).toString('base64')
    }
    await writeFile(join(stage, 'stable.json'), JSON.stringify(envelope), {
      flag: 'wx',
      flush: true
    })
    const lock = join(ctx.root, 'publishing.lock')
    await mkdir(lock)
    try {
      const { transitions, digests } = await catalog(ctx)
      if (transitions.has(from) && compare(transitions.get(from).to, to) >= 0)
        throw new Error('拒绝重复或倒退发布')
      for (const item of [payload, payload.rollback])
        if (digests.has(item.version) && digests.get(item.version) !== item.sha512)
          throw new Error('同一版本不能对应不同安装包')
      await rename(stage, join(ctx.releases, id))
    } finally {
      await rm(lock, { recursive: true })
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
export async function serve(ctx) {
  let current = await catalog(ctx)
  const wanted = new URL(ctx.url)
  if (wanted.protocol !== 'https:' || wanted.hostname !== '127.0.0.1' || !wanted.port)
    throw new Error('本机服务仅允许回环 HTTPS')
  const clients = new Set()
  const server = createServer({ cert: ctx.identity.cert, key: ctx.identity.key }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (req.headers.host !== new URL(ctx.url).host) return res.writeHead(404).end()
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end()
    if (req.url === '/status')
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          versions: Object.fromEntries([...current.transitions].map(([v, x]) => [v, x.to])),
          clients: clients.size
        })
      )
    if (req.url === '/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: check\n\n')
      clients.add(res)
      res.on('close', () => clients.delete(res))
      return
    }
    const match = /^\/(stable|beta)\.json\?from=([0-9.]+)$/.exec(req.url)
    if (match && version.test(match[2])) {
      const record = current.transitions.get(match[2])
      if (!record || match[1] !== 'stable') return res.writeHead(204).end()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(record.manifest)
    }
    const file = current.files.get(req.url)
    if (!file) return res.writeHead(404).end()
    serveFile(req, res, file).catch(() =>
      res.headersSent ? res.destroy() : res.writeHead(500).end()
    )
  })
  const sockets = new Set()
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  server.listen(Number(wanted.port), '127.0.0.1')
  await once(server, 'listening')
  if (wanted.port === '0') ctx.url = `https://127.0.0.1:${server.address().port}`
  let pending,
    seq = 0
  function refresh() {
    const ticket = ++seq
    clearTimeout(pending)
    pending = setTimeout(async () => {
      try {
        const next = await catalog(ctx)
        if (ticket !== seq) return
        const changed =
          next.transitions.size !== current.transitions.size ||
          [...next.transitions].some(
            ([from, value]) => current.transitions.get(from)?.to !== value.to
          )
        current = next
        if (changed) for (const client of clients) client.write('data: check\n\n')
      } catch (error) {
        console.error('[updates] 保留上次发布:', error.message)
      }
    }, 100)
  }
  const watcher = watch(ctx.releases, refresh)
  refresh()
  const pulse = setInterval(() => {
    for (const client of clients) client.write(': ping\n\n')
  }, 15000)
  return async () => {
    watcher.close()
    clearInterval(pulse)
    clearTimeout(pending)
    const closed = once(server, 'close')
    server.close()
    for (const socket of sockets) socket.destroy()
    await closed
  }
}
