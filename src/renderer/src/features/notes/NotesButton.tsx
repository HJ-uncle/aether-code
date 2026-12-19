import { lazy, Suspense, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, IconProvider } from '@renderer/ui/icons'

const Notes = lazy(() => import('./Notes'))

export function NotesButton() {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<() => void>(null)
  return <>
    <button ref={button} type="button" className="status-bar__item" title="备忘录" aria-label="备忘录"
      aria-expanded={open} onClick={() => {
        if (!open) setOpen(true)
        else if (panel.current) panel.current()
        else setOpen(false)
      }}><Icon name="file-edit-outline" size={15} /></button>
    {open && createPortal(<Suspense fallback={null}><IconProvider variant="outline">
      <Notes panel={panel} close={inserted => { setOpen(false); if (!inserted) button.current?.focus() }} />
    </IconProvider></Suspense>, document.body)}
  </>
}
