import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertWindowsImageRuntimeFiles } from '../image-runtime-files.mjs'

const repo = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const scratch = join(repo, '.e2e-tmp', 'image-runtime-packaging')
const wrapper = 'node_modules/@napi-rs/canvas', binding = 'node_modules/@napi-rs/canvas-win32-x64-msvc'
const nativeFile = 'skia.win32-x64-msvc.node'
let ownScratch = false
before(() => {
  for (const path of [dirname(scratch), scratch]) {
    if (!existsSync(path)) { mkdirSync(path); if (path === scratch) ownScratch = true }
    assert.equal(realpathSync(path), path)
  }
})
after(() => {
  if (ownScratch && realpathSync(scratch) === scratch && !lstatSync(scratch).isSymbolicLink() && !readdirSync(scratch).length) rmdirSync(scratch)
})
function fixture(t) {
  const root = mkdtempSync(join(scratch, 'case-'))
  t.after(() => {
    const resolved = realpathSync(root)
    assert.ok(!lstatSync(root).isSymbolicLink() && dirname(resolved) === scratch && basename(resolved).startsWith('case-'))
    rmSync(resolved, { recursive: true, force: true })
  })
  const write = (name, bytes) => { const path = join(root, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes) }
  const pe = machine => { const data = Buffer.alloc(70); data.writeUInt16LE(0x5a4d); data.writeUInt32LE(64, 60); data.writeUInt32LE(0x4550, 64); data.writeUInt16LE(machine, 68); return data }
  const manifest = version => JSON.stringify({ name: '@napi-rs/canvas-win32-x64-msvc', version, main: nativeFile })
  const writeCanvas = () => {
    const neverRun = "throw new Error('archive code must not run during the image check')"
    write(`${wrapper}/package.json`, JSON.stringify({ name: '@napi-rs/canvas', version: '0.1.80', main: 'index.js', optionalDependencies: { '@napi-rs/canvas-win32-x64-msvc': '0.1.80' } }))
    for (const name of ['index.js', 'load-image.js', 'js-binding.js', 'geometry.js']) write(`${wrapper}/${name}`, neverRun)
    write(`${binding}/package.json`, manifest('0.1.80'))
    write(`${binding}/${nativeFile}`, pe(0x8664))
    write(`${binding}/icudtl.dat`, 'icu-data')
  }
  const complete = () => {
    const neverRun = "throw new Error('archive code must not run during the image check')"
    write('dist/core/image-generation/verified-output.js', neverRun)
    writeCanvas()
  }
  const completeBundle = (distDir = 'dist', imageDecoder = true) => {
    const neverRun = "throw new Error('archive code must not run during the image check')"
    write(`${distDir}/runtime/bundle-manifest.json`, JSON.stringify({
      schemaVersion: 1,
      format: 'bundle',
      capabilities: { imageDecoder }
    }))
    if (imageDecoder) {
      write(`${distDir}/runtime/verify-probes.js`, neverRun)
      writeCanvas()
    }
  }
  return { root, write, complete, completeBundle, manifest, pe }
}

test('legacy PDF runtimes do not acquire an image-generation dependency requirement', t => {
  const { root, write } = fixture(t)
  write(`${wrapper}/package.json`, '{}')
  assert.equal(assertWindowsImageRuntimeFiles(root), false)
})
test('image import is static: the image module, wrapper and binding are never loaded', t => {
  const { root, complete } = fixture(t); complete()
  assert.equal(assertWindowsImageRuntimeFiles(root), true)
})
test('missing, wrong-architecture or mis-versioned Windows bindings block an image runtime', t => {
  const { root, write, complete, manifest, pe } = fixture(t); complete()
  unlinkSync(join(root, binding, nativeFile))
  assert.throws(() => assertWindowsImageRuntimeFiles(root), /skia\.win32/)
  write(`${binding}/${nativeFile}`, pe(0xaa64))
  assert.throws(() => assertWindowsImageRuntimeFiles(root), /Windows x64/)
  write(`${binding}/${nativeFile}`, pe(0x8664)); write(`${binding}/package.json`, manifest('0.1.79'))
  assert.throws(() => assertWindowsImageRuntimeFiles(root), /匹配的版本/)
  write(`${binding}/package.json`, manifest('0.1.80'))
  unlinkSync(join(root, binding, 'icudtl.dat'))
  assert.throws(() => assertWindowsImageRuntimeFiles(root), /icudtl\.dat/)
})
test('bundle-manifest layout verifies verify-probes.js and canvas bindings statically', t => {
  const { root, completeBundle } = fixture(t)
  completeBundle('dist', true)
  assert.equal(assertWindowsImageRuntimeFiles(root), true)
  unlinkSync(join(root, 'dist/runtime/verify-probes.js'))
  assert.throws(() => assertWindowsImageRuntimeFiles(root), /verify-probes\.js/)
})
test('bundle-manifest with imageDecoder=false skips canvas requirement', t => {
  const { root, completeBundle } = fixture(t)
  completeBundle('dist', false)
  assert.equal(assertWindowsImageRuntimeFiles(root), false)
})
test('source checkout dist-bundle layout works both via auto-detect and explicit distDir', t => {
  const { root, completeBundle } = fixture(t)
  completeBundle('dist-bundle', true)
  assert.equal(assertWindowsImageRuntimeFiles(root), true)
  assert.equal(assertWindowsImageRuntimeFiles(root, { distDir: 'dist-bundle' }), true)
  assert.equal(assertWindowsImageRuntimeFiles(root, { distDir: 'dist' }), false)
})
