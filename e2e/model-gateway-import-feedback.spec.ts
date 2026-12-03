/** The settings page must report only this import, including duplicates/deletions,
 * and must never resubmit a successful write when the follow-up list read fails. */
import { chromium, expect, test, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EngineRequestInput } from '../src/shared/ipc'

const root = resolve(__dirname, '..')
const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
test.use({ launchOptions: { executablePath }, reducedMotion: 'reduce' })

let bundle: string
test.beforeAll(async () => {
  const result = await build({ stdin: { sourcefile: 'gateway-feedback.tsx', resolveDir: root, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { AppContext } from '@renderer/core/app-context'
    import { DEFAULT_SETTINGS } from '@shared/ipc'
    import { ModelsSettingsView } from '@renderer/features/models/ModelsSettingsView'
    window.aether = { engine: { request: window.fixtureEngineRequest } }
    const context = { ready: true, settings: DEFAULT_SETTINGS, engine: { snapshot: { mode: 'embedded' } } }
    createRoot(document.getElementById('settings')).render(<AppContext.Provider value={context}><ModelsSettingsView /></AppContext.Provider>)
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', tsconfig: resolve(root, 'tsconfig.web.json'), loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' } })
  bundle = result.outputFiles[0].text
})

const model = (modelId: string) => ({ id: `id-${modelId}`, modelId, provider: 'gateway:sample', baseUrl: 'https://example.invalid' })
const summary = (key: string, created: string[], existing: string[], tombstoned: string[]) => ({ key, created: created.map(model), existing: existing.map(model), tombstoned: tombstoned.map(model) })
const config = (key: string, models: string[]) => ({ key, name: key, apiFormat: 'openai-responses', baseUrl: 'https://example.invalid', auth: { type: 'bearer' }, models: models.map(modelId => ({ modelId, displayName: modelId })) })

async function settings(page: Page, gateways: ReturnType<typeof summary>[], failedReadsAfterImport = 0) {
  // The import route includes the tenant-wide catalog, even when no selected model was created.
  const catalog = ['unrelated-a', 'unrelated-b', 'unrelated-c', 'existing'].map(model)
  const calls = { writes: 0, reads: 0 }
  await page.exposeFunction('fixtureEngineRequest', ({ method, path }: EngineRequestInput) => {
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
  await page.setContent('<!doctype html><main id="settings"></main>')
  await page.addScriptTag({ content: bundle })
  await expect(page.getByText('unrelated-a', { exact: false }).first()).toBeVisible()
  const files = gateways.map(gateway => config(gateway.key, [...gateway.created, ...gateway.existing, ...gateway.tombstoned].map(row => row.modelId)))
  await page.getByLabel('选择网关配置文件').setInputFiles({ name: 'models.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ kind: 'aether-model-gateways', schemaVersion: 1, gateways: files })) })
  const preview = page.getByRole('dialog', { name: '导入网关' })
  await expect(preview.getByRole('button', { name: '导入所选模型' })).toBeEnabled()
  return { calls, preview }
}

test('按网关汇总新增、已有和曾删除的所选模型，不把账户模型列表当作导入数', async ({ page }) => {
  const { preview } = await settings(page, [summary('first', ['fresh'], [], ['removed']), summary('second', [], ['existing'], [])])
  await expect.soft(preview.getByRole('checkbox', { name: 'fresh', exact: true })).toHaveCount(1, { timeout: 2000 })
  await preview.getByRole('button', { name: '导入所选模型' }).click()
  await expect(page.getByRole('status')).toHaveText('已导入 1 个新模型；1 个模型已存在；已跳过 1 个此前删除的模型。', { timeout: 3000 })
})

test('重复导入后列表读取失败：关闭确认框，只能刷新列表，不会重新写入', async ({ page }) => {
  const { calls, preview } = await settings(page, [summary('sample', [], ['existing'], [])], 2)
  await preview.getByRole('button', { name: '导入所选模型' }).click()
  await expect(preview).toHaveCount(0, { timeout: 3000 })
  await expect(page.getByRole('status')).toHaveText('1 个模型已存在，未重复添加。')
  await expect(page.getByText('模型列表暂时无法刷新。请点击「刷新」重新读取，无需再次导入。')).toBeVisible()
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => calls).toEqual({ reads: 3, writes: 1 })
  await expect(page.getByText('无需再次导入', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => calls).toEqual({ reads: 4, writes: 1 })
  await expect(page.getByText('无需再次导入', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveText('1 个模型已存在，未重复添加。')
})
