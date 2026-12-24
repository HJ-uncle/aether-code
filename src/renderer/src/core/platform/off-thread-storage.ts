/**
 * Off-thread asynchronous KV mirror for large/high-frequency conversation stores.
 *
 * When `window.aether.storage` (backed by Electron's `utilityProcess` over a direct
 * `MessagePort`) is connected:
 * - Writes update an in-memory mirror immediately and post the raw JS object straight
 *   to `utilityProcess`, avoiding BOTH main-thread `JSON.stringify` and blocking
 *   Chromium `localStorage` (LevelDB) synchronous I/O.
 * - Legacy `localStorage` entries are migrated transparently on first read and pruned
 *   once persisted to `utilityProcess`, shrinking Chromium LevelDB over time.
 * - When `utilityProcess` is unavailable (browser/unit tests or crash cooldown), reads
 *   and writes gracefully fall back to `localStorage` with identical semantics.
 */

const memoryMirror = new Map<string, unknown>()
const writtenThisSession = new Set<string>()
const prunedLegacyKeys = new Set<string>()
const hydrateListeners = new Set<(hydratedKeys: ReadonlySet<string>) => void>()

let lifecycleBound = false
let hydration: Promise<boolean> | undefined
let hydratedFromUtility = false

function storageBridge():
  | {
      set: (key: string, value: unknown) => boolean
      delete: (key: string) => boolean
      flush: () => void
      loadAll: () => Promise<{ ok: boolean; entries: Record<string, unknown> }>
      isAvailable: () => boolean
    }
  | undefined {
  if (typeof window === 'undefined') return undefined
  return window.aether?.storage
}

function isOffThreadActive(): boolean {
  const bridge = storageBridge()
  return Boolean(bridge && bridge.isAvailable())
}

function pruneLegacyLocalStorageKey(key: string): void {
  if (prunedLegacyKeys.has(key)) return
  prunedLegacyKeys.add(key)
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(key) !== null) {
      localStorage.removeItem(key)
    }
  } catch {
    // Non-fatal: legacy copy cleanup is best-effort.
  }
}

export function bindOffThreadStorageLifecycle(): void {
  if (lifecycleBound || typeof window === 'undefined') return
  lifecycleBound = true
  const flush = (): void => {
    storageBridge()?.flush()
  }
  window.addEventListener('pagehide', flush)
  window.addEventListener('beforeunload', flush)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flush()
  })
}

/** No bridge means a synchronous localStorage-only client. A pending or failed
 * desktop read is different: publishing a default Home would replace real tasks. */
export function isOffThreadStorageReady(): boolean {
  return hydratedFromUtility || typeof storageBridge()?.loadAll !== 'function'
}

export function hydrateOffThreadStorage(): Promise<boolean> {
  if (hydration) return hydration
  const bridge = storageBridge()
  if (!bridge || typeof bridge.loadAll !== 'function') return Promise.resolve(true)
  bindOffThreadStorageLifecycle()
  // The renderer preloads this store. Later callers must join that same read,
  // not treat a read that merely started as an already-restored session list.
  hydration = Promise.resolve()
    .then(() => bridge.loadAll())
    .then((result) => {
      if (!result?.ok || !result.entries || typeof result.entries !== 'object') return false
      hydratedFromUtility = true
      const hydratedKeys = new Set<string>()
      for (const [key, value] of Object.entries(result.entries)) {
        if (writtenThisSession.has(key)) continue
        memoryMirror.set(key, value)
        hydratedKeys.add(key)
        pruneLegacyLocalStorageKey(key)
      }
      if (hydratedKeys.size > 0) {
        for (const listener of hydrateListeners) {
          try {
            listener(hydratedKeys)
          } catch {
            // Isolate listener failures during hydration.
          }
        }
      }
      return true
    })
    .catch(() => false)
    .then(ready => {
      if (!ready) hydration = undefined
      return ready
    })
  return hydration
}

/**
 * Subscribe to asynchronous startup hydration from `utilityProcess`.
 * Returns an unsubscribe function.
 */
export function onOffThreadStorageHydrated(
  listener: (hydratedKeys: ReadonlySet<string>) => void
): () => void {
  hydrateListeners.add(listener)
  return () => {
    hydrateListeners.delete(listener)
  }
}

/**
 * Read a persisted JSON value synchronously.
 * - Uses in-memory mirror when `utilityProcess` off-thread storage is active or already hydrated.
 * - Falls back to `localStorage.getItem` for first-time legacy migration or unit-test environments.
 */
export function readOffThreadJson(key: string): unknown {
  if ((isOffThreadActive() || hydratedFromUtility) && memoryMirror.has(key)) {
    return memoryMirror.get(key)
  }
  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(key)
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (isOffThreadActive() || hydratedFromUtility) {
      memoryMirror.set(key, parsed)
    }
    return parsed
  } catch {
    return undefined
  }
}

/**
 * Persist a JSON-serializable object off the renderer main thread when `utilityProcess`
 * is available, falling back to `localStorage.setItem` otherwise.
 */
export function writeOffThreadJson(key: string, value: unknown): void {
  bindOffThreadStorageLifecycle()
  memoryMirror.set(key, value)
  writtenThisSession.add(key)

  const bridge = storageBridge()
  if (bridge && bridge.isAvailable() && bridge.set(key, value)) {
    pruneLegacyLocalStorageKey(key)
    return
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(value))
    }
  } catch {
    // Storage quota or restricted environment: in-memory mirror stays intact.
  }
}

export function deleteOffThreadKey(key: string): void {
  memoryMirror.delete(key)
  writtenThisSession.add(key)
  const bridge = storageBridge()
  if (bridge && bridge.isAvailable()) {
    bridge.delete(key)
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key)
    }
  } catch {
    // Ignore storage removal errors.
  }
}

export function flushOffThreadStorage(): void {
  storageBridge()?.flush()
}

/** Test-only helper to clear in-memory mirror state between isolated test cases. */
export function resetOffThreadStorageForTests(): void {
  memoryMirror.clear()
  writtenThisSession.clear()
  prunedLegacyKeys.clear()
  hydration = undefined
  hydratedFromUtility = false
}

// Kick off non-blocking hydration on module load in Electron renderer.
void hydrateOffThreadStorage()
