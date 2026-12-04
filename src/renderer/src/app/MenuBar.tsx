import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { useMotionPresence, useMotionValue } from '../ui/MotionPresence'
import { MOTION_ENTER_MS } from '../ui/motion'
import { ContextMenu, type ContextMenuItem } from '../ui/ContextMenu'
import { OverlayScope, useOverlay } from '../ui/overlay'
import { executeCommand, getCommand, isCommandEnabled, getCommandsVersion, onCommandsChanged } from '@renderer/core/platform/commands'
import { getKeybindingHint } from '@renderer/core/platform/keybindings'
import { getContextKey, onContextKeysChanged } from '@renderer/core/platform/context-keys'
import { AccountMenu } from '@renderer/features/account/AccountMenu'
import { Icon } from '@renderer/ui/icons'
import brandIcon from '@renderer/assets/icon.png'
import { useExtensionContext, useExtensionMenuItems } from '@renderer/features/extensions'
import '../ui/menu-bar.css'
import { getUserKeybindingRules, onUserKeybindingsChanged } from '@renderer/core/platform/user-keybindings'
import { openAppSettings } from '@renderer/features/settings/app-settings-navigation'
import { useApp } from '@renderer/core/app-context'
import { useApplicationMenu } from './application-menu-state'
import { onBrowserMenuTargetChanged, getBrowserMenuTarget } from '@renderer/features/browser/browser-menu'
import { getVisibleTerminalMenuSessions, selectVisibleTerminalMenuSession } from '@renderer/features/terminal/terminal-menu'
import type { Appearance } from '@shared/ipc'
import { WORKSPACE_MENU_TITLES } from '@renderer/features/workspace/workspace-menu-contract'

