import { useCallback, useEffect, useRef, useState } from 'react'
import { ThumbnailPriorityQueue, type ThumbnailPriority } from '../../artifacts/thumbnail-priority-queue'

export interface AttachmentThumbnailBytes {
  bytes: Uint8Array<ArrayBuffer>
  mimeType: string
  width: number
  height: number
  thumbWidth: number
  thumbHeight: number
}

export interface AttachmentThumbnailRequest {
  key: string
  source: number
  priority: ThumbnailPriority
  signal: AbortSignal
  read: (requestId: string, signal: AbortSignal) => Promise<AttachmentThumbnailBytes>
}

interface CachedThumbnail {
  blob: Blob
  url?: string
  users: number
  cached: boolean
  width: number
  height: number
  decodedBytes: number
}

interface InflightThumbnail {
  promise: Promise<CachedThumbnail>
  waiters: number
  cancel: () => void
  promote: (priority: ThumbnailPriority) => void
}

export interface AttachmentThumbnailLease {
  url: string
  width: number
  height: number
}

export interface AttachmentThumbnailStoreOptions {
  cancel: (requestId: string) => Promise<unknown>
  maxEntries?: number
  maxBytes?: number
  /** Encoded bytes + decoded RGBA estimate, not a claim about actual GPU usage. */
  maxDecodedBytes?: number
}

const mib = 1024 * 1024

/** One scheduler/cache for every workspace thumbnail consumer. Only the bytes
 * returned by the bounded main-process thumbnail endpoint enter this cache. */
export class AttachmentThumbnailStore {
  private readonly cache = new Map<string, CachedThumbnail>()
  private readonly leases = new Map<string, CachedThumbnail>()
  private readonly inflight = new Map<string, InflightThumbnail>()
  private readonly queue: ThumbnailPriorityQueue
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxDecodedBytes: number
  private source = -1
  private bytes = 0
  private decodedBytes = 0
  private sequence = 0

  constructor(private readonly options: AttachmentThumbnailStoreOptions, queue = new ThumbnailPriorityQueue()) {
    this.queue = queue
    this.maxEntries = options.maxEntries ?? 200
    this.maxBytes = options.maxBytes ?? 48 * mib
    this.maxDecodedBytes = options.maxDecodedBytes ?? 128 * mib
  }

  async acquire(request: AttachmentThumbnailRequest): Promise<AttachmentThumbnailLease> {
    request.signal.throwIfAborted()
    this.resetForSource(request.source)
    const entry = await this.load(request)
    request.signal.throwIfAborted()
    // A cache hit resolves in a microtask too: another consumer may switch the
    // source and evict this entry before its waiter resumes.
    if (this.source !== request.source) throw new DOMException('工作区连接已变化', 'AbortError')
    entry.users++
    entry.url ??= URL.createObjectURL(entry.blob)
    this.leases.set(entry.url, entry)
    return { url: entry.url, width: entry.width, height: entry.height }
  }

  release(lease: AttachmentThumbnailLease): void {
    const entry = this.leases.get(lease.url)
    if (!entry || entry.users <= 0) return
    entry.users--
    this.trimCache()
    // Keep the bounded Blob cache, not unused Blob URLs/decoded DOM references.
    // A later cache hit creates a fresh URL from the still-retained Blob.
    if (!entry.users && entry.url) {
      URL.revokeObjectURL(entry.url)
      this.leases.delete(entry.url)
      entry.url = undefined
    }
    this.revokeWhenUnused(entry)
  }

  peek(key: string, source: number): string | null {
    if (source !== this.source) return null
    const entry = this.cache.get(key)
    return entry?.users ? entry.url ?? null : null
  }

  promote(key: string, priority: ThumbnailPriority): void {
    this.inflight.get(key)?.promote(priority)
  }

  invalidate(key: string): void {
    const entry = this.cache.get(key)
    if (entry) this.evict(key, entry)
  }

  clear(): void {
    for (const [key, entry] of this.cache) this.evict(key, entry)
    for (const pending of this.inflight.values()) pending.cancel()
    this.inflight.clear()
    this.source = -1
  }

  private resetForSource(source: number): void {
    if (source === this.source) return
    for (const [key, entry] of this.cache) this.evict(key, entry)
    for (const pending of this.inflight.values()) pending.cancel()
    this.inflight.clear()
    this.source = source
  }

