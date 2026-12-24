import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { useMotionPresence } from './MotionPresence'
import { hasChildModal, OverlayScope, useOverlay } from './overlay'

/** 浮层展开方向 */
export type PopoverPlacement = 'up' | 'down'

/** 浮层相对触发区的水平对齐 */
export type PopoverAlign = 'start' | 'end'

interface PopoverProps {
  /** 触发区内容（浮层开关由本组件接管，业务不用自己维护 open 状态） */
  trigger: (state: { open: boolean }) => ReactNode
  /** 浮层内容 */
  children: ReactNode
  /** 首选展开方向：up=向上（贴底元素用），down=向下（顶部元素用） */
  placement?: PopoverPlacement
  /** 水平对齐：start=左对齐，end=右对齐 */
  align?: PopoverAlign
  /** 浮层宽度；不传则由内容决定 */
  width?: number
  /** 触发区外层类名 */
  className?: string
  /** 仅附加到 portal 面板的类名；用于需要位于模态层之上的嵌套浮层。 */
  panelClassName?: string
  /** 浮层的无障碍名称 */
  label?: string
  /** 去掉面板内边距（菜单/列表类内容自带内边距并需要裁切圆角） */
  flush?: boolean
  /** 开合态变化回调（Select 等需要按 open 同步内部状态的场景用） */
  onOpenChange?: (open: boolean) => void
  /** Optional controlled state for menus that need to close after an action. */
  open?: boolean
  /** Prevent opening the trigger while an action is unavailable. */
  disabled?: boolean
  /** Optional tooltip for the trigger wrapper (remains reachable when the inner control is disabled). */
  triggerTitle?: string
  /** Whether closing the overlay restores focus to the trigger automatically. */
  restoreFocus?: boolean
  fitHeight?: boolean
}

/** 浮层与触发区之间的间距 */
const GAP = 6
/** 与视口边缘的最小留白 */
const MARGIN = 8

interface Position {
  left: number
  top: number
  /** 实际生效的方向：可能与请求的 placement 不同（空间不足时会翻转） */
  placement: PopoverPlacement
}

/**
 * 通用浮层（popover）
 *
 * 统一解决四件每次复用都会踩的事，避免各业务各修一遍：
 * 1. **层级**：通过 portal 挂到 body 顶层，不会被消息流/滚动容器/工具栏的
 *    层叠上下文盖住。这一点很关键 —— 放在原地时，只要祖先元素带了
 *    transform / filter / overflow，浮层就会被裁切或压住；
 * 2. **定位**：读触发区的视口矩形，按 placement/align 算出坐标，并在
 *    空间不足时自动翻转方向、贴边收拢。这是"弹窗跑到窗口外"的根治办法；
 * 3. **交互**：点击外部关闭、Esc 关闭、滚动/resize 跟随重算，全部内置；
 * 4. **外观**：面板样式（磨砂材质、圆角、投影）集中由 .popover__panel 定义。
 *
 * 触发区通过 render-prop 拿到 open，用于给自己加选中态。
 */
