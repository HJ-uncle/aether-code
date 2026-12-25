/** Static HTML reference in a real headless browser. No Electron, accounts or engine process. */
import { test, expect, chromium, type Browser, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const root = path.resolve(__dirname, '..')
const site = path.join(root, 'docs/plugin-api/dist')
const href = (file = 'index.html') => pathToFileURL(path.join(site, file)).href
let browser: Browser
const channel = process.env.AETHER_DOCS_BROWSER_CHANNEL ?? (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ? 'msedge' : undefined)
test.beforeAll(async () => { browser = await chromium.launch({ channel, headless: true }) })
test.afterAll(async () => { await browser?.close() })

async function open(page: Page, file = 'index.html'): Promise<void> {
  await page.goto(href(file))
  await expect(page.locator('main h1')).toBeVisible()
}

test('多模态对话：同轮图片复用与请求预算', async () => {
  const page = await browser.newPage({ javaScriptEnabled: false })
  try {
    await open(page, 'multimedia.html')
    await expect(page.locator('body')).toContainText('8 张、合计 6 MiB 为目标')
    await expect(page.locator('body')).toContainText('单次请求图片合计最多 9 MiB')
    await expect(page.locator('body')).toContainText('同版本、同精度的图片不会重复插入像素')
    await expect(page.locator('body')).toContainText('历史图最多 4 张、合计 2 MiB')
    await expect(page.locator('body')).toContainText('默认启用跨轮图片复用')
    await expect(page.locator('body')).toContainText('压缩上下文时默认保留最多 8 条图片索引')
    await expect(page.locator('body')).toContainText(/AETHER_IMAGE_CONTEXT_POLICY。未设置或留空时使用 adaptive.*stable.*legacy/)
  } finally { await page.close() }
})

test('出图模型委托与参考图编辑：离线参考区分输入框提交、图像来源和用户画布', async () => {
  const page = await browser.newPage({ javaScriptEnabled: false })
  try {
    await open(page, 'platform.html')
    await expect(page.locator('#models-list + p')).toContainText('独立图像生成模型不会出现在此列表')
    await expect(page.getByText('传入独立图像生成模型会被拒绝', { exact: false })).toHaveCount(1)
    await expect(page.getByText('独立图像生成模型不能运行 Agent', { exact: false })).toHaveCount(1)
    await open(page, 'page.html')
    const image = page.getByRole('row').filter({ hasText: '出图与参考图' })
    await expect(image).toContainText('当前出图模型')
    await expect(image).toContainText('输入框的主模型保持不变')
    await expect(image).toContainText('主模型无需具备视觉能力')
    await expect(image).toContainText('最多 4 张')
    await expect(image.locator('kbd')).toHaveText('@')
    await expect(image).toContainText('仅列在历史中的图片不会随消息发送')
    await expect(image).toContainText('引用本身不算编辑描述')
    await expect(image).toContainText('排到下一轮')
    await expect(image).toContainText('不应在等待图片时反复提交')
    await expect(image).toContainText('不能通过输入框替换')
    const canvas = page.getByRole('row').filter({ hasText: 'AI 画布与底图' })
    await expect(canvas).toContainText('绘制连线')
    await expect(canvas).toContainText('「加入会话」只把所选原图加入用户草稿，不会发送')
    await expect(canvas).toContainText('配套引擎支持时，用户可用「设为本轮底图」')
    await expect(canvas).toContainText('只更新草稿不发送；普通参考图不等于底图')
    await expect(canvas).toContainText('若底图原件失效，提交会被拦住')
    await expect(canvas).toContainText('不能代用户指定底图')
    const batch = page.getByRole('row').filter({ hasText: '连续分镜出图' })
    await expect(batch).toContainText('一张主图和可滚动的缩略图')
    await expect(batch).toContainText('本帧请求耗时、整批出图工具耗时与本轮耗时分开显示')
    await expect(batch).toContainText('Token 是本轮会话用量，可能含估算，不是单张图片的用量')
    const media = page.getByRole('row').filter({ hasText: 'MP4 / WAV 与文档交付' })
    await expect(media).toContainText('编码受支持的 MP4 和 WAV 可播放和拖动进度')
    await expect(media).toContainText('下载保存的是发布时的原件')
    await expect(media).toContainText('单件读取上限为 32 MiB')
    await expect(media).toContainText('输入框 API 不控制播放或下载，不提供音视频生成接口')
    await expect(media).toContainText('定位到当前会话的媒体卡片')
    await expect(media).toContainText('可直接在画布上播放、拖动进度')
    await expect(media).toContainText('未记录的提示词不从相邻消息推测')
    await expect(media).toContainText('附加操作在悬停或键盘聚焦时显示')
    await expect(media).toContainText('「成果」列表不会默认打开排在第一位的媒体，点文件名即可预览')
    await expect(media).toContainText('关闭预览会停止播放，移除画布卡片不会删除')
    await expect(media).toContainText('插件不能读取画布媒体详情或控制画布播放')
  } finally { await page.close() }
})

test('默认出图和自动画布：没有手选前置步骤，编辑记录按实际输入连线', async () => {
  const page = await browser.newPage({ javaScriptEnabled: false })
  try {
    await open(page, 'page.html')
    const model = page.getByRole('row').filter({ hasText: '出图与参考图' })
    await expect(model).toContainText('首次添加图像模型时自动选定')
    await expect(model).toContainText('全部不可用时不调用出图工具')
    const canvas = page.getByRole('row').filter({ hasText: 'AI 画布与底图' })
    await expect(canvas).toContainText('无需手动加入')
    await expect(canvas).toContainText('独立出图不会连到上一张')
    await expect(canvas).toContainText('「在画布中查看」定位对应图片')
    await expect(canvas).toContainText('「加入会话」只把所选原图加入用户草稿，不会发送')
  } finally { await page.close() }
})

test('输入框提交的回执说明可通过离线深链查看，含模型失效时的草稿处理', async () => {
  const context = await browser.newContext({ javaScriptEnabled: false })
  const page = await context.newPage()
  try {
    await page.goto(`${href('page.html')}#composer`)
    await expect(page.locator('h2:target')).toHaveText('ui.composer')
    const submit = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'ui.composer.submit()', exact: true }) })
    await expect(submit).toContainText('{ dispatched: true }')
    await expect(submit).toContainText('不是模型接收请求的回执')
    const recovery = page.locator('main li').filter({ hasText: '模型已不可用' })
    await expect(recovery).toContainText('保留草稿')
    await expect(recovery).toContainText('在模型设置中修复原记录')
    await expect(recovery).toContainText('重新选择')
    await expect(recovery).toContainText('不会改用其他模型')
  } finally { await context.close() }
})

