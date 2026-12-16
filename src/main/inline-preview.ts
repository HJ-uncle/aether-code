import { ipcMain, protocol, type WebContents } from 'electron'
import './protocol-schemes'
import { INLINE_PREVIEW_CSP, INLINE_PREVIEW_IPC, INLINE_PREVIEW_SCHEME } from '../shared/inline-preview'
import { assertTrustedRenderer } from './ipc-security'
import { InlinePreviewDocuments } from './inline-preview-documents'

// Serve inline HTML previews from a dedicated custom protocol so each document receives its own
// isolated CSP container instead of inheriting the workbench renderer's `script-src 'self'`.
const documents = new InlinePreviewDocuments()
const owners = new Map<number, WebContents>()

export function registerInlinePreview(): void {
  protocol.handle(INLINE_PREVIEW_SCHEME, request => {
    const entry = documents.read(request.url)
    const owner = entry && owners.get(entry.ownerId)
    if (!entry || !owner || owner.isDestroyed() || !['GET', 'HEAD'].includes(request.method)) {
      return new Response('Not found', { status: 404 })
    }
    return new Response(request.method === 'HEAD' ? null : entry.html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': INLINE_PREVIEW_CSP,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      },
    })
  })

  ipcMain.handle(INLINE_PREVIEW_IPC.create, (event, html: unknown) => {
    const owner = assertTrustedRenderer(event, '创建内联 HTML 预览').webContents
    if (!owners.has(owner.id)) {
      owners.set(owner.id, owner)
      owner.on('did-start-navigation', details => {
        if (details.isMainFrame && !details.isSameDocument) documents.releaseOwner(owner.id)
      })
      owner.on('render-process-gone', () => documents.releaseOwner(owner.id))
      owner.once('destroyed', () => {
        documents.releaseOwner(owner.id)
        owners.delete(owner.id)
      })
    }
    return documents.create(owner.id, html)
  })

  ipcMain.handle(INLINE_PREVIEW_IPC.release, (event, url: unknown) => {
    const owner = assertTrustedRenderer(event, '释放内联 HTML 预览').webContents
    documents.release(owner.id, url)
  })
}
