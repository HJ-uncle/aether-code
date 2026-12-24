export const NATIVE_APPLICATION_MENU_IPC = {
  sync: 'aether:native-application-menu:sync',
  invoke: 'aether:native-application-menu:invoke'
} as const

export interface NativeMenuItem {
  label: string
  id: string
  disabled?: boolean
  checked?: boolean
  separatorBefore?: boolean
  accelerator?: string
  children?: NativeMenuItem[]
}

export interface NativeMenuSnapshot {
  revision: number
  menus: { label: string; items: NativeMenuItem[] }[]
}

export interface NativeMenuInvoke { revision: number; itemId: string }

const MAX_DEPTH = 4
const MAX_ITEMS = 500
const MAX_MENUS = 32
const MAX_LABEL = 512
const MAX_ID = 256
const MAX_ACCELERATOR = 128
const itemKeys = new Set(['label', 'id', 'disabled', 'checked', 'separatorBefore', 'accelerator', 'children'])
const menuKeys = new Set(['label', 'items'])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function exactKeys(value: Record<string, unknown>, allowed: Set<string>, required: string[]): boolean {
  return Object.keys(value).every(key => allowed.has(key)) && required.every(key => Object.hasOwn(value, key))
}
function text(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
}
function revision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

export function parseNativeMenuSnapshot(value: unknown): NativeMenuSnapshot {
  if (!record(value) || !exactKeys(value, new Set(['revision', 'menus']), ['revision', 'menus']) || !revision(value.revision) || !Array.isArray(value.menus) || value.menus.length > MAX_MENUS) throw new Error('无效的原生菜单快照。')
  let count = 0
  const ids = new Set<string>()
  const visit = (input: unknown, depth: number): NativeMenuItem => {
    if (!record(input) || !exactKeys(input, itemKeys, ['label', 'id']) || !text(input.label, MAX_LABEL) || !text(input.id, MAX_ID)) throw new Error('无效的原生菜单项。')
    if (++count > MAX_ITEMS || ids.has(input.id)) throw new Error('原生菜单项数量超限或 ID 重复。')
    ids.add(input.id)
    for (const key of ['disabled', 'checked', 'separatorBefore'] as const) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error('无效的原生菜单标记。')
    if (input.accelerator !== undefined && !text(input.accelerator, MAX_ACCELERATOR)) throw new Error('无效的原生菜单快捷键。')
    if (input.children !== undefined && (!Array.isArray(input.children) || depth >= MAX_DEPTH)) throw new Error('原生菜单嵌套层级无效。')
    return {
      label: input.label, id: input.id,
      ...(input.disabled === undefined ? {} : { disabled: input.disabled as boolean }),
      ...(input.checked === undefined ? {} : { checked: input.checked as boolean }),
      ...(input.separatorBefore === undefined ? {} : { separatorBefore: input.separatorBefore as boolean }),
      ...(input.accelerator === undefined ? {} : { accelerator: input.accelerator as string }),
      ...(input.children === undefined ? {} : { children: input.children.map(item => visit(item, depth + 1)) })
    }
  }
  return { revision: value.revision, menus: value.menus.map(menu => {
    if (!record(menu) || !exactKeys(menu, menuKeys, ['label', 'items']) || !text(menu.label, MAX_LABEL) || !Array.isArray(menu.items)) throw new Error('无效的原生菜单分组。')
    return { label: menu.label, items: menu.items.map(item => visit(item, 1)) }
  }) }
}

export function parseNativeMenuInvoke(value: unknown): NativeMenuInvoke {
  if (!record(value) || !exactKeys(value, new Set(['revision', 'itemId']), ['revision', 'itemId']) || !revision(value.revision) || !text(value.itemId, MAX_ID)) throw new Error('无效的原生菜单调用。')
  return { revision: value.revision, itemId: value.itemId }
}

export type NativeMenuRole = 'about' | 'services' | 'hide' | 'hideOthers' | 'unhide' | 'quit' |
  'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'minimize' | 'zoom' | 'close'
const roles: Record<string, NativeMenuRole> = {
  'native:app:services': 'services', 'native:app:hide': 'hide', 'native:app:hideOthers': 'hideOthers',
  'native:app:unhide': 'unhide', 'native:app:quit': 'quit', 'native:file:quit': 'quit',
  'native:edit:undo': 'undo', 'native:edit:redo': 'redo', 'native:edit:cut': 'cut',
  'native:edit:copy': 'copy', 'native:edit:paste': 'paste', 'native:edit:selectAll': 'selectAll',
  'native:window:minimize': 'minimize', 'native:window:zoom': 'zoom', 'native:window:close': 'close'
}

export interface NativeMenuTemplateItem {
  label?: string
  id?: string
  enabled?: boolean
  checked?: boolean
  type?: 'normal' | 'checkbox' | 'separator'
  accelerator?: string
  role?: NativeMenuRole
  submenu?: NativeMenuTemplateItem[]
  click?: () => void
}

