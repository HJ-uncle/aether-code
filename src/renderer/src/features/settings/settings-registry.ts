/**
 * Settings metadata is deliberately separate from page components.
 *
 * VS Code can search every registered setting because the setting id, label,
 * description, aliases, and scope are data. Keeping the same small registry
 * here lets new settings pages be added without turning AppSettingsView into
 * another hand-maintained search switch statement.
 */

export type SettingsScope = 'user' | 'workspace' | 'both'

export interface SettingDefinition {
  key: string
  label: string
  description: string
  section: string
  subTab?: string
  category: string
  scope: SettingsScope
  keywords?: string[]
  tags?: string[]
}

export const SETTINGS_DEFINITIONS: readonly SettingDefinition[] = [
  {
    key: 'aether.updates', label: '应用更新', description: '检查桌面端版本，选择更新通道、自动检查、自动下载和退出时安装。',
    section: 'updates', category: '应用更新', scope: 'user', keywords: ['检查更新', '升级', '稳定版', '测试版', 'beta', 'version']
  },
  {
    key: 'aether.graphicsMode', label: '图形加速', description: '选择自动、硬件加速或软件渲染；下次启动时生效。',
    section: 'appearance', category: '外观 / 图形', scope: 'user', keywords: ['GPU', 'graphics', '性能', '卡顿', '显卡', '硬件加速']
  },
  {
    key: 'aether.visualEffects', label: '视觉效果', description: '选择自动、完整、精简或实色材质。软件渲染自动减少透明效果。',
    section: 'appearance', category: '外观 / 图形', scope: 'user', keywords: ['blur', '玻璃', '毛玻璃', '磨砂', '透明度', '卡顿', '性能']
  },
  {
    key: 'aether.storage.cache', label: '存储与缓存', description: '查看并清理本机图片缩略图磁盘缓存、浏览器渲染缓存和当前窗口图片内存缓存。',
    section: 'appearance', category: '外观 / 存储与缓存', scope: 'user', keywords: ['cache', 'storage', '清理', '缓存', '缩略图', '释放空间', '磁盘', '内存']
  },
  {
    key: 'aether.conversationUsage', label: '显示会话用量', description: '显示会话顶部与每轮回复中的 Token 和模型用量；关闭后仅保留超过 30 分钟的运行时间。',
    section: 'conversation', category: '基础 / 对话与执行', scope: 'user', keywords: ['usage', 'tokens', 'model', '会话用量', 'Token', '用量', '耗时', '对话']
  },
  {
    key: 'aether.nextStepRecommendations', label: '下一步建议', description: '回答结束后自动生成 0-3 条下一步建议，支持悬停预览、直接发送或填入输入框编辑。',
    section: 'conversation', category: '基础 / 对话与执行', scope: 'user', keywords: ['recommendation', 'suggestion', 'follow-up', '下一步建议', '追问', '推荐', '后续建议', '对话']
  },
  {
    key: 'aether.sendKeyMode', label: '发送快捷键', description: '选择输入框发送消息使用 Enter 或 Ctrl+Enter。',
    section: 'conversation', category: '基础 / 对话与执行', scope: 'user', keywords: ['send', 'enter', 'shortcut', '发送快捷键', '回车', '快捷键', '对话']
  },
  {
    key: 'aether.autoArchiveInactiveDays', label: '自动归档不活跃会话', description: '启动或切换引擎时自动归档超过指定天数未活跃的会话。',
    section: 'conversation', category: '基础 / 对话与执行', scope: 'user', keywords: ['archive', 'inactive', '自动归档', '不活跃', '归档', '会话']
  },
  {
    key: 'aether.loopGovernance', label: '防死循环保护', description: '检测到重复操作没有进展时提醒换思路或自动限制重复操作。',
    section: 'conversation', category: '基础 / 对话与执行', scope: 'user', keywords: ['governance', 'loop', '循环', '死循环', '智能循环保护', '防死循环', '执行策略']
  },
  {
    key: 'aether.account.profile', label: '个人账号与登录',
    description: '管理姓名、邮箱、简介、第三方账号绑定、恢复凭证、登录设备和当前服务的高级认证。',
    section: 'account', category: '个人账号', scope: 'user',
    keywords: ['account', 'profile', 'login', 'oauth', '个人资料', '登录', '账号', '姓名', '邮箱', '凭证', '备份', '高级认证', 'API Key', 'JWT', 'Bearer']
  },
  {
    key: 'editor.fontFamily',
    label: '字体',
    description: '编辑器使用的等宽字体族。',
    section: 'editor',
    category: '文本编辑器 / 字体',
    scope: 'user',
    keywords: ['font', '字体', 'family']
  },
  {
    key: 'editor.fontSize',
    label: '字号',
    description: '编辑器文字的显示字号。',
    section: 'editor',
    category: '文本编辑器 / 字体',
    scope: 'user',
    keywords: ['font', '字体', 'size']
  },
  {
    key: 'editor.lineHeight',
    label: '行高',
    description: '编辑器每行的像素高度。',
    section: 'editor',
    category: '文本编辑器 / 字体',
    scope: 'user',
    keywords: ['line', 'height', '行距']
  },
  {
    key: 'editor.tabSize',
    label: '缩进空格数',
    description: '一个缩进使用的空格数量。',
    section: 'editor',
    category: '文本编辑器 / 格式化',
    scope: 'user',
    keywords: ['indent', 'tab', '缩进']
  },
  {
    key: 'editor.fontLigatures',
    label: '字体连字',
    description: '是否启用字体连字显示。',
    section: 'editor',
    category: '文本编辑器 / 字体',
    scope: 'user',
    keywords: ['ligatures', '连字']
  },
  {
    key: 'terminal.integrated.fontFamily',
    label: '终端字体',
    description: '集成终端使用的等宽字体族。',
    section: 'terminal',
    category: '文本编辑器 / 终端',
    scope: 'user',
    keywords: ['terminal', 'font', '字体', '终端']
  },
  {
    key: 'terminal.integrated.fontSize',
    label: '终端字号',
    description: '集成终端文字的显示字号。',
    section: 'terminal',
    category: '文本编辑器 / 终端',
    scope: 'user',
    keywords: ['terminal', 'font', 'size', '字号', '终端']
  },
  {
    key: 'terminal.integrated.lineHeight',
    label: '终端行高',
    description: '集成终端的行高倍率。',
    section: 'terminal',
    category: '文本编辑器 / 终端',
    scope: 'user',
    keywords: ['terminal', 'line', 'height', '行高', '终端']
  },
  {
    key: 'terminal.integrated.cursorBlinking',
    label: '终端光标闪烁',
    description: '终端获得焦点时显示闪烁光标。',
    section: 'terminal',
    category: '文本编辑器 / 终端',
    scope: 'user',
    keywords: ['terminal', 'cursor', 'blink', '光标', '闪烁']
  },
  {
    key: 'terminal.integrated.scrollback',
    label: '终端滚动缓冲',
    description: '终端保留的历史行数。',
    section: 'terminal',
    category: '文本编辑器 / 终端',
    scope: 'user',
    keywords: ['terminal', 'scrollback', 'history', '滚动', '终端']
  },
  {
    key: 'editor.wordWrap',
    label: '自动换行',
    description: '长行超出编辑器宽度时自动换行。',
    section: 'editor',
    category: '文本编辑器 / 格式化',
    scope: 'user',
    keywords: ['wrap', 'word', '换行']
  },
  {
    key: 'editor.minimap.enabled',
    label: '显示小地图',
    description: '在编辑器右侧显示代码缩略图。',
    section: 'editor',
    category: '文本编辑器 / 小地图',
    scope: 'user',
    keywords: ['minimap', '小地图', 'overview']
  },
  {
    key: 'files.exclude',
    label: '资源管理器排除规则',
    description: '控制哪些文件和目录不显示在资源管理器中。',
    section: 'files-search',
    subTab: 'files',
    category: '工作区 / 文件与搜索',
    scope: 'workspace',
    keywords: ['explorer', 'exclude', '文件', '排除', '文件排除']
  },
  {
    key: 'search.exclude',
    label: '搜索排除规则',
    description: '控制全文搜索跳过哪些文件和目录。',
    section: 'files-search',
    subTab: 'search',
    category: '工作区 / 文件与搜索',
    scope: 'workspace',
    keywords: ['search', 'exclude', '搜索', '排除', '搜索排除']
  },
  {
    key: 'aether.engine.mode',
    label: '引擎运行方式',
    description: '使用本机引擎，或通过服务地址连接其他引擎。',
    section: 'general',
    category: '引擎管理',
    scope: 'user',
    keywords: ['engine', 'remote', 'embedded', '引擎', '远程', '服务地址', '实例令牌', '管理后台']
  },
  {
    key: 'aether.engine.autoStart',
    label: '启动时自动连接引擎',
    description: '应用启动时自动启动或连接配置好的引擎。',
    section: 'general',
    category: '引擎管理',
    scope: 'user',
    keywords: ['engine', 'startup', '自动启动']
  },
  {
    key: 'aether.appearance.theme',
    label: '颜色主题',
    description: '选择浅色、深色或跟随系统外观。',
    section: 'appearance',
    category: '外观',
    scope: 'user',
    keywords: ['theme', 'dark', 'light', '主题', '深色', '浅色']
  },
  {
    key: 'aether.appearance.accent',
    label: '强调色',
    description: '选择预设或自定义颜色，设置选中态、焦点环和交互控件使用的强调色。',
    section: 'appearance',
    category: '外观',
    scope: 'user',
    keywords: ['accent', 'color', 'custom', 'hex', '强调色', '自定义颜色', '色值']
  },
  {
    key: 'aether.subagents.concurrency',
    label: '子代理并发数量',
    description: '每个主会话同时执行的子代理数量，默认 5 个，超出后排队。',
    section: 'conversation',
    category: '基础 / 对话与执行',
    scope: 'user',
    keywords: ['subagent', 'concurrency', 'parallel', '子代理', '并发', '并行', '排队', '上限', '执行策略']
  },
  {
    key: 'aether.models.default',
    label: '默认模型',
    description: '设置新会话使用的默认模型。',
    section: 'models',
    category: '模型',
    scope: 'user',
    keywords: ['model', '模型', 'default', '默认']
  },
  {
    key: 'aether.security.mode',
    label: '安全模式与防护策略',
    description: '控制当前会话的工具权限、低风险命令自动审查、多会话防覆盖保护与联网白名单。',
    section: 'security',
    category: '高级 / 安全',
    scope: 'user',
    keywords: ['security', 'permission', '安全', '权限', 'Guardian', '语义自动审批', '低风险命令自动审查', '源码变更保护', '多会话防覆盖保护', '沙箱域名出网代理', '联网白名单', 'proxy-only', '策略规则']
  },
  {
    key: 'aether.codegraph.index',
    label: '代码索引',
    description: '管理当前工作区的代码符号索引并查看索引状态。',
    section: 'knowledge-memory',
    subTab: 'codegraph',
    category: '高级 / 知识与记忆',
    scope: 'workspace',
    keywords: ['codegraph', 'graph', 'index', 'symbol', '代码图', '代码图索引', '代码索引', '符号', '调用链']
  },
  {
    key: 'aether.mcp.servers',
    label: '外部服务（MCP）',
    description: '管理可供智能体使用的外部工具与数据源服务（MCP）。',
    section: 'extensions',
    subTab: 'mcp',
    category: '高级 / 扩展服务',
    scope: 'user',
    keywords: ['mcp', 'Model Context Protocol', 'server', 'extension', '外部服务', '服务', '扩展']
  },
  {
    key: 'aether.skills.registry',
    label: '技能注册表',
    description: '导入、创建和启用可复用的技能。',
    section: 'extensions',
    subTab: 'skills',
    category: '高级 / 扩展服务',
    scope: 'user',
    keywords: ['skill', 'extension', '技能', '扩展']
  },
  {
    key: 'aether.knowledge.bases',
    label: '知识库',
    description: '管理文档索引和检索知识库。',
    section: 'knowledge-memory',
    subTab: 'knowledge',
    category: '高级 / 知识与记忆',
    scope: 'user',
    keywords: ['knowledge', 'search', '知识库', '检索']
  },
  {
    key: 'aether.memory.scope',
    label: '长期记忆',
    description: '管理全局记忆和会话记忆的作用范围。',
    section: 'knowledge-memory',
    subTab: 'memory',
    category: '高级 / 知识与记忆',
    scope: 'user',
    keywords: ['memory', '记忆', '长期记忆', 'session', '会话']
  },
  {
    key: 'aether.keybindings',
    label: '键盘快捷键',
    description: '查看和调整 Aether 的操作快捷键。',
    section: 'keybindings',
    category: '工作区',
    scope: 'user',
    keywords: ['keyboard', 'shortcut', 'keybinding', '键盘', '快捷键']
  },
  {
    key: 'git.autofetch',
    label: '自动获取远端更新',
    description: '按固定间隔在后台静默执行 git fetch。',
    section: 'git',
    category: '功能 / 源代码管理',
    scope: 'user',
    keywords: ['git', 'scm', 'fetch', '源代码管理', '同步']
  },
  {
    key: 'git.autofetchInterval',
    label: '自动获取间隔',
    description: '后台检查远端更新的时间间隔。',
    section: 'git',
    category: '功能 / 源代码管理',
    scope: 'user',
    keywords: ['git', 'scm', 'interval', '间隔', '同步']
  },
  {
    key: 'aether.environment.toolchains',
    label: '本地工具链状态',
    description: '查看本机 Node.js、Python、Git、ripgrep 与 FFmpeg 的版本、路径与来源。',
    section: 'environment',
    category: '高级 / 运行环境',
    scope: 'user',
    keywords: ['environment', 'toolchain', 'node', 'python', 'git', 'ripgrep', 'rg', 'path', '运行环境', '开发环境', '工具链']
  },
  {
    key: 'aether.environment.ffmpeg',
    label: 'FFmpeg 管理',
    description: '一键安装托管 FFmpeg、选择已有目录或移除托管配置，自动注入集成终端与本机引擎 PATH。',
    section: 'environment',
    category: '高级 / 运行环境',
    scope: 'user',
    keywords: ['ffmpeg', 'ffprobe', 'video', 'audio', 'mp4', 'media', '运行环境', '开发环境', '音视频', '转码']
  }

]

