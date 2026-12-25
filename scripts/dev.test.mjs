import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, realpathSync, lstatSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareDevEngine, startDev } from './dev.mjs'

const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const fixtures = join(repo, '.e2e-tmp', 'dev-engine-contract')
const brandIcon = readFileSync(new URL('../src/renderer/src/assets/icon.png', import.meta.url))

function fixture(t) {
  for (const directory of [dirname(fixtures), fixtures]) {
    if (!existsSync(directory)) mkdirSync(directory)
    assert.equal(realpathSync(directory), directory, 'fixture directory must stay inside the repository')
  }
  const parent = mkdtempSync(join(fixtures, 'case-'))
  t.after(() => {
    const resolved = realpathSync(parent)
    assert.ok(!lstatSync(parent).isSymbolicLink() && dirname(resolved) === fixtures && basename(resolved).startsWith('case-'), 'fixture cleanup boundary')
    rmSync(resolved, { recursive: true, force: true })
  })
  const root = join(parent, 'client'), engine = join(parent, 'ai-agent-engine'); mkdirSync(root); mkdirSync(engine)
  const write = (name, data = 'asset') => { const file = join(engine, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data) }
  write('package.json', JSON.stringify({ type: 'module', version: 'test' })); write('dist/main.js', 'RUNNING SHARED DIST')
  write('src/api/http/admin/icon.png', brandIcon)
  for (const path of ['src/terminal/workspace-shell.mjs', 'src/skills/builtin/test/SKILL.md', 'node_modules/node-pty/.aether-node-pty-patch.json']) write(path)
  const manifest = { buildId: 'sha256:' + 'a'.repeat(64), version: 'test', protocolVersion: 1, subagentSchemaVersion: 1, toolProfiles: ['general'] }
  const calls = [], runs = async (binary, args, options) => {
    calls.push({ binary, args, options })
    const index = args.indexOf('--outDir')
    if (index >= 0) { mkdirSync(args[index + 1], { recursive: true }); writeFileSync(join(args[index + 1], 'main.js'), 'FRESH ISOLATED OUTPUT') }
  }
  return { parent, root, engine, manifest, calls, run: runs, options: { root, env: {}, run: runs, loadManifest: async () => () => structuredClone(manifest), log: () => {} } }
}
test('development still accepts an older manifest that also advertises the retired profile', async t => {
  const f = fixture(t)
  f.manifest.toolProfiles.push('code')
  const prepared = await prepareDevEngine(f.options)
  assert.deepEqual(JSON.parse(readFileSync(join(dirname(prepared.entryPath), 'runtime/build-manifest.json'), 'utf8')), f.manifest)
})
test('development prepares distinct immutable outputs, never rewrites running sibling dist and only checks native patch', async t => {
  const f = fixture(t), first = await prepareDevEngine(f.options), second = await prepareDevEngine(f.options)
  assert.notEqual(first.entryPath, second.entryPath)
  assert.equal(readFileSync(join(f.engine, 'dist/main.js'), 'utf8'), 'RUNNING SHARED DIST')
  assert.equal(readFileSync(first.entryPath, 'utf8'), 'FRESH ISOLATED OUTPUT')
  assert.deepEqual(readFileSync(join(dirname(first.entryPath), 'api/http/admin/icon.png')), brandIcon)
  assert.equal(readFileSync(join(dirname(first.entryPath), 'skills/builtin/test/SKILL.md'), 'utf8'), 'asset')
  assert.deepEqual(JSON.parse(readFileSync(join(dirname(first.entryPath), 'runtime/build-manifest.json'), 'utf8')), f.manifest)
  assert.equal(first.environment.AETHER_IDE_ENGINE_ENTRY, first.entryPath)
  assert.equal(f.calls.filter(call => call.args.includes('--check')).length, 4)
  assert.equal(f.calls.filter(call => call.args.includes('--outDir')).length, 2)
})
test('development syncs optional command-supervisor and aether-sandbox-runner assets when present', async t => {
  const f = fixture(t)
  const write = (name, data) => {
    const file = join(f.engine, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  write('src/core/command-jobs/assets/command-supervisor.exe', 'MZ-cmd-supervisor')
  write('src/core/command-jobs/assets/command-supervisor.sha256', 'abc123\n')
  write('src/core/command-jobs/assets/aether-sandbox-runner.exe', 'MZ-sandbox-runner')
  write('src/core/command-jobs/assets/aether-sandbox-runner.sha256', 'def456\n')
  const prepared = await prepareDevEngine(f.options)
  const distDir = dirname(prepared.entryPath)
  assert.equal(readFileSync(join(distDir, 'core/command-jobs/assets/command-supervisor.exe'), 'utf8'), 'MZ-cmd-supervisor')
  assert.equal(readFileSync(join(distDir, 'core/command-jobs/assets/command-supervisor.sha256'), 'utf8'), 'abc123\n')
  assert.equal(readFileSync(join(distDir, 'core/command-jobs/assets/aether-sandbox-runner.exe'), 'utf8'), 'MZ-sandbox-runner')
  assert.equal(readFileSync(join(distDir, 'core/command-jobs/assets/aether-sandbox-runner.sha256'), 'utf8'), 'def456\n')
})
test('development syncs optional aether-desktop-cua assets when present and skips silently when absent', async t => {
  const f = fixture(t)
  const write = (name, data) => {
    const file = join(f.engine, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  const withoutAssets = await prepareDevEngine(f.options)
  assert.equal(existsSync(join(dirname(withoutAssets.entryPath), 'tools/desktop/assets/aether-desktop-cua.exe')), false)

  write('src/tools/desktop/assets/aether-desktop-cua.exe', 'MZ-desktop-cua')
  write('src/tools/desktop/assets/aether-desktop-cua.sha256', '789abc\n')
  const withAssets = await prepareDevEngine(f.options)
  const distDir = dirname(withAssets.entryPath)
  assert.equal(readFileSync(join(distDir, 'tools/desktop/assets/aether-desktop-cua.exe'), 'utf8'), 'MZ-desktop-cua')
  assert.equal(readFileSync(join(distDir, 'tools/desktop/assets/aether-desktop-cua.sha256'), 'utf8'), '789abc\n')
})
test('explicit valid engine entry bypasses compilation and retains its selected manifest', async t => {
  const f = fixture(t), entryPath = join(f.engine, 'dist/main.js'); mkdirSync(join(f.engine, 'dist/runtime'))
  writeFileSync(join(f.engine, 'dist/runtime/build-manifest.json'), JSON.stringify(f.manifest))
  const result = await prepareDevEngine({ ...f.options, env: { AETHER_IDE_ENGINE_ENTRY: entryPath } })
  assert.equal(result.source, 'override'); assert.equal(result.entryPath, entryPath); assert.equal(f.calls.length, 0)
})
test('invalid explicit entry fails instead of silently building or falling back to shared dist', async t => {
  const f = fixture(t)
  await assert.rejects(prepareDevEngine({ ...f.options, env: { AETHER_IDE_ENGINE_ENTRY: join(f.engine, 'missing/main.js') } }), /ENOENT/)
  assert.equal(f.calls.length, 0)
})
test('source change during compilation leaves no certifying manifest and never starts the client', async t => {
  const f = fixture(t); let reads = 0
  await assert.rejects(prepareDevEngine({ ...f.options, loadManifest: async () => () => ({ ...f.manifest, buildId: 'sha256:' + (++reads === 1 ? 'a' : 'b').repeat(64) }) }), /源码发生变化/)
  const folder = readdirSync(join(f.engine, '.tmp/aether-code-dev'))[0]
  assert.equal(existsSync(join(f.engine, '.tmp/aether-code-dev', folder, 'dist/runtime/build-manifest.json')), false)
  assert.equal(readFileSync(join(f.engine, 'dist/main.js'), 'utf8'), 'RUNNING SHARED DIST')
})
test('compiler failure stops startup without certifying partial output', async t => {
  const f = fixture(t)
  await assert.rejects(prepareDevEngine({ ...f.options, run: async (...args) => { await f.run(...args); if (args[1].includes('--outDir')) throw new Error('compile failed') } }), /compile failed/)
  const folder = readdirSync(join(f.engine, '.tmp/aether-code-dev'))[0]
  assert.equal(existsSync(join(f.engine, '.tmp/aether-code-dev', folder, 'dist/runtime/build-manifest.json')), false)
})
test('single dev command passes pinned engine to electron-vite and forwards user arguments', async t => {
  const f = fixture(t), cli = join(f.root, 'node_modules/electron-vite/bin/electron-vite.js'); mkdirSync(dirname(cli), { recursive: true }); writeFileSync(cli, '')
  const entryPath = join(f.engine, '.tmp/fresh/dist/main.js'), calls = []
  await startDev({ root: f.root, env: { TEST_SENTINEL: 'kept' }, args: ['--host'], prepare: async () => ({ environment: { AETHER_IDE_ENGINE_ENTRY: entryPath } }), run: async (...args) => calls.push(args) })
  assert.equal(calls.length, 1); assert.deepEqual(calls[0][1], [cli, 'dev', '--host', '--', '--aether-instance=dev'])
  assert.deepEqual(calls[0][2].env, { TEST_SENTINEL: 'kept', AETHER_IDE_ENGINE_ENTRY: entryPath })
})
test('prepare-only validates the build without launching Electron or an engine', async t => {
  const f = fixture(t); let calls = 0
  const result = await startDev({ root: f.root, args: ['--prepare-only'], prepare: async () => ({ entryPath: 'prepared' }), run: async () => { calls++ } })
  assert.equal(result.entryPath, 'prepared'); assert.equal(calls, 0)
})
