/** Real desktop-owned engine: pick a Codex config from Settings, explicitly trust a
 * loopback HTTP gateway, test the saved credential and reimport after a full restart.
 * Only the provider is synthetic. Profiles, workspace and keys belong to this run. */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { basename, dirname, join } from 'node:path'

import { engineStorageKey, sessionStorageKey } from '../src/renderer/src/core/engine/source'

import { associatedDb, engine, entry, filePicker, gatewayModels, initializeProfile, isolatedEnv, root, settingsPage, type SavedModel } from './fixtures/embedded-gateway'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
const runs = join(root, '.e2e-tmp', 'model-gateway-local-http-import')
const modelId = 'gpt-6.2-sol'
const gatewayName = 'Sub2API'
function optionalPrivateOrigin(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined
  let url: URL
  try { url = new URL(value) } catch { throw new Error('AETHER_E2E_PRIVATE_IMPORT_ORIGIN must be a bare HTTP origin with a hostname.') }
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('Use an HTTP hostname, optionally with a port, without a path, credentials or query string for this DNS-only import check.')
  }
  return url.origin
}

function configText(origin: string, key: string): string {
  return `model = "${modelId}"\nmodel_provider = "custom"\n[model_providers.custom]\nname = "${gatewayName}"\nbase_url = ${JSON.stringify(origin)}\nwire_api = "responses"\nexperimental_bearer_token = "${key}"\nhttp_headers = { "X-Test-Scope" = "loopback" }\n`
}

