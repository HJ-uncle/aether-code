export interface AgentToolPreset {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly tools: readonly string[]
}

const READONLY_FILES = ['read_file', 'list_files', 'glob', 'grep'] as const
const SAFE_WRITE_FILES = ['write_file', 'edit_file', 'create_dir'] as const
const CODE_ANALYSIS = ['code_diagnose', 'codegraph'] as const
const TERMINAL_COMMANDS = [
  'execute_cmd',
  'command_output',
  'wait_command',
  'wait_commands',
  'cancel_command',
  'write_command_stdin'
] as const
const WEB_READONLY = ['web_fetch'] as const
const WEB_NETWORK = ['web_fetch', 'http_request'] as const
const BROWSER_TOOLS = [
  'browser_tabs',
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_save_screenshot',
  'browser_click',
  'browser_fill',
  'browser_scroll',
  'browser_press_key',
  'browser_wait',
  'browser_console',
  'browser_network',
  'browser_network_request',
  'browser_set_viewport',
  'browser_close'
] as const
const WEB_AND_BROWSER = [...WEB_NETWORK, ...BROWSER_TOOLS] as const
const OFFICE_READONLY = ['office_inspect', 'workbench_context', 'workbench_open'] as const
const OFFICE_FULL = [
  'office_document',
  'office_inspect',
  'office_environment',
  'workbench_context',
  'workbench_open',
  'workbench_render',
  'deliver_files'
] as const
const WORKBENCH_DELIVERY = [
  'office_inspect',
  'workbench_context',
  'workbench_open',
  'workbench_render',
  'deliver_files'
] as const
const SUBAGENT_COLLABORATION = [
  'subagent',
  'subagent_start',
  'subagent_send',
  'subagent_wait',
  'subagent_cancel',
  'subagent_participants',
  'subagent_inbox',
  'subagent_directory',
  'subagent_followup',
  'subagent_request_input',
  'subagent_read_result',
  'subagent_message',
  'report_to_parent',
  'report_artifacts'
] as const
const CRON_AUTOMATION = [
  'cron_capabilities',
  'cron_list',
  'cron_preview',
  'cron_create',
  'cron_update',
  'cron_delete'
] as const
const READONLY_SKILLS_AND_CONTEXT = ['ask_user', 'search_history', 'list_skills', 'get_skill'] as const
const FULL_SKILLS_AND_CONTEXT = [...READONLY_SKILLS_AND_CONTEXT, 'run_skill_script'] as const

/** 按真实工作流与职责边界整理的领域工具推荐；实际生效时会与引擎当前可选目录求交集，不注入不存在的工具。 */
export const AGENT_TOOL_PRESETS: readonly AgentToolPreset[] = [
  {
    id: 'software-engineering',
    label: '软件开发',
    description:
      '源码读写删、代码图谱与静态诊断、终端构建测试（含交互式 PTY）、网页与浏览器联调、子代理协作与产物预览交付；排除办公文档写、定时任务与系统管理。',
    tools: [
      ...READONLY_FILES,
      ...SAFE_WRITE_FILES,
      'delete_file',
      ...CODE_ANALYSIS,
      ...TERMINAL_COMMANDS,
      ...WEB_AND_BROWSER,
      ...WORKBENCH_DELIVERY,
      ...SUBAGENT_COLLABORATION,
      ...FULL_SKILLS_AND_CONTEXT
    ]
  },
  {
    id: 'code-review',
    label: '代码审查',
    description:
      '只读源码检索、代码图谱调用链与影响面分析、静态诊断、终端查看 git diff/运行测试校验、网页查文档与并行子代理审查；排除文件改删、办公写入、定时任务与系统管理。',
    tools: [
      ...READONLY_FILES,
      ...CODE_ANALYSIS,
      ...TERMINAL_COMMANDS,
      ...WEB_READONLY,
      ...OFFICE_READONLY,
      ...SUBAGENT_COLLABORATION,
      ...READONLY_SKILLS_AND_CONTEXT
    ]
  },
  {
    id: 'office-documents',
    label: '办公文档',
    description:
      'Word / Excel / PPT / PDF 全套制作、公式重算与版面渲染检查交付，含网页与浏览器查资料截素材、文件读写管理、子代理素材整理与技能脚本；排除终端命令、代码分析、定时任务与系统管理。',
    tools: [
      ...READONLY_FILES,
      ...SAFE_WRITE_FILES,
      'delete_file',
      ...WEB_AND_BROWSER,
      ...OFFICE_FULL,
      ...SUBAGENT_COLLABORATION,
      ...FULL_SKILLS_AND_CONTEXT
    ]
  },
  {
    id: 'research-analysis',
    label: '深度调研',
    description:
      '网页与浏览器多源查证、多子代理并行调研、终端数据分析与图表脚本、办公研究报告制作与交付；排除代码分析、定时任务与系统管理。',
    tools: [
      ...READONLY_FILES,
      ...SAFE_WRITE_FILES,
      'delete_file',
      ...TERMINAL_COMMANDS,
      ...WEB_AND_BROWSER,
      ...OFFICE_FULL,
      ...SUBAGENT_COLLABORATION,
      ...FULL_SKILLS_AND_CONTEXT
    ]
  },
  {
    id: 'automation-ops',
    label: '自动化运维',
    description:
      '定时任务编排与巡检、终端脚本与日志排查、HTTP/浏览器拨测、文件与交付物归档及子代理协同；排除办公文档写、代码分析与系统管理。',
    tools: [
      ...READONLY_FILES,
      ...SAFE_WRITE_FILES,
      'delete_file',
      ...TERMINAL_COMMANDS,
      ...WEB_AND_BROWSER,
      ...WORKBENCH_DELIVERY,
      ...SUBAGENT_COLLABORATION,
      ...CRON_AUTOMATION,
      ...FULL_SKILLS_AND_CONTEXT
    ]
  },
  {
    id: 'local-read-only',
    label: '本地只读',
    description:
      '仅审阅本地文件、办公文档与会话历史并提供咨询建议；零写入、零删除、零命令执行、零网络访问。',
    tools: [...READONLY_FILES, 'office_inspect', 'workbench_context', ...READONLY_SKILLS_AND_CONTEXT]
  }
]

/** Resolve a preset against the live catalogue so unavailable or legacy-excluded tools are never injected. */
export function resolveAgentToolPreset(
  preset: AgentToolPreset,
  availableIds: readonly string[]
): string[] {
  const allowed = new Set(preset.tools)
  const resolved: string[] = []
  const seen = new Set<string>()
  for (const id of availableIds) {
    if (allowed.has(id) && !seen.has(id)) {
      seen.add(id)
      resolved.push(id)
    }
  }
  return resolved
}

export function matchesToolSelection(
  selected: readonly string[],
  target: readonly string[]
): boolean {
  const left = new Set(selected)
  const right = new Set(target)
  if (left.size !== right.size) return false
  for (const id of left) {
    if (!right.has(id)) return false
  }
  return true
}
