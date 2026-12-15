/** Loopback-only public documentation serving: mount, reuse, file boundaries and cleanup. */
import { expect, test, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { DocumentationServer, resolveDocsRoot } from '../docs-server'

const temporary = resolve(__dirname, '../.e2e-tmp/docs-server')
let fixture = ''
let server: DocumentationServer

function response(url: string, method = 'GET', host?: string): Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const target = new URL(url)
    const call = request({
      hostname: target.hostname, port: target.port, path: target.pathname + target.search, method,
      headers: host ? { Host: host } : undefined
    }, incoming => {
      const chunks: Buffer[] = []
      incoming.on('data', chunk => chunks.push(chunk))
      incoming.on('end', () => resolveResponse({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    call.on('error', reject)
    call.end()
  })
}

beforeAll(() => {
  mkdirSync(temporary, { recursive: true })
  fixture = mkdtempSync(join(temporary, 'site-'))
  mkdirSync(join(fixture, 'assets'), { recursive: true })
  writeFileSync(join(fixture, 'index.html'), '<!doctype html><title>Aether 文档</title><link rel="stylesheet" href="assets/site.css">')
  writeFileSync(join(fixture, 'assets', 'site.css'), 'body { color: CanvasText; }')
  writeFileSync(join(fixture, '.private.html'), 'not public')
  writeFileSync(join(fixture, 'notes.txt'), 'not a public asset')
  writeFileSync(join(dirname(fixture), 'outside.html'), 'not in the documentation root')
})

beforeEach(() => { server = new DocumentationServer(() => fixture) })
afterEach(async () => { await server.stop() })
afterAll(() => {
  if (fixture && dirname(fixture) === temporary && basename(fixture).startsWith('site-')) rmSync(fixture, { recursive: true, force: true })
})

test('文档只挂在 /docs/，首页与相对资源可读且请求不缓存', async () => {
  const url = await server.start()
  expect(new URL(url).hostname).toBe('127.0.0.1')
  expect(new URL(url).pathname).toBe('/docs/')
  const home = await response(url)
  expect(home.status).toBe(200)
  expect(home.body).toContain('Aether 文档')
  expect(home.headers['cache-control']).toBe('no-store')
  expect(home.headers['x-content-type-options']).toBe('nosniff')
  expect((await response(new URL('assets/site.css', url).href)).body).toContain('CanvasText')
  expect((await response(new URL('assets/site.css', url).href, 'HEAD')).body).toBe('')
  const redirect = await response(new URL('/docs', url).href)
  expect(redirect.status).toBe(308)
  expect(redirect.headers.location).toBe('/docs/')
  expect((await response(new URL('/', url).href)).status).toBe(404)
  expect((await response(url, 'POST')).status).toBe(405)
})

test('并发和重复打开复用同一个随机本机端口，关闭后不可访问', async () => {
  const urls = await Promise.all([server.start(), server.start()])
  expect(urls[0]).toBe(urls[1])
  expect(await server.start()).toBe(urls[0])
  expect(new URL(urls[0]).port).not.toBe('12323')
  await server.stop()
  await expect(response(urls[0])).rejects.toThrow()
  await server.stop()
  expect(await server.start()).not.toBe(urls[0])
})

test('非本机 Host、隐藏文件、非公开扩展和目录越界均不提供内容', async () => {
  const url = await server.start()
  for (const path of ['.private.html', 'notes.txt', '../outside.html', '%2e%2e/outside.html', '..%2foutside.html', 'assets/%2e%2e/%2e%2e/outside.html', 'missing.html']) {
    const result = await response(new URL(path, url).href)
    expect(result.status, path).toBe(404)
    expect(result.body, path).not.toContain('not in the documentation root')
  }
  const port = new URL(url).port
  for (const host of ['localhost', 'localhost:' + port, 'aether.local', 'aether.local:' + port, '127.0.0.1']) {
    expect((await response(url, 'GET', host)).status, host).toBe(403)
  }
  expect((await response(url, 'GET', '127.0.0.1:' + port)).status).toBe(200)
})

test('缺失的文档目录明确报错且可以重试', async () => {
  server = new DocumentationServer(() => join(fixture, 'missing'))
  await expect(server.start()).rejects.toThrow('Aether 文档尚未打包，无法打开。')
  await expect(server.start()).rejects.toThrow('Aether 文档尚未打包，无法打开。')
})

test('开发版与 ASAR 安装版均解析已解包的同一份静态文档', () => {
  const expected = join('root', 'docs', 'plugin-api', 'dist')
  expect(resolveDocsRoot({ appPath: 'root', isPackaged: true })).toBe(expected)
  expect(resolveDocsRoot({ appPath: join('root', 'app.asar'), isPackaged: true })).toBe(join('root', 'app.asar.unpacked', 'docs', 'plugin-api', 'dist'))
  expect(resolveDocsRoot({ appPath: 'root', isPackaged: false, exists: () => true })).toBe(expected)
  expect(resolveDocsRoot({ appPath: resolve(fixture, 'missing-app'), mainDir: resolve(fixture, 'out', 'main'), isPackaged: false, exists: target => target === resolve(fixture, 'docs', 'plugin-api', 'dist') })).toBe(resolve(fixture, 'docs', 'plugin-api', 'dist'))
})
