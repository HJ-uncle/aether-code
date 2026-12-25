import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useMotionDismiss, useMotionPresence, useMotionValue } from './MotionPresence'
import { MOTION_ENTER_MS } from './motion'
import { OverlayScope, useOverlay } from './overlay'
import { Icon } from './icons'

export interface ContextMenuItem {
  id: string
  label: string
  /** 右侧的次要说明（快捷键、类型等） */
  hint?: string
  /** Full explanation when the compact hint is not enough. */
  title?: string
  /** 左侧色板圆点（颜色选择等场景），值为 CSS 颜色 */
  swatch?: string
  /** Decorative icon; the visible label remains the accessible name. */
  icon?: ReactNode
  /** 危险操作（删除等）用警示色 */
  danger?: boolean
  disabled?: boolean
  /** Active state for checked menu items and compact swatch menus. */
  checked?: boolean
  /** Visual/semantic grouping without adding a keyboard stop. */
  separatorBefore?: boolean
  /** Submenu layout: default vertical list, or compact horizontal color-swatch row. */
  submenuLayout?: 'list' | 'swatches'
  /** 二级菜单：存在时本项为分组入口，hover 展开子面板，点击不再触发 onSelect */
  children?: ContextMenuItem[]
  /** Resolve lazy menu contents only when the user opens this group. */
  onOpen?: () => void
  onSelect: () => void
}

interface ContextMenuProps {
  /** 鼠标位置（视口坐标） */
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
  /** Portaled title-bar submenus share the root menu's keyboard navigation. */
  onNavigate?: (key: string) => void
  /** Portaled title-bar submenus share the root menu's accessible identity. */
  ariaLabel?: string
  /** Title-bar menus may use a flatter material than detached context menus. */
  className?: string
  /** Restore owned focus before the exiting menu becomes inert. */
  onDismiss?: () => void
  /** 菜单锚点；仅锚点所在的可滚动祖先滚动时关闭，避免激活标签时编辑器恢复视图误关菜单。 */
  anchor?: Element | null
  /** 锚点是预览容器而非开关按钮时，左键点击锚点内空白处也应按外部点击关闭菜单。 */
  closeOnAnchorPointerDown?: boolean
  /** Already-portaled hosts may own menu focus and keyboard navigation via DOM containment. */
  inline?: boolean
  /** 打开与交互期间不把焦点移入菜单：文本框失焦会隐藏选区，需由触发元素保留选区可见。 */
  keepFocus?: boolean
}

/** 把矩形钳制进视口（四周留 margin），返回修正后的 left/top */
function clampToViewport(
  rect: { width: number; height: number },
  x: number,
  y: number
): { left: number; top: number } {
  const margin = 4
  return {
    left: Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin)),
    top: Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin))
  }
}

export function navigateMenu(event: ReactKeyboardEvent, panel: HTMLElement | null, layout: 'list' | 'swatches' = 'list'): boolean {
  if (!panel || event.defaultPrevented || event.nativeEvent.isComposing) return false
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>(':scope > [role="menuitem"]:not(:disabled), :scope > [role="menuitemradio"]:not(:disabled)')]
  const current = buttons.findIndex(button => button === document.activeElement)
  let next: number
  if (layout === 'swatches') {
    if (event.key === 'ArrowRight') next = (current + 1) % buttons.length
    else if (event.key === 'ArrowLeft') {
      if (current <= 0) return false
      next = current - 1
    } else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = buttons.length - 1
    else return false
  } else {
    if (event.key === 'ArrowDown') next = (current + 1) % buttons.length
    else if (event.key === 'ArrowUp') next = current < 0 ? buttons.length - 1 : (current - 1 + buttons.length) % buttons.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = buttons.length - 1
    else return false
  }
  event.preventDefault()
  event.stopPropagation()
  buttons[next]?.focus({ preventScroll: true })
  buttons[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  return true
}

/**
 * 通用右键菜单
 *
 * 独立成 workbench 层的通用组件而不是塞进资源管理器：
 * 右键菜单是「布局/交互原语」，后续编辑器标签、聊天消息都会用到，
 * 让它跟着某个业务视图走会逼下一个使用者去 import 资源管理器。
 *
 * 定位：菜单在视口坐标下渲染（position: fixed），并在首帧内完成
 * 溢出钳制 —— 用 useLayoutEffect 测量后修正，发生在浏览器绘制之前，
 * 因此不会看到菜单"先跑出屏幕再跳回来"。
 *
 * 二级菜单：item 带 children 时，hover/点击该入口在右侧展开子面板
 * （右侧空间不足则翻到左侧）；子面板里的项都是叶子，不再嵌套。
 */
