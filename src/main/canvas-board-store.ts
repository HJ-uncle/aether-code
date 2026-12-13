import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CanvasBoardReadResult } from '../shared/ipc'

export type { CanvasBoardReadResult } from '../shared/ipc'
/** Accept the bridge's text snapshot without deep-cloning it across IPC.
 * Validation still happens here, but valid text is written without a second stringify. */
export class CanvasBoardStore {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly removed = new Set<string>()
  private readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  private file(key: string): string {
    return join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`)
  }

  private enqueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const result = previous.catch(() => {}).then(operation)
    const tail = result.then(() => {}, () => {})
    this.tails.set(key, tail)
    void tail.finally(() => { if (this.tails.get(key) === tail) this.tails.delete(key) })
    return result
  }

  read(key: string, legacy: string | null): Promise<CanvasBoardReadResult> {
    return this.enqueue(key, async () => {
      let serialized: string | null = null
      let migrated = false
      let removedLegacy = false
      let error: string | null = null
      try { serialized = await readFile(this.file(key), 'utf8') }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error('[canvas-board] 读取失败', { key, error: String(cause) })
          error = '未能读取这份画布。会话中的原件仍可查看。'
        }
      }
      // A failed existing-file read must not be replaced by legacy/empty data.
      if (error) return { serialized: null, migrated, removedLegacy, error }
      if (serialized === null && legacy !== null && !this.removed.has(key)) {
        try {
          await this.writeNow(key, legacy)
        } catch (cause) {
          return { serialized: null, migrated, removedLegacy, error: cause instanceof Error ? cause.message : '未能迁移这份画布。' }
        }
        serialized = legacy
        migrated = true
        removedLegacy = true
      }
      return { serialized, migrated, removedLegacy, error }
    })
  }

  write(key: string, payload: Record<string, unknown> | string): Promise<void> {
    // A write arriving after remove is a new board generation. Queued writes
    // from before remove still run first, so they cannot resurrect deleted data.
    this.removed.delete(key)
    let serialized: string
    try {
      if (typeof payload === 'string' && payload.length > 128 * 1024 * 1024) throw new Error('画布内容过大')
      const value: unknown = typeof payload === 'string' ? JSON.parse(payload) : payload
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('画布格式无效')
      const board = value as Record<string, unknown>
      if (board.v !== 1 || !Array.isArray(board.nodes)) throw new Error('画布格式无效')
      serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
      if (serialized.length > 128 * 1024 * 1024) throw new Error('画布内容过大')
    } catch (cause) {
      return Promise.reject(cause instanceof Error ? cause : new Error('画布格式无效'))
    }
    return this.enqueue(key, () => this.writeNow(key, serialized))
  }
  private async writeNow(key: string, serialized: string): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const file = this.file(key), temporary = `${file}.${process.pid}.tmp`
    try {
      await writeFile(temporary, serialized, 'utf8')
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      console.error('[canvas-board] 保存失败', { key, error: String(error) })
      throw new Error('本机未能保存画布。请保留当前窗口，释放存储空间后重试。')
    }
  }

  remove(key: string): Promise<void> {
    this.removed.add(key)
    return this.enqueue(key, async () => {
      try { await rm(this.file(key), { force: true }) }
      catch (error) {
        console.error('[canvas-board] 删除本地画布失败', { key, error: String(error) })
        throw new Error('本机未能清理画布数据。')
      }
    })
  }

  async flush(): Promise<void> {
    while (this.tails.size) {
      const pending = [...this.tails.values()]
      const results = await Promise.allSettled(pending)
      for (const result of results) if (result.status === 'rejected') console.error('[canvas-board] 退出前保存未完成', result.reason)
    }
  }
}
