import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { horizontalWheelTarget } from '@renderer/core/platform/horizontal-scroll'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import { NAV_WAVE_HEIGHT, navWaveWindow, resolveOrderedNavIndex, resolveScrubNavIndex } from './message-nav'
import './message-nav.css'

/** 可选的标记颜色（存 localStorage 的是色值本身，换主题也不失真） */
const MARK_COLORS: { color: string; name: string }[] = [
  { color: '#f5a524', name: '橙色' },
  { color: '#4caf50', name: '绿色' },
  { color: '#42a5f5', name: '蓝色' },
  { color: '#ab47bc', name: '紫色' },
  { color: '#ef5350', name: '红色' }
]

export interface NavTurn {
  /** 轮次 ID（即本轮首条用户消息 ID，对应消息流里 .chat__turn 的 data-turn-id） */
  id: string
  /** 本轮的用户消息（右键菜单的操作对象） */
  message: ChatMessage
  /** 内容预览（悬停列表的条目文本） */
  preview: string
}

/** 导航轨始终以短横线展示：20 条以内按实际条数自然延展，超过 20 条固定约 20 条高度并在容器内上下滚动。 */
export function MessageNavRail({
  sessionId,
  turns,
  containerRef,
  disabled,
  onCopy,
  onRetry,
  onRevert,
  onDelete,
  turnSelector = ':scope > .chat__turn[data-turn-id]',
  onNavigate,
  onTop,
  onBottom,
  navigationKey,
  className = ''
}: {
  sessionId: string
  turns: NavTurn[]
  /** 消息流滚动容器（跳转与联动高亮都以它为参照） */
  containerRef: React.RefObject<HTMLDivElement | null>
  /** 流式进行中/多选模式下禁用重试类操作（与消息气泡工具条一致） */
  disabled: boolean
  onCopy: (message: ChatMessage) => void
  onRetry?: (message: ChatMessage) => void
  onRevert?: (message: ChatMessage) => void
  onDelete?: (message: ChatMessage) => void
  /** Work nests its turn anchors inside a bounded history window. */
  turnSelector?: string
  /** A windowed host mounts the requested turn before scrolling to it. */
  onNavigate?: (turn: NavTurn) => void
  onTop?: () => void
  onBottom?: () => void
  /** Recompute the active turn when the host replaces its mounted window. */
  navigationKey?: string | number | null
  className?: string
}): JSX.Element | null {
  const visible = turns.length >= 2
  const storageKey = `aether:navMarks:${sessionId}`
  const [marks, setMarks] = useState<Record<string, string>>(() => readMarks(storageKey))
  /** 当前视口所处轮次（滚动联动） */
  const [scrollActiveId, setScrollActiveId] = useState<string | null>(null)
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null)
  const selection = useRef<{ messageId: string; edge?: 'top'; positioned: boolean } | null>(null)
  const currentTurns = useRef(turns)
  currentTurns.current = turns
  /** 右键菜单：记录命中的轮次与鼠标位置 */
  const [menu, setMenu] = useState<{ turn: NavTurn; x: number; y: number } | null>(null)
  const [focusedIndex, setFocusedIndex] = useState(0)
  const navRef = useRef<HTMLElement | null>(null)
  const wavesRef = useRef<HTMLDivElement | null>(null)
  const [waves, setWaves] = useState({ top: false, bottom: false, first: 0, end: 0 })
  const previewRef = useRef<HTMLDivElement | null>(null)
  const [preview, setPreview] = useState<{ id: string; left: number; top: number; width: number } | null>(null)
  const pointerInside = useRef(false)
  const keyboardFocus = useRef(false)
  const menuOpen = useRef(false)
  const [scrubbing, setScrubbing] = useState(false)
  const scrubbingRef = useRef(false)
  const lastScrubbedId = useRef<string | null>(null)
  const scrubCleanup = useRef<(() => void) | null>(null)
  const wheelCarry = useRef<{ delta: number; time: number }>({ delta: 0, time: 0 })
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusFrame = useRef(0)
  const previewId = useId()
  const activeId = (selectedMessageId ? turns.find(turn => turn.message.id === selectedMessageId)?.id : null) ?? scrollActiveId
  const activeIndex = activeId ? turns.findIndex(turn => turn.id === activeId) : -1
  const previewIndex = preview ? turns.findIndex(turn => turn.id === preview.id) : -1
  const range = navWaveWindow(turns.length, waves.first * NAV_WAVE_HEIGHT)
  // The buffer is mounted, but tabbing into it would scroll the rail away from the reading position.
  const inView = (index: number): boolean => index >= waves.first && index < waves.end && index < turns.length
  const tabStop = inView(focusedIndex) ? focusedIndex : inView(activeIndex) ? activeIndex : Math.min(waves.first, turns.length - 1)
  const clearPreview = useCallback(() => setPreview(null), [])
  const lastTurnId = turns.at(-1)?.id

  // 会话切换时换一份标记（storageKey 随 sessionId 变）
  useEffect(() => {
    setMarks(readMarks(storageKey))
  }, [storageKey])

  const setMark = useCallback(
    (turnId: string, color: string | null) => {
      setMarks((prev) => {
        const next = { ...prev }
        if (color) next[turnId] = color
        else delete next[turnId]
        try {
          localStorage.setItem(storageKey, JSON.stringify(next))
        } catch {
          /* 存储满/被禁用时标记只在本次会话内存活，不阻断操作 */
        }
        return next
      })
    },
    [storageKey]
  )

  // 滚动联动：视口顶部往下 1/3 处命中的轮次算「当前」，
  // 比「最近一个越过顶部的轮次」更符合人眼关注的区域
  const syncActive = useCallback(() => {
    const container = containerRef.current
    if (!container) return
    const scrollTop = container.scrollTop, viewportHeight = container.clientHeight, scrollHeight = container.scrollHeight
    const probe = scrollTop + viewportHeight / 3
    const containerTop = container.getBoundingClientRect().top
    // Only the outer turn wrappers are navigation anchors. MessageItem also puts
    // data-turn-id on each article; using querySelectorAll('[data-turn-id]') lets
    // those nested nodes overwrite the real turn id, so no dot can become active.
    const anchors = Array.from(container.querySelectorAll<HTMLElement>(turnSelector))
      .filter((node) => Boolean(node.dataset.turnId))
    const anchorTop = (node: HTMLElement): number => node.getBoundingClientRect().top - containerTop + scrollTop
    // A deliberate jump must not be replaced by the viewport's reading probe:
    // several short turns may fit below it, or share the same clamped scroll
    // position near the end. Retain that cursor until the reading position moves.
    const requested = selection.current
    if (requested) {
      const turn = currentTurns.current.find(turn => turn.message.id === requested.messageId)
      const anchor = turn && anchors.find(anchor => anchor.dataset.turnId === turn.id)
      if (turn && !anchor) return // Work mounts older history asynchronously.
      if (anchor) {
        const maximum = Math.max(0, scrollHeight - viewportHeight)
        const target = requested.edge === 'top' ? 0
          : Math.max(0, Math.min(maximum, anchorTop(anchor) - 8))
        if (Math.abs(scrollTop - target) <= 2) { requested.positioned = true; return }
        // A restored anchor can exist before Work has fetched its full body.
        // The host owns that asynchronous jump; an old window is not a scroll away.
        if (!requested.positioned) return
      }
      selection.current = null
      setSelectedMessageId(null)
    }
    // A short final reply can start below the viewport probe even at the true
    // bottom. Only select the global last turn when its anchor is mounted;
    // the bottom of an older Work history window is not the conversation end.
    const atEnd = scrollHeight > viewportHeight + 2 && scrollHeight - viewportHeight - scrollTop <= 2 &&
      anchors.at(-1)?.dataset.turnId === lastTurnId
    // Preserve fresh positions after disclosures and streamed text change height;
    // caching top offsets would make navigation stale. Only the search probes
    // need geometry, not all 1,000 mounted turns on every scrolling frame.
    const index = atEnd ? -1 : resolveOrderedNavIndex(anchors.length, probe, index => anchorTop(anchors[index]))
    setScrollActiveId(atEnd && lastTurnId ? lastTurnId : anchors[index]?.dataset.turnId ?? null)
  }, [containerRef, turnSelector, lastTurnId])

  // 监听器只绑一次（turns 每次消息变化都是新数组，放进依赖会让 scroll 监听反复重绑）
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let raf = 0
    const onScroll = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(syncActive)
    }
    const inspect = (): void => {
      selection.current = null
      setSelectedMessageId(null)
      onScroll()
    }
    const onWheel = (event: WheelEvent): void => {
      if (!event.deltaY || event.defaultPrevented || event.ctrlKey || event.metaKey || horizontalWheelTarget(event)) return
      // Scrolling a code block or a nested transcript does not move the reading
      // position. If scroll chaining reaches the outer pane, syncActive handles it.
      for (let node = event.target instanceof Element ? event.target : null; node && node !== container; node = node.parentElement) {
        if (node.scrollHeight > node.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return
      }
      inspect()
    }
    const onPointerDown = (event: PointerEvent): void => { if (event.target === container) inspect() }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) inspect()
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    container.addEventListener('wheel', onWheel, { passive: true })
    container.addEventListener('touchmove', inspect, { passive: true })
    container.addEventListener('pointerdown', onPointerDown)
    container.addEventListener('keydown', onKeyDown)
    syncActive()
    return () => {
      cancelAnimationFrame(raf)
      container.removeEventListener('scroll', onScroll)
      container.removeEventListener('wheel', onWheel)
      container.removeEventListener('touchmove', inspect)
      container.removeEventListener('pointerdown', onPointerDown)
      container.removeEventListener('keydown', onKeyDown)
    }
  }, [containerRef, syncActive])

  // 轮次增减后（消息流变了，offsetTop 随之变化）重算一次当前高亮
  useEffect(() => {
    syncActive()
  }, [syncActive, turns, navigationKey])

  const jumpTo = useCallback(
    (turn: NavTurn) => {
      if (onNavigate) {
        selection.current = { messageId: turn.message.id, positioned: false }
        setSelectedMessageId(turn.message.id)
        onNavigate(turn)
        return
      }
      const container = containerRef.current
      if (!container) return
      const el = Array.from(container.querySelectorAll<HTMLElement>(turnSelector))
        .find((node) => node.dataset.turnId === turn.id)
      if (!el) return
      selection.current = { messageId: turn.message.id, positioned: true }
      setSelectedMessageId(turn.message.id)
      const top = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      container.scrollTop = Math.max(0, top - 8)
    },
    [containerRef, onNavigate, turnSelector]
  )

  const scrollToTop = useCallback(() => {
    const first = currentTurns.current[0]
    selection.current = first ? { messageId: first.message.id, edge: 'top', positioned: !onTop } : null
    setSelectedMessageId(first?.message.id ?? null)
    if (onTop) { onTop(); return }
    const container = containerRef.current
    if (container) container.scrollTop = 0
  }, [containerRef, onTop])

  const scrollToBottom = useCallback(() => {
    // Returning to the live tail must follow new turns, not pin the old last one.
    selection.current = null
    setSelectedMessageId(null)
    setScrollActiveId(currentTurns.current.at(-1)?.id ?? null)
    if (onBottom) { onBottom(); return }
    const container = containerRef.current
    if (container) container.scrollTop = container.scrollHeight
  }, [containerRef, onBottom])

  const menuItems = useCallback(
    (turn: NavTurn): ContextMenuItem[] => {
      const marked = marks[turn.id]
      return [
        { id: 'copy', label: '复制', onSelect: () => onCopy(turn.message) },
        ...(onRetry ? [{
          id: 'retry',
          label: '重新发送',
          hint: '删除此后的对话并重发',
          separatorBefore: true,
          disabled,
          onSelect: () => onRetry(turn.message)
        }] : []),
        ...(onRevert ? [{
          id: 'revert',
          label: '回退到此处',
          hint: '撤销后续修改并回填原文',
          separatorBefore: !onRetry,
          disabled,
          onSelect: () => onRevert(turn.message)
        }] : []),
        {
          id: 'mark',
          label: marked ? '更改标记' : '添加标记',
          separatorBefore: true,
          submenuLayout: 'swatches',
          onSelect: () => {},
          children: [
            {
              id: 'mark-clear',
              label: '清除标记',
              icon: <Icon name="close" size={12} />,
              disabled: !marked,
              onSelect: () => setMark(turn.id, null)
            },
            ...MARK_COLORS.map(({ color, name }) => ({
              id: `mark-${color}`,
              label: marked === color ? `${name}（当前）` : name,
              swatch: color,
              checked: marked === color,
              onSelect: () => setMark(turn.id, color)
            }))
          ]
        },
        ...(onDelete ? [{
          id: 'delete',
          label: '删除本轮',
          danger: true,
          separatorBefore: true,
          disabled,
          onSelect: () => onDelete(turn.message)
        }] : [])
      ]
    },
    [marks, disabled, onCopy, onRetry, onRevert, onDelete, setMark]
  )

  const openMenu = useCallback((turn: NavTurn, event: React.MouseEvent) => {
    event.preventDefault()
    menuOpen.current = true
    setMenu({ turn, x: event.clientX, y: event.clientY })
  }, [])

  const cancelClose = useCallback(() => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const showPreview = useCallback((turn: NavTurn, row: HTMLElement) => {
    const container = containerRef.current, nav = navRef.current
    if (!container || !nav) return
    const pane = container.getBoundingClientRect(), anchor = row.getBoundingClientRect(), rail = nav.getBoundingClientRect()
    const leftBound = Math.max(8, pane.left), rightBound = Math.min(innerWidth - 8, pane.right - 4)
    const width = Math.min(292, Math.max(1, rightBound - leftBound))
    const height = previewRef.current?.offsetHeight ?? 88
    const left = Math.max(leftBound, Math.min(anchor.right + 8, rightBound - width)) - rail.left
    const top = Math.max(Math.max(8, pane.top + 4), Math.min((anchor.top + anchor.bottom - height) / 2,
      Math.min(innerHeight - 8, pane.bottom - 4) - height)) - rail.top
    setPreview(previous => previous?.id === turn.id && previous.left === left && previous.top === top && previous.width === width
      ? previous : { id: turn.id, left, top, width })
  }, [containerRef])

  /** 上一条 / 下一条：以当前高亮轮次为基准步进；没有高亮时以滚动位置现算 */
  const stepTurn = useCallback(
    (direction: -1 | 1, withPreview = false) => {
      if (turns.length === 0) return
      const index = turns.findIndex((turn) => turn.id === activeId)
      const next = index === -1 ? (direction === 1 ? 0 : turns.length - 1) : index + direction
      const clamped = Math.max(0, Math.min(turns.length - 1, next))
      const target = turns[clamped]
      jumpTo(target)
      if (withPreview) {
        setFocusedIndex(clamped)
        const row = wavesRef.current?.querySelector<HTMLElement>(`[data-nav-index="${clamped}"]`)
        if (row) showPreview(target, row)
      }
    },
    [turns, activeId, jumpTo, showPreview]
  )

  // 在导航条上滚动鼠标滚轮时上下切换定位；使用非 passive 监听阻止事件穿透到消息流
  useEffect(() => {
    const nav = navRef.current
    if (!nav || !visible) return
    const onWheel = (event: WheelEvent): void => {
      if (!event.deltaY || event.ctrlKey || event.metaKey || horizontalWheelTarget(event)) return
      event.preventDefault()
      event.stopPropagation()
      const now = performance.now()
      const carry = wheelCarry.current
      if (now - carry.time > 180 || Math.sign(carry.delta) !== Math.sign(event.deltaY)) {
        carry.delta = 0
      }
      carry.time = now
      carry.delta += event.deltaY
      if (Math.abs(carry.delta) < 24) return
      const direction: -1 | 1 = carry.delta > 0 ? 1 : -1
      carry.delta = 0
      cancelClose()
      stepTurn(direction, true)
    }
    nav.addEventListener('wheel', onWheel, { passive: false })
    return () => nav.removeEventListener('wheel', onWheel)
  }, [visible, cancelClose, stepTurn])

  useLayoutEffect(() => {
    if (!preview) return
    const measure = (): void => {
      const turn = turns.find(turn => turn.id === preview.id)
      const row = Array.from(navRef.current?.querySelectorAll<HTMLElement>('.chat__nav-wave') ?? [])
        .find(row => row.dataset.turnId === preview.id)
      if (turn && row) showPreview(turn, row)
      else setPreview(null)
    }
    measure()
    const resize = new ResizeObserver(measure)
    if (containerRef.current) resize.observe(containerRef.current)
    window.addEventListener('resize', measure)
    return () => { resize.disconnect(); window.removeEventListener('resize', measure) }
  }, [preview?.id, turns, containerRef, showPreview])

  // Keyboard reading stays open until focus leaves; pointer reading folds away after a brief grace period.
  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      if (menuOpen.current || scrubbingRef.current || pointerInside.current || keyboardFocus.current && navRef.current?.contains(document.activeElement)) return
      setPreview(null)
    }, 160)
  }, [cancelClose])

  const syncWaves = useCallback(() => {
    const el = wavesRef.current
    if (!el) return
    const { scrollHeight, clientHeight, scrollTop } = el
    const overflow = scrollHeight - clientHeight > 1
    const top = overflow && scrollTop > 1
    const bottom = overflow && scrollTop + clientHeight < scrollHeight - 1
    const first = Math.max(0, Math.ceil((scrollTop - 1) / NAV_WAVE_HEIGHT))
    const end = Math.floor((scrollTop + clientHeight + 1) / NAV_WAVE_HEIGHT)
    setWaves(prev => prev.top === top && prev.bottom === bottom && prev.first === first && prev.end === end
      ? prev : { top, bottom, first, end })
  }, [])

  const onWavesScroll = useCallback(() => {
    syncWaves()
    if (!scrubbingRef.current && !keyboardFocus.current) setPreview(null)
  }, [syncWaves])

  const scrubToClientY = useCallback((clientY: number) => {
    const el = wavesRef.current
    const list = currentTurns.current
    if (!el || list.length === 0) return
    const index = resolveScrubNavIndex(clientY, el.getBoundingClientRect().top, el.scrollTop, NAV_WAVE_HEIGHT, list.length)
    const turn = list[index]
    if (!turn || turn.id === lastScrubbedId.current) return
    lastScrubbedId.current = turn.id
    jumpTo(turn)
    setFocusedIndex(index)
    const row = el.querySelector<HTMLElement>(`[data-nav-index="${index}"]`)
    if (row) showPreview(turn, row)
  }, [jumpTo, showPreview])

  const onWavesPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || menuOpen.current) return
    event.preventDefault()
    scrubCleanup.current?.()
    scrubbingRef.current = true
    setScrubbing(true)
    lastScrubbedId.current = null
    cancelClose()
    scrubToClientY(event.clientY)

    const onPointerMove = (moveEvent: PointerEvent): void => {
      if (!scrubbingRef.current) return
      scrubToClientY(moveEvent.clientY)
    }
    const stopScrub = (): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', stopScrub)
      window.removeEventListener('pointercancel', stopScrub)
      window.removeEventListener('blur', stopScrub)
      scrubCleanup.current = null
      if (!scrubbingRef.current) return
      scrubbingRef.current = false
      setScrubbing(false)
      lastScrubbedId.current = null
      if (!pointerInside.current) scheduleClose()
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', stopScrub)
    window.addEventListener('pointercancel', stopScrub)
    window.addEventListener('blur', stopScrub)
    scrubCleanup.current = stopScrub
  }, [cancelClose, scheduleClose, scrubToClientY])

  const focusTurn = useCallback((index: number) => {
    const next = Math.max(0, Math.min(turns.length - 1, index))
    // Home/End can target an unmounted row. Move the logical window first.
    revealNavRow(wavesRef.current, next)
    syncWaves()
    setFocusedIndex(next)
    cancelAnimationFrame(focusFrame.current)
    focusFrame.current = requestAnimationFrame(() => {
      const row = wavesRef.current?.querySelector<HTMLButtonElement>(`[data-nav-index="${next}"]`)
      row?.focus({ preventScroll: true })
    })
  }, [turns.length, syncWaves])

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    keyboardFocus.current = true
    if (event.key === 'Escape') {
      if (menuOpen.current) return
      event.preventDefault(); event.stopPropagation()
      setPreview(null)
      return
    }
    const target = event.target instanceof Element ? event.target : null
    const row = target?.closest<HTMLElement>('[data-nav-index]')
    if (!row) return
    const index = Number(row.dataset.navIndex)
    if (event.key === 'Home' || event.key === 'End' || ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault()
      focusTurn(event.key === 'Home' ? 0 : event.key === 'End' ? turns.length - 1
        : index + (event.key === 'ArrowDown' ? 1 : -1))
    } else if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) {
      event.preventDefault()
      const rect = row.getBoundingClientRect()
      menuOpen.current = true
      setMenu({ turn: turns[index], x: rect.left + 16, y: rect.bottom })
    }
  }

  // 短横线容器滚动、窗口缩放或轮次变化时更新顶部/底部渐变遮罩，同时保证当前高亮行滚入可见区
  useLayoutEffect(() => {
    const el = wavesRef.current
    if (!el) return
    syncWaves()
    const resize = new ResizeObserver(syncWaves)
    resize.observe(el)
    return () => resize.disconnect()
  }, [turns.length, syncWaves])

  useLayoutEffect(() => {
    revealNavRow(wavesRef.current, activeIndex)
    syncWaves()
  }, [activeIndex, activeId, syncWaves])

  useEffect(() => {
    selection.current = null
    setSelectedMessageId(null)
    syncActive()
  }, [sessionId])

  useEffect(() => {
    scrubCleanup.current?.()
    cancelClose()
    cancelAnimationFrame(focusFrame.current)
    setPreview(null)
    setFocusedIndex(0)
    pointerInside.current = false
    keyboardFocus.current = false
    menuOpen.current = false
    setMenu(null)
  }, [sessionId, visible, cancelClose])

  useEffect(() => () => {
    scrubCleanup.current?.()
    cancelClose()
    cancelAnimationFrame(focusFrame.current)
  }, [cancelClose])

  if (!visible) return null

  return (
    <nav
      ref={navRef}
      className={`chat__nav chat__nav--adaptive chat__nav--waves${scrubbing ? ' is-scrubbing' : ''}${className ? ` ${className}` : ''}`}
      aria-label="消息导航"
      data-variant="waves"
      onMouseEnter={() => { pointerInside.current = true; keyboardFocus.current = false; cancelClose() }}
      onMouseLeave={() => { pointerInside.current = false; scheduleClose() }}
      onPointerDown={() => { keyboardFocus.current = false }}
      onFocusCapture={() => { if (!pointerInside.current) keyboardFocus.current = true }}
      onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) scheduleClose() }}
      onKeyDown={onKeyDown}
    >
      <button type="button" className="chat__nav-btn chat__nav-edge" title="回到顶部" aria-label="回到顶部" onMouseEnter={() => setPreview(null)} onClick={scrollToTop}>
        <Icon name="chevron-double-up" size={16} />
      </button>
      <button type="button" className="chat__nav-btn chat__nav-step" title="上一条" aria-label="上一条"
        disabled={activeIndex === 0} onMouseEnter={() => setPreview(null)} onClick={() => stepTurn(-1)}>
        <Icon name="chevron-up" size={16} />
      </button>
      <div className={`chat__nav-waves-wrap${waves.top ? ' has-fade-top' : ''}${waves.bottom ? ' has-fade-bottom' : ''}`}>
        <div className="chat__nav-waves" ref={wavesRef} data-nav-count={turns.length} onScroll={onWavesScroll} onPointerDown={onWavesPointerDown}>
          {range.before > 0 && <div aria-hidden="true" style={{ flex: '0 0 ' + range.before + 'px' }} />}
          {turns.slice(range.start, range.end).map((turn, offset) => {
            const index = range.start + offset
            return <MessageNavWave key={turn.id} turn={turn} index={index}
              active={turn.id === activeId} previewing={turn.id === preview?.id}
              near={Math.abs(index - (previewIndex >= 0 ? previewIndex : activeIndex)) === 1}
              tabIndex={index === tabStop ? 0 : -1}
              previewId={previewId} mark={marks[turn.id]}
              onFocusIndex={setFocusedIndex} onPreview={showPreview} onClearPreview={clearPreview}
              onJump={jumpTo} onMenu={openMenu} />
          })}
          {range.after > 0 && <div aria-hidden="true" style={{ flex: '0 0 ' + range.after + 'px' }} />}
        </div>
      </div>
      <button type="button" className="chat__nav-btn chat__nav-step" title="下一条" aria-label="下一条"
        disabled={activeIndex === turns.length - 1} onMouseEnter={() => setPreview(null)} onClick={() => stepTurn(1)}>
        <Icon name="chevron-down" size={16} />
      </button>
      <button type="button" className="chat__nav-btn chat__nav-edge" title="回到底部" aria-label="回到底部" onMouseEnter={() => setPreview(null)} onClick={scrollToBottom}>
        <Icon name="chevron-double-down" size={16} />
      </button>
      {preview && turns[previewIndex] ? <div ref={previewRef} id={previewId} role="tooltip" className="chat__nav-preview"
        style={{ left: preview.left, top: preview.top, width: preview.width }}>
        <small>第 {previewIndex + 1} 条</small><span>{turns[previewIndex].preview}</span>
      </div> : null}

      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.turn)} onClose={() => {
          menuOpen.current = false; setMenu(null)
          if (!pointerInside.current) scheduleClose()
        }} />
      ) : null}
    </nav>
  )
}