let registeredDefinitions: readonly SettingDefinition[] = SETTINGS_DEFINITIONS
const registryListeners = new Set<() => void>()

/** 扩展可以注册自己的设置元数据；读写行为仍由扩展页面或适配器负责。 */
export function registerSettings(definitions: SettingDefinition | readonly SettingDefinition[]): () => void {
  const additions = Array.isArray(definitions) ? definitions : [definitions]
  const keys = new Set(registeredDefinitions.map((setting) => setting.key))
  const accepted = additions.filter((setting) => !keys.has(setting.key))
  if (accepted.length === 0) return () => {}
  registeredDefinitions = [...registeredDefinitions, ...accepted]
  for (const listener of registryListeners) listener()
  return () => {
    const acceptedKeys = new Set(accepted.map((setting) => setting.key))
    registeredDefinitions = registeredDefinitions.filter((setting) => !acceptedKeys.has(setting.key))
    for (const listener of registryListeners) listener()
  }
}

export function getSettingsDefinitions(): readonly SettingDefinition[] {
  return registeredDefinitions
}

export function onSettingsRegistryChanged(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => registryListeners.delete(listener)
}

export function searchSettings(query: string, scope?: 'user' | 'workspace', modifiedKeys?: ReadonlySet<string>): SettingDefinition[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []
  let effectiveScope = scope
  let modifiedOnly = false
  const textTerms: string[] = []
  let idTerm: string | undefined
  let tagTerm: string | undefined
  for (const term of terms) {
    if (term === '@modified') { modifiedOnly = true; continue }
    if (term === '@user') { effectiveScope = 'user'; continue }
    if (term === '@workspace') { effectiveScope = 'workspace'; continue }
    if (term.startsWith('@id:')) { idTerm = term.slice(4); continue }
    if (term.startsWith('@tag:')) { tagTerm = term.slice(5); continue }
    textTerms.push(term)
  }
  return registeredDefinitions.filter((setting) => {
    if (effectiveScope && setting.scope !== 'both' && setting.scope !== effectiveScope) return false
    if (modifiedOnly && !modifiedKeys?.has(setting.key)) return false
    if (idTerm && !setting.key.toLocaleLowerCase().includes(idTerm)) return false
    if (tagTerm && !(setting.tags ?? setting.keywords ?? []).some((tag) => tag.toLocaleLowerCase().includes(tagTerm!))) return false
    const haystack = [setting.key, setting.label, setting.description, setting.category, ...(setting.keywords ?? [])]
      .join(' ')
      .toLocaleLowerCase()
    return textTerms.every((term) => haystack.includes(term))
  })
}
