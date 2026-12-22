import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

interface StoredKvEnvelope {
  schemaVersion: 1
  key: string
  updatedAt: number
  value: unknown
}

interface PendingMutation {
  kind: 'set' | 'delete'
  value?: unknown
  updatedAt: number
  timer: ReturnType<typeof setTimeout> | null
}

const DEFAULT_DEBOUNCE_MS = 300
const MAX_KEY_LENGTH = 512

function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

function isSafeKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH
}

/**
 * Off-thread asynchronous debounced KV store hosted inside `utilityProcess`.
 *
 * Offloads large-object `JSON.stringify` and disk persistence away from the renderer's
 * synchronous `localStorage` (Chromium LevelDB), coalescing rapid writes per key and
 * committing atomically via temp-file + rename.
 */
export class UtilityKvStore {
  private baseDir: string | null = null
  private dirReadyPromise: Promise<void> | null = null
  private readonly cache = new Map<string, unknown>()
  private readonly pending = new Map<string, PendingMutation>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly debounceMs: number
  private disposed = false

  constructor(options?: { baseDir?: string; debounceMs?: number }) {
    this.debounceMs = Math.max(0, options?.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    if (options?.baseDir) {
      this.configure(options.baseDir)
    }
  }

  configure(baseDir: string): void {
    const trimmed = baseDir.trim()
    if (!trimmed) return
    if (this.baseDir === trimmed) return
    this.baseDir = trimmed
    this.dirReadyPromise = null
  }

  set(key: string, value: unknown): void {
    if (this.disposed || !isSafeKey(key)) return
    this.cache.set(key, value)
    this.schedule(key, { kind: 'set', value, updatedAt: Date.now(), timer: null })
  }

  delete(key: string): void {
    if (this.disposed || !isSafeKey(key)) return
    this.cache.delete(key)
    this.schedule(key, { kind: 'delete', updatedAt: Date.now(), timer: null })
  }

  async getAll(): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {}
    if (this.baseDir) {
      try {
        await this.ensureDir()
        const files = await readdir(this.baseDir)
        await Promise.all(
          files.map(async (name) => {
            if (!name.endsWith('.json')) return
            try {
              const raw = await readFile(join(this.baseDir!, name), 'utf8')
              const parsed = JSON.parse(raw) as Partial<StoredKvEnvelope>
              if (
                parsed &&
                parsed.schemaVersion === 1 &&
                isSafeKey(parsed.key) &&
                'value' in parsed
              ) {
                result[parsed.key] = parsed.value
                if (!this.cache.has(parsed.key) && !this.pending.has(parsed.key)) {
                  this.cache.set(parsed.key, parsed.value)
                }
              }
            } catch {
              // Ignore corrupted or concurrently-replaced entries; individual files stay isolated.
            }
          })
        )
      } catch {
        // Directory may not exist yet or be inaccessible; return in-memory overlay below.
      }
    }
    // Overlay any newer in-memory/pending mutations on top of disk snapshot.
    for (const [key, value] of this.cache.entries()) {
      result[key] = value
    }
    for (const [key, mutation] of this.pending.entries()) {
      if (mutation.kind === 'delete') delete result[key]
      else result[key] = mutation.value
    }
    return result
  }

  async flush(): Promise<void> {
    const keys = [...this.pending.keys()]
    for (const key of keys) {
      const mutation = this.pending.get(key)
      if (!mutation) continue
      if (mutation.timer) {
        clearTimeout(mutation.timer)
        mutation.timer = null
      }
      this.commitKey(key)
    }
    while (this.inFlight.size > 0 || this.pending.size > 0) {
      for (const key of [...this.pending.keys()]) {
        const mutation = this.pending.get(key)
        if (mutation?.timer) {
          clearTimeout(mutation.timer)
          mutation.timer = null
        }
        if (!this.inFlight.has(key)) this.commitKey(key)
      }
      if (this.inFlight.size === 0) break
      await Promise.allSettled([...this.inFlight.values()])
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const mutation of this.pending.values()) {
      if (mutation.timer) {
        clearTimeout(mutation.timer)
        mutation.timer = null
      }
    }
    await this.flush()
    this.cache.clear()
    this.pending.clear()
  }

  private schedule(key: string, next: PendingMutation): void {
    const existing = this.pending.get(key)
    if (existing?.timer) {
      clearTimeout(existing.timer)
    }
    this.pending.set(key, next)
    if (this.debounceMs === 0) {
      this.commitKey(key)
      return
    }
    next.timer = setTimeout(() => {
      next.timer = null
      this.commitKey(key)
    }, this.debounceMs)
    next.timer.unref?.()
  }

  private commitKey(key: string): void {
    if (!this.baseDir) return
    if (this.inFlight.has(key)) return
    const mutation = this.pending.get(key)
    if (!mutation) return
    if (mutation.timer) {
      clearTimeout(mutation.timer)
      mutation.timer = null
    }
    this.pending.delete(key)

    const task = this.persistMutation(key, mutation)
      .catch(() => {
        // Non-fatal: in-memory state remains intact; next mutation retries cleanly.
      })
      .finally(() => {
        this.inFlight.delete(key)
        if (this.pending.has(key) && !this.pending.get(key)?.timer) {
          this.commitKey(key)
        }
      })
    this.inFlight.set(key, task)
  }

  private async ensureDir(): Promise<void> {
    if (!this.baseDir) return
    if (!this.dirReadyPromise) {
      this.dirReadyPromise = mkdir(this.baseDir, { recursive: true }).then(() => undefined)
    }
    await this.dirReadyPromise
  }

  private async persistMutation(key: string, mutation: PendingMutation): Promise<void> {
    if (!this.baseDir) return
    await this.ensureDir()
    const targetPath = join(this.baseDir, `${hashKey(key)}.json`)
    if (mutation.kind === 'delete') {
      try {
        await unlink(targetPath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'ENOENT') throw error
      }
      return
    }

    const envelope: StoredKvEnvelope = {
      schemaVersion: 1,
      key,
      updatedAt: mutation.updatedAt,
      value: mutation.value
    }
    const serialized = JSON.stringify(envelope)
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(tmpPath, serialized, 'utf8')
    try {
      await rename(tmpPath, targetPath)
    } catch (error) {
      await unlink(tmpPath).catch(() => {})
      throw error
    }
  }
}