test('模型清单导入在用户设置中确认，不扩展插件的模型读取权限', async () => {
  const page = await browser.newPage({ javaScriptEnabled: false })
  try {
    await open(page, 'permissions.html')
    const permission = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'models.read', exact: true }) })
    await expect(permission).toContainText('用户可只选其中几项')
    await expect(permission).toContainText('不能读取配置文件、模型清单原文或网关凭据')
  } finally { await page.close() }
})

test('全部 HTML 离线可读，5 分栏顶栏、导航与页内链接有效，内容无需 JavaScript', async () => {
  const context = await browser.newContext({ javaScriptEnabled: false })
  const page = await context.newPage()
  try {
    const htmlFiles = fs.readdirSync(site).filter(name => name.endsWith('.html'))
    expect(htmlFiles.length).toBe(32)
    for (const file of htmlFiles) {
      await open(page, file)
      await expect(page.locator('main h1')).toHaveCount(1)
      await expect(page.locator('nav[aria-label="文档分区"] [aria-current="true"]')).toHaveCount(1)
      await expect(page.locator('nav[aria-label="文档导航"] [aria-current="page"]')).toHaveCount(1)
      const broken = await page.locator('a[href]').evaluateAll(links => links.flatMap(node => {
        const link = node as HTMLAnchorElement
        if (link.pathname === location.pathname && link.hash && !document.getElementById(decodeURIComponent(link.hash.slice(1)))) return [link.getAttribute('href')]
        return []
      }))
      expect(broken).toEqual([])
    }
    await open(page)
    const topNav = page.getByRole('navigation', { name: '文档分区', exact: true })
    for (const [label, pattern] of [
      ['快速上手', /index\.html$/],
      ['模型', /models-overview\.html$/],
      ['配置', /config-hierarchy\.html$/],
      ['能力扩展', /ext-mcp\.html$/],
      ['Aether 插件', /plugin-overview\.html$/]
    ] as const) {
      await topNav.getByRole('link', { name: label, exact: true }).click()
      await expect(page).toHaveURL(pattern)
      await expect(topNav.getByRole('link', { name: label, exact: true })).toHaveAttribute('aria-current', 'true')
    }
    await page.getByRole('navigation', { name: '文档导航', exact: true }).getByRole('link', { name: '平台 API', exact: true }).click()
    await expect(page).toHaveURL(/platform\.html$/)
    await expect(page.locator('#agents-run')).toBeAttached()
  } finally { await context.close() }
})

