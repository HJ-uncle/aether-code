import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import { RESULT_IMAGE_UNAVAILABLE_MESSAGE } from '@shared/ipc'
import { cancelResultImageThumbnail, readResultImage, readResultImageThumbnail, requestOrThrow } from '@renderer/core/engine/client'
import { assertEngineSource, getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { subscribeSessionPreview, sessionPreviewRevision } from '@renderer/core/workbench/preview-request'
import { decodeFinalResultAsset, MAX_FINAL_RESULT_ASSET_BYTES, type FinalResultAsset } from './final-result-asset'
import { supportsResultImageThumbnail, type ResultImageThumbnail } from './result-image-thumbnail'
import { ThumbnailPriorityQueue, type ThumbnailPriority } from './thumbnail-priority-queue'

interface CacheEntry { promise: Promise<FinalResultAsset>; size: number }
const cache = new Map<string, CacheEntry>()
const CACHE_BYTES = 64 * 1024 * 1024
/** Only auto-upgrade previews to full originals when the file stays bounded. */
export const MAX_INLINE_ORIGINAL_BYTES = 8 * 1024 * 1024
let cacheSource = -1

function assetKey(result: FinalResult, item: FinalResultItem, source: number): string {
  return JSON.stringify([source, result.sessionId, result.turnId, result.runId, item.id, item.assetId, item.sha256, item.size, item.mimeType,
    sessionPreviewRevision(source, result.sessionId, item.path)])
}

function assertPublishedAsset(result: FinalResult, item: FinalResultItem, source: number): void {
  assertEngineSource(source)
  if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_FINAL_RESULT_ASSET_BYTES) throw new Error('交付物大小无效或超过 32 MiB 读取上限')
  if (![...result.items, ...(result.imageInputs ?? [])].some(candidate => candidate.id === item.id && candidate.assetId === item.assetId &&
    candidate.sha256 === item.sha256 && candidate.size === item.size && candidate.mimeType === item.mimeType)) throw new Error('交付物不属于本轮结果')
}

export async function readFinalResultAsset(result: FinalResult, item: FinalResultItem, source = getEngineSource()): Promise<FinalResultAsset> {
  assertPublishedAsset(result, item, source)
  if (cacheSource !== source) { cache.clear(); cacheSource = source }
  const key = assetKey(result, item, source)
  const assertFresh = (): void => {
    assertEngineSource(source)
    if (key !== assetKey(result, item, source)) throw new Error('成果状态已变化，请重新打开')
  }
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key); cache.set(key, cached)
    const asset = await cached.promise
    assertFresh()
    return asset
  }
  const expectedEngine = getExpectedEngine()
  const promise = (async () => {
    if (item.kind === 'image') {
      const bytes = await readResultImage({ sessionId: result.sessionId, runId: result.runId,
        assetId: item.assetId, sha256: item.sha256, size: item.size, mimeType: item.mimeType })
      assertFresh()
      return { bytes: bytes.buffer, mimeType: item.mimeType }
    }
    const response = await requestOrThrow<unknown>({ method: 'GET', path: '/conversation/result-asset',
      query: { sessionId: result.sessionId, runId: result.runId, assetId: item.assetId }, expectedEngine })
    assertEngineSource(source)
    const asset = await decodeFinalResultAsset(response, item)
    assertFresh()
    return asset
  })()
  const entry = { promise, size: item.size * (item.kind === 'image' ? 1 : 3) }
  cache.set(key, entry)
  let retainedBytes = [...cache.values()].reduce((sum, value) => sum + value.size, 0)
  for (const [oldKey, oldEntry] of cache) {
    if (cache.size <= 16 && retainedBytes <= CACHE_BYTES) break
    cache.delete(oldKey); retainedBytes -= oldEntry.size
  }
  try { return await promise } catch (error) {
    if (cache.get(key) === entry) cache.delete(key)
    throw error
  }
}

interface AssetRead { asset?: FinalResultAsset; error?: string; loading: boolean; current: boolean; retry: () => void; source: number }

