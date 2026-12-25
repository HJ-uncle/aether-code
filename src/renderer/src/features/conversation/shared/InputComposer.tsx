import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type HTMLAttributes,
  type JSX,
  type ReactNode
} from 'react'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { MentionInput, type MentionInputHandle } from './MentionInput'
import './input-composer.css'

/** Modes own drafts and transport; this surface owns the common input geometry. */
export const InputComposer = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function InputComposer({ className, children, ...props }, ref) {
    return (
      <div
        {...props}
        ref={ref}
        className={`chat__surface input-composer ui-input-shell ui-input-shell--multiline${className ? ` ${className}` : ''}`}
      >
        {children}
      </div>
    )
  }
)

export const ComposerInput = forwardRef<
  MentionInputHandle,
  ComponentPropsWithoutRef<typeof MentionInput>
>(function ComposerInput({ className, ariaLabel = '消息', ...props }, ref) {
  return (
    <MentionInput
      {...props}
      ref={ref}
      ariaLabel={ariaLabel}
      className={`input-composer__input ui-input-field${className ? ` ${className}` : ''}`}
    />
  )
})

export function ComposerPolish({
  busy,
  disabled,
  onClick,
  title = 'AI 润色：让指令更清晰具体',
  className,
  hidden = false
}: {
  busy: boolean
  disabled: boolean
  onClick: () => void
  title?: string
  className?: string
  hidden?: boolean
}): JSX.Element {
  return (
    <button
      type="button"
      className={`chat__icon-btn chat__polish-btn${className ? ` ${className}` : ''}`}
      disabled={disabled || busy}
      aria-busy={busy}
      aria-hidden={hidden || undefined}
      tabIndex={hidden ? -1 : undefined}
      title={title}
      aria-label="AI 润色输入"
      onClick={onClick}
    >
      {busy ? <Spinner size={14} /> : <Icon name="sparkles" size={16} />}
    </button>
  )
}

export function ComposerToolbar({
  leading,
  trailing
}: {
  leading: ReactNode
  trailing: ReactNode
}): JSX.Element {
  return (
    <div className="chat__toolbar input-composer__toolbar">
      <div className="input-composer__leading">{leading}</div>
      <div className="chat__toolbar-spacer" />
      <div className="input-composer__trailing">{trailing}</div>
    </div>
  )
}

export function ComposerSend({
  loading = false,
  loadingLabel = '正在发送…',
  disabled,
  onClick,
  label = '发送',
  draftMode = false,
  className = ''
}: {
  loading?: boolean
  loadingLabel?: string
  disabled: boolean
  onClick: () => void
  label?: string
  draftMode?: boolean
  className?: string
}): JSX.Element {
  const action = loading ? loadingLabel : label
  return (
    <button
      type="button"
      data-composer-submit
      className={`chat__send${draftMode ? ' chat__send--draft' : ''}${className ? ` ${className}` : ''}`}
      disabled={disabled || loading}
      aria-label={action}
      aria-busy={loading}
      title={loading ? action : `${action}（Enter）`}
      onClick={() => { if (!disabled && !loading) onClick() }}
    >
      {loading ? <Spinner size={14} /> : <Icon name={draftMode ? 'archive' : 'send'} size={draftMode ? 15 : 16} />}
    </button>
  )
}

/** Cancellation stays separate from sending the next instruction, so pointer
 * and keyboard users never get opposing actions from the same send affordance. */
export function ComposerStop({ loading = false, disabled, onClick }: {
  loading?: boolean
  disabled: boolean
  onClick: () => void
}): JSX.Element {
  const action = loading ? '正在停止…' : '停止任务'
  return (
    <button
      type="button"
      className="chat__send input-composer__stop"
      disabled={disabled || loading}
      aria-label={action}
      aria-busy={loading}
      title={action}
      onClick={() => { if (!disabled && !loading) onClick() }}
    >
      {loading ? <Spinner size={14} /> : <Icon name="stop" size={14} />}
    </button>
  )
}

export function ComposerContinue({ disabled, loading = false, unconfirmed = false, onClick }: {
  disabled: boolean; loading?: boolean; unconfirmed?: boolean; onClick: () => void
}): JSX.Element {
  const action = loading ? '正在继续…' : unconfirmed ? '核对并继续' : '继续'
  return <button type="button" className="chat__send input-composer__continue" disabled={disabled || loading}
    aria-label={action} title={action} aria-busy={loading} onClick={onClick}>
    {loading ? <Spinner size={14} /> : <Icon name="play" size={15} />}
  </button>
}