test('搜索「打开本机文件」可找到只读预览和定位的权限说明', async () => {
  const page = await browser.newPage()
  try {
    await open(page)
    await page.locator('#search-open').click()
    const dialog = page.getByRole('dialog', { name: /搜索/ })
    await dialog.getByRole('combobox').or(dialog.getByRole('searchbox')).fill('打开本机文件')
    await dialog.locator('a[href="workspace-tools.html#file-tree-and-open-with"]').click()
    await expect(page.locator('h2:target')).toHaveText('工作区文件树与外部打开')
    const localPreview = page.getByRole('listitem').filter({ hasText: '工作区外本机文件' })
    await expect(localPreview).toContainText('打开本机文件（只读预览）')
    await expect(localPreview).toContainText('本地引擎下，打开工作区外的普通本机文件（非敏感凭据目录）可直接读写与自由编辑')
    await expect(localPreview).toContainText('连接远端引擎时仍保持严格工作区隔离：区外文件不可直接读写')
    await expect(localPreview).toContainText('通过本机文件选择器单文件只读授权，不上传、不授权目录')
    await expect(page.getByRole('listitem').filter({ hasText: '本机文件定位' })).toContainText('远端工作区条目不会交给本机资源管理器')
  } finally { await page.close() }
})

test('搜索支持跨分栏、分栏筛选、中文需求、键盘选择、空结果与关闭后恢复焦点', async () => {
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await open(page)
    await page.keyboard.press('Control+k')
    const dialog = page.getByRole('dialog', { name: /搜索/ })
    await expect(dialog).toBeVisible()
    const input = dialog.getByRole('combobox').or(dialog.getByRole('searchbox'))
    await expect(dialog.locator('a[href]').filter({ hasText: '插件清单' }).first()).toBeVisible()
    await input.fill('agents.run')
    await expect(dialog.locator('a[href]').filter({ hasText: 'agents.run' }).first()).toBeVisible()
    await expect(dialog.locator('a[href]').first()).toHaveAttribute('href', 'platform.html#agents-run')
    await expect(dialog.locator('a[href]').first()).toContainText('Aether 插件')
    await dialog.getByRole('button', { name: '仅快速上手', exact: true }).click()
    await expect(dialog).toContainText(/没有|未找到/)
    await dialog.getByRole('button', { name: '全部文档', exact: true }).click()
    await expect(dialog.locator('a[href]').first()).toHaveAttribute('href', 'platform.html#agents-run')
    await page.keyboard.press('ArrowDown')
    await expect(input).toHaveAttribute('aria-activedescendant', 'search-result-1')
    await page.keyboard.press('ArrowUp')
    await expect(input).toHaveAttribute('aria-activedescendant', 'search-result-0')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/platform\.html#agents-run$/)
    await page.locator('#search-open').click()
    await input.fill('剪贴板')
    await expect(dialog.locator('a[href]').filter({ hasText: /剪贴板|clipboard/ }).first()).toBeVisible()
    await input.fill('轻任务模型')
    await expect(dialog.locator('a[href^="models-overview.html"]').first()).toBeVisible()
    await input.fill('模型能力发现')
    await expect(dialog.locator('a[href="models-providers.html#model-capability-discovery"]')).toBeVisible()
    await input.fill('像素尺寸预设')
    await expect(dialog.locator('a[href="models-providers.html#media-resolution"]')).toBeVisible()
    await input.fill('OpenAI Responses')
    await expect(dialog.locator('a[href="models-providers.html#api-formats"]')).toBeVisible()
    await input.fill('分支分隔线')
    await expect(dialog.locator('a[href="collaboration.html#fork-behavior"]')).toBeVisible()
    await input.fill('subagent_cancel')
    await expect(dialog.locator('a[href="ext-agents-automation.html#subagent-async-controls"]')).toBeVisible()
    await input.fill('write_command_stdin')
    await expect(dialog.locator('a[href="ext-tools-cli.html#command-jobs"]')).toBeVisible()
    await input.fill('Aether Code')
    await expect(dialog.locator('a[href="ext-agents-automation.html#agent-sources"]')).toBeVisible()
    await input.fill('待确认工具范围')
    await expect(dialog.locator('a[href="ext-agents-automation.html#execution-targets"]')).toBeVisible()
    await input.fill('仅策略代理')
    await expect(dialog.locator('a[href="config-security.html#network-policy"]')).toBeVisible()
    await input.fill('允许本轮构建')
    await expect(dialog.locator('a[href="config-security.html#network-policy"]')).toBeVisible()
    await input.fill('接力会话')
    await expect(dialog.locator('a[href="workflow.html#peer-mesh"]')).toBeVisible()
    await input.fill('自动会话标题')
    await expect(dialog.locator('a[href="workflow.html#automatic-session-title"]')).toBeVisible()
    await input.fill('合并发送')
    await expect(dialog.locator('a[href="workflow.html#next-turn-queue"]')).toBeVisible()
    await expect(dialog.locator('a[href="review-and-studio.html#followup-and-queue"]')).toBeVisible()
    await input.fill('源码变更保护')
    await expect(dialog.locator('a[href^="config-workspace.html"]').first()).toBeVisible()
    await input.fill('打开新工作区')
    await expect(dialog.locator('a[href="config-workspace.html#workspace-recovery"]')).toBeVisible()
    await input.fill('添加工作区')
    await expect(dialog.locator('a[href="config-workspace.html#add-workspace"]')).toBeVisible()
    await input.fill('快捷键默认表')
    await expect(dialog.locator('a[href^="config-workbench.html"]').first()).toBeVisible()
    await input.fill('启动期锁死键')
    await expect(dialog.locator('a[href^="config-env-cli.html"]').first()).toBeVisible()
    await input.fill('家庭子账号')
    await expect(dialog.locator('a[href^="config-account.html"]').first()).toBeVisible()
    await input.fill('代码图')
    await expect(dialog.locator('a[href^="ext-tools-cli.html"]').first()).toBeVisible()
    await input.fill('聊天网页链接')
    await expect(dialog.locator('a[href="dev-workspace.html#browser-features"]')).toBeVisible()
    await input.fill('图片标注')
    await expect(dialog.locator('a[href^="review-and-studio.html"]').first()).toBeVisible()
    await input.fill('参考快照')
    await expect(dialog.locator('a[href^="multimedia.html"]').first()).toBeVisible()
    await input.fill('交付超限时取用原件')
    await expect(dialog.locator('a[href="multimedia.html#delivery-original-fallback"]').first()).toBeVisible()
    await input.fill('主预览和缩略条')
    await expect(dialog.locator('a[href^="multimedia.html"]').first()).toBeVisible()
    await input.fill('画布视频预览')
    await expect(dialog.locator('a[href="multimedia.html#canvas-playback-and-shortcuts"]').first()).toBeVisible()
    await input.fill('统一的音频播放器')
    await expect(dialog.locator('a[href="multimedia.html#canvas-playback-and-shortcuts"]').first()).toBeVisible()
    await input.fill('音频播放选项')
    await expect(dialog.locator('a[href="multimedia.html#canvas-playback-and-shortcuts"]').first()).toBeVisible()
    await input.fill('Windows 安装与数字签名')
    await expect(dialog.locator('a[href="index.html#windows-install-signature"]')).toBeVisible()
    await input.fill('zzzz-no-such-reference-598231')
    await expect(dialog).toContainText(/没有|未找到/)
    await page.keyboard.press('Escape')
    await expect(dialog).not.toBeVisible()
    await expect(page.locator('#search-open')).toBeFocused()
    await expect(page.locator('body')).not.toHaveAttribute('data-search-open', 'true')
    expect(errors).toEqual([])
  } finally { await context.close() }
})

