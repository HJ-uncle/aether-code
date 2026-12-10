/** Gateway import feedback, selective replacement, and per-connection removal in the desktop catalog. */
import { chromium, expect, test, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EngineRequestInput } from '../src/shared/ipc'
import type { ModelGatewayImportRequest } from '../src/renderer/src/core/engine/model-gateway-import'

const root = resolve(__dirname, '..')
const origin = 'https://gateway-settings.invalid/'
const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
test.use({ launchOptions: { executablePath }, reducedMotion: 'reduce' })

let bundle: string
test.beforeAll(async () => {
  const result = await build({ stdin: { sourcefile: 'gateway-feedback.tsx', resolveDir: root, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { AppContext } from '@renderer/core/app-context'
    import { publishEngineSource } from '@renderer/core/engine/source'
    import { DEFAULT_SETTINGS } from '@shared/ipc'
    import { ModelsSettingsView } from '@renderer/features/models/ModelsSettingsView'
    import { ModelPicker } from '@renderer/features/models/ModelPicker'
    import { ConfirmDialogHost } from '@renderer/ui/ConfirmDialog'
    const accountId = new URLSearchParams(location.search).get('account') || 'fixture'
    const snapshot = { mode: 'remote', phase: 'ready', baseUrl: 'https://engine.invalid', instanceId: 'fixture', accountId }
    window.aether = { engine: { request: window.fixtureEngineRequest } }
    publishEngineSource(snapshot)
    const context = { ready: true, settings: DEFAULT_SETTINGS, engine: { snapshot } }
    createRoot(document.getElementById('settings')).render(<AppContext.Provider value={context}>
      <ModelPicker ariaLabel="会话模型" value="" onChange={() => {}} />
      <ModelsSettingsView />
      <ConfirmDialogHost />
    </AppContext.Provider>)
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', tsconfig: resolve(root, 'tsconfig.web.json'), loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' } })
  bundle = result.outputFiles[0].text
})

const model = (modelId: string, gateway = 'sample') => ({ id: `id-${gateway}-${modelId}`, modelId, provider: `gateway:${gateway}`, baseUrl: 'https://example.invalid', isEnabled: true })
const summary = (key: string, created: string[], existing: string[], tombstoned: string[]) => ({ key, created: created.map(id => model(id, key)), existing: existing.map(id => model(id, key)), tombstoned: tombstoned.map(id => model(id, key)) })
const config = (key: string, models: string[]) => ({ key, name: key, apiFormat: 'openai-responses', baseUrl: 'https://example.invalid', auth: { type: 'bearer' }, models: models.map(modelId => ({ modelId, displayName: modelId })) })
const row = (page: Page, modelId: string, gateway = 'sample') => page.getByRole('group', { name: `网关模型 ${modelId}（${gateway}）`, exact: true })

