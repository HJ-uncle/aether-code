import type { CanvasBoardReadResult } from '../../../../shared/ipc'

/** Only the application board uses IPC. Pure board tests keep their synchronous
 * memory storage, while the real window serializes and writes in the main process. */
export interface CanvasBoardPersistence {
  read: (key: string, legacy: string | null) => Promise<CanvasBoardReadResult>
  write: (key: string, payload: Record<string, unknown>) => Promise<void>
  remove: (key: string) => Promise<void>
}
