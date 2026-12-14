import { type JSX, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { Icon } from '@renderer/ui/icons'

function focusThumbnail(rail: HTMLDivElement, index: number): boolean {
  const button = rail.children.item(index)
  if (!(button instanceof HTMLButtonElement) || button.disabled) return false
  button.focus({ preventScroll: true })
  const outer = rail.getBoundingClientRect(), inner = button.getBoundingClientRect()
  const left = inner.left < outer.left ? inner.left - outer.left : Math.max(0, inner.right - outer.left - rail.clientWidth)
  const top = inner.top < outer.top ? inner.top - outer.top : Math.max(0, inner.bottom - outer.top - rail.clientHeight)
  rail.scrollBy(left, top)
  return true
}

export function DeliveryGallery({ count, selectedIndex, active, label, children, thumbnails, onSelect }: {
  count: number
  selectedIndex: number
  active: boolean
  label: string
  children: ReactNode
  thumbnails: ReactNode
  onSelect: (index: number) => void
}): JSX.Element {
  const batch = count > 1

  const move = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !active) return
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? Math.min(count - 1, selectedIndex + 1)
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? Math.max(0, selectedIndex - 1) : -1
    if (next < 0) return
    event.preventDefault()
    event.stopPropagation()
    if (focusThumbnail(event.currentTarget, next)) onSelect(next)
  }

  return <div className={`work-delivery-gallery${batch ? ' work-delivery-gallery--batch' : ''}`}>
    {children}
    {batch && <div className="work-delivery-gallery__rail" role="group" aria-label={label} onKeyDown={move}>
      {thumbnails}
    </div>}
  </div>
}

export function DeliveryStage({ children }: { children: ReactNode }): JSX.Element {
  return <div className="work-delivery-gallery__stage">{children}</div>
}

export function DeliveryThumbnail({ buttonRef, index, label, name, selected, disabled, onSelect, children }: {
  buttonRef?: Ref<HTMLButtonElement>
  index: number
  label: string
  name: string
  selected: boolean
  disabled?: boolean
  onSelect: () => void
  children: ReactNode
}): JSX.Element {
  return <button ref={buttonRef} type="button" className="work-delivery-gallery__thumb" aria-pressed={selected}
    aria-label={label} title={name} tabIndex={selected ? 0 : -1} disabled={disabled} onClick={onSelect}>
    {children}
    <small aria-hidden="true">{index}</small>
  </button>
}

export function DeliveryCaption({ title, children, canvasAction }: {
  title: string
  children: ReactNode
  canvasAction?: { label?: string; title: string; onClick: () => void; disabled?: boolean }
}): JSX.Element {
  return <figcaption className="work-delivery-gallery__caption" title={title}>
    {children}
    {canvasAction && <button type="button" className="work-delivery-gallery__canvas-action"
      aria-label={canvasAction.label ?? '在画布中查看'} title={canvasAction.title}
      onClick={canvasAction.onClick} disabled={canvasAction.disabled}>
      <Icon name="canvas-board" size={14} />在画布中查看
    </button>}
  </figcaption>
}