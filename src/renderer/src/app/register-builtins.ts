/**
 * Register engine actions and application navigation.
 * The workspace surface owns its session and panel navigation.
 */
import { registerCommands } from '@renderer/core/platform/commands'
import { registerKeybindings } from '@renderer/core/platform/keybindings'
import { restartEngine, startEngine, stopEngine } from '@renderer/core/engine/client'
import { openAppSettings } from '../features/settings/app-settings-navigation'
import { requestSessionTerminal } from '../features/terminal/terminal-navigation'
import { registerBrowserContribution, registerBrowserMenuCommands } from '../features/browser'
import { registerWorkspaceMenuCommands } from '@renderer/features/workspace/workspace-menu'
import { registerBrowserLocalCommands, registerTerminalMenuCommands } from './menu-contributions'
import { registerGitMenuCommands } from '@renderer/features/git/git-menu'
import { registerHelpCommands } from '@renderer/features/help/help-menu'
import { getEngineStorageKey } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { getSessionState } from '@renderer/features/sessions/state'
import { requestSessionExportDialog, requestSessionImportDialog } from '@renderer/features/sessions/session-portability'
import { requestPeerMeshDrawer } from '@renderer/features/mesh/peer-mesh-client'

export function registerContributions(): () => void {
  const disposeBrowser = registerBrowserContribution()
  const disposeWorkspace = registerWorkspaceMenuCommands()
  const disposeBrowserMenu = registerBrowserMenuCommands()
  const disposeLocal = registerBrowserLocalCommands()
  const disposeTerminal = registerTerminalMenuCommands()
  const disposeGit = registerGitMenuCommands()
  const disposeHelp = registerHelpCommands()
  const disposeCommands = registerCommands([
    { id: 'aether.engine.start', title: '启动引擎', category: '引擎', when: '!engineBusy',
      run: () => startEngine().then(() => undefined) },
    { id: 'aether.engine.stop', title: '停止引擎', category: '引擎', when: 'engineReady',
      run: () => stopEngine().then(() => undefined) },
    { id: 'aether.engine.restart', title: '重启引擎', category: '引擎', when: '!engineBusy',
      run: () => restartEngine().then(() => undefined) },
    { id: 'aether.session.importBundle', title: '导入会话包…', category: '会话', when: 'engineReady',
      run: () => { requestSessionImportDialog() } },
    { id: 'aether.mesh.open', title: '设备协同与局域网同步…', category: '会话', when: 'engineReady',
      run: () => { requestPeerMeshDrawer() } },
    { id: 'aether.session.exportBundle', title: '导出当前会话包…', category: '会话', when: 'engineReady',
      run: () => {
        const activeId = getSessionState(getEngineStorageKey()).activeTaskId
        if (!activeId) {
          toast.info('当前没有打开的会话可导出')
          return
        }
        requestSessionExportDialog(activeId)
      } },
    { id: 'aether.terminal.newLocal', title: '新建终端', category: '终端', run: () => requestSessionTerminal('new') },
    { id: 'aether.panel.terminal', title: '切换终端面板', category: '视图', run: () => requestSessionTerminal('toggle') },
    { id: 'aether.view.models', title: '管理模型', category: '视图', run: () => openAppSettings('models') },
    { id: 'aether.view.security', title: '安全策略', category: '视图', run: () => openAppSettings('security') },
    { id: 'aether.view.appSettings', title: '打开设置', category: '视图', run: () => openAppSettings() },
    { id: 'aether.view.codegraph', title: '代码图索引', category: '视图', run: () => openAppSettings('codegraph') },
    { id: 'aether.preferences.openKeybindings', title: '打开键盘快捷方式', category: '首选项',
      run: () => openAppSettings('keybindings') },
    { id: 'aether.services.activity', title: '活动与消息', category: '视图',
      run: () => { window.dispatchEvent(new CustomEvent('aether:open-service-tray', { detail: { variant: 'activity' } })) } },
    { id: 'aether.services.history', title: '消息历史', category: '视图',
      run: () => { window.dispatchEvent(new CustomEvent('aether:open-service-tray', { detail: { variant: 'history' } })) } }
  ])
  const disposeKeybindings = registerKeybindings([
    { key: 'ctrl+shift+m', command: 'aether.view.models' },
    { key: 'ctrl+,', command: 'aether.view.appSettings' },
    { key: 'ctrl+`', command: 'aether.panel.terminal' }
  ])
  return () => {
    disposeKeybindings()
    disposeCommands()
    disposeHelp()
    disposeGit()
    disposeTerminal()
    disposeLocal()
    disposeBrowserMenu()
    disposeWorkspace()
    disposeBrowser()
  }
}
