/** Actual settings components in Chromium against an old engine bridge; no Electron, real accounts or provider traffic. */
import { chromium, expect, test } from '@playwright/test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import type { EngineRequestInput } from '../src/shared/ipc'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

const root = resolve(__dirname, '..'), directory = '.e2e-tmp/image-engine-settings-compatibility/chromium', fixture = resolve(root, directory)
const executablePath = [chromium.executablePath(), 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync)
test.use({ launchOptions: { executablePath }, actionTimeout: 8_000, reducedMotion: 'reduce', viewport: { width: 1100, height: 900 } })
let server: ViteDevServer, url: string

test.beforeAll(async () => {
  mkdirSync(fixture, { recursive: true })
  writeFileSync(join(fixture, 'index.html'), '<!DOCTYPE html><html data-appearance="light" data-accent="blue"><meta charset="utf-8"><div id="settings"></div><script type="module" src="./settings.tsx"></script></html>')
  writeFileSync(join(fixture, 'settings.tsx'), `
    import { createRoot } from 'react-dom/client'
    import { useState } from 'react'
    import { AppContext } from '@renderer/core/app-context'
    import { publishEngineSource } from '@renderer/core/engine/source'
    import { ModelPicker } from '@renderer/features/models/ModelPicker'
    import { ModelsSettingsView } from '@renderer/features/models/ModelsSettingsView'
    import { DEFAULT_SETTINGS } from '@shared/ipc'
    import '@renderer/assets/app.css'
    const snapshot = { mode: 'remote', baseUrl: 'https://engine.invalid', phase: 'ready', instanceId: 'fixture', accountId: 'fixture' }
    window.aether = { engine: { request: window.settingsBridge } }; publishEngineSource(snapshot)
    function Picker() {
      const [value, setValue] = useState(new URLSearchParams(location.search).get('selected') || '')
      return <><ModelPicker ariaLabel="Work 模型目录" value={value} onManage={() => {}} onChange={setValue}/><output id="selection-value" hidden>{value}</output></>
    }
    createRoot(document.getElementById('settings')).render(<AppContext.Provider value={{ ready: true, engine: { snapshot }, settings: DEFAULT_SETTINGS }}><Picker/><ModelsSettingsView/></AppContext.Provider>)
  `)
  server = await createServer({ root, configFile: false, logLevel: 'error', cacheDir: join(fixture, 'vite-cache'), esbuild: { jsx: 'automatic' },
    resolve: { alias: { '@renderer': resolve(root, 'src/renderer/src'), '@shared': resolve(root, 'src/shared') } }, optimizeDeps: { entries: [join(fixture, 'settings.tsx')] },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } })
  await server.listen(); url = `${server.resolvedUrls!.local[0]}${directory}/index.html`
})
test.afterAll(async () => { await server?.close() })

