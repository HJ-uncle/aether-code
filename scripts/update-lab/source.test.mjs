/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { verify } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { startSource } from './source.mjs'

async function setup(t) {
  const base = '.e2e-tmp/update-lab'
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'source-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ['setup.exe', 'old.exe', 'other.exe']) {
    await writeFile(join(root, name), '0123456789')
  }
  const source = await startSource(root)
  t.after(() => source.close())
  const ca = await readFile(source.caPath)
  const payload = { url: `${source.url}/setup.exe`, rollback: { url: `${source.url}/old.exe` } }
  const request = (path, headers = {}, certificate = ca) =>
    new Promise((resolve, reject) => {
      get(source.url + path, { ca: certificate, headers, agent: false }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
      }).on('error', reject)
    })
  return { source, request, payload }
}

test('仅显式信任本次证书的客户端可访问；子进程验证签名；关闭后清理证书', async (t) => {
  const { source, request, payload } = await setup(t)
  assert.match(source.url, /^https:\/\/127\.0\.0\.1:\d+$/)
  assert.equal((await request('/stable.json')).status, 404)
  source.publish(payload)
  await assert.rejects(request('/stable.json', {}, []), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '-e',
      `require('node:https').get(process.argv[1], res => res.pipe(process.stdout))`,
      source.url + '/stable.json'
    ],
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: source.caPath }, timeout: 5000 }
  )
  const envelope = JSON.parse(stdout)
  const bytes = Buffer.from(envelope.payload, 'base64')
  const signature = Buffer.from(envelope.signature, 'base64')
  assert.deepEqual(JSON.parse(bytes.toString()), payload)
  assert.equal(verify(null, bytes, source.publicKey, signature), true)
  bytes[0] ^= 1
  assert.equal(verify(null, bytes, source.publicKey, signature), false)
  await source.close()
  await assert.rejects(access(source.caPath), { code: 'ENOENT' })
})

test('只允许发布列表中的根目录安装包；发布失败不替换原列表', async (t) => {
  const { source, request, payload } = await setup(t)
  source.publish(payload)
  for (const path of ['/other.exe', '/setup.exe?a', '/request.cnf', '/beta.json']) {
    assert.equal((await request(path)).status, 404)
  }
  for (const url of [
    'https://example.org/setup.exe',
    source.url + '/some/file.exe',
    source.url + '/..%5Ctest.exe',
    source.url + '/setup.txt'
  ]) {
    assert.throws(() => source.publish({ ...payload, rollback: { url } }))
  }
  assert.equal((await request('/old.exe')).status, 200)
  source.publish({ url: payload.url })
  assert.equal((await request('/old.exe')).status, 404)
  assert.equal((await request('/setup.exe')).body, '0123456789')
})

test('完整包、断点续传、闭区间、后缀及无效范围', async (t) => {
  const { source, request, payload } = await setup(t)
  source.publish(payload)
  for (const [range, contentRange, body] of [
    ['3-', '3-9', '3456789'],
    ['0-3', '0-3', '0123'],
    ['-2', '8-9', '89'],
    ['8-15', '8-9', '89']
  ]) {
    const res = await request('/setup.exe', { Range: `bytes=${range}` })
    assert.equal(res.status, 206)
    assert.equal(res.headers['content-range'], `bytes ${contentRange}/10`)
    assert.equal(res.headers['content-length'], String(body.length))
    assert.equal(res.body, body)
  }
  for (const range of ['10-', '1-0', '-0', '0-1,3-4', '-']) {
    const res = await request('/old.exe', { Range: `bytes=${range}` })
    assert.equal(res.status, 416)
    assert.equal(res.headers['content-range'], 'bytes */10')
  }
})
