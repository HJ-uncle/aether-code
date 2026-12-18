/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { commitPair, serve } from './local-feed.mjs'
import { temporaryCertificate } from './tls.mjs'

async function until(check) {
  for (let n = 0; n < 100; n++) {
    if (await check()) return
    await delay(50)
  }
  assert.fail('未收到预期更新')
}

test('loopback push, offline catch-up, signed upgrade chain and failed publication', async (t) => {
  const parent = resolve('.e2e-tmp/update-lab')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'feed-'))
  const releases = join(root, 'releases')
  await mkdir(releases)
  const tls = await temporaryCertificate()
  let stop, unsubscribe
  t.after(async () => {
    unsubscribe?.()
    await stop?.()
    await tls.remove()
    await rm(root, { recursive: true, force: true })
  })
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const url = `https://127.0.0.1:${probe.address().port}`
  probe.close()
  await once(probe, 'close')
  const keys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const ctx = { url, root, releases, identity: { key: tls.key, cert: tls.cert, ...keys } }
  const outfile = join(root, 'client.cjs')
  await build({
    stdin: {
      contents: `export { createProvider } from './src/main/updates/provider'; export { subscribeLocalUpdates } from './src/main/updates/local-notifications'`,
      resolveDir: process.cwd()
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile
  })
  const { createProvider, subscribeLocalUpdates } = createRequire(import.meta.url)(outfile)
  const config = {
    url,
    publicKey: keys.publicKey,
    localCertificate: tls.cert.toString(),
    directory: join(root, 'downloads')
  }
  const client = createProvider(config)
  const signal = AbortSignal.timeout(20000)
  const check = (v) => client.check('stable', v, signal)
  let notifications = 0
  stop = await serve(ctx)
  unsubscribe = subscribeLocalUpdates(url, config.localCertificate, () => notifications++)
  await until(() => notifications > 0)
  assert.equal(await check('1.0.0'), null)
  await assert.rejects(
    createProvider({ ...config, localCertificate: undefined }).check('stable', '1.0.0', signal),
    /certificate|issuer/i
  )
  assert.throws(() => createProvider({ ...config, url: 'https://example.org' }))
  async function pair(from, to) {
    async function buildArtifact(version) {
      const file = `aether-code-${version}-setup.exe`
      const bytes = Buffer.from(`fixture:${version}`)
      await writeFile(join(root, file), bytes)
      return {
        url: `${url}/${from}--${to}/${file}`,
        version,
        size: bytes.length,
        sha512: createHash('sha512').update(bytes).digest('base64')
      }
    }
    return {
      schemaVersion: 1,
      platform: 'win32-x64',
      channel: 'stable',
      compatibility: {
        desktop: 1,
        full: 45,
        coordinationOnly: 38,
        migration: 'none',
        rollbackSupported: true
      },
      ...(await buildArtifact(to)),
      rollback: await buildArtifact(from)
    }
  }
  const a = await pair('1.0.0', '1.0.1'),
    b = await pair('1.0.1', '1.0.2')
  const publish = (p) => commitPair(ctx, p, root, root, () => undefined)
  let last = notifications
  await publish(a)
  await until(async () => notifications > last && (await check('1.0.0'))?.version === '1.0.1')
  const first = await check('1.0.0')
  await assert.rejects(
    commitPair(ctx, b, root, root, () => {
      throw new Error('bad signature')
    }),
    /bad signature/
  )
  assert.equal(await check('1.0.1'), null)
  await assert.rejects(publish(a), /重复/)
  last = notifications
  await publish(b)
  await until(async () => notifications > last && (await check('1.0.1'))?.version === '1.0.2')
  for (const item of [first, first.rollback])
    assert.equal(
      await readFile(await client.download(item, signal, () => undefined), 'utf8'),
      `fixture:${item.version}`
    )
  assert.equal(await check('1.0.2'), null)
  await stop()
  stop = undefined
  last = notifications
  stop = await serve(ctx)
  await until(() => notifications > last)
  assert.equal((await check('1.0.0')).version, '1.0.1')
  assert.equal((await check('1.0.1')).version, '1.0.2')
})
