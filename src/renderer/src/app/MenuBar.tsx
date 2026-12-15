import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { useMotionPresence, useMotionValue } from '../ui/MotionPresence'
import { MOTION_ENTER_MS } from '../ui/motion'
import { ContextMenu } from '../ui/ContextMenu'
import { buildApplicationMenu, type MenuItem } from './application-menu-model'
import { useNativeApplicationMenu } from './native-application-menu'
import { OverlayScope, useOverlay } from '../ui/overlay'
import { executeCommand, isCommandEnabled, getCommandsVersion, onCommandsChanged } from '@renderer/core/platform/commands'
import { getContextKey, onContextKeysChanged } from '@renderer/core/platform/context-keys'
import { AccountMenu } from '@renderer/features/account/AccountMenu'
import { ThemeToggleButton } from './ThemeToggleButton'
import { Icon } from '@renderer/ui/icons'
import brandIcon from '@renderer/assets/icon.png'
import { useExtensionContext, useExtensionMenuItems } from '@renderer/features/extensions'
import '../ui/menu-bar.css'
import { getUserKeybindingRules, onUserKeybindingsChanged } from '@renderer/core/platform/user-keybindings'
import { useApp } from '@renderer/core/app-context'
import { useApplicationMenu } from './application-menu-state'
import { isMacPlatform } from '@renderer/core/platform/platform'
import { onBrowserMenuTargetChanged, getBrowserMenuTarget } from '@renderer/features/browser/browser-menu'

const COMPACT_MENU = '应用菜单'

function WindowControls(): JSX.Element | null {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    let alive = true
    const sync = (): void => { void window.aether.window.isMaximized().then(value => { if (alive) setMaximized(value) }) }
    sync()
    window.addEventListener('resize', sync)
    return () => { alive = false; window.removeEventListener('resize', sync) }
  }, [])
  if (!window.aether?.window) return null
  return <div className="menu-bar__win">
    <button type="button" className="menu-bar__win-btn" title="最小化" aria-label="最小化" onClick={() => void executeCommand('aether.window.minimize')}><Icon name="minimize" size={16} /></button>
    <button type="button" className="menu-bar__win-btn" title={maximized ? '还原' : '最大化'} aria-label={maximized ? '还原' : '最大化'} onClick={() => void executeCommand('aether.window.maximize')}><Icon name={maximized ? 'restore' : 'maximize'} size={16} /></button>
    <button type="button" className="menu-bar__win-btn menu-bar__win-btn--close" title="关闭" aria-label="关闭" onClick={() => void executeCommand('aether.window.close')}><Icon name="close" size={16} /></button>
  </div>
}

