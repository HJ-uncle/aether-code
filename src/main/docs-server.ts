import { app } from 'electron'
import { createReadStream, existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml'
}

export function resolveDocsRoot(options: {
  appPath?: string
  isPackaged?: boolean
  mainDir?: string
  exists?: (target: string) => boolean
} = {}): string {
  const appPath = options.appPath ?? app.getAppPath()
  const isPackaged = options.isPackaged ?? app.isPackaged
  const mainDir = options.mainDir ?? __dirname
  const exists = options.exists ?? existsSync
  const segments = ['docs', 'plugin-api', 'dist']

  // The system browser cannot read inside ASAR. Windows packaging unpacks the
  // same static site beside it; no runtime build or engine is required.
  if (isPackaged) return join(appPath.endsWith('.asar') ? `${appPath}.unpacked` : appPath, ...segments)
  const fromAppPath = join(appPath, ...segments)
  if (exists(fromAppPath)) return fromAppPath
  const fromMainDir = resolve(mainDir, '..', '..', ...segments)
  return exists(fromMainDir) ? fromMainDir : fromAppPath
}

async function serveFile(root: string, requestUrl: string | undefined, method: string | undefined, response: import('node:http').ServerResponse): Promise<void> {
  if (method !== 'GET' && method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(requestUrl ?? '/', 'http://127.0.0.1').pathname)
  } catch {
    response.writeHead(400).end('Bad request')
    return
  }
  if (pathname === '/docs') {
    response.writeHead(308, { Location: '/docs/' }).end()
    return
  }
  const relative = pathname === '/docs/' ? 'index.html' : pathname.startsWith('/docs/') ? pathname.slice('/docs/'.length) : ''
  const filename = resolve(root, relative)
  const type = CONTENT_TYPES[extname(filename)]
  // Each path component is checked, so even an allowed file extension cannot
  // turn a symlink inside the public site into access to another directory.
  if (!relative || relative.split(/[\\/]/).some(part => !part || part === '..' || part.startsWith('.')) || !type || !filename.startsWith(root + sep)) {
    response.writeHead(404).end('Not found')
    return
  }
  try {
    const info = await stat(filename)
    const canonicalRoot = await realpath(root)
    if (!info.isFile() || !(await realpath(filename)).startsWith(canonicalRoot + sep)) throw new Error('Not a regular file')
    response.writeHead(200, {
      'Content-Type': type,
      'Content-Length': info.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; font-src 'self'; object-src 'none'; base-uri 'none'"
    })
    if (method === 'HEAD') response.end()
    else await pipeline(createReadStream(filename), response)
  } catch (error) {
    if (response.headersSent) response.destroy(error instanceof Error ? error : undefined)
    else response.writeHead(404).end('Not found')
  }
}

export class DocumentationServer {
  private server?: Server
  private starting?: Promise<string>

  constructor(private readonly root: () => string = resolveDocsRoot) {}

  async start(): Promise<string> {
    if (this.server) return this.url(this.server)
    if (this.starting) return this.starting
    this.starting = this.listen()
    try { return await this.starting }
    finally { this.starting = undefined }
  }

  private async listen(): Promise<string> {
    const root = this.root()
    try {
      if (!(await stat(root)).isDirectory()) throw new Error('Not a directory')
    } catch {
      throw new Error('Aether 文档尚未打包，无法打开。')
    }
    const server = createServer((request, response) => {
      // This service is public documentation only. Require an explicit local
      // host as well as a loopback listener; never accept forwarded requests.
      const host = request.headers.host ?? ''
      if (!/^127\.0\.0\.1:\d+$/.test(host) && !/^\[::1\]:\d+$/.test(host)) {
        response.writeHead(403).end('Forbidden')
        return
      }
      void serveFile(root, request.url, request.method, response).catch(error => {
        console.error('[docs] request failed:', error)
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    })
    server.on('clientError', (_error, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') })
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(0, '127.0.0.1', () => { server.off('error', rejectListen); resolveListen() })
      })
    } catch (error) {
      server.close()
      throw error
    }
    server.on('error', error => console.error('[docs] server error:', error))
    this.server = server
    const url = this.url(server)
    console.log(`[docs] Serving local documentation at ${url}`)
    return url
  }

  private url(server: Server): string {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('本机文档服务未取得监听端口。')
    return `http://127.0.0.1:${address.port}/docs/`
  }

  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined)
    const server = this.server
    if (!server) return
    this.server = undefined
    server.closeAllConnections()
    await new Promise<void>((resolveClose, rejectClose) => server.close(error => error ? rejectClose(error) : resolveClose()))
    console.log('[docs] Local documentation service stopped')
  }
}

export const documentationServer = new DocumentationServer()
