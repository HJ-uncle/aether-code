/** A file chosen in the real desktop grants one Codex config and its relative model catalog.
 * Check selection, replacement, removal and one Work turn with a restarted desktop and owned
 * engine. Every provider request terminates at this test's loopback HTTP server. */
import { expect, test, type ElectronApplication, type Locator, type Page, type TestInfo } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { engine, entry, filePicker, gatewayModels, initializeProfile, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'

const runs = join(root, '.e2e-tmp', 'codex-file-catalog-import')
const fileName = 'cc-switch-model-catalog.json', active = 'gpt-6.2-sol', gateway = '本机验收网关'
const sampleOther = 'fixture-review-coder', sampleThird = 'fixture-summary-fast'
type Choice = { slug: string; display: string }
type Catalog = { bytes: Buffer; raw: number; choices: Choice[]; excluded: string[] }

function sampleCatalog(): Catalog {
  const item = (slug: string, display_name: string, visibility = 'list', supported_in_api = true) => ({
    slug, display_name, visibility, supported_in_api, context_window: 196608,
    supported_reasoning_levels: [{ effort: 'medium', description: '通用任务' }], base_instructions: 'Synthetic catalog metadata; do not import this field.'
  })
  const choices = [{ slug: active, display: active }, { slug: sampleOther, display: '代码评审模型' }, { slug: sampleThird, display: '日常摘要模型' }]
  const excluded = ['fixture-internal-route', 'fixture-hidden-option']
  const models = [...choices.map(row => item(row.slug, row.display)), item(excluded[0], '内部非 API 项', 'list', false),
    item(excluded[1], '隐藏模型', 'hide'), item(sampleOther, '重复项不应出现')]
  return { bytes: Buffer.from(JSON.stringify({ models })), raw: models.length, choices, excluded }
}

/** The only opt-in external input is the named catalog. Never inspect a real TOML, auth file or home directory. */
function fieldCatalog(source: string): Catalog {
  const path = resolve(source)
  if (basename(path).toLowerCase() !== fileName) throw new Error(`AETHER_E2E_CODEX_CATALOG_FIXTURE must explicitly point to ${fileName}.`)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new Error('Expected an ordinary Codex catalog JSON file (up to 8 MiB).')
  const bytes = readFileSync(path)
  let data: { models?: { slug: string; display_name?: string; supported_in_api?: boolean; visibility?: string }[] }
  try { data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) } catch { throw new Error('The specified catalog is not JSON.') }
  if (!Array.isArray(data.models)) throw new Error('The specified file does not contain a model catalog.')
  const live = new Map<string, Choice>()
  for (const model of data.models) {
    if (!model || typeof model.slug !== 'string' || model.supported_in_api === false || (model.visibility && model.visibility !== 'list' && model.slug !== active)) continue
    if (!live.has(model.slug)) live.set(model.slug, { slug: model.slug, display: model.display_name || model.slug })
  }
  if (!live.has(active) || live.size < 2) throw new Error('The field catalog must include the active model and at least one other API model.')
  return { bytes, raw: data.models.length, choices: [...live.values()], excluded: [] }
}

const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const bySlug = (group: Locator, slug: string) => group.getByRole('checkbox', { name: new RegExp(`(?:^|\\s)${escaped(slug)}(?=\\s|$)`) })
const configText = (origin: string, key: string, reference?: string) => [
  `model = "${active}"`, 'model_provider = "custom"', ...(reference ? [`model_catalog_json = ${JSON.stringify(reference)}`] : []),
  '[model_providers.custom]', `name = "${gateway}"`, `base_url = ${JSON.stringify(origin)}`, 'wire_api = "responses"',
  `experimental_bearer_token = "${key}"`, 'http_headers = { "X-Fixture" = "catalog-work" }', ''
].join('\n')

