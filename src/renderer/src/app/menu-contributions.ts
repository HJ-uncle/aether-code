import { registerCommands } from '@renderer/core/platform/commands'
import { openLocalBrowserDirectory, openLocalBrowserFile } from '@renderer/features/browser/browser-store'
export { registerTerminalMenuCommands } from '@renderer/features/terminal/terminal-menu'

export function registerBrowserLocalCommands(): () => void {
  return registerCommands([
    { id: 'aether.browser.localFile', title: '在浏览器中打开本机文件', category: '浏览器', run: () => openLocalBrowserFile() },
    { id: 'aether.browser.localDirectory', title: '在浏览器中打开本机目录', category: '浏览器', run: () => openLocalBrowserDirectory() }
  ])
}
