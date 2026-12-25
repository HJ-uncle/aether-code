import type { JSX } from 'react'
import { BrowserView } from '@renderer/features/browser/BrowserView'

/**
 * The workbench owns session identity and navigation even when this panel is
 * closed. Remounting it must not change the tool binding or replay a reveal.
 */
export function Browser({
  hideTabStrip = false,
  tabId
}: {
  hideTabStrip?: boolean
  tabId?: string
}): JSX.Element {
  return <BrowserView surfaceMode="work" hideTabStrip={hideTabStrip} tabId={tabId} />
}
