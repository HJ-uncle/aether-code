export const INLINE_PREVIEW_SCHEME = 'aether-inline-preview'
export const INLINE_PREVIEW_IPC = {
  create: 'inline-preview:create',
  release: 'inline-preview:release',
} as const

/**
 * Isolated CSP for markdown inline HTML previews served over a dedicated custom protocol.
 * A network-style document gets its own policy container instead of inheriting the workbench's
 * `script-src 'self'` CSP, allowing self-contained inline interactivity while still denying
 * host privileges, same-origin access, external network fetches, nested frames and navigation.
 */
export const INLINE_PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-forms"

export interface InlinePreviewDocument {
  url: string
}

export interface InlinePreviewApi {
  create(html: string): Promise<InlinePreviewDocument>
  release(url: string): Promise<void>
}
