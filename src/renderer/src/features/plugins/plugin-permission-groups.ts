export type PermissionRiskBucket = 'low-read' | 'ui-interaction' | 'data-write' | 'ai-background'

export interface PermissionBucketMeta {
  id: PermissionRiskBucket
  title: string
  description: string
  defaultChecked: boolean
  tone: 'safe' | 'neutral' | 'warn' | 'high'
}

export const PERMISSION_RISK_BUCKETS: readonly PermissionBucketMeta[] = [
  {
    id: 'low-read',
    title: '低风险读取',
    description: '读取工作区文件、会话消息、知识库、技能、模型或配置，不修改数据。',
    defaultChecked: true,
    tone: 'safe',
  },
  {
    id: 'ui-interaction',
    title: '界面交互',
    description: '显示提示、弹窗、通知、剪贴板或与编辑器/输入框协作。',
    defaultChecked: true,
    tone: 'neutral',
  },
  {
    id: 'data-write',
    title: '写入与外部调用',
    description: '写入工作区文件、知识库、插件设置或调用外部 MCP 工具。',
    defaultChecked: false,
    tone: 'warn',
  },
  {
    id: 'ai-background',
    title: '调用模型与后台执行',
    description: '消耗模型额度运行 AI / Agent，或订阅事件与后台定时任务。',
    defaultChecked: false,
    tone: 'high',
  },
] as const

const CAPABILITY_BUCKET: Record<string, PermissionRiskBucket> = {
  'workspace.read': 'low-read',
  'session.read': 'low-read',
  'skills.read': 'low-read',
  'models.read': 'low-read',
  'agents.read': 'low-read',
  'mcp.read': 'low-read',
  'knowledge.read': 'low-read',
  'settings.read': 'low-read',
  'ui.dialogs': 'ui-interaction',
  'ui.notifications': 'ui-interaction',
  'ui.clipboard': 'ui-interaction',
  'ui.editor': 'ui-interaction',
  'ui.composer': 'ui-interaction',
  'workspace.write': 'data-write',
  'knowledge.write': 'data-write',
  'settings.write': 'data-write',
  'mcp.invoke': 'data-write',
  'ai.run': 'ai-background',
  'agents.manage': 'ai-background',
  'engine.tools': 'ai-background',
  'events.subscribe': 'ai-background',
  'background.run': 'ai-background',
}

const CAPABILITY_LABELS: Record<string, { title: string; summary: string }> = {
  'workspace.read': { title: '读取工作区文件', summary: '列出或读取当前绑定工作区中的文件内容' },
  'workspace.write': { title: '写入工作区文件', summary: '创建或修改当前绑定工作区中的文件' },
  'session.read': { title: '读取当前会话消息', summary: '读取当前对话的历史消息内容' },
  'skills.read': { title: '读取技能列表', summary: '查看已安装的技能说明与内容' },
  'models.read': { title: '读取模型列表', summary: '查看当前可用的模型配置' },
  'agents.read': { title: '读取 Agent 列表', summary: '查看可用 Agent 与运行状态' },
  'agents.manage': { title: '启动与控制 Agent', summary: '代表你运行子 Agent（可能产生模型费用与工具操作）' },
  'engine.tools': { title: '使用基础 Agent 工具', summary: '允许插件内置 Agent 调用文件、命令、搜索与技能等基础平台工具' },
  'ai.run': { title: '调用 AI 模型', summary: '直接调用大模型生成内容（可能产生模型费用）' },
  'mcp.read': { title: '读取 MCP 服务', summary: '查看已配置的 MCP 服务及工具目录' },
  'mcp.invoke': { title: '调用 MCP 工具', summary: '向外部 MCP 服务发送请求并执行操作' },
  'knowledge.read': { title: '检索知识库', summary: '搜索和读取知识库文档' },
  'knowledge.write': { title: '写入知识库', summary: '向知识库新增或修改文档' },
  'settings.read': { title: '读取插件设置', summary: '读取此插件自身保存的配置项' },
  'settings.write': { title: '写入插件设置', summary: '保存或修改此插件自身的配置项' },
  'ui.dialogs': { title: '显示对话框', summary: '弹出原生确认框或文件选择框' },
  'ui.notifications': { title: '发送系统通知', summary: '在应用内或系统通知栏弹出提示' },
  'ui.clipboard': { title: '访问剪贴板', summary: '读取或写入系统剪贴板文本' },
  'ui.editor': { title: '读写代码编辑器', summary: '读取选区、替换文本或定位代码行' },
  'ui.composer': { title: '读写对话输入框', summary: '读取、插入或提交对话输入框文本' },
  'events.subscribe': { title: '订阅宿主事件', summary: '监听编辑器、文件或会话生命周期事件' },
  'background.run': { title: '后台定时运行', summary: '按计划在后台自动执行插件任务' },
}

export function permissionBucketOf(capabilityId: string): PermissionRiskBucket {
  return CAPABILITY_BUCKET[capabilityId] ?? 'data-write'
}

export function permissionLabelOf(capabilityId: string): { title: string; summary: string } {
  return CAPABILITY_LABELS[capabilityId] ?? { title: capabilityId, summary: '插件声明的平台能力' }
}

/** Default checked capabilities for a fresh install: only low-read and ui-interaction buckets. */
export function defaultImportPermissions(requested: readonly string[]): string[] {
  return requested.filter(cap => {
    const bucket = permissionBucketOf(cap)
    return bucket === 'low-read' || bucket === 'ui-interaction'
  })
}

export function groupCapabilitiesByRisk(capabilities: readonly string[]): Array<{ bucket: PermissionBucketMeta; items: string[] }> {
  const map = new Map<PermissionRiskBucket, string[]>()
  for (const cap of capabilities) {
    const bucket = permissionBucketOf(cap)
    const list = map.get(bucket) ?? []
    list.push(cap)
    map.set(bucket, list)
  }
  return PERMISSION_RISK_BUCKETS
    .map(bucket => ({ bucket, items: map.get(bucket.id) ?? [] }))
    .filter(group => group.items.length > 0)
}
