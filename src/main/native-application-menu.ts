import { BrowserWindow, Menu, ipcMain } from 'electron'
import {
  NATIVE_APPLICATION_MENU_IPC,
  buildNativeMenuTemplate,
  parseNativeMenuSnapshot,
  type NativeMenuSnapshot
} from '../shared/native-application-menu'
import { assertTrustedRenderer } from './ipc-security'

/** Install once for the main window. Menu roles remain in the main process. */
export function registerNativeApplicationMenu(mainWindow: BrowserWindow): void {
  if (process.platform !== 'darwin') return
  let current: NativeMenuSnapshot = { revision: -1, menus: [] }
  let closed = false
  const apply = (snapshot: NativeMenuSnapshot): void => {
    if (closed || mainWindow.isDestroyed() || snapshot.revision < current.revision) return
    try {
      const template = buildNativeMenuTemplate(snapshot, itemId => {
        if (closed || mainWindow.isDestroyed()) return
        mainWindow.webContents.send(NATIVE_APPLICATION_MENU_IPC.invoke, { revision: snapshot.revision, itemId })
      })
      Menu.setApplicationMenu(Menu.buildFromTemplate(template))
      current = snapshot
    } catch (error) {
      console.error('[native-menu] failed to install application menu:', error)
      throw error
    }
  }
  ipcMain.removeHandler(NATIVE_APPLICATION_MENU_IPC.sync)
  ipcMain.handle(NATIVE_APPLICATION_MENU_IPC.sync, (event, payload: unknown) => {
    const owner = assertTrustedRenderer(event, '同步原生应用菜单')
    if (owner.id !== mainWindow.id || mainWindow.isDestroyed()) throw new Error('原生应用菜单仅属于主窗口。')
    apply(parseNativeMenuSnapshot(payload))
  })
  mainWindow.once('closed', () => {
    closed = true
    ipcMain.removeHandler(NATIVE_APPLICATION_MENU_IPC.sync)
  })
}
