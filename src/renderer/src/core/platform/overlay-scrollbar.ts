/**
 * 全局 0 占位悬浮滚动条（Overlay Scrollbar）
 *
 * 原生 ::-webkit-scrollbar 在 base.css 中设为 0 宽隐藏，不占用任何布局宽度；
 * 这里用全局单例（纵向/横向各 1 条固定定位轨道）按需浮在当前交互或滚动的容器边缘：
 * 默认隐藏 → 划过区域或滚动时显示 4px 圆角细条 → 移动到滚动条区域时平滑放大到 8px 并提亮。
 */

const SCROLLABLE = /^(auto|scroll|overlay)$/
const CLIPPED = /^(auto|scroll|hidden|clip)$/
const SKIP_SELECTOR = '.xterm, .monaco-editor, .overlay-scrollbar, .horizontal-scrollbar'
const HIT_SIZE = 12
const MIN_THUMB = 28
const HIDE_DELAY_MS = 800

type Axis = 'y' | 'x'

function isScrollable(el: HTMLElement, axis: Axis): boolean {
  if (el === document.documentElement || el === document.body) return false
  if (el.closest(SKIP_SELECTOR)) return false
  if (axis === 'x' && el.matches('[data-scroll-axis="x"]')) return false
  const style = getComputedStyle(el)
  if (style.visibility !== 'visible' || style.scrollbarWidth === 'none') return false
  if (axis === 'y') {
    return SCROLLABLE.test(style.overflowY) && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1
  }
  return SCROLLABLE.test(style.overflowX) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1
}

function findScrollableAncestor(start: Element | null, axis: Axis): HTMLElement | null {
  for (let node: Element | null = start; node; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue
    if (node.matches(SKIP_SELECTOR)) return null
    if (isScrollable(node, axis)) return node
  }
  return null
}