export function useFinalResultAsset(result: FinalResult, item: FinalResultItem, enabled: boolean): AssetRead {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  useSyncExternalStore(subscribeSessionPreview, () => sessionPreviewRevision(source, result.sessionId, item.path))
  const [ownerSource] = useState(getEngineSource)
  const key = assetKey(result, item, ownerSource)
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; attempt: number; asset?: FinalResultAsset; error?: string }>()
  const current = ownerSource === source
  // The action can stay mounted offscreen without retaining its decoded original.
  if (loaded && (!enabled || !current)) setLoaded(undefined)
  useEffect(() => {
    if (!enabled || !current) return
    let live = true
    void readFinalResultAsset(result, item, ownerSource).then(asset => {
      if (live) setLoaded({ key, attempt, asset })
    }, error => {
      if (live) setLoaded({ key, attempt, error: error instanceof Error ? error.message : '交付物暂时无法加载' })
    })
    return () => { live = false }
  }, [key, attempt, enabled, current, ownerSource])
  const value = enabled && current && loaded?.key === key && loaded.attempt === attempt ? loaded : undefined
  const retry = useCallback(() => {
    cache.delete(key)
    setAttempt(previous => previous + 1)
  }, [key])
  return { asset: value?.asset, error: !current ? '交付物所属连接已变化，请重新打开本轮结果' : value?.error,
    loading: enabled && current && !value, current, retry, source: ownerSource }
}

const THUMBNAIL_COUNT = 200, THUMBNAIL_BYTES = 48 * 1024 * 1024
interface CachedThumbnail extends ResultImageThumbnail { url?: string; users: number; cached: boolean }
interface InflightThumbnail {
  promise: Promise<CachedThumbnail>
  waiters: number
  controller: AbortController
  promote: (next: ThumbnailPriority) => void
  cancel: () => void
}
const thumbnails = new Map<string, CachedThumbnail>()
const authorizedThumbnails = new Map<string, string>()
const inflightThumbnails = new Map<string, InflightThumbnail>()
// 「成果不可用」是引擎侧终态：撤销不会随重试恢复。记录后同一引擎源内不再
// 重复请求，避免组件每次挂载都触发一轮 404；显式重试才清标记再试一次。
const unavailableThumbnails = new Set<string>()
let thumbnailBytes = 0, thumbnailSource = -1, thumbnailRequestSequence = 0
const thumbnailQueue = new ThumbnailPriorityQueue()

function clearInflightThumbnails(): void {
  for (const pending of inflightThumbnails.values()) pending.cancel()
  inflightThumbnails.clear()
}

function revokeThumbnail(entry: CachedThumbnail): void {
  if (!entry.cached && !entry.users && entry.url) {
    URL.revokeObjectURL(entry.url)
    entry.url = undefined
  }
}

function evictThumbnail(key: string, entry: CachedThumbnail): void {
  thumbnails.delete(key)
  thumbnailBytes -= entry.blob.size
  entry.cached = false
  revokeThumbnail(entry)
}

function cachedThumbnail(key: string): CachedThumbnail | undefined {
  const found = thumbnails.get(key)
  if (found) { thumbnails.delete(key); thumbnails.set(key, found) }
  return found
}

