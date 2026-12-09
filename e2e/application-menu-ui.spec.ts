/** Real Electron menu integration: visible targets, submenu keyboard navigation,
 * task dialogs, shared settings and compact-window behavior. The isolated
 * profile disables engine startup; no account, workspace or engine is changed. */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp/application-menu')
let app: ElectronApplication | undefined, page: Page, profile = '', documentationUrl = ''
const errors: string[] = []

async function windowSize(width: number): Promise<void> {
  await page.setViewportSize({ width, height: 850 })
  await expect.poll(() => page.evaluate(() => innerWidth), { timeout: 5000 }).toBe(width)
}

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
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.show(); window.focus() })
  await expect(page.locator('.workbench')).toBeVisible({ timeout: 45_000 })
  await windowSize(1440)
  console.log('MENU_LAYOUT', await page.evaluate(() => ({
    width: innerWidth, screen: screen.width, ratio: devicePixelRatio,
    media: matchMedia('(max-width: 1080px)').matches,
    display: getComputedStyle(document.querySelector('.menu-bar__menus')!).display,
    zoom: getComputedStyle(document.documentElement).zoom,
    rules: [...document.styleSheets].flatMap(sheet => { try { return [...sheet.cssRules].filter(rule => rule.cssText.includes('menu-bar__menus')).map(rule => rule.cssText) } catch { return [] } })
  })))
})

test.afterEach(async ({}, info) => {
  await info.attach('app-errors', { body: JSON.stringify(errors, null, 2), contentType: 'application/json' })
  if (info.status !== info.expectedStatus && page && !page.isClosed()) await page.screenshot({ path: info.outputPath('failure.png') })
  expect(errors).toEqual([])
  errors.length = 0
  await page.keyboard.press('Escape')
})

