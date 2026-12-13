import { app } from 'electron'
import { join } from 'node:path'
import { CanvasBoardStore } from './canvas-board-store'

export const canvasBoardStore = new CanvasBoardStore(join(app.getPath('userData'), 'canvas-boards'))