export function MenuBar(): JSX.Element {
  const application = useApplicationMenu()
  const { settings, updateSettings, engine } = useApp()
  const [open, setOpen] = useState<{ label: string; anchor: DOMRect; keyboard?: boolean } | null>(null)
  const [submenu, setSubmenu] = useState<{ item: MenuItem; anchor: DOMRect; element: HTMLButtonElement } | null>(null)
  const dropdownMotion = useMotionPresence(Boolean(open))
  const shownMenu = useMotionValue(open)
  const ref = useRef<HTMLElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const overlay = useOverlay({ open: Boolean(open), present: dropdownMotion.present, panelRef: dropdownRef,
    triggerRef: ref, onClose: () => { setSubmenu(null); setOpen(null) }, restoreFocus: false })
  const extensionContext = useExtensionContext()
  const extensionItems = useExtensionMenuItems('app.menu', extensionContext)
  useSyncExternalStore(onUserKeybindingsChanged, getUserKeybindingRules)
  useSyncExternalStore(onCommandsChanged, getCommandsVersion)
  useSyncExternalStore(onContextKeysChanged, () => `${getContextKey('engineReady')}:${getContextKey('engineBusy')}:${getContextKey('engineEmbedded')}`)
  useSyncExternalStore(onBrowserMenuTargetChanged, getBrowserMenuTarget)
  const taskId = application?.task?.id
  const page = application?.page
  const workspace = application?.workspace
  const pane = application?.pane
  useEffect(() => { setOpen(null); setSubmenu(null) }, [taskId, page, workspace, pane])
  const close = (restoreFocus = false): void => {
    setSubmenu(null); setOpen(null)
    if (restoreFocus) triggerRef.current?.focus()
  }
  const toggleMenu = (button: HTMLButtonElement, label: string, keyboard = false): void => {
    setSubmenu(null)
    triggerRef.current = button
    setOpen(previous => previous?.label === label && !keyboard ? null : { label, anchor: button.getBoundingClientRect(), keyboard })
  }
  const showSubmenu = (item: MenuItem, button: HTMLButtonElement, keyboard = false): void => {
    if (!item.children || item.disabled) return
    if (submenu?.item.id !== item.id) item.onOpen?.()
    setSubmenu({ item, anchor: button.getBoundingClientRect(), element: button })
    if (keyboard) window.setTimeout(() => document.querySelector<HTMLButtonElement>('.context-menu--submenu [role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true }), 80)
  }
  useEffect(() => {
    const current = submenu
    const owner = dropdownRef.current
    if (!current || !owner) return
    const reposition = (): void => {
      if (!current.element.isConnected) return
      const anchor = current.element.getBoundingClientRect()
      setSubmenu(value => value?.element === current.element ? { ...value, anchor } : value)
    }
    let frame = 0
    const settleTimer = window.setTimeout(reposition, MOTION_ENTER_MS + 32)
    const onTransitionEnd = (event: TransitionEvent): void => {
      if (event.target !== owner) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(reposition) })
    }
    owner.addEventListener('transitionend', onTransitionEnd)
    return () => {
      owner.removeEventListener('transitionend', onTransitionEnd)
      cancelAnimationFrame(frame)
      window.clearTimeout(settleTimer)
    }
  }, [submenu?.element])
  const navigateDropdown = (key: string): void => {
    const panel = dropdownRef.current
    if (!panel) return
    const items = [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')]
      .filter(button => button.closest('.menu-bar__dropdown') === panel)
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
      : index < 0 ? (key === 'ArrowUp' ? items.length - 1 : 0)
      : (index + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
    items[next]?.focus({ preventScroll: true })
    items[next]?.scrollIntoView({ block: 'nearest' })
  }
  const navigateTopMenu = (button: HTMLButtonElement, direction: number): void => {
    const triggers = [...(ref.current?.querySelectorAll<HTMLButtonElement>('.menu-bar__trigger') ?? [])]
      .filter(trigger => trigger.getClientRects().length > 0)
    const target = triggers[(triggers.indexOf(button) + direction + triggers.length) % triggers.length]
    target?.focus({ preventScroll: true })
    if (open && target) toggleMenu(target, open?.label ?? '', true)
  }
  const renderItems = (items: MenuItem[]): JSX.Element => <>{items.map((item, index) => <Fragment key={item.id}>
    {index > 0 && item.separatorBefore ? <div className="menu-bar__separator" role="separator" /> : null}
    <button type="button" role="menuitem" data-menu-item-id={item.id} className={`menu-bar__item${item.danger ? ' menu-bar__item--danger' : ''}${item.children ? ' menu-bar__item--submenu' : ''}`}
      disabled={item.disabled} title={item.title} aria-haspopup={item.children ? 'menu' : undefined} aria-expanded={item.children ? submenu?.item.id === item.id : undefined}
      onClick={event => {
        if (item.children) showSubmenu(item, event.currentTarget, true)
        else {
          // The item is evaluated again after dismissal; a task switch or a busy
          // panel must never turn a menu click into an action on a stale target.
          close()
          if (item.command && !isCommandEnabled(item.command)) return
          item.onSelect()
        }
      }}
      onMouseEnter={event => { if (item.children) showSubmenu(item, event.currentTarget); else setSubmenu(null) }}
      onKeyDown={event => { if (event.key === 'ArrowRight' && item.children) { event.preventDefault(); event.stopPropagation(); showSubmenu(item, event.currentTarget, true) } }}>
      <span>{item.label}</span>{item.children ? <span className="menu-bar__submenu-arrow" aria-hidden="true">›</span> : item.hint ? <span className="menu-bar__key">{item.hint}</span> : null}
    </button>
  </Fragment>)}</>
  const menus = buildApplicationMenu({ application, settings, updateSettings, engine, extensionItems })
  useNativeApplicationMenu(menus)
  const activeSubmenu = submenu ? menus.flatMap(menu => menu.items).find(item => item.id === submenu.item.id) ?? submenu.item : null
  // Keep the shared menu model alive for the native menu without mounting a
  // second visual title bar or the Windows/Linux window controls on macOS.
  if (isMacPlatform()) return <header className="menu-bar mac-titlebar__native-host" ref={ref} />
  return <header className="menu-bar" ref={ref}>
    <span className="menu-bar__brand"><img className="menu-bar__logo" src={brandIcon} alt="" draggable={false} /></span>
    <div className="menu-bar__menus">{menus.map(menu => <div key={menu.label} className="menu-bar__menu">
      <button type="button" className={`menu-bar__trigger${open?.label === menu.label ? ' is-open' : ''}`} aria-haspopup="menu" aria-expanded={open?.label === menu.label}
        onClick={event => toggleMenu(event.currentTarget, menu.label)} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); toggleMenu(event.currentTarget, menu.label, true) } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); navigateTopMenu(event.currentTarget, event.key === 'ArrowLeft' ? -1 : 1) } }}
        onMouseEnter={event => { if (open) { setSubmenu(null); triggerRef.current = event.currentTarget; setOpen({ label: menu.label, anchor: event.currentTarget.getBoundingClientRect() }) } }}>
        <span className="menu-bar__label">{menu.label}</span>
      </button>
    </div>)}</div>
    <button type="button" className={`menu-bar__trigger menu-bar__compact-trigger${open?.label === COMPACT_MENU ? ' is-open' : ''}`} aria-label={COMPACT_MENU} aria-haspopup="menu" aria-expanded={open?.label === COMPACT_MENU}
      onClick={event => toggleMenu(event.currentTarget, COMPACT_MENU)} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); toggleMenu(event.currentTarget, COMPACT_MENU, true) } }}>
      <span className="menu-bar__label">菜单</span><Icon name="chevron-down" size={12} />
    </button>
    {dropdownMotion.present && shownMenu ? createPortal(<OverlayScope id={overlay.id}><div ref={dropdownRef} {...dropdownMotion.motionProps} {...overlay.layerProps} data-motion-axis="y" className="menu-bar__dropdown" role="menu" aria-label={shownMenu.label}
      onKeyDown={event => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !event.defaultPrevented) {
          event.preventDefault()
          navigateDropdown(event.key)
        }
        if (event.key === 'Tab') close(true)
      }} style={{ position: 'fixed', zIndex: overlay.zIndex, top: shownMenu.anchor.bottom + 2, left: Math.max(8, Math.min(shownMenu.anchor.left, window.innerWidth - 352)) }}>
      {shownMenu.label === COMPACT_MENU ? menus.map(menu => <div key={menu.label} className="menu-bar__group" role="group" aria-label={menu.label}><div className="menu-bar__group-label">{menu.label}</div>{renderItems(menu.items)}</div>) : renderItems(menus.find(menu => menu.label === shownMenu.label)?.items ?? [])}
    </div></OverlayScope>, document.body) : null}
    {submenu && activeSubmenu && open ? <OverlayScope id={overlay.id}><ContextMenu className="menu-bar__submenu" ariaLabel={activeSubmenu.label} x={(dropdownRef.current?.getBoundingClientRect().right ?? shownMenu?.anchor.left ?? 0) + 2} y={submenu.anchor.top - 4} anchor={dropdownRef.current} items={activeSubmenu.children ?? []} onClose={() => close(true)} onDismiss={() => { setSubmenu(null); dropdownRef.current?.querySelector<HTMLButtonElement>(`[data-menu-item-id="${activeSubmenu.id}"]`)?.focus({ preventScroll: true }) }} onNavigate={navigateDropdown} inline /></OverlayScope> : null}
    <div className="menu-bar__spacer" /><div className="menu-bar__actions"><ThemeToggleButton /><AccountMenu /></div><WindowControls />
  </header>
}
