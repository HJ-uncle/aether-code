/** AI browser_open workspace-file authorization through the real bridge,
 * service and preview HTTP server. Only Electron views are inert test doubles. */
import { expect, test } from '@playwright/test'
import { build, type Plugin } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BrowserWindow } from 'electron'
import type { EngineSnapshot } from '../src/shared/ipc'

type Subject = typeof import('../src/main/browser-bridge') &
  typeof import('../src/main/browser-workspace-preview') &
  typeof import('../src/main/browser-preview') &
  typeof import('../src/main/browser/service') &
  Pick<typeof import('../src/main/fs/file-service'), 'getAllowedRoots'> & {
    engineHost: {
      getSnapshot(): EngineSnapshot
      setSnapshot(snapshot: EngineSnapshot): void
      prepareRequestHeaders(): Promise<Record<string, string>>
      on(event: string, listener: (snapshot: EngineSnapshot) => void): void
      off(event: string, listener: (snapshot: EngineSnapshot) => void): void
    }
  }

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp', 'browser-workspace-preview')
const requireModule = createRequire(__filename)
let compiled = '', fixture = ''
let preview: InstanceType<Subject['BrowserPreviewServer']> | undefined

const ports = `(() => {
  let snapshot
  const listeners = new Set()
  const host = {
    getSnapshot: () => snapshot,
    get baseUrl() { return snapshot?.baseUrl },
    requestSignal: new AbortController().signal,
    setSnapshot: value => { snapshot = value; for (const listener of listeners) listener(value) },
    prepareRequestHeaders: async () => ({}),
    on: (_event, listener) => listeners.add(listener),
    off: (_event, listener) => listeners.delete(listener),
  }
  return { host }
})()`

function snapshot(baseUrl: string, mode: 'embedded' | 'remote' = 'embedded', instanceId = 'local-test'): EngineSnapshot {
  return { mode, phase: 'ready', baseUrl, port: null, pid: null, adopted: false, entryPath: null,
    runtimeSource: null, version: null, dataDir: null, error: null, updatedAt: 1, instanceId }
}

function inertElectron() {
  const webContents = () => ({
    id: 1, on() {}, once() {}, setWindowOpenHandler() {}, isDestroyed: () => false,
    isLoading: () => false, loadURL: async () => {}, close() {},
    isDevToolsOpened: () => false, disableDeviceEmulation() {},
    debugger: { attached: false, on() {}, isAttached() { return this.attached }, attach() { this.attached = true }, detach() {}, sendCommand: async () => ({}) },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setZoomFactor() {}, getZoomFactor: () => 1,
  })
  return {
    app: { isReady: () => true, getPath: () => fixture },
    protocol: { registerSchemesAsPrivileged() {} },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {} }) },
    nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 1, height: 1 }) }) },
    WebContentsView: class {
      webContents = webContents()
      setBounds() {}
      setVisible() {}
    },
  }
}

function load() {
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'ports', compiled)(
    (name: string) => name === 'electron' ? inertElectron() : requireModule(name), module, module.exports, requireModule(join(fixtures, 'ports.cjs')))
  return module.exports as Subject
}

function service(subject: Subject): InstanceType<Subject['BrowserService']> {
  const owner = {
    isDestroyed: () => false, isMinimized: () => false, isVisible: () => true, once() {}, webContents: { on() {} },
    contentView: { addChildView() {}, removeChildView() {} },
  } as unknown as BrowserWindow
  return new subject.BrowserService(() => owner, () => {},
    (context, url) => preview ? subject.workspacePreviewUrl(context, url, preview) : Promise.reject(new Error('Workspace preview fixture is not initialized')))
}

interface PendingCommand { requestId: string; sessionId: string; action: 'open'; args: { url: string }; expiresAt: null }
interface ToolResult { requestId: string; success: boolean; error?: string; output?: string }
interface FixtureEngine {
  close(): Promise<void>
  baseUrl: string
  pending: PendingCommand[]
  results: ToolResult[]
  setBinding(root: string, epoch?: string): void
}

