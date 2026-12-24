/** Pure native macOS menu snapshot, template, validation and action-routing contracts. */
import { expect, test } from 'vitest'
import {
  buildMacNativeMenuSnapshot,
  buildNativeMenuTemplate,
  findNativeMenuItem,
  isNativeMenuActionAllowed,
  nativeMenuActionId,
  parseNativeMenuInvoke,
  parseNativeMenuSnapshot,
  type NativeApplicationMenuSource,
  type NativeMenuSnapshot
} from '../native-application-menu'
import { resolveNativeMenuAction } from '../../renderer/src/app/native-application-menu-actions'
import type { Menu } from '../../renderer/src/app/application-menu-model'
import { formatNativeAccelerator } from '../../renderer/src/core/platform/keybindings'
import { setNativeMenuShortcuts, shouldDeferToNativeMenu } from '../../renderer/src/core/platform/native-menu-shortcuts'

const source: NativeApplicationMenuSource[] = [
  { label: '文件', items: [
    { id: 'aether.work.new', label: '新任务', command: 'aether.work.new' },
    { id: 'aether.app.quit', label: '退出 Aether', separatorBefore: true }
  ] },
  { label: '任务', items: [{ id: 'noop', label: '当前没有打开的任务', disabled: true }] },
  { label: '编辑', items: [{ id: 'find', label: '查找', children: [{ id: 'aether.find', label: '查找', command: 'aether.find' }] }] },
  { label: '窗口', items: [
    { id: 'aether.window.minimize', label: '最小化' },
    { id: 'aether.window.maximize', label: '最大化' },
    { id: 'aether.window.close', label: '关闭' }
  ] }
]

test('macOS snapshot includes App/editor roles, window roles, settings and effective accelerators', () => {
  const snapshot = buildMacNativeMenuSnapshot(source, 7, command => command === 'aether.work.new' ? 'CommandOrControl+N' : undefined)
  expect(snapshot.revision).toBe(7)
  const app = snapshot.menus[0]
  expect(app.label).toBe('Aether')
  expect(app.items[0]).toMatchObject({ label: '关于 Aether', id: nativeMenuActionId([-1, 0]) })
  expect(app.items[1]).toMatchObject({ label: '设置…', id: nativeMenuActionId([-1, 1]), accelerator: undefined })
  const roles = buildNativeMenuTemplate(snapshot, () => {}).flatMap(menu => menu.submenu ?? []).map(item => item.role)
  for (const role of ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit', 'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'minimize', 'zoom', 'close']) {
    if (role !== 'about') expect(roles).toContain(role)
  }
  expect(snapshot.menus.find(menu => menu.label === '编辑')?.items.slice(0, 6).map(item => item.id)).toEqual([
    'native:edit:undo', 'native:edit:redo', 'native:edit:cut', 'native:edit:copy', 'native:edit:paste', 'native:edit:selectAll'
  ])
  expect(snapshot.menus.find(menu => menu.label === '文件')?.items[0].accelerator).toBe('CommandOrControl+N')
  const template = buildNativeMenuTemplate(snapshot, () => {})
  const file = template.find(menu => menu.label === '文件')!.submenu!
  expect(typeof file[0].click).toBe('function')
  expect(file[1].type).toBe('separator')
  expect(file[2].role).toBe('quit')
  const windows = template.find(menu => menu.label === '窗口')!.submenu!
  expect(windows.map(item => item.role)).toEqual(['minimize', 'zoom', 'close'])
})

test('generic editor menu exists without an active workspace and checked labels become native checkboxes', () => {
  const snapshot = buildMacNativeMenuSnapshot([
    { label: '文件', items: [] },
    { label: '设置', items: [{ id: 'appearance:dark', label: '✓ 深色' }, { id: 'appearance:light', label: '浅色', checked: true }] }
  ], 0)
  expect(snapshot.menus.find(menu => menu.label === '编辑')?.items.map(item => item.id)).toContain('native:edit:undo')
  const items = snapshot.menus.find(menu => menu.label === '设置')!.items
  expect(items[0]).toMatchObject({ label: '深色', checked: true })
  expect(items[1]).toMatchObject({ label: '浅色', checked: true })
  expect(buildNativeMenuTemplate(snapshot, () => {}).find(menu => menu.label === '设置')!.submenu!.slice(0, 2)).toEqual([
    expect.objectContaining({ label: '深色', type: 'checkbox', checked: true }),
    expect.objectContaining({ label: '浅色', type: 'checkbox', checked: true })
  ])
})

