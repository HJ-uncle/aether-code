/** Actual settings dialog in Chromium: an empty account never implies a provider, and only explicit input is saved. */
import { chromium, expect, test, type Locator, type Page } from '@playwright/test'
import { build } from 'esbuild'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { EngineRequestInput, EngineRequestResult } from '../src/shared/ipc'
import type { CreateModelInput, EngineModel, UpdateModelInput } from '../src/renderer/src/core/engine/models'

const root = resolve(__dirname, '..')
const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
test.use({ launchOptions: { executablePath }, reducedMotion: 'reduce', viewport: { width: 1120, height: 900 } })

let script: string, css: string
test.beforeAll(async () => {
  const result = await build({
    stdin: { resolveDir: root, sourcefile: 'model-form-fixture.tsx', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { AppContext } from '@renderer/core/app-context'
      import { publishEngineSource } from '@renderer/core/engine/source'
      import { DEFAULT_SETTINGS } from '@shared/ipc'
      import '@renderer/assets/app.css'
      import { ModelsSettingsView } from '@renderer/features/models/ModelsSettingsView'
      let detectionsReturned = 0
      window.aether = { engine: { request(input) {
        const reply = window.fixtureRequest(input)
        if (input.path === '/models/detect-capabilities') {
          void reply.then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
            document.documentElement.dataset.detectionsReturned = String(++detectionsReturned)
          })))
        }
        return reply
      } } }
      const snapshot = { mode: 'embedded', baseUrl: 'http://127.0.0.1:18000', phase: 'ready' }
      publishEngineSource(snapshot)
      const context = { ready: true, settings: DEFAULT_SETTINGS, engine: { snapshot } }
      createRoot(document.getElementById('settings')).render(<AppContext.Provider value={context}><ModelsSettingsView /></AppContext.Provider>)
    ` },
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', write: false,
    outfile: resolve(root, '.e2e-tmp/model-form-explicit-provider/fixture.js'),
    tsconfig: resolve(root, 'tsconfig.web.json'), define: { 'process.env.NODE_ENV': '"test"' }
  })
  script = result.outputFiles.find(f => f.path.endsWith('.js'))!.text
  css = result.outputFiles.find(f => f.path.endsWith('.css'))!.text
})

async function openAdd(page: Page, detect?: () => EngineRequestResult | Promise<EngineRequestResult>) {
  let saved: EngineModel | undefined
  const writes: EngineRequestInput[] = []
  await page.exposeFunction('fixtureRequest', (request: EngineRequestInput) => {
    const { method, path, body } = request
    if (method === 'GET' && path === '/settings') return { ok: true, data: {} }
    if (method === 'GET' && path === '/models') return { ok: true, data: saved ? [saved] : [] }
    if (method === 'POST' && path === '/models/detect-capabilities' && detect) return detect()
    writes.push(request)
    if (method === 'POST' && path === '/models') {
      const data = body as CreateModelInput
      saved = { ...data, id: 'local-fixture', tenantId: 'fixture', apiKey: '...mask', isEnabled: true, createdAt: 1, updatedAt: 1 }
      return { ok: true, data: saved }
    }
    if (method === 'PUT' && path === '/models/local-fixture' && saved) {
      const patch = body as UpdateModelInput
      saved = { ...saved, displayName: patch.displayName ?? saved.displayName, baseUrl: patch.baseUrl ?? saved.baseUrl }
      return { ok: true, data: saved }
    }
    throw Error(`Unexpected form request: ${method} ${path}`)
  })
  await page.setContent('<!doctype html><html lang="zh-CN" data-appearance="light"><body><main id="settings"></main></body></html>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: script })
  await expect(page.getByText('尚未配置模型，请先添加模型。')).toBeVisible()
  await page.getByRole('button', { name: '添加模型', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加模型', exact: true })
  const provider = dialog.getByRole('button', { name: /^(供应商|服务商)$/ })
  return { dialog, provider, writes }
}

async function choose(page: Page, provider: Locator, label: string) {
  await provider.click()
  await page.getByRole('menuitem', { name: label, exact: true }).click()
  await expect(provider).toHaveText(label)
}

test('空表单不暗示任何模型；建议地址随显式选择变化，手填地址不会被覆盖', async ({ page }, info) => {
  const { dialog, provider, writes } = await openAdd(page)
  const endpoint = dialog.getByRole('textbox', { name: '接口地址' })
  const modelId = dialog.getByRole('textbox', { name: '模型 ID' })
  await expect(provider).toHaveText('选择供应商', { timeout: 3000 })
  await expect(endpoint).toHaveValue('')
  await expect(modelId).toHaveValue('')
  await expect(dialog).not.toContainText(/deepseek/i)
  await expect(dialog.locator('[placeholder*="deepseek" i]')).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(provider).toBeFocused()
  const screenshot = info.outputPath('new-model-empty.png')
  await dialog.screenshot({ path: screenshot, animations: 'disabled' })
  await info.attach('未选择供应商的新增表单', { path: screenshot, contentType: 'image/png' })
  await page.keyboard.press('ArrowDown')
  const menu = page.getByRole('menu', { name: '供应商' })
  await expect(menu).toBeVisible()
  await expect(menu.locator('[aria-current="true"]')).toHaveCount(0)
  await menu.getByRole('menuitem', { name: 'OpenAI 兼容', exact: true }).click()
  await expect(endpoint).toHaveValue('https://api.openai.com/v1')
  await choose(page, provider, 'Anthropic')
  await expect(endpoint).toHaveValue('https://api.anthropic.com')
  await choose(page, provider, '自定义')
  await expect(endpoint).toHaveValue('')
  await endpoint.fill('https://team.example.invalid/v1')
  await choose(page, provider, '通义千问')
  await expect(endpoint).toHaveValue('https://team.example.invalid/v1')
  await expect(modelId).toHaveValue('')
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([])
})

test('先手填连接也必须明确选择供应商；保存自定义记录，再编辑时只提交实际改动', async ({ page }) => {
  const { dialog, provider, writes } = await openAdd(page)
  const modelId = dialog.getByRole('textbox', { name: '模型 ID' })
  const endpoint = 'https://my-gateway.example.invalid/v1'
  await modelId.fill('fixture-team-model')
  await dialog.getByRole('textbox', { name: '接口地址' }).fill(endpoint)
  await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-manual-test-key')
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeDisabled()
  await expect(dialog.getByRole('button', { name: '检测能力' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: '测试连接' })).toBeDisabled()
  await modelId.press('Enter')
  await expect(provider).toBeFocused()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(writes).toEqual([])
  await choose(page, provider, '自定义')
  await expect(dialog.getByRole('textbox', { name: '接口地址' })).toHaveValue(endpoint)
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([expect.objectContaining({ method: 'POST', path: '/models', body: expect.objectContaining({ provider: 'custom', modelId: 'fixture-team-model', baseUrl: endpoint }) })])
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.getByRole('dialog', { name: '编辑模型' })
  const savedProvider = edit.getByRole('button', { name: '供应商' })
  await expect(savedProvider).toHaveText('自定义')
  await expect(savedProvider).toBeDisabled()
  await expect(edit.getByRole('textbox', { name: '模型 ID' })).toBeDisabled()
  await expect(edit.getByRole('textbox', { name: '接口地址' })).toHaveValue(endpoint)
  await expect(edit.getByLabel('API Key', { exact: true })).toHaveValue('')
  await edit.getByRole('textbox', { name: '显示名称' }).fill('团队模型')
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await expect(edit).toHaveCount(0)
  expect(writes.slice(1)).toEqual([expect.objectContaining({ method: 'PUT', path: '/models/local-fixture', body: { displayName: '团队模型' } })])
})

test('旧配置的检测迟到时不覆盖新配置的推断结果', async ({ page }) => {
  let releaseOld!: (reply: EngineRequestResult) => void
  const oldReply = new Promise<EngineRequestResult>(resolve => { releaseOld = resolve })
  let detections = 0
  const { dialog, provider, writes } = await openAdd(page, () => ++detections === 1
    ? oldReply
    : { ok: true, code: 200, message: '', data: { thinking: true } })
  await choose(page, provider, '自定义')
  await dialog.getByRole('textbox', { name: '模型 ID' }).fill('fixture-model')
  const address = dialog.getByRole('textbox', { name: '接口地址' })
  const detect = dialog.getByRole('button', { name: '检测能力', exact: true })
  await address.fill('https://old-gateway.example.invalid/v1')
  await detect.click()
  await expect.poll(() => detections).toBe(1)
  await address.fill('https://new-gateway.example.invalid/v1')
  await detect.click()
  await expect(dialog.getByRole('button', { name: '→ 填入思考模式', exact: true })).toBeVisible()
  releaseOld({ ok: true, code: 200, message: '', data: { vision: true } })
  await expect(page.locator('html')).toHaveAttribute('data-detections-returned', '2')
  await expect(dialog.getByRole('button', { name: '→ 填入思考模式', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '→ 填入图片输入', exact: true })).toHaveCount(0)
  expect(detections).toBe(2)
  expect(writes).toEqual([])
})

test('复制模型预填来源配置，留空密钥时提交 copyFromId 由引擎复用凭据', async ({ page }) => {
  const source: EngineModel = {
    id: 'saved-copy-source', tenantId: 'fixture', provider: 'deepseek', modelId: 'deepseek-chat',
    modelKind: 'chat', apiKey: '...f142', baseUrl: 'https://api.deepseek.com', displayName: 'DeepSeek 主力',
    isEnabled: true, createdAt: 1, updatedAt: 1
  }
  const created: EngineModel[] = []
  const writes: EngineRequestInput[] = []
  await page.exposeFunction('fixtureRequest', (request: EngineRequestInput) => {
    const { method, path, body } = request
    if (method === 'GET' && path === '/settings') return { ok: true, data: {} }
    if (method === 'GET' && path === '/models') return { ok: true, data: [source, ...created] }
    writes.push(request)
    if (method === 'POST' && path === '/models') {
      const data = body as CreateModelInput
      const saved: EngineModel = { ...source, ...data, id: 'copied-fixture', createdAt: 2, updatedAt: 2 }
      created.push(saved)
      return { ok: true, data: saved }
    }
    throw Error(`Unexpected form request: ${method} ${path}`)
  })
  await page.setContent('<!doctype html><html lang="zh-CN" data-appearance="light"><body><main id="settings"></main></body></html>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: script })
  await page.getByRole('button', { name: '复制模型 DeepSeek 主力', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '复制模型', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('复制自「DeepSeek 主力」')
  await expect(dialog.getByRole('textbox', { name: '模型 ID' })).toHaveValue('deepseek-chat-copy')
  await expect(dialog.getByRole('textbox', { name: '显示名称' })).toHaveValue('DeepSeek 主力 副本')
  const apiKey = dialog.getByLabel('API Key', { exact: true })
  await expect(apiKey).toHaveValue('')
  await expect(apiKey).toHaveAttribute('placeholder', /\.\.\.f142/)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([
    expect.objectContaining({ method: 'POST', path: '/models', body: expect.objectContaining({
      modelId: 'deepseek-chat-copy', displayName: 'DeepSeek 主力 副本', copyFromId: 'saved-copy-source'
    }) })
  ])
  expect((writes[0].body as CreateModelInput).apiKey).toBeUndefined()
})

test('网关对话模型可编辑能力开关、输出上限、默认温度、思考强度与附加参数，且不改动网关连接凭据', async ({ page }) => {
  const gatewayModel: EngineModel = {
    id: 'gw-chat-1',
    tenantId: 'fixture',
    provider: 'gateway:team',
    modelId: 'gpt-5.2',
    modelKind: 'chat',
    apiKey: '',
    baseUrl: 'https://gateway.example.invalid/v1',
    apiFormat: 'openai-responses',
    displayName: '团队 GPT-5.2',
    isEnabled: true,
    capabilities: { vision: true, thinking: true, toolCalling: true, streamUsage: true },
    capabilityOverrides: { contextWindow: 128_000 },
    createdAt: 1,
    updatedAt: 1
  }
  const writes: EngineRequestInput[] = []
  let current = gatewayModel
  await page.exposeFunction('fixtureRequest', (request: EngineRequestInput) => {
    const { method, path, body } = request
    if (method === 'GET' && path === '/settings') return { ok: true, data: {} }
    if (method === 'GET' && path === '/models') return { ok: true, data: [current] }
    writes.push(request)
    if (method === 'PUT' && path === '/models/gw-chat-1') {
      const patch = body as UpdateModelInput
      current = {
        ...current,
        capabilityOverrides: {
          ...(current.capabilityOverrides ?? {}),
          ...(patch.capabilityOverrides as Record<string, unknown>)
        } as EngineModel['capabilityOverrides']
      }
      return { ok: true, data: current }
    }
    throw Error(`Unexpected gateway form request: ${method} ${path}`)
  })
  await page.setContent('<!doctype html><html lang="zh-CN" data-appearance="light"><body><main id="settings"></main></body></html>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: script })
  await page.getByRole('button', { name: '编辑网关模型 团队 GPT-5.2', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '编辑模型', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByLabel('API Key')).toHaveCount(0)
  await dialog.getByRole('group', { name: '工具调用能力' }).getByRole('radio', { name: '关闭', exact: true }).click()
  await dialog.getByRole('group', { name: '流式用量统计' }).getByRole('radio', { name: '关闭', exact: true }).click()
  await dialog.getByRole('textbox', { name: '单次最大输出' }).fill('32768')
  await dialog.getByRole('textbox', { name: '默认温度' }).fill('0.3')
  await dialog.getByRole('group', { name: '默认思考强度' }).getByRole('radio', { name: '高', exact: true }).click()
  await dialog.getByRole('textbox', { name: '附加请求参数 JSON' }).fill('{"top_p": 0.9}')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([
    expect.objectContaining({
      method: 'PUT',
      path: '/models/gw-chat-1',
      body: {
        capabilityOverrides: {
          toolCalling: false,
          streamUsage: false,
          maxOutputTokens: 32768,
          defaultTemperature: 0.3,
          defaultReasoningEffort: 'high',
          extraParams: { top_p: 0.9 }
        }
      }
    })
  ])
})
