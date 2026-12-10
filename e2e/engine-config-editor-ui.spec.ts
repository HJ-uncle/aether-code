/** EngineSettingsView aether.json Monaco editor: syntax highlighting, user/project scopes, validation errors, and restart reminder. */
import { chromium, expect, test, type Locator, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { basename, extname, join, resolve } from 'node:path'
import type { EngineRequestInput } from '../src/shared/ipc'

const root = resolve(__dirname, '..')
const fixtureDir = resolve(root, '.e2e-tmp/engine-config-editor-ui')
const executablePath = [
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'
].find(existsSync)
test.use({ launchOptions: { executablePath }, reducedMotion: 'reduce', viewport: { width: 1120, height: 900 } })

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
}

let server: Server | undefined
let baseUrl = ''

async function replaceMonacoJson(page: Page, input: Locator, text: string): Promise<void> {
  await input.focus()
  await page.keyboard.press('ControlOrMeta+A')
  await input.evaluate((element, value) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', value)
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, text)
}

async function readMonacoJson(page: Page, editor: Locator, input: Locator): Promise<string> {
  await expect(editor).not.toHaveAttribute('inert', '')
  await input.focus()
  await page.keyboard.press('ControlOrMeta+A')
  return input.evaluate((element) => {
    const data = new DataTransfer()
    element.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
    return data.getData('text/plain').replace(/\r\n/g, '\n')
  })
}