export type MenuItem = ContextMenuItem & { command?: string }
interface Menu { label: string; items: MenuItem[] }
const COMPACT_MENU = '应用菜单'
function command(id: string, label?: string, separatorBefore = false): MenuItem {
  const title = label ?? getCommand(id)?.title ?? WORKSPACE_MENU_TITLES[id]
  return { id, label: title ?? '当前功能尚未就绪', disabled: !title || !isCommandEnabled(id), command: id,
    separatorBefore, hint: getKeybindingHint(id),
    onSelect: () => void executeCommand(id) }
}
const group = (id: string, label: string, children: MenuItem[], separatorBefore = false): MenuItem => ({ id, label, children, separatorBefore, onSelect: () => {} })
const setting = (id: string, label: string): MenuItem => ({ id: `setting:${id}`, label, onSelect: () => openAppSettings(id) })
const external = (id: string, label: string, disabled: boolean, onSelect: () => void, separatorBefore = false, danger = false): MenuItem => ({ id, label, disabled, onSelect, separatorBefore, danger })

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
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(reposition)
      })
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
  const task = application?.task ?? null
  const taskItems: MenuItem[] = [
    external('my-work', '我的工作', !application, () => application!.onPage('home')),
    external('search-task', '搜索任务', !application, () => application!.onSearchTasks()),
    external('archived-task', '查看已归档任务', !application, () => application!.onShowArchivedTasks()),
    ...(task ? [
      external('conversation-selection', application!.conversationSelected ? '退出选择对话' : '选择对话', application?.page !== 'home', () => application!.onSelectConversation(), true),
      ...application!.taskActions
    ] : [external('no-active-task', '当前没有打开的任务', true, () => {})]),
    external('projects', '项目与目录', !application, () => application!.onPage('projects'), true),
    ...(application?.project ? [
      external('project-new', '在当前项目中新建任务…', application.project.archived, () => { void application!.onNewProjectTask(application.project!.path) }),
      external('project-pin', application.project.pinned ? '取消置顶项目' : '置顶项目', false, () => { void application!.onProjectPreference({ pinned: !application!.project!.pinned }) }),
      external('project-archive', application.project.archived ? '恢复项目' : '归档项目', false, () => { void application!.onProjectPreference({ archived: !application!.project!.archived }) })
    ] : [])
  ]
  const menus: Menu[] = [
    { label: '文件', items: [
      command('aether.work.new', '新任务'),
      group('open-task', '打开任务', [
        ...(application?.tasks ?? []).slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12).map(item => external(`task:${item.id}`, item.title, false, () => application!.onOpenTask(item.id))),
        ...(!application?.tasks.length ? [external('no-task', '暂无历史任务', true, () => {})] : []),
        command('aether.task.openLink', '从会话链接打开…')
      ]),
      group('file-workspace', '工作区标签', [command('aether.workspace.openLocal', '打开本机文件（只读预览）…'), command('aether.workspace.home', '新建工作区首页标签'), command('aether.workspace.closeTab', '关闭当前工作区标签')], true),
      ...(task ? [command('aether.task.export', '导出当前任务（JSON）…', true)] : []),
      command('aether.app.quit', '退出 Aether', true)
    ] },
    { label: '任务', items: taskItems }
  ]
  if (task && workspace) menus.push({ label: '编辑', items: [
    group('find', '查找', [command('aether.workspace.editor.find'), command('aether.workspace.editor.findPrevious'), command('aether.workspace.editor.findNext'), command('aether.workspace.search', undefined, true), command('aether.workspace.replace')]),
    group('select', '选择', [command('aether.workspace.editor.expandSelection'), command('aether.workspace.editor.shrinkSelection')]),
    group('goto', '转到', [command('aether.workspace.editor.goToLine'), command('aether.workspace.editor.matchBracket'), command('aether.workspace.editor.symbols')])
  ] })
  menus.push({ label: '查看', items: [
    command('aether.commandPalette.toggle', '命令面板'),
    external('navigation', '显示 / 收起应用导航', !application, () => application!.onToggleNavigation()),
    command('aether.workspace.toggle', '显示 / 收起当前任务工作区'),
    group('workspace', '工作区', [command('aether.workspace.conversation', '协作对话'), command('aether.workspace.home', '工作区首页'), command('aether.workspace.files', '文件树'), command('aether.workspace.canvas', 'AI 画布'), command('aether.workspace.sources', '资料'), command('aether.workspace.deliverables', '交付成果'), command('aether.workspace.changes', '文件改动'), command('aether.workspace.subagents', '子代理')], true),
    group('preview', '预览', [command('aether.workspace.preview.refresh'), command('aether.workspace.editor.wordWrap'), command('aether.workspace.editor.fold'), command('aether.workspace.editor.unfold'), command('aether.workspace.preview.toggleMarkdown'), command('aether.workspace.editor.zoomIn'), command('aether.workspace.editor.zoomOut'), command('aether.workspace.editor.resetZoom')], true),
    group('browser', '浏览器', [command('aether.browser.open'), command('aether.browser.newTab'), command('aether.browser.focusAddress', undefined, true), command('aether.browser.back'), command('aether.browser.forward'), command('aether.browser.reload'), command('aether.browser.stop'), command('aether.browser.copyAddress', undefined, true), group('browser-viewport', '网页视口', [command('aether.browser.viewportFit'), command('aether.browser.viewportDesktop'), command('aether.browser.viewportPhone')]), group('browser-zoom', '网页缩放', [command('aether.browser.zoomIn'), command('aether.browser.zoomOut'), command('aether.browser.resetZoom')]), command('aether.browser.localFile', '在浏览器中打开本机文件…', true), command('aether.browser.localDirectory', '在浏览器中打开本机目录…'), setting('browser', '浏览器设置')], true),
    command('aether.services.activity', '活动与消息', true), command('aether.services.history', '消息历史')
  ] })
  if (task) {
    const sessions = getVisibleTerminalMenuSessions()
    menus.push({ label: '终端', items: [
      command('aether.panel.terminal', '显示 / 收起终端'), command('aether.terminal.newLocal'),
      group('terminal-select', '切换终端', sessions.length ? sessions.map(session => external(`terminal:${session.id}`, session.title, false, () => selectVisibleTerminalMenuSession(session.id))) : [external('terminal-none', '打开终端后可切换', true, () => {})], true),
      command('aether.terminal.rename'), command('aether.terminal.clear', undefined, true), command('aether.terminal.copy'), command('aether.terminal.paste'), command('aether.terminal.selectAll'), command('aether.terminal.addOutputToChat'),
      command('aether.terminal.reconnect', undefined, true), command('aether.terminal.restart'), command('aether.terminal.close'), command('aether.terminal.closeOthers'), command('aether.terminal.closeAll')
    ] })
    menus.push({ label: '源代码管理', items: [
      command('aether.git.open', '打开源代码管理'), command('aether.git.refresh'), command('aether.git.init'), command('aether.git.clone'),
      group('git-changes', '更改', [command('aether.git.stageSelected'), command('aether.git.stageAll'), command('aether.git.unstageSelected'), command('aether.git.unstageAll'), command('aether.git.discardSelected')], true),
      group('git-commit', '提交', [command('aether.git.commitStaged'), command('aether.git.commitAll')]),
      group('git-sync', '同步', [command('aether.git.fetch'), command('aether.git.pull'), command('aether.git.push'), command('aether.git.sync'), command('aether.git.publish')]),
      command('aether.git.checkout', undefined, true), command('aether.git.history', '提交历史 / 图谱')
    ] })
  }
  menus.push({ label: '工具', items: [
    group('agents', 'Agent', [external('manage-agents', '管理 Agent', !application, () => application!.onPage('agents')), command('aether.agents.new')]),
    group('automations', '自动化', [external('manage-automations', '管理自动化', !application, () => application!.onPage('automations')), command('aether.automations.new')]),
    group('plugins', '插件', [external('manage-plugins', '管理插件', !application, () => application!.onPage('plugins')), command('aether.plugins.new'), command('aether.plugins.import'), command('aether.plugins.development')])
  ] })
  const appearance: { id: Appearance; label: string }[] = [{ id: 'system', label: '跟随系统' }, { id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }]
  menus.push({ label: '设置', items: [
    command('aether.view.appSettings', '打开设置'),
    group('settings-account', '账号与连接', [setting('account', '个人账号 / 登录'), setting('general', '引擎管理')]),
    group('settings-appearance', '外观与键盘', [...appearance.map(item => ({ id: `appearance:${item.id}`, label: `${settings.appearance === item.id ? '✓ ' : ''}${item.label}`, onSelect: () => void updateSettings({ appearance: item.id }) })), setting('appearance', '强调色与视觉效果'), command('aether.preferences.openKeybindings', '键盘快捷键')]),
    group('settings-editor', '编辑与工作区', ['editor', 'terminal', 'files', 'search', 'git', 'browser'].map(id => setting(id, { editor: '文本编辑器', terminal: '终端', files: '文件', search: '搜索', git: '源代码管理', browser: '浏览器' }[id]!))),
    group('settings-ai', 'AI 与工具', [command('aether.view.models', '模型'), command('aether.view.security', '安全策略'), command('aether.view.codegraph', '代码图索引'), setting('mcp', 'MCP'), setting('skills', '技能'), setting('knowledge', '知识库'), setting('memory', '记忆')])
  ] })
  menus.push({ label: '窗口', items: [command('aether.window.minimize'), command('aether.window.maximize'), command('aether.window.close')] })
  menus.push({ label: '帮助', items: [
    command('aether.help.userGuide'), command('aether.help.pluginApi'), command('aether.preferences.openKeybindings', '键盘快捷键'),
    external('monitor', '引擎监控', !application, () => application!.onPage('monitor'), true), setting('general', '连接设置'),
    group('engine', engine.snapshot.mode === 'remote' ? '引擎连接' : '引擎', [command('aether.engine.start', engine.snapshot.mode === 'remote' ? '连接引擎' : undefined), command('aether.engine.stop', engine.snapshot.mode === 'remote' ? '断开连接' : undefined), command('aether.engine.restart', engine.snapshot.mode === 'remote' ? '重新连接' : undefined)]),
    command('aether.help.openLogs', '打开本机日志目录', true), command('aether.help.copyDiagnostics', '复制脱敏诊断摘要'), command('aether.help.about', '关于 Aether', true)
  ] })
  if (extensionItems.length) menus.push({ label: '插件', items: extensionItems.map(item => ({ ...item, hint: getKeybindingHint(item.id) })) })
  const activeSubmenu = submenu ? menus.flatMap(menu => menu.items).find(item => item.id === submenu.item.id) ?? submenu.item : null
  return <header className="menu-bar" ref={ref}>
    <span className="menu-bar__brand"><img className="menu-bar__logo" src={brandIcon} alt="" draggable={false} /><span className="menu-bar__brand-name">Aether</span></span>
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
    <div className="menu-bar__spacer" /><div className="menu-bar__actions"><AccountMenu /></div><WindowControls />
  </header>
}
