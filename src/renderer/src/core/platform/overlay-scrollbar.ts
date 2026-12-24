/**
 * 全局 0 占位悬浮滚动条（Overlay Scrollbar）
 *
 * 原生 ::-webkit-scrollbar 在 base.css 中设为 0 宽隐藏，不占用任何布局宽度；
 * 这里用全局单例（纵向/横向各 1 条固定定位轨道）按需浮在当前交互或滚动的容器边缘：
 * 默认隐藏 → 划过区域或滚动时显示 4px 圆角细条 → 移动到滚动条区域时平滑放大到 7px 并提亮。
 *
 * 性能设计：
 * - 连续滚动时缓存容器几何与裁切信息，每帧仅读 1 次 scrollTop/scrollLeft 并写 1 次 transform；
 * - pointerover 单次祖先遍历同时探测纵/横两轴，并前置纯数值判断跳过无关节点的 getComputedStyle。
 */

const SCROLLABLE = /^(auto|scroll|overlay)$/
const CLIPPED = /^(auto|scroll|hidden|clip)$/
const SKIP_SELECTOR = '.xterm, .monaco-editor, .overlay-scrollbar, .horizontal-scrollbar'
const HIT_SIZE = 12
const MIN_THUMB = 28
const HIDE_DELAY_MS = 800

type Axis = 'y' | 'x'

interface CachedGeometry {
  scrollSize: number
  clientSize: number
  maximum: number
  trackStart: number
  thumbSize: number
  travel: number
}

function isScrollable(el: HTMLElement, axis: Axis): boolean {
  if (el === document.documentElement || el === document.body) return false
  if (axis === 'y') {
    if (el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 1) return false
  } else {
    if (el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth + 1) return false
  }
  if (el.closest(SKIP_SELECTOR)) return false
  if (axis === 'x' && el.matches('[data-scroll-axis="x"]')) return false
  const style = getComputedStyle(el)
  if (style.visibility !== 'visible' || style.scrollbarWidth === 'none') return false
  return axis === 'y' ? SCROLLABLE.test(style.overflowY) : SCROLLABLE.test(style.overflowX)
}

/** 单次向上遍历同时查找最近的可纵向/横向滚动祖先，避免两轴重复调用 getComputedStyle。 */
function findScrollableAncestors(start: Element | null): { y: HTMLElement | null; x: HTMLElement | null } {
  let y: HTMLElement | null = null
  let x: HTMLElement | null = null
  for (let node: Element | null = start; node && (!y || !x); node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue
    if (node === document.body || node === document.documentElement) break
    if (node.matches(SKIP_SELECTOR)) return { y, x }

    const canY = !y && node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 1
    const canX = !x && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1 && !node.matches('[data-scroll-axis="x"]')
    if (!canY && !canX) continue

    const style = getComputedStyle(node)
    if (style.visibility !== 'visible' || style.scrollbarWidth === 'none') continue
    if (canY && SCROLLABLE.test(style.overflowY)) y = node
    if (canX && SCROLLABLE.test(style.overflowX)) x = node
  }
  return { y, x }
}