test('搜索子代理进度可查看主会话展示规则和历史保留说明', async () => {
  const page = await browser.newPage()
  try {
    await open(page)
    await page.locator('#search-open').click()
    const dialog = page.getByRole('dialog', { name: /搜索/ })
    await dialog.getByRole('combobox').or(dialog.getByRole('searchbox')).fill('子代理进度')
    await dialog.locator('a[href="collaboration.html#subagent-progress"]').click()
    await expect(page.locator('h2:target')).toHaveText('在主会话查看子代理进度')
    await expect(page.locator('#subagent-progress + p')).toContainText(/名称、状态和耗时.*展开查看执行过程/)
    const visibility = page.locator('#subagent-progress + p + p')
    await expect(visibility).toContainText(/不展示内部回执、协议 JSON.*直接汇报.*异常.*简短提示/)
    await expect(visibility).toContainText(/正常运行、恢复会话、查看历史和继续任务.*不会删除历史记录/)
    await page.locator('#subagent-progress + p a').click()
    await expect(page.locator('h3:target')).toHaveAttribute('id', 'subagent-observatory')
  } finally { await page.close() }
})

test('异步协作工具：成员分页、待处理消息与临时排队的说明', async () => {
  const page = await browser.newPage()
  try {
    await open(page, 'ext-agents-automation.html')
    const tools = page.locator('#subagent-async-controls + ul')
    await expect(tools.getByRole('listitem').filter({ hasText: '排队不等于已读' })).toContainText(/queued.*内存队列.*重启后不会恢复/)
    await tools.getByRole('link', { name: '协作工具的查询示例' }).click()
    await expect(page).toHaveURL(/platform\.html#agents-file-reading$/)
    const queries = page.locator('#agents-file-reading + ul')
    await expect(queries.getByRole('listitem').filter({ hasText: '协作成员分页' })).toContainText(/subagent_participants.*16 个子会话.*64 个.*nextCursor/)
    await expect(queries.getByRole('listitem').filter({ hasText: '待处理消息' })).toContainText(/subagent_inbox.*不含正文.*hasMore.*不提供.*nextCursor/)
    await open(page, 'workflow.html')
    const followups = page.getByRole('listitem').filter({ hasText: '排队中，将在本步后加入' })
    await expect(followups).toContainText(/引擎重启后不会恢复.*请求超时，结果尚未确认/)
  } finally { await page.close() }
})

test('共享素材库：搜索直达跨工作区选图与旧素材复制说明，排队仍选用入队原图', async () => {
  const page = await browser.newPage()
  try {
    await open(page)
    await page.locator('#search-open').click()
    const dialog = page.getByRole('dialog', { name: /搜索/ })
    await dialog.getByRole('combobox').or(dialog.getByRole('searchbox')).fill('共享素材库')
    await dialog.locator('a[href="multimedia.html#project-material-library"]').click()
    await expect(page.locator('h2:target')).toHaveText('共享素材库')
    await expect(page.getByText(/绑定不同项目的会话与临时工作区的会话都能使用共享素材/)).toContainText('也不会共享未收藏的产物或草稿')
    const choice = page.getByRole('listitem').filter({ hasText: '显式选图' })
    await expect(choice).toContainText(/普通文字.*不会自动取图/)
    await expect(page.getByRole('listitem').filter({ hasText: '自定义标签与多维筛选' })).toContainText(/同时包含全部所选标签.*旧版客户端.*不会清除新版保存的标签/)
    await expect(page.getByText('两个 @ 选图入口仍只按名称或别名匹配，不使用标签筛选。')).toBeVisible()
    await expect(page.getByRole('listitem').filter({ hasText: '复制旧素材' })).toContainText(/复制到共享库.*不会覆盖/)
    await page.getByRole('link', { name: '排到下一轮', exact: true }).click()
    await expect(page.locator('h3:target')).toHaveAttribute('id', 'next-turn-queue')
    const queued = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: '素材库的参考图', exact: true }) })
    await expect(queued).toContainText(/更换主图.*仍使用入队时的图/)
    await open(page, 'page.html')
    const imageMode = page.getByRole('row').filter({ hasText: '出图与参考图' })
    await imageMode.getByRole('link', { name: '素材库', exact: true }).click()
    await expect(page.locator('h2:target')).toHaveAttribute('id', 'project-material-library')
  } finally { await page.close() }
})

