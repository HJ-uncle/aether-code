/**
 * 全局 toast 宿主：挂 App 顶层，右下角堆叠。
 * 点击单条可立即关闭（错误类常含可读详情，不强迫用户等 5 秒）。
 */
import { useLayoutEffect, useState, type JSX } from 'react'
import { ErrorText } from './ErrorText'
import { localizedError } from '../core/errors/localized-error'
import { useToasts, dismissToast, setToastExpanded, type ToastItem } from '../core/toast'
import { Icon } from './icons'
import { useMotionPresence } from './MotionPresence'

const ICON_OF: Record<ToastItem['kind'], Parameters<typeof Icon>[0]['name']> = {
  success: 'check',
  error: 'close',
  warning: 'warning',
  info: 'info'
}

export function ToastHost(): JSX.Element | null {
  const toasts = useToasts()
  const [retained, setRetained] = useState(toasts)
  useLayoutEffect(() => {
    setRetained(previous => {
      const nextById = new Map(toasts.map(item => [item.id, item]))
      // Preserve existing slot order while exiting items fade out so surviving
      // toasts never swap positions or jump abruptly.
      const kept = previous.map(item => nextById.get(item.id) ?? item)
      const added = toasts.filter(item => !previous.some(existing => existing.id === item.id))
      return [...kept, ...added]
    })
  }, [toasts])
  if (retained.length === 0) return null
  return (
    <div className="toast-host" role="status" aria-live="polite">
      {retained.map((item) => <ToastRow key={item.id} item={item} show={toasts.some(current => current.id === item.id)}
        onExited={() => setRetained(previous => previous.filter(value => value.id !== item.id))} />)}
    </div>
  )
}

function ToastRow({ item, show, onExited }: { item: ToastItem; show: boolean; onExited: () => void }): JSX.Element | null {
  const motion = useMotionPresence(show, { exitMs: 160, onExited })
  if (!motion.present) return null
  const pulseAttr = item.pulse ? (item.pulse % 2 === 1 ? 'a' : 'b') : undefined
  const translated = (item.kind === 'error' || item.kind === 'warning') && localizedError(item.message).diagnostic
  if (item.action || translated) {
    const action = item.action
    return (
      <div
        {...motion.motionProps}
        data-motion-axis="x"
        data-toast-pulse={pulseAttr}
        className={`toast-host__item toast-host__item--${item.kind}`}
        onClick={() => dismissToast(item.id)}
      >
        <Icon name={ICON_OF[item.kind]} size={16} />
        <span className="toast-host__text">{translated ? <ErrorText message={item.message} onExpand={open => setToastExpanded(item.id, open)} /> : item.message}</span>
        {action && <button
          type="button"
          className="toast-host__action"
          onClick={(event) => {
            event.stopPropagation()
            dismissToast(item.id)
            action.onClick()
          }}
        >
          {action.label}
        </button>}
        {translated && <button className="toast-host__action" type="button" aria-label="关闭提示">×</button>}
      </div>
    )
  }
  return <button
          {...motion.motionProps}
          data-motion-axis="x"
          data-toast-pulse={pulseAttr}
          type="button"
          className={`toast-host__item toast-host__item--${item.kind}`}
          onClick={() => dismissToast(item.id)}
        >
          <Icon name={ICON_OF[item.kind]} size={16} />
          <span className="toast-host__text">{item.message}</span>
        </button>
}