  private cached(key: string): CachedThumbnail | undefined {
    const entry = this.cache.get(key)
    if (entry) { this.cache.delete(key); this.cache.set(key, entry) }
    return entry
  }

  private evict(key: string, entry: CachedThumbnail): void {
    if (this.cache.get(key) !== entry) return
    this.cache.delete(key)
    this.bytes -= entry.blob.size
    this.decodedBytes -= entry.decodedBytes
    entry.cached = false
    this.revokeWhenUnused(entry)
  }

  private trimCache(): void {
    for (const [key, entry] of this.cache) {
      const withinBudget = this.cache.size <= this.maxEntries && this.bytes <= this.maxBytes && this.decodedBytes <= this.maxDecodedBytes
      if (withinBudget || (this.cache.size === 1 && entry.users > 0)) break
      this.evict(key, entry)
    }
  }

  private revokeWhenUnused(entry: CachedThumbnail): void {
    if (!entry.cached && !entry.users && entry.url) {
      URL.revokeObjectURL(entry.url)
      this.leases.delete(entry.url)
      entry.url = undefined
    }
  }

  private async load(request: AttachmentThumbnailRequest): Promise<CachedThumbnail> {
    const hit = this.cached(request.key)
    if (hit) return hit
    let pending = this.inflight.get(request.key)
    if (!pending) {
      const controller = new AbortController()
      const requestId = `workspace-thumb-${++this.sequence}`
      const cancel = (): void => {
        if (controller.signal.aborted) return
        controller.abort(new DOMException('工作区缩略图读取已取消', 'AbortError'))
        void this.options.cancel(requestId).catch(() => undefined)
      }
      const queued = this.queue.run(controller.signal, request.priority, async () => {
        const cached = this.cached(request.key)
        if (cached) return cached
        const loaded = await request.read(requestId, controller.signal)
        controller.signal.throwIfAborted()
        if (this.source !== request.source) throw new DOMException('工作区连接已变化', 'AbortError')
        const thumbWidth = loaded.thumbWidth || loaded.width
        const thumbHeight = loaded.thumbHeight || loaded.height
        if (!Number.isSafeInteger(thumbWidth) || !Number.isSafeInteger(thumbHeight) || thumbWidth <= 0 || thumbHeight <= 0) {
          throw new Error('缩略图尺寸无效')
        }
        const entry: CachedThumbnail = {
          blob: new Blob([loaded.bytes], { type: loaded.mimeType }), users: 0, cached: true,
          width: loaded.width, height: loaded.height, decodedBytes: thumbWidth * thumbHeight * 4
        }
        this.cache.set(request.key, entry)
        this.bytes += entry.blob.size
        this.decodedBytes += entry.decodedBytes
        // An oversize decoded image may remain while actually displayed, but is
        // never retained after its last viewer releases it.
        this.trimCache()
        return entry
      })
      pending = { promise: queued.result, waiters: 0, cancel, promote: queued.promote }
      this.inflight.set(request.key, pending)
      const clear = (): void => { if (this.inflight.get(request.key) === pending) this.inflight.delete(request.key) }
      queued.result.then(clear, clear)
    }
    const active = pending
    active.promote(request.priority)
    return await new Promise<CachedThumbnail>((resolve, reject) => {
      let settled = false
      const release = (): void => {
        if (settled) return
        settled = true
        request.signal.removeEventListener('abort', abort)
        active.waiters--
        if (!active.waiters && this.inflight.get(request.key) === active) {
          active.cancel()
          this.inflight.delete(request.key)
        }
      }
      const abort = (): void => { release(); reject(request.signal.reason) }
      if (request.signal.aborted) { reject(request.signal.reason); return }
      active.waiters++
      request.signal.addEventListener('abort', abort, { once: true })
      active.promise.then(value => { if (!settled) { release(); resolve(value) } },
        error => { if (!settled) { release(); reject(error) } })
    })
  }
}

/** Missing files and cancellation are stable; a temporary transport/service
 * failure earns one delayed retry, while manual retry remains available. */
export function isRetryableAttachmentThumbnailError(message: string): boolean {
  return /(?:暂时(?:无法|不可用)|超时|网络|fetch|socket|ECONN|ETIMEDOUT|time[ -]?out|HTTP (?:408|429|5\d\d)|图片解码组件不可用)/i.test(message) &&
    !/(?:已取消|已变化|连接已变化)/.test(message)
}

