// Pure menu targeting: no Electron, Monaco worker or workspace IPC required.
import { test, expect } from '@playwright/test'
import { isWorkspaceMenuCommandEnabled, WORKSPACE_MENU_COMMANDS, workspacePreviewActionAvailability } from '../src/renderer/src/features/workspace/workspace-menu-contract'

test('编辑与预览菜单只接受当前有效目标', () => {
  const editor = { hasAction: () => true }
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.find, { active: true, capabilities: ['editor'], editor })).toBe(true)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.find, { active: false, capabilities: ['editor'], editor })).toBe(false)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.find, { active: true, capabilities: ['editor'] })).toBe(false)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.find, { active: true, capabilities: [] })).toBe(false)
})

test('搜索替换与预览能力按真实组件可用性启用', () => {
  const base = { active: true, capabilities: ['search', 'replace', 'refresh', 'markdownSource'] as const, searchAvailable: true }
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.search, base)).toBe(true)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.replace, base)).toBe(true)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.replace, { ...base, searchAvailable: false })).toBe(false)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.refresh, base)).toBe(true)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.markdown, base)).toBe(true)
  expect(isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.markdown, { ...base, capabilities: [] })).toBe(false)
  expect(isWorkspaceMenuCommandEnabled('aether.workspace.save', base)).toBe(false)
})

test('预览动作不会落到隐藏、加载中或不支持的目标', () => {
  const preview = { active: true, visible: true, focused: false, path: '/notes/readme.md', loading: false, hasActions: true }
  expect(workspacePreviewActionAvailability([preview], 'markdown')).toBe(true)
  expect(workspacePreviewActionAvailability([preview], 'refresh')).toBe(true)
  expect(workspacePreviewActionAvailability([{ ...preview, visible: false }], 'refresh')).toBe(false)
  expect(workspacePreviewActionAvailability([{ ...preview, loading: true }], 'refresh')).toBe(false)
  expect(workspacePreviewActionAvailability([{ ...preview, path: '/notes/main.ts' }], 'markdown')).toBe(false)
  expect(workspacePreviewActionAvailability([{ ...preview, focused: false }, { ...preview, focused: true, loading: true }], 'refresh')).toBe(false)
})
