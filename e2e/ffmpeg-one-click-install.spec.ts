/**
 * Real Electron E2E test for one-click FFmpeg installation from
 * Settings -> 高级 -> 运行环境 (RuntimeEnvironmentSettingsView).
 *
 * Isolates AETHER_GLOBAL_DIR and disables host PATH/location discovery so the
 * panel genuinely starts in FFmpeg "未安装" state, then serves a local zip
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
import { entry, initializeProfile, isolatedEnv, root } from './fixtures/embedded-gateway'
import { removeFixture } from './fixtures/work-image-session'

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

    await initializeProfile(fixtureDir)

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

  test('在运行环境设置中可取消下载和核验、重试安装，并即时检测本地 FFmpeg 目录', async () => {
    // 1. Open Settings -> 高级 -> 运行环境
    await page.locator('.work-sidebar').getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await expect(settings).toBeVisible({ timeout: 20_000 })
    const searchInput = settings.getByLabel('搜索设置')
    await searchInput.fill('ffmpeg')
    await settings.getByText('FFmpeg 管理').first().click()

    const envView = settings.getByTestId('runtime-env-view')
    await expect(envView).toBeVisible({ timeout: 15_000 })

    // 2. Initial state: FFmpeg not installed
    const ffmpegRow = envView.getByTestId('toolchain-row-ffmpeg')
    await expect(ffmpegRow).toContainText('未安装', { timeout: 15_000 })
    const recheck = envView.getByTestId('env-recheck-all')
    const pick = envView.getByTestId('env-ffmpeg-pick')
    const install = envView.getByTestId('env-ffmpeg-install')
    const progress = envView.getByTestId('env-ffmpeg-progress')
    const cancel = envView.getByTestId('env-ffmpeg-cancel')
    const setupError = envView.getByTestId('env-ffmpeg-error')
    const guide = envView.getByTestId('env-ffmpeg-system-guide')
    await expect(install).toBeVisible()
    await expect(pick).toBeVisible()
    await expect(recheck).toBeVisible()

    const desktop = app!
    const managed = join(globalDir, 'tools', 'ffmpeg')
    const ffName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    const fpName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
    const ffBin = join(managed, 'bin', ffName)
    const fpBin = join(managed, 'bin', fpName)
    const cfgPath = join(managed, 'config.json')
    const inspectFfmpeg = () => page.evaluate(async () => {
      const snap = await window.aether.engine.inspectLocalToolchains()
      return snap.tools.find(t => t.id === 'ffmpeg')
    })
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

    // 3. System global install guide visible when expanded
    const guideSummary = envView.locator('summary', { hasText: '系统全局安装指引' })
    await guideSummary.click()
    await expect(guide).toBeVisible()

    // 4. Recheck & invalid directory selection leave nothing installed
    await recheck.click()
    await expect(ffmpegRow).toContainText('未安装')
    await choose(null)
    await expect(pick).toBeEnabled()
    await expect(setupError).toHaveCount(0)
    assertNothingInstalled()
    const emptyDir = join(fixtureDir, 'empty-dir')
    mkdirSync(emptyDir, { recursive: true })
    await choose(emptyDir)
    await expect(setupError).toContainText('在所选目录中未找到')
    assertNothingInstalled()

    // 5. Cancel during download leaves nothing installed
    await install.click()
    await expect(progress).toContainText('正在下载 FFmpeg')
    await expect.poll(() => downloads).toBe(1)
    await cancel.click()
    await expect.poll(() => firstDownloadClosed).toBe(true)
    await expect(progress).toHaveCount(0)
    await expect(install).toBeEnabled()
    await expect(ffmpegRow).toContainText('未安装')
    assertNothingInstalled()

    // 6. Cancel during H.264/AAC verification leaves nothing installed
    await install.click()
    await expect(progress).toContainText('正在核验 H.264', { timeout: 60_000 })
    await expect.poll(() => desktop.evaluate(({ app }) =>
      typeof (app as typeof app & { e2eReleaseFfmpegVerification?: () => void }).e2eReleaseFfmpegVerification
    )).toBe('function')
    await cancel.click()
    await expect(progress).toHaveCount(0)
    await expect(ffmpegRow).toContainText('未安装')
    await expect(install).toBeEnabled()
    expect(downloads).toBe(2)
    assertNothingInstalled()

    // 7. Pick existing local FFmpeg directory -> immediately ready
    const localInstall = join(fixtureDir, 'pkg-stage', 'ffmpeg-mock-essentials')
    const localFfmpegPath = join(localInstall, 'bin', ffName)
    await choose(localInstall)
    await expect(ffmpegRow).toContainText('指定目录', { timeout: 30_000 })
    expect(await inspectFfmpeg()).toMatchObject({ available: true, source: 'configured', path: localFfmpegPath })
    expect(downloads).toBe(2)
    expect(existsSync(join(managed, 'bin'))).toBe(false)

    // 8. Broken config -> recheck detects not installed -> restore -> recheck ready
    const localConfiguration = readFileSync(cfgPath, 'utf8')
    const missingConfiguration = JSON.stringify({ ffmpegPath: ffBin, ffprobePath: fpBin })
    writeFileSync(cfgPath, missingConfiguration, 'utf8')
    await recheck.click()
    await expect(ffmpegRow).toContainText('未安装')

    writeFileSync(cfgPath, localConfiguration, 'utf8')
    await recheck.click()
    await expect(ffmpegRow).toContainText('指定目录', { timeout: 30_000 })
    expect(await inspectFfmpeg()).toMatchObject({ available: true, source: 'configured', path: localFfmpegPath })
    expect(downloads).toBe(2)

    // 9. One-click install succeeds, writes managed bin & config.json
    writeFileSync(cfgPath, missingConfiguration, 'utf8')
    await recheck.click()
    await expect(ffmpegRow).toContainText('未安装')
    await install.click()
    await expect(ffmpegRow).toContainText('按需托管', { timeout: 60_000 })
    expect(downloads).toBe(3)
    expect(statSync(ffBin).size).toBeGreaterThan(1024)
    expect(statSync(fpBin).size).toBeGreaterThan(1024)
    expect(JSON.parse(readFileSync(cfgPath, 'utf8'))).toMatchObject({ ffmpegPath: ffBin, ffprobePath: fpBin })
    expect(readdirSync(managed).sort()).toEqual(['bin', 'config.json'])
    expect(await inspectFfmpeg()).toMatchObject({ available: true, source: 'managed', path: ffBin })
  })
})