export function ContextMenu({ x, y, items, onClose: dismiss, onDismiss, onNavigate, ariaLabel, className, anchor = null, closeOnAnchorPointerDown = false, inline = false, keepFocus = false }: ContextMenuProps): JSX.Element {
  const motion = useMotionDismiss(dismiss, `${x}:${y}`)
  const onClose = useCallback(() => {
    onDismiss?.()
    motion.close()
  }, [onDismiss, motion.close])
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  triggerRef.current = !closeOnAnchorPointerDown && anchor instanceof HTMLElement ? anchor : null
  const overlay = useOverlay({ open: motion.show, present: motion.present, panelRef: ref, triggerRef, onClose, initialFocus: !keepFocus })
  const [pos, setPos] = useState({ left: x, top: y })
  /** 当前展开的子菜单：父项 id + 锚点矩形（决定子面板摆放边） */
  const [submenu, setSubmenu] = useState<{ id: string; anchor: DOMRect; element: HTMLElement; focusFirst: boolean } | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setPos(clampToViewport(el.getBoundingClientRect(), x, y))
  }, [x, y])

  useEffect(() => {
    if (!motion.show) return
    const openedAt = performance.now()
    // 调用方未显式传 anchor 时，记录右键坐标下的原始元素；
    // 这样后台会话流自动滚底等无关容器滚动不会把右键菜单误关。
    const originEl = anchor ?? (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null)
    // 右键标签时，激活非焦点编辑组会同步 Monaco 视图并让标签栏自动滚动。
    // 这次滚动发生在菜单挂载之后，但并不表示用户已经滚动了锚点；忽略这
    // 一小段同步窗口，否则菜单会在首帧被自己的激活动作卸载。
    const anchorTabBar = originEl?.closest('.editor-tabs') ?? null
    const ignoreAnchorScrollUntil = anchorTabBar ? performance.now() + 250 : 0
    // 滚动后菜单位置就不再对应目标行，直接关闭比留在原地更不容易误点
    const onScroll = (event: Event): void => {
      // Installed tools may exceed the viewport. Scrolling within a menu must
      // keep its keyboard/pointer interaction alive, including portaled submenus.
      if (event.type === 'scroll' && event.target instanceof Element && event.target.closest('.context-menu')) {
        // A parent row can move out from under its portaled child panel.
        if (event.target === ref.current) setSubmenu(null)
        return
      }
      // Focusing/revealing the clicked row can queue a scroll before this
      // menu exists, then deliver it after mounting. Only subsequent scrolls
      // invalidate the coordinates captured by the contextmenu event.
      if (event.type === 'scroll' && event.timeStamp < openedAt) return
      if (
        anchorTabBar &&
        performance.now() < ignoreAnchorScrollUntil &&
        event.target instanceof Node &&
        anchorTabBar.contains(event.target)
      ) return
      // 切换标签或后台会话自动滚底会触发无关容器滚动；仅滚动菜单锚点所在容器（或文档）时关闭。
      if (originEl && event.target instanceof Node && event.target !== document && !event.target.contains(originEl)) return
      onClose()
    }

    window.addEventListener('resize', onScroll)
    window.addEventListener('blur', onScroll)
    // capture: 捕获阶段，任意可滚动容器（侧边栏、编辑器）滚动都能收到
    document.addEventListener('scroll', onScroll, true)

    return () => {
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('blur', onScroll)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [onClose, anchor, motion.show, x, y])

  // keepFocus 时焦点留在触发元素上；方向键先把焦点交给菜单，再由菜单自身接管键盘导航。
  useEffect(() => {
    if (!keepFocus || !motion.show) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const panel = ref.current
      if (!panel || panel.contains(document.activeElement)) return
      const buttons = [...panel.querySelectorAll<HTMLButtonElement>(':scope > [role="menuitem"]:not(:disabled)')]
      if (!buttons.length) return
      event.preventDefault()
      event.stopPropagation()
      const target = event.key === 'ArrowUp' || event.key === 'End' ? buttons[buttons.length - 1] : buttons[0]
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [keepFocus, motion.show])

  const openSubmenu = (item: ContextMenuItem, element: HTMLElement, focusFirst = false): void => {
    if (!item.children || item.disabled) return
    if (submenu?.id !== item.id) item.onOpen?.()
    setSubmenu({ id: item.id, anchor: element.getBoundingClientRect(), element, focusFirst })
  }

  const activeSubmenuItem = submenu ? (items.find((item) => item.id === submenu.id) ?? null) : null
  const activeChildren = activeSubmenuItem?.children ?? null
  const submenuMotion = useMotionPresence(Boolean(submenu && activeChildren))
  const lastSubmenu = useMotionValue(submenu && activeChildren && activeSubmenuItem ? {
    anchor: submenu.anchor,
    element: submenu.element,
    items: activeChildren,
    focusFirst: submenu.focusFirst,
    layout: activeSubmenuItem.submenuLayout ?? 'list'
  } : null)

  const dismissForTab = (): void => {
    onClose()
    const target = triggerRef.current
    if (target?.matches('button, [href], [tabindex], [contenteditable="true"]')) target.focus({ preventScroll: true })
    else target?.querySelector<HTMLElement>('button:not(:disabled), [href], [tabindex="0"]')?.focus({ preventScroll: true })
  }

  const reserveIcon = items.some((item) => Boolean(item.icon || (!item.swatch && item.checked)))
  const content = (
    <div
      className={['context-menu', className].filter(Boolean).join(' ')}
      {...motion.motionProps}
      {...overlay.layerProps}
      data-motion-axis="y"
      role="menu"
      aria-label={ariaLabel}
      ref={ref}
      style={{ left: pos.left, top: pos.top, zIndex: overlay.zIndex }}
      // 菜单自身的按下事件不该冒泡给宿主或 document 的关闭监听
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        event.stopPropagation()
        if (keepFocus) event.preventDefault()
      }}
      onKeyDown={(event) => {
        // Submenus are React descendants but have their own keyboard surface.
        if (!motion.show || event.defaultPrevented || !ref.current?.contains(event.target as Node) || event.nativeEvent.isComposing) return
        if (navigateMenu(event, ref.current)) { setSubmenu(null); return }
        if (event.key === 'ArrowLeft' && inline && submenu) {
          event.preventDefault()
          event.stopPropagation()
          setSubmenu(null)
          return
        }
        if (event.key === 'ArrowRight') {
          const element = document.activeElement
          const item = element instanceof HTMLElement ? items.find(item => item.id === element.dataset.menuItemId) : undefined
          if (item?.children && element instanceof HTMLElement) {
            event.preventDefault()
            event.stopPropagation()
            openSubmenu(item, element, true)
          }
        } else if (event.key === 'Tab' && !inline) dismissForTab()
      }}
    >
      {items.map((item, index) => <Fragment key={item.id}>
        {index > 0 && item.separatorBefore ? <div className="context-menu__separator" role="separator" /> : null}
        {item.children ? (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-menu-item-id={item.id}
            aria-haspopup="menu"
            aria-expanded={submenu?.id === item.id}
            className={`context-menu__item context-menu__item--submenu${
              submenu?.id === item.id ? ' is-open' : ''
            }`}
            disabled={item.disabled}
            title={item.title ?? item.hint}
            onMouseEnter={(event) => openSubmenu(item, event.currentTarget)}
            onClick={(event) =>
              openSubmenu(item, event.currentTarget, true)
            }
          >
            {reserveIcon ? <span className="context-menu__icon" aria-hidden="true">{item.icon || (!item.swatch && item.checked ? <Icon name="check" size={14} /> : null)}</span> : null}
            <span className={reserveIcon ? 'context-menu__icon-label' : undefined}>{item.label}</span>
            {item.hint ? (
              <span className="context-menu__submenu-meta">
                <span className="context-menu__hint">{item.hint}</span>
                <span className="context-menu__submenu-arrow" aria-hidden="true">›</span>
              </span>
            ) : (
              <span className="context-menu__submenu-arrow" aria-hidden="true">›</span>
            )}
          </button>
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={`context-menu__item${item.danger ? ' context-menu__item--danger' : ''}`}
            disabled={item.disabled}
            title={item.title ?? item.hint}
            onMouseEnter={() => setSubmenu(null)}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
          >
            {reserveIcon ? <span className="context-menu__icon" aria-hidden="true">{item.icon || (!item.swatch && item.checked ? <Icon name="check" size={14} /> : null)}</span> : null}
            {item.swatch ? (
              <span className="context-menu__swatch" style={{ background: item.swatch }} />
            ) : null}
            <span className={reserveIcon ? 'context-menu__icon-label' : undefined}>{item.label}</span>
            {item.hint ? <span className="context-menu__hint">{item.hint}</span> : null}
          </button>
        )}
      </Fragment>)}
      {submenuMotion.present && lastSubmenu ? (
        // portal 到 body：父菜单的 backdrop-filter 会让它成为 fixed 后代的包含块，
        // 子菜单不挪出去就会按「父菜单盒子 + 视口坐标」双重偏移，飞到屏幕远处
        createPortal(
          <SubmenuPanel anchor={lastSubmenu.anchor} element={lastSubmenu.element} items={lastSubmenu.items} layout={lastSubmenu.layout} onClose={onClose}
            onDismiss={() => setSubmenu(null)} onTab={dismissForTab} onNavigate={onNavigate} focusFirst={lastSubmenu.focusFirst} keepFocus={keepFocus} className={className} label={ariaLabel ?? items.find(item => item.id === lastSubmenu.element.dataset.menuItemId)?.label} motionState={motion.show ? submenuMotion.state : 'closing'} />,
          document.body
        )
      ) : null}
    </div>
  )
  // Animated workspaces create fixed-position containing blocks. An existing
  // portal host may keep DOM ownership for keyboard navigation and focus.
  return <OverlayScope id={overlay.id}>{inline ? content : createPortal(content, document.body)}</OverlayScope>
}