async function loadThumbnail(result: FinalResult, item: FinalResultItem, source: number, key: string,
  signal: AbortSignal, fetchMissing: boolean, priority: ThumbnailPriority = 'near'): Promise<CachedThumbnail | undefined> {
  signal.throwIfAborted()
  assertPublishedAsset(result, item, source)
  if (thumbnailSource !== source) {
    for (const [k, entry] of thumbnails) evictThumbnail(k, entry)
    authorizedThumbnails.clear()
    clearInflightThumbnails()
    unavailableThumbnails.clear()
    thumbnailSource = source
  }
  const access = authorizedThumbnails.get(key)
  const hit = access && cachedThumbnail(access)
  if (hit) return hit
  if (unavailableThumbnails.has(key)) throw new Error(RESULT_IMAGE_UNAVAILABLE_MESSAGE)
  if (!fetchMissing) return undefined
  const contentKey = JSON.stringify([source, result.sessionId, item.mimeType, item.size, item.sha256.replace(/^sha256:/i, '').toLowerCase()])
  let pending = inflightThumbnails.get(key)
  if (!pending) {
    const taskController = new AbortController()
    const requestId = `thumb_${++thumbnailRequestSequence}`
    const cancel = (): void => {
      if (taskController.signal.aborted) return
      taskController.abort()
      // Do not leave the actual IPC holding a slot until its 30s timeout.
      void cancelResultImageThumbnail(requestId).catch(() => undefined)
    }
    const queued = thumbnailQueue.run(taskController.signal, priority, async () => {
      const assertFresh = (): void => {
        assertEngineSource(source)
        if (key !== assetKey(result, item, source)) throw new Error('成果状态已变化，请重新打开')
      }
      assertFresh()
      const previous = authorizedThumbnails.get(key)
      const cached = previous && cachedThumbnail(previous)
      if (cached) return cached
      // Matching hashes share display bytes only after each locator has passed its own authorized thumbnail read.
      const loaded = await readResultImageThumbnail({
        requestId,
        sessionId: result.sessionId,
        runId: result.runId,
        assetId: item.assetId,
        mimeType: item.mimeType,
        sha256: item.sha256,
        size: item.size
      }).catch(error => {
        if (error instanceof Error && error.message === RESULT_IMAGE_UNAVAILABLE_MESSAGE) unavailableThumbnails.add(key)
        throw error
      })
      assertFresh()
      const shared = cachedThumbnail(contentKey)
      const entry = shared ?? {
        blob: new Blob([loaded.bytes], { type: loaded.mimeType }),
        width: loaded.width,
        height: loaded.height,
        users: 0,
        cached: true
      }
      if (!shared) { thumbnails.set(contentKey, entry); thumbnailBytes += entry.blob.size }
      for (const [oldKey, oldEntry] of thumbnails) {
        if (thumbnails.size <= THUMBNAIL_COUNT && thumbnailBytes <= THUMBNAIL_BYTES) break
        evictThumbnail(oldKey, oldEntry)
      }
      authorizedThumbnails.delete(key)
      authorizedThumbnails.set(key, contentKey)
      if (authorizedThumbnails.size > 600) authorizedThumbnails.delete(authorizedThumbnails.keys().next().value!)
      return entry
    })
    const inflight: InflightThumbnail = { promise: queued.result, waiters: 0, controller: taskController, promote: queued.promote, cancel }
    inflightThumbnails.set(key, inflight)
    const clearPending = (): void => {
      if (inflightThumbnails.get(key) === inflight) inflightThumbnails.delete(key)
    }
    queued.result.then(clearPending, clearPending)
    pending = inflight
  }
  const activePending = pending
  return await new Promise<CachedThumbnail>((resolve, reject) => {
    let settled = false
    const releaseWaiter = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      activePending.waiters--
      if (activePending.waiters <= 0 && inflightThumbnails.get(key) === activePending) {
        activePending.cancel()
        inflightThumbnails.delete(key)
      }
    }
    const onAbort = (): void => {
      releaseWaiter()
      reject(signal.reason)
    }
    if (signal.aborted) { reject(signal.reason); return }
    activePending.waiters++
    activePending.promote(priority)
    signal.addEventListener('abort', onAbort, { once: true })
    activePending.promise.then(
      value => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        activePending.waiters--
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        activePending.waiters--
        reject(error)
      }
    )
  })
}

function formatThumbnailError(error: unknown): string {
  const raw = error instanceof Error ? error.message : ''
  const stripped = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
  if (!stripped || /无法解码|无法生成缩略图|缩略图格式无效/.test(stripped)) return '图片暂时无法显示'
  return stripped
}

/** Warming still authorizes every locator; equal pixels only share the resulting Blob. */
export async function prewarmFinalResultThumbnail(result: FinalResult, item: FinalResultItem, signal: AbortSignal, source = getEngineSource()): Promise<void> {
  if (!supportsResultImageThumbnail(item.mimeType)) return
  await loadThumbnail(result, item, source, assetKey(result, item, source), signal, true, 'background')
}

