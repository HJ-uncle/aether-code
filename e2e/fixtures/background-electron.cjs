'use strict'

const { app } = require('electron')

// Register before the application can show its initially hidden BrowserWindow. Physical
// mouse/keyboard input belongs to the user; Playwright operates the actual page over CDP.
app.on('browser-window-created', (_event, win) => {
  win.setIgnoreMouseEvents(true)
  if (process.platform === 'win32' || process.platform === 'darwin') win.setFocusable(false)
  win.setSkipTaskbar(true)
  win.webContents.setBackgroundThrottling(false)
  win.show = win.showInactive = win.focus = () => {}
  if (win.isVisible()) win.hide()
})
