/** macOS workbench toolbar rendering and navigation in a real Electron window.
 * The Windows host cannot verify native traffic lights or the system menu bar. */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp/mac-titlebar')
let app: ElectronApplication | undefined, page: Page, profile = ''
const errors: string[] = []

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true })
  profile = mkdtempSync(join(fixtureRoot, 'profile-'))
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    engineMode: 'remote', remoteBaseUrl: 'http://127.0.0.1:1', autoStartEngine: false,
    remoteWorkspaceRoot: '', lastFolder: '', lastSessionId: '', appearance: 'light', accent: 'blue'
  }))
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
  for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL', 'AETHER_IDE_REMOTE_INSTANCE_TOKEN'].includes(key.toUpperCase())) delete env[key]
  env.AETHER_GLOBAL_DIR = join(profile, 'global')
  app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`], cwd: root, env })
  page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.show()
    window.focus()
    ipcMain.handle('aether:native-application-menu:sync', (_event, snapshot) => {
      Object.assign(globalThis, { __macMenuSnapshot: snapshot })
    })
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' })
    const preferences = JSON.stringify({ registeredPaths: ['/tmp/mac-workspace'], pinnedPaths: [], archivedPaths: [], names: {}, selectedPath: null, selectedCollection: 'projects', sort: 'recent' })
    localStorage.setItem('aether.work.projects.v1', preferences)
    localStorage.setItem('aether.work.projects.v1:remote%3Ahttp%3A%2F%2F127.0.0.1%3A1', preferences)
  })
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('Renderer crashed'))
  await page.reload()
  await expect(page.locator('.mac-titlebar')).toBeVisible({ timeout: 45_000 })
  await page.setViewportSize({ width: 1440, height: 850 })
})

test.afterAll(async () => {
  try { await app?.close() } finally {
    if (profile) {
      const target = resolve(profile)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('profile-')) throw new Error('Unsafe macOS toolbar fixture cleanup')
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('单排工具栏对齐品牌并保留账号，不重复绘制窗口按钮', async ({}, info) => {
  expect(errors).toEqual([])
  const menu = await app!.evaluate(() => (globalThis as { __macMenuSnapshot?: { menus?: { label: string }[] } }).__macMenuSnapshot)
  expect(menu?.menus?.map(group => group.label)).toEqual(expect.arrayContaining(['Aether', '文件', '任务', '编辑', '查看', '工具', '设置', '窗口', '帮助']))
  await expect(page.locator('.workbench > header')).toHaveCount(2)
  await expect(page.locator('.mac-titlebar__native-host')).toBeHidden()
  await expect(page.locator('.mac-titlebar')).toBeVisible()
  await expect(page.locator('.mac-titlebar .menu-bar__win')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '登录账号', exact: true })).toBeVisible()
  await expect(page.locator('.mac-titlebar')).toHaveCSS('-webkit-app-region', 'drag')
  await expect(page.getByRole('button', { name: '选择工作区', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '搜索项目或任务', exact: true })).toHaveCount(0)
  const alignment = await page.locator('.mac-titlebar').evaluate(element => {
    const traffic = element.querySelector('.mac-titlebar__traffic-inset')!.getBoundingClientRect()
    const brand = element.querySelector('.menu-bar__brand')!.getBoundingClientRect()
    return { trafficRight: traffic.right, brandLeft: brand.left, brandCenter: brand.top + brand.height / 2, barCenter: element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2 }
  })
  expect(alignment.brandLeft).toBeGreaterThanOrEqual(alignment.trafficRight)
  expect(alignment.brandLeft - alignment.trafficRight).toBeLessThanOrEqual(4)
  expect(Math.abs(alignment.brandCenter - alignment.barCenter)).toBeLessThanOrEqual(1)
  const bar = await page.locator('.mac-titlebar').boundingBox()
  const content = await page.locator('.mode-deck').boundingBox()
  expect(bar).not.toBeNull()
  expect(content).not.toBeNull()
  expect(Math.abs(bar!.y + bar!.height - content!.y)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: info.outputPath('mac-toolbar.png'), animations: 'disabled' })

  await page.setViewportSize({ width: 1024, height: 850 })
  await expect(page.locator('.mac-titlebar .menu-bar__brand-name')).toBeHidden()
  await expect(page.locator('.mac-titlebar .account-menu__login-label')).toBeHidden()
  await expect(page.locator('.mac-titlebar .account-avatar')).toBeVisible()
  const compactBar = await page.locator('.mac-titlebar').evaluate(element => ({
    width: element.clientWidth, scrollWidth: element.scrollWidth
  }))
  expect(compactBar.scrollWidth).toBeLessThanOrEqual(compactBar.width)
  const compactControls = await page.locator('.mac-titlebar .menu-bar__brand, .mac-titlebar .account-menu__trigger').evaluateAll(elements =>
    elements.map(element => {
      const rect = element.getBoundingClientRect()
      return { left: rect.left, right: rect.right, width: rect.width, height: rect.height }
    }))
  expect(compactControls).toHaveLength(2)
  expect(compactControls[1].width).toBeGreaterThanOrEqual(30)
  expect(compactControls[1].height).toBeGreaterThanOrEqual(32)
  expect(compactControls[0].right).toBeLessThanOrEqual(compactControls[1].left)
  await page.screenshot({ path: info.outputPath('mac-toolbar-compact.png'), animations: 'disabled' })

  await page.getByRole('button', { name: '登录账号', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '个人账号', exact: true })).toHaveAttribute('aria-selected', 'true')
  expect(errors).toEqual([])
})
