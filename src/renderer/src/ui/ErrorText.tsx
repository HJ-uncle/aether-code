import { useState, type JSX } from 'react'
import { localizedError } from '../core/errors/localized-error'
import './error-text.css'

/** Inline by design: errors also appear in form labels, paragraphs and compact rows. */
export function ErrorText({ message, fallback, onExpand }: { message: string; fallback?: string; onExpand?: (open: boolean) => void }): JSX.Element {
  const [expanded, setExpanded] = useState<string>()
  const content = localizedError(message, fallback)
  const open = expanded === message
  if (!content.diagnostic) return <>{content.message}</>
  return <span className="ui-error-text">{content.message}
    <button type="button" aria-expanded={open} onClick={event => {
      event.stopPropagation(); setExpanded(open ? undefined : message); onExpand?.(!open)
    }}>{open ? '收起诊断' : '诊断详情'}</button>
    {open && <span className="ui-error-text__detail" onClick={event => event.stopPropagation()}>{content.diagnostic}</span>}
  </span>
}
