/** Real desktop: remote short-film status, FFmpeg recheck, cancellation and reconciliation.
 * Only the authenticated engine HTTP boundary is replaced. No provider is contacted. */
import { expect, test, type ElectronApplication } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { MediaJobRecord, SessionMediaGraph } from '../src/renderer/src/core/engine/media'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root } from './fixtures/embedded-gateway'
import { ResourceSettingsFixture, resourceModel, resourceTasks, resourceToken, resourceWorkspace, type ResourceReceipt } from './fixtures/resource-settings'
import { showCanvas } from './fixtures/work-ai-canvas'
import { initializeImageProfile, removeFixture } from './fixtures/work-image-session'

const [task] = resourceTasks
const now = 1_700_000_000_000
const tenantId = 'workflow-recovery-tenant'
const makeJob = (jobId: string, status: MediaJobRecord['status']): MediaJobRecord => ({
  jobId, tenantId, sessionId: task.id, kind: 'video', operation: 'image-to-video', status,
  idempotencyKey: `key-${jobId}`, requestDigest: `digest-${jobId}`, createdAt: now, updatedAt: now,
})

function answer(response: ServerResponse, data: unknown, code = 200, message = 'ok'): void {
  response.writeHead(code).end(JSON.stringify({ code, message, data }))
}

