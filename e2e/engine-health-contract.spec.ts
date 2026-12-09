/** Engine health probe contracts with a bundled EngineHost and controlled fetch.
 * No real Electron window, engine process, network or credentials are used. */
import { expect, test } from '@playwright/test'
import { createServer } from 'node:net'
import { reserveAvailablePort } from '../src/main/engine/sdk/port-finder'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

type Subject = typeof import('../src/main/engine/host')
const root = resolve(__dirname, '..')
const fixtures = join(root, '.e2e-tmp', 'engine-health-contract')
const requireModule = createRequire(__filename)
const origin = 'http://engine-health.fixture'
const buildId = 'sha256:' + 'a'.repeat(64)
let compiled = ''
let fixture = ''

function loadSubject() {
  const harness = {
    mode: 'fail-health' as 'fail-health' | 'fail-meta' | 'ok' | 'ready' | 'timeout',
    startup: false,
    preferredPort: 12323,
    attemptedPort: 12325,
    fallbacks: [] as Array<{ port: number; reason: string }>,
    calls: [] as string[]
  }
  const electron = {
    app: { getPath: () => fixture },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'test-encrypted',
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf8')
    }
  }
  const syntheticFetch = async (url: string): Promise<Response> => {
    const path = new URL(url).pathname
    harness.calls.push(path)
    if (harness.mode === 'fail-health' && !harness.startup) throw new Error('synthetic health timeout')
    if (path === '/health') return Response.json({ code: 200, data: { status: 'ok' } })
    if (path === '/meta' && harness.mode === 'fail-meta') throw new Error('synthetic metadata timeout')
    if (path === '/api/v1/tools') return harness.mode === 'ready' ? Response.json({ code: 200, data: [] }) : Response.json({ code: 401, message: 'Authentication required', data: null }, { status: 401 })
    if (path === '/meta') return Response.json({ code: 200, data: {
      version: '2.0.0', buildId, protocolVersion: 1,
      toolProfiles: ['general'], subagentSchemaVersion: 1,
      instanceId: 'health-instance'
    } })
    throw new Error('Unexpected health probe path: ' + path)
  }
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'fetch', 'setInterval', 'ports', compiled)(
    (name: string) => name === 'electron' ? electron : requireModule(name),
    module,
    module.exports,
    syntheticFetch,
    () => ({ unref() {} }),
    { harness }
  )
  const subject = module.exports as Subject
  return { subject, harness }
}

function readyHost(subject: Subject): InstanceType<Subject['EngineHost']> {
  const host = new subject.EngineHost()
  Object.assign(host, {
    snapshot: {
      ...host.getSnapshot(), mode: 'embedded', phase: 'ready', baseUrl: origin,
      instanceId: 'health-instance', buildId, accountId: null
    },
    generation: 0,
    transportController: new AbortController()
  })
  return host
}

