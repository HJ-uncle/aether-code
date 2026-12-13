import { useEffect } from 'react'
import type { Menu, MenuItem } from './application-menu-model'
import {
  buildMacNativeMenuSnapshot,
  parseNativeMenuInvoke,
  type NativeMenuInvoke,
  type NativeMenuSnapshot
} from '@shared/native-application-menu'
import { executeCommand, isCommandEnabled } from '@renderer/core/platform/commands'
import { formatNativeAccelerator, getEffectiveKeybinding } from '@renderer/core/platform/keybindings'
import { setNativeMenuShortcuts, shouldDeferToNativeMenu } from '@renderer/core/platform/native-menu-shortcuts'
import { resolveNativeMenuAction } from './native-application-menu-actions'

let revision = 0
let current: { revision: number; model: Menu[]; snapshot: NativeMenuSnapshot } | null = null
let pending: Menu[] | null = null
let publishing = false
let subscriptions = 0
let unsubscribe: (() => void) | null = null

function isMac(): boolean { return navigator.platform.toLowerCase().includes('mac') }

function collectShortcuts(model: Menu[]): Map<string, string> {
  const result = new Map<string, string>()
  const visit = (items: MenuItem[]): void => {
    for (const item of items) {
      if (item.command && !item.disabled) {
        const key = getEffectiveKeybinding(item.command)
        if (key) result.set(item.command, key)
      }
      if (item.children) visit(item.children as MenuItem[])
    }
  }
  for (const menu of model) visit(menu.items)
  const settingsKey = getEffectiveKeybinding('aether.view.appSettings')
  if (settingsKey && isCommandEnabled('aether.view.appSettings')) result.set('aether.view.appSettings', settingsKey)
  return result
}

function publishNext(): void {
  if (!isMac() || publishing || !pending) return
  publishing = true
  const model = pending
  pending = null
  const nextRevision = ++revision
  const snapshot = buildMacNativeMenuSnapshot(model, nextRevision, command => {
    const key = getEffectiveKeybinding(command)
    return key ? formatNativeAccelerator(key) : undefined
  })
  // Keep the previously confirmed model routable while this sync is in flight.
  // A rejected sync must not leave a visible native menu with no valid actions.
  void window.aether.nativeMenu.sync(snapshot).then(() => {
    current = { revision: nextRevision, model, snapshot }
    setNativeMenuShortcuts(collectShortcuts(model))
    publishing = false
    if (pending) publishNext()
  }).catch(error => {
    console.error('[native-menu] failed to sync application menu:', error)
    publishing = false
    if (pending) publishNext()
  })
}

export function publishNativeApplicationMenu(model: Menu[]): void {
  if (!isMac()) return
  pending = model
  publishNext()
}

export function invokeNativeApplicationMenu(payload: NativeMenuInvoke): void {
  if (!isMac() || !current) return
  let request: NativeMenuInvoke
  try { request = parseNativeMenuInvoke(payload) } catch { return }
  const published = current
  const action = resolveNativeMenuAction(published.model, published.snapshot, request)
  if (!action) return
  if (action.command) {
    if (!isCommandEnabled(action.command)) return
    void executeCommand(action.command).finally(() => { if (current === published) publishNativeApplicationMenu(published.model) })
    return
  }
  try { action.onSelect?.() } catch (error) { console.error('[native-menu] menu action failed:', error) }
  publishNativeApplicationMenu(published.model)
}

/** Used by the global dispatcher only through the cycle-free shortcuts module. */
export function isNativeMenuShortcut(command: string, event: KeyboardEvent): boolean {
  return shouldDeferToNativeMenu(command, event)
}

function subscribe(): () => void {
  subscriptions++
  if (!unsubscribe) unsubscribe = window.aether.nativeMenu.onInvoke(invokeNativeApplicationMenu)
  let active = true
  return () => {
    if (!active) return
    active = false
    subscriptions--
    if (subscriptions === 0) {
      unsubscribe?.()
      unsubscribe = null
    }
  }
}

export function useNativeApplicationMenu(menus: Menu[]): void {
  useEffect(() => {
    if (!isMac()) return
    // The effect-owned subscription is torn down and recreated by StrictMode's
    // probe; rendering itself never installs process-global listeners.
    return subscribe()
  }, [])
  useEffect(() => {
    if (isMac()) publishNativeApplicationMenu(menus)
  }, [menus])
}
