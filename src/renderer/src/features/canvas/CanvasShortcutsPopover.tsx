import { Fragment, useEffect, useMemo, useRef, type JSX, type KeyboardEvent, type RefObject } from 'react'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { canvasShortcutGroups, isMacPlatform } from './canvas-shortcuts'

export type CanvasShortcutsCloseReason = 'escape' | 'keyboard' | 'close-button' | 'toggle-button' | 'outside'

interface CanvasShortcutsPopoverProps {
  open: boolean
  title: string
  triggerButtonRef: RefObject<HTMLButtonElement | null>
  onOpen: (source: 'button') => void
  onClose: (reason: CanvasShortcutsCloseReason) => void
}

export function CanvasShortcutsPopover({
  open,
  title,
  triggerButtonRef,
  onOpen,
  onClose
}: CanvasShortcutsPopoverProps): JSX.Element {
  const groups = useMemo(() => canvasShortcutGroups(isMacPlatform()), [])
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const pendingReasonRef = useRef<CanvasShortcutsCloseReason | null>(null)

  useEffect(() => {
    if (!open) return
    const focusClose = (): boolean => {
      const button = closeButtonRef.current
      if (!button || getComputedStyle(button).visibility === 'hidden') return false
      button.focus({ preventScroll: true })
      return document.activeElement === button
    }
    if (focusClose()) return
    const frameId = requestAnimationFrame(() => { focusClose() })
    return () => cancelAnimationFrame(frameId)
  }, [open])

  useEffect(() => {
    if (!open) {
      pendingReasonRef.current = null
      return
    }
    let resetTimer: number | undefined
    const markEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      pendingReasonRef.current = 'escape'
      if (resetTimer !== undefined) window.clearTimeout(resetTimer)
      // Defer past the full keydown dispatch (window -> document -> bubble);
      // microtasks flush between DOM listeners and would clear the marker too early.
      resetTimer = window.setTimeout(() => {
        resetTimer = undefined
        if (pendingReasonRef.current === 'escape') pendingReasonRef.current = null
      }, 0)
    }
    window.addEventListener('keydown', markEscape, true)
    return () => {
      window.removeEventListener('keydown', markEscape, true)
      if (resetTimer !== undefined) window.clearTimeout(resetTimer)
    }
  }, [open])

  const handleOpenChange = (next: boolean): void => {
    if (next) {
      pendingReasonRef.current = null
      onOpen('button')
      return
    }
    const reason = pendingReasonRef.current ?? 'outside'
    pendingReasonRef.current = null
    onClose(reason)
  }

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key !== '?') return
    event.preventDefault()
    event.stopPropagation()
    pendingReasonRef.current = null
    onClose('keyboard')
  }

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      placement="up"
      align="end"
      flush
      restoreFocus={false}
      label="画布快捷键"
      className="session-canvas__shortcuts-anchor"
      panelClassName="session-canvas__shortcuts-panel"
      trigger={({ open: active }) => (
        <button
          ref={triggerButtonRef}
          type="button"
          className={active ? 'is-active' : undefined}
          aria-label="画布快捷键"
          aria-haspopup="dialog"
          aria-expanded={active}
          title={title}
          data-testid="canvas-shortcuts-button"
          onClick={() => {
            if (active) pendingReasonRef.current = 'toggle-button'
          }}
        >
          <Icon name="keyboard" size={15} />
        </button>
      )}
    >
      {open ? (
        <div
          className="session-canvas__shortcuts"
          data-testid="canvas-shortcuts-popover"
          onKeyDown={handlePanelKeyDown}
        >
          <header className="session-canvas__shortcuts-head">
            <strong>画布快捷键</strong>
            <button
              ref={closeButtonRef}
              type="button"
              className="session-canvas__shortcuts-close"
              aria-label="关闭画布快捷键"
              onClick={() => {
                pendingReasonRef.current = null
                onClose('close-button')
              }}
            >
              <Icon name="close" size={14} />
            </button>
          </header>
          <div className="session-canvas__shortcuts-body" tabIndex={-1}>
            {groups.map(group => (
              <section key={group.id} className="session-canvas__shortcuts-group" aria-label={group.title}>
                <h3 className="session-canvas__shortcuts-group-title">{group.title}</h3>
                <ul className="session-canvas__shortcuts-list">
                  {group.items.map(item => (
                    <li key={item.id} className="session-canvas__shortcuts-item">
                      <span className="session-canvas__shortcuts-label">{item.label}</span>
                      <span className="session-canvas__shortcuts-keys">
                        {item.combos.map((combo, comboIndex) => (
                          <Fragment key={`${item.id}-${comboIndex}`}>
                            {comboIndex > 0 && <span className="session-canvas__shortcuts-sep" aria-hidden="true">/</span>}
                            <span className="session-canvas__shortcuts-combo">
                              {combo.map((key, keyIndex) => (
                                <Fragment key={`${item.id}-${comboIndex}-${keyIndex}`}>
                                  {keyIndex > 0 && <span className="session-canvas__shortcuts-plus" aria-hidden="true">+</span>}
                                  <kbd className="session-canvas__kbd">{key}</kbd>
                                </Fragment>
                              ))}
                            </span>
                          </Fragment>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </div>
      ) : null}
    </Popover>
  )
}