async function verify(source: 'sample' | 'field', catalog: Catalog, info: TestInfo) {
  if (!existsSync(entry) || !existsSync(engine) || existsSync(join(dirname(engine), '.env'))) throw new Error('Build the desktop and paired engine without a private .env in the engine build directory.')
  const alternative = catalog.choices.find(row => row.slug !== active)!
  const pick = source === 'field' ? [active, alternative.slug] : [alternative.slug]
  const credential = randomBytes(32).toString('hex'), prompt = `核对本轮模型 ${randomBytes(8).toString('hex')}`
  const receipt = '本机上游回执：已由所选的非默认模型完成。'
  const calls: { correctModel: boolean; authenticated: boolean; endpoint: boolean; matchingTurn: boolean }[] = []
  const provider = createServer((req, res) => { void (async () => {
    const call = { correctModel: false, authenticated: req.headers.authorization === `Bearer ${credential}` && req.headers['x-fixture'] === 'catalog-work',
      endpoint: req.method === 'POST' && req.url === '/responses', matchingTurn: false }
    calls.push(call) // Also count an unreadable request; a later correct turn must not hide an earlier attempt.
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}') as { model?: string; input?: unknown; stream?: boolean }
    call.correctModel = body.model === alternative.slug
    call.matchingTurn = body.stream === true && JSON.stringify(body.input ?? '').includes(prompt)
    if (Object.values(call).some(value => !value)) { res.writeHead(400).end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (event: { type: string; [key: string]: unknown }) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    send({ type: 'response.output_text.delta', delta: receipt })
    send({ type: 'response.completed', response: { model: alternative.slug, status: 'completed', output: [], usage: { input_tokens: 4, output_tokens: 6 } } }); res.end()
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })
  mkdirSync(runs, { recursive: true }); const fixture = mkdtempSync(join(runs, `run-${source}-`))
  let app: ElectronApplication | undefined, page: Page, settings: Locator
  let choosers = 0
  const launch = async () => {
    app = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), isolatedEnv(fixture, 'file'))
    page = await app.firstWindow(); page.on('filechooser', () => { choosers++ })
    await expect.poll(() => page.evaluate(async () => { const e = await window.aether?.engine.getSnapshot(); return e && { phase: e.phase, embedded: e.mode === 'embedded', owned: !!e.pid && !e.adopted } }), { timeout: 90_000 }).toEqual({ phase: 'ready', embedded: true, owned: true })
    settings = await settingsPage(page)
    return page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
  }
  const preview = () => page.getByRole('dialog', { name: '导入网关', exact: true })
  const group = () => preview().getByRole('group', { name: '选择模型', exact: true })
  const submit = () => preview().getByRole('button', { name: '导入所选模型', exact: true })
  const trust = () => preview().getByRole('checkbox', { name: `允许 ${gateway} 使用明文内网连接`, exact: true })
  const openConfig = async (path: string) => {
    const chooser = await filePicker(page, settings.getByRole('button', { name: '导入网关', exact: true }))
    await expect(preview()).toHaveCount(0); await chooser.setFiles(path); await expect(preview()).toBeVisible()
  }
  const checkPreview = async () => {
    await expect(preview().getByRole('status').filter({ hasText: `${catalog.choices.length} 个可导入模型` })).toBeVisible()
    await expect(group().getByRole('checkbox')).toHaveCount(catalog.choices.length)
    for (const row of catalog.choices) { await expect(bySlug(group(), row.slug)).toHaveCount(1); await expect(bySlug(group(), row.slug)).toBeEnabled() }
    for (const slug of catalog.excluded) await expect(bySlug(group(), slug)).toHaveCount(0)
    expect((await preview().innerText()).includes(credential)).toBe(false)
  }
  const saveSubset = async (list: Choice[], selection: string[], expectedNotice: string | RegExp) => {
    for (const row of list) await bySlug(group(), row.slug).setChecked(selection.includes(row.slug))
    await expect(trust()).not.toBeChecked(); await trust().check(); await submit().click()
    await expect(preview()).toHaveCount(0); await expect(settings.getByRole('status').filter({ hasText: expectedNotice })).toBeVisible()
  }
  try {
    await initializeProfile(fixture)
    await new Promise<void>((done, fail) => provider.once('error', fail).listen(0, '127.0.0.1', done))
    const addr = provider.address(); if (!addr || typeof addr === 'string') throw new Error('The local fixture did not start.')
    const origin = `http://127.0.0.1:${addr.port}`
    for (const name of ['完整清单', '缺失清单', '旧配置']) mkdirSync(join(fixture, name))
    const config = join(fixture, '完整清单/config.toml'), catalogFile = join(dirname(config), fileName)
    writeFileSync(catalogFile, catalog.bytes); writeFileSync(config, configText(origin, credential, `./${fileName}`))
    const firstInstance = await launch(); expect(await gatewayModels(page!)).toEqual([])

    if (source === 'sample') await test.step('缺失的相对清单会阻止提交，手动选择别处的清单即可恢复预览', async () => {
      const missing = join(fixture, '缺失清单/config.toml'); writeFileSync(missing, configText(origin, credential, `./${fileName}`))
      await openConfig(missing)
      const replace = preview().getByRole('button', { name: '选择模型清单', exact: true })
      await expect(replace).toBeVisible()
      await expect(preview().getByRole('status').filter({ hasText: /找不到|无法读取/ })).toContainText('模型清单')
      await expect(submit()).toBeDisabled(); expect(await gatewayModels(page)).toEqual([]); expect(calls).toEqual([])
      await preview().screenshot({ path: info.outputPath('missing-catalog.png') })
      const invalid = join(dirname(missing), '无效清单.json'); writeFileSync(invalid, JSON.stringify({ models: [] }))
      await (await filePicker(page, replace)).setFiles(invalid)
      await expect(preview().getByRole('status').filter({ hasText: /不是有效|无法解析/ })).toContainText('模型清单')
      await expect(submit()).toBeDisabled(); await expect(group()).toHaveCount(0)
      await (await filePicker(page, replace)).setFiles(catalogFile); await checkPreview()
      await preview().getByRole('button', { name: '取消', exact: true }).click(); expect(await gatewayModels(page)).toEqual([])
    })
    let originalId: string | undefined
    if (source === 'field') await test.step('先导入没有清单的旧配置，只保存当前模型', async () => {
      const old = join(fixture, '旧配置/config.toml'); writeFileSync(old, configText(origin, credential))
      await openConfig(old); await expect(group().getByRole('checkbox')).toHaveCount(1)
      await saveSubset([{ slug: active, display: active }], [active], '已导入 1 个新模型')
      const initial = await gatewayModels(page); expect(initial.map(row => row.modelId)).toEqual([active]); originalId = initial[0].id
    })
    await test.step('一次选配置即列出所有可导入模型，按选中子集保存', async () => {
      const before = choosers; await openConfig(config); await checkPreview(); expect(choosers - before).toBe(1)
      await group().getByRole('checkbox').first().scrollIntoViewIfNeeded()
      await preview().screenshot({ path: info.outputPath(`${source}-catalog-preview.png`) })
      if (catalog.choices.length > 6) {
        await group().getByRole('checkbox').last().scrollIntoViewIfNeeded()
        await preview().screenshot({ path: info.outputPath('field-catalog-preview-last.png') })
      }
      await saveSubset(catalog.choices, pick, source === 'sample' ? '已导入 1 个新模型' : /已导入 1 个新模型.*已确认 1 个已有模型/)
    })
    const saved = await gatewayModels(page!); expect(saved.map(row => row.modelId).sort()).toEqual([...pick].sort())
    expect(new Set(saved.map(row => row.gatewayId)).size).toBe(1); expect(saved.every(row => row.baseUrl === origin)).toBe(true)
    if (source === 'field') expect(saved.find(row => row.modelId === active)?.id).toBe(originalId)
    const savedRow = (row: Choice) => settings.getByRole('group', { name: `网关模型 ${row.display}（codex-custom）`, exact: true })
    const activeChoice = catalog.choices.find(row => row.slug === active)!
    const thirdChoice = catalog.choices.find(row => row.slug === sampleThird)!
    let engineCatalog = saved
    if (source === 'sample') await test.step('覆盖同一网关的旧模型，并手动移除另一条，不改动保留模型和引擎记录', async () => {
      await openConfig(config)
      await saveSubset(catalog.choices, [active, alternative.slug, sampleThird], '已导入 2 个新模型')
      await expect(savedRow(activeChoice)).toBeVisible()
      await expect(savedRow(thirdChoice)).toBeVisible()
      engineCatalog = await gatewayModels(page)
      expect(engineCatalog.find(row => row.modelId === alternative.slug)?.id).toBe(saved[0].id)

      await openConfig(config)
      await bySlug(group(), active).uncheck()
      await preview().getByRole('checkbox', { name: '覆盖旧网关 codex-custom', exact: true }).check()
      await trust().check()
      await preview().getByRole('button', { name: '导入并覆盖', exact: true }).click()
      await expect(preview()).toHaveCount(0)
      await expect(settings.getByRole('status').filter({ hasText: '移除 1 个旧模型' })).toBeVisible()
      await expect(savedRow(activeChoice)).toHaveCount(0)
      await expect(savedRow(alternative)).toBeVisible()

      await savedRow(thirdChoice).getByRole('button', { name: `删除网关模型 ${thirdChoice.display}`, exact: true }).click()
      await page.getByRole('dialog', { name: '删除网关模型', exact: true }).getByRole('button', { name: '删除', exact: true }).click()
      await expect(savedRow(thirdChoice)).toHaveCount(0)
      expect(await gatewayModels(page)).toEqual(engineCatalog)
    })
    await test.step('完全重启后，同一子集不重复导入，移除的模型仍不显示', async () => {
      await app!.close(); app = undefined; const restarted = await launch(); expect(restarted).not.toBe(firstInstance)
      expect(await gatewayModels(page)).toEqual(engineCatalog); const before = choosers
      await expect(savedRow(alternative)).toBeVisible()
      if (source === 'sample') {
        await expect(savedRow(activeChoice)).toHaveCount(0)
        await expect(savedRow(thirdChoice)).toHaveCount(0)
      }
      await openConfig(config); await checkPreview(); expect(choosers - before).toBe(1)
      if (source === 'sample') {
        await expect(bySlug(group(), active)).not.toBeChecked()
        await expect(bySlug(group(), sampleThird)).not.toBeChecked()
      }
      await saveSubset(catalog.choices, pick, `已确认 ${pick.length} 个已有模型。`); expect(await gatewayModels(page)).toEqual(engineCatalog); expect(calls).toEqual([])
      await settings.screenshot({ path: info.outputPath(`${source}-reimported.png`) })
    })
    await test.step('Work 选择非默认项，核对本机上游的实际模型和会话回执', async () => {
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      const work = page.locator('.work-view'), picker = work.getByRole('button', { name: '使用的模型', exact: true })
      await picker.click()
      await page.getByRole('menu', { name: '使用的模型', exact: true }).getByRole('menuitem', { name: `${alternative.display} gateway:codex-custom`, exact: true }).click()
      await expect(picker).toContainText(alternative.display); await work.getByRole('textbox', { name: '任务目标', exact: true }).fill(prompt)
      await work.getByRole('button', { name: '开始任务', exact: true }).click()
      const answer = work.getByRole('article', { name: 'AI 回复' }).last(); await expect(answer).toContainText(receipt, { timeout: 45_000 })
      const id = await work.locator('.work-sidebar__task-row[data-selected=true]').getAttribute('data-task-id'); if (!id) throw new Error('Work did not select this conversation.')
      await expect.poll(() => page.evaluate(async id => {
        const snap = await window.aether.engine.request<{ run?: { modelId: string; actualModelId: string; status: string } }>({ method: 'GET', path: `/chat/snapshot?sessionId=${encodeURIComponent(id)}`, expectedEngine: await window.aether.engine.getSnapshot() }); return snap.ok ? snap.data?.run : null
      }, id)).toMatchObject({ actualModelId: alternative.slug, modelId: saved.find(row => row.modelId === alternative.slug)?.id, status: 'succeeded' })
      expect(calls).toEqual([{ correctModel: true, authenticated: true, matchingTurn: true, endpoint: true }])
      await answer.screenshot({ path: info.outputPath(`${source}-work-reply.png`) })
      writeFileSync(info.outputPath(`${source}-catalog-check.json`), JSON.stringify({ source, catalogRows: catalog.raw, selectable: catalog.choices.length,
        saved: pick.length, retainedOldId: source === 'field' ? true : null, selectableAfterRestart: catalog.choices.length, actualWorkModel: alternative.slug, localUpstreamCalls: calls.length }, null, 2))
    })
  } finally {
    try { await app?.close() } finally {
      provider.closeAllConnections(); if (provider.listening) await new Promise<void>(done => provider.close(() => done()))
      if (lstatSync(fixture).isSymbolicLink() || dirname(realpathSync(fixture)) !== realpathSync(runs) || !basename(fixture).startsWith(`run-${source}-`)) throw new Error('Unexpected fixture location; refusing cleanup.')
      rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
    }
  }
}

test.use({ trace: 'off' })
test('Codex 相对模型清单：一次选配置、过滤去重、缺失恢复、选非默认模型完成 Work', async ({}, info) => {
  test.setTimeout(180_000); await verify('sample', sampleCatalog(), info)
})
test('现场 cc-switch 模型清单：旧单模型升级、全量预览、保留已有项、仅选中的非默认模型对话', async ({}, info) => {
  const path = process.env.AETHER_E2E_CODEX_CATALOG_FIXTURE
  test.skip(!path, 'Set AETHER_E2E_CODEX_CATALOG_FIXTURE to the read-only cc-switch-model-catalog.json to run this field case.')
  test.setTimeout(180_000); await verify('field', fieldCatalog(path!), info)
})