export interface CachedThumbnailLease {
  entry: CachedThumbnail
  url: string
  width: number
  height: number
  release: () => void
}

/**
 * Synchronously leases an already-authorized, cached thumbnail so switching
 * frames inside a gallery can reuse the decoded bitmap before browser paint.
 */
export function acquireCachedThumbnail(
  result: FinalResult,
  item: FinalResultItem,
  source = getEngineSource(),
  key = assetKey(result, item, source)
): CachedThumbnailLease | undefined {
  if (thumbnailSource !== source || !supportsResultImageThumbnail(item.mimeType)) return undefined
  try {
    assertPublishedAsset(result, item, source)
  } catch {
    return undefined
  }
  const access = authorizedThumbnails.get(key)
  const entry = access ? cachedThumbnail(access) : undefined
  if (!entry) return undefined
  entry.users++
  entry.url ??= URL.createObjectURL(entry.blob)
  let released = false
  return {
    entry,
    url: entry.url,
    width: entry.width,
    height: entry.height,
    release: () => {
      if (released) return
      released = true
      entry.users--
      revokeThumbnail(entry)
    }
  }
}

export function useFinalResultThumbnail(result: FinalResult, item: FinalResultItem, fetchMissing: boolean, retainWhenHidden = false, priority: ThumbnailPriority = 'near'): {
  url?: string; width?: number; height?: number; loading: boolean; error?: string; current: boolean; source: number; retry: () => void
} {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  useSyncExternalStore(subscribeSessionPreview, () => sessionPreviewRevision(source, result.sessionId, item.path))
  const [ownerSource] = useState(getEngineSource), [attempt, setAttempt] = useState(0)
  const key = assetKey(result, item, ownerSource)
  const [loaded, setLoaded] = useState<{ key: string; attempt: number; url?: string; width?: number; height?: number; error?: string }>()
  const held = useRef<CachedThumbnail | undefined>(undefined)
  const current = source === ownerSource
  const releaseHeld = useCallback((): void => {
    const entry = held.current
    if (!entry) return
    held.current = undefined
    entry.users--
    revokeThumbnail(entry)
  }, [])
  useLayoutEffect(() => () => { releaseHeld() }, [key, source, ownerSource, attempt, releaseHeld])
  useLayoutEffect(() => {
    if (!current || (!fetchMissing && !retainWhenHidden)) {
      if (held.current) {
        releaseHeld()
        setLoaded(previous => previous?.key === key && previous.attempt === attempt && previous.url
          ? { key, attempt, width: previous.width, height: previous.height }
          : previous)
      }
      return
    }
    if (held.current) return
    if (!supportsResultImageThumbnail(item.mimeType)) {
      if (fetchMissing) setLoaded({ key, attempt, error: '图片暂时无法显示' })
      return
    }
    const hit = acquireCachedThumbnail(result, item, source, key)
    if (hit) {
      held.current = hit.entry
      setLoaded({ key, attempt, url: hit.url, width: hit.width, height: hit.height })
      return
    }
    const controller = new AbortController()
    void loadThumbnail(result, item, source, key, controller.signal, fetchMissing, priority).then(entry => {
      if (controller.signal.aborted || !entry) return
      held.current = entry
      entry.users++
      entry.url ??= URL.createObjectURL(entry.blob)
      setLoaded({ key, attempt, url: entry.url, width: entry.width, height: entry.height })
    }, error => {
      if (!controller.signal.aborted) setLoaded({ key, attempt, error: formatThumbnailError(error) })
    })
    return () => controller.abort()
  }, [key, source, ownerSource, attempt, fetchMissing, retainWhenHidden, current, item.mimeType, releaseHeld, priority])
  const retry = useCallback(() => {
    authorizedThumbnails.delete(key)
    unavailableThumbnails.delete(key)
    setAttempt(n => n + 1)
  }, [key])
  const settled = current && loaded?.key === key && loaded.attempt === attempt ? loaded : undefined
  const activeUrl = (fetchMissing || retainWhenHidden) ? settled?.url : undefined
  return {
    url: activeUrl,
    width: settled?.width,
    height: settled?.height,
    error: !current ? '交付物所属连接已变化，请重新打开本轮结果' : settled?.error,
    loading: fetchMissing && current && !activeUrl && !settled?.error,
    current,
    source: ownerSource,
    retry
  }
}

