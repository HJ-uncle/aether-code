/** Real Electron + isolated mock engine:
 * 1. Workspace left directory tree defaults to expanded, expands/collapses on click,
 *    and globally persists the user's preference across reloads.
 * 2. Attachment split supports dragging, collapse, reload and reset independently.
 * 3. Clicking a file link outside the bound workspace opens preview without flashing
 *    "工作区操作未完成 / 文件不属于当前任务工作区" in the directory tree.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SessionTask } from '../src/renderer/src/features/sessions/state'
import { engineStorageKey, sessionStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp/workspace-tree-collapse-ui')
const token = 'workspace-tree-collapse-token'
const workspaceRoot = join(fixtureRoot, 'app').replace(/\\/g, '/')
const externalFile = join(fixtureRoot, 'sibling-repo', 'notes.md').replace(/\\/g, '/')
const now = Date.now() - 60_000

const seededTask: SessionTask = {
  id: 'work-tree-1',
  title: '工作区目录折叠与外部文件验证',
  workspacePath: workspaceRoot,
  status: 'done',
  createdAt: now - 10_000,
  updatedAt: now,
  draft: '',
  modelId: '',
  attachments: [],
  sources: [],
}

const errors: string[] = []
const fixtureErrors: string[] = []
let app: ElectronApplication | undefined
let page: Page
let profile = ''
let storageKey = ''

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    let raw = ''
    for await (const chunk of request) raw += chunk.toString()
    response.setHeader('content-type', 'application/json')
    if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) {
      throw new Error(`Unauthenticated ${path}`)
    }
    if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
      response.writeHead(404).end(envelope(null))
      return
    }
    if (path === '/api/v1/workspace/bind') {
      response.end(envelope({ workspaceRoot, bindingEpoch: 'one', contractVersion: 2 }))
      return
    }
    if (path === '/api/v1/workspace/directory') {
      const requested = url.searchParams.get('path') ?? ''
      if (requested && requested.toLowerCase().includes('sibling-repo')) {
        response.writeHead(400).end(JSON.stringify({ code: 40000, message: '文件不属于当前任务工作区', data: null }))
        return
      }
      response.end(envelope({
        root: workspaceRoot,
        bindingEpoch: 'one',
        entries: [
          { name: 'README.md', path: `${workspaceRoot}/README.md`, type: 'file', size: 32, mtime: now },
        ],
      }))
      return
    }
    if (path === '/api/v1/workspace/file') {
      const requested = url.searchParams.get('path') ?? ''
      const content = requested.includes('notes.md')
        ? '# 外部仓库说明\n\n这是位于同级仓库的外部文件内容。'
        : '# 项目说明\n\n当前工作区内的文件。'
      response.end(envelope({
        root: workspaceRoot,
        path: requested,
        text: content,
        content,
        encoding: 'utf-8',
        size: Buffer.byteLength(content, 'utf-8'),
        mtime: now,
        truncated: false,
      }))
      return
    }
    const history = [
      {
        id: 'msg-user-1',
        role: 'user',
        content: '查看外部文件',
        createdAt: now - 5_000,
        conversationId: 'turn-1',
        metadata: {
          rootRunId: 'root-1',
          attachments: [{ path: externalFile, name: 'notes.md', type: 'text/markdown', size: 64 }],
        },
      },
      {
        id: 'msg-assistant-1',
        role: 'assistant',
        content: '请查看外部文档：`notes.md`',
        createdAt: now - 2_000,
        conversationId: 'turn-1',
        metadata: { rootRunId: 'root-1' },
      },
    ]
    if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
    const data = path === '/health' ? { status: 'ok' }
      : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'d'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general'], subagentSchemaVersion: 1, instanceId: 'workspace-tree-fixture' }
      : path === '/api/v1/models' ? []
      : path === '/api/v1/chat/admission/context' ? {
        protocolVersion: 1, tenantId: 'workspace-tree-fixture', sessionId: seededTask.id,
        namespace: { id: 'workspace-tree-db', generation: 'one' },
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
        root: null, predecessor: null,
      }
      : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: seededTask.id, source: 'persisted', eventId: null, finished: true, history, projection: [], runs: [], subagentRuns: [], todos: [], changes: [{ path: externalFile, kind: 'edit', added: 2, removed: 0 }], commandJobs: [] }
      : path === '/api/v1/chat/status' ? { running: false, finished: true, lastEventId: null }
      : path === '/api/v1/chat/runs' ? { runs: [] }
      : path === '/api/v1/conversation/history' ? history
      : path === '/api/v1/conversation/display' ? {
        schemaVersion: 1, grouping: 'root',
        turns: [{ userMessageId: 'msg-user-1', conversationId: 'turn-1', preview: '查看外部文件', createdAt: now - 5_000 }],
        messages: history, loadedTurnIds: ['msg-user-1'], revision: 'rev-1', mutationRevision: 'stable', backend: 'jsonl', completeness: 'complete',
      }
      : path === '/api/v1/conversation/sessions' ? []
      : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
      : /\/sessions\/[^/]+\/toolkits$/.test(path) ? { toolkits: [] }
      : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
      : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
      : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
      : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: seededTask.id }
      : path === '/api/v1/memory/settings' ? { memoryScope: 'off', effectiveScope: 'off', enabled: false, sessionId: seededTask.id }
      : path === '/api/v1/memory/preferences' ? { enabled: false, globalEnabled: false, sessionDefaultEnabled: false }
      : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
      : path === '/api/v1/command-jobs' ? { jobs: [] }
      : path === '/api/v1/workspace/changes' ? { changes: [{ id: 'chg-1', path: externalFile, kind: 'edit', status: 'pending', added: 2, removed: 0, updatedAt: now }] }
      : path === '/api/v1/settings' ? {} : []
    response.end(envelope(data))
  })().catch(error => {
    fixtureErrors.push(String(error))
    if (!response.headersSent) response.writeHead(500)
    response.end('Fixture failed')
  })
})

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true })
  mkdirSync(join(fixtureRoot, 'app'), { recursive: true })
  mkdirSync(join(fixtureRoot, 'sibling-repo'), { recursive: true })
  writeFileSync(join(fixtureRoot, 'app', 'README.md'), '# 项目说明\n\n当前工作区内的文件。\n', 'utf-8')
  writeFileSync(join(fixtureRoot, 'sibling-repo', 'notes.md'), '# 外部仓库说明\n\n这是位于同级仓库的外部文件内容。\n', 'utf-8')
  profile = mkdtempSync(join(fixtureRoot, 'profile-'))
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  const origin = `http://127.0.0.1:${address.port}`
  const source = engineStorageKey({ mode: 'remote', baseUrl: origin })
  storageKey = sessionStorageKey('aether.work.state.v1', source)
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    engineMode: 'remote',
    remoteBaseUrl: origin,
    remoteWorkspaceRoot: workspaceRoot,
    autoStartEngine: true,
    lastFolder: '',
    lastModelId: '',
    appearance: 'light',
    thinkingMode: 'off',
  }))
  const env = Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]])
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY',
      'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL', 'AETHER_IDE_REMOTE_INSTANCE_TOKEN'].includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token
  env.AETHER_GLOBAL_DIR = join(profile, 'global')
  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`],
    cwd: root,
    env,
  })
  page = await app.firstWindow()
  page.on('pageerror', err => errors.push(err.message))
  await page.waitForLoadState('domcontentloaded')
})

test.afterAll(async () => {
  if (app) await app.close()
  await new Promise<void>(done => server.close(() => done()))
  rmSync(fixtureRoot, { recursive: true, force: true })
})

test('工作区左侧目录默认展开、点击展开收起并全局记住状态，且点击工作区外文件不弹红条误报', async () => {
  await page.evaluate(({ storageKey, task, workspaceRoot }) => {
    localStorage.removeItem('aether:work-files-tree-open')
    localStorage.setItem(storageKey, JSON.stringify({
      tasks: [task],
      activeTaskId: task.id,
      homeDraft: '',
      homeWorkspacePath: workspaceRoot,
      homeSessionId: null,
      homeAttachments: [],
      homeSources: [],
    }))
    localStorage.setItem('aether.work.view.v1', JSON.stringify({
      page: 'session',
      collapsed: false,
      workspace: true,
      tab: 'workspace',
      pane: 'conversation',
      ratio: 50,
    }))
  }, { storageKey, task: seededTask, workspaceRoot })

  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪')

  // 无历史偏好时默认展开。
  const expandBtn = page.getByRole('button', { name: '展开工作区目录', exact: true })
  const collapseBtn = page.getByRole('button', { name: '收起工作区目录', exact: true })
  await expect(collapseBtn).toBeVisible()
  await collapseBtn.click()
  await expect(page.locator('.work-files-workspace__tree')).toHaveCount(0)

  // 2. 点击展开：目录树显示且全局记忆为 true
  await expandBtn.click()
  await expect(page.locator('.work-files-workspace__tree')).toBeVisible()
  await expect(page.locator('.work-files-workspace__tree')).toContainText('README.md')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('aether:work-files-tree-open'))).toBe('true')

  // 3. 刷新重载后仍保持展开（验证全局记忆）
  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
  await expect(page.locator('.work-files-workspace__tree')).toBeVisible()
  await expect(collapseBtn).toBeVisible()

  // 4. 在目录树展开状态下，验证目录树无“工作区操作未完成 / 文件不属于当前任务工作区”红条，且工作区内文件可正常预览
  await expect(page.locator('.work-files-workspace__tree')).not.toContainText('工作区操作未完成')
  await expect(page.locator('.work-files-workspace__tree')).not.toContainText('文件不属于当前任务工作区')
  await page.getByRole('treeitem', { name: 'README.md' }).click()
  await expect(page.locator('.work-files-workspace__preview')).toContainText('README.md')

  // 5. 点击收起：目录树隐藏且全局记忆为 false，重载后保持收起
  await collapseBtn.click()
  await expect(page.locator('.work-files-workspace__tree')).toHaveCount(0)
  await expect(expandBtn).toBeVisible()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('aether:work-files-tree-open'))).toBe('false')

  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
  await expect(page.locator('.work-files-workspace__tree')).toHaveCount(0)
  await expect(expandBtn).toBeVisible()

  expect(errors).toEqual([])
  expect(fixtureErrors).toEqual([])
})

test('附件列表拖动、收起展开、重载记忆与双击复位', async () => {
  await page.evaluate(({ storageKey, task, externalFile }) => {
    localStorage.setItem('aether:work-files-tree-ratio', '44')
    localStorage.setItem(storageKey, JSON.stringify({
      tasks: [{ ...task, sources: [{ path: externalFile, name: 'notes.md', type: 'text/markdown', size: 64 }] }],
      activeTaskId: task.id, homeDraft: '', homeWorkspacePath: task.workspacePath, homeAttachments: [], homeSources: []
    }))
    localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'session', collapsed: false,
      workspace: true, tab: 'sources', pane: 'conversation', ratio: 50 }))
  }, { storageKey, task: seededTask, externalFile })
  await page.reload()
  const divider = page.getByRole('separator', { name: '调整附件列表与预览宽度' })
  const list = page.getByRole('listbox', { name: '附件文件' })
  const preview = page.locator('.work-sources__preview')
  const width = () => list.evaluate(el => el.clientWidth)
  await expect(divider).toHaveAttribute('aria-valuenow', '32')
  const initial = await width()
  const box = await divider.boundingBox()
  if (!box) throw new Error('未找到附件分隔线')
  const x = box.x + box.width / 2, y = box.y + box.height / 4
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 48, y, { steps: 4 })
  await page.mouse.up()
  await expect.poll(width).toBeGreaterThan(initial + 40)
  const resized = await width()
  const before = await preview.evaluate(el => el.clientWidth)
  await page.getByRole('button', { name: '收起附件列表' }).click()
  await expect(list).toHaveCount(0)
  await expect.poll(() => preview.evaluate(el => el.clientWidth)).toBeGreaterThan(before + resized - 2)
  await page.reload()
  await page.getByRole('button', { name: '展开附件列表' }).click()
  await expect.poll(width).toBe(resized)
  await divider.dblclick({ position: { x: 3, y: 20 } })
  await expect.poll(width).toBe(initial)
  expect(await page.evaluate(() => localStorage.getItem('aether:work-files-tree-ratio'))).toBe('44')
})
