/**
 * Real Electron + paired engine E2E test for one-click FFmpeg installation
 * from the Canvas Short-Film Workflow drawer.
 *
 * Isolates AETHER_GLOBAL_DIR and disables host PATH/location discovery so the
 * banner genuinely starts in "FFmpeg 未就绪" state, then serves a local zip
 * containing verified FFmpeg/FFprobe binaries over loopback HTTP. Checks that
 * cancellation during download or verification leaves no installation behind,
 * and covers platform-specific system install guides, manual re-detection and
 * directory selection without changing the host system.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, isolatedEnv, root, settingsPage } from './fixtures/embedded-gateway'
import {
  api,
  initializeImageProfile,
  nextRun,
  picker,
  removeFixture,
  send,
  work
} from './fixtures/work-image-session'
import { showCanvas } from './fixtures/work-ai-canvas'

const execFileAsync = promisify(execFile)
const caseRoot = join(root, '.e2e-tmp', 'ffmpeg-one-click')

function findHostFfmpegPair(): { ffmpegPath: string; ffprobePath: string } | null {
  const envFf = process.env.AETHER_FFMPEG_PATH?.trim()
  const envFp = process.env.AETHER_FFPROBE_PATH?.trim()
  if (envFf && envFp && existsSync(envFf) && existsSync(envFp)) {
    return { ffmpegPath: envFf, ffprobePath: envFp }
  }
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const mhCache = join(localAppData, 'mh', 'cache-v2', 'runtime')
    if (existsSync(mhCache)) {
      for (const item of readdirSync(mhCache)) {
        const ff = join(mhCache, item, 'media', 'ffmpeg.exe')
        const fp = join(mhCache, item, 'media', 'ffprobe.exe')
        if (existsSync(ff) && existsSync(fp)) return { ffmpegPath: ff, ffprobePath: fp }
      }
    }
    const wingetLinks = join(localAppData, 'Microsoft', 'WinGet', 'Links')
    const wff = join(wingetLinks, 'ffmpeg.exe')
    const wfp = join(wingetLinks, 'ffprobe.exe')
    if (existsSync(wff) && existsSync(wfp)) return { ffmpegPath: wff, ffprobePath: wfp }
  }
  return null
}

async function buildMockFfmpegZip(ffmpegPath: string, ffprobePath: string, dir: string): Promise<string> {
  const stageRoot = join(dir, 'pkg-stage')
  const binDir = join(stageRoot, 'ffmpeg-mock-essentials', 'bin')
  mkdirSync(binDir, { recursive: true })
  const ffName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const fpName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
  copyFileSync(ffmpegPath, join(binDir, ffName))
  copyFileSync(ffprobePath, join(binDir, fpName))

  const zipPath = join(dir, 'ffmpeg-release-essentials.zip')
  if (process.platform === 'win32') {
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    await execFileAsync(tar, ['-a', '-cf', zipPath, '-C', stageRoot, 'ffmpeg-mock-essentials'], { windowsHide: true })
  } else {
    await execFileAsync('zip', ['-qr', zipPath, 'ffmpeg-mock-essentials'], { cwd: stageRoot, windowsHide: true })
  }
  return zipPath
}

test.describe('FFmpeg 一键安装与自动发现', () => {
  test.describe.configure({ mode: 'serial' })
  test.setTimeout(180_000)

  let fixturesDir = ''
  let fixtureDir = ''
  let globalDir = ''
  let mockServer: Server | null = null
  let mockOrigin = ''
  let downloads = 0
  let firstDownloadClosed = false
  let app: ElectronApplication | null = null
  let page: Page

  test.beforeAll(async () => {
    const hostPair = findHostFfmpegPair()
    test.skip(!hostPair, '未在测试主机找到可用于构造本地离线测试包的 FFmpeg/FFprobe')

    fixturesDir = join(caseRoot, 'fixtures')
    mkdirSync(fixturesDir, { recursive: true })
    fixtureDir = mkdtempSync(join(fixturesDir, 'run-'))
    globalDir = join(fixtureDir, 'global')
    mkdirSync(globalDir, { recursive: true })

    await initializeImageProfile(fixtureDir)

    const zipPath = await buildMockFfmpegZip(hostPair!.ffmpegPath, hostPair!.ffprobePath, fixtureDir)
    const zipBytes = readFileSync(zipPath)

    mockServer = createServer((req, res) => {
      if (req.url === '/ffmpeg-release-essentials.zip') {
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(zipBytes.length),
        })
        if (++downloads === 1) {
          res.once('close', () => { firstDownloadClosed = !res.writableEnded })
          res.write(zipBytes.subarray(0, 4096))
        } else res.end(zipBytes)
        return
      }
      if (req.method === 'POST' && req.url === '/openai/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-ff-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'ff-test-chat',
          choices: [{ index: 0, delta: { role: 'assistant', content: '会话已就绪。' }, finish_reason: null }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-ff-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'ff-test-chat',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise<void>(resolve => mockServer!.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockServer.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock server')
    mockOrigin = `http://127.0.0.1:${addr.port}`

    const env: Record<string, string> = {
      ...isolatedEnv(fixtureDir, 'sqlite'),
      AETHER_GLOBAL_DIR: globalDir,
      AETHER_FFMPEG_DISABLE_HOST_DISCOVERY: '1',
      AETHER_FFMPEG_DOWNLOAD_URL: `${mockOrigin}/ffmpeg-release-essentials.zip`,
    }
    delete env.AETHER_FFMPEG_PATH
    delete env.AETHER_FFPROBE_PATH

    app = await launchBackgroundDesktop(root, entry, join(fixtureDir, 'profile'), env, join(__dirname, 'fixtures/ffmpeg-verification-gate.cjs'))
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 930 })
    await expect.poll(
      () => page.evaluate(async () => {
        const s = await window.aether?.engine.getSnapshot()
        return s?.phase === 'ready' && s.mode === 'embedded' && !!s.pid && !s.adopted
      }),
      { timeout: 90_000 }
    ).toBe(true)
  })

  test.afterAll(async () => {
    if (app) {
      await app.evaluate(({ app }) => {
        (app as typeof app & { e2eReleaseFfmpegVerification?: () => void }).e2eReleaseFfmpegVerification?.()
      }).catch(() => {})
      await app.close().catch(() => {})
      app = null
    }
    if (mockServer) {
      mockServer.closeAllConnections()
      await new Promise<void>(resolve => mockServer!.close(() => resolve()))
      mockServer = null
    }
    if (fixtureDir && existsSync(fixtureDir)) removeFixture(fixtureDir, fixturesDir)
  })

  test('可取消下载和核验、重试安装，并即时检测本地 FFmpeg 目录', async () => {
    // 1. Add a lightweight mock chat model so we can open an active session & AI Canvas
    const settings = await settingsPage(page)
    await settings.getByRole('button', { name: '添加模型', exact: true }).click()
    const chatDialog = page.getByRole('dialog', { name: '添加模型', exact: true })
    await chatDialog.getByRole('radiogroup', { name: '模型类型' }).getByRole('radio', { name: '对话', exact: true }).click()
    await chatDialog.getByRole('button', { name: '供应商', exact: true }).click()
    await page.getByRole('menu', { name: '供应商', exact: true }).getByRole('menuitem', { name: 'OpenAI 兼容', exact: true }).click()
    await chatDialog.getByLabel('显示名称').fill('FFmpeg 测试对话')
    await chatDialog.getByLabel('模型 ID').fill('ff-test-chat')
    await chatDialog.getByLabel('接口地址').fill(`${mockOrigin}/openai/v1`)
    await chatDialog.getByLabel('API Key').fill('sk-ff-test-key-123456')
    await chatDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(chatDialog).toBeHidden({ timeout: 15_000 })

    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(settings).toBeHidden()
    await picker(page).click()
    await page.getByRole('menu', { name: '使用的模型', exact: true }).getByRole('menuitem', { name: /FFmpeg 测试对话|ff-test-chat/ }).click()

    await send(page, '初始化画布短片会话', true)
    const activeTask = work(page).locator('.work-sidebar__task-row[data-selected="true"]')
    await expect(activeTask).toHaveCount(1, { timeout: 15_000 })
    const sessionId = (await activeTask.getAttribute('data-task-id'))!
    await nextRun(page, sessionId, undefined, () => [])

    // 2. Open AI Canvas -> Short-film workflow drawer
    await showCanvas(page)
    await page.getByTestId('toggle-canvas-workflow').click()
    const workflow = page.getByTestId('canvas-media-workflow')
    await expect(workflow).toBeVisible({ timeout: 20_000 })

    // 3. Initial state: FFmpeg not ready + one-click install banner visible
    await expect(workflow.getByTestId('ffmpeg-capability-badge')).toContainText('FFmpeg 未就绪', { timeout: 15_000 })
    await expect(workflow.getByTestId('ffmpeg-setup-banner')).toBeVisible()
    await expect(workflow.getByTestId('ffmpeg-one-click-install')).toBeVisible()
    await expect(workflow.getByTestId('ffmpeg-pick-directory')).toBeVisible()
    await expect(workflow.getByTestId('ffmpeg-recheck')).toBeVisible()

    const desktop = app!
    const badge = workflow.getByTestId('ffmpeg-capability-badge')
    const banner = workflow.getByTestId('ffmpeg-setup-banner')
    const check = workflow.getByTestId('ffmpeg-recheck')
    const pick = workflow.getByTestId('ffmpeg-pick-directory')
    const install = workflow.getByTestId('ffmpeg-one-click-install')
    const progress = workflow.getByTestId('ffmpeg-install-progress')
    const cancel = workflow.getByTestId('ffmpeg-cancel-install')
    const setupError = workflow.getByTestId('ffmpeg-install-error')
    const guide = workflow.getByTestId('ffmpeg-system-install-guide')
    const managed = join(globalDir, 'tools', 'ffmpeg')
    const ffName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    const fpName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
    const ffBin = join(managed, 'bin', ffName)
    const fpBin = join(managed, 'bin', fpName)
    const cfgPath = join(managed, 'config.json')
    const installed = () => api<{ available: boolean; source?: string; ffmpegPath?: string }>(page, '/media/export/capabilities')
    const choose = async (directory: string | null): Promise<void> => {
      await desktop.evaluate(({ app, dialog }, selected) => {
        const fixture = app as typeof app & { e2eFfmpegPicks: number }
        fixture.e2eFfmpegPicks = 0
        dialog.showOpenDialog = async () => {
          ++fixture.e2eFfmpegPicks
          return selected ? { canceled: false, filePaths: [selected] } : { canceled: true, filePaths: [] }
        }
      }, directory)
      await pick.click()
      await expect.poll(() => desktop.evaluate(({ app }) => (app as typeof app & { e2eFfmpegPicks: number }).e2eFfmpegPicks)).toBe(1)
    }
    const assertNothingInstalled = (): void => {
      expect(existsSync(cfgPath)).toBe(false)
      expect(existsSync(join(managed, 'bin'))).toBe(false)
      expect(existsSync(managed) ? readdirSync(managed) : []).toEqual([])
    }

    const refresh = workflow.getByRole('button', { name: '刷新工作流', exact: true })
    try {
      for (const [platform, label, instruction] of [
        ['Win32', 'Windows', '「系统变量」的 Path'],
        ['Linux x86_64', 'Linux', 'sudo apt install ffmpeg'],
        ['MacIntel', 'macOS', '/usr/local/bin'],
      ]) {
        await page.evaluate(value => { Object.defineProperty(navigator, 'platform', { configurable: true, value }) }, platform)
        await refresh.click()
        await expect(guide).toContainText(`${label} 系统安装指引`)
        await expect(guide).toContainText(instruction)
        await expect(guide).toContainText('装好后点击「重新检测」')
      }
    } finally {
      await page.evaluate(() => { Reflect.deleteProperty(navigator, 'platform') })
    }

    await check.click()
    await expect(page.getByText('仍未检测到可用的 FFmpeg。', { exact: true })).toBeVisible()
    await expect(badge).toContainText('FFmpeg 未就绪')
    await choose(null)
    await expect(pick).toBeEnabled()
    await expect(setupError).toHaveCount(0)
    assertNothingInstalled()
    await choose(join(fixtureDir, 'workspace'))
    await expect(setupError).toContainText('在所选目录中未找到')
    assertNothingInstalled()

    await install.click()
    await expect(progress).toContainText('正在下载 FFmpeg')
    await expect.poll(() => downloads).toBe(1)
    await cancel.click()
    await expect.poll(() => firstDownloadClosed).toBe(true)
    await expect(progress).toHaveCount(0)
    await expect(install).toBeEnabled()
    await expect(badge).toContainText('FFmpeg 未就绪')
    assertNothingInstalled()

    await install.click()
    await expect(progress).toContainText('正在核验 H.264', { timeout: 60_000 })
    await expect.poll(() => desktop.evaluate(({ app }) =>
      typeof (app as typeof app & { e2eReleaseFfmpegVerification?: () => void }).e2eReleaseFfmpegVerification
    )).toBe('function')
    await cancel.click()
    await expect(progress).toHaveCount(0)
    await expect(badge).toContainText('FFmpeg 未就绪')
    await expect(install).toBeEnabled()
    expect(downloads).toBe(2)
    assertNothingInstalled()

    const localInstall = join(fixtureDir, 'pkg-stage', 'ffmpeg-mock-essentials')
    const localFfmpegPath = join(localInstall, 'bin', ffName)
    await choose(localInstall)
    await expect(badge).toContainText('FFmpeg 就绪', { timeout: 30_000 })
    await expect(banner).toHaveCount(0)
    expect(await installed()).toMatchObject({ available: true, source: 'configured', ffmpegPath: localFfmpegPath })
    expect(downloads).toBe(2)
    expect(existsSync(join(managed, 'bin'))).toBe(false)

    const localConfiguration = readFileSync(cfgPath, 'utf8')
    const missingConfiguration = JSON.stringify({ ffmpegPath: ffBin, ffprobePath: fpBin })
    writeFileSync(cfgPath, missingConfiguration, 'utf8')
    await refresh.click()
    await expect(badge).toContainText('FFmpeg 未就绪')
    await expect(guide).toBeVisible()

    // Restore the known-good path without changing the host's installation or PATH.
    writeFileSync(cfgPath, localConfiguration, 'utf8')
    await check.click()
    await expect(badge).toContainText('FFmpeg 就绪', { timeout: 30_000 })
    await expect(guide).toHaveCount(0)
    expect(await installed()).toMatchObject({ available: true, source: 'configured', ffmpegPath: localFfmpegPath })
    expect(downloads).toBe(2)

    writeFileSync(cfgPath, missingConfiguration, 'utf8')
    await refresh.click()
    await expect(badge).toContainText('FFmpeg 未就绪')
    await install.click()
    await expect(badge).toContainText('FFmpeg 就绪', { timeout: 60_000 })
    await expect(banner).toHaveCount(0)
    expect(downloads).toBe(3)
    expect(statSync(ffBin).size).toBeGreaterThan(1024)
    expect(statSync(fpBin).size).toBeGreaterThan(1024)
    expect(JSON.parse(readFileSync(cfgPath, 'utf8'))).toMatchObject({ ffmpegPath: ffBin, ffprobePath: fpBin })
    expect(readdirSync(managed).sort()).toEqual(['bin', 'config.json'])
    expect(await installed()).toMatchObject({ available: true, source: 'configured', ffmpegPath: ffBin })
  })
})
