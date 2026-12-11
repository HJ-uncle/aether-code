/** Real Electron -> remote engine -> HTTPS Responses gateway. Only the upstream
 * replies and disposable credentials are synthetic. Covers selective file import,
 * stored-credential testing, streamed text, a real read_file tool round trip,
 * exact model selection across restart, legacy editing and safe remote forwarding.
 * Build both repositories first; never reads user configuration or real providers. */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { createServer as createHttpsServer } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp/model-gateway-real-engine')
const engineEntry = resolve(process.env.AETHER_E2E_ENGINE_ENTRY || join(root, '../ai-agent-engine/dist/main.js'))
const appEntry = process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js')
const engineRequire = createRequire(pathToFileURL(join(dirname(engineEntry), 'package.json')))
const forge = engineRequire('node-forge') as {
  pki: {
    rsa: { generateKeyPair(bits: number): { privateKey: unknown; publicKey: unknown } }
    createCertificate(): {
      publicKey: unknown; serialNumber: string; validity: { notBefore: Date; notAfter: Date }
      setSubject(attributes: Array<{ name: string; value: string }>): void
      setIssuer(attributes: Array<{ name: string; value: string }>): void
      setExtensions(extensions: unknown[]): void
      sign(key: unknown): void
    }
    certificateToPem(certificate: unknown): string
    privateKeyToPem(key: unknown): string
  }
}
const token = randomBytes(32).toString('hex'), encryptionKey = randomBytes(32).toString('hex')
const upstreamKey = 'synthetic-gateway-credential', modelId = 'synthetic-responses-model', geminiModelId = 'gemini-4-neon'
let fixture = '', workspace = '', profile = '', origin = '', upstreamOrigin = '', sessionId = '', engineLog = ''
let port = 0, runner: ChildProcess | undefined, runnerClosed: Promise<unknown> | undefined, runnerStartedAt = 0
let app: ElectronApplication | undefined, page: Page, modelRef = '', turn = 0, verified = false
const requests: Array<{ model?: string; input?: unknown[]; stream: boolean }> = []
const geminiRequests: Array<{ messages?: Array<{role?: string; tool_call_id?: string; content?: string; tool_calls?: Array<{id: string; extra_content?: {google?: {thought_signature?: string}}}>}> }> = []
let holdNextStream: Promise<void> | undefined, releaseNextStream = () => {}
const providerErrors: string[] = [], rendererErrors: string[] = []
const work = () => page.locator('.work-view')
const settingsForManual = () => page.getByRole('dialog', { name: '设置', exact: true })
const headers = () => ({ 'content-type': 'application/json', 'x-aether-instance-token': token,
  'x-aether-tool-profile': 'general', 'x-aether-subagent-protocol': '2', 'x-aether-run-lifetime': 'durable' })
function cleanEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ||
    /API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ENCRYPTION|ELECTRON_|NODE_OPTIONS|^AETHER_|^DATA_DIR$|^MEMORY_|^HISTORY_|^WORKSPACE_|^SKILLS_|^MCP_|^LLM_|^AUTH_|^OSM_|^QA_|^LOG_|^OPENAI_|^ANTHROPIC_|^DEEPSEEK_|^DEFAULT_SECURITY_MODE$|^ENABLE_LONG_TERM_MEMORY$|^MAX_ITERATIONS$/i.test(key) ? [] : [[key, value]]))
}
async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: headers(), signal: AbortSignal.timeout(30000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const value = await response.json() as { code: number; message?: string; data: T }
  if (!response.ok || value.code !== 200) throw new Error(`${method} ${path}: HTTP ${response.status} ${value.code} ${value.message}`)
  return value.data
}
function upstreamText(input: unknown): string {
  if (typeof input === 'string') return input
  if (Array.isArray(input)) return input.map(upstreamText).join('\n')
  if (input && typeof input === 'object') {
    const value = input as Record<string, unknown>
    return [upstreamText(value.content), upstreamText(value.text), upstreamText(value.output)].filter(Boolean).join('\n')
  }
  return ''
}
function certificate(): { cert: string; key: string } {
  const pair = forge.pki.rsa.generateKeyPair(2048), certificate = forge.pki.createCertificate()
  certificate.publicKey = pair.publicKey
  certificate.serialNumber = '01'
  certificate.validity.notBefore = new Date(Date.now() - 60000)
  certificate.validity.notAfter = new Date(Date.now() + 86400000)
  const attributes = [{ name: 'commonName', value: 'localhost' }]
  certificate.setSubject(attributes); certificate.setIssuer(attributes)
  certificate.setExtensions([{ name: 'basicConstraints', cA: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 2, value: 'aigw.test' }, { type: 7, ip: '127.0.0.1' }] }])
  certificate.sign(pair.privateKey)
  return { cert: forge.pki.certificateToPem(certificate), key: forge.pki.privateKeyToPem(pair.privateKey) }
}
const tls = certificate()
const upstream = createHttpsServer(tls, (request, response) => { void (async () => {
  if (request.method !== 'POST' || !['/tenant/v1/responses', '/tenant/v1/chat/completions'].includes(request.url ?? '')) throw new Error('Unexpected model route')
  if (request.headers.authorization !== `Bearer ${upstreamKey}`) throw new Error('Stored credential was not used')
  let raw = ''; for await (const bytes of request) { raw += bytes.toString(); if (raw.length > 1_000_000) throw new Error('Fixture request too large') }
  if (request.url === '/tenant/v1/chat/completions') {
    const body = JSON.parse(raw) as {model?: string; stream?: boolean; messages?: Array<{role?: string; tool_call_id?: string; content?: string}>}
    if (body.model !== geminiModelId) {
      expect(body.model).toBe('legacy-manual-model')
      expect(body.stream).toBe(true)
      response.writeHead(200, {'content-type': 'text/event-stream'}).end(
        `data: ${JSON.stringify({model: body.model, choices: [{delta: {content: 'legacy test'}, finish_reason: null}]})}\n\n` +
        `data: ${JSON.stringify({model: body.model, choices: [{delta: {}, finish_reason: 'stop'}], usage: {prompt_tokens: 3, completion_tokens: 1}})}\n\ndata: [DONE]\n\n`)
      return
    }
    if (!body.stream) {
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
        model: body.model, choices: [{message: {role: 'assistant', content: 'Synthetic task title'}, finish_reason: 'stop'}],
        usage: {prompt_tokens: 3, completion_tokens: 1},
      }))
      return
    }
    geminiRequests.push(body)
    response.writeHead(200, {'content-type': 'text/event-stream'})
    const emit = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`)
    const hasResult = body.messages?.some(message => message.role === 'tool' && message.tool_call_id === 'gemini-call' && message.content?.includes('SYNTHETIC_FILE_CONTENT'))
    if (hasResult) {
      emit({choices: [{index: 0, delta: {content: 'SYNTHETIC_RESPONSE_2'}, finish_reason: 'stop'}]})
    } else {
      emit({choices: [{index: 0, delta: {tool_calls: [{index: 0, id: 'gemini-call', type: 'function', function: {name: 'read_file', arguments: '{"path":'}}]}, finish_reason: null}]})
      emit({choices: [{index: 0, delta: {tool_calls: [{index: 0, function: {arguments: '"evidence.txt"}'}, extra_content: {google: {thought_signature: 'SYNTHETIC_GEMINI_SIGNATURE'}}}]}, finish_reason: null}]})
      emit({choices: [{index: 0, delta: {}, finish_reason: 'tool_calls'}]})
    }
    response.end('data: [DONE]\n\n')
    return
  }
  const body = JSON.parse(raw) as { model?: string; stream?: boolean; input?: unknown[] }
  if (body.model === modelId && request.headers['x-fixture-team'] !== 'synthetic-team') throw new Error('Declared additional header was not used')
  if (body.stream && turn === 1 && requests.filter(request => request.stream).length === 1) {
    const executionRoot = upstreamText(body.input).match(/"relativePathRoot":"([^"]+)"/)?.[1]
    if (!executionRoot) throw new Error('Real work session has no execution root')
    mkdirSync(executionRoot, { recursive: true })
    writeFileSync(join(executionRoot, 'evidence.txt'), 'SYNTHETIC_FILE_CONTENT\n')
  }
  requests.push({ model: body.model, input: body.input, stream: body.stream === true })
  const text = upstreamText(body.input), output = Array.isArray(body.input) ? body.input.filter(item => item && typeof item === 'object' && (item as {type?: string}).type === 'function_call_output') : []
  if (output.length) expect(output[0]).toMatchObject({ call_id: 'read-fixture-call' })
  const call = body.stream && turn === 1 && !output.length && requests.filter(request => request.stream && request.input && upstreamText(request.input).includes('读取 evidence.txt')).length === 1
  if (body.stream && turn > 0 && !call && !text.includes('SYNTHETIC_FILE_CONTENT')) {
    if (!output.length) throw new Error('Tool output was not returned through function_call_output')
  }
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ model: modelId, status: 'completed', output_text: 'Synthetic task title', output: [], usage: { input_tokens: 4, output_tokens: 1 } }))
    return
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  if (body.stream && holdNextStream) { const pending = holdNextStream; holdNextStream = undefined; await pending }
  const emit = (value: Record<string, unknown>): void => { response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`) }
  if (call) {
    emit({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'item-not-call', call_id: 'read-fixture-call', name: 'read_file' } })
    emit({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' })
    emit({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '"evidence.txt"}' })
  } else emit({ type: 'response.output_text.delta', delta: `SYNTHETIC_RESPONSE_${turn}${output.length ? '_WITH_TOOL_RESULT' : ''}` })
  emit({ type: 'response.completed', response: { model: modelId, status: 'completed', output: [], output_text: '', usage: { input_tokens: 20, output_tokens: 4 } } })
  response.end()
})().catch(error => {
  providerErrors.push(String(error))
  if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { message: 'Synthetic upstream rejected the request' } }))
}) })
upstream.on('tlsClientError', error => { engineLog += `\n[test-tls-error] ${error.message}\n` })
// Only the synthetic hostname resolves to loopback inside the disposable engine process.
const testDns = join(fixtureRoot, 'dns-hook.cjs')
writeFileSync(testDns, `const dns = require('node:dns');
const lookup = dns.lookup;
dns.lookup = function(hostname, options, callback) {
  if (hostname !== 'aigw.test') return lookup.apply(this, arguments);
  if (typeof options === 'function') { callback = options; options = {}; }
  if (options && options.all) return callback(null, [{ address: '127.0.0.1', family: 4 }]);
  return callback(null, '127.0.0.1', 4);
};
`)
async function startEngine(): Promise<void> {
  const host = join(fixture, 'engine-host.mjs'), built = dirname(engineEntry)
  writeFileSync(host, `import { pathToFileURL } from 'node:url';
process.on('message', message => { if (message?.command === 'shutdown') process.emit('SIGTERM') });
await import(${JSON.stringify(pathToFileURL(join(built, 'env.js')).href)});
await import(${JSON.stringify(pathToFileURL(engineEntry).href)});
`)
  runnerStartedAt = Date.now()
  runner = spawn(process.execPath, [host], { cwd: fixture, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: {
    ...cleanEnv(), AUTH_ENABLED: 'false', DATA_DIR: join(fixture, 'engine/state/agent.db'), MEMORY_DB_PATH: join(fixture, 'engine/state/memory.db'),
    ENCRYPTION_KEY: encryptionKey, WORKSPACE_ROOT: workspace, AETHER_ALLOWED_WORKSPACE_ROOTS: workspace,
    AETHER_GLOBAL_DIR: join(fixture, 'engine/global'), SKILLS_ROOT: join(fixture, 'engine/skills'),
    MCP_CONFIG_PATH: join(fixture, 'engine/mcp.json'), PROGRAMDATA: join(fixture, 'managed-config'),
    AETHER_ENGINE_HOST: '127.0.0.1', AETHER_ENGINE_PORT: String(port), AETHER_INSTANCE_TOKEN: token, AETHER_DESKTOP_OWNED: '1',
    AETHER_RUNTIME_PROFILE: 'cli-lite', AETHER_MODEL_STORE: 'file', AETHER_SQLITE_MODE: 'file', AETHER_SQLITE_SCHEMA: 'full',
    NODE_EXTRA_CA_CERTS: join(fixture, 'fixture-ca.pem'), DEFAULT_SECURITY_MODE: 'standard', HISTORY_BACKEND: 'jsonl',
    NODE_OPTIONS: `--require=${testDns}`, NO_PROXY: 'localhost,127.0.0.1',
    OSM_MODE: 'balanced', ENABLE_LONG_TERM_MEMORY: 'false', QA_LOG_ENABLED: 'false', QA_LOG_DIR: join(fixture, 'engine/qa'),
    LOG_LEVEL: 'warn', NODE_ENV: 'development', LLM_PROVIDER: 'openai', LLM_PRIMARY_MODEL: 'must-not-be-used',
    LLM_MODEL: 'must-not-be-used', LLM_FALLBACK_MODEL: '' } })
  runnerClosed = new Promise(done => { runner!.once('error', error => done({ error: error.message })); runner!.once('close', (code, signal) => done({ code, signal })) })
  for (const stream of [runner.stdout, runner.stderr]) stream?.on('data', bytes => {
    engineLog = (engineLog + bytes.toString()).slice(-300000)
    writeFileSync(join(fixture, 'engine.log'), engineLog)
  })
  await expect.poll(async () => {
    if (runner!.exitCode !== null) throw new Error('Real gateway engine exited: ' + engineLog.slice(-4000))
    try { return (await api<{supported: boolean}>('/model-gateways/capabilities')).supported }
    catch { return false }
  }, { timeout: 90000, intervals: [250, 500, 1000] }).toBe(true)
}
async function stopEngine(): Promise<void> {
  if (!runner) return
  if (runner.connected) runner.send({ command: 'shutdown' })
  if (!await Promise.race([runnerClosed!.then(() => true), new Promise<boolean>(done => setTimeout(() => done(false), 12000))])) {
    const importBuilt = new Function('specifier', 'return import(specifier)') as <T>(specifier: string) => Promise<T>
    const { stopCommandProcessTree } = await importBuilt<{ stopCommandProcessTree: (process: ChildProcess, started: number) => Promise<void> }>(pathToFileURL(join(dirname(engineEntry), 'core/command-jobs/process-tree.js')).href)
    await stopCommandProcessTree(runner, runnerStartedAt)
  }
  await runnerClosed
  runner = undefined; runnerClosed = undefined
}
async function launchApp(): Promise<void> {
  app = await electron.launch({ args: [appEntry, '--user-data-dir=' + profile], cwd: root,
    env: { ...cleanEnv(), AETHER_IDE_REMOTE_INSTANCE_TOKEN: token, AETHER_GLOBAL_DIR: join(fixture, 'desktop-global') } })
  page = await app.firstWindow(); page.on('pageerror', error => rendererErrors.push(error.message)); page.on('crash', () => rendererErrors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1440, 960) })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90000 })
}
async function send(text: string, expected = `SYNTHETIC_RESPONSE_${turn + 1}`): Promise<void> {
  turn += 1
  const input = work().getByRole('textbox', { name: turn === 1 ? '任务目标' : '继续对话', exact: true })
  await input.fill(text)
  await work().getByRole('button', { name: turn === 1 ? '开始任务' : '发送', exact: true }).click()
  await expect(work().getByRole('article', { name: 'AI 回复' }).last()).toContainText(expected, { timeout: 15000 }).catch(error => {
    throw new Error(`Synthetic turn failed: ${providerErrors.join('; ')}. ${error}`)
  })
}
async function snapshot(): Promise<{run?: {status: string; modelId: string; actualModelId?: string}}> {
  return api(`/chat/snapshot?sessionId=${encodeURIComponent(sessionId)}`)
}

