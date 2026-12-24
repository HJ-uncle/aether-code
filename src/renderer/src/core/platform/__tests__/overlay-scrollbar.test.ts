import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installOverlayScrollbars } from '../overlay-scrollbar'

type Listener = (event: unknown) => void

class FakeClassList {
  private set = new Set<string>()
  add(...tokens: string[]): void {
    for (const token of tokens) this.set.add(token)
  }
  remove(...tokens: string[]): void {
    for (const token of tokens) this.set.delete(token)
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token)
        return false
      }
      this.set.add(token)
      return true
    }
    if (force) this.set.add(token)
    else this.set.delete(token)
    return force
  }
  contains(token: string): boolean {
    return this.set.has(token)
  }
  setFromString(value: string): void {
    this.set = new Set(value.split(/\s+/).filter(Boolean))
  }
  toString(): string {
    return [...this.set].join(' ')
  }
}

class FakeElement {
  tagName: string
  classList = new FakeClassList()
  style: Record<string, string> = {}
  hidden = false
  parentElement: FakeElement | null = null
  children: FakeElement[] = []
  attributes = new Map<string, string>()
  listeners = new Map<string, Set<Listener>>()
  clientWidth = 240
  clientHeight = 320
  scrollWidth = 240
  scrollHeight = 1200
  scrollTop = 0
  scrollLeft = 0
  clientLeft = 0
  clientTop = 0
  rect = { left: 0, top: 0, right: 240, bottom: 320, width: 240, height: 320 }
  computed: Record<string, string> = {
    overflowX: 'hidden',
    overflowY: 'auto',
    visibility: 'visible',
    zIndex: 'auto',
    colorScheme: 'dark'
  }
  private rootBody: FakeElement | null = null

  constructor(tagName = 'div', rootBody?: FakeElement) {
    this.tagName = tagName.toUpperCase()
    this.rootBody = rootBody ?? null
  }

  get className(): string {
    return this.classList.toString()
  }
  set className(value: string) {
    this.classList.setFromString(value)
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get isConnected(): boolean {
    if (this === this.rootBody || this.tagName === 'BODY') return true
    let cur = this.parentElement
    while (cur) {
      if (cur === this.rootBody || cur.tagName === 'BODY') return true
      cur = cur.parentElement
    }
    return false
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      if (node.parentElement) node.remove()
      node.parentElement = this
      node.rootBody = this.rootBody ?? (this.tagName === 'BODY' ? this : null)
      this.children.push(node)
    }
  }

  remove(): void {
    if (!this.parentElement) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx >= 0) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }

  contains(other: unknown): boolean {
    let cur = other instanceof FakeElement ? other : null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  matches(selector: string): boolean {
    if (selector.includes('[hidden]') && (this.hidden || this.attributes.has('hidden'))) return true
    if (selector.includes('[inert]') && this.attributes.has('inert')) return true
    if (selector.includes('[aria-hidden="true"]') && this.attributes.get('aria-hidden') === 'true') return true
    if (selector.includes('dialog:modal')) return false
    if (selector.includes('.monaco-editor') || selector.includes('.xterm')) return false
    return false
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this
    let cur = this.parentElement
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  getBoundingClientRect(): DOMRect {
    return {
      ...this.rect,
      x: this.rect.left,
      y: this.rect.top,
      toJSON: () => this.rect
    } as DOMRect
  }

  addEventListener(type: string, listener: Listener): void {
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    bucket.add(listener)
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event: { type: string; [key: string]: unknown }): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event)
    }
    return true
  }

  hasPointerCapture(): boolean {
    return false
  }
  setPointerCapture(): void {
    // noop in stub
  }
  releasePointerCapture(): void {
    // noop in stub
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  observed = new Map<FakeElement, MutationObserverInit>()
  constructor(public callback: MutationCallback) {
    FakeMutationObserver.instances.push(this)
  }
  observe(target: FakeElement, options: MutationObserverInit): void {
    this.observed.set(target, options)
  }
  disconnect(): void {
    this.observed.clear()
  }
  takeRecords(): MutationRecord[] {
    return []
  }
  static trigger(target: FakeElement, record: Partial<MutationRecord>): void {
    for (const instance of FakeMutationObserver.instances) {
      const options = instance.observed.get(target)
      if (!options) continue
      if (record.type === 'attributes' && !options.attributes) continue
      if (record.type === 'childList' && !options.childList) continue
      instance.callback(
        [
          {
            type: record.type ?? 'attributes',
            target: target as unknown as Node,
            addedNodes: (record.addedNodes ?? []) as unknown as NodeList,
            removedNodes: (record.removedNodes ?? []) as unknown as NodeList,
            attributeName: record.attributeName ?? null,
            attributeNamespace: null,
            nextSibling: null,
            previousSibling: null,
            oldValue: null
          }
        ],
        instance as unknown as MutationObserver
      )
    }
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  observed = new Set<FakeElement>()
  constructor(public callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this)
  }
  observe(target: FakeElement): void {
    this.observed.add(target)
  }
  unobserve(target: FakeElement): void {
    this.observed.delete(target)
  }
  disconnect(): void {
    this.observed.clear()
  }
  static trigger(target: FakeElement): void {
    for (const instance of FakeResizeObserver.instances) {
      if (!instance.observed.has(target)) continue
      instance.callback([], instance as unknown as ResizeObserver)
    }
  }
}

