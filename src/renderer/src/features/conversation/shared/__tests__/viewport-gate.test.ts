import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  activeInlinePreviewHeightListenerCount,
  activeViewportObserverCount,
  activeViewportTargetCount,
  clampInlinePreviewReportedHeight,
  observeViewportOnce,
  observeViewportProximity,
  pendingProgressiveWorkCount,
  scheduleProgressiveWork,
  subscribeDarkAppearance,
  subscribeInlinePreviewHeight,
} from '../viewport-gate'

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  readonly callback: IntersectionObserverCallback
  readonly options: IntersectionObserverInit | undefined
  readonly observed = new Set<Element>()
  disconnected = false

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback
    this.options = options
    FakeIntersectionObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observed.add(target)
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    this.disconnected = true
    this.observed.clear()
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  emit(target: Element, isIntersecting: boolean): void {
    this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  readonly callback: MutationCallback
  disconnected = false

  constructor(callback: MutationCallback) {
    this.callback = callback
    FakeMutationObserver.instances.push(this)
  }

  observe(): void {}

  disconnect(): void {
    this.disconnected = true
  }

  takeRecords(): MutationRecord[] {
    return []
  }

  trigger(): void {
    this.callback([], this as unknown as MutationObserver)
  }
}

describe('viewport-gate', () => {
  const originalIO = globalThis.IntersectionObserver
  const originalMO = globalThis.MutationObserver
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  const originalRAF = globalThis.requestAnimationFrame
  const originalCancelRAF = globalThis.cancelAnimationFrame

  beforeEach(() => {
    FakeIntersectionObserver.instances = []
    FakeMutationObserver.instances = []
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (originalIO !== undefined) globalThis.IntersectionObserver = originalIO
    if (originalMO !== undefined) globalThis.MutationObserver = originalMO
    if (originalWindow !== undefined) globalThis.window = originalWindow
    if (originalDocument !== undefined) globalThis.document = originalDocument
    if (originalRAF !== undefined) globalThis.requestAnimationFrame = originalRAF
    if (originalCancelRAF !== undefined) globalThis.cancelAnimationFrame = originalCancelRAF
  })

  it('reuses a single IntersectionObserver per (root, rootMargin) and cleans up on dispose', () => {
    const root = {} as Element
    const el1 = {} as Element
    const el2 = {} as Element
    const states1: boolean[] = []
    const states2: boolean[] = []

    const stop1 = observeViewportProximity(el1, '400px', near => states1.push(near), root)
    const stop2 = observeViewportProximity(el2, '400px', near => states2.push(near), root)

    expect(FakeIntersectionObserver.instances).toHaveLength(1)
    expect(activeViewportObserverCount(root)).toBe(1)
    expect(activeViewportTargetCount('400px', root)).toBe(2)

    const observer = FakeIntersectionObserver.instances[0]
    observer.emit(el1, false)
    observer.emit(el1, false) // duplicate state should not re-fire
    observer.emit(el1, true)
    observer.emit(el2, true)

    expect(states1).toEqual([false, true])
    expect(states2).toEqual([true])

    stop1()
    expect(observer.observed.has(el1)).toBe(false)
    expect(observer.disconnected).toBe(false)

    stop2()
    expect(observer.disconnected).toBe(true)
    expect(activeViewportObserverCount(root)).toBe(0)
  })

  it('observeViewportOnce fires once on first intersection and unobserves immediately', () => {
    const root = {} as Element
    const el = {} as Element
    let enters = 0

    const stop = observeViewportOnce(el, '600px', () => { enters += 1 }, root)
    const observer = FakeIntersectionObserver.instances[0]

    observer.emit(el, false)
    expect(enters).toBe(0)
    expect(observer.observed.has(el)).toBe(true)

    observer.emit(el, true)
    expect(enters).toBe(1)
    expect(observer.observed.has(el)).toBe(false)
    expect(observer.disconnected).toBe(true)

    // Subsequent emissions or dispose must be no-ops.
    observer.emit(el, true)
    stop()
    expect(enters).toBe(1)
  })

  it('shares one MutationObserver across multiple dark appearance subscribers', () => {
    vi.stubGlobal('document', {
      documentElement: {
        getAttribute: () => 'dark',
      },
    })

    let a = 0
    let b = 0
    const offA = subscribeDarkAppearance(() => { a += 1 })
    const offB = subscribeDarkAppearance(() => { b += 1 })

    expect(FakeMutationObserver.instances).toHaveLength(1)
    FakeMutationObserver.instances[0].trigger()
    expect(a).toBe(1)
    expect(b).toBe(1)

    offA()
    expect(FakeMutationObserver.instances[0].disconnected).toBe(false)
    offB()
    expect(FakeMutationObserver.instances[0].disconnected).toBe(true)
  })

  it('routes inline preview height messages through one window listener with source validation', () => {
    const listeners = new Set<(event: MessageEvent) => void>()
    vi.stubGlobal('window', {
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.delete(fn),
    })

    const sourceA = {} as MessageEventSource
    const sourceB = {} as MessageEventSource
    const heightsA: number[] = []
    const heightsB: number[] = []

    const offA = subscribeInlinePreviewHeight('preview-a', h => heightsA.push(h), () => sourceA)
    const offB = subscribeInlinePreviewHeight('preview-b', h => heightsB.push(h), () => sourceB)

    expect(listeners.size).toBe(1)
    expect(activeInlinePreviewHeightListenerCount()).toBe(2)

    const dispatch = (event: Partial<MessageEvent>): void => {
      for (const fn of listeners) fn(event as MessageEvent)
    }

    // Wrong source window is ignored.
    dispatch({ source: sourceB, data: { type: 'aether:inline-preview-height', id: 'preview-a', height: 240 } })
    expect(heightsA).toEqual([])

    // Matching source & clamped bounds.
    dispatch({ source: sourceA, data: { type: 'aether:inline-preview-height', id: 'preview-a', height: 80 } })
    dispatch({ source: sourceB, data: { type: 'aether:inline-preview-height', id: 'preview-b', height: 999 } })
    expect(heightsA).toEqual([120])
    expect(heightsB).toEqual([480])

    offA()
    expect(listeners.size).toBe(1)
    offB()
    expect(listeners.size).toBe(0)
    expect(activeInlinePreviewHeightListenerCount()).toBe(0)
  })

  it('clamps reported preview heights cleanly', () => {
    expect(clampInlinePreviewReportedHeight(0)).toBeNull()
    expect(clampInlinePreviewReportedHeight(-10)).toBeNull()
    expect(clampInlinePreviewReportedHeight('nan')).toBeNull()
    expect(clampInlinePreviewReportedHeight(60)).toBe(120)
    expect(clampInlinePreviewReportedHeight(220.2)).toBe(221)
    expect(clampInlinePreviewReportedHeight(700)).toBe(480)
  })

  it('schedules and cancels progressive work on animation frames', () => {
    const callbacks = new Map<number, FrameRequestCallback>()
    let nextId = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++
      callbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      callbacks.delete(id)
    })

    const ran: string[] = []
    const cancelA = scheduleProgressiveWork(() => ran.push('a'))
    scheduleProgressiveWork(() => ran.push('b'))
    expect(pendingProgressiveWorkCount()).toBe(2)

    cancelA()
    expect(pendingProgressiveWorkCount()).toBe(1)

    const queued = Array.from(callbacks.values())
    callbacks.clear()
    for (const cb of queued) cb(16)

    expect(ran).toEqual(['b'])
    expect(pendingProgressiveWorkCount()).toBe(0)
  })
})
