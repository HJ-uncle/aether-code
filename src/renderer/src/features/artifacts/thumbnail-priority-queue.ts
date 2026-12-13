export type ThumbnailPriority = 'visible' | 'near' | 'background'

interface Waiter {
  sequence: number
  priority: ThumbnailPriority
  start: () => void
}

const rank = (priority: ThumbnailPriority): number => priority === 'visible' ? 0 : priority === 'near' ? 1 : 2

/** Visible cards get the four shared slots. Background warming uses at most two
 * slots and only starts when no foreground read is waiting. */
export class ThumbnailPriorityQueue {
  private active = 0
  private sequence = 0
  private readonly waiting = new Set<Waiter>()

  run<T>(signal: AbortSignal, priority: ThumbnailPriority, load: () => Promise<T>): { result: Promise<T>; promote: (next: ThumbnailPriority) => void } {
    signal.throwIfAborted()
    let waiter: Waiter | undefined
    const result = new Promise<T>((resolve, reject) => {
      const start = (): void => {
        if (waiter) this.waiting.delete(waiter)
        signal.removeEventListener('abort', abort)
        this.active++
        void (async () => {
          try {
            signal.throwIfAborted()
            resolve(await load())
          } catch (error) { reject(error) } finally {
            this.active--
            this.drain()
          }
        })()
      }
      const abort = (): void => {
        if (waiter) this.waiting.delete(waiter)
        reject(signal.reason)
      }
      waiter = { sequence: ++this.sequence, priority, start }
      this.waiting.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
      this.drain()
    })
    const promote = (next: ThumbnailPriority): void => {
      if (waiter && this.waiting.has(waiter) && rank(next) < rank(waiter.priority)) {
        waiter.priority = next
        this.drain()
      }
    }
    return { result, promote }
  }

  private canStart(priority: ThumbnailPriority): boolean {
    return this.active < (priority === 'background' ? 2 : 4) &&
      (priority !== 'background' || ![...this.waiting].some(waiter => waiter.priority !== 'background'))
  }

  private drain(): void {
    while (true) {
      const next = [...this.waiting].filter(waiter => this.canStart(waiter.priority))
        .sort((a, b) => rank(a.priority) - rank(b.priority) || a.sequence - b.sequence)[0]
      if (!next) return
      next.start()
    }
  }
}