// Keep even a failed run's credential out of traces. The UI and read-back assertions
// give a reproducible failure point; only the disposable workspace is removed below.
test.use({ trace: 'off' })
test('本机 Codex 网关明文保存、重启可用，界面和配置不回显密钥', async ({}, info) => {
  test.setTimeout(200_000)
  const privateOrigin = optionalPrivateOrigin(process.env.AETHER_E2E_PRIVATE_IMPORT_ORIGIN)
  if (!existsSync(entry) || !existsSync(engine)) throw new Error('Build the desktop and its paired engine before running this test.')
  if (existsSync(join(dirname(engine), '.env'))) throw new Error('Use an engine build directory without a private .env for this isolated test.')
  mkdirSync(runs, { recursive: true })
  const fixture = mkdtempSync(join(runs, 'run-'))

  const token = randomBytes(24).toString('hex')
  const prompt = `请回复本轮网关验收回执，编号 ${randomBytes(6).toString('hex')}。`
  const receipt = '本机网关验收回执：已收到本轮请求。'
  let confirmedWorkTurns = 0
  let rejectNextProbe = false
  const calls: Array<{ url?: string; method?: string; model?: string; stream: boolean; authenticated: boolean }> = []
  const upstream = createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8').on('data', part => { text += part }).on('end', () => {
      let model: string | undefined, stream = false, hasPrompt = false
      try {
        const body = JSON.parse(text) as { model?: string; stream?: boolean; input?: unknown }
        model = body.model; stream = body.stream === true
        hasPrompt = JSON.stringify(body.input ?? '').includes(prompt)
      } catch { /* Malformed provider requests are rejected below. */ }
      const authenticated = request.headers.authorization === `Bearer ${token}` && request.headers['x-test-scope'] === 'loopback'
      calls.push({ url: request.url, method: request.method, model, stream, authenticated })
      const ok = authenticated && request.method === 'POST' && request.url === '/responses' && model === modelId
      if (ok && stream && rejectNextProbe) {
        rejectNextProbe = false
        response.writeHead(401, { 'content-type': 'text/plain', 'x-request-id': token }).end(`Fixture rejected ${token}`)
        return
      }
      if (ok && stream) {
        if (hasPrompt) confirmedWorkTurns++
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const emit = (event: { type: string; [key: string]: unknown }) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        emit({ type: 'response.output_text.delta', delta: hasPrompt ? receipt : 'connection ok' })
        emit({ type: 'response.completed', response: { model, status: 'completed', output: [], usage: { input_tokens: 4, output_tokens: 6 } } })
        response.end()
        return
      }
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Invalid fixture provider request' } }))
    })
  })
  let app: ElectronApplication | undefined
  const launch = async (profileRoot = fixture, backend: 'file' | 'sqlite' = 'file'): Promise<Page> => {
    app = await launchBackgroundDesktop(root, entry, join(profileRoot, 'profile'), isolatedEnv(profileRoot, backend))
    const page = await app.firstWindow()
    await expect.poll(async () => page.evaluate(async () => {
      const snapshot = await window.aether?.engine.getSnapshot()
      return snapshot && { mode: snapshot.mode, phase: snapshot.phase, owned: !!snapshot.pid && !snapshot.adopted, issue: snapshot.error }
    }), { timeout: 90_000 }).toMatchObject({ mode: 'embedded', phase: 'ready', owned: true, issue: null })
    return page
  }
  try {
    await new Promise<void>((done, fail) => upstream.once('error', fail).listen(0, '127.0.0.1', done))
    const address = upstream.address()
    if (!address || typeof address === 'string') throw new Error('Fixture gateway did not listen')
    const baseUrl = `http://127.0.0.1:${address.port}`, config = join(fixture, 'config.toml')
    await initializeProfile(fixture)
    writeFileSync(config, configText(baseUrl, token))
    let page = await launch(), settings = await settingsPage(page)
    const preview = () => page.getByRole('dialog', { name: '导入网关', exact: true })
    const trust = () => preview().getByRole('checkbox', { name: `允许 ${gatewayName} 使用明文内网连接` })
    const submit = () => preview().getByRole('button', { name: '导入所选模型' })
    const choose = async () => {
      const chooser = await filePicker(page, settings.getByRole('button', { name: '导入网关', exact: true }))
      await expect(preview()).toHaveCount(0)
      return chooser
    }
    await test.step('空配置首次进入设置和添加表单，不会预填任何供应商或模型', async () => {
      await expect(settings.getByText('尚未配置模型，请先添加模型。', { exact: true })).toBeVisible()
      await settings.getByRole('button', { name: '添加模型', exact: true }).click()
      const form = page.getByRole('dialog', { name: '添加模型', exact: true })
      await expect(form.getByRole('button', { name: /^(服务商|供应商)$/ })).toContainText(/选择(服务商|供应商)/)
      await expect(form.getByRole('textbox', { name: '模型 ID', exact: true })).toHaveValue('')
      await expect(form.getByRole('textbox', { name: '接口地址', exact: true })).toHaveValue('')
      await expect(form.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
      await form.screenshot({ path: info.outputPath('unconfigured-model.png') })
      await form.getByRole('button', { name: '取消', exact: true }).click()
    })
    await test.step('非内网地址即使勾选也不能导入，反馈说明地址原因并保留勾选', async () => {
      const file = { name: 'config.toml', mimeType: 'application/toml', buffer: Buffer.from(configText('http://203.0.113.10', token)) }
      await (await choose()).setFiles(file)
      await trust().check(); await submit().click()
      const rejection = preview().getByRole('alert')
      await expect(rejection).toContainText('内网地址')
      await expect(rejection).not.toContainText(/勾选|allowInsecureHttp/)
      await expect(trust()).toBeChecked()
      expect(await gatewayModels(page)).toEqual([])
      await preview().getByRole('button', { name: '取消', exact: true }).click()
    })
    await test.step('取消系统选择不打开预览或保存；选中文件后才能看到预览', async () => {
      await (await choose()).setFiles([])
      await expect(preview()).toHaveCount(0)
      expect(await gatewayModels(page)).toEqual([])
      await (await choose()).setFiles(config)
      await expect(preview()).toContainText(baseUrl)
      await expect(preview().locator('input[type=file]')).toHaveCount(0)
      expect((await preview().innerText()).includes(token), 'preview must not reveal the credential').toBe(false)
    })
    await test.step('授权属于当前选择；取消重新选择保留草稿，重选同一文件要求重新确认', async () => {
      await expect(trust()).not.toBeChecked()
      await expect(submit()).toBeDisabled()
      expect(await gatewayModels(page)).toEqual([])
      await trust().check()
      await expect(submit()).toBeEnabled()
      await (await filePicker(page, preview().getByRole('button', { name: '重新选择' }))).setFiles([])
      await expect(trust()).toBeChecked()
      await (await filePicker(page, preview().getByRole('button', { name: '重新选择' }))).setFiles(config)
      await expect(trust()).not.toBeChecked()
      await expect(submit()).toBeDisabled()
      expect(await gatewayModels(page)).toEqual([])
    })
    let saved: SavedModel[] = []
    await test.step('实际保存并以导入的凭据请求受控的本机上游', async () => {
      await trust().check()
      await preview().screenshot({ path: info.outputPath('gateway-preview.png') })
      await submit().click()
      await expect(preview()).toHaveCount(0)
      await expect(settings.getByRole('status').filter({ hasText: '已导入 1 个新模型。' })).toBeVisible()
      saved = await gatewayModels(page)
      expect(JSON.stringify(saved).includes(token), 'the model list must not reveal the credential').toBe(false)
      expect(saved).toEqual([expect.objectContaining({ modelId, baseUrl, id: expect.any(String), gatewayId: expect.any(String), gatewayKey: 'codex-custom', provider: 'gateway:codex-custom' })])
      const stored = JSON.parse(readFileSync(join(fixture, 'global', 'model-gateways.json'), 'utf8')) as { secrets: { values: Record<string, string> } }
      const [credential] = Object.values(stored.secrets.values)
      expect(JSON.parse(credential).apiKey === token, 'the local store must keep the original key').toBe(true)
      expect(calls).toHaveLength(0)
      await settings.getByRole('button', { name: `测试网关模型 ${modelId}` }).click()
      const connected = settings.getByRole('status').filter({ hasText: '连接正常' })
      await expect(connected).toBeVisible()
      await expect(settings.getByRole('alert').filter({ hasText: '连接正常' })).toHaveCount(0)
      await settings.screenshot({ path: info.outputPath('gateway-imported.png') })
      expect(calls).toEqual([{ url: '/responses', method: 'POST', model: modelId, stream: true, authenticated: true }])
    })
    await test.step('完全重启后无需重导即可连接，再次导入也不会重复建模', async () => {
      const firstInstance = await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
      await app!.close(); app = undefined
      page = await launch(); settings = await settingsPage(page)
      const nextInstance = await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
      expect(nextInstance).not.toBe(firstInstance)
      expect(await gatewayModels(page)).toEqual(saved)
      await settings.getByRole('button', { name: `测试网关模型 ${modelId}` }).click()
      await expect(settings.getByRole('status').filter({ hasText: '连接正常' })).toBeVisible()
      expect(calls).toHaveLength(2)
      expect(calls[1]).toMatchObject({ authenticated: true, model: modelId })

      await (await choose()).setFiles(config)
      await expect(trust()).not.toBeChecked(); await trust().check(); await submit().click()
      await expect(preview()).toHaveCount(0)
      await expect(settings.getByRole('status').filter({ hasText: '已确认 1 个已有模型。' })).toBeVisible()
      await expect(settings.getByRole('button', { name: `测试网关模型 ${modelId}` })).toHaveCount(1)
      await settings.screenshot({ path: info.outputPath('gateway-reimported.png') })
      expect(await gatewayModels(page)).toEqual(saved)
      expect(calls).toHaveLength(2)
    })
    await test.step('上游回显密钥也不会出现在连接错误或可读取的配置中', async () => {
      rejectNextProbe = true
      await settings.getByRole('button', { name: `测试网关模型 ${modelId}` }).click()
      const rejection = settings.getByRole('alert').filter({ hasText: '连接失败' })
      await expect(rejection).toContainText('Fixture rejected [redacted]')
      expect((await rejection.innerText()).includes(token), 'connection feedback must not reveal the credential').toBe(false)
      expect(calls).toHaveLength(3)
      expect(calls[2]).toMatchObject({ authenticated: true, model: modelId })
      const snapshots = await page.evaluate(async () => {
        const expectedEngine = await window.aether.engine.getSnapshot()
        return Promise.all(['/config', '/config/file'].map(path => window.aether.engine.request({ method: 'GET', path, expectedEngine })))
      })
      expect(snapshots.map(result => result.ok)).toEqual([true, true])
      expect(JSON.stringify(snapshots).includes(token), 'configuration reads must not reveal the credential').toBe(false)
    })
    await test.step('重启后在 Work 新会话选中导入模型，真实流式回执完成且引擎记录同一模型', async () => {
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      const work = page.locator('.work-view'), picker = work.getByRole('button', { name: '使用的模型', exact: true })
      await picker.click()
      await page.getByRole('menuitem', { name: `${modelId} gateway:codex-custom`, exact: true }).click()
      await expect(picker).toContainText(modelId)
      await work.getByRole('textbox', { name: '任务目标', exact: true }).fill(prompt)
      await work.getByRole('button', { name: '开始任务', exact: true }).click()
      await expect(work.getByRole('article', { name: 'AI 回复' }).last()).toContainText(receipt, { timeout: 45_000 })
      expect(confirmedWorkTurns).toBe(1)
      const sessionId = await work.locator('.work-sidebar__task-row[data-selected=true]').getAttribute('data-task-id')
      if (!sessionId) throw new Error('Work did not select the new conversation')
      await expect.poll(() => page.evaluate(async session => {
        const result = await window.aether.engine.request<{ run?: { status: string; modelId?: string; actualModelId?: string } }>({
          method: 'GET', path: `/chat/snapshot?sessionId=${encodeURIComponent(session)}`, expectedEngine: await window.aether.engine.getSnapshot() })
        if (!result.ok) throw new Error(`Cannot verify Work result: ${result.code}`)
        return result.data?.run
      }, sessionId), { timeout: 45_000 }).toMatchObject({ status: 'succeeded', modelId: saved[0].id, actualModelId: modelId })
      await work.getByRole('article', { name: 'AI 回复' }).last().screenshot({ path: info.outputPath('work-gateway-reply.png') })
      await work.screenshot({ path: info.outputPath('work-session.png') })
    })
    await test.step('Work 恢复失效的会话模型时不勾选有效默认，手动选择后才更改', async () => {
      const work = page.locator('.work-view'), picker = work.getByRole('button', { name: '使用的模型', exact: true })
      const taskId = await work.locator('.work-sidebar__task-row[data-selected=true]').getAttribute('data-task-id')
      if (!taskId) throw new Error('No active Work session to restore')
      const source = engineStorageKey(await page.evaluate(() => window.aether.engine.getSnapshot()))
      const choiceKey = sessionStorageKey('aether:sessionModelSelections', source), stateKey = sessionStorageKey('aether.work.state.v1', source)
      const stale = 'removed-session-model', valid = saved[0].id
      // Seed a previously saved, unsent choice in this isolated profile. From reload onward all changes use the real UI.
      const previousRun = await page.evaluate(async ({ taskId, choiceKey, stale, valid }) => {
        const snapshot = await window.aether.engine.request<{ run?: { runId: string } }>({ method: 'GET',
          path: `/chat/snapshot?sessionId=${encodeURIComponent(taskId)}`, expectedEngine: await window.aether.engine.getSnapshot() })
        if (!snapshot.ok || !snapshot.data?.run?.runId) throw new Error('The test session needs its completed run')
        await window.aether.settings.update({ lastModelId: valid })
        const choices = JSON.parse(localStorage.getItem(choiceKey) ?? '{}')
        choices[taskId] = { modelId: stale, anchorRunId: snapshot.data.run.runId }
        localStorage.setItem(choiceKey, JSON.stringify(choices))
        return snapshot.data.run.runId
      }, { taskId, choiceKey, stale, valid })
      await page.reload()
      await expect(work.getByRole('article', { name: 'AI 回复' }).last()).toContainText(receipt)
      await expect(picker).toBeEnabled()
      await expect(picker.locator('.select__value')).toHaveText('模型未配置')
      await expect(picker).toHaveAttribute('title', '当前会话引用的模型不可用，请选择已配置模型')
      const remembered = () => page.evaluate(({ stateKey, taskId }) => {
        const state = JSON.parse(localStorage.getItem(stateKey) ?? '{}') as { tasks?: { id: string; modelId: string }[] }
        return state.tasks?.find(task => task.id === taskId)?.modelId
      }, { stateKey, taskId })
      await expect.poll(remembered).toBe(stale)
      const preserved = '这段草稿必须保留，不得交给其它模型。', input = work.getByRole('textbox', { name: '继续对话', exact: true })
      const beforeSend = calls.length
      await input.fill(preserved)
      await work.getByRole('button', { name: '发送', exact: true }).click()
      await expect(work.getByText('当前模型不可用。请在输入框旁重新选择模型，草稿已保留。', { exact: true })).toBeVisible()
      await expect(input).toHaveText(preserved)
      expect(calls).toHaveLength(beforeSend)
      await picker.click()
      const menu = page.getByRole('menu', { name: '使用的模型', exact: true })
      const available = menu.getByRole('menuitem', { name: `${modelId} gateway:codex-custom`, exact: true })
      await expect(available).toBeVisible()
      await expect(menu.locator('[aria-current="true"]')).toHaveCount(0)
      await available.click()
      await expect(picker.locator('.select__value')).toHaveText(modelId)
      await expect.poll(remembered).toBe(valid)
      await picker.click()
      await expect(available).toHaveAttribute('aria-current', 'true')
      await page.keyboard.press('Escape')
      const afterReselect = await page.evaluate(async id => {
        const state = await window.aether.engine.request<{ run?: { runId: string } }>({ method: 'GET', path: `/chat/snapshot?sessionId=${encodeURIComponent(id)}`, expectedEngine: await window.aether.engine.getSnapshot() })
        if (!state.ok) throw new Error('Could not verify the restored conversation')
        return state.data?.run?.runId
      }, taskId)
      expect(afterReselect).toBe(previousRun)
      expect(calls).toHaveLength(beforeSend)
      expect(confirmedWorkTurns).toBe(1)
    })
    if (privateOrigin) await test.step('可选现场验证：内网域名首次导入、完全重启、再次导入与 SQLite 回读', async () => {
      await app!.close(); app = undefined
      const field = join(fixture, 'private-site'), fieldConfig = join(field, 'config.toml')
      await initializeProfile(field)
      writeFileSync(fieldConfig, configText(privateOrigin, randomBytes(24).toString('hex')))
      page = await launch(field, 'sqlite'); settings = await settingsPage(page)
      expect(await gatewayModels(page)).toEqual([])
      const firstInstance = await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
      expect(firstInstance).toBeTruthy()
      let first: SavedModel | undefined
      for (const status of ['已导入 1 个新模型', '已确认 1 个已有模型。']) {
        if (first) {
          await app!.close(); app = undefined
          page = await launch(field, 'sqlite'); settings = await settingsPage(page)
          const restarted = await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
          expect(restarted).not.toBe(firstInstance)
          expect(await gatewayModels(page)).toEqual([first])
        }
        await (await choose()).setFiles(fieldConfig)
        await expect(trust()).not.toBeChecked(); await expect(submit()).toBeDisabled()
        await trust().check()
        if (!first) await preview().screenshot({ path: info.outputPath('private-gateway-preview.png') })
        await submit().click(); await expect(preview()).toHaveCount(0)
        await expect(settings.getByRole('status').filter({ hasText: status })).toBeVisible()
        if (first) await settings.screenshot({ path: info.outputPath('private-gateway-reimported.png') })
        const rows = await gatewayModels(page)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ modelId, gatewayKey: 'codex-custom', provider: 'gateway:codex-custom' })
        expect(rows[0].baseUrl === privateOrigin, 'saved origin must match the selected host').toBe(true)
        if (first) expect([rows[0].id, rows[0].gatewayId]).toEqual([first.id, first.gatewayId])
        first = rows[0]
      }
      // This second profile has never opened a Work session or tested a provider connection.
      await app!.close(); app = undefined
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(associatedDb(field), { readOnly: true })
      try {
        expect(db.prepare('SELECT base_url, allow_insecure_http FROM model_gateways').all()).toEqual([{ base_url: privateOrigin, allow_insecure_http: 1 }])
        expect(db.prepare('SELECT model_id FROM model_gateway_models').all().map(row => row.model_id)).toEqual([modelId])
      } finally { db.close() }
      writeFileSync(info.outputPath('private-import-check.json'), JSON.stringify({
        steps: ['首次导入', '完整重启', '回读原有网关与模型', '再次导入', 'SQLite 只读核对单网关、单模型与 HTTP 许可'],
        origin: privateOrigin, model: modelId, testedProviderConnection: false, readBack: true, singleModelAfterReimport: true
      }, null, 2))
    })
  } finally {
    try { await app?.close() } finally {
      upstream.closeAllConnections()
      if (upstream.listening) await new Promise<void>(done => upstream.close(() => done()))
      if (lstatSync(fixture).isSymbolicLink() || dirname(realpathSync(fixture)) !== realpathSync(runs) || !basename(fixture).startsWith('run-')) throw new Error('Unexpected fixture location; refusing cleanup')
      rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
    }
  }
})

