import { expect, test, type ElectronApplication } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import { ResourceSettingsFixture, resourceModel, resourceTasks, resourceToken, resourceWorkspace } from './fixtures/resource-settings'
import { initializeImageProfile, removeFixture } from './fixtures/work-image-session'

test('代码图设置：自动更新、同步、重建确认、监听恢复与未建库', async () => {
  test.setTimeout(120_000)
  const runs = join(root, '.e2e-tmp', 'codegraph-settings')
  mkdirSync(runs, { recursive: true })
  const run = mkdtempSync(join(runs, 'run-'))
  const profile = join(run, 'profile')
  let app: ElectronApplication | undefined
  let initialized = true
  const sync = { enabled: true, watching: true, syncing: false, pending: true, error: '', lastSyncAt: Date.now() }
  const mutations: string[] = []
  const remote = new ResourceSettingsFixture({ handleRequest({ method, path, body }, response) {
    if (!path.startsWith('/api/v1/codegraph/')) return false
    const route = `${method} ${path.slice('/api/v1/codegraph/'.length)}`
    let data: unknown
    if (route === 'POST activate') {
      data = { leaseRequired: false }
    } else if (route === 'GET status') {
      data = { initialized, indexing: false, run: null, sync,
        stats: initialized ? { fileCount: 450, nodeCount: 15200, edgeCount: 30000, dbSizeBytes: 8123456 } : undefined }
    } else if (route === 'POST auto' && typeof body.enabled === 'boolean') {
      mutations.push(`auto:${body.enabled}`)
      Object.assign(sync, { enabled: body.enabled, watching: body.enabled, error: '' })
      data = { enabled: sync.enabled }
    } else if (route === 'POST sync') {
      mutations.push('sync')
      sync.pending = false
      sync.lastSyncAt = Date.now()
      data = { filesChanged: 3, durationMs: 140 }
    } else if (route === 'POST index' && body.force === true) {
      mutations.push('rebuild')
      data = { started: true }
    } else {
      mutations.push(`unexpected:${route}`)
      response.writeHead(400).end()
      return true
    }
    response.end(JSON.stringify({ code: 0, message: 'ok', data }))
    return true
  } })
  try {
    await initializeImageProfile(run)
    await remote.start()
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({
      engineMode: 'remote', remoteBaseUrl: remote.origin, remoteWorkspaceRoot: resourceWorkspace,
      autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: resourceModel
    }))
    const env = isolatedEnv(run, 'file')
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = resourceToken
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL = remote.origin
    app = await launchBackgroundDesktop(root, entry, profile, env)
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await expect.poll(() => page.evaluate(() => window.aether.engine.getSnapshot()), { timeout: 60_000 })
      .toMatchObject({ phase: 'ready', mode: 'remote', baseUrl: remote.origin })
    const key = `aether.work.state.v1:${encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: remote.origin }))}`
    await page.evaluate(({ key, task, model }) => {
      window.dispatchEvent(new Event('blur'))
      localStorage.setItem(key, JSON.stringify({ tasks: [{ ...task, status: 'done', draft: '', mentions: [],
        createdAt: Date.now(), updatedAt: Date.now(), modelId: model, attachments: [], sources: [] }],
        activeTaskId: task.id, homeDraft: '', homeWorkspacePath: task.workspacePath }))
      localStorage.setItem('aether.app.mode', 'work')
    }, { key, task: resourceTasks[0], model: resourceModel })
    await page.reload()
    await expect(page.locator('.work-task-heading h1')).toHaveText(resourceTasks[0].title)
    const settings = await settingsPage(page)
    const openGraph = () => settings.getByText('代码图', { exact: true }).first().click()
    const button = (name: string) => settings.getByRole('button', { name, exact: true })
    const capture = (name: string) => page.screenshot({ path: join(runs, `${name}.png`) })
    await openGraph()
    const toggle = settings.getByRole('switch', { name: '自动更新索引' })
    await expect(toggle).toBeChecked()
    await capture('ready')
    await toggle.click()
    await expect(toggle).toBeEnabled()
    await expect(settings.locator('.cg-card [role="alert"]')).toHaveCount(0)
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(toggle).toBeChecked()
    await button('立即同步').click()
    await expect(settings).toContainText('已同步 3 个文件 · 140 ms')
    await expect.poll(() => mutations.slice()).toEqual(['auto:false', 'auto:true', 'sync'])
    await button('重建索引').click()
    const confirmation = page.getByRole('dialog', { name: '重建索引', exact: true })
    await expect(confirmation).toBeVisible()
    await capture('confirm')
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    await expect(confirmation).toBeHidden()
    expect(mutations).not.toContain('rebuild')
    await button('重建索引').click()
    await page.getByRole('button', { name: '确认重建', exact: true }).click()
    await expect.poll(() => mutations.slice()).toEqual(['auto:false', 'auto:true', 'sync', 'rebuild'])
    await expect(button('重建索引')).toBeEnabled()
    const reopen = async () => {
      await page.keyboard.press('Escape')
      await expect(settings).toBeHidden()
      await settingsPage(page)
      await openGraph()
    }
    Object.assign(sync, { watching: false, error: '无法监听目录' })
    await reopen()
    const retry = settings.locator('.cg-card').getByRole('button', { name: '重试' })
    await expect(settings.locator('.cg-card')).toContainText('无法监听目录')
    await expect(retry).toBeVisible()
    await capture('watch-error')
    await retry.click()
    await expect(retry).toBeHidden()
    await expect(settings.locator('.cg-state')).toContainText('已同步')
    await expect(toggle).toBeChecked()
    initialized = false
    Object.assign(sync, { enabled: false, watching: false, lastSyncAt: 0 })
    await reopen()
    await expect(button('创建索引')).toBeEnabled()
    await expect(settings.locator('.cg-state')).toContainText('未创建')
    await expect(button('立即同步')).toHaveCount(0)
    await expect(toggle).toHaveCount(0)
    await capture('empty')
    expect(mutations).toEqual(['auto:false', 'auto:true', 'sync', 'rebuild', 'auto:true'])
    expect(errors).toEqual([])
  } finally {
    try { await app?.close() } finally {
      await remote.close()
      removeFixture(run, runs)
    }
  }
})
