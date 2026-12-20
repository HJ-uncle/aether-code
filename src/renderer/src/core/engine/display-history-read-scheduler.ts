export type DisplayHistoryRead = (current: () => boolean) => Promise<boolean>

/** Foreground reads retain request order. Only the newest viewport read is
 * retained. Resetting the session invalidates reads, but queuing another
 * explicit navigation/export must not invalidate an earlier explicit read. */
export class DisplayHistoryReadScheduler {
  private tail: Promise<unknown> = Promise.resolve()
  private background: { read: DisplayHistoryRead; resolve: (value: boolean) => void } | null = null
  private recovery: { read: DisplayHistoryRead; resolve: (value: boolean) => void } | null = null
  private foregroundPending = 0
  private backgroundActive = false
  private foregroundToken = 0
  private epoch = 0

  /** Complete canvas recovery consumes the pages already fetched by the viewport.
   * Queue it behind those reads rather than invalidating their in-flight page. */
  recover(read: DisplayHistoryRead): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      this.recovery?.resolve(false)
      this.recovery = { read, resolve }
      this.pump()
    })
  }

  request(read: DisplayHistoryRead, background = false): Promise<boolean> {
    const epoch = this.epoch
    if (background) {
      const result = new Promise<boolean>(resolve => {
        this.background?.resolve(false)
        this.background = { read, resolve }
      })
      this.pump()
      return result
    }
    this.background?.resolve(false)
    this.background = null
    // An active viewport read must not publish after a newer explicit operation.
    this.foregroundToken++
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
    this.recovery?.resolve(false)
    this.recovery = null
    this.epoch++
    this.tail = Promise.resolve()
    this.foregroundToken++
    this.background?.resolve(false)
    this.background = null
  }

  private pump(): void {
    if (this.backgroundActive || this.foregroundPending) return
    const pending = this.background ?? this.recovery
    if (!pending) return
    if (this.background) this.background = null
    else this.recovery = null
    // Let a started page populate the cache before handling the latest queued
    // viewport. Explicit navigation or a session reset still fences publication.
    const token = this.foregroundToken
    this.backgroundActive = true
    const current = (): boolean => token === this.foregroundToken
    void pending.read(current).then(pending.resolve).finally(() => {
      this.backgroundActive = false
      this.pump()
    })
  }
}
