/** Pure protocol capability-store regressions for inline HTML previews; no Electron launch or disk reads. */
import { expect, test } from 'vitest'
import { InlinePreviewDocuments } from '../inline-preview-documents'
import { INLINE_PREVIEW_CSP } from '../../shared/inline-preview'

test('inline preview document capabilities are opaque, exact, and owner-revocable', () => {
  const documents = new InlinePreviewDocuments()
  const one = documents.create(1, '<!doctype html><html><body>one</body></html>')
  const two = documents.create(2, '<!doctype html><html><body>two</body></html>')

  expect(one.url).toMatch(/^aether-inline-preview:\/\/document\/[a-f0-9-]{36}$/)
  expect(documents.read(one.url)?.html).toBe('<!doctype html><html><body>one</body></html>')

  for (const url of [
    one.url + '?path=C:/secret',
    one.url + '/..',
    one.url.replace('/document/', '/other/'),
    'file:///C:/secret',
  ]) {
    expect(documents.read(url)).toBeUndefined()
  }

  // Another window cannot release a document it does not own
  documents.release(2, one.url)
  expect(documents.read(one.url)?.ownerId).toBe(1)

  documents.releaseOwner(1)
  expect(documents.read(one.url)).toBeUndefined()
  expect(documents.read(two.url)?.html).toBe('<!doctype html><html><body>two</body></html>')

  expect(() => documents.create(2, '')).toThrow('不能为空')
  expect(() => documents.create(2, { path: 'C:/secret' })).toThrow('参数无效')
  expect(() => documents.create(0, '<html></html>')).toThrow('参数无效')

  documents.release(2, two.url)
  expect(documents.read(two.url)).toBeUndefined()
})

test('inline preview CSP allows self-contained inline scripts/forms while blocking host and network access', () => {
  expect(INLINE_PREVIEW_CSP).toContain("default-src 'none'")
  expect(INLINE_PREVIEW_CSP).toContain("script-src 'unsafe-inline'")
  expect(INLINE_PREVIEW_CSP).toContain("style-src 'unsafe-inline'")
  expect(INLINE_PREVIEW_CSP).toContain("connect-src 'none'")
  expect(INLINE_PREVIEW_CSP).toContain("frame-src 'none'")
  expect(INLINE_PREVIEW_CSP).toContain("form-action 'none'")
  expect(INLINE_PREVIEW_CSP).toContain('sandbox allow-scripts allow-forms')
  expect(INLINE_PREVIEW_CSP).not.toContain('allow-same-origin')
  expect(INLINE_PREVIEW_CSP).not.toContain('allow-top-navigation')
  expect(INLINE_PREVIEW_CSP).not.toContain('allow-popups')
})
