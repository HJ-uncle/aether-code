import type { Menu, MenuItem } from './application-menu-model'
import { isNativeMenuActionAllowed, nativeMenuActionId, type NativeMenuInvoke, type NativeMenuSnapshot } from '@shared/native-application-menu'

export interface RoutedNativeMenuAction {
  command?: string
  onSelect?: () => void
}

function leafAt(menus: Menu[], path: number[]): MenuItem | null {
  let items: MenuItem[] | undefined = menus[path[0]]?.items
  let item: MenuItem | undefined
  for (const index of path.slice(1)) {
    item = items?.[index]
    items = item?.children as MenuItem[] | undefined
  }
  return item ?? null
}

/** Resolve only against the model used to publish the exact requested revision. */
export function resolveNativeMenuAction(menus: Menu[], snapshot: NativeMenuSnapshot, request: NativeMenuInvoke): RoutedNativeMenuAction | null {
  if (!isNativeMenuActionAllowed(snapshot, request)) return null
  if (request.itemId === nativeMenuActionId([-1, 0])) {
    const command = menus.find(menu => menu.label === '帮助')?.items.find(item => item.command === 'aether.help.about')?.command
    return command ? { command } : null
  }
  if (request.itemId === nativeMenuActionId([-1, 1])) return { command: 'aether.view.appSettings' }
  const prefix = 'action:'
  if (!request.itemId.startsWith(prefix)) return null
  const path = request.itemId.slice(prefix.length).split('.').map(Number)
  if (path.some(index => !Number.isSafeInteger(index) || index < 0)) return null
  const item = leafAt(menus, path)
  if (!item || item.disabled || item.children) return null
  return item.command ? { command: item.command } : { onSelect: item.onSelect }
}
