/** Two real Work regressions: restore a deleted model in an ordinary project; reject a chosen
 * private root without losing the draft. Only the model provider and native picker response are fixtures. */
import { expect, test, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as portProbe } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { launchBackgroundDesktop } from './fixtures/background-desktop'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp', 'work-unavailable-model-selection')
const appEntry = resolve(process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'))
const engineEntry = resolve(process.env.AETHER_E2E_ENGINE_ENTRY || join(root, '../ai-agent-engine/dist/main.js'))
const defaultId = 'fixture-default-model', retiredId = 'fixture-retired-model'
const defaultName = '可用默认模型', retiredName = '曾选的模型'
type RunSnapshot = { run?: { status: string; modelId: string }; runs: unknown[] }
type Workspace = { bound: boolean; workspaceRoot: string; bindingEpoch: string }

async function engineRequest<T>(page: Page, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  return page.evaluate(async input => {
    const result = await window.aether.engine.request<T>({ ...input, expectedEngine: await window.aether.engine.getSnapshot() })
    if (!result.ok) throw new Error(`Fixture request failed: ${input.method} ${input.path} (${result.code})`)
    return result.data as T
  }, { method, path, body })
}

async function freePort(): Promise<number> {
  const server = portProbe()
  await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done))
  const address = server.address(); await new Promise<void>((done, fail) => server.close(err => err ? fail(err) : done()))
  if (!address || typeof address === 'string') throw new Error('No test port')
  return address.port
}

function strictlyInside(parent: string, child: string): boolean {
  const pathFromParent = relative(parent, child)
  return Boolean(pathFromParent && pathFromParent !== '..' && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent))
}

async function selectNativeFolder(app: ElectronApplication, page: Page, directory: string): Promise<void> {
  // Replace just the next Windows/macOS dialog return. Opening the menu, granting the path via
  // IPC, and selecting it for the task still run through the actual desktop and engine.
  await app.evaluate(({ dialog }, folder) => {
    const original = dialog.showOpenDialog
    dialog.showOpenDialog = async (...args: unknown[]) => {
      dialog.showOpenDialog = original
      const options = args.at(-1)
      if (!options || typeof options !== 'object' || !('properties' in options) || !Array.isArray(options.properties) || !options.properties.includes('openDirectory')) {
        throw new Error('Expected a directory chooser')
      }
      return { canceled: false, filePaths: [folder] }
    }
  }, directory)
  await page.locator('.work-view').getByRole('button', { name: /^当前工作区：/ }).click()
  await page.getByRole('button', { name: /选择其他文件夹/ }).click()
}

