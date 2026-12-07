'use strict'

const { app, ipcMain } = require('electron')
const childProcess = require('node:child_process')
const { join, relative, sep } = require('node:path')
const { promisify } = require('node:util')
const { syncBuiltinESMExports } = require('node:module')

const original = childProcess.execFile
const invoke = promisify(original)
const managed = join(process.env.AETHER_GLOBAL_DIR, 'tools', 'ffmpeg')
let gated = false

function execFile(...args) {
  return original(...args)
}

Object.defineProperty(execFile, promisify.custom, {
  value: async (file, args, options) => {
    const result = await invoke(file, args, options)
    if (!gated && args?.[1] === '-encoders' && relative(managed, file).split(sep)[0].startsWith('.staging-')) {
      gated = true
      await new Promise(resolve => {
        app.e2eReleaseFfmpegVerification = () => {
          delete app.e2eReleaseFfmpegVerification
          resolve()
        }
      })
    }
    return result
  },
})
childProcess.execFile = execFile
syncBuiltinESMExports()

const handle = ipcMain.handle
ipcMain.handle = function (channel, listener) {
  if (channel !== 'media:cancel-ffmpeg-install') return handle.call(this, channel, listener)
  ipcMain.handle = handle
  return handle.call(this, channel, async (...args) => {
    const result = await listener(...args)
    if (result.cancelled) app.e2eReleaseFfmpegVerification?.()
    return result
  })
}