test.afterAll(async () => {
  try {
    await app?.close()
    if (documentationUrl) {
      await expect.poll(async () => {
        try { await fetch(documentationUrl, { signal: AbortSignal.timeout(1000) }); return true }
        catch { return false }
      }).toBe(false)
    }
  } finally {
    if (profile) {
      const target = resolve(profile)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('profile-')) throw new Error('Unsafe menu fixture cleanup')
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('无任务时提供真实全局入口，会话链接使用原导航对话框', async () => {
  for (const label of ['文件', '任务', '查看', '工具', '设置', '窗口', '帮助']) {
    await expect(page.locator('.menu-bar__menus').getByRole('button', { name: label, exact: true })).toBeVisible()
  }
  await page.locator('.menu-bar__menus').getByRole('button', { name: '文件', exact: true }).click()
  await page.getByRole('menuitem', { name: '打开任务', exact: true }).click()
  const submenu = page.getByRole('menu', { name: '打开任务', exact: true })
  await expect(submenu.getByRole('menuitem', { name: '暂无历史任务', exact: true })).toBeDisabled()
  await submenu.getByRole('menuitem', { name: '从会话链接打开…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '从会话链接打开', exact: true })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('textbox', { name: '会话链接', exact: true }).fill('not-a-conversation-link')
  await dialog.getByRole('button', { name: '打开', exact: true }).click()
  await expect(page.getByText('会话链接格式不正确。', { exact: true })).toBeVisible()
})

test('设置二级菜单支持键盘上下移动和返回，Enter 打开原设置', async () => {
  await page.locator('.menu-bar__menus').getByRole('button', { name: '设置', exact: true }).focus()
  await page.keyboard.press('ArrowDown')
  const appearance = page.getByRole('menuitem', { name: '外观与键盘', exact: true })
  await appearance.focus()
  await page.keyboard.press('ArrowRight')
  const submenu = page.getByRole('menu', { name: '外观与键盘', exact: true })
  await expect(submenu.getByRole('menuitem', { name: /跟随系统/ })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(page.getByRole('menuitem', { name: '键盘快捷键', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('tab', { name: '键盘', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('所有应用菜单保留中文标题，未就绪的编辑与预览功能不会显示命令 ID', async () => {
  for (const label of ['文件', '任务', '查看', '工具', '设置', '窗口', '帮助']) {
    await page.locator('.menu-bar__menus').getByRole('button', { name: label, exact: true }).click()
    const menu = page.getByRole('menu', { name: label, exact: true })
    const groups = menu.getByRole('menuitem', { expanded: false })
    for (let index = 0; index < await groups.count(); index++) await groups.nth(index).hover()
    const exposed = await page.locator('[role="menuitem"]').evaluateAll(items => items
      .filter(item => item.getClientRects().length && !item.closest('[aria-hidden="true"]'))
      .map(item => item.textContent?.trim() ?? '')
      .filter(label => /^aether\.[\w.]+/.test(label)))
    expect(exposed, `${label} 菜单不应显示命令 ID`).toEqual([])
    if (label === '查看') {
      await menu.getByRole('menuitem', { name: '预览', exact: true }).hover()
      const preview = page.getByRole('menu', { name: '预览', exact: true })
      await expect(preview.getByRole('menuitem', { name: '切换自动换行', exact: true })).toBeDisabled()
      await expect(preview.getByRole('menuitem', { name: '折叠代码', exact: true })).toBeDisabled()
      await expect(preview.getByRole('menuitem', { name: '增大代码字体', exact: true })).toBeDisabled()
    }
    await page.keyboard.press('Escape')
  }
})

test('工具子菜单与对应父项对齐，中文命令名称不会退化为命令 ID', async () => {
  await page.locator('.menu-bar__menus').getByRole('button', { name: '工具', exact: true }).click()
  const parent = page.getByRole('menu', { name: '工具', exact: true })
  const trigger = parent.getByRole('menuitem', { name: '插件', exact: true })
  await trigger.hover()
  const submenu = page.getByRole('menu', { name: '插件', exact: true })
  await expect(submenu.getByRole('menuitem', { name: '新建插件…', exact: true })).toBeVisible()
  await expect(submenu.getByRole('menuitem', { name: '导入插件…', exact: true })).toBeVisible()
  await expect(submenu.getByRole('menuitem', { name: '插件开发', exact: true })).toBeVisible()
  await expect(submenu.getByRole('menuitem')).toHaveCount(4)
  const parentBox = await parent.boundingBox(), triggerBox = await trigger.boundingBox(), submenuBox = await submenu.boundingBox()
  expect(parentBox).not.toBeNull()
  expect(triggerBox).not.toBeNull()
  expect(submenuBox).not.toBeNull()
  expect(submenuBox!.x).toBeGreaterThanOrEqual(parentBox!.x + parentBox!.width)
  await expect(parent).toHaveCSS('box-shadow', 'none')
  await expect(submenu).toHaveCSS('box-shadow', 'none')
  await expect(submenu).toHaveCSS('border-top-style', 'solid')
  expect(parentBox).not.toBeNull()
  expect(triggerBox).not.toBeNull()
  expect(submenuBox).not.toBeNull()
  await expect.poll(async () => {
    const alignedTrigger = await trigger.boundingBox(), alignedSubmenu = await submenu.boundingBox()
    return alignedTrigger && alignedSubmenu ? Math.abs(alignedTrigger.y - alignedSubmenu.y) : Number.POSITIVE_INFINITY
  }).toBeLessThanOrEqual(4)
  expect(submenuBox!.x).toBeGreaterThanOrEqual(parentBox!.x + parentBox!.width)
})

test('窄窗口收拢菜单且内容不裁切，帮助关于读取真实诊断', async ({}, info) => {
  await windowSize(720)
  await expect(page.locator('.menu-bar__menus')).toBeHidden()
  await page.getByRole('button', { name: '应用菜单', exact: true }).click()
  const menu = page.locator('.menu-bar__dropdown')
  await expect(menu.getByRole('group', { name: '帮助', exact: true })).toBeVisible()
  const bounds = await menu.boundingBox()
  expect(bounds).not.toBeNull()
  expect(bounds!.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(720)
  await page.screenshot({ path: info.outputPath('compact-menu.png'), animations: 'disabled' })
  await info.attach('compact-menu', { path: info.outputPath('compact-menu.png'), contentType: 'image/png' })
  await menu.getByRole('group', { name: '帮助', exact: true }).getByRole('menuitem', { name: '关于 Aether', exact: true }).click()
  const about = page.getByRole('dialog', { name: '关于 Aether', exact: true })
  await expect(about).toBeVisible()
  await expect(about).toContainText('Electron')
  await expect(about).toContainText('平台: win32')
  await expect(about).not.toContainText('127.0.0.1')
  await windowSize(1440)
})

test('帮助菜单提供「打开 Aether 文档」并通过本机服务打开首页', async () => {
  await page.locator('.menu-bar__menus').getByRole('button', { name: '帮助', exact: true }).click()
  const helpMenu = page.getByRole('menu', { name: '帮助', exact: true })
  await expect(helpMenu.getByRole('menuitem', { name: '打开 Aether 文档', exact: true })).toBeVisible()
  await expect(helpMenu.getByRole('menuitem', { name: '文档中心', exact: true })).toHaveCount(0)
  await expect(helpMenu.getByRole('menuitem', { name: '用户指南', exact: true })).toHaveCount(0)
  await expect(helpMenu.getByRole('menuitem', { name: '插件 API 文档', exact: true })).toHaveCount(0)

  await app!.evaluate(({ shell }) => {
    const state = globalThis as { __origOpenExternal?: typeof shell.openExternal; __openedUrls?: string[] }
    state.__origOpenExternal = shell.openExternal.bind(shell)
    state.__openedUrls = []
    shell.openExternal = async (target: string) => { state.__openedUrls!.push(target) }
  })
  try {
    await helpMenu.getByRole('menuitem', { name: '打开 Aether 文档', exact: true }).click()
    await expect(page.getByText('已在系统浏览器中打开 Aether 文档。', { exact: true })).toBeVisible()
    const openedUrls = await app!.evaluate(() => (globalThis as { __openedUrls?: string[] }).__openedUrls ?? [])
    expect(openedUrls).toHaveLength(1)
    documentationUrl = openedUrls[0]
    const url = new URL(documentationUrl)
    expect(url.protocol).toBe('http:')
    expect(url.hostname).toBe('127.0.0.1')
    expect(url.pathname).toBe('/docs/')
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await response.text()).toContain('Aether')
  } finally {
    await app!.evaluate(({ shell }) => {
      const state = globalThis as { __origOpenExternal?: typeof shell.openExternal; __openedUrls?: string[] }
      if (state.__origOpenExternal) shell.openExternal = state.__origOpenExternal
      delete state.__origOpenExternal
      delete state.__openedUrls
    })
  }
})
