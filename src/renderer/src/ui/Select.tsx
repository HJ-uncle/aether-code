import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import { Icon, type IconName } from './icons'
import { Popover, type PopoverAlign, type PopoverPlacement } from './Popover'
import { useHoverDetail } from './useHoverDetail'

export interface SelectOption {
  value: string
  label: string
  /** Optional identity icon; text-only choices keep their compact alignment. */
  icon?: IconName
  /** 次要说明，帮助区分相近选项。 */
  description?: string
  accessibleLabel?: string
  /** Consecutive choices may share a visible, non-selectable menu heading. */
  group?: string
  /** Secondary hint rendered beside the group heading. */
  groupHint?: string
  /** Explicit selection indicator for independent secondary groups (e.g. media delegates). */
  selected?: boolean
  /** Marks independent secondary options so they do not claim the primary trigger or aria-current. */
  secondary?: boolean
  /** Optional non-selectable status row (skipped by keyboard navigation). */
  disabled?: boolean
  /** Optional status tone for stale/invalid entries or elevated-risk choices. */
  tone?: 'danger' | 'warning'
  /** Custom selection handler that bypasses primary onChange. */
  onSelect?: () => void
  /** Rich metadata stays beside the menu instead of crowding every option. */
  detail?: ReactNode
  detailLabel?: string
}

interface DetailOptionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  detail: ReactNode
  detailLabel: string
  detailEnabled: boolean
}

function DetailOption({ detail, detailLabel, detailEnabled, onFocus, children, ...props }: DetailOptionProps): JSX.Element {
  const { triggerProps, tooltip } = useHoverDetail<HTMLButtonElement>({
    enabled: detailEnabled,
    content: detail,
    label: detailLabel,
    placement: 'side',
    sideAnchor: '.select__panel'
  })
  return <>
    <button {...props} {...triggerProps} onFocus={event => { triggerProps.onFocus?.(event); onFocus?.(event) }}>
      {children}
    </button>
    {tooltip}
  </>
}

function OptionButton({ detail, detailLabel, detailEnabled, ...props }: DetailOptionProps): JSX.Element {
  return detail == null ? <button {...props} />
    : <DetailOption {...props} detail={detail} detailLabel={detailLabel} detailEnabled={detailEnabled} />
}

function revealWithin(item: HTMLElement, scroller: HTMLElement): void {
  const row = item.getBoundingClientRect()
  const top = scroller.getBoundingClientRect().top + scroller.clientTop
  const bottom = top + scroller.clientHeight
  if (row.top < top) scroller.scrollTop += row.top - top
  else if (row.bottom > bottom) scroller.scrollTop += row.bottom - bottom
}

export interface SelectAction {
  id: string
  label: string
  icon?: IconName
  onSelect: () => void
}

interface SelectProps {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  /** 触发区悬浮提示 */
  title?: string
  /** 无障碍名称；默认复用 title。 */
  ariaLabel?: string
  /** 浮层展开方向，默认向下 */
  placement?: PopoverPlacement
  align?: PopoverAlign
  /** 浮层宽度 */
  width?: number
  /** 触发区附加类名 */
  className?: string
  /** 仅附加到 portal 菜单面板的类名；用于嵌套在模态框中的选择器。 */
  panelClassName?: string
  /** Actions share the menu's keyboard navigation without masquerading as values. */
  actions?: SelectAction[]
  presentation?: 'default' | 'picker'
  /** Selection labels can be verbose in the menu while the trigger stays compact. */
  triggerLabel?: string
  triggerIcon?: IconName
  /** Optional short label for compact toolbars; the menu keeps full option names. */
  compactTriggerLabel?: string
  hint?: string
  onOpenChange?: (open: boolean) => void
  /** Hover previews share the menu anchor, but never replace the trigger's click action. */
  hoverPanel?: { label: string; content: ReactNode; width: number }
  /** Optional form semantics for callers that need a stable DOM id/error link. */
  id?: string
  ariaDescribedBy?: string
  ariaInvalid?: boolean
}

/**
 * 通用下拉选择
 *
 * 替代原生 `<select>`：原生控件的下拉由系统绘制，字体/圆角/配色都跟应用
 * 整体割裂（尤其深色下会露出系统白底列表），且无法带选项说明文字。
 * 这里统一走 Popover 面板，与模型选择器、思考模式选择器同一形制。
 */
