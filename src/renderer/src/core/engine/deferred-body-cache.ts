import { subscribeEngineSource } from './source'
export interface DeferredBodyCacheOptions<T> {
  maxEntries?: number
  maxBytes?: number
  estimateBytes?: (value: T) => number
}

interface DeferredBodyCacheEntry<T> {
  value?: T
  pending?: Promise<T>
  estimatedBytes: number
}

const DEFAULT_MAX_ENTRIES = 48
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024
const MIN_ESTIMATED_BYTES = 1

/**
 * Bounded LRU cache for history bodies that were intentionally omitted from
 * the display snapshot.  The cache owns both completed values and in-flight
 * loads so virtualized rows do not issue duplicate body requests when they are
 * mounted, unmounted, and mounted again.
 */
export class DeferredBodyCache<T> {
  private readonly entries = new Map<string, DeferredBodyCacheEntry<T>>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly estimateBytes: (value: T) => number
  private totalEstimatedBytes = 0
  private readonly listeners = new Set<() => void>()

  constructor(options: DeferredBodyCacheOptions<T> = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
    this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES)
    this.estimateBytes = options.estimateBytes ?? (() => MIN_ESTIMATED_BYTES)
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry || entry.value === undefined) return undefined
    this.touch(key, entry)
    return entry.value
  }

  /**
   * Return an existing value or share an in-flight request. Failed requests
   * are removed immediately, so a later viewport mount can retry normally.
   */
  load(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.entries.get(key)
    if (existing?.value !== undefined) {
      this.touch(key, existing)
      return Promise.resolve(existing.value)
    }
    if (existing?.pending) return existing.pending

    const entry: DeferredBodyCacheEntry<T> = { estimatedBytes: 0 }
    this.entries.set(key, entry)
    this.evict(key)
    entry.pending = Promise.resolve().then(loader).then(value => {
      if (this.entries.get(key) !== entry) return value
      const estimatedBytes = Math.max(MIN_ESTIMATED_BYTES, this.estimateBytes(value))
      if (estimatedBytes > this.maxBytes) {
        this.entries.delete(key)
        return value
      }
      entry.value = value
      entry.pending = undefined
      entry.estimatedBytes = estimatedBytes
      this.totalEstimatedBytes += estimatedBytes
      this.touch(key, entry)
      this.evict(key)
      this.notify()
      return value
    }, error => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
      throw error
    })
    return entry.pending
  }

  invalidate(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.remove(key, entry)
    this.notify()
  }

  clear(): void {
    if (!this.entries.size && this.totalEstimatedBytes === 0) return
    this.entries.clear()
    this.totalEstimatedBytes = 0
    this.notify()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  stats(): { size: number; estimatedBytes: number; pending: number; keys: string[] } {
    let pending = 0
    for (const entry of this.entries.values()) if (entry.pending) pending++
    return {
      size: this.entries.size,
      estimatedBytes: this.totalEstimatedBytes,
      pending,
      keys: [...this.entries.keys()]
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  private touch(key: string, entry: DeferredBodyCacheEntry<T>): void {
    if (this.entries.get(key) !== entry) return
    this.entries.delete(key)
    this.entries.set(key, entry)
  }

  private remove(key: string, entry: DeferredBodyCacheEntry<T>): void {
    if (this.entries.get(key) !== entry) return
    this.entries.delete(key)
    this.totalEstimatedBytes -= entry.estimatedBytes
  }

  private evict(protectedKey?: string): void {
    while (this.entries.size > this.maxEntries || (this.totalEstimatedBytes > this.maxBytes && this.entries.size > 1)) {
      const oldest = this.entries.keys().next().value
      if (typeof oldest !== 'string') break
      if (oldest === protectedKey && this.entries.size > 1) {
        const entry = this.entries.get(oldest)
        if (entry) this.touch(oldest, entry)
        continue
      }
      const entry = this.entries.get(oldest)
      if (!entry) continue
      this.remove(oldest, entry)
    }
  }
}

export interface DeferredContentDescriptor {
  sessionId: string
  messageIds: readonly string[]
  bytes: number
}

export interface DeferredMessageContent {
  content: string
  thinking: string
}

export interface CachedDeferredMessageContent extends DeferredMessageContent {
  /** True only when every message id in the descriptor is already cached. */
  complete: boolean
}

interface DeferredBodyPart {
  role: string
  content: string
  thinking: string
}

const deferredBodyCache = new DeferredBodyCache<DeferredBodyPart>({
  maxEntries: 64,
  maxBytes: 24 * 1024 * 1024,
  estimateBytes: value => 512 + (value.content.length + value.thinking.length) * 2
})

function deferredBodyKey(source: number, deferred: DeferredContentDescriptor, messageId: string): string {
  return JSON.stringify([source, deferred.sessionId, deferred.bytes, messageId])
}

function combineDeferredBodyParts(parts: readonly DeferredBodyPart[]): DeferredMessageContent {
  return {
    content: parts.filter(row => row.role === 'user' || row.role === 'assistant')
      .map(row => row.content).filter(Boolean).join('\n\n'),
    thinking: parts.map(row => row.thinking).join('')
  }
}

/**
 * Read already-loaded deferred parts without starting a network request. The
 * search controller uses this to see the same body that MessageContent has
 * already rendered locally.
 */
export function getCachedDeferredMessageContent(
  deferred: DeferredContentDescriptor,
  source: number
): CachedDeferredMessageContent | undefined {
  const parts = deferred.messageIds.map(messageId =>
    deferredBodyCache.get(deferredBodyKey(source, deferred, messageId))
  )
  if (!parts.some(Boolean)) return undefined
  const present = parts.filter((part): part is DeferredBodyPart => Boolean(part))
  return { ...combineDeferredBodyParts(present), complete: present.length === parts.length }
}

export function subscribeDeferredBodyCache(listener: () => void): () => void {
  return deferredBodyCache.subscribe(listener)
}

/** Read one deferred turn body through the shared bounded cache. */
export async function loadDeferredMessageContent(
  deferred: DeferredContentDescriptor,
  source: number,
  loadBody: (sessionId: string, messageId: string) => Promise<{
    role?: string
    content?: unknown
    reasoningContent?: unknown
  }>,
  extractText: (value: unknown) => string
): Promise<DeferredMessageContent> {
  const rows = await Promise.all(deferred.messageIds.map(messageId => deferredBodyCache.load(
    deferredBodyKey(source, deferred, messageId),
    async () => {
      const row = await loadBody(deferred.sessionId, messageId)
      return {
        role: row.role ?? '',
        content: extractText(row.content),
        thinking: typeof row.reasoningContent === 'string' ? row.reasoningContent : ''
      }
    }
  )))
  return combineDeferredBodyParts(rows)
}

export function deferredMessageBodyCacheStats(): ReturnType<typeof deferredBodyCache.stats> {
  return deferredBodyCache.stats()
}

export function clearDeferredMessageBodyCache(): void {
  deferredBodyCache.clear()
}

// A restarted or switched engine may reuse message ids. Drop bodies from the
// previous transport immediately instead of waiting for LRU eviction.
subscribeEngineSource(() => deferredBodyCache.clear())
