import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC, type EngineRequestInput } from '../src/shared/ipc'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import { ResourceSettingsFixture, resourceModel, resourceToken, resourceWorkspace } from './fixtures/resource-settings'
import { selectOption } from './fixtures/select'
import { initializeImageProfile, removeFixture } from './fixtures/work-image-session'

const labels = { observe: '仅观察', advisory: '智能提醒（默认）', enforce: '智能干预（实验性）' }
type Mode = keyof typeof labels

async function withDesktop(check: (page: Page, desktop: ElectronApplication) => Promise<void>, remote?: ResourceSettingsFixture) {
  const runs = join(root, '.e2e-tmp', 'governance-settings')
  mkdirSync(runs, { recursive: true })
  const run = mkdtempSync(join(runs, 'run-'))
  const profile = join(run, 'profile')
  let app: ElectronApplication | undefined
  const errors: string[] = []
  try {
    await initializeImageProfile(run)
    const env = isolatedEnv(run, 'file')
    if (remote) {
      await remote.start()
      writeFileSync(join(profile, 'settings.json'), JSON.stringify({
        engineMode: 'remote', remoteBaseUrl: remote.origin, remoteWorkspaceRoot: resourceWorkspace,
        autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: resourceModel
      }))
      env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = resourceToken
      env.AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL = remote.origin
    }
    app = await launchBackgroundDesktop(root, entry, profile, env)
    const page = await app.firstWindow()
    page.on('pageerror', error => errors.push(error.message))
    await expect.poll(() => page.evaluate(() => window.aether.engine.getSnapshot()), { timeout: 90_000 })
      .toMatchObject({ phase: 'ready', ...(remote ? { mode: 'remote', baseUrl: remote.origin } : { mode: 'embedded' }) })
    await check(page, app)
    expect(errors).toEqual([])
  } finally {
    try { await app?.close() } finally {
      await remote?.close()
      removeFixture(run, runs)
    }
  }
}

async function openGovernance(page: Page) {
  const settings = await settingsPage(page)
  const group = settings.locator('section').filter({ has: page.getByRole('heading', { name: 'Agent 执行', exact: true }) })
  const control = group.getByRole('button', { name: '智能循环保护', exact: true })
  const reset = group.getByRole('button', { name: '恢复默认', exact: true })
  async function reopen() {
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
    await settingsPage(page)
  }
  return { group, control, reset, reopen }
}

test('V01：客户端与内置引擎完全退出后，同一隔离目录保留循环保护设置', async () => {
  test.setTimeout(240_000)
  const runs = join(root, '.e2e-tmp', 'governance-settings')
  mkdirSync(runs, { recursive: true })
  const run = mkdtempSync(join(runs, 'run-'))
  const profile = join(run, 'profile')
  const env = isolatedEnv(run, 'file')
  async function session(first: boolean) {
    const app = await launchBackgroundDesktop(root, entry, profile, env)
    try {
      const page = await app.firstWindow()
      const snapshot = () => page.evaluate(() => window.aether.engine.getSnapshot())
      await expect.poll(snapshot, { timeout: 90_000 }).toMatchObject({ phase: 'ready', mode: 'embedded' })
      const desktop = app.process().pid
      const { pid: engine } = await snapshot()
      if (!desktop || !engine) throw new Error('Expected independent desktop and embedded engine PIDs')
      const { control } = await openGovernance(page)
      await expect(control).toBeEnabled()
      if (first) {
        await expect(control).toHaveText(labels.advisory)
        await selectOption(control, 'enforce', labels.enforce)
      }
      await expect(control).toHaveText(labels.enforce)
      await expect(control).toBeEnabled()
      const result = await page.evaluate(async () => window.aether.engine.request<{ GOVERNANCE_MODE: string }>({
        method: 'GET', path: '/settings', expectedEngine: await window.aether.engine.getSnapshot()
      }))
      expect(result).toMatchObject({ ok: true, data: { GOVERNANCE_MODE: 'enforce' } })
      console.log(`V01 ${first ? 'saved' : 'restarted'}: desktop=${desktop} engine=${engine} mode=${result.data?.GOVERNANCE_MODE}`)
      return { desktop, engine }
    } finally { await app.close() }
  }
  try {
    await initializeImageProfile(run)
    const before = await session(true)
    // Signal 0 only checks existence; never terminate a process by PID.
    for (const pid of [before.desktop, before.engine]) {
      await expect.poll(() => {
        try { process.kill(pid, 0); return false }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; throw error }
      }, { message: `PID ${pid} must exit before restart` }).toBe(true)
    }
    const after = await session(false)
    expect(after.desktop).not.toBe(before.desktop)
    expect(after.engine).not.toBe(before.engine)
  } finally { removeFixture(run, runs) }
})

