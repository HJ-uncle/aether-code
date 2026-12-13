export type DisplayHistoryRead = (current: () => boolean) => Promise<boolean>

/** Foreground reads retain request order. Only the newest viewport read is
 * retained. Resetting the session invalidates reads, but queuing another
 * explicit navigation/export must not invalidate an earlier explicit read. */
export class DisplayHistoryReadScheduler {
  private tail: Promise<unknown> = Promise.resolve()
  private background: { read: DisplayHistoryRead; token: number; resolve: (value: boolean) => void } | null = null
  private foregroundPending = 0
  private backgroundActive = false
  private backgroundToken = 0
  private nextToken = 0
  private epoch = 0

  request(read: DisplayHistoryRead, background = false): Promise<boolean> {
    const epoch = this.epoch
    const token = ++this.nextToken
    if (background) {
      this.backgroundToken = token
      const result = new Promise<boolean>(resolve => {
        this.background?.resolve(false)
        this.background = { read, token, resolve }
      })
      this.pump()
      return result
    }
    this.background?.resolve(false)
    this.background = null
    // An active viewport read must not publish after a newer explicit operation.
    this.backgroundToken = token
    this.foregroundPending++
    const current = (): boolean => epoch === this.epoch
    const result = this.tail.then(() => read(current), () => read(current)).finally(() => {
      this.foregroundPending--
      this.pump()
    })
    this.tail = result
    return result
  }

  reset(): void {
    this.epoch++
    this.backgroundToken = ++this.nextToken
    this.background?.resolve(false)
    this.background = null
  }

  private pump(): void {
    if (this.backgroundActive || this.foregroundPending || !this.background) return
    const pending = this.background
    this.background = null
    this.backgroundActive = true
    const current = (): boolean => pending.token === this.backgroundToken
    void pending.read(current).then(pending.resolve).finally(() => {
      this.backgroundActive = false
      this.pump()
    })
  }
}
