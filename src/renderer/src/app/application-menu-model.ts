import { executeCommand, getCommand, isCommandEnabled } from '@renderer/core/platform/commands'
import { getKeybindingHint } from '@renderer/core/platform/keybindings'
import { openAppSettings } from '@renderer/features/settings/app-settings-navigation'
import { getVisibleTerminalMenuSessions, selectVisibleTerminalMenuSession } from '@renderer/features/terminal/terminal-menu'
import { WORKSPACE_MENU_TITLES } from '@renderer/features/workspace/workspace-menu-contract'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import type { AppSettings } from '@shared/ipc'
import type { Appearance } from '@shared/ipc'
import type { AppContextValue } from '@renderer/core/app-context'
import type { ApplicationMenuState } from './application-menu-state'

export type MenuItem = ContextMenuItem & { command?: string }
export interface Menu { label: string; items: MenuItem[] }
export interface ApplicationMenuModelInput {
  application: ApplicationMenuState | null
  settings: AppSettings
  updateSettings: AppContextValue['updateSettings']
  engine: AppContextValue['engine']
  extensionItems: ContextMenuItem[]
}

export function command(id: string, label?: string, separatorBefore = false): MenuItem {
  const title = label ?? getCommand(id)?.title ?? WORKSPACE_MENU_TITLES[id]
  return { id, label: title ?? '当前功能尚未就绪', disabled: !title || !isCommandEnabled(id), command: id,
    separatorBefore, hint: getKeybindingHint(id),
    onSelect: () => void executeCommand(id) }
}
export const group = (id: string, label: string, children: MenuItem[], separatorBefore = false): MenuItem => ({ id, label, children, separatorBefore, onSelect: () => {} })
const setting = (id: string, label: string, separatorBefore = false): MenuItem => ({ id: `setting:${id}`, label, separatorBefore, onSelect: () => openAppSettings(id) })
const external = (id: string, label: string, disabled: boolean, onSelect: () => void, separatorBefore = false, danger = false): MenuItem => ({ id, label, disabled, onSelect, separatorBefore, danger })