export function Popover({
  trigger,
  children,
  placement = 'down',
  align = 'start',
  width,
  className,
  panelClassName,
  label,
  flush,
  onOpenChange,
  open: controlledOpen,
  disabled = false,
  triggerTitle,
  restoreFocus,
  fitHeight = false
}: PopoverProps): JSX.Element {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const requestedOpen = controlledOpen ?? uncontrolledOpen
  const open = requestedOpen && !disabled
  const motion = useMotionPresence(open)
  const setOpen = useCallback(
    (next: boolean): void => {
      if (controlledOpen === undefined) setUncontrolledOpen(next)
      else onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange]
  )
  const [pos, setPos] = useState<Position | null>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const overlay = useOverlay({ open, present: motion.present, panelRef, triggerRef, restoreFocus, onClose: () => setOpen(false) })

  // 打开时清掉上一次的定位，关闭则保留坐标供退出动画使用。
  // 避免在 effect 里同步 setState 触发级联渲染
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setPos(null)
  }

  /**
   * 计算面板坐标。
   * 用 useLayoutEffect 在绘制前完成，因此用户看不到"先出现在错误位置再跳回来"。
   */
  const reposition = useCallback((): void => {
    const anchor = triggerRef.current
    const panel = panelRef.current
    if (!anchor) return
    // keep-alive 工作台隐藏后 portal 仍挂在 body，需要跟随触发区退出。
    if (
      disabled ||
      !anchor.isConnected ||
      anchor.closest('[hidden]') ||
      // 子确认框会临时隔离触发区；此时卸载浮层会中断等待确认的操作。
      (anchor.closest('[inert]') && !hasChildModal(overlay.id)) ||
      !anchor.getClientRects().length
    ) {
      setOpen(false)
      return
    }
    if (!panel) return

    const rect = anchor.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const belowTop = rect.bottom + GAP
    const aboveBottom = rect.top - GAP
    const belowSpace = vh - MARGIN - belowTop
    const aboveSpace = aboveBottom - MARGIN
    if (fitHeight) panel.style.maxHeight = `${Math.max(aboveSpace, belowSpace, 0)}px`
    else if (panel.style.maxHeight) panel.style.maxHeight = ''
    const panelRect = panel.getBoundingClientRect()

    // 垂直：优先用请求的方向，该侧放不下且另一侧更宽裕时翻转
    let side = placement
    const room = placement === 'down' ? belowSpace : aboveSpace
    const otherRoom = placement === 'down' ? aboveSpace : belowSpace
    if (panelRect.height > room && (panelRect.height <= otherRoom || (fitHeight && otherRoom > room))) {
      side = placement === 'down' ? 'up' : 'down'
    }

    let top = side === 'down' ? belowTop : aboveBottom - panelRect.height
    // 两侧都放不下时（面板比可用空间还高），贴边并允许内部滚动
    top = Math.max(MARGIN, Math.min(top, vh - panelRect.height - MARGIN))
    if (panelRect.height + MARGIN * 2 > vh) top = MARGIN

    // 水平：按 align 对齐，然后钳制进视口 —— 右侧贴边的元素（比如输入框右下角
    // 的模型选择器）最容易把面板顶出窗口，这里是那类问题的兜底
    let left = align === 'start' ? rect.left : rect.right - panelRect.width
    left = Math.max(MARGIN, Math.min(left, vw - panelRect.width - MARGIN))

    setPos(previous => previous?.left === left && previous.top === top && previous.placement === side
      ? previous : { left, top, placement: side })
  }, [placement, align, disabled, fitHeight, setOpen, overlay.id])

  // 打开后先量一次；面板尺寸可能因内容异步变化（列表加载完成），用 ResizeObserver 跟随
  useLayoutEffect(() => {
    if (!requestedOpen) return
    reposition()
    const panel = panelRef.current
    if (!panel) return
    const observer = new ResizeObserver(() => reposition())
    observer.observe(panel)
    const anchor = triggerRef.current
    if (anchor) observer.observe(anchor)
    // 只监听当前锚点的祖先属性，避免观察整个消息流导致每个流式 token 都重算。
    const visibilityObserver = new MutationObserver(() => reposition())
    for (let ancestor: HTMLElement | null = anchor; ancestor; ancestor = ancestor.parentElement) {
      visibilityObserver.observe(ancestor, {
        attributes: true,
        attributeFilter: ['hidden', 'inert', 'style', 'class']
      })
    }
    return () => {
      observer.disconnect()
      visibilityObserver.disconnect()
    }
  }, [requestedOpen, reposition])

  // 开合态变化时通知外层（Select 等依赖 open 同步高亮项的组件）。
  // 外层常传入内联回调；只在开合值真正改变时通知，避免隐藏的 keep-alive
  // 页面因回调身份变化反复 setState，最终触发最大更新深度错误。
  const notifiedOpenRef = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (controlledOpen !== undefined || !onOpenChange) return
    if (notifiedOpenRef.current === open) return
    notifiedOpenRef.current = open
    onOpenChange(open)
  }, [controlledOpen, open, onOpenChange])

  useEffect(() => {
    if (!open) return
    // 滚动/resize 后触发区位置就变了，重算而不是关闭（浮层常贴在输入框上，关闭太激进）
    const onReflow = (): void => reposition()

    window.addEventListener('resize', onReflow)
    // 后台消息流或菜单内部滚动不改变锚点坐标，不应触发重定位。
    const onScroll = (event: Event): void => {
      const anchor = triggerRef.current
      const target = event.target
      if (anchor && (target === document || target instanceof Element && target !== anchor && target.contains(anchor))) reposition()
    }
    document.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', onReflow)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [open, reposition])

  return (
    <OverlayScope id={overlay.id}><div className={`popover${className ? ` ${className}` : ''}`} ref={triggerRef}>
      <div
        className={`popover__trigger${disabled ? ' is-disabled' : ''}`}
        title={triggerTitle}
        onClick={() => {
          if (!disabled) setOpen(!open)
        }}
      >
        {trigger({ open })}
      </div>

      {motion.present
        ? createPortal(
            <div
              ref={panelRef}
              {...motion.motionProps}
              {...overlay.layerProps}
              data-motion-axis="y"
              className={`popover__panel popover__panel--${pos?.placement ?? placement} popover__panel--${align}${
                flush ? ' popover__panel--flush' : ''
              }${pos ? ' is-positioned' : ''}${panelClassName ? ` ${panelClassName}` : ''}`}
              role="dialog"
              aria-label={label}
              style={{
                zIndex: overlay.zIndex,
                left: pos?.left ?? 0,
                top: pos?.top ?? 0,
                width: width ?? undefined
              }}
            >
              {children}
            </div>,
            document.body
          )
        : null}
    </div></OverlayScope>
  )
}
