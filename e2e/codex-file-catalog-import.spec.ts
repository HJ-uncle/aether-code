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
  const tests: { model?: string; authenticated: boolean; endpoint: boolean; streaming: boolean; short: boolean; noTools: boolean }[] = []
  let releaseTests: (() => void) | undefined
  const pendingTests = new Set<() => void>()
  const provider = createServer((req, res) => { void (async () => {
    const call = { correctModel: false, authenticated: req.headers.authorization === `Bearer ${credential}` && req.headers['x-fixture'] === 'catalog-work',
      endpoint: req.method === 'POST' && req.url === '/responses', matchingTurn: false }
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}') as { model?: string; input?: unknown; instructions?: string; stream?: boolean; max_output_tokens?: number; tools?: unknown[] }
    const serializedInput = JSON.stringify(body.input ?? '')
    const isProbeText = Array.isArray(body.input) && body.input.some(item =>
      typeof item === 'object' && item !== null && 'content' in item &&
      Array.isArray((item as { content?: unknown }).content) &&
      (item as { content: unknown[] }).content.some(part =>
        typeof part === 'object' && part !== null && (part as { text?: unknown }).text === 'Say "hello" and nothing else.'
      )
    )
    const probe = body.stream === true && isProbeText && !serializedInput.includes(prompt)
    // Connection checks are short streaming calls. Keep them separate from a Work turn
    // so a later successful turn cannot disguise a missing or failed connection test.
    if (probe) {
      const test = { model: body.model, authenticated: call.authenticated, endpoint: call.endpoint, streaming: true,
        short: body.max_output_tokens === undefined, noTools: !body.tools?.length }
      tests.push(test)
      if (releaseTests) await new Promise<void>(done => {
        pendingTests.add(done)
        releaseTests = () => { for (const release of pendingTests) release(); pendingTests.clear() }
      })
      const ok = test.authenticated && test.endpoint && test.streaming && test.short && test.noTools && body.model !== sampleThird
      if (!ok) {
        res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Synthetic upstream unavailable for this model' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (event: { type: string; [key: string]: unknown }) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      send({ type: 'response.output_text.delta', delta: 'hello' })
      send({ type: 'response.completed', response: { model: body.model, status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } } }); res.end()
      return
    }
    calls.push(call) // Also count an unreadable request; a later correct turn must not hide an earlier attempt.
    call.correctModel = body.model === alternative.slug
    call.matchingTurn = body.stream === true && JSON.stringify(body.input ?? '').includes(prompt)
    const auxiliary = body.instructions?.startsWith('aether:session-title:v1') === true ||
      body.instructions?.includes('你是 AI 工作与编程会话的下一步建议生成器。') === true
    // Title and suggestion calls share the selected model but are not additional Work turns.
    if (Object.values(call).some(value => !value) || (!call.matchingTurn && !auxiliary)) { res.writeHead(400).end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (event: { type: string; [key: string]: unknown }) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    send({ type: 'response.output_text.delta', delta: call.matchingTurn ? receipt : 'Synthetic auxiliary reply' })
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
    if (source === 'sample') await test.step('按模型导入上下文窗口，覆盖旧网关但不重置未填写的覆盖', async () => {
      await openConfig(config)
      const context = preview().getByRole('combobox', { name: `${alternative.slug} 上下文窗口`, exact: true })
      await context.fill('128')
      // A draft for a model excluded from this import must neither fail nor reach the engine.
      await preview().getByRole('combobox', { name: `${active} 上下文窗口`, exact: true }).fill('invalid-unselected-draft')
      await bySlug(group(), active).uncheck()
      await saveSubset(catalog.choices, [alternative.slug, sampleThird], '已导入 1 个新模型')
      await expect(savedRow(activeChoice)).toHaveCount(0)
      await expect(savedRow(thirdChoice)).toBeVisible()
      engineCatalog = await gatewayModels(page)
      expect(engineCatalog.find(row => row.modelId === alternative.slug)?.id).toBe(saved[0].id)

      await openConfig(config)
      await expect(preview().getByRole('combobox', { name: `${alternative.slug} 上下文窗口`, exact: true })).toHaveValue('128')
      await saveSubset(catalog.choices, [alternative.slug, sampleThird], '已确认 2 个已有模型。')
      await expect(savedRow(alternative)).toBeVisible()
      const persisted = await page.evaluate(async modelId => {
        const response = await window.aether.engine.request<Array<{ modelId: string; capabilityOverrides?: { contextWindow?: number } }>>({
          method: 'GET', path: '/models', expectedEngine: await window.aether.engine.getSnapshot()
        })
        if (!response.ok || !Array.isArray(response.data)) throw new Error(`Cannot read imported model (${response.code})`)
        return response.data.find(row => row.modelId === modelId)?.capabilityOverrides?.contextWindow ?? null
      }, alternative.slug)
      expect(persisted).toBe(128000)
    })
    const readModelCapabilities = () => page.evaluate(async () => {
      const response = await window.aether.engine.request<Array<{ id: string; modelId: string; capabilityOverrides?: { contextWindow?: number } }>>({
        method: 'GET', path: '/models', expectedEngine: await window.aether.engine.getSnapshot()
      })
      if (!response.ok || !Array.isArray(response.data)) throw new Error(`Cannot read model capabilities (${response.code})`)
      return response.data.map(row => ({ id: row.id, modelId: row.modelId, contextWindow: row.capabilityOverrides?.contextWindow ?? null }))
    })
    await test.step('编辑指定网关对话模型的上下文窗口，清空恢复自动且不影响同网关模型', async () => {
      const savedTarget = (await gatewayModels(page)).find(row => row.modelId === alternative.slug)!
      const savedOther = (await gatewayModels(page)).find(row => row.modelId === (source === 'sample' ? sampleThird : active))!
      await savedRow(alternative).getByRole('button', { name: `编辑网关模型 ${alternative.display}`, exact: true }).click()
      let form = page.getByRole('dialog', { name: '编辑模型', exact: true })
      const input = form.getByRole('combobox', { name: '上下文窗口', exact: true })
      await expect(input).toHaveValue(source === 'sample' ? '128' : '')
      await expect(form).toContainText(alternative.display)
      await expect(form.getByRole('textbox', { name: '模型 ID', exact: true })).toHaveCount(0)
      await expect(form.getByRole('textbox', { name: '接口地址', exact: true })).toHaveCount(0)
      await input.fill('123.456')
      await form.getByRole('button', { name: '保存', exact: true }).click()
      await expect(form).toHaveCount(0)
      await expect.poll(async () => (await readModelCapabilities()).find(row => row.id === savedTarget.id)?.contextWindow).toBe(123456)
      expect((await readModelCapabilities()).find(row => row.id === savedOther.id)?.contextWindow ?? null).toBeNull()

      await savedRow(alternative).getByRole('button', { name: `编辑网关模型 ${alternative.display}`, exact: true }).click()
      form = page.getByRole('dialog', { name: '编辑模型', exact: true })
      await form.getByRole('combobox', { name: '上下文窗口', exact: true }).fill('')
      await form.getByRole('button', { name: '保存', exact: true }).click()
      await expect(form).toHaveCount(0)
      await expect.poll(async () => (await readModelCapabilities()).find(row => row.id === savedTarget.id)?.contextWindow ?? null).toBeNull()
      expect((await readModelCapabilities()).find(row => row.id === savedOther.id)?.contextWindow ?? null).toBeNull()

      await savedRow(alternative).getByRole('button', { name: `编辑网关模型 ${alternative.display}`, exact: true }).click()
      form = page.getByRole('dialog', { name: '编辑模型', exact: true })
      await expect(form.getByRole('combobox', { name: '上下文窗口', exact: true })).toHaveValue('')
      await form.getByRole('combobox', { name: '上下文窗口', exact: true }).fill('64')
      await form.getByRole('button', { name: '保存', exact: true }).click()
      await expect(form).toHaveCount(0)
      await expect.poll(async () => (await readModelCapabilities()).find(row => row.id === savedTarget.id)?.contextWindow).toBe(64000)
    })
    if (source === 'sample') await test.step('一键测试覆盖网关与手动添加的对话模型，排除图像模型并逐行反馈', async () => {
      const ordinaryModel = 'fixture-ordinary-chat-not-in-batch'
      const imageModel = 'fixture-image-not-in-batch'
      await page.evaluate(async ({ ordinaryModel, imageModel, origin }) => {
        for (const model of [
          { modelId: ordinaryModel, displayName: '批量之外的普通对话', modelKind: 'chat' },
          { modelId: imageModel, displayName: '批量之外的图像模型', modelKind: 'image' }
        ]) {
          const response = await window.aether.engine.request({ method: 'POST', path: '/models', expectedEngine: await window.aether.engine.getSnapshot(),
            body: { ...model, provider: 'openai', apiFormat: 'openai', baseUrl: `${origin}/unused/v1`, apiKey: 'fixture-only-unused-key' } })
          if (!response.ok) throw new Error(`Cannot seed non-target model (${response.code})`)
        }
      }, { ordinaryModel, imageModel, origin })
      await settings.getByRole('button', { name: '刷新', exact: true }).click()
      const batch = settings.getByRole('button', { name: '一键测试连接', exact: true })
      await expect(batch).toBeEnabled()
      releaseTests = () => { for (const release of pendingTests) release(); pendingTests.clear() }
      await batch.click()
      await expect(batch).toBeDisabled()
      for (const row of [alternative, thirdChoice]) {
        const groupRow = savedRow(row)
        await expect(groupRow).toHaveAttribute('data-testing', 'true')
        await expect(groupRow.getByRole('button', { name: `测试网关模型 ${row.display}`, exact: true })).toBeDisabled()
      }
      await expect.poll(() => tests.map(row => row.model).sort()).toEqual([alternative.slug, sampleThird].sort())
      releaseTests?.()
      releaseTests = undefined
      await expect(batch).toBeEnabled()
      await expect(savedRow(alternative).getByRole('status').filter({ hasText: '连接正常' })).toBeVisible()
      await expect(savedRow(thirdChoice).getByRole('alert')).toContainText('Synthetic upstream unavailable')
      for (const row of [alternative, thirdChoice]) {
        await expect(savedRow(row)).not.toHaveAttribute('data-testing', 'true')
        await expect(savedRow(row).getByRole('button', { name: `测试网关模型 ${row.display}`, exact: true })).toBeEnabled()
      }
      expect(tests).toHaveLength(2)
      expect(tests.map(row => row.model).sort()).toEqual([alternative.slug, sampleThird].sort())
      expect(tests.every(row => row.authenticated && row.endpoint && row.streaming && row.short && row.noTools)).toBe(true)
      expect(tests.some(row => row.model === ordinaryModel || row.model === imageModel || row.model === active)).toBe(false)
      await expect(settings.getByRole('group', { name: '模型 批量之外的普通对话', exact: true }).getByRole('alert')).toBeVisible()
      expect(calls.splice(0)).toHaveLength(1)
    })
    if (source === 'sample') await test.step('手动移除另一条，不改动保留模型和引擎记录', async () => {
      engineCatalog = await gatewayModels(page)
      await savedRow(thirdChoice).getByRole('button', { name: `删除网关模型 ${thirdChoice.display}`, exact: true }).click()
      await page.getByRole('dialog', { name: '删除网关模型', exact: true }).getByRole('button', { name: '删除', exact: true }).click()
      await expect(savedRow(thirdChoice)).toHaveCount(0)
      expect(await gatewayModels(page)).toEqual(engineCatalog)
      const removedId = engineCatalog.find(row => row.modelId === sampleThird)?.id
      expect(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)
        .filter(([key]) => key.startsWith('aether:removed-gateway-models')))))
        .toEqual({ 'aether:removed-gateway-models': JSON.stringify([removedId]) })
    })
    await test.step('完全重启后，同一子集不重复导入，移除的模型仍不显示', async () => {
      await app!.close(); app = undefined; const restarted = await launch(); expect(restarted).not.toBe(firstInstance)
      expect(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)
        .filter(([key]) => key.startsWith('aether:removed-gateway-models')))))
        .toEqual({ 'aether:removed-gateway-models': JSON.stringify([engineCatalog.find(row => row.modelId === sampleThird)?.id]) })
      await expect.poll(async () => (await readModelCapabilities()).find(row => row.modelId === alternative.slug)?.contextWindow).toBe(64000)
      expect((await readModelCapabilities()).find(row => row.modelId === (source === 'sample' ? sampleThird : active))?.contextWindow ?? null).toBeNull()
      expect(await gatewayModels(page)).toEqual(engineCatalog); const before = choosers
      await expect(savedRow(alternative)).toBeVisible()
      if (source === 'sample') {
        await expect(savedRow(activeChoice)).toHaveCount(0)
        await expect(savedRow(thirdChoice)).toHaveCount(0)
      }
      await openConfig(config); await checkPreview(); expect(choosers - before).toBe(1)
      if (source === 'sample') {
        await expect(bySlug(group(), sampleThird)).not.toBeChecked()
      }
      await saveSubset(catalog.choices, pick, `已确认 ${pick.length} 个已有模型。`); expect(await gatewayModels(page)).toEqual(engineCatalog); expect(calls).toEqual([])
      // Blank import inputs mean "leave unchanged", not "reset to automatic".
      expect((await readModelCapabilities()).find(row => row.modelId === alternative.slug)?.contextWindow).toBe(64000)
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
      expect(calls).toEqual([
        { correctModel: true, authenticated: true, matchingTurn: false, endpoint: true },
        { correctModel: true, authenticated: true, matchingTurn: true, endpoint: true },
        { correctModel: true, authenticated: true, matchingTurn: false, endpoint: true }
      ])
      await answer.screenshot({ path: info.outputPath(`${source}-work-reply.png`) })
      writeFileSync(info.outputPath(`${source}-catalog-check.json`), JSON.stringify({ source, catalogRows: catalog.raw, selectable: catalog.choices.length,
        saved: pick.length, retainedOldId: source === 'field' ? true : null, selectableAfterRestart: catalog.choices.length, actualWorkModel: alternative.slug, localUpstreamCalls: calls.length }, null, 2))
    })
  } finally {
    if (page && !page.isClosed()) await page.screenshot({ path: info.outputPath(`${source}-final.png`) })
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
