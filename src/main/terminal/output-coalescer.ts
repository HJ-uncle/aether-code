/**
 * 终端输出 16ms 合帧批处理器（Main → Renderer IPC 背压保护）。
 *
 * 设计目标：
 * - 常规交互打字/短命令回显最多 16ms（~60fps）合批，体感零延迟；
 * - 高频刷屏（`npm install` / `cargo build` / `cat` 大文件）把每秒上千次 IPC 压成
 *   稳定帧率，累计超过 64 KiB 立即冲刷避免攒太大帧；
 * - 单窗口单终端积压超过高水位（512 KiB）时只保留尾部最新输出并前置截断提示，
 *   防止主进程/渲染器内存飙升或 xterm 假死；
 * - `flush(id)` 在 `terminalExit` 之前同步调用，严格保序不丢最后字节。
 */

export interface TerminalOutputCoalescerOptions {
  /** 合帧时间窗口（毫秒），默认 16ms（~60fps）。 */
  flushIntervalMs?: number
  /** 单终端累计字符达到该阈值时立即冲刷，默认 64 KiB。 */
  immediateFlushChars?: number
  /** 极端刷屏下的单批上限，超过后丢弃旧前缀保留尾部，默认 512 KiB。 */
  maxBufferedChars?: number
  /** 实际输出投递回调。 */
  emit: (id: string, chunk: string) => void
}

interface PendingBuffer {
  chunks: string[]
  length: number
  truncated: boolean
  timer: ReturnType<typeof setTimeout> | null
}

export const TERMINAL_FLUSH_INTERVAL_MS = 16
export const TERMINAL_IMMEDIATE_FLUSH_CHARS = 64 * 1024
export const TERMINAL_MAX_BUFFERED_CHARS = 512 * 1024

const TRUNCATION_NOTICE = '\r\n\x1b[2m[输出过快，已省略中间部分以保持终端流畅]\x1b[0m\r\n'

export class TerminalOutputCoalescer {
  private readonly flushIntervalMs: number
  private readonly immediateFlushChars: number
  private readonly maxBufferedChars: number
  private readonly emit: (id: string, chunk: string) => void
  private readonly buffers = new Map<string, PendingBuffer>()

  constructor(options: TerminalOutputCoalescerOptions) {
    this.flushIntervalMs = Math.max(1, options.flushIntervalMs ?? TERMINAL_FLUSH_INTERVAL_MS)
    this.immediateFlushChars = Math.max(1024, options.immediateFlushChars ?? TERMINAL_IMMEDIATE_FLUSH_CHARS)
    this.maxBufferedChars = Math.max(this.immediateFlushChars, options.maxBufferedChars ?? TERMINAL_MAX_BUFFERED_CHARS)
    this.emit = options.emit
  }

  push(id: string, chunk: string): void {
    if (!chunk) return

    let entry = this.buffers.get(id)
    if (!entry) {
      entry = { chunks: [], length: 0, truncated: false, timer: null }
      this.buffers.set(id, entry)
    }

    entry.chunks.push(chunk)
    entry.length += chunk.length

    if (entry.length > this.maxBufferedChars) {
      const combined = entry.chunks.join('')
      const kept = combined.slice(combined.length - this.maxBufferedChars)
      entry.chunks = [kept]
      entry.length = kept.length
      entry.truncated = true
    }

    if (entry.length >= this.immediateFlushChars) {
      this.flush(id)
      return
    }

    if (entry.timer === null) {
      entry.timer = setTimeout(() => {
        this.flush(id)
      }, this.flushIntervalMs)
    }
  }

  flush(id: string): void {
    const entry = this.buffers.get(id)
    if (!entry) return
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    this.buffers.delete(id)
    if (!entry.chunks.length) return
    const payload = entry.chunks.join('')
    this.emit(id, entry.truncated ? `${TRUNCATION_NOTICE}${payload}` : payload)
  }

  drop(id: string): void {
    const entry = this.buffers.get(id)
    if (!entry) return
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    this.buffers.delete(id)
  }

  dispose(): void {
    for (const entry of this.buffers.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
    }
    this.buffers.clear()
  }
}