function createAxisOverlay(axis: Axis): {
  onPointerOver(node: Element | null): void
  onPointerOut(next: Node | null): void
  onScroll(target: EventTarget | null): void
  schedule(): void
  dispose(): void
} {
  const isY = axis === 'y'
  const bar = document.createElement('div')
  bar.className = `overlay-scrollbar overlay-scrollbar--${axis}`
  bar.setAttribute('aria-hidden', 'true')
  bar.hidden = true

  const thumb = document.createElement('div')
  thumb.className = 'overlay-scrollbar__thumb'
  bar.append(thumb)

  let active: HTMLElement | null = null
  let frame = 0
  let travel = 0
  let maximum = 0
  let barHovered = false
  let targetHovered = false
  let disposed = false
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let drag: { id: number; startPos: number; startScroll: number } | undefined

  const getScroll = (): number => (active ? (isY ? active.scrollTop : active.scrollLeft) : 0)
  const setScroll = (value: number): void => {
    if (!active) return
    const clamped = Math.max(0, Math.min(maximum, value))
    if (isY) active.scrollTop = clamped
    else active.scrollLeft = clamped
    schedule()
  }

  const releaseDrag = (): void => {
    const id = drag?.id
    drag = undefined
    if (id !== undefined && bar.hasPointerCapture(id)) bar.releasePointerCapture(id)
    bar.classList.remove('is-dragging')
  }

  const hide = (): void => {
    releaseDrag()
    bar.classList.remove('is-visible')
    bar.hidden = true
  }

  const clear = (): void => {
    clearTimeout(hideTimer)
    hide()
    active = null
    barHovered = false
    targetHovered = false
    bar.remove()
  }

  const deferHide = (): void => {
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (!drag && !barHovered && !targetHovered) {
        bar.classList.remove('is-visible')
        hideTimer = setTimeout(() => {
          if (!drag && !barHovered && !targetHovered && !bar.classList.contains('is-visible')) {
            hide()
          }
        }, 200)
      }
    }, HIDE_DELAY_MS)
  }

  const update = (): void => {
    if (!active || disposed) return
    if (!active.isConnected || active.closest('[hidden], [inert], [aria-hidden="true"]')) {
      clear()
      return
    }
    if (!isScrollable(active, axis)) {
      hide()
      return
    }

    maximum = isY
      ? active.scrollHeight - active.clientHeight
      : active.scrollWidth - active.clientWidth
    if (maximum <= 1) {
      hide()
      return
    }

    const bounds = active.getBoundingClientRect()
    let clipLeft = Math.max(0, bounds.left + active.clientLeft)
    let clipRight = Math.min(window.innerWidth, bounds.left + active.clientLeft + active.clientWidth)
    let clipTop = Math.max(0, bounds.top + active.clientTop)
    let clipBottom = Math.min(window.innerHeight, bounds.top + active.clientTop + active.clientHeight)

    for (let parent = active.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.visibility !== 'visible') {
        hide()
        return
      }
      const rect = parent.getBoundingClientRect()
      if (CLIPPED.test(style.overflowX)) {
        clipLeft = Math.max(clipLeft, rect.left + parent.clientLeft)
        clipRight = Math.min(clipRight, rect.left + parent.clientLeft + parent.clientWidth)
      }
      if (CLIPPED.test(style.overflowY)) {
        clipTop = Math.max(clipTop, rect.top + parent.clientTop)
        clipBottom = Math.min(clipBottom, rect.top + parent.clientTop + parent.clientHeight)
      }
    }

    const trackLength = isY ? clipBottom - clipTop : clipRight - clipLeft
    if (trackLength < MIN_THUMB || clipRight - clipLeft < HIT_SIZE || clipBottom - clipTop < HIT_SIZE) {
      hide()
      return
    }

    const clientSize = isY ? active.clientHeight : active.clientWidth
    const scrollSize = isY ? active.scrollHeight : active.scrollWidth
    const thumbSize = Math.min(trackLength, Math.max(MIN_THUMB, (trackLength * clientSize) / scrollSize))
    travel = trackLength - thumbSize

    if (!bar.isConnected) {
      const host = active.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? document.body
      host.append(bar)
    }

    bar.hidden = false
    if (isY) {
      bar.style.left = `${clipRight - HIT_SIZE}px`
      bar.style.top = `${clipTop}px`
      bar.style.width = `${HIT_SIZE}px`
      bar.style.height = `${trackLength}px`
      thumb.style.height = `${thumbSize}px`
      thumb.style.width = ''
      const ratio = Math.max(0, Math.min(1, getScroll() / maximum))
      thumb.style.transform = `translateY(${ratio * travel}px)`
    } else {
      bar.style.left = `${clipLeft}px`
      bar.style.top = `${clipBottom - HIT_SIZE}px`
      bar.style.width = `${trackLength}px`
      bar.style.height = `${HIT_SIZE}px`
      thumb.style.width = `${thumbSize}px`
      thumb.style.height = ''
      const ratio = Math.max(0, Math.min(1, getScroll() / maximum))
      thumb.style.transform = `translateX(${ratio * travel}px)`
    }
    bar.classList.add('is-visible')
  }

  const schedule = (): void => {
    if (!disposed && !frame && active) {
      frame = requestAnimationFrame(() => {
        frame = 0
        update()
      })
    }
  }

  const activate = (target: HTMLElement): void => {
    if (drag && active !== target) return
    clearTimeout(hideTimer)
    if (active !== target) {
      active = target
      const host = target.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? document.body
      if (bar.parentElement !== host) host.append(bar)
    }
    schedule()
  }

  const onBarPointerEnter = (): void => {
    barHovered = true
    clearTimeout(hideTimer)
  }

  const onBarPointerLeave = (): void => {
    barHovered = false
    if (!drag && !targetHovered) deferHide()
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (!active || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    update()
    if (bar.hidden || travel <= 0) return
    if (event.target !== thumb) {
      const track = bar.getBoundingClientRect()
      const grip = thumb.getBoundingClientRect()
      const ratio = isY
        ? (event.clientY - track.top - grip.height / 2) / travel
        : (event.clientX - track.left - grip.width / 2) / travel
      setScroll(ratio * maximum)
    }
    drag = {
      id: event.pointerId,
      startPos: isY ? event.clientY : event.clientX,
      startScroll: getScroll()
    }
    bar.setPointerCapture(event.pointerId)
    bar.classList.add('is-dragging')
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (!drag || event.pointerId !== drag.id || travel <= 0) return
    event.preventDefault()
    const delta = (isY ? event.clientY : event.clientX) - drag.startPos
    setScroll(drag.startScroll + (delta / travel) * maximum)
  }

  const endDrag = (): void => {
    if (!drag) return
    releaseDrag()
    deferHide()
  }

  const onWheel = (event: WheelEvent): void => {
    if (!active || event.ctrlKey || event.metaKey || event.altKey) return
    const delta = isY ? event.deltaY : (event.deltaX || event.deltaY)
    if (!Number.isFinite(delta) || delta === 0) return
    const before = getScroll()
    setScroll(before + delta)
    if (getScroll() !== before) event.preventDefault()
  }

  bar.addEventListener('pointerenter', onBarPointerEnter)
  bar.addEventListener('pointerleave', onBarPointerLeave)
  bar.addEventListener('pointerdown', onPointerDown)
  bar.addEventListener('pointermove', onPointerMove)
  bar.addEventListener('pointerup', endDrag)
  bar.addEventListener('pointercancel', endDrag)
  bar.addEventListener('lostpointercapture', endDrag)
  bar.addEventListener('wheel', onWheel, { passive: false })

  return {
    onPointerOver(node) {
      if (node && bar.contains(node)) {
        barHovered = true
        clearTimeout(hideTimer)
        return
      }
      const target = findScrollableAncestor(node, axis)
      if (target) {
        targetHovered = true
        activate(target)
      } else {
        targetHovered = false
        if (!barHovered && !drag) deferHide()
      }
    },
    onPointerOut(next) {
      if (next && (bar.contains(next) || active?.contains(next))) return
      targetHovered = false
      if (!barHovered && !drag) deferHide()
    },
    onScroll(target) {
      if (target instanceof HTMLElement && isScrollable(target, axis)) {
        activate(target)
        deferHide()
      } else if (active) {
        schedule()
      }
    },
    schedule,
    dispose() {
      disposed = true
      cancelAnimationFrame(frame)
      clear()
      bar.removeEventListener('pointerenter', onBarPointerEnter)
      bar.removeEventListener('pointerleave', onBarPointerLeave)
      bar.removeEventListener('pointerdown', onPointerDown)
      bar.removeEventListener('pointermove', onPointerMove)
      bar.removeEventListener('pointerup', endDrag)
      bar.removeEventListener('pointercancel', endDrag)
      bar.removeEventListener('lostpointercapture', endDrag)
      bar.removeEventListener('wheel', onWheel)
    }
  }
}