function createAxisOverlay(axis: Axis): {
  bar: HTMLDivElement
  applyHoverTarget(target: HTMLElement | null): void
  onPointerOut(next: Node | null): void
  onScroll(target: EventTarget | null): void
  invalidateAndSchedule(): void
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
  let cachedGeo: CachedGeometry | null = null
  let frame = 0
  let needsFullLayout = true
  let barHovered = false
  let targetHovered = false
  let disposed = false
  let hideTimer: ReturnType<typeof setTimeout> | undefined
  let drag: { id: number; pointer: number; grab: number; content: Element | null } | undefined

  const isTargetHidden = (target: HTMLElement): boolean =>
    !target.isConnected ||
    target.clientWidth <= 0 ||
    target.clientHeight <= 0 ||
    Boolean(target.closest('[hidden], [inert], [aria-hidden="true"]'))

  const isOverlayBarNode = (node: Node): boolean =>
    node === bar || (node instanceof Element && node.classList.contains('overlay-scrollbar'))

  const resize = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
        if (!active || disposed) return
        if (isTargetHidden(active)) {
          clear()
          return
        }
        schedule(true)
      })
    : null

  const mutation = new MutationObserver((records) => {
    if (!active || disposed) return
    if (isTargetHidden(active)) {
      clear()
      return
    }
    const meaningful = records.some(
      (record) =>
        record.type === 'attributes' ||
        Array.from(record.addedNodes).some((node) => !isOverlayBarNode(node)) ||
        Array.from(record.removedNodes).some((node) => !isOverlayBarNode(node))
    )
    if (meaningful) schedule(true)
  })

  const observeActive = (target: HTMLElement): void => {
    mutation.disconnect()
    resize?.disconnect()
    // 监听自身与祖先链的卸载、属性变化（含 class/style/data-*）及尺寸变化，
    // 避免面板通过 display:none / visibility:hidden 收起或调整尺寸后浮动滚动条残留或漂移。
    // 不开启 subtree，避免页面其他区域或虚拟列表内部高频 DOM 变动触发重排。
    resize?.observe(target)
    mutation.observe(target, { attributes: true })
    for (let node = target.parentElement; node; node = node.parentElement) {
      mutation.observe(node, { attributes: true, childList: true })
      if (node !== document.body && node !== document.documentElement) {
        resize?.observe(node)
      }
      if (node === document.body) break
    }
  }

  const getScroll = (): number => (active ? (isY ? active.scrollTop : active.scrollLeft) : 0)
  const setScroll = (value: number, schedulePaint = true): void => {
    if (!active || !cachedGeo) return
    const clamped = Math.max(0, Math.min(cachedGeo.maximum, value))
    if (isY) active.scrollTop = clamped
    else active.scrollLeft = clamped
    if (schedulePaint) schedule(false)
  }

  const releaseDrag = (): void => {
    const wasDragging = Boolean(drag)
    const id = drag?.id
    if (drag?.content) resize?.unobserve(drag.content)
    drag = undefined
    if (id !== undefined && bar.hasPointerCapture(id)) bar.releasePointerCapture(id)
    bar.classList.remove('is-dragging')
    if (wasDragging && active) active.dispatchEvent(new CustomEvent('aether-scrollbar-dragend'))
  }

  const hide = (): void => {
    releaseDrag()
    cachedGeo = null
    barHovered = false
    bar.classList.remove('is-visible')
    bar.hidden = true
  }

  const clear = (): void => {
    clearTimeout(hideTimer)
    cancelAnimationFrame(frame)
    frame = 0
    mutation.disconnect()
    resize?.disconnect()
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

  // A virtual page can grow or shrink between pointer events. Recompute from
  // the point actually grabbed, not a pixel offset from the previous document.
  const alignDrag = (geo: CachedGeometry): void => {
    if (!drag || geo.travel <= 0) return
    const ratio = (drag.pointer - geo.trackStart - drag.grab * geo.thumbSize) / geo.travel
    const next = Math.max(0, Math.min(1, ratio)) * geo.maximum
    if (Math.abs(getScroll() - next) > 0.5) setScroll(next, false)
  }

  const applyThumbTransform = (geo: CachedGeometry): void => {
    if (drag) alignDrag(geo)
    const ratio = geo.maximum > 0 ? Math.max(0, Math.min(1, getScroll() / geo.maximum)) : 0
    thumb.style.transform = isY
      ? `translateY(${ratio * geo.travel}px)`
      : `translateX(${ratio * geo.travel}px)`
  }

  const measureAndLayout = (): void => {
    if (!active || disposed) return
    if (isTargetHidden(active)) {
      clear()
      return
    }
    const activeStyle = getComputedStyle(active)
    if (activeStyle.visibility !== 'visible') {
      clear()
      return
    }
    if (!isScrollable(active, axis)) {
      hide()
      return
    }

    const clientSize = isY ? active.clientHeight : active.clientWidth
    const scrollSize = isY ? active.scrollHeight : active.scrollWidth
    const maximum = scrollSize - clientSize
    if (maximum <= 1) {
      hide()
      return
    }

    const bounds = active.getBoundingClientRect()
    let clipLeft = Math.max(0, bounds.left + active.clientLeft)
    let clipRight = Math.min(window.innerWidth, bounds.left + active.clientLeft + active.clientWidth)
    let clipTop = Math.max(0, bounds.top + active.clientTop)
    let clipBottom = Math.min(window.innerHeight, bounds.top + active.clientTop + active.clientHeight)
    let maxZ = Number.parseInt(activeStyle.zIndex, 10)
    if (!Number.isFinite(maxZ)) maxZ = 0
    bar.classList.toggle('overlay-scrollbar--light-surface', activeStyle.colorScheme === 'light')

    for (let parent = active.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.visibility !== 'visible') {
        clear()
        return
      }
      const z = Number.parseInt(style.zIndex, 10)
      if (Number.isFinite(z) && z > maxZ) maxZ = z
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
    if (clipRight - clipLeft <= 0 || clipBottom - clipTop <= 0) {
      clear()
      return
    }
    if (trackLength < MIN_THUMB || clipRight - clipLeft < HIT_SIZE || clipBottom - clipTop < HIT_SIZE) {
      hide()
      return
    }

    const thumbSize = Math.min(trackLength, Math.max(MIN_THUMB, (trackLength * clientSize) / scrollSize))
    const travel = trackLength - thumbSize
    cachedGeo = { scrollSize, clientSize, maximum, trackStart: isY ? clipTop : clipLeft, thumbSize, travel }

    // 仅原生 Top Layer 模态框（dialog:modal）需挂在其内部，其余一律挂在 document.body，
    // 避免带 backdrop-filter / transform / overflow:hidden 的浮层改变 position:fixed 坐标系。
    const host = active.closest<HTMLElement>('dialog:modal') ?? document.body
    if (bar.parentElement !== host) {
      host.append(bar)
    }

    bar.hidden = false
    bar.style.zIndex = String(Math.max(20, maxZ + 1))
    if (isY) {
      bar.style.left = `${clipRight - HIT_SIZE}px`
      bar.style.top = `${clipTop}px`
      bar.style.width = `${HIT_SIZE}px`
      bar.style.height = `${trackLength}px`
      thumb.style.height = `${thumbSize}px`
      thumb.style.width = ''
    } else {
      bar.style.left = `${clipLeft}px`
      bar.style.top = `${clipBottom - HIT_SIZE}px`
      bar.style.width = `${trackLength}px`
      bar.style.height = `${HIT_SIZE}px`
      thumb.style.width = `${thumbSize}px`
      thumb.style.height = ''
    }
    applyThumbTransform(cachedGeo)
    bar.classList.add('is-visible')
  }

  const update = (): void => {
    if (!active || disposed) return
    // 热路径：连续滚动同一容器且尺寸未变化时，直接复用缓存几何，零 getComputedStyle / 零重排测量。
    if (!needsFullLayout && cachedGeo && !bar.hidden && active.isConnected) {
      const clientSize = isY ? active.clientHeight : active.clientWidth
      const scrollSize = isY ? active.scrollHeight : active.scrollWidth
      if (clientSize === cachedGeo.clientSize && scrollSize === cachedGeo.scrollSize) {
        applyThumbTransform(cachedGeo)
        bar.classList.add('is-visible')
        return
      }
    }
    needsFullLayout = false
    measureAndLayout()
  }

  const schedule = (fullLayout: boolean): void => {
    if (fullLayout) needsFullLayout = true
    if (!disposed && !frame && active) {
      frame = requestAnimationFrame(() => {
        frame = 0
        update()
      })
    }
  }

  const activate = (target: HTMLElement, fullLayout: boolean): void => {
    if (drag && active !== target) return
    clearTimeout(hideTimer)
    const changed = active !== target
    if (changed) {
      active = target
      cachedGeo = null
      observeActive(target)
      const host = target.closest<HTMLElement>('dialog:modal') ?? document.body
      if (bar.parentElement !== host) host.append(bar)
    }
    schedule(changed || fullLayout)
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
    if (!active || drag || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    measureAndLayout()
    if (bar.hidden || !cachedGeo || cachedGeo.travel <= 0) return
    const pointer = isY ? event.clientY : event.clientX
    const origin = cachedGeo.trackStart + (getScroll() / cachedGeo.maximum) * cachedGeo.travel
    const grab = event.target === thumb ? Math.max(0, Math.min(1, (pointer - origin) / cachedGeo.thumbSize)) : 0.5
    // The content may resize without a scroll event or a change to its parent.
    // Observe it only for the duration of a drag, never poll an idle pane.
    const content = active.firstElementChild
    if (content) resize?.observe(content)
    drag = { id: event.pointerId, pointer, grab, content }
    if (event.target !== thumb) alignDrag(cachedGeo)
    bar.setPointerCapture(event.pointerId)
    bar.classList.add('is-dragging')
    active.dispatchEvent(new CustomEvent('aether-scrollbar-dragstart'))
  }

  const onPointerMove = (event: PointerEvent): void => {
    if (!drag || event.pointerId !== drag.id || !cachedGeo || cachedGeo.travel <= 0) return
    event.preventDefault()
    drag.pointer = isY ? event.clientY : event.clientX
    alignDrag(cachedGeo)
  }

  const endDrag = (event: PointerEvent): void => {
    if (!drag || drag.id !== event.pointerId) return
    releaseDrag()
    deferHide()
  }

  const onWheel = (event: WheelEvent): void => {
    if (!active || !cachedGeo || event.ctrlKey || event.metaKey || event.altKey) return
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
    bar,
    applyHoverTarget(target) {
      if (target) {
        targetHovered = true
        activate(target, false)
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
      if (target instanceof HTMLElement) {
        if (target === active) {
          clearTimeout(hideTimer)
          schedule(false)
          deferHide()
          return
        }
        if (isScrollable(target, axis)) {
          activate(target, true)
          deferHide()
          return
        }
      }
      if (active) schedule(true)
    },
    invalidateAndSchedule() {
      if (active) schedule(true)
    },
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
    if (node && (vertical.bar.contains(node) || horizontal.bar.contains(node))) return
    const { y, x } = findScrollableAncestors(node)
    vertical.applyHoverTarget(y)
    horizontal.applyHoverTarget(x)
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
    vertical.invalidateAndSchedule()
    horizontal.invalidateAndSchedule()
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
