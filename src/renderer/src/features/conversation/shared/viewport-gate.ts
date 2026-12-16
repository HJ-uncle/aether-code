/**
 * 共享视口接近观测与全局轻订阅工具：
 * 1. 按 rootMargin 复用单一 IntersectionObserver，避免每条消息/代码块/HTML 预览各自创建观察器；
 * 2. 复用单一 MutationObserver 监听 html[data-appearance] 主题切换；
 * 3. 复用单一 window message 监听按 previewId 分发内联 HTML 预览高度上报。
 */

type ProximityListener = (near: boolean) => void

interface ObserverBucket {
  observer: IntersectionObserver
  listeners: Map<Element, Set<ProximityListener>>
  states: WeakMap<Element, boolean>
}

const rootBuckets = new WeakMap<Element, Map<string, ObserverBucket>>()
const viewportBuckets = new Map<string, ObserverBucket>()

function findScrollRoot(element: Element): Element | null {
  if (typeof element.closest === 'function') {
    const conversationScroll = element.closest('.work-conversation__scroll')
    if (conversationScroll) return conversationScroll
  }
  if (typeof getComputedStyle !== 'function') return null
  let parent = element.parentElement
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const overflowY = getComputedStyle(parent).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return parent
    }
    parent = parent.parentElement
  }
  return null
}

function getBucketMap(root: Element | null): Map<string, ObserverBucket> {
  if (!root) return viewportBuckets
  let map = rootBuckets.get(root)
  if (!map) {
    map = new Map()
    rootBuckets.set(root, map)
  }
  return map
}

function getObserverBucket(root: Element | null, rootMargin: string): ObserverBucket {
  const map = getBucketMap(root)
  let bucket = map.get(rootMargin)
  if (bucket) return bucket
  const listeners = new Map<Element, Set<ProximityListener>>()
  const states = new WeakMap<Element, boolean>()
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const target = entry.target
      const near = entry.isIntersecting
      const prev = states.get(target)
      if (prev === near) continue
      states.set(target, near)
      const callbacks = listeners.get(target)
      if (!callbacks) continue
      // Snapshot so a one-shot listener can unsubscribe inside its callback safely.
      for (const callback of Array.from(callbacks)) {
        callback(near)
      }
    }
  }, { root, rootMargin })
  bucket = { observer, listeners, states }
  map.set(rootMargin, bucket)
  return bucket
}

/**
 * 持续监听元素是否进入其滚动容器（或视口）的扩展区（rootMargin）。
 * 当环境不支持 IntersectionObserver 时立即按可见处理，保证降级可用。
 */
export function observeViewportProximity(
  element: Element,
  rootMargin: string,
  onChange: ProximityListener,
  explicitRoot?: Element | null,
): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onChange(true)
    return () => {}
  }
  const root = explicitRoot !== undefined ? explicitRoot : findScrollRoot(element)
  const bucketMap = getBucketMap(root)
  const bucket = getObserverBucket(root, rootMargin)
  let set = bucket.listeners.get(element)
  const firstForElement = !set
  if (!set) {
    set = new Set()
    bucket.listeners.set(element, set)
  }
  set.add(onChange)
  if (firstForElement) {
    bucket.observer.observe(element)
  } else {
    const known = bucket.states.get(element)
    if (known !== undefined) onChange(known)
  }
  return () => {
    const currentSet = bucket.listeners.get(element)
    if (!currentSet) return
    currentSet.delete(onChange)
    if (currentSet.size === 0) {
      bucket.listeners.delete(element)
      bucket.states.delete(element)
      bucket.observer.unobserve(element)
    }
    if (bucket.listeners.size === 0) {
      bucket.observer.disconnect()
      bucketMap.delete(rootMargin)
      if (root && bucketMap.size === 0) {
        rootBuckets.delete(root)
      }
    }
  }
}

/**
 * 单次监听元素进入滚动容器（或视口）扩展区：首次命中即自动取消观测并触发回调。
 * 适合代码块渐进高亮等“只升不降”的场景，命中后不再占用观察器条目。
 */
export function observeViewportOnce(
  element: Element,
  rootMargin: string,
  onEnter: () => void,
  explicitRoot?: Element | null,
): () => void {
  let triggered = false
  let stop: (() => void) | null = null
  stop = observeViewportProximity(element, rootMargin, near => {
    if (!near || triggered) return
    triggered = true
    const dispose = stop
    stop = null
    dispose?.()
    onEnter()
  }, explicitRoot)
  if (triggered && stop) {
    stop()
    stop = null
  }
  return () => {
    stop?.()
    stop = null
  }
}

export function activeViewportObserverCount(root: Element | null = null): number {
  return root ? (rootBuckets.get(root)?.size ?? 0) : viewportBuckets.size
}

export function activeViewportTargetCount(rootMargin?: string, root: Element | null = null): number {
  const map = root ? rootBuckets.get(root) : viewportBuckets
  if (!map) return 0
  if (rootMargin !== undefined) {
    return map.get(rootMargin)?.listeners.size ?? 0
  }
  let total = 0
  for (const bucket of map.values()) total += bucket.listeners.size
  return total
}