test('strict parsers reject extra fields, malformed revisions and excessive nesting', () => {
  expect(() => parseNativeMenuSnapshot({ revision: -1, menus: [] })).toThrow()
  expect(() => parseNativeMenuSnapshot({ revision: 0, menus: [], command: 'aether.app.quit' })).toThrow()
  expect(() => parseNativeMenuSnapshot({ revision: 0, menus: [{ label: '文件', items: [{ id: 'x', label: 'x', role: 'quit' }] }] })).toThrow()
  expect(() => parseNativeMenuInvoke({ revision: 0, itemId: 'action:0.0', extra: true })).toThrow()
  let nested: Record<string, unknown> = { id: 'leaf', label: 'leaf' }
  for (let index = 0; index < 5; index++) nested = { id: `group-${index}`, label: 'group', children: [nested] }
  expect(() => parseNativeMenuSnapshot({ revision: 0, menus: [{ label: '深度', items: [nested] }] })).toThrow('嵌套')
  const valid = { revision: 0, menus: [{ label: '文件', items: [{ id: 'action:0.0', label: '新任务' }] }] }
  expect(parseNativeMenuSnapshot(valid)).toEqual(valid)
  expect(parseNativeMenuInvoke({ revision: 0, itemId: 'action:0.0' })).toEqual({ revision: 0, itemId: 'action:0.0' })
})

test('stale, disabled, group, role and unknown actions do not resolve', () => {
  let selected = 0
  const menus: Menu[] = [{ label: '任务', items: [
    { id: 'enabled', label: '执行', onSelect: () => { selected++ } },
    { id: 'disabled', label: '禁用', disabled: true, onSelect: () => { selected++ } },
    { id: 'group', label: '分组', children: [], onSelect: () => { selected++ } }
  ] }]
  const snapshot = buildMacNativeMenuSnapshot(menus, 9)
  const enabledId = nativeMenuActionId([0, 0])
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 8, itemId: enabledId })).toBeNull()
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 9, itemId: nativeMenuActionId([0, 1]) })).toBeNull()
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 9, itemId: nativeMenuActionId([0, 2]) })).toBeNull()
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 9, itemId: 'action:0.99' })).toBeNull()
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 9, itemId: 'native:app:quit' })).toBeNull()
  expect(isNativeMenuActionAllowed(snapshot, { revision: 9, itemId: enabledId })).toBe(true)
  const action = resolveNativeMenuAction(menus, snapshot, { revision: 9, itemId: enabledId })
  action!.onSelect!()
  expect(selected).toBe(1)
  expect(findNativeMenuItem(snapshot, { revision: 9, itemId: 'unknown' })).toBeNull()
})

test('App about and settings route to existing commands rather than arbitrary renderer commands', () => {
  const menus: Menu[] = [
    { label: '文件', items: [] },
    { label: '帮助', items: [{ id: 'aether.help.about', label: '关于 Aether', command: 'aether.help.about', onSelect: () => {} }] }
  ]
  const snapshot = buildMacNativeMenuSnapshot(menus, 3)
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 3, itemId: nativeMenuActionId([-1, 0]) })).toEqual({ command: 'aether.help.about' })
  expect(resolveNativeMenuAction(menus, snapshot, { revision: 3, itemId: nativeMenuActionId([-1, 1]) })).toEqual({ command: 'aether.view.appSettings' })
})

test('native shortcut formatting and deferral apply only to enabled Mac bindings', () => {
  expect(formatNativeAccelerator('ctrl+shift+p')).toBe('CommandOrControl+Shift+P')
  expect(formatNativeAccelerator('ctrl+,')).toBe('CommandOrControl+,')
  expect(formatNativeAccelerator('ctrl+`')).toBe('CommandOrControl+`')
  expect(formatNativeAccelerator('alt+space')).toBe('Alt+Space')
  const event = { key: 'p', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true } as KeyboardEvent
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'MacIntel' } })
    setNativeMenuShortcuts(new Map([['aether.commandPalette.toggle', 'ctrl+shift+p']]))
    expect(shouldDeferToNativeMenu('aether.commandPalette.toggle', event)).toBe(true)
    expect(shouldDeferToNativeMenu('other.command', event)).toBe(false)
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32' } })
    expect(shouldDeferToNativeMenu('aether.commandPalette.toggle', event)).toBe(false)
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else Reflect.deleteProperty(globalThis, 'navigator')
    setNativeMenuShortcuts(new Map())
  }
})

test('template invokes only opaque action ids', () => {
  const snapshot: NativeMenuSnapshot = { revision: 1, menus: [{ label: '测试', items: [{ id: 'action:0.0', label: '动作' }] }] }
  const calls: string[] = []
  const template = buildNativeMenuTemplate(snapshot, id => { calls.push(id) })
  template[0].submenu![0].click!()
  expect(calls).toEqual(['action:0.0'])
  expect(template[0].submenu![0]).not.toHaveProperty('role')
})
