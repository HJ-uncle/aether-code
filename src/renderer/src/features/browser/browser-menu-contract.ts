import type { BrowserTabState } from '@shared/browser'

export const BROWSER_MENU_COMMANDS = {
  open: 'aether.browser.open',
  newTab: 'aether.browser.newTab',
  back: 'aether.browser.back',
  forward: 'aether.browser.forward',
  reload: 'aether.browser.reload',
  stop: 'aether.browser.stop',
  focusAddress: 'aether.browser.focusAddress',
  copyAddress: 'aether.browser.copyAddress',
  viewportFit: 'aether.browser.viewportFit',
  viewportDesktop: 'aether.browser.viewportDesktop',
  viewportPhone: 'aether.browser.viewportPhone',
  zoomIn: 'aether.browser.zoomIn',
  zoomOut: 'aether.browser.zoomOut',
  resetZoom: 'aether.browser.resetZoom'
} as const

export type BrowserMenuCommand = typeof BROWSER_MENU_COMMANDS[keyof typeof BROWSER_MENU_COMMANDS]

export type BrowserMenuTab = Pick<BrowserTabState,
  'tabId' | 'url' | 'loading' | 'canGoBack' | 'canGoForward' | 'zoomFactor' | 'pluginPage' | 'localFile'>

export interface BrowserMenuTarget {
  active: boolean
  tab: BrowserMenuTab | null
}

const nativePage = (target: BrowserMenuTarget | null): target is BrowserMenuTarget & { tab: BrowserMenuTab } =>
  Boolean(target?.active && target.tab && !target.tab.pluginPage &&
    target.tab.localFile?.kind !== 'text' && target.tab.localFile?.kind !== 'binary' && target.tab.localFile?.kind !== 'directory')

export const zoomStep = (direction: -1 | 1, factor: number): number => {
  const steps = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2]
  return direction > 0
    ? steps.find(value => value > factor + 0.001) ?? steps.at(-1)!
    : [...steps].reverse().find(value => value < factor - 0.001) ?? steps[0]
}

/** Native page operations must never fall through to a different or background tab. */
export function isBrowserMenuCommandEnabled(id: BrowserMenuCommand, target: BrowserMenuTarget | null): boolean {
  if (id === BROWSER_MENU_COMMANDS.open || id === BROWSER_MENU_COMMANDS.newTab) return true
  if (!target?.active || !target.tab) return false
  switch (id) {
    case BROWSER_MENU_COMMANDS.back: return !target.tab.pluginPage && target.tab.canGoBack
    case BROWSER_MENU_COMMANDS.forward: return !target.tab.pluginPage && target.tab.canGoForward
    case BROWSER_MENU_COMMANDS.reload: return !target.tab.loading
    case BROWSER_MENU_COMMANDS.stop: return !target.tab.pluginPage && target.tab.loading
    case BROWSER_MENU_COMMANDS.focusAddress: return true
    case BROWSER_MENU_COMMANDS.copyAddress: return Boolean(target.tab.localFile?.path ?? target.tab.url)
    default: return nativePage(target)
  }
}
