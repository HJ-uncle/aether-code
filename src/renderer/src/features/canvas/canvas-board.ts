import { normalizeFinalResult, type FinalResult, type FinalResultItem } from '../../../../shared/final-result'

export interface CanvasPoint { x: number; y: number }
interface Size { width: number; height: number }
export interface CanvasCamera extends CanvasPoint { zoom: number }
interface CanvasBox extends CanvasPoint, Size { id: string }
export interface CanvasNote extends CanvasBox { kind: 'note'; text: string }
export interface CanvasImage extends CanvasBox { kind: 'image'; result: FinalResult }
export type CanvasNode = CanvasNote | CanvasImage
interface CanvasSnapshot {
  nodes: readonly CanvasNode[]
  camera: CanvasCamera
  selection: string | null
  reveal: number
  saveError: string | null
}

export const MIN_ZOOM = 0.05, MAX_ZOOM = 4, MAX_NOTE_LENGTH = 8192, MAX_CANVAS_NODES = 200
const GAP = 20, NOTE_SIZE = { width: 240, height: 184 }
const DEFAULT_CAMERA: CanvasCamera = { x: 0, y: 0, zoom: 1 }
const fresh = (): CanvasSnapshot => ({ nodes: [], camera: DEFAULT_CAMERA, selection: null, reveal: 0, saveError: null })
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, n))
const zoomLimit = (n: number): number => clamp(n, MIN_ZOOM, MAX_ZOOM)
const readCamera = (value: unknown): CanvasCamera => record(value) && finite(value.x) && finite(value.y) && finite(value.zoom) && value.zoom > 0
  ? { x: value.x, y: value.y, zoom: zoomLimit(value.zoom) } : DEFAULT_CAMERA
export const canvasStorageKey = (source: string, sessionId: string): string => 'aether.work.canvas.v1:' + JSON.stringify([source, sessionId])

/** Preserve the world point under the cursor as it moves between zoom levels. */
export function zoomCamera(camera: CanvasCamera, anchor: CanvasPoint, zoom: number): CanvasCamera {
  if (!finite(zoom) || !finite(anchor.x) || !finite(anchor.y)) return camera
  const next = zoomLimit(zoom), factor = next / camera.zoom
  return { x: anchor.x - (anchor.x - camera.x) * factor, y: anchor.y - (anchor.y - camera.y) * factor, zoom: next }
}
export function centerCamera(camera: CanvasCamera, node: CanvasPoint & Size, size: Size): CanvasCamera {
  return { zoom: camera.zoom, x: size.width / 2 - (node.x + node.width / 2) * camera.zoom,
    y: size.height / 2 - (node.y + node.height / 2) * camera.zoom }
}
export function fitCamera(nodes: readonly (CanvasPoint & Size)[], size: Size): CanvasCamera {
  if (!nodes.length || size.width <= 0 || size.height <= 0) return DEFAULT_CAMERA
  const left = Math.min(...nodes.map(n => n.x)), top = Math.min(...nodes.map(n => n.y))
  const width = Math.max(...nodes.map(n => n.x + n.width)) - left, height = Math.max(...nodes.map(n => n.y + n.height)) - top
  // Leave room for the floating controls even in the narrow split view.
  const zoom = zoomLimit(Math.min(1, Math.max(1, size.width - 48) / width, Math.max(1, size.height - 112) / height))
  return centerCamera({ x: 0, y: 0, zoom }, { x: left, y: top, width, height }, size)
}

function imageReference(result: FinalResult, item: FinalResultItem, sessionId: string): FinalResult | undefined {
  if (result.sessionId !== sessionId || item.kind !== 'image') return undefined
  const owned = result.items.find(entry => entry.kind === 'image' && entry.id === item.id && entry.assetId === item.assetId && entry.sha256 === item.sha256)
  if (!owned) return undefined
  // Only the verified, immutable published asset is addressable on reopen. Never copy a turn's text, other files or pixels.
  return normalizeFinalResult({ ...result, text: '', items: [owned] })
}
const sameImage = (a: FinalResult, b: FinalResult): boolean => a.runId === b.runId && a.turnId === b.turnId && a.items[0].assetId === b.items[0].assetId
function readBoard(serialized: string | null, sessionId: string): CanvasSnapshot {
  if (!serialized) return fresh()
  const value: unknown = JSON.parse(serialized)
  if (!record(value) || value.v !== 1 || !Array.isArray(value.nodes)) throw new Error('未知画布格式')
  const nodes: CanvasNode[] = [], ids = new Set<string>()
  for (const n of value.nodes.slice(0, MAX_CANVAS_NODES)) {
    if (!record(n) || typeof n.id !== 'string' || !n.id || n.id.length > 128 || ids.has(n.id) || !finite(n.x) || !finite(n.y) || !finite(n.width) || !finite(n.height)) continue
    const box = { id: n.id, x: n.x, y: n.y, width: clamp(n.width, 100, 600), height: clamp(n.height, 80, 600) }
    if (n.kind === 'note' && typeof n.text === 'string') nodes.push({ ...box, kind: 'note', text: n.text.slice(0, MAX_NOTE_LENGTH) })
    else if (n.kind === 'image') {
      const result = normalizeFinalResult(n.result)
      if (!result || result.items.length !== 1) continue
      const owned = imageReference(result, result.items[0], sessionId)
      if (!owned || nodes.some(other => other.kind === 'image' && sameImage(other.result, owned))) continue
      nodes.push({ ...box, kind: 'image', result: owned })
    } else continue
    ids.add(n.id)
  }
  return { ...fresh(), nodes, camera: readCamera(value.camera) }
}