/** The same menu definition backs the DOM title bar and the native macOS menu. */
export function buildApplicationMenu({ application, settings, updateSettings, engine, extensionItems }: ApplicationMenuModelInput): Menu[] {
  const task = application?.task ?? null
  const taskItems: MenuItem[] = [
    external('my-work', '我的工作', !application, () => application!.onPage('home')),
    external('archived-task', '查看已归档任务', !application, () => application!.onShowArchivedTasks()),
    ...(task ? [
      external('conversation-selection', application!.conversationSelected ? '退出选择对话' : '选择对话', application?.page !== 'home', () => application!.onSelectConversation(), true),
      ...application!.taskActions
    ] : [external('no-active-task', '当前没有打开的任务', true, () => {})]),
    external('projects', '项目与目录', !application, () => application!.onPage('projects'), true),
    ...(application?.project ? [
      external('project-new', '在当前项目中新建任务…', application.project.archived, () => { void application!.onNewProjectTask(application.project!.path) }),
      external('project-pin', application.project.pinned ? '取消置顶项目' : '置顶项目', false, () => { void application!.onProjectPreference({ pinned: !application!.project!.pinned }) }),
      external('project-archive', application.project.archived ? '恢复项目' : '归档项目', false, () => { void application!.onProjectPreference({ archived: !application!.project!.archived }) })
    ] : [])
  ]
  const menus: Menu[] = [
    { label: '文件', items: [
      command('aether.work.new', '新任务'),
      group('open-task', '打开任务', [
        ...(application?.tasks ?? []).slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12).map(item => external(`task:${item.id}`, item.title, false, () => application!.onOpenTask(item.id))),
        ...(!application?.tasks.length ? [external('no-task', '暂无历史任务', true, () => {})] : []),
        command('aether.task.openLink', '从会话链接打开…', true)
      ]),
      group('file-workspace', '工作区标签', [command('aether.workspace.openLocal', '打开本机文件（只读预览）…'), command('aether.workspace.home', '新建首页标签'), command('aether.workspace.closeTab', '关闭当前工作区标签')], true),
      ...(task ? [command('aether.task.export', '导出当前任务（JSON）…', true)] : []),
      command('aether.app.quit', '退出 Aether', true)
    ] },
    { label: '任务', items: taskItems }
  ]
  if (task && application?.workspace) menus.push({ label: '编辑', items: [
    group('find', '查找', [command('aether.workspace.editor.find'), command('aether.workspace.editor.findPrevious'), command('aether.workspace.editor.findNext'), command('aether.workspace.search', undefined, true), command('aether.workspace.replace')]),
    group('select', '选择', [command('aether.workspace.editor.expandSelection'), command('aether.workspace.editor.shrinkSelection')]),
    group('goto', '转到', [command('aether.workspace.editor.goToLine'), command('aether.workspace.editor.matchBracket'), command('aether.workspace.editor.symbols')])
  ] })
  menus.push({ label: '查看', items: [
    command('aether.commandPalette.toggle', '命令面板'),
    external('navigation', '显示 / 收起应用导航', !application, () => application!.onToggleNavigation()),
    command('aether.workspace.toggle', '显示 / 收起当前任务工作区'),
    group('workspace', '工作区', [command('aether.workspace.conversation', '协作对话'), command('aether.workspace.home', '首页'), command('aether.workspace.files', '文件'), command('aether.workspace.canvas', 'AI 画布'), command('aether.workspace.sources', '附件'), command('aether.workspace.deliverables', '成果'), command('aether.workspace.changes', '文件改动'), command('aether.workspace.subagents', '子代理')], true),
    group('preview', '预览', [command('aether.workspace.preview.refresh'), command('aether.workspace.editor.wordWrap', undefined, true), command('aether.workspace.editor.fold'), command('aether.workspace.editor.unfold'), command('aether.workspace.preview.toggleMarkdown'), command('aether.workspace.editor.zoomIn', undefined, true), command('aether.workspace.editor.zoomOut'), command('aether.workspace.editor.resetZoom')], true),
    group('browser', '浏览器', [command('aether.browser.open'), command('aether.browser.newTab'), command('aether.browser.focusAddress', undefined, true), command('aether.browser.back'), command('aether.browser.forward'), command('aether.browser.reload'), command('aether.browser.stop'), command('aether.browser.copyAddress', undefined, true), group('browser-viewport', '网页视口', [command('aether.browser.viewportFit'), command('aether.browser.viewportDesktop'), command('aether.browser.viewportPhone')], true), group('browser-zoom', '网页缩放', [command('aether.browser.zoomIn'), command('aether.browser.zoomOut'), command('aether.browser.resetZoom')]), command('aether.browser.localFile', '在浏览器中打开本机文件…', true), command('aether.browser.localDirectory', '在浏览器中打开本机目录…'), setting('browser', '浏览器设置', true)], true),
    command('aether.services.activity', '活动与消息', true), command('aether.services.history', '消息历史')
  ] })
  if (task) {
    const sessions = getVisibleTerminalMenuSessions()
    menus.push({ label: '终端', items: [
      command('aether.panel.terminal', '显示 / 收起终端'), command('aether.terminal.newLocal'),
      group('terminal-select', '切换终端', sessions.length ? sessions.map(session => external(`terminal:${session.id}`, session.title, false, () => selectVisibleTerminalMenuSession(session.id))) : [external('terminal-none', '打开终端后可切换', true, () => {})], true),
      command('aether.terminal.rename', undefined, true), command('aether.terminal.copy', undefined, true), command('aether.terminal.paste'), command('aether.terminal.selectAll'), command('aether.terminal.addOutputToChat', undefined, true),
      command('aether.terminal.clear', undefined, true), command('aether.terminal.reconnect'), command('aether.terminal.restart'), command('aether.terminal.close', undefined, true), command('aether.terminal.closeOthers'), command('aether.terminal.closeAll')
    ] })
    menus.push({ label: '源代码管理', items: [
      command('aether.git.open', '打开源代码管理'), command('aether.git.refresh'), command('aether.git.init', undefined, true), command('aether.git.clone'),
      group('git-changes', '更改', [command('aether.git.stageSelected'), command('aether.git.stageAll'), command('aether.git.unstageSelected'), command('aether.git.unstageAll'), command('aether.git.discardSelected')], true),
      group('git-commit', '提交', [command('aether.git.commitStaged'), command('aether.git.commitAll')]),
      group('git-sync', '同步', [command('aether.git.fetch'), command('aether.git.pull'), command('aether.git.push'), command('aether.git.sync'), command('aether.git.publish')]),
      command('aether.git.checkout', undefined, true), command('aether.git.history', '提交历史 / 图谱')
    ] })
  }
  menus.push({ label: '工具', items: [
    group('agents', 'Agent', [external('manage-agents', '管理 Agent', !application, () => application!.onPage('agents')), command('aether.agents.new')]),
    group('automations', '自动化', [external('manage-automations', '管理自动化', !application, () => application!.onPage('automations')), command('aether.automations.new')]),
    group('plugins', '插件', [external('manage-plugins', '管理插件', !application, () => application!.onPage('plugins')), command('aether.plugins.new'), command('aether.plugins.import'), command('aether.plugins.development')])
  ] })
  const appearance: { id: Appearance; label: string }[] = [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }]
  menus.push({ label: '设置', items: [
    command('aether.view.appSettings', '打开设置'),
    group('settings-account', '账号与连接', [setting('account', '个人账号 / 登录'), setting('general', '引擎管理')]),
    group('settings-appearance', '外观与键盘', [...appearance.map(item => ({ id: `appearance:${item.id}`, label: `${settings.appearance === item.id ? '✓ ' : ''}${item.label}`, onSelect: () => void updateSettings({ appearance: item.id }) })), setting('appearance', '强调色与视觉效果', true), command('aether.preferences.openKeybindings', '键盘快捷键', true)]),
    group('settings-editor', '编辑与工作区', ['editor', 'terminal', 'files', 'search', 'git', 'browser'].map(id => setting(id, { editor: '文本编辑器', terminal: '终端', files: '文件', search: '搜索', git: '源代码管理', browser: '浏览器' }[id]!))),
    group('settings-ai', 'AI 与工具', [command('aether.view.models', '模型'), command('aether.view.security', '安全策略'), command('aether.view.codegraph', '代码图索引'), setting('mcp', 'MCP'), setting('skills', '技能'), setting('knowledge', '知识库'), setting('memory', '记忆')])
  ] })
  menus.push({ label: '窗口', items: [command('aether.window.minimize'), command('aether.window.maximize'), command('aether.window.close')] })
  menus.push({ label: '帮助', items: [
    command('aether.help.docs'), command('aether.preferences.openKeybindings', '键盘快捷键'),
    external('monitor', '引擎监控', !application, () => application!.onPage('monitor'), true), setting('general', '连接设置'),
    group('engine', engine.snapshot.mode === 'remote' ? '引擎连接' : '引擎', [command('aether.engine.start', engine.snapshot.mode === 'remote' ? '连接引擎' : undefined), command('aether.engine.stop', engine.snapshot.mode === 'remote' ? '断开连接' : undefined), command('aether.engine.restart', engine.snapshot.mode === 'remote' ? '重新连接' : undefined)]),
    command('aether.help.openLogs', '打开本机日志目录', true), command('aether.help.copyDiagnostics', '复制脱敏诊断摘要'), command('aether.help.about', '关于 Aether', true)
  ] })
  if (extensionItems.length) menus.push({ label: '插件', items: extensionItems.map(item => ({ ...item, hint: getKeybindingHint(item.id) })) })
  return menus
}