async function engineServer(subject: Subject, directory: string): Promise<FixtureEngine> {
  const { createServer } = requireModule('node:http') as typeof import('node:http')
  const pending: PendingCommand[] = [], results: ToolResult[] = []
  let binding = { root: directory, epoch: 'epoch-1' }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://engine.test')
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/v1/workspace/directory') {
      response.end(JSON.stringify({ code: 200, data: { root: binding.root, bindingEpoch: binding.epoch, entries: [] } }))
    } else if (request.method === 'POST' && url.pathname === '/api/v1/browser/clients') {
      response.end(JSON.stringify({ code: 200, data: { clientId: 'client-local', clientToken: 'test-token', sessionId: 'session-local' } }))
    } else if (request.method === 'GET' && url.pathname === '/api/v1/browser/clients/client-local/commands') {
      const commands = pending.splice(0)
      if (commands.length) response.end(JSON.stringify({ code: 200, data: { commands } }))
      else {
        const timer = setTimeout(() => response.end(JSON.stringify({ code: 200, data: { commands: [] } })), 5000)
        timer.unref()
        request.on('close', () => clearTimeout(timer))
      }
    } else if (request.method === 'POST' && url.pathname === '/api/v1/browser/clients/client-local/results') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => { results.push(JSON.parse(body) as ToolResult); response.end(JSON.stringify({ code: 200, data: {} })) })
    } else if (request.method === 'DELETE' && url.pathname === '/api/v1/browser/clients/client-local') {
      response.end(JSON.stringify({ code: 200, data: {} }))
    } else { response.statusCode = 404; response.end(JSON.stringify({ code: 404, message: 'Unexpected engine route' })) }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture engine did not bind')
  const baseUrl = `http://127.0.0.1:${address.port}`
  subject.engineHost.setSnapshot(snapshot(baseUrl))
  return { baseUrl, pending, results, setBinding: (root, epoch = 'epoch-1') => { binding = { root, epoch } },
    close: async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) } }
}

test.beforeAll(async () => {
  mkdirSync(fixtures, { recursive: true })
  writeFileSync(join(fixtures, 'ports.cjs'), `module.exports = ${ports}`)
  const controlledPorts: Plugin = { name: 'controlled-engine-host', setup(builder) {
    builder.onResolve({ filter: /(?:^|\/)host$/ }, () => ({ path: 'host', namespace: 'controlled-engine-host' }))
    builder.onLoad({ filter: /^host$/, namespace: 'controlled-engine-host' }, () => ({ contents: 'export const engineHost = ports.host' }))
  } }
  const result = await build({ stdin: {
    contents: `export * from './src/main/browser-bridge'; export * from './src/main/browser-workspace-preview';
      export * from './src/main/browser-preview'; export { BrowserService } from './src/main/browser/service';
      export { getAllowedRoots } from './src/main/fs/file-service'; export { engineHost } from './src/main/engine/host';`, resolveDir: root },
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', '@napi-rs/canvas', 'pdfjs-dist', 'exceljs'], write: false,
    plugins: [controlledPorts] })
  compiled = result.outputFiles[0].text
})
test.beforeEach(() => { fixture = mkdtempSync(join(fixtures, 'case-')) })
test.afterEach(() => {
  if (dirname(fixture) !== fixtures || !basename(fixture).startsWith('case-')) throw new Error('Unsafe preview fixture cleanup')
  rmSync(fixture, { recursive: true, force: true })
})