describe('overlay-scrollbar', () => {
  let body: FakeElement
  let docListeners: Map<string, Set<Listener>>
  let winListeners: Map<string, Set<Listener>>
  let rafQueue: Array<() => void>
  let dispose: (() => void) | undefined

  const flushRaf = (): void => {
    const callbacks = rafQueue.splice(0, rafQueue.length)
    for (const cb of callbacks) cb()
  }

  beforeEach(() => {
    FakeMutationObserver.instances = []
    FakeResizeObserver.instances = []
    docListeners = new Map()
    winListeners = new Map()
    rafQueue = []
    body = new FakeElement('body')

    vi.stubGlobal('Node', FakeElement)
    vi.stubGlobal('Element', FakeElement)
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('MutationObserver', FakeMutationObserver)
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('CustomEvent', class {
      constructor(public type: string) {}
    })
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) {
        rafQueue[id - 1] = () => {}
      }
    })
    vi.stubGlobal('getComputedStyle', (el: FakeElement) => el.computed)
    vi.stubGlobal('document', {
      body,
      createElement: (tag: string) => new FakeElement(tag, body),
      addEventListener: (type: string, listener: Listener) => {
        let bucket = docListeners.get(type)
        if (!bucket) {
          bucket = new Set()
          docListeners.set(type, bucket)
        }
        bucket.add(listener)
      },
      removeEventListener: (type: string, listener: Listener) => {
        docListeners.get(type)?.delete(listener)
      }
    })
    vi.stubGlobal('window', {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: (type: string, listener: Listener) => {
        let bucket = winListeners.get(type)
        if (!bucket) {
          bucket = new Set()
          winListeners.set(type, bucket)
        }
        bucket.add(listener)
      },
      removeEventListener: (type: string, listener: Listener) => {
        winListeners.get(type)?.delete(listener)
      }
    })
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
    vi.unstubAllGlobals()
  })

  const dispatchDoc = (type: string, event: Record<string, unknown>): void => {
    for (const listener of docListeners.get(type) ?? []) {
      listener(event)
    }
  }

  const getVerticalBar = (): FakeElement | undefined =>
    body.children.find((el) => el.classList.contains('overlay-scrollbar--y'))

  it('clears the overlay scrollbar immediately when an ancestor collapses via data-* attribute (display: none)', () => {
    dispose = installOverlayScrollbars()

    const split = new FakeElement('div', body)
    split.computed = { overflowX: 'hidden', overflowY: 'hidden', visibility: 'visible', zIndex: 'auto', colorScheme: 'dark' }
    split.rect = { left: 0, top: 0, right: 900, bottom: 700, width: 900, height: 700 }
    split.clientWidth = 900
    split.clientHeight = 700

    const listPane = new FakeElement('div', body)
    listPane.computed = { overflowX: 'hidden', overflowY: 'hidden', visibility: 'visible', zIndex: 'auto', colorScheme: 'dark' }
    listPane.rect = { left: 0, top: 0, right: 260, bottom: 700, width: 260, height: 700 }
    listPane.clientWidth = 260
    listPane.clientHeight = 700

    const treeScroll = new FakeElement('div', body)
    treeScroll.rect = { left: 0, top: 48, right: 260, bottom: 700, width: 260, height: 652 }
    treeScroll.clientWidth = 260
    treeScroll.clientHeight = 652
    treeScroll.scrollHeight = 1600

    listPane.append(treeScroll)
    split.append(listPane)
    body.append(split)

    dispatchDoc('pointerover', { target: treeScroll })
    flushRaf()

    const bar = getVerticalBar()
    expect(bar).toBeDefined()
    expect(bar?.hidden).toBe(false)
    expect(bar?.classList.contains('is-visible')).toBe(true)

    // 模拟 PreviewSplit 收起：data-list-open="false" 让 listPane 及 treeScroll 进入 display: none
    split.setAttribute('data-list-open', 'false')
    listPane.clientWidth = 0
    listPane.clientHeight = 0
    treeScroll.clientWidth = 0
    treeScroll.clientHeight = 0
    FakeMutationObserver.trigger(split, { type: 'attributes', attributeName: 'data-list-open' })

    expect(getVerticalBar()).toBeUndefined()
    expect(bar?.hidden).toBe(true)
    expect(bar?.classList.contains('is-visible')).toBe(false)
  })

  it('clears the overlay scrollbar when ResizeObserver reports zero size without attribute mutation', () => {
    dispose = installOverlayScrollbars()

    const pane = new FakeElement('div', body)
    pane.rect = { left: 0, top: 0, right: 260, bottom: 500, width: 260, height: 500 }
    pane.clientWidth = 260
    pane.clientHeight = 500
    pane.scrollHeight = 1500
    body.append(pane)

    dispatchDoc('pointerover', { target: pane })
    flushRaf()

    const bar = getVerticalBar()
    expect(bar).toBeDefined()
    expect(bar?.hidden).toBe(false)

    pane.clientWidth = 0
    pane.clientHeight = 0
    FakeResizeObserver.trigger(pane)

    expect(getVerticalBar()).toBeUndefined()
    expect(bar?.hidden).toBe(true)
  })

  it('clears the overlay scrollbar when an ancestor switches to visibility: hidden', () => {
    dispose = installOverlayScrollbars()

    const wrapper = new FakeElement('div', body)
    wrapper.computed = { overflowX: 'visible', overflowY: 'visible', visibility: 'visible', zIndex: 'auto', colorScheme: 'dark' }
    wrapper.rect = { left: 0, top: 0, right: 300, bottom: 500, width: 300, height: 500 }
    wrapper.clientWidth = 300
    wrapper.clientHeight = 500

    const scroller = new FakeElement('div', body)
    scroller.rect = { left: 0, top: 0, right: 300, bottom: 500, width: 300, height: 500 }
    scroller.clientWidth = 300
    scroller.clientHeight = 500
    scroller.scrollHeight = 1500

    wrapper.append(scroller)
    body.append(wrapper)

    dispatchDoc('pointerover', { target: scroller })
    flushRaf()

    const bar = getVerticalBar()
    expect(bar).toBeDefined()
    expect(bar?.hidden).toBe(false)

    wrapper.computed.visibility = 'hidden'
    wrapper.classList.add('is-hidden')
    FakeMutationObserver.trigger(wrapper, { type: 'attributes', attributeName: 'class' })
    flushRaf()

    expect(getVerticalBar()).toBeUndefined()
    expect(bar?.hidden).toBe(true)
  })

  it('keeps the grabbed point under the pointer as a virtual page grows, only until release', () => {
    dispose = installOverlayScrollbars()
    const pane = new FakeElement('div', body)
    pane.clientHeight = 300
    pane.scrollHeight = 900
    pane.scrollTop = 600
    const content = new FakeElement('div', body)
    pane.append(content)
    pane.rect = { left: 0, top: 40, right: 240, bottom: 340, width: 240, height: 300 }
    body.append(pane)
    dispatchDoc('pointerover', { target: pane })
    flushRaf()
    const bar = getVerticalBar()!, thumb = bar.children[0]
    thumb.rect = { left: 228, top: 240, right: 240, bottom: 340, width: 12, height: 100 }
    const pointer = (type: string, clientY: number) => bar.dispatchEvent({ type, clientY, button: 0,
      target: thumb, pointerId: 42, preventDefault() {}, stopPropagation() {} })
    pointer('pointerdown', 290)
    pointer('pointermove', 190)
    expect(pane.scrollTop).toBe(300)
    pane.scrollHeight = 1800
    FakeResizeObserver.trigger(content)
    flushRaf()
    expect(pane.scrollTop).toBe(750)
    pointer('pointermove', 65)
    expect(pane.scrollTop).toBe(0)
    pointer('pointermove', 315)
    expect(pane.scrollTop).toBe(1500)
    pointer('pointerup', 315)
    expect(FakeResizeObserver.instances.some(observer => observer.observed.has(content))).toBe(false)
    pane.scrollHeight = 2400
    dispatchDoc('scroll', { target: pane })
    flushRaf()
    expect(pane.scrollTop).toBe(1500)
  })

  it('preserves a horizontal off-centre grab, ignores a second pointer, and releases on cancel', () => {
    dispose = installOverlayScrollbars()
    const pane = new FakeElement('div', body)
    pane.computed.overflowX = 'auto'
    pane.scrollHeight = pane.clientHeight
    pane.scrollWidth = 960
    pane.rect = { ...pane.rect, left: 40, right: 280 }
    body.append(pane)
    dispatchDoc('pointerover', { target: pane })
    flushRaf()
    const bar = body.children.find(child => child.classList.contains('overlay-scrollbar--x'))!
    const pointer = (type: string, clientX: number, pointerId = 7, target = bar.children[0]) =>
      bar.dispatchEvent({ type, clientX, pointerId, button: 0, target, preventDefault() {}, stopPropagation() {} })
    pointer('pointerdown', 55) // 15 px from the left of a 60 px grip
    pointer('pointermove', 145)
    expect(pane.scrollLeft).toBe(360)
    pointer('pointerup', 145, 8)
    pane.scrollWidth = 1920
    dispatchDoc('scroll', { target: pane })
    flushRaf()
    expect(pane.scrollLeft).toBe(780) // 7.5 px from the left of a 30 px grip
    pointer('pointercancel', 145)
    pointer('pointermove', 245)
    expect(pane.scrollLeft).toBe(780)
    pointer('pointerdown', 160, 9, bar) // a click on the track centres the grip
    expect(pane.scrollLeft).toBe(840)
    pointer('pointerup', 160, 9)
  })

  it('repositions the overlay scrollbar when the container resizes', () => {
    dispose = installOverlayScrollbars()

    const scroller = new FakeElement('div', body)
    scroller.rect = { left: 260, top: 0, right: 860, bottom: 500, width: 600, height: 500 }
    scroller.clientWidth = 600
    scroller.clientHeight = 500
    scroller.scrollHeight = 1500
    body.append(scroller)

    dispatchDoc('pointerover', { target: scroller })
    flushRaf()

    const bar = getVerticalBar()
    expect(bar?.style.left).toBe('848px')

    // 左侧面板收起，右侧滚动区拉宽到 right = 1100
    scroller.rect = { left: 0, top: 0, right: 1100, bottom: 500, width: 1100, height: 500 }
    scroller.clientWidth = 1100
    FakeResizeObserver.trigger(scroller)
    flushRaf()

    expect(bar?.style.left).toBe('1088px')
  })

  it('clears the overlay scrollbar even if pointer was hovering the bar when the panel collapses', () => {
    dispose = installOverlayScrollbars()

    const split = new FakeElement('div', body)
    split.computed = { overflowX: 'hidden', overflowY: 'hidden', visibility: 'visible', zIndex: 'auto', colorScheme: 'dark' }
    split.rect = { left: 0, top: 0, right: 900, bottom: 700, width: 900, height: 700 }
    split.clientWidth = 900
    split.clientHeight = 700

    const listPane = new FakeElement('div', body)
    listPane.computed = { overflowX: 'hidden', overflowY: 'hidden', visibility: 'visible', zIndex: 'auto', colorScheme: 'dark' }
    listPane.rect = { left: 0, top: 0, right: 260, bottom: 700, width: 260, height: 700 }
    listPane.clientWidth = 260
    listPane.clientHeight = 700

    const treeScroll = new FakeElement('div', body)
    treeScroll.rect = { left: 0, top: 48, right: 260, bottom: 700, width: 260, height: 652 }
    treeScroll.clientWidth = 260
    treeScroll.clientHeight = 652
    treeScroll.scrollHeight = 1600

    listPane.append(treeScroll)
    split.append(listPane)
    body.append(split)

    dispatchDoc('pointerover', { target: treeScroll })
    flushRaf()

    const bar = getVerticalBar()
    expect(bar).toBeDefined()
    bar?.dispatchEvent({ type: 'pointerenter' })

    split.setAttribute('data-list-open', 'false')
    listPane.clientWidth = 0
    listPane.clientHeight = 0
    treeScroll.clientWidth = 0
    treeScroll.clientHeight = 0
    FakeMutationObserver.trigger(split, { type: 'attributes', attributeName: 'data-list-open' })

    expect(getVerticalBar()).toBeUndefined()
    expect(bar?.hidden).toBe(true)
  })
})
