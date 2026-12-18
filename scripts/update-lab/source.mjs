/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { lstat, open, realpath } from 'node:fs/promises'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { temporaryCertificate } from './tls.mjs'

function listedFile(raw, origin, root) {
  const url = new URL(raw)
  const name = decodeURIComponent(url.pathname.slice(1))
  if (
    typeof raw !== 'string' ||
    (raw !== origin + url.pathname && raw !== `${origin}/${name}`) ||
    !/^[^./\\:*?"<>|\p{Cc}][^/\\:*?"<>|\p{Cc}]*\.exe$/iu.test(name) ||
    /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)
  )
    throw new Error('实验包必须是此更新源根目录下的 .exe 文件')
  return [url.pathname, join(root, name)]
}

// Single byte ranges, including open-ended requests made by the update provider.
function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  return start <= end ? { start, end } : null
}

export async function serveFile(request, response, path) {
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1) return response.writeHead(404).end()
  const file = await open(path, 'r')
  try {
    const { size, dev, ino } = await file.stat()
    if (dev !== info.dev || ino !== info.ino) return response.writeHead(404).end()
    response.setHeader('Accept-Ranges', 'bytes')
    const header = request.headers.range
    let range
    if (header !== undefined) {
      range = byteRange(header, size)
      if (!range) return response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
      response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
    }
    response.writeHead(range ? 206 : 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': range ? range.end - range.start + 1 : size
    })
    if (request.method === 'HEAD') return response.end()
    await pipeline(file.createReadStream({ ...range, autoClose: false }), response)
  } finally {
    await file.close()
  }
}

export async function startSource(directory) {
  const root = await realpath(directory)
  if (!(await lstat(root)).isDirectory()) throw new Error('实验包目录无效')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const tls = await temporaryCertificate()
  let publication
  let server
  let host
  const sockets = new Set()
  let closing
  async function stop() {
    if (server?.listening) {
      const closed = once(server, 'close')
      server.close()
      for (const socket of sockets) socket.destroy()
      await closed
    }
    await tls.remove()
  }
  try {
    server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return response.writeHead(405, { Allow: 'GET, HEAD' }).end()
      }
      if (!publication || request.headers.host !== host) return response.writeHead(404).end()
      if (request.url === '/stable.json') {
        return response
          .writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': publication.manifest.length
          })
          .end(publication.manifest)
      }
      const path = publication.files.get(request.url)
      if (!path) return response.writeHead(404).end()
      serveFile(request, response, path).catch((error) => {
        if (response.destroyed) return
        if (response.headersSent) return response.destroy()
        response.writeHead(error.code === 'ENOENT' ? 404 : 500).end()
      })
    })
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    host = `127.0.0.1:${server.address().port}`
    const url = `https://${host}`
    return {
      url,
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      caPath: tls.caPath,
      publish(payload) {
        if (closing) throw new Error('实验更新源已关闭')
        const bytes = Buffer.from(JSON.stringify(payload))
        const data = JSON.parse(bytes.toString('utf8'))
        const files = new Map([listedFile(data.url, url, root)])
        if (data.rollback !== undefined) {
          const [route, path] = listedFile(data.rollback.url, url, root)
          files.set(route, path)
        }
        const manifest = Buffer.from(
          JSON.stringify({
            payload: bytes.toString('base64'),
            signature: sign(null, bytes, privateKey).toString('base64')
          })
        )
        publication = { files, manifest }
      },
      close() {
        return (closing ??= stop())
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
}