export function getFinalResultMemoryCacheStats(): {
  thumbnailCount: number
  thumbnailBytes: number
  originalCount: number
  originalBytes: number
} {
  let originalBytes = 0
  for (const entry of cache.values()) originalBytes += entry.size
  return {
    thumbnailCount: thumbnails.size,
    thumbnailBytes,
    originalCount: cache.size,
    originalBytes
  }
}

export function clearFinalResultMemoryCache(): {
  clearedThumbnails: number
  clearedOriginals: number
} {
  const clearedThumbnails = thumbnails.size
  const clearedOriginals = cache.size
  for (const [k, entry] of [...thumbnails.entries()]) evictThumbnail(k, entry)
  authorizedThumbnails.clear()
  unavailableThumbnails.clear()
  cache.clear()
  return { clearedThumbnails, clearedOriginals }
}

/**
 * Smoothly upgrades a rendered thumbnail to the full original once decoded off-thread.
 * Keeps the thumbnail visible during load/decode or failure, and skips originals when
 * ineligible (size threshold, hidden, or zooming out) so scroll and memory stay light.
 */
export function useProgressiveOriginalUrl(
  result: FinalResult,
  item: FinalResultItem,
  eligible: boolean,
  deferFetch = false
): string | undefined {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const identity = assetKey(result, item, source)
  const [activatedKey, setActivatedKey] = useState('')
  const isActivated = eligible && activatedKey === identity
  const shouldLoad = eligible && (!deferFetch || isActivated)
  useEffect(() => {
    if (shouldLoad && activatedKey !== identity) setActivatedKey(identity)
    else if (!eligible && activatedKey === identity) setActivatedKey('')
  }, [shouldLoad, eligible, activatedKey, identity])
  const { asset } = useFinalResultAsset(result, item, shouldLoad)
  const originalUrl = useFinalAssetUrl(asset)
  const [decodedUrl, setDecodedUrl] = useState<string>()
  useEffect(() => {
    if (!eligible || !originalUrl) {
      setDecodedUrl(undefined)
      return
    }
    let cancelled = false
    const probe = new Image()
    probe.decoding = 'async'
    probe.src = originalUrl
    const ready = typeof probe.decode === 'function' ? probe.decode() : Promise.resolve()
    ready.then(() => {
      if (!cancelled) setDecodedUrl(originalUrl)
    }, () => {
      if (!cancelled) setDecodedUrl(undefined)
    })
    return () => { cancelled = true }
  }, [eligible, originalUrl])
  return eligible && originalUrl && decodedUrl === originalUrl ? originalUrl : undefined
}

// The conversation and its canvas often display the very same original. Share one Blob URL
// while either is visible, and release it when the last preview leaves the screen.
const previewUrls = new WeakMap<FinalResultAsset, { url: string; readers: number }>()
export function useFinalAssetUrl(asset: FinalResultAsset | undefined): string | undefined {
  const snapshot = useCallback(() => asset ? previewUrls.get(asset)?.url : undefined, [asset])
  const subscribe = useCallback((notify: () => void): (() => void) => {
    if (!asset) return () => {}
    const entry = previewUrls.get(asset) ?? { url: URL.createObjectURL(new Blob([asset.bytes], { type: asset.mimeType })), readers: 0 }
    entry.readers++; previewUrls.set(asset, entry); notify()
    return () => {
      if (--entry.readers === 0) { previewUrls.delete(asset); URL.revokeObjectURL(entry.url) }
    }
  }, [asset])
  return useSyncExternalStore(subscribe, snapshot)
}

export function downloadFinalResultAsset(item: FinalResultItem, asset: FinalResultAsset, source: number): void {
  assertEngineSource(source)
  const url = URL.createObjectURL(new Blob([asset.bytes], { type: asset.mimeType }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = item.name.replace(/[/\\]/g, '_')
  anchor.click()
  // Chromium starts the download asynchronously after the click handler exits.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
