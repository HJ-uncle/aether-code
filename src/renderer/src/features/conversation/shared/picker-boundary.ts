import { isPluginToolkitId, isToolkitNameQuery, type SessionToolkit } from '@shared/toolkits'

export type ResourceKind = 'skill' | 'mcp' | 'toolkit' | 'kb' | 'plugin-command'

export interface ResourceItem {
  kind: ResourceKind
  id: string
  label: string
  description?: string
  toolkitSource?: 'builtin' | 'plugin'
  available?: boolean
  reason?: string
}

export interface ResourceGroup {
  kind: ResourceKind
  label: string
  items: Array<{ item: ResourceItem; index: number }>
}

export const RESOURCE_GROUPS: ReadonlyArray<{ kind: ResourceKind; label: string }> = [
  { kind: 'skill', label: '技能' },
  { kind: 'mcp', label: '外部服务（MCP）' },
  { kind: 'toolkit', label: '工具包与插件' },
  { kind: 'plugin-command', label: '插件命令' },
  { kind: 'kb', label: '知识库' }
]

const CATEGORY_QUERY_RE = /^(skill|skills|技能|mcp|外部服务|toolkit|toolkits|工具包|plugin|plugins|插件|command|commands|cmd|命令|kb|knowledge|知识库)(?:(?::|\s+)(.*))?$/
const EXPLICIT_MENTION_TOOLKIT_RE = /^toolkit(?:(?::|[ \u00a0\u3000]+)(.*))?$/i

function normalizeKeyword(value: string): string {
  return value.replace(/[ \u00a0\u3000]+/g, ' ').trim().toLocaleLowerCase()
}

function resourceSearchText(item: ResourceItem): string {
  const extra = item.kind === 'toolkit'
    ? item.toolkitSource === 'plugin' || isPluginToolkitId(item.id)
      ? '已安装插件 插件工具包 plugin toolkit'
      : '平台管理能力 内置工具包 toolkit'
    : item.kind === 'plugin-command'
      ? '插件命令 plugin command cmd'
      : ''
  return `${item.label} ${item.id} ${item.description ?? ''} ${extra}`.toLocaleLowerCase()
}

/** Convert toolkit catalogue rows into `/` picker items: builtin management first, then installed plugins. */
export function buildToolkitResourceItems(toolkits: readonly SessionToolkit[], selectionReady = true): ResourceItem[] {
  const mapRow = (toolkit: SessionToolkit, toolkitSource: 'builtin' | 'plugin'): ResourceItem => ({
    kind: 'toolkit',
    id: toolkit.id,
    label: toolkit.name,
    description: selectionReady ? (toolkit.reason || toolkit.description) : '正在读取会话工具包选择…',
    toolkitSource,
    available: toolkit.available && selectionReady,
    reason: selectionReady ? toolkit.reason : '正在读取会话工具包选择…'
  })
  const builtin = toolkits.filter(item => !isPluginToolkitId(item.id)).map(item => mapRow(item, 'builtin'))
  const plugins = toolkits.filter(item => isPluginToolkitId(item.id)).map(item => mapRow(item, 'plugin'))
  return [...builtin, ...plugins]
}

/** Unified keyword and category filtering for `/` capabilities and knowledge resources. */
export function filterResourceItems(items: readonly ResourceItem[], query: string): ResourceItem[] {
  const needle = normalizeKeyword(query)
  if (!needle) return [...items]
  const category = needle.match(CATEGORY_QUERY_RE)
  // Known multi-word toolkit names such as "MCP 管理" or "Skill 管理" start with a
  // category keyword; let them match across all items instead of trapping in one group.
  if (category && !isToolkitNameQuery(needle)) {
    const prefix = category[1]
    const rest = category[2]?.trim() ?? ''
    if (['plugin', 'plugins', '插件'].includes(prefix)) {
      return items.filter(item =>
        (item.kind === 'plugin-command' ||
          (item.kind === 'toolkit' &&
            (item.toolkitSource === 'plugin' || isPluginToolkitId(item.id) || item.id === 'plugin-management'))) &&
        (!rest || resourceSearchText(item).includes(rest))
      )
    }
    if (['command', 'commands', 'cmd', '命令'].includes(prefix)) {
      return items.filter(item => item.kind === 'plugin-command' && (!rest || resourceSearchText(item).includes(rest)))
    }
    const kind: ResourceKind =
      prefix === 'mcp' || prefix === '外部服务' ? 'mcp'
        : ['kb', 'knowledge', '知识库'].includes(prefix) ? 'kb'
          : ['toolkit', 'toolkits', '工具包'].includes(prefix) ? 'toolkit'
            : 'skill'
    return items.filter(item => item.kind === kind && (!rest || resourceSearchText(item).includes(rest)))
  }
  return items.filter(item => resourceSearchText(item).includes(needle))
}

/** Group filtered items in display order and drop empty categories. */
export function groupResourceItems(filtered: readonly ResourceItem[]): ResourceGroup[] {
  return RESOURCE_GROUPS
    .map(group => ({
      ...group,
      items: filtered.flatMap((item, index) => item.kind === group.kind ? [{ item, index }] : [])
    }))
    .filter(group => group.items.length > 0)
}

/**
 * `@` focuses on context & objects (files, attachments, materials, Agents).
 * Toolkits live in `/` by default; only an explicit `@toolkit` prefix unlocks
 * legacy keyboard compatibility in `@`.
 */
export function parseExplicitMentionToolkitQuery(keyword: string): string | null {
  const normalized = keyword.replace(/[ \u00a0\u3000]+/g, ' ').trim()
  const match = EXPLICIT_MENTION_TOOLKIT_RE.exec(normalized)
  if (!match) return null
  return (match[1] ?? '').trim().toLocaleLowerCase()
}

export interface MentionToolkitOption {
  id: string
  kind: 'toolkit'
  toolkitId: string
  name: string
  description: string
  available: boolean
  reason?: string
}

/** Filter toolkit options only when the user explicitly enters `@toolkit...`. */
export function filterExplicitMentionToolkits(
  toolkits: readonly SessionToolkit[],
  keyword: string,
  selectionReady = true
): MentionToolkitOption[] {
  const subQuery = parseExplicitMentionToolkitQuery(keyword)
  if (subQuery === null) return []
  const ordered = [
    ...toolkits.filter(item => !isPluginToolkitId(item.id)),
    ...toolkits.filter(item => isPluginToolkitId(item.id))
  ]
  return ordered
    .filter(toolkit => {
      if (!subQuery) return true
      const text = `${toolkit.name} ${toolkit.description} ${toolkit.id} ${isPluginToolkitId(toolkit.id) ? '已安装插件 插件工具包 plugin' : '平台管理能力 内置工具包'}`.toLocaleLowerCase()
      return text.includes(subQuery)
    })
    .map(toolkit => ({
      id: `toolkit:${toolkit.id}`,
      kind: 'toolkit' as const,
      toolkitId: toolkit.id,
      name: toolkit.name,
      description: toolkit.description,
      available: toolkit.available && selectionReady,
      reason: selectionReady ? toolkit.reason : '正在读取会话工具包选择…'
    }))
}