test('交互状态契约：链接、卡片、按钮、选中与键盘焦点互不干扰', async () => {
  const context = await browser.newContext({ colorScheme: 'light', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const tokenColor = (name: string) => page.evaluate(token => {
    const canvas = document.createElement('canvas')
    const brush = canvas.getContext('2d')!
    brush.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(token).trim()
    brush.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = brush.getImageData(0, 0, 1, 1).data
    return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a / 255})`
  }, name)
  const visibleFocus = async (selector: string) => {
    const target = page.locator(selector).first()
    await expect(target).toBeFocused()
    expect(await target.evaluate(node => node.matches(':focus-visible'))).toBe(true)
    const focusColor = await tokenColor('--focus')
    await expect.poll(() => target.evaluate(node => {
      const style = getComputedStyle(node)
      return { style: style.outlineStyle, width: parseFloat(style.outlineWidth), color: style.outlineColor }
    })).toEqual({ style: 'solid', width: 2, color: focusColor })
    return target
  }
  try {
    await open(page, 'index.html')
    const inline = page.locator('.prose p a').first()
    await inline.hover()
    await expect.poll(() => inline.evaluate(node => getComputedStyle(node).textDecorationLine)).toContain('underline')

    const card = page.locator('.prose a.feature-card').first()
    await card.hover()
    await expect.poll(() => card.evaluate(node => getComputedStyle(node).textDecorationLine)).toBe('none')
    await expect.poll(() => card.evaluate(node => getComputedStyle(node).borderTopColor)).toBe(await tokenColor('--accent'))
    for (const decoration of await card.locator('*').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).textDecorationLine))) {
      expect(decoration).toBe('none')
    }

    const pagination = page.locator('.page-link').first()
    await pagination.hover()
    await expect.poll(() => pagination.evaluate(node => getComputedStyle(node).textDecorationLine)).toBe('none')

    const footer = page.locator('.document-footer a').first()
    const footerDefault = await footer.evaluate(node => getComputedStyle(node).color)
    await footer.hover()
    await expect.poll(() => footer.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--accent-hover'))
    expect(footerDefault).not.toBe(await tokenColor('--accent-hover'))
    expect(await footer.evaluate(node => getComputedStyle(node).textDecorationLine)).toBe('none')

    for (const selector of ['.site-header .top-nav-link[aria-current="true"]', '#desktop-navigation .nav-link[aria-current="page"]']) {
      const selected = page.locator(selector).first()
      await expect(selected).toBeVisible()
      await selected.hover()
      await expect.poll(() => selected.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--accent'))
      expect(await selected.evaluate(node => getComputedStyle(node).backgroundColor)).toBe(await tokenColor('--bg-selected'))
    }
    const currentSection = page.locator('.page-outline a[aria-current="location"]').first()
    await expect(currentSection).toBeVisible()
    await currentSection.hover()
    await expect.poll(() => currentSection.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--accent'))

    await page.keyboard.press('Control+k')
    const dialog = page.getByRole('dialog', { name: /搜索/ })
    await expect(dialog).toBeVisible()
    const input = dialog.locator('#search-input')
    await visibleFocus('#search-input')
    await input.fill('agents.run')
    const result = dialog.locator('.search-result[aria-selected="true"]').first()
    await expect(result).toBeVisible()
    await result.hover()
    await expect.poll(() => result.evaluate(node => getComputedStyle(node).backgroundColor)).toBe(await tokenColor('--bg-selected'))
    const scope = dialog.locator('.search-scope-btn[aria-pressed="true"]')
    await scope.hover()
    await expect.poll(() => scope.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--accent'))
    expect(await scope.evaluate(node => getComputedStyle(node).backgroundColor)).toBe(await tokenColor('--bg-elevated'))
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /主题|外观/ }).click()
    await page.getByRole('menuitemradio', { name: /深色/ }).click()
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.appearance)).toBe('dark')
    await footer.hover()
    await expect.poll(() => footer.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--accent-hover'))
    await page.keyboard.press('Control+k')
    await visibleFocus('#search-input')
    await page.keyboard.press('Escape')

    await open(page, 'manifest.html')
    const copy = page.locator('.copy-button').first()
    await copy.evaluate(node => { (node as HTMLElement).dataset.state = 'success' })
    await copy.hover()
    await expect.poll(() => copy.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--success'))
    await copy.evaluate(node => { (node as HTMLElement).dataset.state = 'error' })
    await expect.poll(() => copy.evaluate(node => getComputedStyle(node).color)).toBe(await tokenColor('--danger'))

    const code = page.locator('.code-block pre[tabindex="0"]').first()
    await code.focus()
    await page.keyboard.press('Shift')
    const focusedCode = await visibleFocus('.code-block pre[tabindex="0"]')
    expect(parseFloat(await focusedCode.evaluate(node => getComputedStyle(node).outlineOffset))).toBeLessThan(0)
  } finally { await context.close() }
})

test('复制保留完整代码与特殊字符，只有成功才反馈，站点无外部请求', async () => {
  const context = await browser.newContext()
  const page = await context.newPage()
  const requests: string[] = []
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()) })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { (window as Window & { copiedText?: string }).copiedText = text }
    } })
  })
  try {
    await open(page, 'manifest.html')
    const block = page.locator('.code-block').filter({ has: page.locator('code.language-html') }).first()
    const text = await block.locator('code').textContent()
    const copy = block.getByRole('button', { name: /复制/ })
    await copy.click()
    await expect.poll(() => page.evaluate(() => (window as Window & { copiedText?: string }).copiedText)).toBe(text)
    expect(text).toContain('<script>')
    expect(text).toContain('你好🍎')
    await expect(page.getByRole('status')).toContainText(/已复制|复制成功/)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Denied for isolated test') } } })
      document.execCommand = () => false
    })
    await copy.click()
    await expect(page.getByRole('status')).toContainText('请手动')
    await expect(copy).toHaveAttribute('data-state', 'error')
    expect(requests).toEqual([])
  } finally { await context.close() }
})

test('HTML 中完整工程可通过引擎校验并运行真实工具子进程', async ({}, info) => {
  const context = await browser.newContext()
  const page = await context.newPage()
  const engine = path.resolve(process.env.AETHER_ENGINE_SOURCE_DIR ?? path.join(root, '../ai-agent-engine'))
  try {
    await open(page, 'manifest.html')
    const manifest = await page.locator('code.language-json').first().textContent()
    const entry = await page.locator('code.language-js').first().textContent()
    const html = await page.locator('code.language-html').first().textContent()
    if (!manifest || !entry || !html) throw new Error('完整工程的三个代码块缺失')
    const project = info.outputPath('text-counter')
    fs.mkdirSync(project, { recursive: true })
    for (const [name, content] of Object.entries({ 'aether-plugin.json': manifest, 'main.mjs': entry, 'ui.html': html })) fs.writeFileSync(path.join(project, name), content)
    const runner = info.outputPath('run-example.mjs')
    fs.writeFileSync(runner, `import assert from 'node:assert/strict';
import { readPluginProject } from ${JSON.stringify(pathToFileURL(path.join(engine, 'src/plugins/project.ts')).href)};
import { runPlugin } from ${JSON.stringify(pathToFileURL(path.join(engine, 'src/plugins/runtime.ts')).href)};
const directory = ${JSON.stringify(project)};
const input = readPluginProject(directory);
const snapshot = {...input, id:input.manifest.id, tenantId:'html-reference', revision:1, hash:'html-reference', directory};
assert.deepEqual((await runPlugin(snapshot, 'count', {text:'你好🍎'})).result, {count:3});
assert.deepEqual((await runPlugin(snapshot, 'count', {text:''})).result, {count:0});
await assert.rejects(()=>runPlugin(snapshot, 'count', {text:123}));
console.log('unicode=3; empty=0; invalid=rejected');
`)
    const engineRequire = createRequire(path.join(engine, 'package.json'))
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(engineRequire.resolve('tsx/esm')).href, runner], {
      cwd: engine, windowsHide: true, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, NODE_ENV: 'test', DOTENV_CONFIG_PATH: info.outputPath('no-env-file') }
    })
    fs.writeFileSync(info.outputPath('example-result.txt'), result.stdout + result.stderr)
    expect(result.error).toBeUndefined()
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('unicode=3; empty=0; invalid=rejected')
  } finally { await context.close() }
})

test('深浅主题、窄屏导航、键盘焦点与缩放保持可读，生成视觉证据', async ({}, info) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', colorScheme: 'light' })
  const page = await context.newPage()
  try {
    await open(page)
    await page.screenshot({ path: info.outputPath('overview-light.png'), fullPage: false })
    const theme = page.getByRole('button', { name: /主题|外观/ })
    await theme.click()
    // A menu or cycling button may expose the modes; use the explicit dark action when present.
    const dark = page.getByRole('menuitemradio', { name: /深色/ })
    if (await dark.count()) await dark.click()
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toContain('dark')
    await page.screenshot({ path: info.outputPath('overview-dark.png'), fullPage: false })
    await open(page, 'platform.html')
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toContain('dark')
    for (const width of [375, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    }
    await page.setViewportSize({ width: 375, height: 812 })
    const menu = page.getByRole('button', { name: /文档导航|打开导航|展开导航/ })
    await menu.click()
    const mobileSections = page.locator('#navigation-dialog').getByRole('navigation', { name: '文档分区', exact: true })
    await expect(mobileSections).toBeVisible()
    await expect(mobileSections.getByRole('link', { name: '模型', exact: true })).toBeVisible()
    const navigation = page.locator('#navigation-dialog').getByRole('navigation', { name: '文档导航', exact: true })
    await expect(navigation).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toBeFocused()
    await page.screenshot({ path: info.outputPath('platform-mobile.png'), fullPage: false })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.locator('.prose').evaluate(node => { (node as HTMLElement).style.fontSize = '30px' })
    await expect.poll(() => page.locator('.prose p').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(30)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  } finally { await context.close() }
})

test('逐帧出图与关联原图：单条消息的连续出图、等待和画布预览', async () => {
  const page = await browser.newPage()
  try {
    await open(page,'page.html')
    const usage = page.getByRole('row').filter({ hasText: '连续分镜出图' })
    for (const text of ['不设每轮 3 张上限','刚生成的上一帧','独立图片没有前后依赖','原位替换','计划提示词','上一张、下一张','已生成 1 / 3 张','关联图片','沿同一分支往返','移除卡片不会删除']) await expect(usage).toContainText(text)
  } finally { await page.close() }
})

test('全站排版渲染巡检：四档视口无横向溢出、表格短代码不折行、目录与卡片网格对齐', async () => {
  const htmlFiles = fs.readdirSync(site).filter(name => name.endsWith('.html')).sort()
  expect(htmlFiles.length).toBeGreaterThanOrEqual(32)
  const viewports = [
    { name: '1440', width: 1440, height: 900, desktop: true },
    { name: '1280', width: 1280, height: 800, desktop: true },
    { name: '1024', width: 1024, height: 800, desktop: false },
    { name: '375', width: 375, height: 812, desktop: false }
  ]
  const issues: string[] = []
  for (const vp of viewports) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    try {
      for (const file of htmlFiles) {
        await open(page, file)
        const result = await page.evaluate((isDesktop) => {
          const findings: string[] = []
          if (document.documentElement.scrollWidth > window.innerWidth + 1) {
            findings.push(`page overflow (${document.documentElement.scrollWidth} > ${window.innerWidth})`)
          }
          document.querySelectorAll('.prose td code').forEach((node) => {
            if (node.classList.contains('code-wrap')) return
            if (node.getClientRects().length > 1) {
              findings.push(`broken table <code>: "${(node.textContent || '').trim()}"`)
            }
          })
          if (isDesktop) {
            document.querySelectorAll('.prose table').forEach((table, index) => {
              const wrap = table.closest('.table-scroll') || table.parentElement
              const cw = wrap ? wrap.clientWidth : table.clientWidth
              if (table.scrollWidth > cw + 2) {
                findings.push(`table[${index}] desktop overflow (${table.scrollWidth} > ${cw})`)
              }
            })
            document.querySelectorAll('.page-outline a').forEach((link) => {
              const el = link as HTMLElement
              if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2) {
                findings.push(`TOC link overflow: "${(el.textContent || '').trim()}"`)
              }
            })
            document.querySelectorAll('.card-grid').forEach((grid, index) => {
              const cards = [...grid.children] as HTMLElement[]
              if (cards.length % 2 === 1 && cards.length >= 3) {
                const gridRect = grid.getBoundingClientRect()
                const lastRect = cards[cards.length - 1].getBoundingClientRect()
                if (Math.abs(lastRect.width - gridRect.width) > 4) {
                  findings.push(`card-grid[${index}] odd last card not full-width (${Math.round(lastRect.width)} vs ${Math.round(gridRect.width)})`)
                }
              }
            })
          }
          return findings
        }, vp.desktop)
        for (const item of result) issues.push(`[${vp.name}] ${file}: ${item}`)
      }
    } finally {
      await context.close()
    }
  }
  expect(issues).toEqual([])
})

test('产品能力契约面分组映射：变动时按能力组定向提示对应文档页并处理已移除条目', async () => {
  const { PRODUCT_SURFACE_GROUPS, formatProductSurfaceDrift } = await import(
    pathToFileURL(path.join(root, 'docs/plugin-api/scripts/product-surfaces.mjs')).href
  )
  expect(PRODUCT_SURFACE_GROUPS.length).toBeGreaterThanOrEqual(14)
  const output = formatProductSurfaceDrift([
    { file: 'engine/src/cli/args.ts', change: 'changed' },
    { file: 'frontend/src/shared/account.ts', change: 'changed' },
    { file: 'engine/src/removed/legacy.ts', change: 'removed' }
  ]).join('\n')
  expect(output).toContain('[能力扩展 · 内置工具、浏览器自动化、代码图与 CLI]')
  expect(output).toContain('docs/plugin-api/content/ext-tools-cli.html')
  expect(output).toContain('[配置 · 账号体系、传输信任与家庭子账号]')
  expect(output).toContain('docs/plugin-api/content/config-account.html')
  expect(output).toContain('[已移除映射条目]')
  expect(output).toContain('removed: engine/src/removed/legacy.ts')
})

