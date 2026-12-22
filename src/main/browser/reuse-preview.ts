import type { BrowserTabPresentation, BrowserTabState } from '../../shared/browser'
import { presentationsMatch } from './surface-ownership'

export function reusePreview(service: {
  list(): BrowserTabState[]
  action(input: { tabId: string; action: 'reload' }): Promise<BrowserTabState>
}, url: string, presentation?: BrowserTabPresentation, autoPreview = false) {
  const existing = service.list().find(tab => tab.url === url && presentationsMatch(tab.presentation, presentation))
  if (!existing) return undefined
  return autoPreview ? existing : service.action({ tabId: existing.tabId, action: 'reload' })
}