/** 二级面板：贴父项右侧展开，空间不足翻到左侧；只做叶子项，不再嵌套 */
function SubmenuPanel({
  anchor,
  element,
  items,
  layout = 'list',
  onClose,
  onDismiss,
  onTab,
  onNavigate,
  focusFirst,
  keepFocus,
  motionState,
  label,
  className
}: {
  anchor: DOMRect
  element: HTMLElement
  items: ContextMenuItem[]
  layout?: 'list' | 'swatches'
  onClose: () => void
  onDismiss: () => void
  onTab: () => void
  onNavigate?: (key: string) => void
  focusFirst: boolean
  keepFocus: boolean
  motionState: 'entering' | 'open' | 'closing'
  label?: string
  className?: string
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(element)
  triggerRef.current = element
  const overlay = useOverlay({ open: motionState !== 'closing', present: true, panelRef: ref, triggerRef, onClose: onDismiss })
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    const panel = ref.current
    if (!panel) return
    const reposition = (): void => {
      const rect = panel.getBoundingClientRect()
      // 顶栏菜单会先播放进入动画；hover 事件拿到的 DOMRect 可能仍是动画中的旧坐标。
      // 面板真正定位时优先读取当前父项，避免父菜单落位后子菜单上下错开。
      const currentAnchor = element.isConnected ? element.getBoundingClientRect() : anchor
      const parentMenu = element.closest<HTMLElement>('.context-menu')
      const parentRect = parentMenu?.getBoundingClientRect() ?? currentAnchor
      const firstItem = panel.querySelector<HTMLElement>(':scope > [role="menuitem"]')
      const parentStyle = getComputedStyle(element)
      // 让子面板第一行的内容与父行内容对齐；补偿两边的边框、padding，不写死行高。
      const firstItemStyle = firstItem ? getComputedStyle(firstItem) : null
      const verticalOffset = firstItem && firstItemStyle
        ? (firstItem.getBoundingClientRect().top - rect.top)
          + parseFloat(firstItemStyle.paddingTop) - parseFloat(parentStyle.paddingTop)
        : 4
      // 从父菜单外缘留缝，不能从父行内缘起算，否则会压住父菜单的 padding 和边框。
      const preferRight = parentRect.right + 2
      const fitsRight = preferRight + rect.width <= window.innerWidth - 4
      const x = fitsRight ? preferRight : parentRect.left - rect.width - 2
      const y = layout === 'swatches'
        ? currentAnchor.top + (currentAnchor.height - rect.height) / 2
        : currentAnchor.top - verticalOffset
      setPos(clampToViewport(rect, x, y))
    }
    reposition()
    // 父菜单的 translate 过渡不会触发 ResizeObserver；等它真正落位后再量一次，
    // 否则子菜单会永久保留 hover 瞬间的旧坐标并与父项错开。
    const owner = element.closest<HTMLElement>('[data-motion-state]')
    let frame = 0
    const settleTimer = window.setTimeout(reposition, MOTION_ENTER_MS + 32)
    const onTransitionEnd = (event: TransitionEvent): void => {
      if (event.target !== owner) return
      // transitionend 在最后一帧样式提交前触发；再跨两帧读取，确保父项已经
      // 从进入动画的中间位置回到最终布局。
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(reposition)
      })
    }
    owner?.addEventListener('transitionend', onTransitionEnd)
    return () => {
      owner?.removeEventListener('transitionend', onTransitionEnd)
      cancelAnimationFrame(frame)
      window.clearTimeout(settleTimer)
    }
  }, [anchor, element, items, layout, motionState])

  useLayoutEffect(() => {
    if (!focusFirst || !pos || motionState === 'closing' || ref.current?.contains(document.activeElement)) return
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)')?.focus({ preventScroll: true })
  }, [focusFirst, pos, motionState, items])

  const reserveIcon = layout !== 'swatches' && items.some((item) => Boolean(item.icon || (!item.swatch && item.checked)))

  return (
    <div
      ref={ref}
      {...overlay.layerProps}
      data-motion-state={motionState}
      data-motion-axis="x"
      inert={motionState === 'closing' || undefined}
      aria-hidden={motionState === 'closing' || undefined}
      className={['context-menu', 'context-menu--submenu', layout === 'swatches' ? 'context-menu--swatches' : undefined, className].filter(Boolean).join(' ')}
      role="menu"
      aria-label={label}
      style={{ ...(pos ?? { left: anchor.right + 2, top: anchor.top - 4, visibility: 'hidden' }), zIndex: overlay.zIndex }}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        event.stopPropagation()
        if (keepFocus) event.preventDefault()
      }}
      onKeyDown={(event) => {
        if (motionState === 'closing' || event.defaultPrevented || event.nativeEvent.isComposing || navigateMenu(event, ref.current, layout)) return
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          event.stopPropagation()
          onDismiss()
          element.focus({ preventScroll: true })
        } else if (onNavigate && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          event.stopPropagation()
          onDismiss()
          onNavigate(event.key)
        } else if (event.key === 'Tab') onTab()
      }}
    >
      {layout === 'swatches' ? items.map((item) => (
        <button
          key={item.id}
          type="button"
          role={item.swatch ? 'menuitemradio' : 'menuitem'}
          aria-checked={item.swatch ? Boolean(item.checked) : undefined}
          aria-label={item.label}
          title={item.title ?? item.label}
          disabled={item.disabled}
          data-swatch-clear={!item.swatch ? 'true' : undefined}
          className={`context-menu__swatch-btn${item.swatch ? ' context-menu__swatch-btn--dot' : ' context-menu__swatch-btn--clear'}${item.checked ? ' is-checked' : ''}`}
          style={item.swatch ? { background: item.swatch } : undefined}
          onClick={() => {
            onClose()
            item.onSelect()
          }}
        >
          {!item.swatch ? item.icon : null}
        </button>
      )) : items.map((item, index) => <Fragment key={item.id}>
        {index > 0 && item.separatorBefore ? <div className="context-menu__separator" role="separator" /> : null}
        <button
          key={item.id}
          type="button"
          role="menuitem"
          className={`context-menu__item${item.danger ? ' context-menu__item--danger' : ''}`}
          disabled={item.disabled}
          title={item.title ?? item.hint}
          onClick={() => {
            onClose()
            item.onSelect()
          }}
        >
          {reserveIcon ? <span className="context-menu__icon" aria-hidden="true">{item.icon || (!item.swatch && item.checked ? <Icon name="check" size={14} /> : null)}</span> : null}
          {item.swatch ? (
            <span className="context-menu__swatch" style={{ background: item.swatch }} />
          ) : null}
          <span className={reserveIcon ? 'context-menu__icon-label' : undefined}>{item.label}</span>
          {item.hint ? <span className="context-menu__hint">{item.hint}</span> : null}
        </button>
      </Fragment>)}
    </div>
  )
}
