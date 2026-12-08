export const sections = [
  {
    id: 'learn',
    label: '快速上手',
    eyebrow: '快速上手',
    sidebarHeading: '快速上手',
    badge: '指南',
    footer: 'Aether 使用指南',
    tagline: '一站式 AI 协作、代码工作区与多模态创作。',
    homeFile: 'index.html'
  },
  {
    id: 'models',
    label: '模型',
    eyebrow: '模型',
    sidebarHeading: '模型体系',
    badge: '4 类模型',
    footer: 'Aether 模型指南',
    tagline: '对话、视觉、出图、视频与音频模型统一接入与调度。',
    homeFile: 'models-overview.html'
  },
  {
    id: 'config',
    label: '配置',
    eyebrow: '配置',
    sidebarHeading: '配置与安全',
    badge: '6 级优先级',
    footer: 'Aether 配置指南',
    tagline: '分层配置、项目信任边界、安全策略与源码保护。',
    homeFile: 'config-hierarchy.html'
  },
  {
    id: 'extensions',
    label: '能力扩展',
    eyebrow: '能力扩展',
    sidebarHeading: '能力扩展',
    badge: '生态',
    footer: 'Aether 能力扩展',
    tagline: 'MCP 服务、Skills 技能、知识库、长期记忆、Agent 与自动化。',
    homeFile: 'ext-mcp.html'
  },
  {
    id: 'plugins',
    label: 'Aether 插件',
    eyebrow: 'Aether 插件',
    sidebarHeading: '开发者文档',
    badge: 'API v1',
    footer: 'Aether 插件开发',
    tagline: '基于平台能力，自由构建。',
    homeFile: 'plugin-overview.html'
  }
]