/** No role or callback crosses IPC: privileged Electron behavior is recreated here. */
export function buildNativeMenuTemplate(snapshot: NativeMenuSnapshot, invoke: (itemId: string) => void): NativeMenuTemplateItem[] {
  const build = (item: NativeMenuItem): NativeMenuTemplateItem[] => [
    ...(item.separatorBefore ? [{ type: 'separator' as const }] : []),
    {
      label: item.label, id: item.id, enabled: !item.disabled,
      ...(item.checked ? { type: 'checkbox' as const, checked: true } : {}),
      ...(item.accelerator ? { accelerator: item.accelerator } : {}),
      ...(item.id in roles ? { role: roles[item.id] } : item.children ? { submenu: item.children.flatMap(build) } : { click: () => invoke(item.id) })
    }
  ]
  return snapshot.menus.map(menu => ({ label: menu.label, submenu: menu.items.flatMap(build) }))
}

export function findNativeMenuItem(snapshot: NativeMenuSnapshot, request: NativeMenuInvoke): NativeMenuItem | null {
  if (snapshot.revision !== request.revision) return null
  const visit = (items: NativeMenuItem[]): NativeMenuItem | null => {
    for (const item of items) {
      if (item.id === request.itemId) return item
      const child = item.children ? visit(item.children) : null
      if (child) return child
    }
    return null
  }
  return visit(snapshot.menus.flatMap(menu => menu.items))
}

export function isNativeMenuActionAllowed(snapshot: NativeMenuSnapshot, request: NativeMenuInvoke): boolean {
  const item = findNativeMenuItem(snapshot, request)
  return item !== null && !item.disabled && !item.children && !item.id.startsWith('native:')
}

export interface NativeApplicationMenuSourceItem {
  id: string
  label: string
  disabled?: boolean
  checked?: boolean
  separatorBefore?: boolean
  children?: NativeApplicationMenuSourceItem[]
  command?: string
}
export interface NativeApplicationMenuSource { label: string; items: NativeApplicationMenuSourceItem[] }

const editorItems: NativeMenuItem[] = [
  { label: '撤销', id: 'native:edit:undo' }, { label: '重做', id: 'native:edit:redo' },
  { label: '剪切', id: 'native:edit:cut', separatorBefore: true }, { label: '拷贝', id: 'native:edit:copy' },
  { label: '粘贴', id: 'native:edit:paste' }, { label: '全选', id: 'native:edit:selectAll' }
]
const roleReplacements: Record<string, string> = {
  'aether.app.quit': 'native:file:quit', 'aether.window.minimize': 'native:window:minimize',
  'aether.window.maximize': 'native:window:zoom', 'aether.window.close': 'native:window:close'
}

export function nativeMenuActionId(path: number[]): string { return `action:${path.join('.')}` }

/** Converts renderer-owned commands to opaque paths; the main process never receives command IDs. */
export function buildMacNativeMenuSnapshot(
  menus: NativeApplicationMenuSource[], revision: number,
  accelerator: (command: string) => string | undefined = () => undefined
): NativeMenuSnapshot {
  const convert = (items: NativeApplicationMenuSourceItem[], path: number[]): NativeMenuItem[] => items.flatMap((item, index) => {
    const itemPath = [...path, index]
    const roleId = roleReplacements[item.id]
    if (roleId) return [{ label: item.label, id: roleId, separatorBefore: item.separatorBefore }]
    const hasPrefix = item.label.startsWith('✓ ')
    const checked = Boolean(item.checked) || hasPrefix
    return [{
      label: hasPrefix ? item.label.slice(2) : item.label, id: nativeMenuActionId(itemPath),
      disabled: item.disabled, checked: checked || undefined, separatorBefore: item.separatorBefore,
      accelerator: item.command && !item.disabled ? accelerator(item.command) : undefined,
      children: item.children?.map((child, childIndex) => convert([child], [...itemPath, childIndex])[0])
    }]
  })
  const result: NativeMenuSnapshot = { revision, menus: [
    { label: 'Aether', items: [
      { label: '关于 Aether', id: nativeMenuActionId([-1, 0]) },
      { label: '设置…', id: nativeMenuActionId([-1, 1]), accelerator: accelerator('aether.view.appSettings'), separatorBefore: true },
      { label: '服务', id: 'native:app:services', separatorBefore: true },
      { label: '隐藏 Aether', id: 'native:app:hide' }, { label: '隐藏其他', id: 'native:app:hideOthers' },
      { label: '全部显示', id: 'native:app:unhide' }, { label: '退出 Aether', id: 'native:app:quit', separatorBefore: true }
    ] },
    ...menus.map((menu, menuIndex) => ({ label: menu.label, items: [
      ...(menu.label === '编辑' ? editorItems : []),
      ...convert(menu.items.map((item, index) => menu.label === '编辑' && index === 0 ? { ...item, separatorBefore: true } : item), [menuIndex])
    ] }))
  ] }
  // The macOS App menu must exist even before a workspace or editor is opened.
  if (!result.menus.some(menu => menu.label === '编辑')) result.menus.splice(2, 0, { label: '编辑', items: editorItems })
  return result
}
