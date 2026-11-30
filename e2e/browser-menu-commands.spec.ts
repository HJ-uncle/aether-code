// Pure browser-menu gating and display presets: no Electron or browser IPC.
import { test, expect } from '@playwright/test'
import {
  BROWSER_MENU_COMMANDS, isBrowserMenuCommandEnabled, zoomStep,
  type BrowserMenuTab
} from '../src/renderer/src/features/browser/browser-menu-contract'
import { DESKTOP_VIEWPORT, PHONE_VIEWPORT, viewportPreset } from '../src/renderer/src/features/browser/viewport-display'

const page: BrowserMenuTab = {
  tabId: 'visible', url: 'https://example.com', loading: false,
  canGoBack: true, canGoForward: false, zoomFactor: 1
}
const target = (tab: BrowserMenuTab | null = page, active = true) => ({ active, tab })

test('浏览器菜单只操作可见目标，并遵守导航与加载状态', () => {
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.back, target())).toBe(true)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.forward, target())).toBe(false)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.reload, target())).toBe(true)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.stop, target())).toBe(false)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.stop, target({ ...page, loading: true }))).toBe(true)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.reload, target({ ...page, loading: true }))).toBe(false)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.back, target(page, false))).toBe(false)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.copyAddress, target(null))).toBe(false)
})

test('插件页面禁用原生导航、视口和缩放，但保留刷新与地址操作', () => {
  const plugin = target({ ...page, pluginPage: { pluginId: 'sample', pageId: 'home', revision: 1, development: false } })
  for (const id of [BROWSER_MENU_COMMANDS.back, BROWSER_MENU_COMMANDS.stop, BROWSER_MENU_COMMANDS.viewportFit,
    BROWSER_MENU_COMMANDS.viewportDesktop, BROWSER_MENU_COMMANDS.viewportPhone, BROWSER_MENU_COMMANDS.zoomIn,
    BROWSER_MENU_COMMANDS.zoomOut, BROWSER_MENU_COMMANDS.resetZoom]) {
    expect(isBrowserMenuCommandEnabled(id, plugin)).toBe(false)
  }
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.reload, plugin)).toBe(true)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.focusAddress, plugin)).toBe(true)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.copyAddress, plugin)).toBe(true)
})

test('本地非网页预览禁用原生视口和缩放', () => {
  const preview = target({ ...page, localFile: { path: '/notes.txt', name: 'notes.txt', kind: 'text', size: 20 } })
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.viewportDesktop, preview)).toBe(false)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.zoomIn, preview)).toBe(false)
  expect(isBrowserMenuCommandEnabled(BROWSER_MENU_COMMANDS.copyAddress, preview)).toBe(true)
})

test('缩放和视口预设与网页显示菜单使用相同值', () => {
  expect(zoomStep(1, 1)).toBe(1.1)
  expect(zoomStep(-1, 1)).toBe(0.9)
  expect(zoomStep(1, 2)).toBe(2)
  expect(zoomStep(-1, 0.5)).toBe(0.5)
  expect(viewportPreset(DESKTOP_VIEWPORT)).toBe('desktop')
  expect(viewportPreset(PHONE_VIEWPORT)).toBe('phone')
  expect(viewportPreset(null)).toBe('fit')
})
