/**
 * 真机 Electron E2E 测试（W1-3）：
 * 验证主工作台 BrowserWindow 在 OS 级 sandbox: true 下正常启动、
 * 沙箱化 preload 正确挂载 window.aether、核心主进程 IPC 全部可用、
 * 加固后的 fs.allowRoot / fs.readExternalFile 边界生效，且沙箱 iframe 零权限暴露。
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, parse, resolve } from 'node:path'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp', 'workbench-sandbox-security')

let app: ElectronApplication
let page: Page
let fixture = ''
const pageErrors: string[] = []

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'run-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({
    engineMode: 'embedded',
    autoStartEngine: false,
    lastSessionId: '',
    lastFolder: '',
    appearance: 'dark',
    thinkingMode: 'off',
  }))

  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL'].includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  env.AETHER_GLOBAL_DIR = join(fixture, 'global')

  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`],
    cwd: root,
    env,
  })
  page = await app.firstWindow()
  page.on('pageerror', err => pageErrors.push(err.message))
  page.on('crash', () => pageErrors.push('Renderer crashed'))
  await page.waitForLoadState('domcontentloaded')
})

test.afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('主窗口在 sandbox: true 下启动，preload 正确暴露 window.aether 且主进程 IPC 边界生效', async () => {
  // 1. 主进程确认主窗口运行在沙箱进程（Chromium renderer process sandboxed === true）
  const processSandboxed = await app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const win = BrowserWindow.getAllWindows()[0]
    const pid = win.webContents.getOSProcessId()
    const metric = electronApp.getAppMetrics().find(m => m.pid === pid)
    return {
      hasWindow: Boolean(win),
      pid,
      sandboxed: metric?.sandboxed ?? null,
    }
  })
  expect(processSandboxed.hasWindow).toBe(true)
  expect(processSandboxed.sandboxed).toBe(true)

  // 2. 渲染进程确认无 Node 全局泄露且 window.aether 正常挂载
  const bridgeState = await page.evaluate(async () => {
    const hasAether = typeof window.aether === 'object' && window.aether !== null
    const hasNodeGlobals = {
      require: typeof (globalThis as Record<string, unknown>).require !== 'undefined',
      process: typeof (globalThis as Record<string, unknown>).process !== 'undefined',
      dirname: typeof (globalThis as Record<string, unknown>).__dirname !== 'undefined',
    }
    const settings = await window.aether.settings.get()
    const graphics = await window.aether.graphics.getSnapshot()
    const isMax = await window.aether.window.isMaximized()
    return { hasAether, hasNodeGlobals, appearance: settings.appearance, hasGraphics: Boolean(graphics), isMax }
  })
  expect(bridgeState.hasAether).toBe(true)
  expect(bridgeState.hasNodeGlobals).toEqual({ require: false, process: false, dirname: false })
  expect(bridgeState.appearance).toBe('dark')
  expect(bridgeState.hasGraphics).toBe(true)
  expect(typeof bridgeState.isMax).toBe('boolean')

  // 3. 验证加固后的 fs.allowRoot 与 fs.readExternalFile 在真实 IPC 链路下生效
  const safeProjectDir = join(fixture, 'safe-project')
  mkdirSync(safeProjectDir, { recursive: true })
  const noteFile = join(safeProjectDir, 'readme.txt')
  writeFileSync(noteFile, 'sandbox-ok', 'utf8')

  const sshDir = join(fixture, '.ssh')
  mkdirSync(sshDir, { recursive: true })
  const fakeKey = join(sshDir, 'id_rsa')
  writeFileSync(fakeKey, 'private-key', 'utf8')

  const driveRoot = parse(fixture).root
  await expect(page.evaluate(dir => window.aether.fs.allowRoot(dir), safeProjectDir)).resolves.toBeUndefined()
  await expect(page.evaluate(dir => window.aether.fs.allowRoot(dir), driveRoot)).rejects.toThrow('不能将磁盘或文件系统根目录授权为工作区')
  if (process.platform === 'win32') {
    const winDir = process.env.SystemRoot || 'C:\\Windows'
    await expect(page.evaluate(dir => window.aether.fs.allowRoot(dir), winDir)).rejects.toThrow('不能将系统目录授权为工作区')
  }

  const normalRead = await page.evaluate(file => window.aether.fs.readExternalFile(file), noteFile)
  expect(normalRead.content).toBe('sandbox-ok')
  await expect(page.evaluate(file => window.aether.fs.readExternalFile(file), fakeKey)).rejects.toThrow('拒绝读取敏感凭据目录中的外部文件')

  // 4. 验证隔离 iframe（aether-inline-preview:）无法获取 window.aether
  const { url: previewUrl } = await page.evaluate(() =>
    window.aether.inlinePreview.create('<!doctype html><html><body><div id="probe"></div><script>document.getElementById("probe").textContent=String(typeof window.aether)</script></body></html>')
  )
  try {
    await page.evaluate(url => {
      const iframe = document.createElement('iframe')
      iframe.id = 'sandbox-probe-iframe'
      iframe.setAttribute('sandbox', 'allow-scripts allow-forms')
      iframe.src = url
      document.body.appendChild(iframe)
    }, previewUrl)
    const probeFrame = page.frameLocator('#sandbox-probe-iframe')
    await expect(probeFrame.locator('#probe')).toHaveText('undefined')
  } finally {
    await page.evaluate(url => window.aether.inlinePreview.release(url), previewUrl)
  }

  expect(pageErrors).toEqual([])
})