/** One live board per mounted session. Only committed geometry and content go to disk. */
export class CanvasBoard {
  private state: CanvasSnapshot | null = null
  private readonly key: string
  private readonly listeners = new Set<() => void>()
  private consumedReveal = 0
  private dirty = false
  private discarded = false
  private readFailed = false
  private timer?: ReturnType<typeof setTimeout>
  get unsaved(): boolean { return this.dirty }
  private removed: { node: CanvasNode; index: number } | null = null
  constructor(private readonly storage: Storage, source: string, private readonly sessionId: string) {
    this.key = canvasStorageKey(source, sessionId)
  }
  readonly snapshot = (): CanvasSnapshot => {
    if (!this.state) {
      try { this.state = readBoard(this.storage.getItem(this.key), this.sessionId) }
      catch { this.readFailed = true; this.state = { ...fresh(), saveError: '未能读取这份画布。会话中的原图仍可查看。' } }
    }
    return this.state
  }
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private persist(): boolean {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const state = this.snapshot()
    let error: string | null = null
    try {
      this.storage.setItem(this.key, JSON.stringify({ v: 1, nodes: state.nodes, camera: state.camera }))
      this.dirty = false; this.readFailed = false
    } catch { error = '本机未能保存画布。请保留当前窗口，释放存储空间后重试。' }
    if (error === state.saveError) return false
    this.state = { ...state, saveError: error }; return true
  }
  private notify(): void { for (const listener of this.listeners) listener() }
  private update(patch: Partial<CanvasSnapshot>, save: boolean | 'soon' = true): void {
    if (this.discarded) return
    this.state = { ...this.snapshot(), ...patch }
    if (save) {
      this.dirty = true
      if (save === true) this.persist()
      else if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), 220)
    }
    this.notify()
  }
  flush(): void {
    if (this.discarded) return
    if (this.dirty) { if (this.persist()) this.notify() }
    else if (this.readFailed) {
      try { this.state = readBoard(this.storage.getItem(this.key), this.sessionId); this.readFailed = false; this.notify() } catch { /* keep the original visible error */ }
    }
  }
  discard(): void {
    this.discarded = true; this.dirty = false
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
  private capacity(): void {
    if (this.snapshot().nodes.length >= MAX_CANVAS_NODES) throw new Error(`这张画布已放满 ${MAX_CANVAS_NODES} 项，请先移除不用的内容。`)
  }
  private freePoint(size: Size, preferred?: CanvasPoint): CanvasPoint {
    const { camera, nodes } = this.snapshot()
    const origin = preferred && finite(preferred.x) && finite(preferred.y) ? preferred : { x: (24 - camera.x) / camera.zoom, y: (66 - camera.y) / camera.zoom }
    // Jump straight past colliding boxes so long sessions don't repeatedly stack cards on the same spot.
    let x = origin.x, y = origin.y
    for (let i = 0; i <= nodes.length; i++) {
      const hit = nodes.find(n => x < n.x + n.width + GAP && x + size.width + GAP > n.x && y < n.y + n.height + GAP && y + size.height + GAP > n.y)
      if (!hit) return { x, y }
      x = hit.x + hit.width + GAP
      if (x - origin.x > 650) { x = origin.x; y = Math.max(y + size.height + GAP, hit.y + hit.height + GAP) }
    }
    return { x: origin.x, y: Math.max(...nodes.map(n => n.y + n.height)) + GAP }
  }
  select(id: string | null): void {
    const state = this.snapshot()
    if (id !== state.selection && (id === null || state.nodes.some(n => n.id === id))) this.update({ selection: id }, false)
  }
  consumeReveal(revision: number): boolean {
    if (revision <= this.consumedReveal || revision !== this.snapshot().reveal) return false
    this.consumedReveal = revision
    return true
  }
  addImage(result: FinalResult, item: FinalResultItem, size?: Size): void {
    const ref = imageReference(result, item, this.sessionId)
    if (!ref) throw new Error('只能加入当前会话已发布的图片。')
    const state = this.snapshot(), existing = state.nodes.find(n => n.kind === 'image' && sameImage(n.result, ref))
    if (existing) { this.update({ selection: existing.id, reveal: state.reveal + 1 }, false); return }
    this.capacity()
    const ratio = size && finite(size.width) && finite(size.height) && size.width > 0 && size.height > 0 ? size.width / size.height : 1.5
    const dimensions = { width: clamp(190 * ratio, 156, 272), height: clamp(272 / ratio, 100, 190) + 34 }
    const node: CanvasImage = { kind: 'image', id: crypto.randomUUID(), ...this.freePoint(dimensions), ...dimensions, result: ref }
    this.update({ nodes: [...state.nodes, node], selection: node.id, reveal: state.reveal + 1 })
  }
  addNote(point?: CanvasPoint): void {
    this.capacity()
    const state = this.snapshot(), id = crypto.randomUUID()
    this.update({ nodes: [...state.nodes, { kind: 'note', id, ...this.freePoint(NOTE_SIZE, point), ...NOTE_SIZE, text: '' }], selection: id, reveal: state.reveal + 1 })
  }
  editNote(id: string, text: string): void { this.setText(id, text, true) }
  typeNote(id: string, text: string): void { this.setText(id, text, 'soon') }
  private setText(id: string, text: string, save: true | 'soon'): void {
    const { nodes } = this.snapshot(), next = text.slice(0, MAX_NOTE_LENGTH)
    if (nodes.some(n => n.id === id && n.kind === 'note' && n.text !== next))
      this.update({ nodes: nodes.map(n => n.id === id && n.kind === 'note' ? { ...n, text: next } : n) }, save)
  }
  move(id: string, point: CanvasPoint): void {
    const { nodes } = this.snapshot()
    if (finite(point.x) && finite(point.y) && nodes.some(n => n.id === id && (n.x !== point.x || n.y !== point.y)))
      this.update({ nodes: nodes.map(n => n.id === id ? { ...n, x: point.x, y: point.y } : n) })
  }
  setCamera(camera: CanvasCamera): void {
    const old = this.snapshot().camera, next = readCamera(camera)
    if (old.zoom !== next.zoom || old.x !== next.x || old.y !== next.y) this.update({ camera: next })
  }
  remove(id: string): void {
    const state = this.snapshot(), index = state.nodes.findIndex(n => n.id === id)
    if (index === -1) return
    this.removed = { node: state.nodes[index], index }
    this.update({ nodes: state.nodes.filter(n => n.id !== id), selection: state.selection === id ? null : state.selection })
  }
  undoRemove(): void {
    const saved = this.removed
    if (!saved) return
    const state = this.snapshot()
    const { node, index } = saved
    if (node.kind === 'image' && state.nodes.some(n => n.kind === 'image' && sameImage(n.result, node.result))) { this.removed = null; return }
    this.capacity()
    const nodes = [...state.nodes]; nodes.splice(index, 0, node); this.removed = null
    this.update({ nodes, selection: node.id, reveal: state.reveal + 1 })
  }
  arrange(): void {
    const { nodes } = this.snapshot()
    if (!nodes.length) return
    const cols = Math.ceil(Math.sqrt(nodes.length)), width = Math.max(...nodes.map(n => n.width)) + GAP, height = Math.max(...nodes.map(n => n.height)) + GAP
    this.update({ nodes: nodes.map((node, index) => ({ ...node, x: (index % cols) * width, y: Math.floor(index / cols) * height })) })
  }
}

// The same session may reconnect with a new transport identity. Reuse local metadata by owner;
// failed writes stay in memory even if the user opens another session before retrying.
const registries = new WeakMap<Storage, Map<string, CanvasBoard>>()
export function sessionCanvasBoard(storage: Storage, source: string, sessionId: string): CanvasBoard {
  let registry = registries.get(storage)
  if (!registry) { registry = new Map(); registries.set(storage, registry) }
  const key = canvasStorageKey(source, sessionId), board = registry.get(key) ?? new CanvasBoard(storage, source, sessionId)
  registry.delete(key); registry.set(key, board)
  if (registry.size > 8) for (const [other, value] of registry) {
    if (other !== key && !value.unsaved) registry.delete(other)
    if (registry.size <= 8) break
  }
  return board
}
export function forgetCanvasBoard(storage: Storage, source: string, sessionId: string): void {
  const key = canvasStorageKey(source, sessionId), registry = registries.get(storage)
  registry?.get(key)?.discard(); registry?.delete(key)
  storage.removeItem(key)
}
