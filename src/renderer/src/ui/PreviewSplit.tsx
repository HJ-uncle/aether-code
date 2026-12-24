import { useId, useLayoutEffect, useState, type CSSProperties, type JSX, type ReactNode } from 'react'
import { Icon } from './icons'
import { SessionPanelDivider } from './PaneDivider'
import './preview-split.css'

interface Props {
  storageKey: string
  label: string
  dividerLabel?: string
  defaultRatio: number
  min?: number
  max?: number
  enabled?: boolean
  listPosition?: 'start' | 'end'
  className?: string
  list: ReactNode
  children: ReactNode
}

const preferenceEvent = 'aether:preview-split-preference'

export function PreviewSplit({ storageKey, label, dividerLabel = `调整${label}与预览宽度`, defaultRatio,
  min = 20, max = 56, enabled = true, listPosition = 'start', className, list, children }: Props): JSX.Element {
  const listId = useId()
  const read = () => {
    try {
      const saved = Number(window.localStorage.getItem(`${storageKey}-ratio`))
      return { ratio: saved >= min && saved <= max ? saved : defaultRatio,
        open: window.localStorage.getItem(`${storageKey}-open`) !== 'false' }
    } catch { return { ratio: defaultRatio, open: true } }
  }
  const [{ ratio, open }, setPreference] = useState(read)
  useLayoutEffect(() => {
    // Both artifact views can stay mounted while sharing one preference.
    const sync = (event: Event): void => {
      const change = (event as CustomEvent<{ key: string; ratio: number; open: boolean }>).detail
      if (change.key === storageKey) setPreference({ open: change.open, ratio: change.ratio })
    }
    window.addEventListener(preferenceEvent, sync)
    return () => window.removeEventListener(preferenceEvent, sync)
  }, [storageKey])
  const commit = (nextRatio: number, nextOpen: boolean, field: 'ratio' | 'open'): void => {
    setPreference({ ratio: nextRatio, open: nextOpen })
    try { window.localStorage.setItem(`${storageKey}-${field}`, String(field === 'ratio' ? nextRatio : nextOpen)) } catch { /* Keep in memory. */ }
    window.dispatchEvent(new CustomEvent(preferenceEvent, { detail: { key: storageKey, ratio: nextRatio, open: nextOpen } }))
  }
  const toggleLabel = `${open ? '收起' : '展开'}${label}`
  const isEnd = listPosition === 'end'
  const listNode = (
    <div id={listId} className="preview-split__list">
      {list}
    </div>
  )
  const controlsNode = enabled && (
    <div className="preview-split__controls">
      {open && <SessionPanelDivider ratio={ratio} reverse={isEnd} setRatio={value => commit(Math.min(max, Math.max(min, Math.round(value * 10) / 10)), open, 'ratio')}
        label={dividerLabel} min={min} max={max} defaultRatio={defaultRatio} />}
      <button type="button" className="preview-split__toggle" title={toggleLabel} aria-label={toggleLabel}
        aria-expanded={open} aria-controls={listId} onClick={() => commit(ratio, !open, 'open')}>
        <Icon name={isEnd ? (open ? 'chevron-right' : 'chevron-left') : (open ? 'chevron-left' : 'chevron-right')} size={13} />
      </button>
    </div>
  )
  const detailNode = <div className="preview-split__detail">{children}</div>
  return <div className={className ? `preview-split ${className}` : 'preview-split'} data-split-container="true"
    data-list-position={listPosition} data-list-open={open} data-split-enabled={enabled} style={{ '--work-panel-split-ratio': `${ratio}%` } as CSSProperties}>
    {isEnd ? <>{detailNode}{controlsNode}{listNode}</> : <>{listNode}{controlsNode}{detailNode}</>}
  </div>
}
