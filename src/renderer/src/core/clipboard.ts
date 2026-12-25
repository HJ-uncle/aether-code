import { MAX_CLIPBOARD_IMAGE_BYTES } from '@shared/ipc'

function isMissingClipboardIpc(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /No handler registered for 'clipboard:/i.test(message)
}

/**
 * Write plain text through the trusted main-process clipboard IPC when running
 * inside Electron so async copy actions keep working after transient user
 * activation expires or window focus changes. Falls back to the Web Clipboard
 * API in browser/unit-test environments or when a dev main process has not
 * restarted after adding the IPC handler.
 */
export async function writeClipboardText(text: string): Promise<void> {
  const write = typeof window !== 'undefined' ? window.aether?.clipboard?.writeText : undefined
  if (write) {
    try {
      await write(text)
      return
    } catch (error) {
      if (!isMissingClipboardIpc(error)) throw error
    }
  }
  await navigator.clipboard.writeText(text)
}

/**
 * Write a PNG blob through the trusted main-process clipboard IPC in Electron
 * so slow canvas encoding or focus loss cannot reject with NotAllowedError.
 * Falls back to the async Clipboard API in browser/unit-test environments or
 * when a dev main process has not restarted after adding the IPC handler.
 */
export async function writeClipboardImage(blob: Blob): Promise<void> {
  if (blob.size === 0) throw new Error('图片内容无效，无法复制到剪贴板')
  if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) throw new Error('图片过大，请改用“保存图片”后复制文件')
  const write = typeof window !== 'undefined' ? window.aether?.clipboard?.writeImage : undefined
  if (write) {
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      await write(bytes)
      return
    } catch (error) {
      if (!isMissingClipboardIpc(error)) throw error
    }
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
}
