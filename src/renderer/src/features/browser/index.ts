import { registerCommands } from '@renderer/core/platform/commands'
import { registerKeybindings } from '@renderer/core/platform/keybindings'
import { registerSettings } from '../settings/settings-registry'
import { openAppSettings } from '../settings/app-settings-navigation'
import { browserAction, createBrowserTab, disposeBrowser, initializeBrowser, openBrowser } from './browser-store'

export { openBrowser } from './browser-store'
export { registerBrowserMenuCommands } from './browser-menu'

export function registerBrowserContribution(): () => void {
  const commands = registerCommands([
    {
      id: 'aether.browser.open',
      title: '打开内置浏览器',
      category: '浏览器',
      run: () => openBrowser()
    },
    {
      id: 'aether.browser.openToSide',
      title: '在右侧打开浏览器',
      category: '浏览器',
      run: async () => {
        await openBrowser()
      }
    },
    {
      id: 'aether.browser.settings',
      title: '打开浏览器设置',
      category: '浏览器',
      run: () => openAppSettings('browser')
    },
    {
      id: 'aether.browser.newTab',
      title: '新建网页标签',
      category: '浏览器',
      run: () => {
        browserAction(() => createBrowserTab())
      }
    }
  ])
  const keys = registerKeybindings([{ key: 'ctrl+alt+b', command: 'aether.browser.openToSide' }])
  const settings = registerSettings([
    {
      key: 'browser.homeUrl',
      label: '浏览器默认地址',
      description: '新建网页标签的默认地址，可填写项目开发服务地址。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['browser', '网页', '网址', 'localhost', '浏览器']
    },
    {
      key: 'browser.zoomFactor',
      label: '默认网页缩放',
      description: '设置新建网页的显示缩放比例。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['browser', 'zoom', '网页', '缩放']
    },
    {
      key: 'browser.defaultViewport',
      label: '默认浏览器视口',
      description: '选择桌面、手机或自适应网页视口。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['browser', 'viewport', '手机', '桌面', '响应式']
    },
    {
      key: 'browser.persistSession',
      label: '保存网页登录状态',
      description: '保留浏览器的 Cookie、登录和站点存储。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['cookie', '登录', '会话', '缓存']
    },
    {
      key: 'browser.aiEnabled',
      label: '允许 AI 使用内置浏览器',
      description: '让当前对话的 AI 读取与操作内置网页。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['ai', '测试', 'browser', '浏览器']
    },
    {
      key: 'browser.connectionMode',
      label: '连接模式与外部登录态',
      description: '选择内置浏览器、独立持久化外部 Chrome/Edge 登录目录或外部 CDP 回环地址。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['chrome', 'edge', 'cdp', '外部浏览器', '登录态', '连接模式', 'persistent-profile', 'external']
    },
    {
      key: 'browser.externalChannel',
      label: '外部浏览器通道',
      description: '选择自动探测、Google Chrome 或 Microsoft Edge。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['chrome', 'edge', 'msedge', '浏览器通道', '外部浏览器']
    },
    {
      key: 'browser.cdpUrl',
      label: '外部 CDP 回环地址',
      description: '高级模式下连接本机回环远程调试端口（仅允许 127.0.0.1 / localhost / [::1]）。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['cdp', '9222', '127.0.0.1', 'chrome 136', '远程调试', '启动命令']
    },
    {
      key: 'browser.externalAutoAttachExistingTabs',
      label: '允许接管外部已有网页标签',
      description: '默认关闭，仅操作 Aether 新建的标签页；开启后允许访问外部浏览器中已打开的 HTTP/HTTPS 网页。',
      section: 'browser',
      category: '功能 / 浏览器',
      scope: 'user',
      keywords: ['标签', '隐私', '接管', '已有标签', '外部浏览器']
    }
  ])
  void initializeBrowser()
  return () => {
    commands()
    keys()
    settings()
    disposeBrowser()
  }
}