async function mountSettings(page: Page, bridge: (input: EngineRequestInput) => unknown) {
  await page.exposeFunction('fixtureEngineRequest', bridge)
  await page.route(`${origin}**`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><main id="settings"></main>' }))
  const load = async (account = 'fixture') => {
    await page.goto(`${origin}?account=${account}`)
    await page.addScriptTag({ content: bundle })
  }
  await load()
  return load
}

async function openImport(page: Page, files: ReturnType<typeof config>[]) {
  await page.getByLabel('选择网关配置文件').setInputFiles({ name: 'models.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ kind: 'aether-model-gateways', schemaVersion: 1, gateways: files })) })
  const preview = page.getByRole('dialog', { name: '导入网关', exact: true })
  await expect(preview.getByRole('group', { name: '选择模型', exact: true }).first()).toBeVisible()
  return preview
}

async function settings(page: Page, gateways: ReturnType<typeof summary>[], failedReadsAfterImport = 0) {
  const catalog = ['unrelated-a', 'unrelated-b', 'unrelated-c', 'existing'].map(id => model(id))
  const calls = { writes: 0, reads: 0 }
  await mountSettings(page, ({ method, path }) => {
    if (method === 'POST' && path === '/model-gateways/import') {
      calls.writes++
      return { ok: true, data: { gateways, models: catalog } }
    }
    if (method === 'GET' && path === '/models') {
      calls.reads++
      if (calls.writes && failedReadsAfterImport > 0) {
        failedReadsAfterImport--
        return { ok: false, message: 'The fixture list read failed' }
      }
      return { ok: true, data: catalog }
    }
    if (method === 'GET' && path === '/settings') return { ok: true, data: {} }
    throw new Error(`Unexpected fixture request: ${method} ${path}`)
  })
  await expect(row(page, 'unrelated-a')).toBeVisible()
  const files = gateways.map(gateway => config(gateway.key, [...gateway.created, ...gateway.existing, ...gateway.tombstoned].map(item => item.modelId)))
  return { calls, preview: await openImport(page, files) }
}

test('按网关汇总新增、已有和曾删除的所选模型，不把账户模型列表当作导入数', async ({ page }) => {
  const { preview } = await settings(page, [summary('first', ['fresh'], [], ['removed']), summary('second', [], ['existing'], [])])
  await expect(preview.getByRole('checkbox', { name: 'fresh', exact: true })).toBeChecked()
  await preview.getByRole('button', { name: '导入所选模型' }).click()
  await expect(page.getByRole('status')).toHaveText('已导入 1 个新模型；已确认 1 个已有模型；已跳过 1 个此前删除的模型。')
})

test('重复导入后列表读取失败：关闭确认框，只能刷新列表，不会重新写入', async ({ page }) => {
  const { calls, preview } = await settings(page, [summary('sample', [], ['existing'], [])], 2)
  await preview.getByRole('button', { name: '导入所选模型' }).click()
  await expect(preview).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveText('已确认 1 个已有模型。')
  await expect(page.getByText('模型列表暂时无法刷新。请点击「刷新」重新读取，无需再次导入。')).toBeVisible()
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => calls).toEqual({ reads: 3, writes: 1 })
  await expect(page.getByText('无需再次导入', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => calls).toEqual({ reads: 4, writes: 1 })
  await expect(page.getByText('无需再次导入', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveText('已确认 1 个已有模型。')
})

async function mutableSettings(page: Page) {
  const catalog = [model('shared'), model('obsolete'), model('unchecked'), model('shared', 'previous'), model('shared', 'unrelated')]
  const writes: ModelGatewayImportRequest[] = []
  let outcome: 'saved' | 'rejected' | 'missing' = 'saved'
  const load = await mountSettings(page, ({ method, path, body }) => {
    if (method === 'GET' && path === '/settings') return { ok: true, data: {} }
    if (method === 'GET' && path === '/models') return { ok: true, data: catalog }
    if (method !== 'POST' || path !== '/model-gateways/import') throw new Error(`Unexpected fixture request: ${method} ${path}`)
    const request = body as ModelGatewayImportRequest
    writes.push(request)
    if (outcome === 'rejected') return { ok: false, code: 409, message: '测试：网关导入未保存。' }
    const gateways = Object.entries(request.models).map(([key, ids]) => {
      const created: string[] = [], existing: string[] = [], tombstoned: string[] = []
      for (const id of ids) {
        const item = model(id, key)
        if (outcome === 'missing') tombstoned.push(id)
        else if (catalog.some(current => current.id === item.id)) existing.push(id)
        else { catalog.push(item); created.push(id) }
      }
      return summary(key, created, existing, tombstoned)
    })
    return { ok: true, data: { gateways, models: catalog } }
  })
  await expect(row(page, 'obsolete')).toBeVisible()
  return { catalog, load, writes, setOutcome: (value: typeof outcome) => { outcome = value } }
}

test('旧凭据不可读时，确认后用完整新凭据替换当前网关', async ({ page }) => {
  const writes: ModelGatewayImportRequest[] = []
  let unreadable = true
  await mountSettings(page, ({ method, path, body }) => {
    if (method === 'POST' && path === '/model-gateways/import') {
      writes.push(body as ModelGatewayImportRequest)
      if (unreadable) {
        unreadable = false
        return { ok: false, code: 50301, message: '已保存的模型 API Key 无法解密。' }
      }
      return { ok: true, data: { gateways: [summary('sample', [], ['shared'], [])] } }
    }
    if (method === 'GET' && path === '/models') return { ok: true, data: [model('shared')] }
    if (method === 'GET' && path === '/settings') return { ok: true, data: {} }
    throw new Error(`Unexpected fixture request: ${method} ${path}`)
  })
  await expect(row(page, 'shared')).toBeVisible()
  const preview = await openImport(page, [config('sample', ['shared'])])
  await preview.getByLabel('sample API Key').fill('synthetic-new-key')
  await preview.getByRole('button', { name: '导入所选模型', exact: true }).click()
  await expect(preview.getByRole('alert')).toContainText('完整的新凭据')
  const recovery = preview.getByRole('button', { name: '替换凭据并导入', exact: true })
  await expect(recovery).toBeDisabled()
  expect(writes[0].replaceCredentials).toBeUndefined()
  await preview.getByRole('checkbox', { name: '替换 sample 的凭据', exact: true }).check()
  await recovery.click()
  await expect(preview).toHaveCount(0)
  expect(writes[1].replaceCredentials).toEqual({ sample: true })
  expect(writes[1].credentials).toEqual({ sample: { apiKey: 'synthetic-new-key' } })
  await expect(row(page, 'shared')).toBeVisible()
})

test('只覆盖勾选的旧网关，保留本次选中模型和其他网关的同名模型', async ({ page }) => {
  const { writes } = await mutableSettings(page)
  const files = [config('sample', ['shared', 'unchecked', 'fresh'])]
  let preview = await openImport(page, files)
  await preview.getByRole('checkbox', { name: 'unchecked', exact: true }).uncheck()
  await expect(preview.getByRole('checkbox', { name: '覆盖旧网关 sample', exact: true })).not.toBeChecked()
  await preview.getByRole('button', { name: '导入所选模型' }).click()
  await expect(row(page, 'fresh')).toBeVisible()
  await expect(row(page, 'obsolete')).toBeVisible()
  await expect(row(page, 'unchecked')).toBeVisible()
  await expect(row(page, 'shared', 'previous')).toBeVisible()

  preview = await openImport(page, files)
  await preview.getByRole('checkbox', { name: 'unchecked', exact: true }).uncheck()
  await preview.getByRole('checkbox', { name: '覆盖旧网关 sample', exact: true }).check()
  await preview.getByRole('checkbox', { name: '覆盖旧网关 previous', exact: true }).check()
  await preview.getByRole('button', { name: '导入并覆盖', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('移除 3 个旧模型')
  expect(writes.map(write => write.models)).toEqual([{ sample: ['shared', 'fresh'] }, { sample: ['shared', 'fresh'] }])
  await expect(row(page, 'obsolete')).toHaveCount(0)
  await expect(row(page, 'unchecked')).toHaveCount(0)
  await expect(row(page, 'shared', 'previous')).toHaveCount(0)
  await expect(row(page, 'shared')).toBeVisible()
  await expect(row(page, 'shared', 'unrelated')).toBeVisible()
})

test('导入失败或无法确认替代模型时，不覆盖旧网关', async ({ page }) => {
  const { setOutcome } = await mutableSettings(page)
  const preview = await openImport(page, [config('replacement', ['shared'])])
  await preview.getByRole('checkbox', { name: '覆盖旧网关 previous', exact: true }).check()
  const submit = preview.getByRole('button', { name: '导入并覆盖', exact: true })
  setOutcome('rejected')
  await submit.click()
  await expect(preview.getByRole('alert')).toHaveText('测试：网关导入未保存。')
  await expect(row(page, 'shared', 'previous')).toBeVisible()
  setOutcome('missing')
  await submit.click()
  await expect(preview).toHaveCount(0)
  await expect(page.getByRole('status')).toContainText('未覆盖旧模型')
  await expect(row(page, 'shared', 'previous')).toBeVisible()
})

test('手动删除按连接与账户隔离，重新勾选同一模型可恢复', async ({ page }) => {
  const { catalog, load, writes } = await mutableSettings(page)
  const removed = () => row(page, 'shared', 'previous')
  const deleteButton = () => removed().getByRole('button', { name: '删除网关模型 shared', exact: true })
  const confirmation = page.getByRole('dialog', { name: '删除网关模型', exact: true })
  await deleteButton().click()
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  await expect(removed()).toBeVisible()
  await deleteButton().click()
  await confirmation.getByRole('button', { name: '删除', exact: true }).click()
  await expect(removed()).toHaveCount(0)
  await expect(row(page, 'shared')).toBeVisible()
  await expect(row(page, 'shared', 'unrelated')).toBeVisible()

  await load('another')
  await expect(removed()).toBeVisible()
  await load()
  await expect(row(page, 'obsolete')).toBeVisible()
  await expect(removed()).toHaveCount(0)
  await page.getByRole('button', { name: '会话模型', exact: true }).click()
  const picker = page.getByRole('menu', { name: '会话模型', exact: true })
  await expect(picker.getByRole('menuitem', { name: /^shared\s*gateway:sample$/ })).toBeVisible()
  await expect(picker.getByRole('menuitem', { name: /^shared\s*gateway:previous$/ })).toHaveCount(0)
  await page.keyboard.press('Escape')

  const preview = await openImport(page, [config('previous', ['shared'])])
  const option = preview.getByRole('checkbox', { name: /shared.*已移除/ })
  const submit = preview.getByRole('button', { name: '导入所选模型', exact: true })
  await expect(option).not.toBeChecked()
  await expect(submit).toBeDisabled()
  await option.check()
  await submit.click()
  await expect(page.getByRole('status')).toContainText('已恢复 1 个模型')
  await expect(removed()).toBeVisible()
  expect(writes.map(write => write.models)).toEqual([{ previous: ['shared'] }])
  expect(catalog.filter(item => item.id === 'id-previous-shared')).toHaveLength(1)
})
