import { registerCommands } from '@renderer/core/platform/commands'
import { toast } from '@renderer/core/toast'
import { copyVisibleDiagnostics, openAboutDialog, openHelpGuide } from './help-store'

export { HelpDialogs } from './HelpDialogs'
export const HELP_COMMANDS = {
  userGuide: 'aether.help.userGuide',
  accountGuide: 'aether.help.accountGuide',
  pluginApi: 'aether.help.pluginApi',
  about: 'aether.help.about',
  copyDiagnostics: 'aether.help.copyDiagnostics',
  openLogs: 'aether.help.openLogs',
  quit: 'aether.app.quit',
  minimize: 'aether.window.minimize',
  maximize: 'aether.window.maximize',
  close: 'aether.window.close'
} as const

function visibleError(error: unknown, fallback: string): void {
  toast.error(error instanceof Error ? error.message : fallback)
}

export function registerHelpCommands(): () => void {
  return registerCommands([
    { id: HELP_COMMANDS.userGuide, title: '用户指南', category: '帮助',
      run: () => openHelpGuide('user-guide').catch(error => visibleError(error, '用户指南暂时不可用。')) },
    // There is no account-guide.md in this distribution. Do not substitute an
    // invented document or enable a menu item which can never produce content.
    { id: HELP_COMMANDS.accountGuide, title: '账号指南（当前版本未提供）', category: '帮助', enabled: () => false,
      run: () => { toast.info('当前版本尚未提供账号指南。') } },
    { id: HELP_COMMANDS.pluginApi, title: '插件 API 文档', category: '帮助',
      run: async () => {
        try { await window.aether.application.openHelp('plugin-api'); toast.info('已在系统浏览器中打开插件 API 文档。') }
        catch (error) { visibleError(error, '插件 API 文档暂时不可用。') }
      } },
    { id: HELP_COMMANDS.about, title: '关于 Aether', category: '帮助',
      run: () => openAboutDialog().then(() => undefined).catch(error => visibleError(error, '无法读取诊断信息。')) },
    { id: HELP_COMMANDS.copyDiagnostics, title: '复制诊断摘要', category: '帮助',
      run: () => copyVisibleDiagnostics().then(() => toast.success('已复制诊断摘要'), error => visibleError(error, '复制诊断摘要失败。')) },
    { id: HELP_COMMANDS.openLogs, title: '打开日志目录', category: '帮助',
      run: () => window.aether.application.openDiagnostics()
        .then(opened => { if (!opened) toast.error('日志目录不可用，请先启动一次应用。') })
        .catch(error => visibleError(error, '无法打开日志目录。')) },
    { id: HELP_COMMANDS.quit, title: '退出 Aether', category: '应用',
      run: () => window.aether.application.quit().catch(error => visibleError(error, '无法退出应用。')) },
    { id: HELP_COMMANDS.minimize, title: '最小化窗口', category: '窗口',
      run: () => window.aether.window.minimize().catch(error => visibleError(error, '无法最小化窗口。')) },
    { id: HELP_COMMANDS.maximize, title: '最大化 / 还原窗口', category: '窗口',
      run: () => window.aether.window.toggleMaximize().catch(error => visibleError(error, '无法切换窗口大小。')) },
    { id: HELP_COMMANDS.close, title: '关闭窗口', category: '窗口',
      run: () => window.aether.window.close().catch(error => visibleError(error, '无法关闭窗口。')) }
  ])
}
