import type { FinalResultItem } from '@shared/final-result'
import { getEngineStorageKey } from '@renderer/core/engine/source'

const STORAGE_PREFIX = 'aether:videoThumbnails:'
const MAX_CACHE_ENTRIES = 64
const MAX_CACHE_CHARS = 512 * 1024
const FRAME_DATA_PREFIX = 'data:image/webp;base64,'

type ThumbnailStorage = Pick<Storage, 'getItem' | 'setItem'>

type CacheItem = Pick<FinalResultItem, 'mediaAssetId' | 'sha256' | 'mimeType'>

/** Immutable assets are identified by id + content hash, so a cached frame stays
 * valid across runs, windows and app restarts on the same engine endpoint. */
export function videoThumbnailCacheKey(item: Pick<FinalResultItem, 'mediaAssetId' | 'sha256'>, sessionId: string): string {
  return JSON.stringify([sessionId, item.mediaAssetId ?? '', item.sha256])
}

function defaultStorage(): ThumbnailStorage | null {
  try { return globalThis.localStorage ?? null } catch { return null }
}

function storageKey(namespace: string): string {
  return STORAGE_PREFIX + encodeURIComponent(namespace)
}

function readEntries(store: ThumbnailStorage, key: string): Map<string, string> {
  const entries = new Map<string, string>()
  let raw: string | null = null
  try { raw = store.getItem(key) } catch { return entries }
  if (!raw) return entries
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return entries
    for (const [entryKey, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.startsWith(FRAME_DATA_PREFIX)) entries.set(entryKey, value)
    }
  } catch { /* a corrupt cache is treated as empty and rewritten on next capture */ }
  return entries
}

/** Restore previously captured first frames so re-entering a conversation shows
 * thumbnails immediately instead of waiting for each video to be selected again. */
export function loadVideoThumbnails(items: readonly CacheItem[], sessionId: string, store: ThumbnailStorage | null = defaultStorage(),
  namespace = getEngineStorageKey()): Map<string, string> {
  const result = new Map<string, string>()
  if (!store) return result
  const entries = readEntries(store, storageKey(namespace))
  if (!entries.size) return result
  for (const item of items) {
    if (!item.mediaAssetId || !item.mimeType.toLowerCase().startsWith('video/')) continue
    const key = videoThumbnailCacheKey(item, sessionId)
    const frame = entries.get(key)
    if (frame) result.set(key, frame)
  }
  return result
}

/** Frames are tiny bounded WebP data URLs; FIFO keeps the cache within budget. */
export function saveVideoThumbnail(key: string, dataUrl: string, store: ThumbnailStorage | null = defaultStorage(),
  namespace = getEngineStorageKey()): void {
  if (!store || !key || !dataUrl.startsWith(FRAME_DATA_PREFIX)) return
  const entries = readEntries(store, storageKey(namespace))
  entries.delete(key)
  entries.set(key, dataUrl)
  let chars = 0
  for (const value of entries.values()) chars += value.length
  while (entries.size > MAX_CACHE_ENTRIES || chars > MAX_CACHE_CHARS) {
    const oldest = entries.keys().next()
    if (oldest.done) break
    chars -= entries.get(oldest.value)!.length
    entries.delete(oldest.value)
  }
  try { store.setItem(storageKey(namespace), JSON.stringify(Object.fromEntries(entries))) } catch { /* quota or privacy mode */ }
}
