/* eslint-disable @typescript-eslint/explicit-function-return-type -- native Node.js module */
import { execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { localIdentity } from './identity.mjs'
import { commitPair, serve } from './local-feed.mjs'

// Use the production provider, not its HTTP test factory. Only this child trusts the lab CA.
export async function downloadPair(lab, fixture) {
  const entry = join(lab, 'client.cjs')
  await build({
    entryPoints: ['scripts/update-lab/client.mjs'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: entry
  })
  const releases = join(lab, 'releases')
  await mkdir(releases)
  const source = {
    root: lab,
    releases,
    url: 'https://127.0.0.1:0',
    identity: await localIdentity(lab)
  }
  const close = await serve(source)
  try {
    // Synthetic release records for file-only fixtures, never production release evidence.
    async function record(version) {
      const { exe } = fixture.get(version)
      const dir = join(lab, `record-${version}`)
      await mkdir(dir)
      const name = `aether-code-${version}-setup.exe`
      const sha512 = createHash('sha512').update(exe).digest('base64')
      const installer = `sha256:${createHash('sha256').update(exe).digest('hex')}`
      const metadata = {
        schemaVersion: 1,
        name: 'aether-code',
        platform: 'win32-x64',
        version,
        sha256: { installer },
        fixture: true
      }
      const latest = {
        version,
        path: name,
        sha512,
        files: [{ url: name, size: exe.length, sha512 }]
      }
      await writeFile(join(dir, 'windows-release-manifest.json'), JSON.stringify(metadata), {
        flag: 'wx'
      })
      await writeFile(join(dir, 'latest.yml'), JSON.stringify(latest), { flag: 'wx' })
      await writeFile(join(dir, name), exe, { flag: 'wx' })
      return { version, dir, sha512 }
    }
    const target = await record('2.0.0')
    const previous = await record('1.0.0')
    const review = {
      from: previous.version,
      to: target.version,
      previousSha512: previous.sha512,
      targetSha512: target.sha512,
      compatibility: {
        desktop: 1,
        full: 45,
        coordinationOnly: 38,
        migration: 'none',
        rollbackSupported: true
      }
    }
    async function manifest(label, content) {
      const path = join(lab, `${label}.json`)
      await writeFile(path, JSON.stringify(content), { flag: 'wx' })
      const script = fileURLToPath(new URL('../verify-update-release.mjs', import.meta.url))
      const result = await promisify(execFile)(
        process.execPath,
        [
          script,
          target.dir,
          `${source.url}/${previous.version}--${target.version}/`,
          'stable',
          previous.dir,
          path
        ],
        { cwd: lab, timeout: 15000 }
      )
      return JSON.parse(result.stdout)
    }
    await assert.rejects(
      manifest('wrong-pair', { ...review, previousSha512: target.sha512 }),
      /兼容性审阅必须匹配/
    )
    await assert.rejects(
      manifest('unsafe', {
        ...review,
        compatibility: { ...review.compatibility, migration: 'irreversible' }
      }),
      /未确认双向数据兼容性/
    )
    const payload = await manifest('review', review)
    assert.deepEqual(payload.compatibility, review.compatibility)
    await commitPair(source, payload, target.dir, previous.dir, () => undefined)
    const { stdout } = await promisify(execFile)(process.execPath, [entry], {
      cwd: lab,
      timeout: 30000,
      env: {
        ...process.env,
        LAB_CERT: source.identity.cert,
        NODE_TLS_REJECT_UNAUTHORIZED: '1',
        LAB_URL: source.url,
        LAB_KEY: source.identity.publicKey
      }
    })
    return JSON.parse(stdout)
  } finally {
    await close()
  }
}
