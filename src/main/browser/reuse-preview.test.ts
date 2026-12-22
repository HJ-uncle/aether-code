import { expect, it, vi } from 'vitest'
import type { BrowserTabState } from '../../shared/browser'
import { reusePreview } from './reuse-preview'

it('preserves automatic previews, reloads manual runs and isolates tasks and URLs', async () => {
  const owner = { mode: 'work' as const, sessionId: 'task', engineId: 'engine' }
  const url = 'http://127.0.0.1:1234/token/index.html'
  const tab = { url, presentation: owner, tabId: 'preview' } as BrowserTabState
  const service = { list: () => [tab], action: vi.fn(async () => tab) }
  expect(reusePreview(service, url, { ...owner, sessionId: 'other' })).toBeUndefined()
  expect(reusePreview(service, url, { ...owner, engineId: 'other' })).toBeUndefined()
  expect(reusePreview(service, url + '?other', owner)).toBeUndefined()
  expect(reusePreview(service, url, owner, true)).toBe(tab)
  expect(service.action).not.toHaveBeenCalled()
  expect(await reusePreview(service, url, owner)).toBe(tab)
  expect(service.action).toHaveBeenCalledWith({ tabId: 'preview', action: 'reload' })
})