test('embedded AI browser_open serves an unlisted workspace file but rejects a file outside its root', async () => {
  const subject = load(), workspace = join(fixture, 'work-home'), outside = join(fixture, 'private')
  mkdirSync(workspace); mkdirSync(outside)
  const html = join(workspace, 'gomoku.html'), escaped = join(outside, 'escaped.html')
  writeFileSync(html, '<!doctype html><title>Gomoku fixture</title>')
  writeFileSync(escaped, '<!doctype html>private')
  const engine = await engineServer(subject, workspace)
  preview = new subject.BrowserPreviewServer()
  const browser = service(subject)
  const bridge = new subject.BrowserEngineBridge(browser, () => {})
  try {
    expect(subject.getAllowedRoots()).not.toContain(workspace)
    expect(await bridge.connect({ sessionId: 'session-local', expectedEngine: subject.engineHost.getSnapshot() })).toMatchObject({ status: 'connected' })
    engine.pending.push({ requestId: 'open-local', sessionId: 'session-local', action: 'open', args: { url: pathToFileURL(html).href }, expiresAt: null })
    await expect.poll(() => engine.results.length).toBe(1)
    expect(engine.results[0], engine.results[0]?.error).toMatchObject({ requestId: 'open-local', success: true })
    const opened = JSON.parse(engine.results[0].output ?? '{}') as { url?: string }
    expect(opened.url).toBeDefined()
    expect(new URL(opened.url!).protocol).toBe('http:')
    expect(new URL(opened.url!).hostname).toBe('127.0.0.1')
    expect(await (await fetch(opened.url!)).text()).toContain('Gomoku fixture')
    expect(subject.getAllowedRoots()).not.toContain(workspace)

    engine.pending.push({ requestId: 'open-outside', sessionId: 'session-local', action: 'open', args: { url: pathToFileURL(escaped).href }, expiresAt: null })
    await expect.poll(() => engine.results.length).toBe(2)
    expect(engine.results[1]).toMatchObject({ requestId: 'open-outside', success: false })
    expect(browser.list()).toHaveLength(1)
  } finally { bridge.dispose(); await bridge.disconnectAndWait(); browser.dispose(); preview.dispose(); await engine.close() }
})

test('workspace binding and realpath changes permanently revoke issued preview URLs', async () => {
  const subject = load(), actual = join(fixture, 'actual'), replacement = join(fixture, 'replacement'), linked = join(fixture, 'linked')
  mkdirSync(actual); mkdirSync(replacement)
  writeFileSync(join(actual, 'gomoku.html'), 'workspace')
  symlinkSync(actual, linked, 'junction')
  const engine = await engineServer(subject, linked), preview = new subject.BrowserPreviewServer()
  const identity = { mode: 'embedded' as const, baseUrl: engine.baseUrl, instanceId: 'local-test', accountId: null }
  try {
    const access = await subject.sessionPreviewAccess('session-local', identity)
    const url = await preview.open(join(linked, 'gomoku.html'), linked, access)
    expect(await (await fetch(url)).text()).toBe('workspace')

    engine.setBinding(replacement, 'epoch-2')
    expect((await fetch(url)).status).toBe(404)
    engine.setBinding(linked)
    expect((await fetch(url)).status).toBe(404)

    const rebound = await subject.sessionPreviewAccess('session-local', identity)
    const reboundUrl = await preview.open(join(linked, 'gomoku.html'), linked, rebound)
    renameSync(linked, join(fixture, 'old-link'))
    symlinkSync(replacement, linked, 'junction')
    expect((await fetch(reboundUrl)).status).toBe(404)
  } finally { preview.dispose(); await engine.close() }
})

test('remote AI file opens keep the existing rejection and create no preview or tab', async () => {
  const subject = load(), workspace = join(fixture, 'work-home')
  mkdirSync(workspace); writeFileSync(join(workspace, 'gomoku.html'), 'private')
  subject.engineHost.setSnapshot(snapshot('https://remote.example.test', 'remote', 'remote-test'))
  const browser = service(subject)
  try {
    const result = await browser.execute({ action: 'open', url: pathToFileURL(join(workspace, 'gomoku.html')).href },
      { sessionId: 'session-local', engineId: subject.browserEngineId(subject.engineHost.getSnapshot()) })
    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('远端引擎')
    expect(browser.list()).toEqual([])
    expect(subject.getAllowedRoots()).not.toContain(workspace)
    await expect(subject.sessionPreviewAccess('session-local', {
      mode: 'remote', baseUrl: 'https://remote.example.test', instanceId: 'remote-test', accountId: null
    })).rejects.toThrow()
  } finally { browser.dispose() }
})