export function Select({
  value,
  options,
  onChange,
  disabled = false,
  title,
  ariaLabel,
  placement = 'down',
  align = 'start',
  width,
  className,
  panelClassName,
  actions = [],
  presentation = 'default',
  triggerLabel,
  triggerIcon,
  compactTriggerLabel,
  hint,
  onOpenChange,
  hoverPanel,
  id,
  ariaDescribedBy,
  ariaInvalid
}: SelectProps): JSX.Element {
  const current = options.find((option) => !option.secondary && option.value === value)
  const picker = presentation === 'picker'
  const [keyboardNavigation, setKeyboardNavigation] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const optionsRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  /** 键盘导航：下拉打开时 ↑↓ 移动高亮、Enter 选中（模式同 GitPickDialog） */
  const [activeIndex, setActiveIndex] = useState(-1)
  /** Popover 经 onOpenChange 透出的开合态，供打开时同步高亮项 */
  const [open, setOpen] = useState(false)
  const hoverTimer = useRef<number | undefined>(undefined)
  const [preview, setPreview] = useState<'closed' | 'open' | 'leaving'>('closed')
  const previewPanel = !open && preview !== 'closed' ? hoverPanel : undefined
  const cancelHover = useCallback(() => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
  }, [])
  const canPreview = Boolean(hoverPanel) && !disabled && !open
  const scheduleHover = useCallback(() => {
    cancelHover()
    hoverTimer.current = window.setTimeout(() => setPreview('open'), 75)
  }, [cancelHover])
  const wasDisabled = useRef(disabled)
  useLayoutEffect(() => {
    if (!canPreview) setPreview('closed')
    // The pointer may already be over the picker when its models finish loading.
    else if (wasDisabled.current && triggerRef.current?.matches(':hover')) scheduleHover()
    wasDisabled.current = disabled
    return cancelHover
  }, [canPreview, disabled, cancelHover, scheduleHover])
  const leaveHover = (): void => {
    cancelHover()
    if (preview === 'open') hoverTimer.current = window.setTimeout(() => setPreview('leaving'), 160)
  }
  const itemCount = options.length + actions.length
  const isItemDisabled = (index: number): boolean => index < options.length && Boolean(options[index]?.disabled)
  const findEnabledIndex = (start: number, step: 1 | -1): number => {
    for (let index = start; index >= 0 && index < itemCount; index += step) {
      if (!isItemDisabled(index)) return index
    }
    return -1
  }
  const hasOptionIcons = options.some(option => option.icon)
  const changeOpen = useCallback(
    (next: boolean): void => {
      cancelHover()
      setPreview('closed')
      setOpen(next)
      if (!next) setKeyboardNavigation(false)
      onOpenChange?.(next)
    },
    [onOpenChange, cancelHover]
  )

  // 打开时高亮当前选中项；关闭后复位，下次打开重新定位。
  // 用 React 官方「渲染时调整 state」模式（同 Popover 的 prevOpen），
  // 避免在 effect 里同步 setState 触发级联渲染（react-hooks/set-state-in-effect）
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      const selected = options.findIndex((option) => !option.secondary && !option.disabled && option.value === value)
      const fallback = findEnabledIndex(0, 1)
      setActiveIndex(selected >= 0 ? selected : fallback >= 0 ? fallback : 0)
    } else {
      setActiveIndex(-1)
    }
  }

  // 焦点跟随键盘活动项，读屏才能读出正在选择的内容。仅开合或活动项变化时
  // 同步，避免浮层重定位、流式更新时把用户已移到其他控件的焦点抢回来。
  useLayoutEffect(() => {
    if (!open || disabled) return
    const item = menuRef.current?.querySelector<HTMLButtonElement>(
      `[data-select-index="${activeIndex}"]`
    )
    if (!item) return
    let frame = 0
    const focusItem = (): void => {
      if (!item.isConnected) return
      const active = document.activeElement
      // 等待定位期间，用户可能已转到模式切换等其他控件，此时不再追焦。
      if (active !== triggerRef.current && !menuRef.current?.contains(active)) return
      // Popover 首帧先隐藏测量，定位提交后再 focus，否则浏览器会忽略请求。
      if (getComputedStyle(item).visibility === 'hidden' || !item.getClientRects().length) {
        frame = requestAnimationFrame(focusItem)
        return
      }
      if (picker) {
        const list = optionsRef.current
        const menu = menuRef.current
        if (list?.contains(item)) revealWithin(item, list)
        if (menu && menu.scrollHeight > menu.clientHeight) revealWithin(item, menu)
      } else {
        item.scrollIntoView({ block: 'nearest' })
      }
      item.focus({ preventScroll: true })
    }
    focusItem()
    return () => cancelAnimationFrame(frame)
  }, [open, activeIndex, disabled, itemCount, picker])

  const closeAndFocus = (): void => {
    changeOpen(false)
    triggerRef.current?.focus({ preventScroll: true })
  }

  const choose = (option: SelectOption): void => {
    if (option.disabled) return
    if (option.onSelect) option.onSelect()
    else onChange(option.value)
    closeAndFocus()
  }

  const chooseAction = (action: SelectAction): void => {
    closeAndFocus()
    action.onSelect()
  }

  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.nativeEvent.isComposing || disabled) return
    if (open && event.key === 'Escape') {
      event.preventDefault()
      // 嵌套在设置浮层内时，Esc 只关闭当前选择列表。
      event.stopPropagation()
      closeAndFocus()
      return
    }
    if (open && event.key === 'Tab') {
      // portal 在 body 尾部，先回到触发区才能按原页面顺序继续 Tab。
      closeAndFocus()
      return
    }
    if (itemCount === 0) return
    if (picker && (
      event.key === 'ArrowDown' || event.key === 'ArrowUp' ||
      event.key === 'Enter' || event.key === ' ' || (open && (event.key === 'Home' || event.key === 'End'))
    )) setKeyboardNavigation(true)
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        changeOpen(true)
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((i) => {
        const next = findEnabledIndex(i < 0 ? 0 : i + 1, 1)
        return next >= 0 ? next : i
      })
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((i) => {
        const next = findEnabledIndex(i < 0 ? itemCount - 1 : i - 1, -1)
        return next >= 0 ? next : i
      })
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const next = event.key === 'Home' ? findEnabledIndex(0, 1) : findEnabledIndex(itemCount - 1, -1)
      if (next >= 0) setActiveIndex(next)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const picked = options[activeIndex]
      if (picked) choose(picked)
      else {
        const action = actions[activeIndex - options.length]
        if (action) chooseAction(action)
      }
    }
  }

  const optionButton = (option: SelectOption, index: number): JSX.Element => {
    const isPrimarySelected = !option.secondary && option.value === value
    const isSecondarySelected = Boolean(option.secondary && option.selected)
    const isChecked = isPrimarySelected || isSecondarySelected
    return (
      <OptionButton
        key={option.value}
        detail={option.detail}
        detailLabel={option.detailLabel ?? `${option.label}详情`}
        detailEnabled={open && !disabled && !option.disabled}
        type="button"
        role="menuitem"
        disabled={option.disabled}
        aria-label={option.accessibleLabel}
        aria-current={isPrimarySelected ? 'true' : undefined}
        data-media-selected={isSecondarySelected ? 'true' : undefined}
        data-select-index={index}
        tabIndex={!option.disabled && index === activeIndex ? 0 : -1}
        className={`select__item${isPrimarySelected ? ' is-active' : ''}${isSecondarySelected ? ' is-secondary-active' : ''}${option.disabled ? ' is-disabled' : ''}${option.tone ? ` is-${option.tone}` : ''}${index === activeIndex ? ' is-highlight' : ''}`}
        onFocus={() => { if (!option.disabled) setActiveIndex(index) }}
        onClick={() => choose(option)}
      >
        {hasOptionIcons ? <span className="select__item-icon" aria-hidden="true">{option.icon ? <Icon name={option.icon} size={16} /> : null}</span> : null}
        <span className="select__item-copy">
          <span className="select__item-head">{option.label}</span>
          {option.description ? <small className="select__item-desc">{option.description}</small> : null}
        </span>
        <span className="select__check-slot" aria-hidden="true">{isChecked ? <Icon name="check" size={picker ? 14 : 16} className="select__check" /> : null}</span>
      </OptionButton>
    )
  }
  // Popover mounts children only while visible (including exit). Keep closed
  // selectors off the list-building path when their parent updates.
  const choices = (
    <SelectChoices options={options} hint={hint} renderOption={optionButton} />
  )

  return (
    <Popover
      className={`select${className ? ` ${className}` : ''}`}
      label={previewPanel?.label ?? title ?? '选择'}
      placement={placement}
      align={align}
      width={previewPanel?.width ?? width ?? 220}
      panelClassName={previewPanel ? undefined : panelClassName}
      restoreFocus={previewPanel ? false : undefined}
      flush
      fitHeight={picker}
      disabled={disabled}
      triggerTitle={disabled && title ? title : undefined}
      open={open || (canPreview && preview === 'open')}
      onOpenChange={next => {
        if (previewPanel && !next) {
          cancelHover()
          setPreview('leaving')
        } else changeOpen(next)
      }}
      trigger={() => (
        <button
          ref={triggerRef}
          type="button"
          className="select__trigger"
          id={id}
          disabled={disabled}
          title={disabled || canPreview || (hoverPanel && open) ? undefined : title}
          onPointerEnter={canPreview ? event => {
            cancelHover()
            if (event.pointerType === 'mouse' && !event.buttons && preview !== 'open') {
              scheduleHover()
            }
          } : undefined}
          onPointerLeave={canPreview ? leaveHover : undefined}
          onPointerDown={hoverPanel ? cancelHover : undefined}
          onClick={previewPanel ? event => {
            // A click switches the same popover to its menu instead of toggling it shut.
            event.stopPropagation()
            changeOpen(true)
          } : undefined}
          aria-label={ariaLabel ?? title}
          aria-haspopup="menu"
          aria-expanded={open && !disabled}
          aria-controls={open && !disabled ? menuId : undefined}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid || undefined}
          onKeyDown={onKeyDown}
        >
          {triggerIcon ? <Icon name={triggerIcon} size={15} className="select__trigger-icon" /> : null}
          <span className="select__value">{triggerLabel ?? current?.label ?? value}</span>
          {compactTriggerLabel ? <span className="select__compact-value" aria-hidden="true">{compactTriggerLabel}</span> : null}
          <Icon name={picker ? 'chevrons-up-down' : 'chevron'} size={16} className="select__caret" />
        </button>
      )}
    >
      {previewPanel ? (
        <div onPointerEnter={cancelHover} onPointerLeave={leaveHover}>
          {previewPanel.content}
        </div>
      ) : (
      <div
        ref={menuRef}
        id={menuId}
        className="select__panel"
        role="menu"
        aria-label={ariaLabel ?? title}
        data-keyboard-navigation={picker ? keyboardNavigation : undefined}
        onPointerMove={picker ? () => { if (keyboardNavigation) setKeyboardNavigation(false) } : undefined}
        onKeyDown={onKeyDown}
      >
        {picker ? <div ref={optionsRef} className="select__options">{choices}</div> : choices}
        {picker && actions.length && (hint || options.length) ? <div className="select__separator" role="separator" /> : null}
        {actions.length ? (() => {
          const hasActionIcons = actions.some(action => Boolean(action.icon))
          return (
          <div className="select__actions" role="group" aria-label="更多操作">
            {actions.map((action, index) => {
              const itemIndex = options.length + index
              return (
                <button
                  key={action.id}
                  type="button"
                  role="menuitem"
                  data-select-index={itemIndex}
                  data-select-action={action.id}
                  tabIndex={itemIndex === activeIndex ? 0 : -1}
                  className={`select__item select__action${itemIndex === activeIndex ? ' is-highlight' : ''}`}
                  onFocus={() => setActiveIndex(itemIndex)}
                  onClick={() => chooseAction(action)}
                >
                  {hasActionIcons ? <span className="select__item-icon" aria-hidden="true">{action.icon ? <Icon name={action.icon} size={15} /> : null}</span> : null}
                  <span>{action.label}</span>
                </button>
              )
            })}
          </div>
          )
        })() : null}
      </div>
      )}
    </Popover>
  )
}

function SelectChoices({ options, hint, renderOption }: {
  options: SelectProps['options']
  hint?: string
  renderOption: (option: SelectOption, index: number) => JSX.Element
}): JSX.Element {
  // Headings have no menu index; arrow keys and Home/End still target choices and actions.
  const optionGroups: Array<{ label?: string; hint?: string; start: number; choices: SelectOption[] }> = []
  for (const [index, option] of options.entries()) {
    const last = optionGroups.at(-1)
    if (last && last.label === option.group) last.choices.push(option)
    else optionGroups.push({ label: option.group, hint: option.groupHint, start: index, choices: [option] })
  }
  return <>
    {hint ? <div className="select__hint" role="status">{hint}</div> : null}
    {optionGroups.map(({ label, hint: groupHint, start, choices }) => {
      const rows = choices.map((option, offset) => renderOption(option, start + offset))
      return label ? <div key={start} role="group" aria-label={label} className="select__option-group">
        <div className="select__group-label" aria-hidden="true">
          <span>{label}</span>
          {groupHint ? <span className="select__group-hint">{groupHint}</span> : null}
        </div>
        {rows}
      </div> : rows
    })}
  </>
}