export function attachmentThumbnailErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : ''
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || '缩略图加载失败'
}

export function isAttachmentThumbnailAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export const MAX_ATTACHMENT_THUMBNAIL_RETRIES = 3
export const ATTACHMENT_THUMBNAIL_RETRY_DELAY_MS = 1000

/** Retries belong to the consumer and are cancelled with it; any load failure
 * retries up to `maxRetries` times (default 3) with a 1s delay while mounted. */
export async function readWithBoundedAttachmentThumbnailRetry<T>(read: () => Promise<T>, signal: AbortSignal,
  retryDelay = ATTACHMENT_THUMBNAIL_RETRY_DELAY_MS, maxRetries = MAX_ATTACHMENT_THUMBNAIL_RETRIES): Promise<T> {
  const limit = Math.max(0, Math.floor(maxRetries))
  for (let retries = 0; ; retries++) {
    try { return await read() } catch (error) {
      signal.throwIfAborted()
      if (retries >= limit) throw error
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, retryDelay)
      const abort = (): void => { clearTimeout(timer); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
}

/** The expanded near root intersects before the real viewport does. Two
 * observers preserve that distinction instead of treating every near hit as visible. */
export function observeAttachmentThumbnailPriority(element: Element, rootMargin: string,
  update: (priority: ThumbnailPriority | null) => void): () => void {
  let visible = false, near = false
  const publish = (): void => update(visible ? 'visible' : near ? 'near' : null)
  const viewport = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; publish() })
  const proximity = new IntersectionObserver(([entry]) => { near = entry.isIntersecting; publish() }, { rootMargin })
  viewport.observe(element)
  proximity.observe(element)
  return () => { viewport.disconnect(); proximity.disconnect(); update(null) }
}

export function useSharedAttachmentThumbnail(store: AttachmentThumbnailStore, request: {
  key: string; source: number; read: (requestId: string, signal: AbortSignal) => Promise<AttachmentThumbnailBytes>
} | null, priority: ThumbnailPriority | null): {
  src: string | null; error?: string; loading: boolean; retry: () => void
} {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; attempt: number; src?: string; error?: string }>()
  const held = useRef<{ store: AttachmentThumbnailStore; lease: AttachmentThumbnailLease } | undefined>(undefined)
  const priorityRef = useRef<ThumbnailPriority | null>(priority)
  const key = request?.key, source = request?.source
  const read = request?.read
  const active = priority !== null
  const release = useCallback((): void => {
    if (!held.current) return
    held.current.store.release(held.current.lease)
    held.current = undefined
  }, [])
  useEffect(() => release, [key, source, attempt, release])
  useEffect(() => {
    priorityRef.current = priority
    if (key && priority) store.promote(key, priority)
  }, [store, key, priority])
  useEffect(() => {
    if (!key || source === undefined || !read || !active) return
    const requestKey = key, requestSource = source, requestRead = read
    const controller = new AbortController()
    const load = (): void => {
      void readWithBoundedAttachmentThumbnailRetry(() => store.acquire({ key: requestKey, source: requestSource,
        priority: priorityRef.current ?? 'near', signal: controller.signal, read: requestRead }), controller.signal).then(lease => {
        if (controller.signal.aborted) { store.release(lease); return }
        release()
        held.current = { store, lease }
        setLoaded({ key: requestKey, attempt, src: lease.url })
      }, error => {
        if (controller.signal.aborted) return
        setLoaded({ key: requestKey, attempt, error: attachmentThumbnailErrorMessage(error) })
      })
    }
    load()
    return () => {
      controller.abort()
      release()
      // A later cache hit may create a new URL for the same retained Blob. Do
      // not briefly put the just-revoked URL back while re-entering the viewport.
      setLoaded(undefined)
    }
  }, [store, key, source, read, active, attempt, release])
  const retry = useCallback(() => { if (key) store.invalidate(key); setAttempt(value => value + 1) }, [store, key])
  const settled = key && loaded?.key === key && loaded.attempt === attempt ? loaded : undefined
  return { src: priority ? settled?.src ?? null : null, error: priority ? settled?.error : undefined,
    loading: Boolean(request && priority && !settled), retry }
}