/** Scrolling only moves the active/preview cursor. Memoize each wave row so long
 * conversations (100+ turns) do not re-render every button on scroll or hover. */
const MessageNavWave = memo(function MessageNavWave({
  turn, index, active, previewing, near, tabIndex, previewId, mark,
  onFocusIndex, onPreview, onClearPreview, onJump, onMenu
}: {
  turn: NavTurn
  index: number
  active: boolean
  previewing: boolean
  near: boolean
  tabIndex: number
  previewId: string
  mark?: string
  onFocusIndex: (index: number) => void
  onPreview: (turn: NavTurn, row: HTMLElement) => void
  onClearPreview: () => void
  onJump: (turn: NavTurn) => void
  onMenu: (turn: NavTurn, event: React.MouseEvent<HTMLButtonElement>) => void
}): JSX.Element {
  return <button type="button"
    className={`chat__nav-wave${active ? ' is-active' : ''}${previewing ? ' is-preview' : ''}${near ? ' is-near' : ''}`}
    data-nav-index={index} data-turn-id={turn.id}
    tabIndex={tabIndex}
    aria-label={`跳转到：${turn.preview}`} aria-current={active ? 'true' : undefined}
    aria-describedby={previewing ? previewId : undefined}
    onMouseEnter={event => onPreview(turn, event.currentTarget)}
    onFocus={event => { onFocusIndex(index); onPreview(turn, event.currentTarget) }}
    onBlur={onClearPreview}
    // Pointer activation already navigates on pointerdown, including when a drag cancels the click.
    onClick={event => { if (event.detail === 0) onJump(turn) }} onContextMenu={event => onMenu(turn, event)}>
    <span className="chat__nav-wave-line" aria-hidden="true" style={mark ? { background: mark } : undefined} />
  </button>
})

/** Only the preview list should scroll; scrollIntoView also moves pane ancestors. */
function revealNavRow(list: HTMLElement | null, index: number): void {
  if (!list || index < 0) return
  const top = index * NAV_WAVE_HEIGHT
  if (top < list.scrollTop) list.scrollTop = top
  else if (top + NAV_WAVE_HEIGHT > list.scrollTop + list.clientHeight)
    list.scrollTop = top + NAV_WAVE_HEIGHT - list.clientHeight
}

function readMarks(key: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}