test.beforeAll(async () => {
  rmSync(fixtureDir, { recursive: true, force: true })
  mkdirSync(fixtureDir, { recursive: true })
  const builtWorkers = new Set<string>()
  await build({
    stdin: {
      resolveDir: root,
      sourcefile: 'engine-config-editor-fixture.tsx',
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { AppContext } from '@renderer/core/app-context'
        import { publishEngineSource } from '@renderer/core/engine/source'
        import { DEFAULT_SETTINGS } from '@shared/ipc'
        import '@renderer/assets/app.css'
        import { EngineSettingsView } from '@renderer/features/settings/EngineSettingsView'
        const snapshot = { mode: 'embedded', baseUrl: 'http://127.0.0.1:18000', phase: 'ready', instanceId: 'fixture-engine' }
        const emptyAccount = { status: 'unavailable', user: null, providers: [], serviceUrl: '', persistence: 'none', message: null, registrationEnabled: false }
        window.aether = {
          engine: {
            request: (input) => window.fixtureRequest(input),
            restart: async () => snapshot,
            stop: async () => snapshot,
            openAdmin: async () => ({ ok: true }),
            listLocalVersions: async () => ({ ok: true, versions: [] }),
            getRuntimeStatus: async () => ({ ok: true, candidates: [] }),
            onRuntimeStatus: () => () => {}
          },
          account: {
            getState: async () => emptyAccount,
            onChanged: () => () => {},
            bootstrap: async () => emptyAccount
          }
        }
        publishEngineSource(snapshot)
        const settings = { ...DEFAULT_SETTINGS, lastSessionId: 'session-editor' }
        const context = {
          ready: true,
          settings,
          userSettings: settings,
          settingsLoaded: true,
          refreshSettings: async () => {},
          updateSettings: async () => {},
          engine: { snapshot }
        }
        createRoot(document.getElementById('settings')).render(
          <AppContext.Provider value={context}><EngineSettingsView /></AppContext.Provider>
        )
      `
    },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    outfile: join(fixtureDir, 'fixture.js'),
    tsconfig: resolve(root, 'tsconfig.web.json'),
    define: { 'process.env.NODE_ENV': '"test"' },
    loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file', '.png': 'file', '.svg': 'file' },
    plugins: [{
      name: 'vite-inline-and-worker-imports',
      setup(builder) {
        builder.onResolve({ filter: /\?inline$/ }, async (args) => {
          const resolved = await builder.resolve(args.path.replace(/\?inline$/, ''), {
            resolveDir: args.resolveDir,
            kind: 'import-statement'
          })
          if (resolved.errors.length) return { errors: resolved.errors }
          return { path: resolved.path, namespace: 'vite-inline' }
        })
        builder.onLoad({ filter: /.*/, namespace: 'vite-inline' }, (args) => ({
          contents: readFileSync(args.path, 'utf8'),
          loader: 'text'
        }))
        builder.onResolve({ filter: /\?worker$/ }, async (args) => {
          const resolved = await builder.resolve(args.path.replace(/\?worker$/, ''), {
            resolveDir: args.resolveDir,
            kind: 'import-statement'
          })
          if (resolved.errors.length) return { errors: resolved.errors }
          return { path: resolved.path, namespace: 'monaco-worker' }
        })
        builder.onLoad({ filter: /.*/, namespace: 'monaco-worker' }, async (args) => {
          const filename = `${basename(args.path).replace(/\.js$/, '')}.bundle.js`
          if (!builtWorkers.has(filename)) {
            builtWorkers.add(filename)
            await build({
              entryPoints: [args.path],
              bundle: true,
              format: 'iife',
              platform: 'browser',
              outfile: join(fixtureDir, filename),
              logLevel: 'silent'
            })
          }
          return {
            contents: `export default class extends Worker { constructor(options) { super(${JSON.stringify(`/${filename}`)}, options) } }`,
            loader: 'js'
          }
        })
      }
    }]
  })

  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': MIME_TYPES['.html'] })
      res.end('<!doctype html><html lang="zh-CN" data-appearance="light"><head><link rel="stylesheet" href="/fixture.css"></head><body><main id="settings"></main><script src="/fixture.js"></script></body></html>')
      return
    }
    const target = resolve(fixtureDir, `.${pathname}`)
    if (!target.startsWith(fixtureDir) || !existsSync(target)) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    res.writeHead(200, { 'content-type': MIME_TYPES[extname(target)] ?? 'application/octet-stream' })
    res.end(readFileSync(target))
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Failed to bind fixture server')
  baseUrl = `http://127.0.0.1:${address.port}`
})

test.afterAll(async () => {
  await new Promise<void>((done) => server?.close(() => done()) ?? done())
  rmSync(fixtureDir, { recursive: true, force: true })
})

test('在引擎设置页使用 Monaco JSON 高亮编辑器读写用户级与项目级 aether.json，展示校验错误与重启提示', async ({ page }) => {
  const files: Record<'user' | 'project', Record<string, unknown>> = {
    user: { osmMode: 'balanced' },
    project: {}
  }
  const writes: EngineRequestInput[] = []
  await page.exposeFunction('fixtureRequest', (request: EngineRequestInput) => {
    const { method, path, query, body } = request
    if (method === 'GET' && path === '/config') {
      return {
        ok: true,
        code: 200,
        data: {
          contract: { id: 'aether.engine.config', version: 1, schema: 'aether://config-contract/v1' },
          workspace: { scope: 'session', sessionId: query?.sessionId ?? 'session-editor', workspaceRoot: 'D:/repo', bound: true },
          launchContract: { workspaceRoot: 'D:/repo', projectConfigMode: 'trusted' },
          effective: { environment: { diagnostics: [] } }
        }
      }
    }
    if (method === 'GET' && path === '/config/file') {
      const scope = query?.scope === 'project' ? 'project' : 'user'
      return {
        ok: true,
        code: 200,
        data: {
          scope,
          file: scope === 'project' ? 'D:/repo/.ae/aether.json' : 'C:/Users/demo/.aether/aether.json',
          exists: scope === 'user',
          canEdit: true,
          projectConfigMode: 'trusted',
          effective: true,
          config: files[scope],
          parseError: null,
          redactedEnvKeys: [],
          allowedKeys: scope === 'project' ? ['osmMode', 'agent'] : ['osmMode', 'defaultSecurityMode', 'agent', 'agents', 'env'],
          allowedAgentKeys: ['contextWindowBudget', 'toolOutputMaxChars'],
          allowedAgentsKeys: scope === 'project' ? [] : ['enabled', 'defaultReasoningEffort'],
          allowedEnvKeys: scope === 'project' ? [] : ['REASONING_EFFORT'],
          diagnostics: []
        }
      }
    }
    if (method === 'PUT' && path === '/config/file') {
      writes.push(request)
      const payload = body as { scope: 'user' | 'project'; rawText: string }
      const parsed = JSON.parse(payload.rawText) as Record<string, unknown>
      if (parsed.env && typeof parsed.env === 'object' && 'OPENAI_API_KEY' in (parsed.env as Record<string, unknown>)) {
        return {
          ok: false,
          code: 400,
          message: 'env.OPENAI_API_KEY 不允许写入配置文件',
          data: {
            issues: [{ path: 'env.OPENAI_API_KEY', code: 'forbidden-env-key', message: '不允许在 aether.json 中写入凭据或高危环境变量：OPENAI_API_KEY' }]
          }
        }
      }
      files[payload.scope] = parsed
      return {
        ok: true,
        code: 200,
        data: {
          scope: payload.scope,
          file: payload.scope === 'project' ? 'D:/repo/.ae/aether.json' : 'C:/Users/demo/.aether/aether.json',
          exists: true,
          canEdit: true,
          projectConfigMode: 'trusted',
          effective: true,
          config: parsed,
          parseError: null,
          redactedEnvKeys: [],
          changed: true,
          requiresRestart: true,
          restartKeys: ['projectDocMaxBytes'],
          diagnostics: []
        }
      }
    }
    throw Error(`Unexpected config request: ${method} ${path}`)
  })

  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.goto(baseUrl)

  const configSection = page.getByText('配置文件（aether.json）', { exact: true })
  await expect(configSection).toBeVisible()
  const editor = page.getByTestId('aether-config-editor')
  await expect(editor).toBeHidden()
  await configSection.click()
  const editorInput = editor.getByRole('textbox', { name: 'aether.json 编辑器', exact: true })
  await expect(editor.locator('.monaco-editor'), `pageErrors=${JSON.stringify(pageErrors)}`).toBeVisible()
  await expect.poll(() => readMonacoJson(page, editor, editorInput)).toBe('{\n  "osmMode": "balanced"\n}')

  // Verify JSON syntax highlighting distinguishes property keys from string values.
  await expect.poll(async () => editor.evaluate((rootEl) => {
    const spans = Array.from(rootEl.querySelectorAll('.view-lines span[class*="mtk"]'))
    const keySpan = spans.find((span) => span.textContent?.includes('"osmMode"'))
    const valueSpan = spans.find((span) => span.textContent?.includes('"balanced"'))
    if (!keySpan || !valueSpan) return null
    const keyColor = getComputedStyle(keySpan).color
    const valueColor = getComputedStyle(valueSpan).color
    return { keyClass: keySpan.className, valueClass: valueSpan.className, distinct: keyColor !== valueColor }
  })).toEqual(expect.objectContaining({ distinct: true }))

  await replaceMonacoJson(page, editorInput, '{"env":{"OPENAI_API_KEY":"secret"}}')
  await page.getByTestId('aether-config-save').click()
  await expect(page.locator('.notice--error[role="alert"]')).toContainText('env.OPENAI_API_KEY')

  await replaceMonacoJson(page, editorInput, '{"osmMode":"methodology","projectDocMaxBytes":65536}')
  await page.getByTestId('aether-config-save').click()
  const savedNotice = page.getByRole('status').filter({ hasText: /aether\.json 已保存/ })
  await expect(savedNotice).toBeVisible()
  await expect(savedNotice).toContainText('projectDocMaxBytes')

  await page.getByRole('group', { name: '配置文件作用域' }).getByRole('radio', { name: '项目级（工作区）', exact: true }).click()
  await expect(page.getByText('D:/repo/.ae/aether.json')).toBeVisible()
  await expect.poll(() => readMonacoJson(page, editor, editorInput)).toBe('{}')
  await replaceMonacoJson(page, editorInput, '{"agent":{"contextWindowBudget":192000}}')
  await page.getByTestId('aether-config-save').click()
  await expect(savedNotice).toBeVisible()
  expect(writes).toHaveLength(3)
  expect(pageErrors).toEqual([])
})
