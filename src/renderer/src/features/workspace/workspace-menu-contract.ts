export type WorkspaceMenuCapability =
  | 'editor' | 'search' | 'replace' | 'refresh' | 'markdownSource' | 'markdownPreview'

export interface WorkspaceMenuTarget {
  capabilities: readonly WorkspaceMenuCapability[]
  active: boolean
  editor?: { hasAction: (action: string) => boolean }
  searchAvailable?: boolean
}

export interface WorkspacePreviewTargetSnapshot {
  active: boolean
  visible: boolean
  focused: boolean
  path?: string
  loading: boolean
  hasActions: boolean
}

export function workspacePreviewActionAvailability(
  panels: readonly WorkspacePreviewTargetSnapshot[],
  action: 'refresh' | 'markdown'
): boolean {
  const panel = panels.filter(item => item.active && item.visible).find(item => item.focused) ??
    panels.filter(item => item.active && item.visible).at(-1)
  if (!panel?.hasActions || !panel.path) return false
  if (action === 'refresh') return !panel.loading
  return /\.md(?:own|arkdown)?$/i.test(panel.path) && !panel.loading
}

export const WORKSPACE_MENU_TITLES: Readonly<Record<string, string>> = {
  'aether.workspace.editor.find': '在当前文件中查找',
  'aether.workspace.editor.findNext': '下一个匹配',
  'aether.workspace.editor.findPrevious': '上一个匹配',
  'aether.workspace.search': '在工作区中查找',
  'aether.workspace.replace': '在工作区中替换',
  'aether.workspace.preview.refresh': '刷新预览',
  'aether.workspace.editor.wordWrap': '切换自动换行',
  'aether.workspace.editor.fold': '折叠代码',
  'aether.workspace.editor.unfold': '展开代码',
  'aether.workspace.preview.toggleMarkdown': '切换 Markdown 源码 / 渲染',
  'aether.workspace.editor.zoomIn': '增大代码字体',
  'aether.workspace.editor.zoomOut': '减小代码字体',
  'aether.workspace.editor.resetZoom': '重置代码字体缩放',
  'aether.workspace.editor.goToLine': '转到行',
  'aether.workspace.editor.matchBracket': '转到匹配括号',
  'aether.workspace.editor.symbols': '转到文档符号',
  'aether.workspace.editor.expandSelection': '扩大选区',
  'aether.workspace.editor.shrinkSelection': '缩小选区'
}

export const WORKSPACE_MENU_COMMANDS = {
  find: 'aether.workspace.editor.find',
  findNext: 'aether.workspace.editor.findNext',
  findPrevious: 'aether.workspace.editor.findPrevious',
  search: 'aether.workspace.search',
  replace: 'aether.workspace.replace',
  refresh: 'aether.workspace.preview.refresh',
  wordWrap: 'aether.workspace.editor.wordWrap',
  fold: 'aether.workspace.editor.fold',
  unfold: 'aether.workspace.editor.unfold',
  markdown: 'aether.workspace.preview.toggleMarkdown',
  zoomIn: 'aether.workspace.editor.zoomIn',
  zoomOut: 'aether.workspace.editor.zoomOut',
  resetZoom: 'aether.workspace.editor.resetZoom',
  goToLine: 'aether.workspace.editor.goToLine',
  matchBracket: 'aether.workspace.editor.matchBracket',
  symbols: 'aether.workspace.editor.symbols',
  expandSelection: 'aether.workspace.editor.expandSelection',
  shrinkSelection: 'aether.workspace.editor.shrinkSelection'
} as const

const capabilityFor: Readonly<Record<string, WorkspaceMenuCapability>> = {
  [WORKSPACE_MENU_COMMANDS.find]: 'editor',
  [WORKSPACE_MENU_COMMANDS.findNext]: 'editor',
  [WORKSPACE_MENU_COMMANDS.findPrevious]: 'editor',
  [WORKSPACE_MENU_COMMANDS.wordWrap]: 'editor',
  [WORKSPACE_MENU_COMMANDS.fold]: 'editor',
  [WORKSPACE_MENU_COMMANDS.unfold]: 'editor',
  [WORKSPACE_MENU_COMMANDS.zoomIn]: 'editor',
  [WORKSPACE_MENU_COMMANDS.zoomOut]: 'editor',
  [WORKSPACE_MENU_COMMANDS.resetZoom]: 'editor',
  [WORKSPACE_MENU_COMMANDS.goToLine]: 'editor',
  [WORKSPACE_MENU_COMMANDS.matchBracket]: 'editor',
  [WORKSPACE_MENU_COMMANDS.symbols]: 'editor',
  [WORKSPACE_MENU_COMMANDS.expandSelection]: 'editor',
  [WORKSPACE_MENU_COMMANDS.shrinkSelection]: 'editor',
  [WORKSPACE_MENU_COMMANDS.search]: 'search',
  [WORKSPACE_MENU_COMMANDS.replace]: 'replace',
  [WORKSPACE_MENU_COMMANDS.refresh]: 'refresh',
  [WORKSPACE_MENU_COMMANDS.markdown]: 'markdownSource'
}

/** Registry subscriptions do not observe ordinary React state. Hosts notify the
 * menu after preview identity/mode changes so enablement cannot become stale. */
export function workspaceMenuTargetChanged(target: WorkspaceMenuTarget): void {
  for (const listener of listeners) listener(target)
}
const listeners = new Set<(target: WorkspaceMenuTarget) => void>()
export function onWorkspaceMenuTargetChanged(listener: (target: WorkspaceMenuTarget) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function isWorkspaceMenuCommandEnabled(id: string, target: WorkspaceMenuTarget | null): boolean {
  if (!target?.active) return false
  const capability = capabilityFor[id]
  if (!capability || !target.capabilities.includes(capability)) return false
  if ((id === WORKSPACE_MENU_COMMANDS.search || id === WORKSPACE_MENU_COMMANDS.replace) && !target.searchAvailable) return false
  if (capability === 'editor' && !target.editor) return false
  return true
}