// ── 共享暗/亮主题订阅（单一 MutationObserver） ────────────────────────────────

const appearanceListeners = new Set<() => void>()
let appearanceObserver: MutationObserver | null = null

export function getDarkAppearanceSnapshot(): boolean {
  if (typeof document === 'undefined') return true
  return document.documentElement.getAttribute('data-appearance') !== 'light'
}

export function subscribeDarkAppearance(listener: () => void): () => void {
  appearanceListeners.add(listener)
  if (!appearanceObserver && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    appearanceObserver = new MutationObserver(() => {
      for (const notify of Array.from(appearanceListeners)) notify()
    })
    appearanceObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-appearance'],
    })
  }
  return () => {
    appearanceListeners.delete(listener)
    if (appearanceListeners.size === 0 && appearanceObserver) {
      appearanceObserver.disconnect()
      appearanceObserver = null
    }
  }
}

// ── 共享内联 HTML 预览高度 postMessage 分发器（单一 window listener） ─────────

interface PreviewHeightRegistration {
  getSourceWindow?: () => MessageEventSource | null
  onHeight: (height: number) => void
}

const previewHeightListeners = new Map<string, PreviewHeightRegistration>()
let previewHeightWindowHandler: ((event: MessageEvent) => void) | null = null

export function clampInlinePreviewReportedHeight(raw: unknown): number | null {
  const height = Number(raw)
  if (!Number.isFinite(height) || height <= 0) return null
  return Math.max(120, Math.min(480, Math.ceil(height)))
}

export function subscribeInlinePreviewHeight(
  previewId: string,
  onHeight: (height: number) => void,
  getSourceWindow?: () => MessageEventSource | null,
): () => void {
  const registration: PreviewHeightRegistration = { getSourceWindow, onHeight }
  previewHeightListeners.set(previewId, registration)
  if (!previewHeightWindowHandler && typeof window !== 'undefined') {
    previewHeightWindowHandler = (event: MessageEvent) => {
      const data = event.data as { type?: string; id?: string; height?: unknown } | null
      if (!data || data.type !== 'aether:inline-preview-height' || typeof data.id !== 'string' || !data.id) return
      const target = previewHeightListeners.get(data.id)
      if (!target) return
      if (target.getSourceWindow) {
        const expectedSource = target.getSourceWindow()
        if (expectedSource && event.source !== expectedSource) return
      }
      const clamped = clampInlinePreviewReportedHeight(data.height)
      if (clamped === null) return
      target.onHeight(clamped)
    }
    window.addEventListener('message', previewHeightWindowHandler)
  }
  return () => {
    if (previewHeightListeners.get(previewId) === registration) {
      previewHeightListeners.delete(previewId)
    }
    if (previewHeightListeners.size === 0 && previewHeightWindowHandler && typeof window !== 'undefined') {
      window.removeEventListener('message', previewHeightWindowHandler)
      previewHeightWindowHandler = null
    }
  }
}

export function activeInlinePreviewHeightListenerCount(): number {
  return previewHeightListeners.size
}

// ── 帧预算渐进调度队列（用于代码块高亮等非紧急升级，避免快滚时单帧尖峰） ────────

const PROGRESSIVE_FRAME_BUDGET_MS = 6
const progressiveQueue = new Set<() => void>()
let progressiveFrameHandle: number | ReturnType<typeof setTimeout> | null = null
let progressiveUsesRaf = false

function flushProgressiveQueue(): void {
  progressiveFrameHandle = null
  const start = typeof performance !== 'undefined' ? performance.now() : Date.now()
  let ran = 0
  while (progressiveQueue.size > 0) {
    const next = progressiveQueue.values().next().value
    if (!next) break
    progressiveQueue.delete(next)
    next()
    ran += 1
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start
    if (ran >= 1 && elapsed >= PROGRESSIVE_FRAME_BUDGET_MS) break
  }
  if (progressiveQueue.size > 0) {
    scheduleProgressiveFlush()
  }
}

function scheduleProgressiveFlush(): void {
  if (progressiveFrameHandle !== null) return
  if (typeof requestAnimationFrame === 'function') {
    progressiveUsesRaf = true
    progressiveFrameHandle = requestAnimationFrame(flushProgressiveQueue)
  } else {
    progressiveUsesRaf = false
    progressiveFrameHandle = setTimeout(flushProgressiveQueue, 0)
  }
}

/**
 * 将非紧急渲染升级排入每帧有时间预算（~6ms）的 FIFO 队列，
 * 快速滚动经过大量代码块时自动分帧执行，防止主线程掉帧。
 */
export function scheduleProgressiveWork(task: () => void): () => void {
  progressiveQueue.add(task)
  scheduleProgressiveFlush()
  return () => {
    progressiveQueue.delete(task)
    if (progressiveQueue.size === 0 && progressiveFrameHandle !== null) {
      if (progressiveUsesRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(progressiveFrameHandle as number)
      } else {
        clearTimeout(progressiveFrameHandle as ReturnType<typeof setTimeout>)
      }
      progressiveFrameHandle = null
    }
  }
}

export function pendingProgressiveWorkCount(): number {
  return progressiveQueue.size
}

