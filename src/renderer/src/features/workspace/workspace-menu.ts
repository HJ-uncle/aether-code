import { getCommand, isCommandEnabled, onCommandsChanged, registerCommands, type CommandDefinition } from '@renderer/core/platform/commands'
import { getEditorDisplayOptions, setEditorDisplayOptions } from '@renderer/core/editor/editor-display-options'
import { isWorkspaceMenuCommandEnabled, onWorkspaceMenuTargetChanged, WORKSPACE_MENU_COMMANDS, workspaceMenuTargetChanged,
  workspacePreviewActionAvailability, type WorkspaceMenuTarget } from './workspace-menu-contract'

let target: WorkspaceMenuTarget = { capabilities: [], active: false }
function publish(): void { workspaceMenuTargetChanged(target) }
export const subscribeWorkspaceMenuCommands = onWorkspaceMenuTargetChanged

export interface WorkspaceEditorMenuActions {
  isActive: () => boolean
  hasAction: (action: string) => boolean
  runAction: (action: string) => Promise<void>
  zoom: (direction: -1 | 0 | 1) => void
  focus: () => void
}

/** CodePreview owns this registration. Monaco's read-only flag is untouched. */
export function registerWorkspaceEditorMenuTarget(actions: WorkspaceEditorMenuActions): () => void {
  target = { ...target, active: actions.isActive(), capabilities: [...new Set([...target.capabilities, 'editor' as const])],
    editor: { hasAction: actions.hasAction } }
  publish()
  const definitions: CommandDefinition[] = [
    editorCommand(WORKSPACE_MENU_COMMANDS.find, '在当前文件中查找', '编辑', 'actions.find', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.findNext, '下一个匹配', '编辑', 'editor.action.nextMatchFindAction', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.findPrevious, '上一个匹配', '编辑', 'editor.action.previousMatchFindAction', actions),
    { id: WORKSPACE_MENU_COMMANDS.wordWrap, title: '切换自动换行', category: '预览', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.wordWrap, actions),
      run: () => { if (!enabled(WORKSPACE_MENU_COMMANDS.wordWrap, actions)) return
        setEditorDisplayOptions({ wordWrap: getEditorDisplayOptions().wordWrap === 'on' ? 'off' : 'on' }); actions.focus() } },
    editorCommand(WORKSPACE_MENU_COMMANDS.fold, '折叠代码', '预览', 'editor.fold', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.unfold, '展开代码', '预览', 'editor.unfold', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.goToLine, '转到行', '编辑', 'editor.action.gotoLine', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.matchBracket, '转到匹配括号', '编辑', 'editor.action.jumpToBracket', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.symbols, '转到文档符号', '编辑', 'editor.action.quickOutline', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.expandSelection, '扩大选区', '编辑', 'editor.action.smartSelect.expand', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.shrinkSelection, '缩小选区', '编辑', 'editor.action.smartSelect.shrink', actions),
    { id: WORKSPACE_MENU_COMMANDS.zoomIn, title: '增大代码字体', category: '预览', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.zoomIn, actions), run: () => { if (enabled(WORKSPACE_MENU_COMMANDS.zoomIn, actions)) actions.zoom(1) } },
    { id: WORKSPACE_MENU_COMMANDS.zoomOut, title: '减小代码字体', category: '预览', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.zoomOut, actions), run: () => { if (enabled(WORKSPACE_MENU_COMMANDS.zoomOut, actions)) actions.zoom(-1) } },
    { id: WORKSPACE_MENU_COMMANDS.resetZoom, title: '重置代码字体缩放', category: '预览', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.resetZoom, actions), run: () => { if (enabled(WORKSPACE_MENU_COMMANDS.resetZoom, actions)) actions.zoom(0) } }
  ]
  const dispose = registerCommands(definitions)
  return () => {
    dispose()
    if (target.editor?.hasAction === actions.hasAction) {
      target = { ...target, active: false, capabilities: target.capabilities.filter(value => value !== 'editor'), editor: undefined }
      publish()
    }
  }
}

