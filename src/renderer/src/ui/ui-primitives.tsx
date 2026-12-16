import type { ButtonHTMLAttributes, HTMLAttributes, JSX, ReactNode } from 'react'
import { Icon, type IconName } from './icons'

/**
 * Shared visual primitives for the renderer.
 *
 * These components deliberately contain no state or business behavior. They
 * only give repeated surfaces a single semantic hook so the visual language
 * can be tuned in one stylesheet without changing feature markup.
 */
export function GlassSurface({
  children,
  className = '',
  tone = 'card',
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  children: ReactNode
  tone?: 'card' | 'inset' | 'floating'
}): JSX.Element {
  const classes = ['ui-surface', `ui-surface--${tone}`, className].filter(Boolean).join(' ')
  return <div className={classes} {...props}>{children}</div>
}

export function SectionHeading({
  eyebrow,
  title,
  description,
  className = ''
}: {
  eyebrow?: string
  title: string
  description?: string
  className?: string
}): JSX.Element {
  return (
    <header className={['ui-section-heading', className].filter(Boolean).join(' ')}>
      {eyebrow ? <div className="ui-section-heading__eyebrow">{eyebrow}</div> : null}
      <h2 className="ui-section-heading__title">{title}</h2>
      {description ? <p className="ui-section-heading__description">{description}</p> : null}
    </header>
  )
}

/** Icon-only action with a stable accessible name and shared hit-area baseline. */
export function IconButton({
  icon,
  label,
  size = 16,
  className = '',
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'children'> & {
  icon: IconName
  label: string
  size?: number
  className?: string
}): JSX.Element {
  return (
    <button
      type="button"
      className={['ui-icon-button', className].filter(Boolean).join(' ')}
      aria-label={label}
      {...props}
    >
      <Icon name={icon} size={size} />
    </button>
  )
}

export type SpinnerVariant = 'grid' | 'pulse' | 'bars'

/**
 * Shared indeterminate progress indicator.
 * - `grid`: crisp 2x2 pixel matrix for compact actions and general loading
 * - `pulse`: quiet breathing dot for concurrent background lists (sidebar)
 * - `bars`: subtle three-bar live meter for primary streaming/run status
 */
export function Spinner({
  size = 14,
  variant = 'grid',
  className = ''
}: {
  size?: number
  variant?: SpinnerVariant
  className?: string
}): JSX.Element {
  const classes = ['ui-spinner', `ui-spinner--${variant}`, className].filter(Boolean).join(' ')
  return (
    <span className={classes} data-spinner-variant={variant} style={{ width: size, height: size }} aria-hidden="true">
      {variant === 'pulse' ? <i /> : variant === 'bars' ? (
        <><i /><i /><i /></>
      ) : (
        <><i /><i /><i /><i /></>
      )}
    </span>
  )
}
