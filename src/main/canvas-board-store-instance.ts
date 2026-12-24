import { app } from 'electron'
import { join } from 'node:path'
import { CanvasBoardStore } from './canvas-board-store'
import { backgroundUtilitySupervisor } from './utility/supervisor'

export const canvasBoardStore = new CanvasBoardStore(join(app.getPath('userData'), 'canvas-boards'), {
  offloadWrite: (directory, key, payload) => backgroundUtilitySupervisor.writeCanvasBoard(directory, key, payload)
})
