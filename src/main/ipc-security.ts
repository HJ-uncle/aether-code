/** Security gates shared by renderer-facing IPC handlers.
 *
 * Every renderer invoke arrives with a WebContents and (when applicable) a
 * WebFrameMain.  Checking only `event.sender` is insufficient: an iframe can
 * share the same WebContents while carrying untrusted page code.  We accept
 * only the main frame of a live BrowserWindow that Electron can resolve from
 * the sender.  The check is deliberately kept in the main process so a
 * compromised renderer cannot opt out of it by changing the preload payload.
 */
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  isTrustedWorkbenchUrl,
  WORKBENCH_DEV_INSTANCE_ARG,
  WORKBENCH_ENTRY_ARG_PREFIX
} from '../shared/workbench-url'

export function workbenchEntryUrl(): string {
  return !app.isPackaged && process.env.ELECTRON_RENDERER_URL
    ? process.env.ELECTRON_RENDERER_URL
    : pathToFileURL(join(__dirname, '../renderer/index.html')).href
}

/** Arguments forwarded to the sandboxed workbench preload (no Node modules in preload). */
export function workbenchPreloadArguments(): string[] {
  const args = [`${WORKBENCH_ENTRY_ARG_PREFIX}${workbenchEntryUrl()}`]
  if (process.env.AETHER_DESKTOP_INSTANCE_ID === 'dev' || Boolean(process.env.ELECTRON_RENDERER_URL)) {
    args.push(WORKBENCH_DEV_INSTANCE_ARG)
  }
  return args
}

/** Pure portion of the sender check; kept exportable for contract tests. */
export function isTrustedMainFrameBinding(
  sender: Pick<WebContents, 'isDestroyed' | 'mainFrame'>,
  senderFrame: unknown,
  ownerSender: unknown
): boolean {
  return !sender.isDestroyed() && senderFrame === sender.mainFrame && ownerSender === sender
}

export function assertTrustedRenderer(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  operation = 'IPC 操作'
): BrowserWindow {
  let owner: BrowserWindow | null = null
  try {
    owner = BrowserWindow.fromWebContents(event.sender)
  } catch {
    // fromWebContents can throw when Chromium has already torn down a
    // renderer.  Treat that as an invalid sender instead of leaking a native
    // exception from the handler.
  }
  const sender = event.sender as WebContents
  const valid = owner !== null && !owner.isDestroyed() &&
    isTrustedMainFrameBinding(sender, event.senderFrame, owner.webContents) &&
    isTrustedWorkbenchUrl(event.senderFrame?.url ?? '', workbenchEntryUrl())
  if (!valid) throw new Error(`${operation}只能由 Aether 工作台主窗口发起`)
  return owner!
}

/** Register a main-window-only invoke handler with uniform sender/frame/URL gating. */
export function handleTrusted<Args extends unknown[], Result>(
  channel: string,
  operation: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => Result
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedRenderer(event, operation)
    return handler(event, ...(args as Args))
  })
}

