import { notifyCommandsChanged, registerCommands, type CommandDefinition } from '@renderer/core/platform/commands'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import {
  browserAction, createBrowserTab, openBrowser, reloadBrowserTab
} from './browser-store'
import {
  BROWSER_MENU_COMMANDS, isBrowserMenuCommandEnabled, zoomStep,
  type BrowserMenuCommand, type BrowserMenuTarget
} from './browser-menu-contract'
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT } from './viewport-display'
import type { BrowserViewport } from '@shared/browser'

let target: BrowserMenuTarget = { active: false, tab: null }
let actions: { focusAddress: () => void } | undefined
let navigation: ((action: 'open' | 'newTab') => void | Promise<void>) | null = null

/** The application shell reveals the owning surface before creating a tab. */
export function registerBrowserMenuNavigation(handler: typeof navigation): () => void {
  navigation = handler
  return () => { if (navigation === handler) navigation = null }
}

export const getBrowserMenuTarget = (): BrowserMenuTarget => target
const listeners = new Set<() => void>()
export function onBrowserMenuTargetChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** BrowserView owns the target so a hidden fixed-tab surface cannot receive
 * commands intended for the visible browser. */
export function setBrowserMenuTarget(value: BrowserMenuTarget | null, nextActions?: { focusAddress: () => void }): () => void {
  target = value ?? { active: false, tab: null }
  actions = nextActions
  for (const listener of listeners) listener()
  notifyCommandsChanged()
  return () => {
    if (actions !== nextActions) return
    target = { active: false, tab: null }
    actions = undefined
    for (const listener of listeners) listener()
    notifyCommandsChanged()
  }
}

function current(command: BrowserMenuCommand): BrowserMenuTarget & { tab: NonNullable<BrowserMenuTarget['tab']> } | undefined {
  return isBrowserMenuCommandEnabled(command, target) && target.tab
    ? target as BrowserMenuTarget & { tab: NonNullable<BrowserMenuTarget['tab']> }
    : undefined
}

function enabled(command: BrowserMenuCommand): () => boolean {
  return () => isBrowserMenuCommandEnabled(command, target)
}

export function registerBrowserMenuCommands(): () => void {
  const definitions: CommandDefinition[] = [
    { id: BROWSER_MENU_COMMANDS.open, title: '打开内置浏览器', category: '浏览器', run: () => navigation?.('open') ?? openBrowser() },
    { id: BROWSER_MENU_COMMANDS.newTab, title: '新建网页标签', category: '浏览器', run: () => navigation?.('newTab') ?? createBrowserTab() },
    { id: BROWSER_MENU_COMMANDS.back, title: '网页后退', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.back), run: () => nativeAction('back') },
    { id: BROWSER_MENU_COMMANDS.forward, title: '网页前进', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.forward), run: () => nativeAction('forward') },
    { id: BROWSER_MENU_COMMANDS.reload, title: '刷新网页', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.reload), run: () => {
      const value = current(BROWSER_MENU_COMMANDS.reload)
      if (value) browserAction(() => reloadBrowserTab(value.tab.tabId))
    } },
    { id: BROWSER_MENU_COMMANDS.stop, title: '停止加载网页', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.stop), run: () => nativeAction('stop') },
    { id: BROWSER_MENU_COMMANDS.focusAddress, title: '聚焦网页地址栏', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.focusAddress), run: () => {
      if (current(BROWSER_MENU_COMMANDS.focusAddress)) actions?.focusAddress()
    } },
    { id: BROWSER_MENU_COMMANDS.copyAddress, title: '复制网页地址', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.copyAddress), run: () => {
      const value = current(BROWSER_MENU_COMMANDS.copyAddress)
      if (!value) return
      browserAction(async () => {
        await writeClipboardText(value.tab.localFile?.path ?? value.tab.url)
        toast.success(value.tab.localFile ? '文件路径已复制' : '网页地址已复制')
      })
    } },
    viewportCommand(BROWSER_MENU_COMMANDS.viewportFit, '网页视口：适应区域', null),
    viewportCommand(BROWSER_MENU_COMMANDS.viewportDesktop, '网页视口：桌面 1280 × 800', DESKTOP_VIEWPORT),
    viewportCommand(BROWSER_MENU_COMMANDS.viewportPhone, '网页视口：手机 390 × 844', PHONE_VIEWPORT),
    { id: BROWSER_MENU_COMMANDS.zoomIn, title: '放大网页', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.zoomIn), run: () => zoom(1) },
    { id: BROWSER_MENU_COMMANDS.zoomOut, title: '缩小网页', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.zoomOut), run: () => zoom(-1) },
    { id: BROWSER_MENU_COMMANDS.resetZoom, title: '重置网页缩放', category: '浏览器', enabled: enabled(BROWSER_MENU_COMMANDS.resetZoom), run: () => zoom(0) }
  ]
  return registerCommands(definitions)
}

function nativeAction(action: 'back' | 'forward' | 'stop'): void {
  const command = BROWSER_MENU_COMMANDS[action]
  const value = current(command)
  if (value) browserAction(() => window.aether.browser.action({ tabId: value.tab.tabId, action }))
}

function zoom(direction: -1 | 0 | 1): void {
  const command = direction > 0 ? BROWSER_MENU_COMMANDS.zoomIn : direction < 0 ? BROWSER_MENU_COMMANDS.zoomOut : BROWSER_MENU_COMMANDS.resetZoom
  const value = current(command)
  if (!value) return
  const zoomFactor = direction === 0 ? 1 : zoomStep(direction, value.tab.zoomFactor)
  browserAction(() => window.aether.browser.action({ tabId: value.tab.tabId, action: 'zoom', zoomFactor }))
}

function viewportCommand(id: BrowserMenuCommand, title: string, viewport: BrowserViewport | null): CommandDefinition {
  return { id, title, category: '浏览器', enabled: enabled(id), run: () => {
    const value = current(id)
    if (value) browserAction(() => window.aether.browser.action({ tabId: value.tab.tabId, action: 'viewport', viewport }))
  } }
}