test('短片状态恢复保留草稿，核对与窄布局支持键盘操作且不重发生成', async ({}, info) => {
  const area = join(root, '.e2e-tmp', 'canvas-workflow-recovery')
  mkdirSync(area, { recursive: true })
  const fixtureDir = mkdtempSync(join(area, 'run-'))
  const graph: SessionMediaGraph = {
    tenantId, sessionId: task.id, revision: 3, updatedAt: now,
    nodes: [{ id: 'video-shot', kind: 'video', label: '测试镜头', operation: 'image-to-video' }], edges: [],
    timeline: { width: 1280, height: 720, fps: 30, includeClipAudio: false, outputName: 'saved.mp4', clips: [], audioTracks: [] },
  }
  const jobs = [makeJob('active-shot', 'polling'), makeJob('resume-shot', 'needs_reconcile'), makeJob('failed-shot', 'needs_reconcile')]
  const receipts: ResourceReceipt[] = []
  const writes = () => receipts.filter(r => r.method !== 'GET')
  const reads = (path: string) => receipts.filter(r => r.method === 'GET' && r.path === `/api/v1/media/${path}`).length
  const update = (job: MediaJobRecord, status: MediaJobRecord['status']) => {
    job.status = status
    ++job.updatedAt
    return job
  }
  let jobsReadable = false
  let ffmpegStatus: 'error' | 'unavailable' | 'ready' = 'error'
  let heldCancel: ServerResponse | undefined
  let heldResume: ServerResponse | undefined
  const cancelPath = '/api/v1/media/jobs/active-shot/cancel'
  const resumePath = '/api/v1/media/jobs/resume-shot/reconcile'
  const failPath = '/api/v1/media/jobs/failed-shot/reconcile'
  const fixture = new ResourceSettingsFixture({ handleRequest(receipt, response) {
    const { method, path, query, body } = receipt
    if (method === 'GET' && path === '/api/v1/model-gateways/capabilities') {
      answer(response, { multimodalCatalog: true, mediaGraph: true, mediaJobs: true, mediaAssetsStream: true, mediaExport: true })
      return true
    }
    if (!path.startsWith('/api/v1/media/')) return false
    receipts.push(receipt)
    if (method === 'GET' && path === '/api/v1/media/export/capabilities') {
      if (ffmpegStatus === 'error') answer(response, null, 503, '测试：合成检测暂时失败')
      else if (ffmpegStatus === 'unavailable') answer(response, {
        available: false, hasLibx264: false, hasAac: false, missingReasons: ['远端主机未安装 FFmpeg'],
      })
      else answer(response, {
        available: true, ffmpegPath: 'remote-ffmpeg', ffprobePath: 'remote-ffprobe', videoEncoder: 'libx264',
        hasLibx264: true, hasAac: true, missingReasons: [],
      })
      return true
    }
    if (method === 'GET' && query.sessionId === task.id) {
      if (path === '/api/v1/media/graph') { answer(response, graph); return true }
      if (path === '/api/v1/media/assets' || path === '/api/v1/media/exports') { answer(response, []); return true }
      if (path === '/api/v1/media/jobs') {
        if (jobsReadable) answer(response, jobs)
        else answer(response, null, 503, '测试：作业列表暂时不可用')
        return true
      }
    }
    if (method === 'POST' && body.sessionId === task.id) {
      if (path === cancelPath) {
        if (writes().filter(r => r.path === cancelPath).length === 1) heldCancel = response
        else answer(response, update(jobs[0], 'cancel_requested'))
        return true
      }
      if (path === resumePath && body.action === 'resume_with_request_id' && body.requestId === 'req-42') {
        heldResume = response
        return true
      }
      if (path === failPath && body.action === 'mark_failed' && !('requestId' in body)) {
        answer(response, update(jobs[2], 'failed'))
        return true
      }
    }
    fixture.errors.push(`Unexpected media request ${method} ${path}`)
    answer(response, null, 400, '测试：未预期的媒体请求')
    return true
  } })
  let desktop: ElectronApplication | undefined
  const pageErrors: string[] = []

  try {
    await initializeImageProfile(fixtureDir)
    await fixture.start()
    const profile = join(fixtureDir, 'profile')
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({
      engineMode: 'remote', remoteBaseUrl: fixture.origin, remoteWorkspaceRoot: resourceWorkspace,
      autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: resourceModel,
      appearance: 'light', thinkingMode: 'off',
    }))
    desktop = await launchBackgroundDesktop(root, entry, profile, {
      ...isolatedEnv(fixtureDir, 'file'), AETHER_IDE_REMOTE_INSTANCE_TOKEN: resourceToken,
      AETHER_IDE_REMOTE_INSTANCE_TOKEN_URL: fixture.origin,
    })
    const page = await desktop.firstWindow()
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.setViewportSize({ width: 1100, height: 820 })
    const running = () => page.evaluate(() => window.aether.engine.getSnapshot())
    await expect.poll(running, { timeout: 90_000 }).toMatchObject({ phase: 'ready', mode: 'remote', baseUrl: fixture.origin })
    const key = `aether.work.state.v1:${encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: fixture.origin }))}`
    await page.evaluate(({ key, task, model }) => {
      localStorage.setItem(key, JSON.stringify({
        tasks: [{ ...task, status: 'done', draft: '', mentions: [], createdAt: Date.now(), updatedAt: Date.now(), modelId: model, attachments: [], sources: [] }],
        activeTaskId: task.id, homeDraft: '', homeWorkspacePath: task.workspacePath,
      }))
      localStorage.setItem('aether.app.mode', 'work')
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 60 }))
    }, { key, task, model: resourceModel })
    await page.reload()
    await expect(page.locator('.work-task-heading h1')).toHaveText(task.title)
    await showCanvas(page)
    const toggle = page.getByTestId('toggle-canvas-workflow')
    await toggle.click()
    const drawer = page.getByTestId('canvas-media-workflow')
    const active = drawer.getByTestId('active-media-jobs-panel')
    const reconcile = drawer.getByTestId('reconcile-jobs-panel')
    const badge = drawer.getByTestId('ffmpeg-capability-badge')
    const guide = drawer.getByTestId('ffmpeg-system-install-guide')
    const recheck = drawer.getByRole('button', { name: '重新检测', exact: true })
    await expect(badge).toContainText('FFmpeg 状态未确认')
    await expect(drawer.getByTestId('ffmpeg-install-error')).toContainText('合成检测暂时失败')
    await expect(guide).toHaveCount(0)
    await expect(drawer.getByTestId('ffmpeg-one-click-install')).toHaveCount(0)
    await expect(drawer.getByTestId('ffmpeg-pick-directory')).toHaveCount(0)

    ffmpegStatus = 'unavailable'
    await recheck.click()
    await expect(badge).toContainText('FFmpeg 未就绪')
    await expect(drawer.getByTestId('ffmpeg-setup-banner')).toContainText('需要在远端主机安装 FFmpeg')
    await expect(guide).toHaveCount(0)

    const ffmpegReads = reads('export/capabilities')
    ffmpegStatus = 'ready'
    await recheck.click()
    await expect(badge).toContainText('FFmpeg 就绪 (libx264/AAC)')
    await expect(drawer.getByTestId('ffmpeg-install-error')).toHaveCount(0)
    expect(reads('export/capabilities')).toBeGreaterThan(ffmpegReads)

    await expect(active.getByRole('alert')).toContainText('作业列表暂时不可用')
    await drawer.getByTestId('workflow-tab-timeline').click()
    const output = drawer.getByLabel('导出文件名', { exact: true })
    await output.fill('unfinished-draft.mp4')
    await expect(drawer.getByText('r3 · 未保存', { exact: true })).toBeVisible()
    const graphReads = reads('graph')
    const jobReads = reads('jobs')
    jobsReadable = true
    await active.getByRole('button', { name: '刷新状态', exact: true }).click()
    await expect(active).toContainText('供应商处理中')
    await expect(active.getByRole('alert')).toHaveCount(0)
    expect(reads('jobs')).toBeGreaterThan(jobReads)
    expect(reads('graph')).toBe(graphReads)
    await expect(output).toHaveValue('unfinished-draft.mp4')

    const cancel = active.getByRole('button', { name: '取消作业', exact: true })
    await cancel.click()
    await expect.poll(() => heldCancel !== undefined).toBe(true)
    await expect(cancel).toBeDisabled()
    answer(heldCancel!, null, 502, '测试：取消请求未送达')
    heldCancel = undefined
    await expect(page.getByText('测试：取消请求未送达', { exact: true })).toBeVisible()
    await expect(cancel).toBeEnabled()
    await expect(active).toContainText('供应商处理中')
    await cancel.click()
    await expect(active).toContainText('已请求取消（等待供应商确认）')
    await expect(cancel).toHaveCount(0)
    await expect(page.getByText('作业已停止。', { exact: true })).toHaveCount(0)
    update(jobs[0], 'cancelled')
    await expect(page.getByText('作业已停止。', { exact: true })).toBeVisible()
    await expect(active).toHaveCount(0)

    const row = (id: string) => reconcile.locator('.canvas-workflow__row').filter({ has: page.getByRole('textbox', { name: `作业 ${id} 上游 request_id`, exact: true }) })
    const resume = row('resume-shot')
    const resumeId = resume.getByRole('textbox')
    const resumeButton = resume.getByRole('button', { name: '续查状态', exact: true })
    await expect(resumeButton).toBeDisabled()
    await resumeId.fill('   ')
    await expect(resumeButton).toBeDisabled()
    expect(writes().map(r => r.path)).toEqual([cancelPath, cancelPath])
    const timelineTab = drawer.getByTestId('workflow-tab-timeline')
    const close = drawer.getByRole('button', { name: '关闭短片工作流', exact: true })
    await resumeId.fill('  req-42  ')
    await page.keyboard.press('Tab')
    await expect(resumeButton).toBeFocused()
    await page.keyboard.press('Enter')
    await expect.poll(() => heldResume !== undefined).toBe(true)
    await expect(resumeButton).toBeDisabled()
    await expect(timelineTab).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(close).toBeFocused()
    answer(heldResume!, update(jobs[1], 'polling'))
    heldResume = undefined
    await expect(resume).toHaveCount(0)
    await expect(active).toContainText('供应商处理中')
    await expect(close).toBeFocused()

    const fail = row('failed-shot')
    const failButton = fail.getByRole('button', { name: '确认失败', exact: true })
    await fail.getByRole('textbox').fill('unused-request-id')
    await page.keyboard.press('Tab')
    await expect(fail.getByRole('button', { name: '续查状态', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(failButton).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(reconcile).toHaveCount(0)
    await expect(timelineTab).toBeFocused()
    await expect(output).toHaveValue('unfinished-draft.mp4')
    expect(writes().map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: 'POST', path: cancelPath, body: { sessionId: task.id } },
      { method: 'POST', path: cancelPath, body: { sessionId: task.id } },
      { method: 'POST', path: resumePath, body: { sessionId: task.id, action: 'resume_with_request_id', requestId: 'req-42' } },
      { method: 'POST', path: failPath, body: { sessionId: task.id, action: 'mark_failed' } },
    ])
    expect(reads('graph')).toBe(graphReads)
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()
    await expect(toggle).toBeFocused()

    await page.setViewportSize({ width: 700, height: 820 })
    await page.keyboard.press('Enter')
    await expect(drawer).toBeFocused()
    await expect(drawer).toHaveCSS('left', '10px')
    await expect(drawer).toHaveCSS('right', '10px')
    await expect(output).toHaveValue('unfinished-draft.mp4')
    const tabs = drawer.getByRole('tablist', { name: '短片工作流视图', exact: true })
    await expect(tabs.getByRole('tab')).toHaveCount(3)
    expect(await tabs.getByRole('tab').evaluateAll(nodes => nodes.map(node => node.scrollWidth - node.clientWidth)))
      .toEqual([0, 0, 0])
    await page.keyboard.press('Tab')
    await expect(drawer.getByRole('button', { name: '刷新工作流', exact: true })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(close).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(timelineTab).toBeFocused()
    const exportsTab = drawer.getByTestId('workflow-tab-exports')
    const graphTab = drawer.getByTestId('workflow-tab-graph')
    await page.keyboard.press('End')
    await expect(exportsTab).toBeFocused()
    await expect(exportsTab).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Home')
    await expect(graphTab).toBeFocused()
    await expect(graphTab).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowLeft')
    await expect(exportsTab).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(graphTab).toBeFocused()
    const video = drawer.locator('[data-workflow-node-id="video-shot"]')
    await video.locator('summary').click()
    const duration = video.getByRole('textbox', { name: '测试镜头 时长', exact: true })
    const presets = video.getByRole('button', { name: '测试镜头 时长预设', exact: true })
    await expect(duration).toBeVisible()
    await duration.focus()
    await page.keyboard.press('Tab')
    await expect(presets).toBeFocused()
    await page.keyboard.press('ArrowDown')
    const presetMenu = page.getByRole('menu', { name: '测试镜头 时长预设', exact: true })
    await expect(presetMenu).toBeVisible()
    await expect(presetMenu).toBeInViewport({ ratio: 0.95 })
    await page.keyboard.press('End')
    const tenSeconds = presetMenu.getByRole('menuitem', { name: '10s', exact: true })
    await expect(tenSeconds).toBeFocused()
    await info.attach('窄视口与镜头时长预设', { body: await page.screenshot(), contentType: 'image/png' })
    await page.keyboard.press('Enter')
    await expect(duration).toHaveValue('10s')
    await expect(presets).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(presetMenu).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(presetMenu).toBeHidden()
    await expect(presets).toBeFocused()
    await expect(drawer).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()
    await expect(toggle).toBeFocused()
    expect(writes()).toHaveLength(4)
    expect(fixture.errors).toEqual([])
    expect(pageErrors).toEqual([])
  } finally {
    heldCancel?.end()
    heldResume?.end()
    try { await desktop?.close() }
    finally {
      await fixture.close()
      removeFixture(fixtureDir, area)
    }
  }
})