test('设置 → 模型：内置引擎智能循环保护切换、回读、重开和恢复默认', async () => {
  await withDesktop(async page => {
    const { control, reset, reopen } = await openGovernance(page)
    async function verify(mode: Mode) {
      await expect(control).toHaveText(labels[mode])
      await expect(control).toBeEnabled()
      const result = await page.evaluate(async () => window.aether.engine.request<{ GOVERNANCE_MODE: string }>({
        method: 'GET', path: '/settings', expectedEngine: await window.aether.engine.getSnapshot()
      }))
      expect(result).toMatchObject({ ok: true, data: { GOVERNANCE_MODE: mode } })
    }
    await verify('advisory')
    await expect(reset).toBeDisabled()
    await selectOption(control, 'observe', labels.observe)
    await verify('observe')
    await selectOption(control, 'enforce', labels.enforce)
    await verify('enforce')
    await reopen()
    await verify('enforce')
    await reset.click()
    await verify('advisory')
    await expect(reset).toBeDisabled()
  })
})

test('设置 → 模型：循环保护和子代理并发保存失败互不影响，重读只恢复当前项', async () => {
  await withDesktop(async (page, desktop) => {
    // Only these two writes fail; all reads and successful writes reach the isolated embedded engine.
    await desktop.evaluate(({ ipcMain }, channel) => {
      type Handler = (event: unknown, input: EngineRequestInput) => unknown
      const original = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers.get(channel)
      if (!original) throw new Error('Missing engine request handler')
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (event, input: EngineRequestInput) => {
        if (input.path === '/settings' && input.method === 'PUT') {
          const body = input.body as Record<string, unknown>
          if (body.GOVERNANCE_MODE === 'observe') return { ok: false, code: 500, message: '循环保护保存失败' }
          if (body.SUBAGENT_CONCURRENCY_LIMIT === 7) return { ok: false, code: 500, message: '并发数量保存失败' }
        }
        return original(event, input)
      })
    }, IPC.invoke.engineRequest)
    const { group, control } = await openGovernance(page)
    const concurrency = page.locator('section').filter({ has: page.getByRole('heading', { name: '子代理执行', exact: true }) })
    const preset = concurrency.getByRole('button', { name: '子代理并发数量', exact: true })
    const draft = concurrency.getByRole('spinbutton', { name: '自定义子代理并发数量' })
    const retryMode = group.getByRole('button', { name: '重新读取执行设置' })
    const retryLimit = concurrency.getByRole('button', { name: '重新读取并发设置' })
    await expect(control).toBeEnabled()
    await selectOption(control, 'observe', labels.observe)
    await expect(group).toContainText('循环保护保存失败')
    await expect(concurrency).not.toContainText('循环保护保存失败')
    await expect(preset).toBeEnabled()
    await selectOption(preset, '3', '3 个')
    await expect(preset).toHaveText('3 个')
    await expect(draft).toHaveValue('3')
    await expect(retryMode).toBeVisible()
    await retryMode.click()
    await expect(control).toBeEnabled()
    await expect(control).toHaveText(labels.advisory)

    await draft.fill('7')
    await draft.press('Enter')
    await expect(concurrency).toContainText('并发数量保存失败')
    await expect(group).not.toContainText('并发数量保存失败')
    await expect(control).toBeEnabled()
    await selectOption(control, 'enforce', labels.enforce)
    await expect(control).toHaveText(labels.enforce)
    await expect(preset).toHaveText('3 个')
    await expect(draft).toHaveValue('7')
    await expect(retryLimit).toBeVisible()
    await retryLimit.click()
    await expect(retryLimit).toBeHidden()
    await expect(draft).toBeEnabled()
    await expect(control).toHaveText(labels.enforce)
    await draft.fill('4')
    await draft.press('Enter')
    await expect(preset).toHaveText('4 个')
    await expect(draft).toHaveValue('4')
  })
})

test('设置 → 模型：远端管理员也只能查看智能循环保护，旧引擎缺键时禁用', async () => {
  let legacy = false
  const remote = new ResourceSettingsFixture({ handleRequest({ method, path }, response) {
    if (path !== '/api/v1/settings') return false
    if (method !== 'GET') {
      remote.errors.push(`Unexpected ${method} ${path}`)
      response.writeHead(405).end()
      return true
    }
    const data = { permissions: { canManage: true }, ...(legacy ? {} : { GOVERNANCE_MODE: 'observe' }) }
    response.end(JSON.stringify({ code: 200, message: 'ok', data }))
    return true
  } })
  await withDesktop(async page => {
    const { group, control, reset, reopen } = await openGovernance(page)
    await expect(control).toHaveText(labels.observe)
    await expect(control).toBeDisabled()
    await expect(reset).toBeDisabled()
    legacy = true
    await reopen()
    await expect(group).toContainText('当前引擎尚不支持调整')
    await expect(control).toBeDisabled()
    await expect(reset).toBeDisabled()
  }, remote)
  expect(remote.errors).toEqual([])
})