export function registerWorkspaceSearchMenuTarget(actions: { available: () => boolean; show: (replace: boolean) => void }): { dispose: () => void; sync: () => void } {
  const available = (): boolean => actions.available()
  const sync = (): void => {
    target = { ...target, capabilities: [...new Set([...target.capabilities, 'search' as const, 'replace' as const])], searchAvailable: available() }
    publish()
  }
  const dispose = registerCommands([
    { id: WORKSPACE_MENU_COMMANDS.search, title: '在工作区中查找', category: '编辑',
      enabled: () => available() && isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.search, target), run: () => { if (available()) actions.show(false) } },
    { id: WORKSPACE_MENU_COMMANDS.replace, title: '在工作区中替换', category: '编辑',
      enabled: () => available() && isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.replace, target), run: () => { if (available()) actions.show(true) } }
  ])
  sync()
  return { sync, dispose: () => {
    dispose()
    target = { ...target, capabilities: target.capabilities.filter(value => value !== 'search' && value !== 'replace'), searchAvailable: false }; publish()
  } }
}

/** The existing file ActionMenu owns read state and Markdown mode. Reusing its
 * items avoids a second loader/mode store and naturally handles loading/files
 * for which Markdown or refresh is unavailable. */
function fileAction(label: RegExp): HTMLButtonElement | undefined {
  const panels = [...document.querySelectorAll<HTMLElement>('[aria-label="成果预览"][data-document-active="true"]')]
    .filter(panel => panel.getClientRects().length && !panel.closest('[hidden], [inert], [aria-hidden="true"]'))
  const panel = panels.find(candidate => candidate.contains(document.activeElement)) ?? panels.find(candidate => candidate.querySelector('.work-code-preview')) ?? panels.at(-1)
  const trigger = panel?.querySelector<HTMLButtonElement>('[aria-label="文件操作"]')
  if (!trigger || trigger.disabled) return undefined
  trigger.click()
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find(button => label.test(button.textContent ?? ''))
  if (!item || item.disabled) { trigger.click(); return undefined }
  item.click()
  return item
}

export function registerWorkspaceMenuCommands(): () => void {
  const dispose = registerCommands([
    { id: WORKSPACE_MENU_COMMANDS.refresh, title: '刷新预览', category: '预览', enabled: () => fileActionAvailable(/^刷新成果预览/),
      run: () => { fileAction(/^刷新成果预览/) } },
    { id: WORKSPACE_MENU_COMMANDS.markdown, title: '切换 Markdown 源码 / 渲染', category: '预览', enabled: () => fileActionAvailable(/^(查看 Markdown 源码|预览 Markdown)$/),
      run: () => { fileAction(/^(查看 Markdown 源码|预览 Markdown)$/) } }
  ])
  // A component may explicitly register a state-backed target later; the
  // built-in bridge remains the default for the existing ArtifactPanel.
  return () => { dispose(); target = { capabilities: [], active: false }; publish() }
}

function fileActionAvailable(label: RegExp): boolean {
  const panels = [...document.querySelectorAll<HTMLElement>('[aria-label="成果预览"]')].map(panel => ({
    active: panel.dataset.documentActive === 'true',
    visible: Boolean(panel.getClientRects().length && !panel.closest('[hidden], [inert], [aria-hidden="true"]')),
    focused: panel.contains(document.activeElement), path: panel.dataset.documentPath,
    loading: panel.dataset.fileReadStatus === 'loading',
    hasActions: Boolean(panel.querySelector('[aria-label="文件操作"]:not(:disabled)'))
  }))
  return workspacePreviewActionAvailability(panels, label.source.includes('Markdown') ? 'markdown' : 'refresh')
}

/** Parent provides this no-argument command. Direct invocation preserves its
 * returned promise, which executeCommand intentionally does not expose. */
export async function revealWorkspaceForMenu(): Promise<boolean> {
  if (!isCommandEnabled('aether.workspace.reveal')) return false
  await getCommand('aether.workspace.reveal')!.run()
  return true
}

function enabled(id: string, actions: WorkspaceEditorMenuActions): boolean {
  return actions.isActive() && isWorkspaceMenuCommandEnabled(id, target)
}
function editorCommand(id: string, title: string, category: string, action: string, actions: WorkspaceEditorMenuActions): CommandDefinition {
  return { id, title, category, enabled: () => enabled(id, actions) && actions.hasAction(action),
    run: () => { if (enabled(id, actions) && actions.hasAction(action)) void actions.runAction(action) } }
}

export const onWorkspaceMenuCommandsChanged = onCommandsChanged
