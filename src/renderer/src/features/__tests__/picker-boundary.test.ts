import { expect, test } from 'vitest'
import { SESSION_TOOLKITS, type SessionToolkit } from '@shared/toolkits'
import { draftToolkitIds, editDraftToolkits } from '../composer/toolkit-mentions'
import { mentionToken, type Mention } from '../conversation/shared/mention-context'
import {
  buildToolkitResourceItems,
  filterExplicitMentionToolkits,
  filterResourceItems,
  groupResourceItems,
  parseExplicitMentionToolkitQuery,
  type ResourceItem
} from '../conversation/shared/picker-boundary'

const pluginToolkit: SessionToolkit = {
  id: 'plugin-doc-reader--r2',
  name: '文档阅读插件',
  description: '读取与整理文档资料',
  toolNames: ['doc_read'],
  available: true
}

const catalogue: SessionToolkit[] = [
  pluginToolkit,
  ...SESSION_TOOLKITS.map(item => ({
    ...item,
    toolNames: [`${item.id}_list`],
    available: item.id !== 'automation',
    ...(item.id === 'automation' ? { reason: '当前档位不可用' } : {})
  }))
]

const fullSlashItems = (): ResourceItem[] => [
  { kind: 'skill', id: 'skill-pdf', label: 'PDF 整理', description: '整理并提取 PDF 内容' },
  { kind: 'mcp', id: 'mcp-github', label: 'GitHub', description: '仓库与 Issue 服务' },
  ...buildToolkitResourceItems(catalogue, true),
  { kind: 'kb', id: 'kb-handbook', label: '团队手册', description: '12 篇文档' }
]

test('/ 菜单统一收拢技能、外部服务（MCP）、工具包与插件、知识库，并隐藏空分类', () => {
  const items = fullSlashItems()
  const groups = groupResourceItems(items)
  expect(groups.map(group => [group.kind, group.label])).toEqual([
    ['skill', '技能'],
    ['mcp', '外部服务（MCP）'],
    ['toolkit', '工具包与插件'],
    ['kb', '知识库']
  ])
  // Builtin management toolkits appear before installed plugin toolkits.
  const toolkitGroup = groups.find(group => group.kind === 'toolkit')!
  expect(toolkitGroup.items.at(0)?.item.id).toBe(SESSION_TOOLKITS[0].id)
  expect(toolkitGroup.items.at(-1)?.item.id).toBe(pluginToolkit.id)
  expect(toolkitGroup.items.find(entry => entry.item.id === 'automation')?.item.available).toBe(false)

  // Empty categories are omitted automatically.
  const onlyKb = groupResourceItems(items.filter(item => item.kind === 'kb'))
  expect(onlyKb.map(group => group.kind)).toEqual(['kb'])
})

test('/ 菜单支持统一关键词过滤、分类前缀以及多词工具包名称（如 MCP 管理 / Skill 管理）', () => {
  const items = fullSlashItems()

  expect(filterResourceItems(items, 'mcp').map(item => item.id)).toEqual(['mcp-github'])
  expect(filterResourceItems(items, 'skill pdf').map(item => item.id)).toEqual(['skill-pdf'])
  expect(filterResourceItems(items, '知识库 手册').map(item => item.id)).toEqual(['kb-handbook'])
  expect(filterResourceItems(items, '工具包').every(item => item.kind === 'toolkit')).toBe(true)
  expect(filterResourceItems(items, 'toolkit:agent').map(item => item.id)).toEqual(['agent-management'])
  expect(filterResourceItems(items, '插件').map(item => item.id)).toEqual(['plugin-management', pluginToolkit.id])
  expect(filterResourceItems(items, '插件 阅读').map(item => item.id)).toEqual([pluginToolkit.id])

  // Multi-word builtin toolkit labels starting with "MCP" or "Skill" still match their toolkit.
  expect(filterResourceItems(items, 'MCP 管理').map(item => item.id)).toEqual(['mcp-management'])
  expect(filterResourceItems(items, 'Skill 管理').map(item => item.id)).toEqual(['skill-management'])
  expect(filterResourceItems(items, 'Agent 管理').map(item => item.id)).toEqual(['agent-management'])
})

test('工具包读取未就绪时，/ 中的工具包条目置为不可选并给出读取提示', () => {
  const pending = buildToolkitResourceItems(catalogue, false)
  expect(pending.every(item => item.available === false)).toBe(true)
  expect(pending.every(item => item.description === '正在读取会话工具包选择…')).toBe(true)
})

test('@ 默认菜单移除工具包，聚焦文件与对象；仅显式输入 @toolkit 时保留向后兼容', () => {
  for (const ordinary of ['', 'src', 'app.tsx', 'agent', 'mcp', '技能', '插件', 'tool']) {
    expect(parseExplicitMentionToolkitQuery(ordinary)).toBeNull()
    expect(filterExplicitMentionToolkits(catalogue, ordinary, true)).toEqual([])
  }

  expect(parseExplicitMentionToolkitQuery('toolkit')).toBe('')
  expect(filterExplicitMentionToolkits(catalogue, 'toolkit', true)).toHaveLength(catalogue.length)

  expect(parseExplicitMentionToolkitQuery('toolkit:agent-management')).toBe('agent-management')
  expect(filterExplicitMentionToolkits(catalogue, 'toolkit:agent-management', true).map(item => item.toolkitId)).toEqual(['agent-management'])

  expect(parseExplicitMentionToolkitQuery('toolkit 插件')).toBe('插件')
  expect(filterExplicitMentionToolkits(catalogue, 'toolkit 插件', true).map(item => item.toolkitId)).toEqual([
    'plugin-management',
    pluginToolkit.id
  ])
})

test('既有 @toolkit 草稿恢复与 session_toolkits 增删契约保持 100% 兼容', () => {
  const existing: Mention = { source: 'toolkit', path: 'plugin-management', displayText: '插件管理', textOffset: 0 }
  const restored = { text: `${mentionToken(existing)} 帮我检查插件`, mentions: [existing] }
  expect(draftToolkitIds(restored)).toEqual(['plugin-management'])
  // Adding a plugin toolkit via `/` (inserting the same toolkit mention token) merges cleanly.
  const added: Mention = { source: 'toolkit', path: pluginToolkit.id, displayText: pluginToolkit.name, textOffset: restored.text.length + 1 }
  const afterAdd = { text: `${restored.text} ${mentionToken(added)}`, mentions: [existing, added] }
  expect(editDraftToolkits(['plugin-management'], restored, afterAdd)).toEqual(['plugin-management', pluginToolkit.id])
  // Deleting either chip removes only that toolkit.
  expect(editDraftToolkits(['plugin-management', pluginToolkit.id], afterAdd, restored)).toEqual(['plugin-management'])
})