test.beforeAll(async () => {
  mkdirSync(fixtures, { recursive: true })
  const result = await build({
    stdin: {
      contents: `export * from './src/main/engine/host.ts'`,
      resolveDir: root
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', 'ws', '@napi-rs/canvas'],
    write: false,
    plugins: [{ name: 'startup-boundaries', setup(builder) {
      builder.onLoad({ filter: /[\\/]src[\\/]main[\\/]settings-store\.ts$/ }, () => ({ contents: 'export const getSettings = () => ({ preferredPort: ports.harness.preferredPort, lastFolder: "" })' }))
      builder.onLoad({ filter: /[\\/]src[\\/]main[\\/]engine[\\/]runtime\.ts$/ }, () => ({ contents: `
        export const requireLocalRuntime = () => ({ entryPath: "fixture-entry.js", source: "imported", version: "2.0.0", manifest: { buildId: ${JSON.stringify(buildId)} } })
        export const runtimeEnvironment = () => ({ cwd: ".", env: {} })
        export const engineDataFile = () => "fixture-only.sqlite"
      ` }))
      builder.onLoad({ filter: /[\\/]src[\\/]main[\\/]engine[\\/]secrets\.ts$/ }, () => ({ contents: 'export const ensureEncryptionKey = () => ({ key: "fixture-key", encryptedAtRest: true })' }))
      builder.onLoad({ filter: /[\\/]src[\\/]main[\\/]engine[\\/]sdk[\\/]port-finder\.ts$/ }, () => ({ contents: `
        export const reserveAvailablePort = async (preferred, max, lease, onFallback) => {
          if (ports.harness.attemptedPort !== preferred) {
            ports.harness.fallbacks.push({ port: preferred, reason: "occupied" })
            onFallback?.(ports.harness.attemptedPort, "occupied")
          }
          return { port: ports.harness.attemptedPort, releaseSocket: async () => {}, release: async () => {} }
        }
      ` }))
      builder.onLoad({ filter: /[\\/]src[\\/]main[\\/]engine[\\/]sdk[\\/]process-manager\.ts$/ }, () => ({ contents: `
        export const startProcess = () => {
          let resolveClosed
          const closed = new Promise(resolve => { resolveClosed = resolve })
          return { pid: 12345, lifecycle: { closed, observation: () => ({ closeObserved: true, exitObserved: true }) },
            stop: async () => { resolveClosed({ pid: 12345, outcome: "exited-unverified", exitCode: 0, signal: null }) } }
        }
      ` }))
      builder.onLoad({ filter: /[\\/]src[\\/]main[\\/]engine[\\/]sdk[\\/]readiness-probe\.ts$/ }, () => ({ contents: 'export const waitUntilReady = async () => { if (ports.harness.mode === "timeout") throw new Error("synthetic startup timeout") }' }))
    }}]
  })
  compiled = result.outputFiles[0].text
})

test.beforeEach(() => { fixture = mkdtempSync(join(fixtures, 'fixture-')) })
test.afterEach(() => {
  if (dirname(fixture) !== fixtures || !basename(fixture).startsWith('fixture-')) throw new Error('Unsafe health fixture cleanup')
  rmSync(fixture, { recursive: true, force: true })
})

test('three consecutive probe failures enter the terminal local error state', async () => {
  const { subject, harness } = loadSubject()
  const host = readyHost(subject)
  const checkHealth = (host as unknown as { checkHealth: () => Promise<void> }).checkHealth.bind(host)

  await checkHealth(); expect(host.getHealthDiagnostics()).toMatchObject({ consecutiveFailures: 1 })
  await checkHealth(); expect(host.getHealthDiagnostics()).toMatchObject({ consecutiveFailures: 2 })
  await checkHealth()

  expect(harness.calls).toEqual(['/health', '/health', '/health'])
  expect(host.getSnapshot()).toMatchObject({
    phase: 'error',
    baseUrl: origin,
    error: '引擎暂时失去响应（连续 3 次检查失败），正在自动恢复'
  })
  expect(host.getHealthDiagnostics()).toMatchObject({ consecutiveFailures: 3 })

  harness.mode = 'ok'
  await checkHealth()
  expect(host.getSnapshot()).toMatchObject({ phase: 'ready', baseUrl: origin, error: null })
  expect(host.getHealthDiagnostics()).toMatchObject({ consecutiveFailures: 0 })
})

test('a successful health and metadata probe clears transient failures', async () => {
  const { subject, harness } = loadSubject()
  const host = readyHost(subject)
  const checkHealth = (host as unknown as { checkHealth: () => Promise<void> }).checkHealth.bind(host)

  await checkHealth(); await checkHealth()
  expect(host.getHealthDiagnostics().consecutiveFailures).toBe(2)
  harness.mode = 'ok'
  await checkHealth()

  expect(harness.calls).toEqual(['/health', '/health', '/health', '/meta'])
  expect(host.getSnapshot()).toMatchObject({ phase: 'ready', baseUrl: origin })
  expect(host.getHealthDiagnostics()).toMatchObject({ consecutiveFailures: 0 })
  expect(host.getHealthDiagnostics().lastSuccessAt).toEqual(expect.any(Number))
  const health = host.getHealthDiagnostics()
  expect(health.history).toHaveLength(3)
  expect(health.history.map(probe => probe.ok)).toEqual([false, false, true])
  expect(health.history.at(-1)?.latencyMs).toEqual(expect.any(Number))
  health.history.length = 0
  expect(host.getHealthDiagnostics().history).toHaveLength(3)
})

test('health history retains the latest 60 probes across a recovery', async () => {
  const { subject, harness } = loadSubject()
  const host = readyHost(subject)
  const checkHealth = (host as unknown as { checkHealth: () => Promise<void> }).checkHealth.bind(host)
  for (let index = 0; index < 61; index += 1) await checkHealth()
  harness.mode = 'ok'
  await checkHealth()
  const health = host.getHealthDiagnostics()
  expect(health.history).toHaveLength(60)
  expect(health.history.at(0)?.ok).toBe(false)
  expect(health.history.at(-1)?.ok).toBe(true)
  expect(health.consecutiveFailures).toBe(0)
})

test('port fallback reports the occupied port without changing reservation behavior', async () => {
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Cannot allocate a port fixture')
    const reasons: Array<{ port: number; reason: string }> = []
    const reservation = await reserveAvailablePort(address.port, 2, undefined, (port, reason) => reasons.push({ port, reason }))
    expect(reservation.port).toBe(address.port + 1)
    expect(reasons).toEqual([{ port: address.port, reason: 'occupied' }])
    await reservation.release()
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('local readiness timeout reports the health stage and the attempted port', async () => {
  const { subject, harness } = loadSubject()
  harness.mode = 'timeout'
  harness.startup = true
  const host = new subject.EngineHost()
  const result = await host.start('embedded')
  expect(result).toMatchObject({ phase: 'error', startupStage: 'health', preferredPort: 12323, attemptedPort: 12325 })
  expect(result.error).toContain('本机引擎在等待健康检查时失败（端口 12325）')
})

test('local startup diagnostics distinguish each handshake stage without exposing a token', async () => {
  const { subject, harness } = loadSubject()
  const host = new subject.EngineHost()
  const controlled = host as unknown as {
    prepareRequestHeaders: () => Promise<Record<string, string>>
  }
  controlled.prepareRequestHeaders = async () => ({})
  for (const [mode, stage] of [['fail-meta', 'meta'], ['ok', 'tools']] as const) {
    harness.mode = mode
    harness.startup = true
    harness.fallbacks.length = 0
    harness.calls.length = 0
    const result = await host.start('embedded')
    expect(harness.fallbacks).toEqual([{ port: 12323, reason: 'occupied' }])
    expect(result).toMatchObject({ phase: 'error', attemptedPort: 12325, preferredPort: 12323, startupStage: stage })
    expect((result as { error: string }).error).toContain('端口 12325')
    expect((result as { error: string }).error).toContain(stage === 'tools' ? '验证工具访问' : '校验引擎身份')
  }
})




