import { useState, type HTMLAttributes, type JSX, type ReactNode } from 'react'
import { ErrorText } from './ErrorText'
import { Icon, type IconName } from './icons'
import {
  isNoticeDismissed,
  reconcileDismissedNotice,
  type DismissedNoticeEntry
} from './dismissed-value'
import './inline-notice.css'

export function DismissButton({
  onDismiss,
  label = '关闭提示',
  disabled = false,
  size = 13,
  className = ''
}: {
  onDismiss: () => void
  label?: string
  disabled?: boolean
  size?: number
  className?: string
}): JSX.Element {
  return (
    <button
      type="button"
      className={['ui-notice-close', className].filter(Boolean).join(' ')}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation()
        onDismiss()
      }}
    >
      <Icon name="close" size={size} />
    </button>
  )
}

export interface InlineNoticeProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode
  tone?: 'info' | 'success' | 'error'
  icon?: IconName
  actions?: ReactNode
  onDismiss?: () => void
  dismissLabel?: string
  dismissDisabled?: boolean
}

/**
 * Thin shared inline banner primitive. Preserves caller-specific surface classes
 * when provided (e.g. `.resource-feedback`, `.account-message`, `.notice`),
 * while unifying flex alignment, overflow wrapping and the trailing close action.
 */
export function InlineNotice({
  children,
  tone,
  icon,
  actions,
  onDismiss,
  dismissLabel = '关闭提示',
  dismissDisabled = false,
  className = '',
  role,
  ...props
}: InlineNoticeProps): JSX.Element {
  const defaultSurface =
    className.trim().length > 0
      ? ''
      : tone === 'error'
        ? 'notice notice--error'
        : tone === 'success'
          ? 'notice notice--ok'
          : 'notice'
  const resolvedRole = role ?? (tone === 'error' ? 'alert' : 'status')
  const classes = [defaultSurface, className, 'ui-inline-notice'].filter(Boolean).join(' ')
  return (
    <div className={classes} role={resolvedRole} {...props}>
      {icon ? <Icon name={icon} size={14} /> : null}
      <div className="ui-inline-notice__body">{(tone === 'error' || resolvedRole === 'alert') && typeof children === 'string'
        ? <ErrorText message={children} /> : children}</div>
      {actions ? <div className="ui-inline-notice__actions">{actions}</div> : null}
      {onDismiss ? (
        <DismissButton
          onDismiss={onDismiss}
          label={dismissLabel}
          disabled={dismissDisabled}
        />
      ) : null}
    </div>
  )
}

/**
 * Dismisses a store-owned or derived notice value locally until the value
 * clears, changes, or the scope switches.
 */
export function useDismissedValue<T>(
  value: T | null | undefined,
  scope: string | number | null = null
): {
  visible: boolean
  value: T | null
  dismiss: () => void
  reset: () => void
} {
  const [dismissed, setDismissed] = useState<DismissedNoticeEntry<T> | null>(null)
  const reconciled = reconcileDismissedNotice(dismissed, value, scope)
  if (reconciled !== dismissed) setDismissed(reconciled)
  const hidden = isNoticeDismissed(reconciled, value, scope)
  const visible = value !== null && value !== undefined && value !== '' && !hidden
  return {
    visible,
    value: visible ? (value as T) : null,
    dismiss: () => {
      if (value !== null && value !== undefined && value !== '') {
        setDismissed({ scope, value })
      }
    },
    reset: () => setDismissed(null)
  }
}
