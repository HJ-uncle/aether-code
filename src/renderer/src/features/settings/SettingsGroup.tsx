import { useEffect, useRef, type JSX, type ReactNode } from 'react'
import { GlassSurface } from '@renderer/ui/ui-primitives'

/**
 * 设置页 UI 原语（macOS HIG 分组列表）
 *
 *  macOS「系统设置」的标准形制：一个分组 = 组标题（小号灰字，位于卡片上方）
 *  + 一张圆角卡片，卡片内是一行行「标签在左、控件在右」的分隔行。
 *  控件统一用开关（Toggle）与分段选择器（Segmented），替代原生 checkbox/radio。
 */

/** 一个分组：标题 + 圆角卡片容器 */
export function SettingsGroup({
  title,
  footer,
  children,
  className,
  ariaLabel
}: {
  title: ReactNode
  /** 组下方的灰字说明 */
  footer?: string
  children: ReactNode
  /** 供复杂设置页在保留统一卡片原语的同时附加页面语义类名 */
  className?: string
  ariaLabel?: string
}): JSX.Element {
  return (
    <section className={`sg${className ? ` ${className}` : ''}`} aria-label={ariaLabel}>
      <h3 className="sg__title">{title}</h3>
      <GlassSurface className="sg__card">{children}</GlassSurface>
      {footer ? <p className="sg__footer">{footer}</p> : null}
    </section>
  )
}

/** 分组内的一行：标签 + 描述在左，控件在右 */
export function SettingsRow({
  label,
  description,
  children,
  onClick,
  ariaLabel,
  testing
}: {
  label: ReactNode
  description?: ReactNode
  children?: ReactNode
  /** 整行可点（如配合 Toggle 使用时点行即切换） */
  onClick?: () => void
  ariaLabel?: string
  testing?: boolean
}): JSX.Element {
  const body = (
    <>
      <div className="sg__row-text">
        <span className="sg__row-label">{label}</span>
        {description ? <span className="sg__row-desc">{description}</span> : null}
      </div>
      {children ? <div className="sg__row-control">{children}</div> : null}
    </>
  )
  if (onClick) {
    return (
      <div
        className="sg__row sg__row--clickable"
        role="button"
        aria-label={ariaLabel}
        tabIndex={0}
        onClick={onClick}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onClick()
          }
        }}
      >
        {body}
      </div>
    )
  }
  return (
    <div className="sg__row" role={ariaLabel ? 'group' : undefined} aria-label={ariaLabel} data-testing={testing || undefined}>
      {body}
    </div>
  )
}

/** 分组内的静态内容行（kv 信息、自定义内容），无控件槽位 */
export function SettingsContent({
  children,
  className
}: {
  children: ReactNode
  className?: string
}): JSX.Element {
  return (
    <div className={`sg__row sg__row--content${className ? ` ${className}` : ''}`}>{children}</div>
  )
}

/**
 * Progressive disclosure for secondary settings details.
 *
 * Native details/summary gives keyboard and screen-reader users the same
 * interaction as a button while keeping low-priority diagnostics out of the
 * primary scan path.
 */
export function SettingsDisclosure({
  title,
  description,
  badge,
  children,
  defaultOpen = false,
  layout = 'compact',
  onOpenChange,
  className
}: {
  title: string
  description?: string
  badge?: ReactNode
  children: ReactNode
  defaultOpen?: boolean
  /** Use the regular settings row when a disclosure is a peer of ordinary settings. */
  layout?: 'compact' | 'row'
  onOpenChange?: (open: boolean) => void
  className?: string
}): JSX.Element {
  const detailsRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (detailsRef.current) detailsRef.current.open = defaultOpen
  }, [defaultOpen])

  return (
    <details
      ref={detailsRef}
      className={`sg__disclosure${className ? ` ${className}` : ''}`}
      onToggle={onOpenChange && (event => {
        if (event.target === event.currentTarget) onOpenChange(event.currentTarget.open)
      })}
    >
      <summary className={layout === 'row' ? 'sg__disclosure-summary sg__row' : 'sg__disclosure-summary'}>
        <span className={layout === 'row' ? 'sg__row-text' : 'sg__disclosure-copy'}>
          <span className={layout === 'row' ? 'sg__row-label' : 'sg__disclosure-title'}>{title}</span>
          {description ? <span className={layout === 'row' ? 'sg__row-desc' : 'sg__disclosure-description'}>{description}</span> : null}
        </span>
        <span className="sg__disclosure-end">
          {badge ? <span className="sg__disclosure-badge">{badge}</span> : null}
          <span className="sg__disclosure-chevron" aria-hidden="true" />
        </span>
      </summary>
      <div className="sg__disclosure-body">{children}</div>
    </details>
  )
}

/** A compact semantic status row used for summaries such as connection state. */
export function SettingsStatusRow({
  label,
  value,
  detail,
  tone = 'neutral'
}: {
  label: string
  value: ReactNode
  detail?: ReactNode
  tone?: 'neutral' | 'success' | 'warning' | 'danger'
}): JSX.Element {
  return (
    <div className={`sg__status-row is-${tone}`}>
      <span className="sg__status-label">{label}</span>
      <span className="sg__status-value">{value}</span>
      {detail ? <span className="sg__status-detail">{detail}</span> : null}
    </div>
  )
}

/** macOS 风格开关 */
export function Toggle({
  checked,
  onChange,
  disabled,
  label
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label?: string
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`toggle${checked ? ' is-on' : ''}`}
      onClick={(event) => {
        event.stopPropagation()
        onChange(!checked)
      }}
    >
      <span className="toggle__knob" />
    </button>
  )
}

/** macOS 风格分段选择器（2~4 个互斥选项） */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  disabled,
  ariaLabel
}: {
  options: { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  disabled?: boolean
  ariaLabel?: string
}): JSX.Element {
  return (
    <div className="segmented" role="radiogroup" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          disabled={disabled}
          className={`segmented__item${option.value === value ? ' is-active' : ''}`}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