test('旧引擎下添加、列表测试和导入保持真实表单草稿；升级后可直接保存，旧引擎仍可只导入对话', async ({ page }, info) => {
  const records: EngineModel[] = [], writes: string[] = [], probes: EngineRequestInput[] = []
  let supportsImages = false
  const row = (id: string, modelId: string, provider: string, displayName: string): EngineModel => ({ id, tenantId: 'fixture', provider, modelId, displayName, apiKey: '', baseUrl: 'https://provider.invalid/v1', isEnabled: true, createdAt: 1, updatedAt: 1 })
  await page.exposeFunction('settingsBridge', (input: EngineRequestInput) => {
    const ok = (data: unknown) => ({ ok: true, code: 200, message: '', data })
    if (input.path === '/model-gateways/capabilities') { probes.push(input); return ok({ supported: true, formats: ['openai-responses'], ...(supportsImages ? { standaloneImageGeneration: true } : {}) }) }
    if (input.method === 'GET') return ok(input.path === '/models' ? records : {})
    writes.push(input.path)
    if (input.path === '/models') { const record = { ...row('created', 'studio-alias', 'custom', '画板'), modelKind: 'image' as const }; records.push(record); return ok(record) }
    if (input.path === '/model-gateways/import') return ok({ gateways: [{ created: [{ modelId: 'plain-chat' }], existing: [], tombstoned: [] }] })
    return ok({ success: true })
  })
  await page.goto(url)
  await expect(page.getByText('尚未配置模型，请先添加模型。')).toBeVisible()
  await page.getByRole('button', { name: '添加模型', exact: true }).click()
  const form = page.getByRole('dialog', { name: '添加模型', exact: true }), secret = form.getByLabel('API Key', { exact: true })
  await form.getByRole('radio', { name: '图像', exact: true }).click()
  await form.getByRole('button', { name: '供应商' }).click(); await page.getByRole('menuitem', { name: '自定义', exact: true }).click()
  await form.getByRole('textbox', { name: '模型 ID' }).fill('studio-alias'); await form.getByRole('textbox', { name: '接口地址' }).fill('https://provider.invalid/v1'); await secret.fill('fixture-only-never-an-actual-key')
  await form.getByRole('button', { name: '测试连接' }).click(); await expect(form).toContainText('更新配套引擎')
  await form.getByRole('button', { name: '保存' }).click(); await expect.poll(() => probes.length).toBe(2)
  await expect(form).toBeVisible(); await expect(secret).toHaveValue('fixture-only-never-an-actual-key'); await expect(form.getByRole('textbox', { name: '模型 ID' })).toHaveValue('studio-alias'); expect(writes).toEqual([])
  supportsImages = true; await form.getByRole('button', { name: '保存' }).click(); await expect(form).toHaveCount(0); expect(writes).toEqual(['/models'])
  supportsImages = false; records.push(row('old', 'gpt-image-legacy', 'gateway:studio', '旧目录图片')); await page.getByRole('button', { name: '刷新', exact: true }).click()
  await page.getByRole('button', { name: '测试网关模型 旧目录图片' }).click(); await expect(page.getByRole('group', { name: '网关模型 旧目录图片（studio）' }).getByRole('status').filter({ hasText: '更新配套引擎' })).toBeVisible()
  expect(writes).toEqual(['/models'])
  const probesBeforeImport = probes.length
  const catalog = { kind: 'aether-model-gateways', schemaVersion: 1, gateways: [{ key: 'studio', name: 'Studio', baseUrl: 'https://provider.invalid/v1', apiFormat: 'openai-responses', auth: { type: 'bearer' }, models: [{ modelId: 'plain-chat' }, { modelId: 'drawing-alias', modelKind: 'image' }] }] }
  await page.getByLabel('选择网关配置文件', { exact: true }).setInputFiles({ name: 'studio.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(catalog)) })
  const dialog = page.getByRole('dialog', { name: '导入网关' }), check = dialog.getByRole('checkbox', { name: 'drawing-alias' })
  await dialog.getByLabel('Studio API Key').fill('fixture-only-never-an-actual-key'); await dialog.getByRole('button', { name: '导入所选模型' }).click()
  await expect(dialog).toContainText('更新配套引擎'); await expect(check).toBeChecked(); await expect(dialog.getByLabel('Studio API Key')).toHaveValue('fixture-only-never-an-actual-key')
  expect(writes).toEqual(['/models']); expect(probes).toHaveLength(probesBeforeImport + 1)
  await dialog.screenshot({ path: info.outputPath('legacy-image-import.png'), animations: 'disabled' })
  await check.uncheck(); await dialog.getByRole('button', { name: '导入所选模型' }).click(); await expect(dialog).toHaveCount(0)
  expect(probes).toHaveLength(probesBeforeImport + 1); expect(writes).toEqual(['/models', '/model-gateways/import'])
  for (const probe of probes) expect(probe.body).toBeUndefined()
})


test('手动添加 Responses：必填真实调用模型、旧引擎保留草稿；选择器显示两种 ID，编辑可切回 Images', async ({ page }, info) => {
  const writes: EngineRequestInput[] = [], records: EngineModel[] = []
  let supportsResponses = false
  await page.exposeFunction('settingsBridge', (input: EngineRequestInput) => {
    const ok = (data: unknown) => ({ ok: true, code: 200, message: '', data })
    if (input.path === '/model-gateways/capabilities') return ok({ formats: ['openai-responses'], standaloneImageGeneration: true, responsesImageGeneration: supportsResponses })
    if (input.method === 'GET') return ok(input.path === '/models' ? records : {})
    writes.push(input)
    if (input.path.endsWith('/test')) return ok({ success: true, verification: 'image-metadata' })
    if (input.path === '/models') {
      records.push({ ...input.body as EngineModel, id: 'image-record', tenantId: 'fixture', apiKey: '...test', isEnabled: true, createdAt: 1, updatedAt: 1 }); return ok(records[0])
    }
    if (input.method === 'PUT' && input.path === '/models/image-record') { Object.assign(records[0], input.body); return ok(records[0]) }
    throw Error('Unexpected settings write: ' + input.path)
  })
  await page.goto(url); await page.getByRole('button', { name: '添加模型', exact: true }).click()
  let form = page.getByRole('dialog', { name: '添加模型' })
  await form.getByRole('radio', { name: '图像', exact: true }).click()
  await expect(form.getByRole('button', { name: '出图方式' })).toContainText('Images API'); await expect(form.getByLabel('调用模型 ID')).toHaveCount(0)
  await form.getByRole('button', { name: '供应商' }).click(); await page.getByRole('menuitem', { name: '自定义', exact: true }).click()
  await form.getByLabel('模型 ID', { exact: true }).fill('art-alias'); await form.getByLabel('显示名称').fill('插画室'); await form.getByLabel('接口地址').fill('https://fixture.invalid/v1'); await form.getByLabel('API Key', { exact: true }).fill('fixture-only-never-an-actual-key')
  await form.getByRole('button', { name: '出图方式' }).click(); await page.getByRole('menuitem', { name: 'Responses 出图工具' }).click()
  const host = form.getByLabel('调用模型 ID', { exact: true }); await expect(host).toBeVisible(); await expect(form.getByRole('button', {name:'保存'})).toBeDisabled()
  await host.fill('art-alias'); await expect(form).toContainText('不能填写图像生成模型'); await expect(form.getByRole('button', {name:'测试连接'})).toBeDisabled()
  await host.fill('chat-for-images'); await form.getByRole('button', {name:'测试连接'}).click(); await expect(form).toContainText('当前引擎不支持 Responses 出图工具')
  await form.getByRole('button', {name:'保存'}).click(); await expect(form.getByRole('alert')).toContainText('更新配套引擎'); await expect(host).toHaveValue('chat-for-images'); expect(writes).toEqual([])
  supportsResponses = true; await form.getByRole('button', {name:'测试连接'}).click(); await expect(form).toContainText('尚未实际出图'); await expect(form).not.toContainText('当前引擎不支持')
  await form.screenshot({ path: info.outputPath('responses-model-form.png'), animations: 'disabled' })
  await form.getByRole('button', {name:'保存'}).click(); await expect(form).toHaveCount(0)
  expect(writes.map(x => x.path)).toEqual(['/models/new/test','/models']); for (const call of writes) expect(call.body).toMatchObject({ modelId: 'art-alias', imageHostModel: 'chat-for-images' })
  const row = page.getByRole('group', {name:'模型 插画室'}); await expect(row).toContainText('Responses · 调用 chat-for-images')
  await page.getByRole('button', { name: 'Work 模型目录' }).click()
  await page.getByRole('menuitem', { name: /插画室/ }).hover()
  const detail = page.getByRole('tooltip', { name: '插画室详情' })
  await expect(detail).toContainText('art-alias'); await expect(detail).toContainText('chat-for-images'); await expect(detail).toContainText('Responses 出图工具')
  await page.keyboard.press('Escape'); await expect(detail).toHaveCount(0)
  await page.keyboard.press('Escape')
  await row.getByRole('button', {name:'编辑'}).click(); form = page.getByRole('dialog', {name:'编辑模型'}); await expect(form.getByLabel('调用模型 ID')).toHaveValue('chat-for-images')
  await form.getByRole('button', {name:'出图方式'}).click(); await page.getByRole('menuitem', {name:'图像接口（Images API）'}).click(); await expect(form.getByLabel('调用模型 ID')).toHaveCount(0)
  await form.getByRole('button', {name:'保存'}).click(); await expect(form).toHaveCount(0); expect(writes.at(-1)?.body).toEqual({ imageHostModel: null }); await expect(row).toContainText('Images API')
})

test('真实导入预览逐行调整 Responses/Images，能修改已有记录，未选的不完整草稿不影响其余模型', async ({ page }, info) => {
  const calls: EngineRequestInput[] = []; let supportsResponses = false
  const records: EngineModel[] = [{ id:'existing', tenantId:'fixture', modelId:'draw-a', modelKind:'image', imageHostModel:'saved-host', provider:'gateway:studio', apiKey:'', baseUrl:'https://fixture.invalid/v1', isEnabled:true, createdAt:1, updatedAt:1 }]
  await page.exposeFunction('settingsBridge', (input: EngineRequestInput) => {
    const ok = (data: unknown) => ({ok:true, code:200, message:'', data})
    if (input.path === '/model-gateways/capabilities') return ok({ supported:true, formats:['openai-responses'], standaloneImageGeneration:true, responsesImageGeneration:supportsResponses })
    if (input.method === 'GET') return ok(input.path === '/models' ? records : {})
    calls.push(input); if(input.path !== '/model-gateways/import') throw Error('Unexpected import call: ' + input.path)
    return ok({gateways:[{existing:[{modelId:'draw-a'}],created:[{modelId:'draw-b'}],tombstoned:[]}]})
  })
  await page.goto(url); await expect(page.getByRole('group',{name:'网关模型 draw-a（studio）'})).toContainText('saved-host')
  const file = { kind:'aether-model-gateways', schemaVersion:1, gateways:[{ key:'studio', name:'Studio', auth:{type:'bearer'}, apiFormat:'openai-responses', baseUrl:'https://fixture.invalid/v1', models:[{modelId:'draw-a'},{modelId:'draw-b',modelKind:'image',imageHostModel:'host-b'},{modelId:'draw-c',modelKind:'image'}] }] }
  await page.getByLabel('选择网关配置文件',{exact:true}).setInputFiles({name:'studio.json', mimeType:'application/json',buffer:Buffer.from(JSON.stringify(file))}); const dialog = page.getByRole('dialog',{name:'导入网关'}), submit=dialog.getByRole('button',{name:'导入所选模型'})
  await expect(dialog.getByLabel('draw-a 调用模型 ID')).toHaveValue('saved-host'); await expect(dialog.getByLabel('draw-b 调用模型 ID')).toHaveValue('host-b'); await expect(dialog.getByLabel('draw-c 调用模型 ID')).toHaveCount(0)
  await dialog.getByRole('button',{name:'draw-a 出图方式'}).click(); await page.getByRole('menuitem',{name:'图像接口（Images API）'}).click(); await dialog.getByLabel('draw-b 调用模型 ID').fill('edited-b')
  await dialog.getByRole('button',{name:'draw-c 出图方式'}).click(); await page.getByRole('menuitem',{name:'Responses 出图工具'}).click(); await expect(submit).toBeDisabled(); await expect(dialog).toContainText('请填写此网关支持出图工具的对话模型 ID')
  await dialog.getByRole('checkbox',{name:'draw-c'}).uncheck(); await expect(submit).toBeEnabled(); await dialog.getByLabel('Studio API Key').fill('fixture-only-never-an-actual-key')
  await submit.click(); await expect(dialog.getByRole('alert')).toContainText('Responses 出图工具'); expect(calls).toEqual([]); await expect(dialog.getByLabel('draw-b 调用模型 ID')).toHaveValue('edited-b')
  await dialog.screenshot({path:info.outputPath('per-image-import.png'),animations:'disabled'}); supportsResponses = true; await submit.click(); await expect(dialog).toHaveCount(0)
  expect(calls).toHaveLength(1); expect(calls[0].body).toMatchObject({models:{studio:['draw-a','draw-b']},document:{gateways:[{models:[{modelId:'draw-a',imageHostModel:null},{modelId:'draw-b',imageHostModel:'edited-b'}]}]}})
})


test('真实 Work 模型菜单可分别选中同名文字和出图连接；只有旧名称而无法确定账户时要求重选', async ({ page }) => {
  const slug = 'shared-name', row = (id: string, displayName: string, provider: string, modelKind: 'chat' | 'image'): EngineModel => ({
    id, modelId: slug, displayName, provider, modelKind, tenantId: 'fixture', apiKey: '', baseUrl: 'https://model.invalid', isEnabled: true, createdAt: 1, updatedAt: 1
  })
  const one = row('text-one', '日常对话', 'custom', 'chat'), two = row('text-two', '另一套对话', 'openai', 'chat'), image = row('image-two', '出图工作室', 'gateway:studio', 'image')
  const records: EngineModel[] = [image, one]
  await page.exposeFunction('settingsBridge', (input: EngineRequestInput) => ({ ok: true, data: input.path === '/models' ? records : {} }))
  const picker = page.getByRole('button', { name: 'Work 模型目录' }), selected = page.locator('#selection-value')
  await page.goto(url + '?selected=' + slug); await expect(picker).toHaveAttribute('title', /日常对话/)
  await picker.click(); await expect(page.getByRole('menuitem', { name: /日常对话/ })).toHaveAttribute('aria-current', 'true')
  await page.getByRole('menuitem', { name: /出图工作室/ }).click(); await expect(selected).toHaveText(image.id); await expect(picker).toHaveAttribute('title', /出图工作室/)
  records.unshift(two); await page.goto(url + '?selected=' + slug + '&two=1'); await expect(picker).toHaveAttribute('title', /无法确认/)
  for (const model of [one, two, image]) {
    await picker.click(); await page.getByRole('menuitem', { name: new RegExp(model.displayName!) }).click()
    await expect(selected).toHaveText(model.id); await expect(picker).toHaveAttribute('title', new RegExp(model.displayName!))
  }
})

test('模型长列表独立滚动，菜单命令固定且最后一项仍可用键盘选中', async ({ page }, info) => {
  const records: EngineModel[] = Array.from({ length: 20 }, (_, i) => ({
    id: `menu-${i + 1}`, modelId: `fixture-model-${i + 1}`, displayName: `目录模型 ${i + 1}`,
    provider: 'gateway:fixture', tenantId: 'fixture', apiKey: '', baseUrl: 'https://model.invalid',
    isEnabled: true, createdAt: 1, updatedAt: 1
  }))
  await page.exposeFunction('settingsBridge', (input: EngineRequestInput) => ({ ok: true, data: input.path === '/models' ? records : {} }))
  await page.goto(url + '?selected=menu-8')
  await page.addStyleTag({ content: '.model-picker.select { position: fixed; right: 32px; bottom: 48px; }' })
  const picker = page.getByRole('button', { name: 'Work 模型目录', exact: true })
  await expect(picker).toHaveAttribute('title', /目录模型 8/)
  await picker.click()
  const menu = page.getByRole('menu', { name: 'Work 模型目录', exact: true })
  const list = menu.locator('.select__options')
  const add = menu.getByRole('menuitem', { name: '添加模型…', exact: true })
  const manage = menu.getByRole('menuitem', { name: '管理模型…', exact: true })
  const last = menu.getByRole('menuitem', { name: /^目录模型 20\b/ })
  await expect(menu.getByRole('menuitem', { name: /^目录模型 8\b/ })).toBeFocused()
  const geometry = () => menu.evaluate(panel => {
    const list = panel.querySelector('.select__options')!.getBoundingClientRect()
    const footer = panel.querySelector('.select__actions')!.getBoundingClientRect()
    return { listBottom: list.bottom, footerTop: footer.top, footerBottom: footer.bottom }
  })
  const before = await geometry()
  const scrollRange = await list.evaluate(element => {
    const range = element.scrollHeight - element.clientHeight
    element.scrollTop = Math.round(range / 2)
    return range
  })
  expect(scrollRange).toBeGreaterThan(0)
  const after = await geometry()
  expect(after).toEqual(before)
  expect(after.listBottom).toBeLessThan(after.footerTop)
  await menu.screenshot({ path: info.outputPath('model-menu-footer.png'), animations: 'disabled' })

  await page.keyboard.press('End')
  await expect(manage).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(add).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(last).toBeFocused()
  const clearOfFooter = await last.evaluate(item => {
    const list = item.closest('.select__options')!.getBoundingClientRect()
    const row = item.getBoundingClientRect()
    return Math.min(row.top - list.top, list.bottom - row.bottom)
  })
  expect(clearOfFooter).toBeGreaterThanOrEqual(-1)
  await page.keyboard.press('Enter')
  await expect(page.locator('#selection-value')).toHaveText('menu-20')
  await expect(menu).toHaveCount(0)
  await expect(picker).toBeFocused()

  // 并排胶囊操作栏更紧凑，需要更矮视口才能触发外层面板滚动以验证 End 键滚入。
  await page.setViewportSize({ width: 350, height: 180 })
  await page.addStyleTag({ content: '.model-picker.select { right: 10px; bottom: calc(50vh - 15px); }' })
  await picker.click()
  await expect(last).toBeFocused()
  const available = await menu.evaluate(panel => {
    const box = panel.getBoundingClientRect()
    const trigger = document.querySelector('.model-picker .select__trigger')!.getBoundingClientRect()
    return (box.bottom <= trigger.top || box.top >= trigger.bottom) && box.top >= 0 && box.bottom <= innerHeight
  })
  expect(available).toBe(true)
  expect(await menu.evaluate(panel => panel.scrollHeight - panel.clientHeight)).toBeGreaterThan(0)
  await page.keyboard.press('End')
  await expect(manage).toBeFocused()
  const managesInView = await manage.evaluate(item => {
    const panel = item.closest('.select__panel')!.getBoundingClientRect(), row = item.getBoundingClientRect()
    return row.top >= panel.top - 1 && row.bottom <= panel.bottom + 1
  })
  expect(managesInView).toBe(true)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(picker).toBeFocused()
})