test.describe.serial('真实 Responses 网关', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'run-'))
    workspace = join(fixture, 'workspace'); profile = join(fixture, 'profile'); mkdirSync(workspace); mkdirSync(profile)
    writeFileSync(join(workspace, 'evidence.txt'), 'SYNTHETIC_FILE_CONTENT\n')
    writeFileSync(join(fixture, 'fixture-ca.pem'), tls.cert)
    await new Promise<void>((done, reject) => { upstream.once('error', reject); upstream.listen(0, done) })
    const upstreamAddress = upstream.address(); if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('Missing gateway port')
    upstreamOrigin = `https://localhost:${upstreamAddress.port}`
    const listener = createNetServer(); await new Promise<void>(done => listener.listen(0, '127.0.0.1', done))
    const address = listener.address(); if (!address || typeof address === 'string') throw new Error('Missing engine port')
    port = address.port; await new Promise<void>(done => listener.close(() => done())); origin = 'http://127.0.0.1:' + port
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: workspace,
      autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: '', appearance: 'light', thinkingMode: 'off' }))
    await startEngine(); await launchApp()
  })
  test.afterAll(async () => {
    try { await app?.close(); app = undefined; await stopEngine() }
    finally { upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done())) }
    if (verified && fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  test('只导入所选模型，测试、工具往返和重启都保留精确配置', async ({}, info) => {
    test.setTimeout(360000)
    await page.locator('.work-sidebar').getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('tab', { name: '模型', exact: true }).click()
    await settings.getByRole('button', { name: '导入网关', exact: true }).click()
    await expect(page.getByRole('dialog', { name: '导入网关', exact: true })).toHaveCount(0)
    const codexConfig = `model = "${modelId}"\nmodel_provider = "fixture"\n\n[model_providers.fixture]\nname = "测试网关"\nbase_url = "${upstreamOrigin}/tenant/v1"\nwire_api = "responses"\nexperimental_bearer_token = "${upstreamKey}"\nhttp_headers = { "X-Fixture-Team" = "synthetic-team" }\n\n[desktop]\n`
    await settings.getByLabel('选择网关配置文件').setInputFiles({ name: 'config.toml', mimeType: 'application/toml', buffer: Buffer.from(codexConfig) })
    const dialog = page.getByRole('dialog', { name: '导入网关', exact: true })
    await expect(dialog.locator('input[type="file"]')).toHaveCount(0)
    await expect(dialog).toContainText('已读取当前模型、网关和已有凭据')
    await expect(dialog.getByLabel('测试网关 API Key')).toHaveCount(0)
    await expect(dialog.getByLabel('测试网关 X-Fixture-Team')).toHaveCount(0)
    await dialog.getByRole('button', { name: '导入所选模型', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(settings).toContainText(modelId)
    const models = await api<Array<{id: string; modelId: string; provider: string}>>('/models')
    expect(models).toHaveLength(1)
    modelRef = models[0].id
    expect(models[0]).toMatchObject({ modelId, provider: 'gateway:codex-fixture' })
    await settings.getByRole('button', { name: `测试网关模型 ${modelId}`, exact: true }).click()
    await expect(settings).toContainText('连接正常')
    await settings.getByRole('button', { name: '关闭', exact: true }).click()

    const picker = work().getByRole('button', { name: '使用的模型', exact: true })
    await picker.click()
    await page.getByRole('menuitem', { name: `${modelId} gateway:codex-fixture`, exact: true }).click()
    await send('读取 evidence.txt，返回其中的合成内容。')
    sessionId = (await page.evaluate(() => {
      const entry = Object.entries(localStorage).find(([key]) => key.startsWith('aether.work.state.v1:remote%3A'))
      return (JSON.parse(entry?.[1] ?? '{}') as { activeTaskId?: string }).activeTaskId ?? ''
    }))
    expect(sessionId).not.toBe('')
    await expect.poll(async () => (await snapshot()).run?.status, { timeout: 90000 }).toBe('succeeded')
    expect((await snapshot()).run).toMatchObject({ modelId: modelRef, actualModelId: modelId })
    holdNextStream = new Promise<void>(resolve => { releaseNextStream = resolve })
    turn += 1
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('保持当前任务运行。')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => requests.filter(request => request.stream).length).toBe(4)
    await work().getByRole('button', { name: '发送方式', exact: true }).click()
    await page.getByRole('menuitem', { name: /^排到下一轮/ }).click()
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('排队保持网关模型。')
    await work().getByRole('textbox', { name: '继续对话', exact: true }).press('Enter')
    await expect(work().getByRole('region', { name: '下一轮消息队列', exact: true })).toContainText('排队保持网关模型。')
    const queueRoot = join(profile, 'next-turn-queue-v1')
    const queued = readdirSync(queueRoot).flatMap(bucket => readdirSync(join(queueRoot, bucket)).map(file => readFileSync(join(queueRoot, bucket, file), 'utf8'))).join('\n')
    expect(queued).toContain('排队保持网关模型。')
    expect(queued).toContain(modelRef)
    releaseNextStream()
    await expect(work().getByRole('article', { name: 'AI 回复' }).last()).toContainText('SYNTHETIC_RESPONSE_2', { timeout: 90000 })
    await expect.poll(async () => (await snapshot()).run?.status, { timeout: 90000 }).toBe('succeeded')
    expect(requests.every(request => request.model === modelId)).toBe(true)
    const wire = JSON.stringify(requests)
    expect(wire).toContain('function_call_output')
    expect(wire).toContain('read-fixture-call')
    expect(wire).toContain('SYNTHETIC_FILE_CONTENT')
    expect(wire).not.toContain(upstreamKey)
    const persisted = readFileSync(join(fixture, 'engine/global/model-gateways.json'), 'utf8')
    expect(persisted).not.toContain(upstreamKey)

    await app.close(); app = undefined
    await stopEngine(); await startEngine(); await launchApp()
    await expect(work().locator(`.work-sidebar__task-row[data-task-id="${sessionId}"]`)).toBeVisible()
    await expect(work().getByRole('button', { name: '使用的模型', exact: true })).toContainText(modelId)
    const count = requests.length
    await send('重启后再次调用同一个网关。')
    await expect.poll(async () => (await snapshot()).run?.status, { timeout: 90000 }).toBe('succeeded')
    expect(requests.length).toBeGreaterThan(count)
    expect((await snapshot()).run).toMatchObject({ modelId: modelRef, actualModelId: modelId })

    await page.locator('.work-sidebar').getByRole('button', { name: '设置', exact: true }).click()
    await settingsForManual().getByRole('tab', { name: '模型', exact: true }).click()
    await settingsForManual().getByRole('button', { name: '添加模型', exact: true }).click()
    const geminiForm = page.getByRole('dialog', { name: '添加模型', exact: true })
    await geminiForm.getByRole('button', { name: '供应商', exact: true }).click()
    await page.getByRole('menuitem', { name: /^OpenAI 兼容/ }).click()
    await geminiForm.getByRole('textbox', { name: '显示名称', exact: true }).fill('AIGW Gemini 测试')
    await geminiForm.getByRole('textbox', { name: '模型 ID', exact: true }).fill(geminiModelId)
    await geminiForm.getByRole('textbox', { name: '接口地址', exact: true }).fill(`${upstreamOrigin.replace('localhost', 'aigw.test')}/tenant/v1`)
    await geminiForm.getByLabel('API Key', { exact: true }).fill(upstreamKey)
    await geminiForm.getByRole('button', { name: '保存', exact: true }).click()
    await expect(geminiForm).toHaveCount(0)
    await settingsForManual().getByRole('button', { name: '关闭', exact: true }).click()
    const geminiPicker = work().getByRole('button', { name: '使用的模型', exact: true })
    await geminiPicker.click()
    await page.getByRole('menuitem', { name: 'AIGW Gemini 测试 OpenAI 兼容', exact: true }).click()
    await send('读取 evidence.txt，返回其中的合成内容。', 'SYNTHETIC_RESPONSE_2')
    await expect.poll(async () => (await snapshot()).run?.status, { timeout: 90000 }).toBe('succeeded')
    expect(geminiRequests).toHaveLength(2)
    expect(geminiRequests[1].messages?.find(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'gemini-call'))?.tool_calls?.find(call => call.id === 'gemini-call'))
      .toMatchObject({ id: 'gemini-call', extra_content: { google: { thought_signature: 'SYNTHETIC_GEMINI_SIGNATURE' } } })

    await app.close(); app = undefined
    await stopEngine(); await startEngine(); await launchApp()
    await expect(work().locator(`.work-sidebar__task-row[data-task-id="${sessionId}"]`)).toBeVisible()
    await send('重启后再次确认签名。', 'SYNTHETIC_RESPONSE_2')
    await expect.poll(async () => (await snapshot()).run?.status, { timeout: 90000 }).toBe('succeeded')
    expect(geminiRequests).toHaveLength(3)
    expect(geminiRequests[2].messages?.find(message => message.role === 'assistant' && message.tool_calls?.some(call => call.id === 'gemini-call'))?.tool_calls?.find(call => call.id === 'gemini-call'))
      .toMatchObject({ id: 'gemini-call', extra_content: { google: { thought_signature: 'SYNTHETIC_GEMINI_SIGNATURE' } } })
    await page.locator('.work-sidebar').getByRole('button', { name: '设置', exact: true }).click()
    await settingsForManual().getByRole('tab', { name: '模型', exact: true }).click()
    await settingsForManual().getByRole('button', { name: '添加模型', exact: true }).click()
    let form = page.getByRole('dialog', { name: '添加模型', exact: true })
    await form.getByRole('button', { name: '供应商', exact: true }).click()
    await page.getByRole('menuitem', { name: /^OpenAI 兼容/ }).click()
    await form.getByRole('textbox', { name: '显示名称', exact: true }).fill('旧手动模型')
    await form.getByRole('textbox', { name: '模型 ID', exact: true }).fill('legacy-manual-model')
    await form.getByRole('textbox', { name: '接口地址', exact: true }).fill(`${upstreamOrigin}/tenant/v1`)
    await form.getByLabel('API Key', { exact: true }).fill(upstreamKey)
    await form.getByRole('button', { name: '测试连接', exact: true }).click()
    await expect(form).toContainText('连接正常').catch(() => {
      throw new Error(`Legacy model test failed: ${providerErrors.join('; ')}`)
    })
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect(form).toHaveCount(0)
    await page.locator('[role="dialog"][aria-label="添加模型"]').waitFor({ state: 'detached' })
    await settingsForManual().locator('.sg__row').filter({ hasText: '旧手动模型' }).getByRole('button', { name: '编辑', exact: true }).click()
    form = page.getByRole('dialog', { name: '编辑模型', exact: true })
    await expect(form.getByLabel('API Key', { exact: true })).toHaveValue('')
    await form.getByRole('button', { name: '测试连接', exact: true }).click()
    await expect(form).toContainText('连接正常')
    await form.getByRole('button', { name: '关闭', exact: true }).click()
    await settingsForManual().getByRole('button', { name: '关闭', exact: true }).click()
    expect(providerErrors).toEqual([]); expect(rendererErrors).toEqual([])
    const evidencePath = info.outputPath('gateway-round-trip.json')
    writeFileSync(evidencePath, JSON.stringify({ modelRef, modelId, requests, providerErrors }, null, 2))
    await info.attach('gateway-round-trip', { path: evidencePath, contentType: 'application/json' })
    verified = true
  })

})





