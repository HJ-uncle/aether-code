/** Actual settings dialog in Chromium: explicit provider selection, model editing and media defaults. */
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
    if (method === 'GET' && path === '/model-gateways/capabilities') {
      return { ok: true, data: { standaloneImageGeneration: true, responsesImageGeneration: true, multimodalCatalog: true } }
    }
    if (method === 'POST' && path === '/models/detect-capabilities' && detect) return detect()
    if (method === 'POST' && path === '/models/new/test') {
      return { ok: true, data: { success: true, voices: [{ voiceId: 'voice-fixture', name: '旁白', category: 'premade' }] } }
    }
    writes.push(request)
    if (method === 'POST' && path === '/models') {
      const data = body as CreateModelInput
      saved = { ...data, id: 'local-fixture', tenantId: 'fixture', apiKey: '...mask', isEnabled: true, createdAt: 1, updatedAt: 1 }
      if (data.discoverCapabilities) {
        saved.supportsCatalogDiscovery = true
        saved.discoveredCapabilities = { vision: true, contextWindow: 1_048_576 }
      }
      return { ok: true, data: saved }
    }
    if (method === 'POST' && path === '/models/local-fixture/discover-capabilities' && saved) {
      saved.discoveredCapabilities = { vision: false, maxOutputTokens: 8192 }
      return { ok: true, data: { status: 'updated', discoveredCapabilities: saved.discoveredCapabilities } }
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

async function assertReadableMenu(listbox: Locator, expected: Record<string, string | undefined>): Promise<void> {
  await expect(listbox.locator('.media-preset-input__aspect-slot')).toHaveCount(0)
  for (const [value, note] of Object.entries(expected)) {
    const option = listbox.getByRole('option', { name: note ? `${value} ${note}` : value, exact: true })
    await expect(option.locator('.media-preset-input__option-value')).toHaveText(value)
    await expect(option.locator('.media-preset-input__option-note')).toHaveText(note ? [note] : [])
    const geometry = await option.evaluate(node => {
      const label = node.querySelector<HTMLElement>('.media-preset-input__option-value')!
      const rect = label.getBoundingClientRect()
      const row = node.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(label)
      return { textWidth: range.getBoundingClientRect().width, labelWidth: rect.width, left: rect.left, rowLeft: row.left }
    })
    expect(geometry.textWidth).toBeLessThanOrEqual(geometry.labelWidth + 1)
    expect(geometry.left - geometry.rowLeft).toBeLessThanOrEqual(16)
  }
  expect(await listbox.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
  const panel = listbox.locator('..')
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
  const bounds = await panel.boundingBox()
  expect(bounds!.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(await listbox.evaluate(() => innerWidth) + 1)
}

test('空表单默认选择 OpenAI 兼容；建议地址随选择变化，手填地址不会被覆盖', async ({ page }, info) => {
  const { dialog, provider, writes } = await openAdd(page)
  const endpoint = dialog.getByRole('textbox', { name: '接口地址' })
  const modelId = dialog.getByRole('textbox', { name: '模型 ID' })
  await expect(provider).toHaveText('OpenAI 兼容', { timeout: 3000 })
  await expect(endpoint).toHaveValue('https://api.openai.com/v1')
  await expect(modelId).toHaveValue('')
  await expect(dialog).not.toContainText(/deepseek/i)
  await expect(dialog.locator('[placeholder*="deepseek" i]')).toHaveCount(0)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(provider).toBeFocused()
  const screenshot = info.outputPath('new-model-default-openai.png')
  await dialog.screenshot({ path: screenshot, animations: 'disabled' })
  await info.attach('默认选择 OpenAI 兼容的新增表单', { path: screenshot, contentType: 'image/png' })
  await page.keyboard.press('ArrowDown')
  const menu = page.getByRole('menu', { name: '供应商' })
  await expect(menu).toBeVisible()
  await expect(menu.locator('[aria-current="true"]')).toHaveText('OpenAI 兼容')
  await menu.getByRole('menuitem', { name: 'Anthropic', exact: true }).click()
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

test('默认 OpenAI 兼容可直接填写连接；切换自定义保存后，再编辑时只提交实际改动', async ({ page }) => {
  const { dialog, provider, writes } = await openAdd(page)
  const modelId = dialog.getByRole('textbox', { name: '模型 ID' })
  const endpoint = 'https://my-gateway.example.invalid/v1'
  await modelId.fill('fixture-team-model')
  await dialog.getByRole('textbox', { name: '接口地址' }).fill(endpoint)
  await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-manual-test-key')
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeEnabled()
  await expect(dialog.getByRole('button', { name: '检测能力' })).toBeEnabled()
  await expect(dialog.getByRole('button', { name: '测试连接' })).toBeEnabled()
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

test('DeepSeek 目录自动识别与手动覆盖分离，只按已保存连接刷新', async ({ page }) => {
  const { dialog, writes } = await openAdd(page)
  await dialog.getByLabel('接口地址', { exact: true }).fill('https://team.example.invalid/v1')
  await dialog.getByLabel('模型 ID', { exact: true }).fill('deepseek-flash')
  await expect(dialog.getByLabel('上下文窗口', { exact: true })).toHaveValue('')
  await expect(dialog.getByRole('radio', { name: '自动', exact: true, checked: true })).toHaveCount(3)
  await dialog.getByRole('group', { name: '图片输入能力' }).getByRole('radio', { name: '关闭' }).click()
  await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-discovery-key')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(writes[0].body).toMatchObject({ discoverCapabilities: true })
  expect((writes[0].body as CreateModelInput).capabilityOverrides).toEqual({ vision: false })
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.getByRole('dialog', { name: '编辑模型' })
  const vision = edit.getByRole('group', { name: '图片输入能力' })
  await expect(vision.getByRole('radio', { name: '关闭' })).toBeChecked()
  await expect(edit.getByText(/上游声明：图片支持.*1,048,576/)).toBeVisible()
  const refresh = edit.getByRole('button', { name: '刷新上游能力' })
  const key = edit.getByLabel('API Key', { exact: true })
  await key.fill('synthetic-replacement-key')
  await expect(refresh).toBeDisabled()
  await key.clear()
  await refresh.click()
  await expect(edit.getByText(/已刷新。上游声明：图片不支持.*8,192/)).toBeVisible()
  expect(writes[1]).toMatchObject({ method: 'POST', path: '/models/local-fixture/discover-capabilities' })
  expect(writes[1].body).toBeUndefined()
  await expect(vision.getByRole('radio', { name: '关闭' })).toBeChecked()
  await vision.getByRole('radio', { name: '自动' }).click()
  await edit.getByRole('button', { name: '保存', exact: true }).click()
  await expect(edit).toBeHidden()
  expect(writes[2].body).toEqual({ capabilityOverrides: { vision: null } })
})

test('图像分辨率随横竖画幅切换，阻止错配并只保存实际宽高', async ({ page }) => {
  const { dialog, provider, writes } = await openAdd(page)
  await dialog.getByRole('radio', { name: '图像', exact: true }).click()
  await choose(page, provider, '自定义')
  await dialog.getByLabel('模型 ID', { exact: true }).fill('fixture-image')
  await dialog.getByLabel('接口地址', { exact: true }).fill('https://images.example.invalid/v1')
  await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-image-test-key')

  const aspect = dialog.getByRole('combobox', { name: '图像默认画幅', exact: true })
  const size = dialog.getByRole('combobox', { name: '图像像素尺寸', exact: true })
  const aspects = page.getByRole('listbox', { name: '图像默认画幅预设', exact: true })
  const sizes = page.getByRole('listbox', { name: '图像像素尺寸预设', exact: true })
  const openSizes = () => dialog.getByRole('button', { name: '选择图像像素尺寸预设', exact: true }).click()
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  const probe = dialog.getByRole('button', { name: '测试连接', exact: true })

  await aspect.press('ArrowDown')
  await expect(aspects).toBeVisible()
  await expect(aspects.getByRole('option', { name: 'auto 自动', exact: true })).toBeVisible()
  await expect(aspects.locator('.media-preset-input__option-value')).toHaveText([
    'auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '5:4', '4:5', '2:1', '1:2'
  ])
  await expect(aspects.locator('.media-preset-input__option-note')).toHaveText([
    '自动', '方形', '宽屏', '竖幅宽屏', '标准', '竖幅标准', '照片', '竖幅照片', '超宽屏', '超竖屏', '近方形横屏', '近方形竖屏', '宽幅横屏', '长幅竖屏'
  ])
  await aspect.press('ArrowDown')
  await aspect.press('ArrowDown')
  await expect(aspects.getByRole('option', { name: '16:9 宽屏', exact: true })).toHaveClass(/is-highlight/)
  await aspect.press('Enter')
  await expect(aspect).toHaveValue('16:9')
  expect(writes).toEqual([])

  await openSizes()
  for (const label of ['1024x576 1K', '2048x1152 2K', '3072x1728 3K', '4096x2304 4K']) {
    await expect(sizes.getByRole('option', { name: label, exact: true })).toBeVisible()
  }
  await assertReadableMenu(sizes, { '2048x1152': '2K' })
  await sizes.getByRole('option', { name: '2048x1152 2K', exact: true }).click()
  await expect(size).toHaveValue('2048x1152')

  await aspect.click()
  await aspects.getByRole('option', { name: '9:16 竖幅宽屏', exact: true }).click()
  await expect(aspect).toHaveValue('9:16')
  await expect(size).toHaveAttribute('aria-invalid', 'true')
  await expect(size).toHaveAccessibleDescription(/尺寸与 9:16 画幅不匹配/)
  await expect(save).toBeDisabled()
  await expect(probe).toBeDisabled()

  await openSizes()
  await expect(sizes.getByRole('option', { name: '1152x2048 2K', exact: true })).toBeVisible()
  await expect(sizes.getByRole('option', { name: '2048x1152 2K', exact: true })).toHaveCount(0)
  await size.press('Escape')
  await expect(sizes).toBeHidden()
  await expect(dialog).toBeVisible()
  await size.fill(' 1440×2560 ')
  await expect(size).not.toHaveAttribute('aria-invalid', 'true')
  await expect(probe).toBeEnabled()
  await save.click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([expect.objectContaining({
    method: 'POST', path: '/models', body: expect.objectContaining({ mediaConfig: { aspectRatio: '9:16', size: '1440x2560' } })
  })])

  await page.getByRole('button', { name: '编辑', exact: true }).click()
  const edit = page.getByRole('dialog', { name: '编辑模型', exact: true })
  await expect(edit.getByRole('combobox', { name: '图像默认画幅', exact: true })).toHaveValue('9:16')
  await expect(edit.getByRole('combobox', { name: '图像像素尺寸', exact: true })).toHaveValue('1440x2560')
})

test('视频保留清晰度标识，也能选择随画幅变化的像素预设', async ({ page }) => {
  const { dialog, provider, writes } = await openAdd(page)
  await dialog.getByRole('radio', { name: '视频', exact: true }).click()
  await choose(page, provider, '自定义')
  await dialog.getByLabel('模型 ID', { exact: true }).fill('fixture-video')
  await dialog.getByLabel('接口地址', { exact: true }).fill('https://video.example.invalid')
  await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-video-test-key')
  const duration = dialog.getByRole('combobox', { name: '视频默认时长', exact: true })
  await duration.click()
  const durations = page.getByRole('listbox', { name: '视频默认时长预设', exact: true })
  await assertReadableMenu(durations, { '4s': undefined, '6s': undefined, '8s': undefined })
  await durations.getByRole('option', { name: '4s', exact: true }).click()
  await expect(duration).toHaveValue('4s')
  await duration.fill('7s')
  const aspect = dialog.getByRole('combobox', { name: '视频默认画幅', exact: true })
  await aspect.click()
  const aspects = page.getByRole('listbox', { name: '视频默认画幅预设', exact: true })
  await aspects.getByRole('option', { name: /auto\s*自动/ }).click()
  await expect(aspect).toHaveValue('auto')
  await aspect.click()
  for (const [value, note] of [
    ['2:3', '竖幅照片'], ['3:2', '照片'], ['3:4', '竖幅标准'], ['4:3', '标准'],
    ['9:16', '竖幅宽屏'], ['16:9', '宽屏'], ['21:9', '超宽屏']
  ]) await expect(aspects.getByRole('option', { name: new RegExp(`${value}\\s*${note}`) })).toBeVisible()
  await aspects.getByRole('option', { name: /4:3\s*标准/ }).click()
  await expect(aspect).toHaveValue('4:3')

  const resolution = dialog.getByRole('combobox', { name: '视频默认清晰度', exact: true })
  const resolutions = page.getByRole('listbox', { name: '视频默认清晰度预设', exact: true })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await resolution.fill('2048x1152')
  await expect(save).toBeDisabled()
  await resolution.click()
  await assertReadableMenu(resolutions, { '720p': '高清', '1080p': '全高清' })
  await resolutions.getByRole('option', { name: /720p\s*高清/ }).click()
  await expect(resolution).toHaveValue('720p')
  await expect(save).toBeEnabled()
  await resolution.click()
  await resolutions.getByRole('option', { name: '2048x1536 2K', exact: true }).click()
  await expect(resolution).toHaveValue('2048x1536')
  await save.click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([expect.objectContaining({
    method: 'POST', path: '/models', body: expect.objectContaining({ mediaConfig: {
      protocol: 'fal-queue', operation: 'image-to-video', duration: '7s', aspectRatio: '4:3', resolution: '2048x1536'
    } })
  })])
})

test('测试拉取的音色在原输入框中选择，音频格式仍可手填', async ({ page }) => {
  const { dialog, writes } = await openAdd(page)
  await dialog.getByRole('radio', { name: '音频', exact: true }).click()
  await dialog.getByLabel('API Key', { exact: true }).fill('synthetic-audio-test-key')
  const voice = dialog.getByLabel('默认音色 ID', { exact: true })
  await voice.fill('custom-voice-id')
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await expect(voice).toHaveAttribute('role', 'combobox')
  await expect(voice).toHaveValue('custom-voice-id')
  await voice.click()
  const voices = page.getByRole('listbox', { name: '默认音色 ID预设', exact: true })
  await voices.getByRole('option', { name: '旁白 (premade)', exact: true }).click()
  await expect(voice).toHaveValue('voice-fixture')

  const format = dialog.getByRole('combobox', { name: '音频输出格式', exact: true })
  await format.click()
  const formats = page.getByRole('listbox', { name: '音频输出格式预设', exact: true })
  await assertReadableMenu(formats, { mp3_44100_128: undefined, wav_44100: undefined, pcm_44100: undefined, opus_48000_64: undefined })
  await formats.getByRole('option', { name: 'pcm_44100', exact: true }).click()
  await expect(format).toHaveValue('pcm_44100')
  await format.click()
  await formats.getByRole('option', { name: '清空', exact: true }).click()
  await expect(format).toHaveValue('')
  await format.fill('mp3_44100_192')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([expect.objectContaining({
    method: 'POST', path: '/models', body: expect.objectContaining({ mediaConfig: {
      protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-fixture', outputFormat: 'mp3_44100_192'
    } })
  })])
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
  const streamUsage = page.getByRole('group', { name: '流式用量统计', exact: true })
  await expect(streamUsage.getByRole('radio', { name: '默认开启', exact: true })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('region', { name: '模型通用设置', exact: true }))
    .toContainText('默认请求流式 usage')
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