/** Mirror the three ordinary configurations and one gateway in both supported stores. Only
 * a single synthetic secret becomes unreadable; no developer configuration or key is opened. */
for (const backend of ['file', 'sqlite'] as const) test(`${backend}：一个旧模型密钥失效时，已导入网关仍可刷新、重导并完成 Work 会话，旧模型可原位修复`, async ({}, info) => {
  test.setTimeout(200_000)
  if (!existsSync(entry) || !existsSync(engine) || existsSync(join(dirname(engine), '.env'))) throw new Error('Use fresh desktop and paired engine builds without a private .env in the engine build directory.')
  mkdirSync(runs, { recursive: true })
  const fixture = mkdtempSync(join(runs, `run-mixed-${backend}-`)), legacyName = '历史普通模型', legacyModel = 'legacy-catalog-test'
  const gatewayToken = randomBytes(32).toString('hex'), repairedToken = randomBytes(32).toString('hex')
  const prompt = `验收混合模型目录 ${randomBytes(6).toString('hex')}`, receipt = '这轮由已导入的网关完成。'
  const requests: ('gateway' | 'repaired' | 'unexpected')[] = []
  const provider = createServer((req, res) => { void (async () => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}') as { model?: string; stream?: boolean; input?: unknown }
    if (req.method === 'POST' && req.url === '/responses' && req.headers.authorization === `Bearer ${gatewayToken}` && req.headers['x-test-scope'] === 'loopback' && body.stream && body.model === modelId && JSON.stringify(body.input ?? '').includes(prompt)) {
      requests.push('gateway'); res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const emit = (event: { type: string; [key: string]: unknown }) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      emit({ type: 'response.output_text.delta', delta: receipt }); emit({ type: 'response.completed', response: { model: modelId, status: 'completed', output: [], usage: { input_tokens: 4, output_tokens: 6 } } }); res.end(); return
    }
    if (req.method === 'POST' && req.url === '/responses' && req.headers.authorization === `Bearer ${gatewayToken}` && req.headers['x-test-scope'] === 'loopback' && !body.stream && body.model === modelId) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'fixture-utility', model: modelId, status: 'completed',
        output_text: 'Synthetic task title', output: [], usage: { input_tokens: 1, output_tokens: 1 },
      })); return
    }
    if (req.method === 'POST' && req.url === '/legacy/v1/chat/completions' && req.headers.authorization === `Bearer ${repairedToken}` && body.model === legacyModel && body.stream) {
      requests.push('repaired'); res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        `data: ${JSON.stringify({ id: 'repair-test', model: legacyModel, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n` +
        `data: ${JSON.stringify({ id: 'repair-test', model: legacyModel, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`); return
    }
    requests.push('unexpected'); res.writeHead(400).end()
  })().catch(() => { requests.push('unexpected'); if (!res.headersSent) res.writeHead(500); res.end() }) })
  let app: ElectronApplication | undefined
  const launch = async () => {
    app = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), isolatedEnv(fixture, backend))
    const p = await app.firstWindow()
    await expect.poll(() => p.evaluate(async () => { const e = await window.aether?.engine.getSnapshot(); return e && { phase: e.phase, mode: e.mode, owned: !!e.pid && !e.adopted } }), { timeout: 90_000 }).toEqual({ phase: 'ready', mode: 'embedded', owned: true })
    return p
  }
  try {
    await initializeProfile(fixture)
    await new Promise<void>((done, fail) => provider.once('error', fail).listen(0, '127.0.0.1', done))
    const address = provider.address(); if (!address || typeof address === 'string') throw new Error('No local fixture port')
    const origin = `http://127.0.0.1:${address.port}`, config = join(fixture, 'config.toml')
    writeFileSync(config, configText(origin, gatewayToken)); let page = await launch()
    const createOrdinary = (model: string, name: string) => page.evaluate(async ({ model, name, base, key }) => {
      const response = await window.aether.engine.request<{ id: string }>({ method: 'POST', path: '/models', expectedEngine: await window.aether.engine.getSnapshot(), body: { modelId: model, displayName: name, provider: 'openai', apiFormat: 'openai', baseUrl: `${base}/legacy/v1`, apiKey: key } })
      if (!response.ok || !response.data?.id) throw new Error(`Could not initialize test model (${response.code})`)
      return response.data.id
    }, { model, name, base: origin, key: randomBytes(24).toString('hex') })
    const legacyId = await createOrdinary(legacyModel, legacyName)
    const controls = [{ model: 'healthy-catalog-a', name: '可用普通模型 A' }, { model: 'healthy-catalog-b', name: '可用普通模型 B' }]
    const controlRecords: { id: string; model: string; repair: boolean }[] = []
    for (const control of controls) controlRecords.push({ id: await createOrdinary(control.model, control.name), model: control.model, repair: false })
    await page.evaluate(model => window.aether.settings.update({ lastModelId: model }).then(() => undefined), legacyModel)
    let settings = await settingsPage(page)
    const importConfig = async (notice: string) => {
      await (await filePicker(page, settings.getByRole('button', { name: '导入网关', exact: true }))).setFiles(config)
      const preview = page.getByRole('dialog', { name: '导入网关', exact: true })
      const trust = preview.getByRole('checkbox', { name: `允许 ${gatewayName} 使用明文内网连接` })
      await expect(trust).not.toBeChecked(); await trust.check(); await preview.getByRole('button', { name: '导入所选模型' }).click()
      await expect(preview).toHaveCount(0); await expect(settings.getByRole('status').filter({ hasText: notice })).toBeVisible()
    }
    const legacyRow = () => settings.getByRole('group', { name: `模型 ${legacyName}`, exact: true })
    const gatewayRow = () => settings.getByRole('button', { name: `测试网关模型 ${modelId}`, exact: true })
    const picker = () => page.locator('.work-view').getByRole('button', { name: '使用的模型', exact: true })
    const menu = () => page.getByRole('menu', { name: '使用的模型', exact: true })
    const gatewayOption = () => menu().getByRole('menuitem', { name: `${modelId} gateway:codex-custom`, exact: true })
    const legacyOption = () => menu().getByRole('menuitem', { name: new RegExp(`^${legacyName}`) })
    // Project the health/identity fields in the renderer; assertion output must not contain even key hints.
    const catalog = () => page.evaluate(async () => {
      const result = await window.aether.engine.request<{ id: string; modelId: string; credentialStatus?: string }[]>({ method: 'GET', path: '/models', expectedEngine: await window.aether.engine.getSnapshot() })
      if (!result.ok || !Array.isArray(result.data)) throw new Error(`Cannot read mixed model catalog (${result.code})`)
      return result.data.map(row => ({ id: row.id, model: row.modelId, repair: row.credentialStatus === 'unavailable' }))
    })
    await importConfig('已导入 1 个新模型'); const initialGateway = (await gatewayModels(page))[0]
    expect(initialGateway?.modelId).toBe(modelId)
    const firstInstance = await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
    await app!.close(); app = undefined
    await test.step('只替换隔离存储中一个普通模型的密文，另两个模型和网关不变', async () => {
      const { createCipheriv } = await import('node:crypto'), { readFileSync } = await import('node:fs')
      const fixtureReal = realpathSync(fixture)
      if (dirname(fixtureReal) !== realpathSync(runs) || !basename(fixtureReal).startsWith(`run-mixed-${backend}-`)) throw new Error('Refusing to access a non-fixture model store')
      const fixtureFile = (...parts: string[]) => {
        const path = join(fixtureReal, 'global', ...parts)
        if (realpathSync(path) !== path || lstatSync(path).isSymbolicLink()) throw new Error('Refusing to access a redirected fixture file')
        return path
      }
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', randomBytes(32), iv)
      const encoded = Buffer.concat([cipher.update(randomBytes(24)), cipher.final()]); const oldSecret = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encoded.toString('hex')}`
      if (backend === 'file') {
        const metadata = JSON.parse(readFileSync(fixtureFile('models.json'), 'utf8')) as { models: { id: string; modelId: string; secretRef?: string; deletedAt?: number }[] }
        const active = metadata.models.filter(row => !row.deletedAt)
        expect(active).toHaveLength(3)
        const secretRef = active.find(row => row.id === legacyId && row.modelId === legacyModel)?.secretRef
        if (!secretRef || active.filter(row => row.secretRef === secretRef).length !== 1) throw new Error('The target must have its own fixture secret reference')
        const secretFile = fixtureFile('secrets', 'models.json'), gatewayFile = fixtureFile('model-gateways.json')
        const gatewayBefore = readFileSync(gatewayFile)
        const doc = JSON.parse(readFileSync(secretFile, 'utf8')) as { version: number; values: Record<string, string> }
        if (!Object.hasOwn(doc.values, secretRef) || !doc.values[secretRef]) throw new Error('The selected model must have an existing fixture credential')
        const untouched = Object.entries(doc.values).filter(([ref]) => ref !== secretRef)
        doc.values[secretRef] = oldSecret
        writeFileSync(secretFile, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 })
        const after = JSON.parse(readFileSync(secretFile, 'utf8')) as typeof doc
        expect(untouched.length).toBe(2); expect(untouched.every(([ref, value]) => after.values[ref] === value)).toBe(true)
        expect(readFileSync(gatewayFile).equals(gatewayBefore)).toBe(true)
      } else {
        const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(fixtureFile('state', 'associations.db'))
        try {
          expect(db.prepare('SELECT COUNT(*) AS n FROM models WHERE deleted_at IS NULL').get()?.n).toBe(3)
          expect(db.prepare('UPDATE models SET api_key = ? WHERE id = ? AND model_id = ?').run(oldSecret, legacyId, legacyModel).changes).toBe(1)
          expect(db.prepare('SELECT COUNT(*) AS n FROM model_gateway_models').get()?.n).toBe(1)
        } finally { db.close() }
      }
    })
    page = await launch()
    expect(await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)).not.toBe(firstInstance)
    await test.step('冷启动先打开 Work 与设置：网关立即可见，旧记录仅在设置中可修复', async () => {
      await picker().click(); await expect(gatewayOption()).toBeVisible(); await expect(legacyOption()).toHaveCount(0)
      await expect(gatewayOption()).not.toHaveAttribute('aria-current', 'true')
      for (const control of controls) await expect(menu().getByRole('menuitem', { name: new RegExp('^' + control.name) })).toBeVisible()
      await menu().screenshot({ path: info.outputPath(`mixed-${backend}-work-models.png`) })
      await expect(menu().getByText(/还没有配置模型|模型列表未能读取/)).toHaveCount(0)
      await page.keyboard.press('Escape'); await expect(menu()).toBeHidden()
      settings = await settingsPage(page); await expect(gatewayRow()).toBeVisible(); await expect(legacyRow()).toContainText('密钥需更新')
      await expect(legacyRow().getByRole('button', { name: '更新密钥', exact: true })).toBeVisible()
      await expect(settings.getByText('尚未配置模型，请先添加模型。', { exact: true })).toHaveCount(0)
      const before = await catalog(); expect(before).toHaveLength(4)
      expect(before).toEqual(expect.arrayContaining([{ id: legacyId, model: legacyModel, repair: true }, { id: initialGateway.id, model: modelId, repair: false }, ...controlRecords]))
      await settings.screenshot({ path: info.outputPath(`mixed-${backend}-model-settings.png`), mask: [settings.locator('.sg__row-desc').filter({ hasText: / · key / })] })
      await settings.getByRole('button', { name: '刷新', exact: true }).click(); await expect(settings.getByRole('button', { name: '刷新', exact: true })).toBeEnabled()
      await expect(legacyRow()).toContainText('密钥需更新'); await expect(gatewayRow()).toBeVisible()
      await importConfig('已确认 1 个已有模型。'); expect(await gatewayModels(page)).toEqual([initialGateway]); expect(await catalog()).toEqual(before)
      expect(requests).toEqual([])
    })
    await test.step('重导后，显式选中网关并核对上游、会话回执与保存的模型身份', async () => {
      await settings.getByRole('button', { name: '关闭', exact: true }).click(); await picker().click()
      await expect(gatewayOption()).toBeVisible(); await expect(legacyOption()).toHaveCount(0); await gatewayOption().click()
      const work = page.locator('.work-view'); await expect(picker()).toContainText(modelId)
      await work.getByRole('textbox', { name: '任务目标', exact: true }).fill(prompt)
      await work.getByRole('button', { name: '开始任务', exact: true }).click()
      await expect(work.getByRole('article', { name: 'AI 回复' }).last()).toContainText(receipt, { timeout: 45_000 })
      const session = await work.locator('.work-sidebar__task-row[data-selected=true]').getAttribute('data-task-id'); if (!session) throw new Error('No actual Work conversation')
      await expect.poll(() => page.evaluate(async id => {
        const r = await window.aether.engine.request<{ run?: { modelId: string; actualModelId: string; status: string } }>({ method: 'GET', path: `/chat/snapshot?sessionId=${encodeURIComponent(id)}`, expectedEngine: await window.aether.engine.getSnapshot() })
        return r.data?.run && { stored: r.data.run.modelId, actual: r.data.run.actualModelId, status: r.data.run.status }
      }, session)).toEqual({ stored: initialGateway.id, actual: modelId, status: 'succeeded' })
      expect(requests).toEqual(['gateway'])
      await work.getByRole('article', { name: 'AI 回复' }).last().screenshot({ path: info.outputPath(`mixed-${backend}-work-reply.png`) })
    })
    await test.step('设置里更新旧模型密钥，原 ID 恢复，使用新凭据通过真实连接测试', async () => {
      settings = await settingsPage(page); await legacyRow().getByRole('button', { name: '更新密钥', exact: true }).click()
      const form = page.getByRole('dialog', { name: '编辑模型', exact: true }), key = form.getByLabel('API Key', { exact: true }), save = form.getByRole('button', { name: '保存', exact: true })
      await expect(save).toBeDisabled(); await key.fill(repairedToken); await save.click(); await expect(form).toHaveCount(0)
      await expect(legacyRow().getByRole('button', { name: '编辑', exact: true })).toBeVisible(); await expect(legacyRow()).not.toContainText('密钥需更新')
      const current = await catalog(); expect(current).toHaveLength(4); expect(current).toEqual(expect.arrayContaining([{ id: legacyId, model: legacyModel, repair: false }, ...controlRecords]))
      const success = await page.evaluate(async id => {
        const r = await window.aether.engine.request<{ success: boolean }>({ method: 'POST', path: `/models/${encodeURIComponent(id)}/test`, body: {}, expectedEngine: await window.aether.engine.getSnapshot() }); return r.ok && r.data?.success
      }, legacyId)
      expect(success).toBe(true); expect(requests).toEqual(['gateway', 'repaired'])
      await settings.getByRole('button', { name: '关闭', exact: true }).click(); await picker().click()
      await expect(legacyOption()).toBeVisible(); await expect(gatewayOption()).toHaveAttribute('aria-current', 'true')
    })
  } finally {
    try { await app?.close() } finally {
      provider.closeAllConnections(); if (provider.listening) await new Promise<void>(done => provider.close(() => done()))
      if (lstatSync(fixture).isSymbolicLink() || dirname(realpathSync(fixture)) !== realpathSync(runs) || !basename(fixture).startsWith(`run-mixed-${backend}-`)) throw new Error('Unexpected fixture location; refusing cleanup')
      rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
    }
  }
})
