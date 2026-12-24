import { expect, test, type ElectronApplication } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBackgroundDesktop } from './fixtures/background-desktop'
import { entry, initializeProfile, isolatedEnv, root } from './fixtures/embedded-gateway'

const caseRoot = join(root, '.e2e-tmp', 'runtime-environment-settings')

test.describe('设置 -> 高级 -> 运行环境', () => {
  test.setTimeout(90_000)

  let app: ElectronApplication | null = null
  let fixture = ''

  test.beforeEach(async () => {
    mkdirSync(caseRoot, { recursive: true })
    fixture = mkdtempSync(join(caseRoot, 'run-'))
    await initializeProfile(fixture)
  })

  test.afterEach(async () => {
    if (app) {
      await app.close().catch(() => {})
      app = null
    }
    if (fixture) {
      rmSync(fixture, { recursive: true, force: true })
      fixture = ''
    }
  })

  test('展示 5 项本地工具链、支持搜索直达、平台安装指引与托管 FFmpeg 配置清理', async () => {
    const env = {
      ...isolatedEnv(fixture, 'file'),
      AETHER_FFMPEG_DISABLE_HOST_DISCOVERY: '1'
    }
    app = await launchBackgroundDesktop(root, entry, join(fixture, 'profile'), env)
    const page = await app.firstWindow()

    // 1. 打开设置面板
    await page.locator('.work-sidebar').getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await expect(settings).toBeVisible({ timeout: 20_000 })

    // 2. 通过设置搜索框输入 ffmpeg 直达「运行环境」分区
    const searchInput = settings.getByLabel('搜索设置')
    await searchInput.fill('ffmpeg')
    const hit = settings.getByText('FFmpeg 管理').first()
    await expect(hit).toBeVisible({ timeout: 10_000 })
    await hit.click()

    const envView = settings.getByTestId('runtime-env-view')
    await expect(envView).toBeVisible({ timeout: 10_000 })

    // 3. 验证 5 项工具链全部展示，Node.js 就绪，FFmpeg 未安装
    for (const id of ['node', 'python', 'git', 'ripgrep', 'ffmpeg']) {
      await expect(envView.getByTestId(`toolchain-row-${id}`)).toBeVisible({ timeout: 15_000 })
    }
    await expect(envView.getByTestId('toolchain-row-node')).toContainText('Node.js')
    await expect(envView.getByTestId('toolchain-row-ffmpeg')).toContainText('未安装')
    await expect(envView.getByTestId('env-ffmpeg-install')).toBeVisible()
    await expect(envView.getByTestId('env-ffmpeg-pick')).toBeVisible()
    await expect(envView.getByTestId('env-ffmpeg-clear')).toHaveCount(0)

    // 4. 展开平台系统全局安装指引
    const guideSummary = envView.locator('summary', { hasText: '系统全局安装指引' })
    await expect(guideSummary).toBeVisible()
    await guideSummary.click()
    await expect(envView.getByTestId('env-ffmpeg-system-guide')).toBeVisible()

    // 5. 模拟存在托管配置，重新检测后验证「移除托管配置」完整闭环
    const managedRoot = join(fixture, 'global', 'tools', 'ffmpeg')
    mkdirSync(managedRoot, { recursive: true })
    const cfgPath = join(managedRoot, 'config.json')
    writeFileSync(cfgPath, JSON.stringify({ ffmpegPath: join(managedRoot, 'bin', 'ffmpeg.exe') }), 'utf8')

    await envView.getByTestId('env-recheck-all').click()
    const clearBtn = envView.getByTestId('env-ffmpeg-clear')
    await expect(clearBtn).toBeVisible({ timeout: 10_000 })

    await clearBtn.click()
    const confirmBtn = page.getByRole('button', { name: '确认移除', exact: true })
    await expect(confirmBtn).toBeVisible({ timeout: 5_000 })
    await confirmBtn.click()

    await expect(clearBtn).toHaveCount(0, { timeout: 10_000 })
    expect(existsSync(cfgPath)).toBe(false)
  })
})