async function runDraft(scenario: 'removed-model' | 'private-directory', info: TestInfo): Promise<void> {
  if (!existsSync(appEntry) || !existsSync(engineEntry) || existsSync(join(dirname(engineEntry), '.env'))) throw new Error('Build the desktop and paired engine without a private .env in its build directory.')
  mkdirSync(fixtures, { recursive: true })
  const fixture = mkdtempSync(join(fixtures, 'run-')), profile = join(fixture, 'profile'), project = join(fixture, 'project')
  for (const dir of ['profile', 'project', 'home/roaming', 'home/local', 'home/managed', 'skills', 'global/state', 'tmp']) mkdirSync(join(fixture, dir), { recursive: true })
  const sessionId = `work-${randomUUID()}`, prompt = `验证保留的草稿 ${randomBytes(5).toString('hex')}`
  const credential = randomBytes(32).toString('hex'), reply = '已用明确选择的模型收到这条草稿。'
  // Count every request, even a rejected endpoint, wrong credential, or rewritten prompt.
  const calls: { model: string; endpoint: boolean; authenticated: boolean; prompt: boolean; stream: boolean }[] = []
  const provider = createServer((req, res) => { void (async () => {
    const call = { model: 'other', endpoint: req.method === 'POST' && req.url === '/v1/chat/completions', authenticated: req.headers.authorization === `Bearer ${credential}`, prompt: false, stream: false }
    calls.push(call)
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}') as { model?: string; stream?: boolean; messages?: unknown }
    call.model = body.model === defaultId || body.model === retiredId ? body.model : 'other'
    call.prompt = JSON.stringify(body.messages ?? []).includes(prompt); call.stream = body.stream === true
    if (!call.endpoint || !call.authenticated || call.model !== defaultId || !call.stream || !call.prompt) { res.writeHead(400).end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    for (const choice of [{ delta: { role: 'assistant', content: reply }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
      res.write(`data: ${JSON.stringify({ id: 'fixture-response', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, ...choice }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })

  let app: ElectronApplication | undefined, page: Page | undefined
  const snapshot = (p: Page) => engineRequest<RunSnapshot>(p, 'GET', `/chat/snapshot?sessionId=${encodeURIComponent(sessionId)}`)
  const binding = (p: Page) => engineRequest<Workspace>(p, 'GET', `/workspace/current?sessionId=${encodeURIComponent(sessionId)}`)
  try {
    await new Promise<void>((done, fail) => provider.once('error', fail).listen(0, '127.0.0.1', done))
    const address = provider.address(); if (!address || typeof address === 'string') throw new Error('No local provider')
    const baseUrl = `http://127.0.0.1:${address.port}/v1`, home = join(fixture, 'home'), tmp = join(fixture, 'tmp')
    const os = Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined && /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|PROGRAMFILES(?:\(X86\))?|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LC_ALL|TZ)$/i.test(pair[0])))
    const env = { ...os, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), PROGRAMDATA: join(home, 'managed'),
      TMP: tmp, TEMP: tmp, TMPDIR: tmp, AETHER_IDE_ENGINE_ENTRY: engineEntry, AETHER_GLOBAL_DIR: join(fixture, 'global'), AETHER_MODEL_STORE: 'file', AETHER_RUNTIME_PROFILE: 'cli-lite',
      AUTH_ENABLED: 'false', SKILLS_ROOT: join(fixture, 'skills'), ENABLE_LONG_TERM_MEMORY: 'false', OSM_MODE: 'off', QA_LOG_ENABLED: 'false',
      AETHER_ASSOCIATED_DB: join(fixture, 'global/state/associations.db'), MEMORY_DB_PATH: join(fixture, 'global/state/memory.db'), MCP_CONFIG_PATH: join(fixture, 'mcp.json'),
      LLM_PROVIDER: 'openai', LLM_PRIMARY_MODEL: defaultId, LLM_MODEL: defaultId, OPENAI_API_KEY: credential, OPENAI_BASE_URL: baseUrl, NO_PROXY: 'localhost,127.0.0.1' }
    // Do not override WORKSPACE_ROOT: opening an ordinary folder and restarting must exercise
    // the real desktop defaults, including the separation of lastFolder and session storage.
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'embedded', autoStartEngine: true, preferredPort: await freePort(), lastFolder: project, lastModelId: defaultId, thinkingMode: 'off' }))
    const launch = async (): Promise<Page> => {
      app = await launchBackgroundDesktop(root, appEntry, profile, env)
      const p = await app.firstWindow()
      await expect.poll(() => p.evaluate(async () => {
        const e = await window.aether?.engine.getSnapshot()
        return e && { phase: e.phase, mode: e.mode, owned: !!e.pid && !e.adopted }
      }), { timeout: 90_000 }).toEqual({ phase: 'ready', mode: 'embedded', owned: true })
      return p
    }
    page = await launch()
    const work = () => page!.locator('.work-view'), picker = () => work().getByRole('button', { name: '使用的模型', exact: true }), menu = () => page!.getByRole('menu', { name: '使用的模型', exact: true })
    const editor = () => work().getByRole('textbox', { name: '继续对话', exact: true }), send = () => work().getByRole('button', { name: '发送', exact: true })
    const choose = (label: string) => menu().getByRole('menuitem', { name: new RegExp('^' + label) })
    const showWorkspace = () => work().getByRole('button', { name: /^当前工作区：/ })
    const create = (modelId: string, displayName: string) => engineRequest<{ id: string }>(page!, 'POST', '/models', { modelId, displayName, apiFormat: 'openai', provider: 'openai', apiKey: credential, baseUrl })
    await create(defaultId, defaultName)
    const retired = scenario === 'removed-model' ? await create(retiredId, retiredName) : undefined
    // Seed the serialized never-sent draft only. UI selection, deletion, restores and submissions are real.
    await page.evaluate(({ sessionId, prompt, project }) => {
      const now = Date.now()
      const key = 'aether.work.state.v1'
      const state = { activeTaskId: sessionId, tasks: [{ id: sessionId, title: '已保存的草稿', draft: prompt, status: 'draft', workspacePath: project, modelId: '', attachments: [], sources: [], mentions: [], createdAt: now, updatedAt: now }] }
      // Seed both the synchronous startup read and the later storage hydration.
      localStorage.setItem(key, JSON.stringify(state))
      if (window.aether?.storage?.set(key, state)) window.aether.storage.flush()
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', pane: 'conversation', collapsed: false, workspace: false, tab: 'files', ratio: 50 }))
    }, { sessionId, prompt, project })
    await page.reload(); await expect(editor()).toHaveText(prompt); await expect(picker()).toContainText(defaultName)
    let privateRoot: string | undefined
    if (retired) {
      await test.step('真实删除草稿选中的模型，完整重启后默认模型不能代替它', async () => {
        await picker().click(); await choose(retiredName).click(); await expect(picker()).toContainText(retiredName)
        await engineRequest(page!, 'DELETE', `/models/${encodeURIComponent(retired.id)}`)
        const previous = await page!.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)
        await app!.close(); app = undefined; page = await launch()
        expect(await page.evaluate(async () => (await window.aether.engine.getSnapshot()).instanceId)).not.toBe(previous)
        expect(await page.evaluate(async () => (await window.aether.settings.get()).lastFolder)).toBe(project)
        await expect(editor()).toHaveText(prompt); await expect(work().locator('.work-sidebar__task-row[data-selected=true]')).toHaveAttribute('data-task-id', sessionId)
        await expect(showWorkspace()).toHaveAttribute('aria-label', `当前工作区：${project}`)
        await expect(picker()).toContainText('模型未配置'); await picker().click(); await expect(menu()).toContainText(/当前会话.*模型.*不可用/)
        await expect(choose(defaultName)).toBeVisible(); await expect(choose(retiredName)).toHaveCount(0)
        await expect(menu().locator('[aria-current="true"], .select__check')).toHaveCount(0)
        await menu().screenshot({ path: info.outputPath('unavailable-model-menu.png') }); await page.keyboard.press('Escape')
        await send().click(); await expect(page.getByRole('status').filter({ hasText: /当前模型不可用.*重新选择模型/ })).toBeVisible()
        await expect(editor()).toHaveText(prompt); expect((await snapshot(page)).runs).toHaveLength(0); expect(calls).toEqual([])
        await picker().click(); await choose(defaultName).click(); await expect(picker()).toContainText(defaultName)
        await picker().click(); await expect(choose(defaultName)).toHaveAttribute('aria-current', 'true'); await expect(choose(defaultName).locator('.select__check')).toHaveCount(1)
        await page.keyboard.press('Escape'); await expect(menu()).toBeHidden()
      })
    } else {
      await test.step('通过工作区菜单选中真实私有根，拒绝后可保留草稿并清除选择', async () => {
        const scratch = await binding(page!)
        expect(scratch.bound).toBe(false); expect(basename(scratch.workspaceRoot)).toBe(sessionId)
        // Unbound session directories are <private root>/<tenant>/<session>. Obtain the actual
        // root from this process, not a guessed settings path; never open a non-fixture folder.
        const candidate = dirname(dirname(scratch.workspaceRoot))
        expect(strictlyInside(realpathSync(fixture), candidate)).toBe(true)
        // An untouched engine may report its reserved scratch path before materializing it.
        // Initialize it through the workspace API; this does not bind the task or start a chat.
        if (!existsSync(candidate)) await engineRequest(page!, 'POST', '/workspace/folder/create', { sessionId, path: 'fixture-ready' })
        privateRoot = realpathSync(candidate)
        expect(strictlyInside(realpathSync(fixture), privateRoot)).toBe(true)
        expect(relative(realpathSync(project), privateRoot)).not.toBe('')
        await selectNativeFolder(app!, page!, privateRoot)
        await expect(showWorkspace()).toHaveAttribute('aria-label', `当前工作区：${privateRoot}`)
        await expect(editor()).toHaveText(prompt); await send().click()
        const notice = page!.getByRole('status').filter({ hasText: /这个目录用于存放会话，不能用作项目工作区/ })
        await expect(notice).toBeVisible(); await expect(notice).toContainText(/选择项目文件夹|清除工作区选择/)
        await expect(editor()).toHaveText(prompt); expect((await snapshot(page!)).runs).toHaveLength(0); expect(calls).toEqual([])
        expect((await binding(page!)).bound).toBe(false)
        const clear = work().getByRole('button', { name: '清除工作区选择，使用默认工作区', exact: true })
        await clear.click(); await expect(clear).toHaveCount(0); await expect(picker()).toContainText(defaultName)
      })
    }
    await test.step('原草稿仅发送一次，核对实际模型、会话与工作区', async () => {
      await expect(editor()).toHaveText(prompt); await send().click()
      await expect(work().getByRole('article', { name: 'AI 回复' }).last()).toContainText(reply, { timeout: 45_000 })
      await expect.poll(async () => (await snapshot(page!)).run).toMatchObject({ status: 'succeeded', modelId: defaultId })
      expect((await snapshot(page!)).runs).toHaveLength(1)
      expect(calls).toEqual([{ model: defaultId, endpoint: true, authenticated: true, prompt: true, stream: true }])
      const result = await binding(page!)
      expect(result.bindingEpoch).not.toBe('')
      if (privateRoot) {
        expect(strictlyInside(privateRoot, realpathSync(result.workspaceRoot))).toBe(true)
      } else {
        expect(result.bound).toBe(true)
        expect(relative(realpathSync(project), realpathSync(result.workspaceRoot))).toBe('')
      }
    })
  } catch (error) {
    // Allowlisted diagnostic facts only: no raw HTTP, foreign model IDs, console messages, keys or headers.
    const state = page && !page.isClosed() ? await snapshot(page).catch(() => undefined) : undefined
    mkdirSync(info.outputDir, { recursive: true })
    writeFileSync(info.outputPath('draft-recovery-state.json'), JSON.stringify({ scenario, run: state?.run ? { status: state.run.status, expectedModel: state.run.modelId === defaultId } : null, runs: state?.runs.length, calls }, null, 2))
    throw error
  } finally {
    try { await app?.close() } finally {
      provider.closeAllConnections(); if (provider.listening) await new Promise<void>(done => provider.close(() => done()))
      if (lstatSync(fixture).isSymbolicLink() || dirname(realpathSync(fixture)) !== realpathSync(fixtures) || !basename(fixture).startsWith('run-')) throw new Error('Unexpected fixture location; refusing cleanup')
      rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
    }
  }
}

test.use({ trace: 'off' })
test('普通项目重启后恢复失效模型草稿，显式重选后在原项目只发送一轮', async ({}, info) => runDraft('removed-model', info))
test('从工作区菜单选择引擎私有根会收到中文提示，清除后可发送保留的草稿', async ({}, info) => runDraft('private-directory', info))
