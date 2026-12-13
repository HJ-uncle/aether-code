import type { WebContents } from 'electron'

interface OwnedThumbnailRequest {
  sender: WebContents
  controller: AbortController
}

/** Cancellation is scoped to the requesting window: a canvas and another viewer
 * may use the same asset but can never abort each other's in-flight read. */
export class ResultThumbnailRequests {
  constructor(private readonly label = '成果缩略图') {}

  private readonly active = new Map<string, OwnedThumbnailRequest>()
  private readonly cancelled = new Map<string, AbortSignal>()

  register(input: unknown, sender: WebContents): AbortSignal | undefined {
    if (input === undefined) return undefined
    const key = this.key(input, sender.id)
    const request: OwnedThumbnailRequest = { sender, controller: new AbortController() }
    const previous = this.active.get(key)
    if (previous) {
      this.active.delete(key)
      previous.controller.abort(new DOMException(`${this.label}读取已被新请求替代`, 'AbortError'))
    }
    this.cancelled.delete(key)
    this.active.set(key, request)
    const closed = (): void => {
      if (this.active.get(key) === request) this.cancelOwned(key)
    }
    sender.once('destroyed', closed)
    request.controller.signal.addEventListener('abort', () => sender.removeListener('destroyed', closed), { once: true })
    return request.controller.signal
  }

  cancel(requestId: unknown, senderId: number): boolean {
    return this.cancelOwned(this.key(requestId, senderId))
  }

  release(requestId: unknown, senderId: number, signal: AbortSignal | undefined): void {
    if (typeof requestId !== 'string') return
    const key = JSON.stringify([senderId, requestId])
    const request = this.active.get(key)
    if (request && (!signal || request.controller.signal === signal)) {
      this.active.delete(key)
      request.controller.abort(new DOMException(`${this.label}读取已结束`, 'AbortError'))
    }
    if (!signal || this.cancelled.get(key) === signal) this.cancelled.delete(key)
  }

  wasCancelled(requestId: unknown, senderId: number, error: unknown, signal: AbortSignal | undefined): boolean {
    if (typeof requestId !== 'string') return false
    const cancelled = this.cancelled.get(JSON.stringify([senderId, requestId]))
    return Boolean(cancelled && (!signal || cancelled === signal)) &&
      error instanceof Error && error.name === 'AbortError'
  }

  private key(input: unknown, senderId: number): string {
    if (typeof input !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(input)) throw new Error('成果缩略图请求标识无效')
    return JSON.stringify([senderId, input])
  }

  private cancelOwned(key: string): boolean {
    const request = this.active.get(key)
    if (!request) return false
    this.active.delete(key)
    this.cancelled.set(key, request.controller.signal)
    request.controller.abort(new DOMException(`${this.label}读取已取消`, 'AbortError'))
    return true
  }
}