export const pages = [
  // 1. 快速上手
  {
    id: 'learn',
    section: 'learn',
    file: 'index.html',
    title: '认识 Aether',
    summary: '在一个默认界面中完成 AI 协作、代码工作区、多模态创作与插件扩展。',
    group: '入门',
    label: '认识 Aether'
  },
  {
    id: 'workflow',
    section: 'learn',
    file: 'workflow.html',
    title: '工作台与核心工作流',
    summary: '左侧主导航、右侧 9 个工作区页签、会话输入与常见任务流转方式。',
    group: '入门',
    label: '工作台与工作流'
  },
  {
    id: 'workspace-tools',
    section: 'learn',
    file: 'workspace-tools.html',
    title: '文件预览、搜索与效率工具',
    summary: '文件树操作、17 款外部编辑器探测、多格式只读预览、LSP 诊断、全文替换与命令面板。',
    group: '工作区工具',
    label: '文件预览与搜索'
  },
  {
    id: 'dev-workspace',
    section: 'learn',
    file: 'dev-workspace.html',
    title: '终端、Git 与内置浏览器',
    summary: '多标签 PTY 终端与后台作业、块级 Git 暂存与泳道图、多标签内置浏览器与网络检查器。',
    group: '工作区工具',
    label: '终端、Git 与浏览器'
  },
  {
    id: 'multimedia',
    section: 'learn',
    file: 'multimedia.html',
    title: '多模态创作与 AI 画布',
    summary: '参考图编辑、指定底图、无上限分镜连续出图、音视频与音乐交付以及 AI 画布联动。',
    group: '创作与协作',
    label: '多模态与 AI 画布'
  },
  {
    id: 'collaboration',
    section: 'learn',
    file: 'collaboration.html',
    title: '对话分支、下一步建议与交付',
    summary: '从任意轮次创建分支继续探索、利用回答后的下一步建议、审查与回滚文件变更。',
    group: '创作与协作',
    label: '分支、建议与交付'
  },
  {
    id: 'review-and-studio',
    section: 'learn',
    file: 'review-and-studio.html',
    title: '变更评审、回滚与短片工作流',
    summary: '运行中插话与持久化排队、文件与对话联合回滚、全屏图片标注以及 AI 画布短片导出。',
    group: '创作与协作',
    label: '回滚、标注与短片'
  },

  // 2. 模型
  {
    id: 'models-overview',
    section: 'models',
    file: 'models-overview.html',
    title: '模型分类与角色分工',
    summary: '四类模型、五项媒体委派槽位、轻任务模型真实适用范围与子代理六级路由优先级。',
    group: '基础',
    label: '分类与角色分工'
  },
  {
    id: 'models-providers',
    section: 'models',
    file: 'models-providers.html',
    title: '供应商与媒体模型接入',
    summary: '内置预设供应商、接入协议格式、鉴权与请求头限制、媒体模型参数与非计费连接测试。',
    group: '接入',
    label: '供应商与媒体接入'
  },
  {
    id: 'models-gateway',
    section: 'models',
    file: 'models-gateway.html',
    title: '网关与 Codex 批量导入',
    summary: '原生网关导入 JSON v1、Codex config.toml 与模型清单导入、明文 HTTP 安全门控与冲突合并。',
    group: '接入',
    label: '网关与 Codex 导入'
  },
  {
    id: 'models-runtime',
    section: 'models',
    file: 'models-runtime.html',
    title: '思考模式、上下文压缩与排障',
    summary: '会话级切换与思考档位、有效上下文预算与两阶段自动压缩、重试降级边界及常见故障排查。',
    group: '运行与调优',
    label: '运行控制与排障'
  },

  // 3. 配置
  {
    id: 'config-hierarchy',
    section: 'config',
    file: 'config-hierarchy.html',
    title: '配置文件与生效优先级',
    summary: '六级配置合并顺序、托管锁死规则、.ae/aether.json 完整字段与白名单、命名档案、osmMode 与运行档案。',
    group: '配置体系',
    label: '配置文件与优先级'
  },
  {
    id: 'config-settings',
    section: 'config',
    file: 'config-settings.html',
    title: '桌面设置与指令文件',
    summary: '设置面板五大分组与检索过滤、外观与对话偏好、文件与搜索排除、多实例启动及 AE.md / AGENTS.md 分层指令。',
    group: '配置体系',
    label: '桌面设置与指令'
  },
  {
    id: 'config-workbench',
    section: 'config',
    file: 'config-workbench.html',
    title: '工作台偏好、快捷键与会话覆盖',
    summary: '编辑器、终端、Git 与内置浏览器设置明细，内置默认快捷键与定制规则，以及 7 项会话级覆盖偏好。',
    group: '配置体系',
    label: '工作台与快捷键'
  },
  {
    id: 'config-env-cli',
    section: 'config',
    file: 'config-env-cli.html',
    title: '环境变量、运行期参数与 CLI',
    summary: '分类环境变量速查、启动锁定与热生效边界、已退役遗留上限说明，以及主 CLI 命令行启动参数全表。',
    group: '配置体系',
    label: '环境变量与 CLI'
  },
  {
    id: 'config-security',
    section: 'config',
    file: 'config-security.html',
    title: '安全模式与策略规则',
    summary: '三档会话模式与硬删除红线、.ae/rules 规则完整结构与启动自检、全局策略试算、双网络策略及审计保留。',
    group: '安全与边界',
    label: '安全模式与规则'
  },
  {
    id: 'config-workspace',
    section: 'config',
    file: 'config-workspace.html',
    title: '工作区绑定、源码保护与执行边界',
    summary: '会话工作区并发校验与跨平台白名单、外部修改源码冲突保护协议，以及 Docker 容器隔离规格与执行边界。',
    group: '安全与边界',
    label: '工作区与源码保护'
  },
  {
    id: 'config-account',
    section: 'config',
    file: 'config-account.html',
    title: '账号体系与家庭子账号',
    summary: '本地无鉴权与多租户 SSO 配置、恢复密钥与 10 分钟重认证、内网 HTTP 信任规则以及家庭子账号安全隔离。',
    group: '账号与运维',
    label: '账号与家庭子账号'
  },
  {
    id: 'config-engine-ops',
    section: 'config',
    file: 'config-engine-ops.html',
    title: '引擎管理、运维监控与故障恢复',
    summary: '端口租约与远端引擎、离线 .tgz 运行包限制、GPU 崩溃回退、本机数据路径地图、RBAC 运维台与离线命令。',
    group: '账号与运维',
    label: '引擎与运维恢复'
  },

  // 4. 能力扩展
  {
    id: 'ext-mcp',
    section: 'extensions',
    file: 'ext-mcp.html',
    title: 'MCP 服务接入',
    summary: '用户级与项目级双层 mcp.json 规范、四种传输方式、工具黑名单与会话授权边界。',
    group: '工具与知识',
    label: 'MCP 服务接入'
  },
  {
    id: 'ext-skills',
    section: 'extensions',
    file: 'ext-skills.html',
    title: 'Skills 技能与热重载',
    summary: '多级技能目录优先级、SKILL.md 组织规范、skills.config.json 启停配置与按需加载。',
    group: '工具与知识',
    label: 'Skills 技能'
  },
  {
    id: 'ext-knowledge-memory',
    section: 'extensions',
    file: 'ext-knowledge-memory.html',
    title: '知识库与长期记忆',
    summary: '应用内资料库格式与 OCR 限制、会话附加范围，以及全局与会话双开关记忆图谱。',
    group: '工具与知识',
    label: '知识库与记忆'
  },
  {
    id: 'ext-agents-automation',
    section: 'extensions',
    file: 'ext-agents-automation.html',
    title: '自定义 Agent 与自动化',
    summary: '内置角色与 .ae/agents 模板、子代理观测台与协作成员、Flows 及 Cron v2 定时自动化。',
    group: '编排与自动化',
    label: 'Agent 与自动化'
  },
  {
    id: 'ext-tools-cli',
    section: 'extensions',
    file: 'ext-tools-cli.html',
    title: '内置工具、代码图与 CLI 模式',
    summary: '安全文件与原生 Office 套件、浏览器自动化、代码图 7 项操作以及独立 aether CLI 模式。',
    group: '工具与命令行',
    label: '内置工具、代码图与 CLI'
  },

  // 5. Aether 插件（保留原有 8 页 ID、锚点及 7 个既有子页文件名）
  {
    id: 'overview',
    section: 'plugins',
    file: 'plugin-overview.html',
    title: 'Aether 插件 API 参考',
    summary: '使用平台已有能力，扩展会话、工作区与应用界面。',
    group: '开始',
    label: '概览'
  },
  {
    id: 'manifest',
    section: 'plugins',
    file: 'manifest.html',
    title: '插件文件与清单',
    summary: '工程结构、清单字段、工具协议与分发方式。',
    group: '开始',
    label: '插件清单'
  },
  {
    id: 'platform',
    section: 'plugins',
    file: 'platform.html',
    title: '平台 API',
    summary: 'AI 非流式生成与流式输出、Agent 后台任务与流式进度，以及会话和数据接口。',
    group: '参考',
    label: '平台 API'
  },
  {
    id: 'page',
    section: 'plugins',
    file: 'page.html',
    title: '页面 API',
    summary: '插件页面中的工具调用、导航、服务和宿主交互。',
    group: '参考',
    label: '页面 API'
  },
  {
    id: 'contributions',
    section: 'plugins',
    file: 'contributions.html',
    title: '挂载区域',
    summary: '将插件接入导航、菜单、工作区、状态栏与设置。',
    group: '扩展',
    label: '挂载区域'
  },
  {
    id: 'native',
    section: 'plugins',
    file: 'native.html',
    title: '原生组件',
    summary: '用 JSON 组合平台组件、字段绑定与操作。',
    group: '扩展',
    label: '原生组件'
  },
  {
    id: 'events',
    section: 'plugins',
    file: 'events.html',
    title: '事件与后台任务',
    summary: '订阅宿主事件，声明工具钩子与可恢复的周期任务。',
    group: '扩展',
    label: '事件与后台'
  },
  {
    id: 'permissions',
    section: 'plugins',
    file: 'permissions.html',
    title: '权限',
    summary: '能力声明、用户授权和各项访问边界。',
    group: '权限',
    label: '权限管理'
  }
]