/** 安装全局纵向与横向悬浮滚动条，零布局占位。 */
export function installOverlayScrollbars(): () => void {
  const vertical = createAxisOverlay('y')
  const horizontal = createAxisOverlay('x')

  const onPointerOver = (event: PointerEvent): void => {
    const node = event.target instanceof Element ? event.target : null
    vertical.onPointerOver(node)
    horizontal.onPointerOver(node)
  }
  const onPointerOut = (event: PointerEvent): void => {
    const next = event.relatedTarget instanceof Node ? event.relatedTarget : null
    vertical.onPointerOut(next)
    horizontal.onPointerOut(next)
  }
  const onScroll = (event: Event): void => {
    vertical.onScroll(event.target)
    horizontal.onScroll(event.target)
  }
  const onResize = (): void => {
    vertical.schedule()
    horizontal.schedule()
  }

  document.addEventListener('pointerover', onPointerOver)
  document.addEventListener('pointerout', onPointerOut)
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onResize, { passive: true })

  return () => {
    vertical.dispose()
    horizontal.dispose()
    document.removeEventListener('pointerover', onPointerOver)
    document.removeEventListener('pointerout', onPointerOut)
    document.removeEventListener('scroll', onScroll, true)
    window.removeEventListener('resize', onResize)
  }
}
