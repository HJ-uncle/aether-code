import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  hydrateOffThreadStorage,
  isOffThreadStorageReady,
  onOffThreadStorageHydrated,
  readOffThreadJson,
  resetOffThreadStorageForTests,
  writeOffThreadJson
} from '../../core/platform/off-thread-storage'
import { buildVirtualLogLines, computeVirtualLogRange } from '../VirtualLog'

function createMemoryStorage(): {
  storage: Storage
  setItemSpy: ReturnType<typeof vi.fn>
} {
  const map = new Map<string, string>()
  const setItemSpy = vi.fn((key: string, value: string) => {
    map.set(key, String(value))
  })
  const storage = {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: setItemSpy
  } as unknown as Storage
  return { storage, setItemSpy }
}

describe('P1 Stage 3: off-thread storage & virtual log primitives', () => {
  let memory: ReturnType<typeof createMemoryStorage>

  beforeEach(() => {
    memory = createMemoryStorage()
    vi.stubGlobal('localStorage', memory.storage)
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    })
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    })
    resetOffThreadStorageForTests()
  })

  afterEach(() => {
    resetOffThreadStorageForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('offloads writes to window.aether.storage, prunes legacy localStorage copies, and hydrates safely', async () => {
    const remoteSet = vi.fn(() => true)
    const remoteDelete = vi.fn(() => true)
    const remoteFlush = vi.fn()
    const remoteLoadAll = vi.fn(async () => ({
      ok: true,
      entries: {
        'aether:hydrated-key': { count: 42 },
        'aether:session-written': { stale: true }
      }
    }))

    // Seed a legacy localStorage entry before off-thread storage connects.
    localStorage.setItem('aether:legacy-key', JSON.stringify({ migrated: true }))
    memory.setItemSpy.mockClear()

    ;(window as unknown as { aether: unknown }).aether = {
      storage: {
        set: remoteSet,
        delete: remoteDelete,
        flush: remoteFlush,
        loadAll: remoteLoadAll,
        isAvailable: () => true
      }
    }

    // Legacy read migrates seamlessly.
    expect(readOffThreadJson('aether:legacy-key')).toEqual({ migrated: true })

    // Writing goes straight to utilityProcess without invoking blocking localStorage.setItem
    // and removes the legacy localStorage copy.
    writeOffThreadJson('aether:legacy-key', { migrated: true, version: 2 })
    writeOffThreadJson('aether:session-written', { fresh: true })
    expect(remoteSet).toHaveBeenCalledWith('aether:legacy-key', { migrated: true, version: 2 })
    expect(memory.setItemSpy).not.toHaveBeenCalled()
    expect(localStorage.getItem('aether:legacy-key')).toBeNull()
    expect(readOffThreadJson('aether:legacy-key')).toEqual({ migrated: true, version: 2 })

    // Startup hydration loads disk keys without clobbering newer in-session writes.
    const hydratedListener = vi.fn()
    const off = onOffThreadStorageHydrated(hydratedListener)
    try {
      await hydrateOffThreadStorage()
      expect(hydratedListener).toHaveBeenCalledTimes(1)
      expect(readOffThreadJson('aether:hydrated-key')).toEqual({ count: 42 })
      expect(readOffThreadJson('aether:session-written')).toEqual({ fresh: true })
    } finally {
      off()
    }
  })

  it('joins the pending session restore before creating a home session and preserves the existing task', async () => {
    const key = 'aether.work.state.v1'
    const old = { tasks: [{ id: 'work-saved' }], activeTaskId: 'work-saved' }
    let complete!: () => void
    const loadAll = vi.fn(() => new Promise<{ ok: boolean; entries: Record<string, unknown> }>(resolve => {
      complete = () => resolve({ ok: true, entries: { [key]: old } })
    }))
    const set = vi.fn(() => true)
    Object.assign(window, { aether: { storage: { loadAll, set, isAvailable: () => true } } })
    const startup = hydrateOffThreadStorage()
    const mount = hydrateOffThreadStorage().then(ready => {
      if (ready) writeOffThreadJson(key, { ...(readOffThreadJson(key) ?? {}), homeSessionId: 'work-home' })
    })
    await Promise.resolve()
    expect(isOffThreadStorageReady()).toBe(false)
    expect(set).not.toHaveBeenCalled()
    expect(loadAll).toHaveBeenCalledTimes(1)
    complete()
    await Promise.all([startup, mount])
    expect(isOffThreadStorageReady()).toBe(true)
    expect(set).toHaveBeenCalledWith(key, { ...old, homeSessionId: 'work-home' })
  })

  it('keeps an unreadable store distinct from an empty one and allows a retry', async () => {
    const loadAll = vi.fn().mockResolvedValueOnce({ ok: false, entries: {} })
      .mockRejectedValueOnce(new Error('temporarily offline'))
      .mockResolvedValueOnce({ ok: true, entries: { saved: 42 } })
    Object.assign(window, { aether: { storage: { loadAll, isAvailable: () => true } } })
    expect(await hydrateOffThreadStorage()).toBe(false)
    expect(await hydrateOffThreadStorage()).toBe(false)
    expect(isOffThreadStorageReady()).toBe(false)
    expect(await hydrateOffThreadStorage()).toBe(true)
    expect(readOffThreadJson('saved')).toBe(42)
    expect(loadAll).toHaveBeenCalledTimes(3)
  })

  it('gracefully falls back to localStorage when utility storage bridge is unavailable', () => {
    expect(isOffThreadStorageReady()).toBe(true)
    writeOffThreadJson('aether:fallback-key', { ok: 1 })
    expect(localStorage.getItem('aether:fallback-key')).toBe('{"ok":1}')
    expect(readOffThreadJson('aether:fallback-key')).toEqual({ ok: 1 })
  })

  it('splits multi-stream command entries into per-line records and bounds virtual log window size', () => {
    const lines = buildVirtualLogLines(undefined, [
      { seq: 1, stream: 'stdout', text: 'line-1\nline-2-part-' },
      { seq: 2, stream: 'stdout', text: 'tail\nline-3' },
      { seq: 3, stream: 'stderr', text: 'err-1\nerr-2' }
    ])
    expect(lines).toEqual([
      { text: 'line-1', stream: 'stdout' },
      { text: 'line-2-part-tail', stream: 'stdout' },
      { text: 'line-3', stream: 'stdout' },
      { text: 'err-1', stream: 'stderr' },
      { text: 'err-2', stream: 'stderr' }
    ])

    // 10,000-line output with 400px viewport & 20px lineHeight renders only ~60 lines.
    const range = computeVirtualLogRange(10_000, 4000, 400, 20, 20)
    expect(range.totalHeight).toBe(200_000)
    expect(range.start).toBe(180)
    expect(range.end).toBe(240)
    expect(range.end - range.start).toBe(60)
    expect(range.offsetY).toBe(3600)
  })
})
