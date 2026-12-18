/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import assert from 'node:assert/strict'
import { sign, verify, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { localIdentity } from './identity.mjs'

const options = { skip: process.platform !== 'win32' }
async function isolated(t) {
  const base = '.e2e-tmp/update-lab'
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'identity-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test(
  'CurrentUser 密文复用、限定回环地址的年度 TLS 证书、独立签名和损坏拒绝',
  options,
  async (t) => {
    const root = await isolated(t)
    const first = await localIdentity(root)
    const leaf = new X509Certificate(first.cert)
    assert.equal(leaf.ca, false)
    assert.equal(leaf.subjectAltName, 'IP Address:127.0.0.1')
    assert.equal(Date.parse(leaf.validTo) - Date.parse(leaf.validFrom), 365 * 86400000)
    assert.deepEqual(await readdir(root), ['identity'])
    const folder = join(root, 'identity')
    assert.deepEqual(await readdir(folder), ['v1.dpapi'])
    const path = join(folder, 'v1.dpapi')
    const sealed = await readFile(path)
    assert.ok(!sealed.includes('-----BEGIN'))
    const second = await localIdentity(root)
    for (const name of ['key', 'cert', 'privateKey', 'publicKey']) {
      assert.ok(typeof first[name] === 'string' && first[name] === second[name])
    }
    const message = Buffer.from('test')
    assert.ok(verify(null, message, second.publicKey, sign(null, message, first.privateKey)))
    assert.ok((await readFile(path)).equals(sealed))
    sealed[sealed.length - 1] ^= 1
    await writeFile(path, sealed)
    await assert.rejects(localIdentity(root), /拒绝自动重建/)
    assert.ok((await readFile(path)).equals(sealed))
  }
)

test('已有空目录、残留创建锁均拒绝重置', options, async (t) => {
  for (const name of ['identity', 'identity.pending']) {
    const root = await isolated(t)
    await mkdir(join(root, name))
    await assert.rejects(localIdentity(root), /拒绝自动重建|创建冲突/)
    assert.deepEqual(await readdir(root), [name])
    assert.deepEqual(await readdir(join(root, name)), [])
  }
})

test('两个首次创建者只有一个能发布，失败方不覆盖已发布身份', options, async (t) => {
  const root = await isolated(t)
  const results = await Promise.allSettled([localIdentity(root), localIdentity(root)])
  const successes = results.filter((item) => item.status === 'fulfilled')
  assert.equal(successes.length, 1)
  const saved = await localIdentity(root)
  assert.ok(saved.publicKey === successes[0].value.publicKey)
  assert.deepEqual(await readdir(root), ['identity'])
})
