import type { ImageBatch, ImageBatchFrame } from '../../../../shared/root-run'
import { imageInputsForItem, isGeneratedImageOutput, normalizeFinalResult, type FinalResult, type FinalResultItem } from '../../../../shared/final-result'
import { publishedMediaFormat } from '../artifacts/final-result-preview-format'

export interface CanvasPoint { x: number; y: number }
interface Size { width: number; height: number }
export interface CanvasCamera extends CanvasPoint { zoom: number }
interface CanvasBox extends CanvasPoint, Size { id: string }
export interface CanvasNote extends CanvasBox { kind: 'note'; text: string }
export interface CanvasImage extends CanvasBox {
  kind: 'image'
  result: FinalResult
  /** An input snapshot is readable even when the original upload is gone. */
  legacyPrompt?: string
  input?: true
  upstream?: { runId: string; assetId: string }
}
export interface CanvasImageFrame extends CanvasBox, ImageBatchFrame { kind: 'image-frame'; runId: string }
interface MediaReference { result: FinalResult; format: 'mp4' | 'wav' }
export interface CanvasMedia extends CanvasBox, MediaReference { kind: 'media' }
export type CanvasNode = CanvasNote | CanvasImage | CanvasImageFrame | CanvasMedia
const frameKey = (runId: string, index: number): string => 'frame:' + index + ':' + runId
interface CanvasSnapshot {
  nodes: readonly CanvasNode[]
  camera: CanvasCamera
  selection: string | null
  reveal: number
  fitLineageOnReveal?: number
  hiddenImages: readonly string[]
  manualCamera: boolean
  omittedImages: number
  omittedMedia: number
  saveError: string | null
}

export const MIN_ZOOM = 0.05, MAX_ZOOM = 4, MAX_NOTE_LENGTH = 8192, MAX_CANVAS_NODES = 200
const GAP = 20, LINE_GAP = 72, NOTE_SIZE = { width: 240, height: 184 }, MEDIA_SIZE = { width: 236, height: 112 }
const DEFAULT_CAMERA: CanvasCamera = { x: 0, y: 0, zoom: 1 }
const fresh = (): CanvasSnapshot => ({ nodes: [], camera: DEFAULT_CAMERA, selection: null, reveal: 0, hiddenImages: [], manualCamera: false, omittedImages: 0, omittedMedia: 0, saveError: null })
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

function imageReference(result: FinalResult, item: FinalResultItem, sessionId: string, input = false): FinalResult | undefined {
  if (result.sessionId !== sessionId || item.kind !== 'image') return undefined
  const entries = input ? result.imageInputs : result.items
  const owned = entries?.find(entry => entry.kind === 'image' && entry.id === item.id && entry.assetId === item.assetId && entry.sha256 === item.sha256)
  if (!owned) return undefined
  // A source card reads this run's immutable input bytes; only the actual output carries its parents.
  const asset = { ...owned }
  delete asset.sourceImage
  delete asset.sourceAttachment
  return normalizeFinalResult({ ...result, text: '', items: [asset], imageInputs: input ? undefined : imageInputsForItem(result, owned) })
}
const sameImage = (a: FinalResult, b: FinalResult): boolean => a.runId === b.runId && a.turnId === b.turnId && a.items[0].assetId === b.items[0].assetId
const hash = (value: string): string => value.replace(/^sha256:/i, '').toLowerCase()
const sameAssetContent = (a: FinalResultItem, b: FinalResultItem): boolean => a.size === b.size && a.mimeType === b.mimeType && hash(a.sha256) === hash(b.sha256)

function mediaReference(result: FinalResult, item: FinalResultItem, sessionId: string): MediaReference | undefined {
  if (result.sessionId !== sessionId) return undefined
  const owned = result.items.find(entry => entry.kind === item.kind && entry.id === item.id && entry.assetId === item.assetId && sameAssetContent(entry, item))
  if (!owned) return undefined
  const format = publishedMediaFormat(owned)
  if (!format) return undefined
  const scoped = normalizeFinalResult({ ...result, text: '', items: [owned], presentation: undefined, imageInputs: undefined })
  return scoped ? { result: scoped, format } : undefined
}

function confirmedMedia(result: FinalResult, item: FinalResultItem, publication: FinalResult | null): MediaReference | undefined {
  if (!publication || publication.sessionId !== result.sessionId || publication.assistantMessageId !== result.assistantMessageId ||
    publication.runId !== result.runId || publication.turnId !== result.turnId) return undefined
  return mediaReference(publication, item, result.sessionId)
}

/** A loaded empty/revoked publication supersedes its old metadata; an absent page does not.
 * This object is ephemeral and belongs to a single engine owner and conversation. */
export class CanvasPublicationHistory {
  private readonly recent = new Map<string, { messageId: string; publication: FinalResult }>()
  private visible = new Map<string, FinalResult>()
  private observed: Map<string, FinalResult | undefined> | null = null
  constructor(private readonly sessionId: string) {}
  observe(messages: readonly { id: string; finalResult?: FinalResult }[]): boolean {
    // Text/tool streaming replaces message objects but leaves published manifests intact.
    if (this.observed && this.observed.size === messages.length && messages.every(m => this.observed!.has(m.id) && this.observed!.get(m.id) === m.finalResult)) return false
    this.observed = new Map(messages.map(m => [m.id, m.finalResult]))
    const visible = new Map<string, FinalResult>()
    for (const [key, seen] of this.recent) {
      const superseded = [seen.messageId, seen.publication.assistantMessageId].some(id => {
        const current = this.observedResult(id)
        return current === null || (current !== undefined && current.runId !== key)
      })
      if (superseded) this.recent.delete(key)
    }
    for (const { id, finalResult: r } of messages) {
      if (!r || r.sessionId !== this.sessionId) continue
      this.recent.delete(r.runId)
      if (!r.items.some(item => item.kind === 'image' || publishedMediaFormat(item))) { visible.delete(r.runId); continue }
      const publication = { ...r, text: '' }
      this.recent.set(r.runId, { messageId: id, publication }); visible.set(r.runId, publication)
    }
    this.visible = visible
    while (this.recent.size > MAX_CANVAS_NODES) this.recent.delete(this.recent.keys().next().value!)
    return true
  }
  /** An absent page is not a revocation. Only loaded messages may supersede a saved card. */
  observedResult(assistantMessageId: string): FinalResult | null | undefined {
    if (!this.observed?.has(assistantMessageId)) return undefined
    const result = this.observed.get(assistantMessageId)
    return !result ? null : result.sessionId === this.sessionId ? result : undefined
  }
  *values(): IterableIterator<FinalResult> {
    yield* this.visible.values()
    for (const [run, seen] of this.recent) if (!this.visible.has(run)) yield seen.publication
  }
}

type LoadedSource = { publication: FinalResult; asset: FinalResultItem; input: boolean }
const locatorKey = (runId: string, assetId: string): string => JSON.stringify([runId, assetId])
const mediaKey = (runId: string, assetId: string): string => 'media:' + locatorKey(runId, assetId)
const mediaNodeKey = (node: CanvasMedia): string => mediaKey(node.result.runId, node.result.items[0].assetId)
const EMPTY_PREVIEW: readonly CanvasImage[] = []

/** A recorded upload can itself be picked from a canvas. Index both kinds of immutable asset,
 * while keeping a run/asset collision from granting somebody else's publication a place in the graph. */
function loadedImageSources(results: Iterable<FinalResult>, sessionId: string): Map<string, LoadedSource | null> {
  const index = new Map<string, LoadedSource | null>()
  for (const raw of results) {
    if (raw.sessionId !== sessionId || !raw.items.some(item => item.kind === 'image')) continue
    const publication = normalizeFinalResult({ ...raw, text: '' })
    if (!publication) continue
    const remember = (asset: FinalResultItem, input: boolean): void => {
      if (asset.kind !== 'image') return
      const key = locatorKey(publication.runId, asset.assetId), old = index.get(key)
      if (old === undefined) index.set(key, { publication, asset, input })
      else if (old && (old.input !== input || old.publication.turnId !== publication.turnId || old.publication.publishedAt !== publication.publishedAt ||
        !sameAssetContent(old.asset, asset) || JSON.stringify(old.publication.imageInputs) !== JSON.stringify(publication.imageInputs))) index.set(key, null)
    }
    for (const item of publication.items) remember(item, false)
    for (const input of publication.imageInputs ?? []) remember(input, true)
  }
  return index
}

function precedes(source: FinalResult, item: FinalResultItem, child: FinalResult): boolean {
  if (source.sessionId !== child.sessionId) return false
  if (source.runId !== child.runId) return source.publishedAt <= child.publishedAt
  const from = item.imageFrame?.index, to = child.items[0]?.imageFrame?.index
  return source.turnId === child.turnId && from !== undefined && to !== undefined && from < to
}

/** Bytes validate a claimed source; they cannot tell us where an independently uploaded file came from. */
function parentFor(nodes: readonly CanvasNode[], output: FinalResult, input: FinalResultItem): CanvasImage | undefined {
  const candidates = nodes.filter((node): node is CanvasImage => node.kind === 'image' && sameAssetContent(node.result.items[0], input))
  const earlier = candidates.filter(node => precedes(node.result, node.result.items[0], output))
  if (input.sourceImage) {
    const { runId, assetId } = input.sourceImage
    const exact = earlier.find(node => node.result.runId === runId && node.result.items[0].assetId === assetId)
    if (exact) return exact
  }
  return candidates.find(node => node.input && node.result.runId === output.runId && node.result.items[0].assetId === input.assetId)
    ?? (input.sourceImage ? candidates.find(node => node.input && node.upstream?.runId === input.sourceImage?.runId && node.upstream?.assetId === input.sourceImage?.assetId) : undefined)
}

export function canvasImageLinks(nodes: readonly CanvasNode[]): { from: CanvasImage; to: CanvasImage }[] {
  const links: { from: CanvasImage; to: CanvasImage }[] = []
  for (const node of nodes) if (node.kind === 'image' && !node.input) {
    const seen = new Set<string>()
    for (const input of node.result.imageInputs ?? []) {
      const parent = parentFor(nodes, node.result, input)
      if (parent && parent.id !== node.id && !seen.has(parent.id)) { seen.add(parent.id); links.push({ from: parent, to: node }) }
    }
  }
  return links
}

type ImagePreviewLink = ReturnType<typeof canvasImageLinks>[number]
export type ImagePreviewChoices = Record<'previous' | 'next', ReadonlyMap<string, string>>

export function imagePreviewNeighbors(links: readonly ImagePreviewLink[], id: string): { previous: CanvasImage[]; next: CanvasImage[] } {
  const previous: CanvasImage[] = [], next: CanvasImage[] = []
  for (const { from, to } of links) {
    if (to.id === id) previous.push(from)
    if (from.id === id) next.push(to)
  }
  return { previous, next }
}

/** Keep a single connected path. Siblings and co-sources are choices, never consecutive frames. */
export function imagePreviewTrail(nodes: readonly CanvasNode[], start: string, choices?: ImagePreviewChoices,
  links: readonly ImagePreviewLink[] = canvasImageLinks(nodes)): CanvasImage[] {
  const first = nodes.find((node): node is CanvasImage => node.kind === 'image' && node.id === start)
  if (!first) return []
  const trail = [first], seen = new Set([start])
  for (const direction of ['previous', 'next'] as const) {
    let cursor = first
    for (;;) {
      const available = imagePreviewNeighbors(links, cursor.id)[direction].filter(node => !seen.has(node.id))
      const selected = choices?.[direction].get(cursor.id)
      const neighbor = available.find(node => node.id === selected) ?? available[0]
      if (!neighbor) break
      seen.add(neighbor.id)
      if (direction === 'previous') trail.unshift(neighbor)
      else trail.push(neighbor)
      cursor = neighbor
    }
  }
  return trail
}

/** Remember both directions of the chosen edge so an immediate return retraces the same route. */
export function chooseImagePreviewBranch(trail: readonly CanvasImage[], fromId: string, toId: string,
  links: readonly ImagePreviewLink[]): ImagePreviewChoices | undefined {
  const selected = links.find(({ from, to }) => (from.id === fromId && to.id === toId) || (to.id === fromId && from.id === toId))
  if (!selected) return undefined
  const previous = new Map<string, string>(), next = new Map<string, string>()
  const remember = (parent: string, child: string): void => { next.set(parent, child); previous.set(child, parent) }
  for (let i = 1; i < trail.length; i++) remember(trail[i - 1].id, trail[i].id)
  remember(selected.from.id, selected.to.id)
  return { previous, next }
}

/** The conversation can point at either an output or its run-scoped input snapshot; honor the recorded ownership. */
export function imagePreviewReference(images: readonly CanvasImage[], ref: { runId: string; assetId: string }): CanvasImage | undefined {
  const own = (node: CanvasImage): boolean => node.result.runId === ref.runId && node.result.items[0].assetId === ref.assetId
  const generated = images.find(node => !node.input && own(node))
  if (generated) return generated
  for (const child of images) {
    if (child.input || child.result.runId !== ref.runId) continue
    const input = child.result.imageInputs?.find(item => item.assetId === ref.assetId)
    if (input) {
      const parent = parentFor(images, child.result, input)
      if (parent) return parent
    }
  }
  return images.find(own) ?? images.find(node => node.input && node.upstream?.runId === ref.runId && node.upstream.assetId === ref.assetId)
}
function readBoard(serialized: string | null, sessionId: string): CanvasSnapshot {
  if (!serialized) return fresh()
  const value: unknown = JSON.parse(serialized)
  if (!record(value) || value.v !== 1 || !Array.isArray(value.nodes)) throw new Error('未知画布格式')
  const nodes: CanvasNode[] = [], ids = new Set<string>()
  for (const n of value.nodes.slice(0, MAX_CANVAS_NODES)) {
    if (!record(n) || typeof n.id !== 'string' || !n.id || n.id.length > 8300 || ids.has(n.id) || !finite(n.x) || !finite(n.y) || !finite(n.width) || !finite(n.height)) continue
    const box = { id: n.id, x: n.x, y: n.y, width: clamp(n.width, 100, 600), height: clamp(n.height, 80, 600) }
    if (n.kind === 'note' && typeof n.text === 'string') nodes.push({ ...box, kind: 'note', text: n.text.slice(0, MAX_NOTE_LENGTH) })
    else if (n.kind === 'image') {
      const result = normalizeFinalResult(n.result)
      if (!result || result.items.length !== 1) continue
      const owned = imageReference(result, result.items[0], sessionId)
      if (!owned || nodes.some(other => other.kind === 'image' && sameImage(other.result, owned))) continue
      const origin = n.input === true && record(n.upstream) && typeof n.upstream.runId === 'string' && typeof n.upstream.assetId === 'string'
        ? { runId: n.upstream.runId, assetId: n.upstream.assetId } : undefined
      nodes.push({ ...box, kind: 'image', result: owned,
        ...(n.input !== true && typeof n.legacyPrompt === 'string' && n.legacyPrompt.length <= 32000 ? { legacyPrompt: n.legacyPrompt } : {}), ...(n.input === true ? { input: true } : {}), ...(origin ? { upstream: origin } : {}) })
    } else if (n.kind === 'media') {
      const result = normalizeFinalResult(n.result)
      if (result?.items.length !== 1) continue
      const owned = mediaReference(result, result.items[0], sessionId)
      if (!owned || nodes.some(other => other.kind === 'media' && mediaNodeKey(other) === mediaKey(result.runId, result.items[0].assetId))) continue
      nodes.push({ ...box, kind: 'media', ...owned })
    } else continue
    ids.add(n.id)
  }
  const camera = readCamera(value.camera)
  const manualCamera = typeof value.manualCamera === 'boolean' ? value.manualCamera : camera.zoom !== 1 || camera.x !== 0 || camera.y !== 0
  const autoFit = !manualCamera && nodes.some(n => n.kind === 'media' || (n.kind === 'image' && n.result.presentation === 'generated-image'))
  return { ...fresh(), nodes, camera, manualCamera, hiddenImages: Array.isArray(value.hiddenImages) ? value.hiddenImages.filter((id): id is string => typeof id === 'string') : [],
    ...(autoFit ? { reveal: 1, fitLineageOnReveal: 1 } : {}) }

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
  private projection: CanvasPublicationHistory | null = null
  private previewCache?: { nodes: readonly CanvasNode[]; images: readonly CanvasImage[] }
  private timer?: ReturnType<typeof setTimeout>
  get unsaved(): boolean { return this.dirty }
  private removed: { node: CanvasNode; index: number } | null = null
  constructor(private readonly storage: Storage, source: string, private readonly sessionId: string) {
    this.key = canvasStorageKey(source, sessionId)
  }
  readonly snapshot = (): CanvasSnapshot => {
    if (!this.state) {
      try { this.state = readBoard(this.storage.getItem(this.key), this.sessionId) }
      catch { this.readFailed = true; this.state = { ...fresh(), saveError: '未能读取这份画布。会话中的原件仍可查看。' } }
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
      this.storage.setItem(this.key, JSON.stringify({ v: 1, nodes: state.nodes.filter(n => n.kind !== 'image-frame'), camera: state.camera, manualCamera: state.manualCamera, hiddenImages: state.hiddenImages }))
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
      try {
        this.state = readBoard(this.storage.getItem(this.key), this.sessionId); this.readFailed = false
        if (this.projection) this.syncPublications(this.projection)
        this.notify()
      } catch { /* keep the original visible error */ }
    }
  }
  discard(): void {
    this.discarded = true; this.dirty = false; this.projection = null; this.previewCache = undefined
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
  private capacity(): void {
    if (this.snapshot().nodes.length >= MAX_CANVAS_NODES) throw new Error(`这张画布已放满 ${MAX_CANVAS_NODES} 项，请先移除不用的内容。`)
  }
  private freePoint(size: Size, preferred?: CanvasPoint, nodes = this.snapshot().nodes, keepColumn = false): CanvasPoint {
    const { camera } = this.snapshot()
    const origin = preferred && finite(preferred.x) && finite(preferred.y) ? preferred : { x: (24 - camera.x) / camera.zoom, y: (66 - camera.y) / camera.zoom }
    // Jump straight past colliding boxes so long sessions don't repeatedly stack cards on the same spot.
    let x = origin.x, y = origin.y
    for (let i = 0; i <= nodes.length; i++) {
      const hit = nodes.find(n => x < n.x + n.width + GAP && x + size.width + GAP > n.x && y < n.y + n.height + GAP && y + size.height + GAP > n.y)
      if (!hit) return { x, y }
      if (keepColumn) { y = hit.y + hit.height + GAP; continue }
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
  /** Pending cards come from the live or restored run. Only published originals belong in local storage. */
  syncFrames(runId: string, batch: ImageBatch, terminal = false): void {
    const state = this.snapshot()
    if (this.readFailed || this.discarded) return
    const nodes = [...state.nodes], hidden = new Set(state.hiddenImages)
    let changed = false, added = false
    for (const frame of batch.frames) {
      const id = frameKey(runId, frame.index), i = nodes.findIndex(n => n.kind === 'image-frame' && n.id === id)
      const published = nodes.some(n => n.kind === 'image' && !n.input && n.result.runId === runId && n.result.items[0].imageFrame?.index === frame.index)
      if (published || hidden.has(id) || (frame.assetId && hidden.has(locatorKey(runId, frame.assetId))) || (terminal && frame.state === 'succeeded')) {
        if (i >= 0) { nodes.splice(i,1); changed = true }
        continue
      }
      const old = nodes[i] as CanvasImageFrame | undefined
      if (old) {
        if (old.state !== frame.state || old.prompt !== frame.prompt || old.error !== frame.error || old.assetId !== frame.assetId) {
          nodes[i] = { ...old, ...frame }; changed = true
        }
      } else if (nodes.length < MAX_CANVAS_NODES) {
        const size = { width: 272, height: 215 }
        // Reserve space beside the preceding picture. A solid arrow still requires a published input receipt.
        const prev = frame.index > 1 ? nodes.find(n => n.kind === 'image-frame' ? n.runId === runId && n.index === frame.index-1
          : n.kind === 'image' && !n.input && n.result.runId === runId && n.result.items[0].imageFrame?.index === frame.index-1)
          : frame.useLastImage && nodes.filter((n): n is CanvasImage => n.kind === 'image' && !n.input && n.result.runId !== runId && isGeneratedImageOutput(n.result,n.result.items[0]))
            .sort((a,b) => b.result.publishedAt - a.result.publishedAt || (b.result.items[0].imageFrame?.index ?? 0) - (a.result.items[0].imageFrame?.index ?? 0))[0]
        const preferred = prev ? { x: prev.x + prev.width + LINE_GAP, y: prev.y } : undefined
        nodes.push({ kind: 'image-frame', id, runId, ...frame, ...size, ...this.freePoint(size, preferred, nodes, !!preferred) }); changed = true; added = true
      }
    }
    if (changed) this.update({ nodes, ...(state.selection && !nodes.some(n => n.id === state.selection) ? {selection:null} : {}),
      ...(added && !state.manualCamera && !state.selection ? { reveal: state.reveal + 1, fitLineageOnReveal: state.reveal + 1 } : {}) }, false)
  }
  private placeImage(nodes: CanvasNode[], ref: FinalResult, size?: Size, inputAsset?: FinalResultItem, hidden: ReadonlySet<string> = new Set()): CanvasImage {
    const ownAsset = ref.items[0]
    let existing = nodes.find((n): n is CanvasImage => n.kind === 'image' && !!n.input === !!inputAsset && sameImage(n.result, ref))
    if (existing && !sameAssetContent(existing.result.items[0], ownAsset)) throw new Error('该图片的来源记录不一致，请重新打开会话成果。')
    const frameId = !inputAsset && ownAsset.imageFrame ? frameKey(ref.runId, ownAsset.imageFrame.index) : undefined
    if (!existing && frameId) {
      const slot = nodes.findIndex(node => node.kind === 'image-frame' && node.id === frameId)
      if (slot >= 0) {
        const { id, x, y, width, height } = nodes[slot]
        existing = { kind: 'image', id, x, y, width, height, result: ref }; nodes[slot] = existing
      }
    }
    if (!existing) {
      // If the child was pinned first, replace its verified source proxy in place when the actual parent arrives.
      const proxy = nodes.find((n): n is CanvasImage => n.kind === 'image' && !!n.input && n.upstream?.runId === ref.runId &&
        n.upstream.assetId === ownAsset.assetId && sameAssetContent(n.result.items[0], ownAsset))
      if (proxy) {
        existing = { kind: 'image', id: proxy.id, x: proxy.x, y: proxy.y, width: proxy.width, height: proxy.height, result: ref,
          ...(inputAsset ? { input: true as const, ...(inputAsset.sourceImage ? { upstream: inputAsset.sourceImage } : {}) } : {}) }
        nodes[nodes.indexOf(proxy)] = existing
      }
    }
    const parents: CanvasImage[] = [], inputs = ref.imageInputs ?? []
    for (const input of inputs) {
      if (hidden.has(locatorKey(ref.runId, input.assetId)) || (input.sourceImage && hidden.has(locatorKey(input.sourceImage.runId, input.sourceImage.assetId)))) continue
      let parent = parentFor(nodes, ref, input)
      if (!parent) {
        const inputRef = imageReference(ref, input, this.sessionId, true)
        if (!inputRef) throw new Error('无法确认这张图的来源，请重新打开会话成果。')
        const dimensions = { width: 210, height: 158 }, first = parents[0]
        // When an already-placed result gains its own parents, grow the lineage to its left.
        // Preserve the existing node's position even if the user has dragged it since pinning.
        const preferred = first ? { x: first.x, y: Math.max(...parents.map(node => node.y + node.height)) + GAP }
          : existing ? { x: existing.x - dimensions.width - LINE_GAP, y: existing.y + (existing.height - inputs.length * dimensions.height - (inputs.length - 1) * GAP) / 2 } : undefined
        parent = { kind: 'image', input: true, ...(input.sourceImage ? { upstream: input.sourceImage } : {}), id: crypto.randomUUID(),
          ...this.freePoint(dimensions, preferred, nodes, !!preferred), ...dimensions, result: inputRef }
        nodes.push(parent)
      }
      parents.push(parent)
    }
    const ratio = size && finite(size.width) && finite(size.height) && size.width > 0 && size.height > 0 ? size.width / size.height : 1.5
    const dimensions = { width: clamp(190 * ratio, 156, 272), height: clamp(272 / ratio, 100, 190) + 34 }
    const centerY = parents.reduce((sum, p) => sum + p.y + p.height / 2, 0) / Math.max(1, parents.length)
    const preferred = parents.length ? { x: Math.max(...parents.map(n => n.x + n.width)) + LINE_GAP, y: centerY - dimensions.height / 2 } : undefined
    const node: CanvasImage = existing ?? { kind: 'image', id: frameId ?? crypto.randomUUID(), ...this.freePoint(dimensions, preferred, nodes, !!preferred), ...dimensions, result: ref,
      ...(inputAsset ? { input: true as const, ...(inputAsset.sourceImage ? { upstream: inputAsset.sourceImage } : {}) } : {}) }
    if (!existing) nodes.push(node)
    return node
  }
  /** The original viewer follows publications, including cards removed from a full or curated board.
   * Preview-only nodes never enter the saved canvas, consume a slot, or require loading image bytes. */
  previewImages(sessionId: string = this.sessionId): readonly CanvasImage[] {
    if (sessionId !== this.sessionId || this.discarded) return EMPTY_PREVIEW
    const { nodes } = this.snapshot()
    if (this.previewCache?.nodes === nodes) return this.previewCache.images
    const images = nodes.filter((node): node is CanvasImage => node.kind === 'image')
    const byAsset = new Map(images.map((n, i) => [locatorKey(n.result.runId, n.result.items[0].assetId), i]))
    const byUpstream = new Map(images.flatMap((n, i) => n.input && n.upstream ? [[locatorKey(n.upstream.runId, n.upstream.assetId), i] as const] : []))
    const previewNode = (ref: FinalResult): CanvasImage => ({ kind: 'image', result: ref,
      id: 'preview:' + locatorKey(ref.runId, ref.items[0].assetId), x: 0, y: 0, width: 0, height: 0 })
    for (const publication of this.projection?.values() ?? []) {
      for (const item of publication.items) {
        if (!isGeneratedImageOutput(publication, item)) continue
        const key = locatorKey(publication.runId, item.assetId)
        if (byAsset.has(key)) continue
        const ref = imageReference(publication, item, this.sessionId)
        if (!ref) continue
        const proxyIndex = byUpstream.get(key), proxy = proxyIndex === undefined ? undefined : images[proxyIndex]
        if (proxyIndex !== undefined && proxy?.input && sameAssetContent(proxy.result.items[0], item)) {
          byAsset.delete(locatorKey(proxy.result.runId, proxy.result.items[0].assetId))
          images[proxyIndex] = { ...previewNode(ref), id: proxy.id }; byAsset.set(key, proxyIndex)
        } else {
          byAsset.set(key, images.length); images.push(previewNode(ref))
        }
      }
    }
    // Resolve outputs first: a saved copy of a reference only stands in for a missing original.
    for (const node of [...images]) {
      if (node.input) continue
      for (const input of node.result.imageInputs ?? []) {
        if (parentFor(images, node.result, input)) continue
        const ref = imageReference(node.result, input, this.sessionId, true)
        if (ref) images.push({ ...previewNode(ref), input: true, ...(input.sourceImage ? { upstream: input.sourceImage } : {}) })
      }
    }
    this.previewCache = { nodes, images }
    return images
  }
  private mediaNode(ref: MediaReference, nodes: readonly CanvasNode[]): CanvasMedia {
    return { kind: 'media', id: crypto.randomUUID(), ...MEDIA_SIZE, ...this.freePoint(MEDIA_SIZE, undefined, nodes), ...ref }
  }
  /** Project published originals without taking the selection, focus, tab, or user's camera. */
  syncPublications(history: CanvasPublicationHistory): void {
    const hadPreview = Boolean(this.previewCache)
    this.previewCache = undefined
    this.projection = history
    const state = this.snapshot()
    if (this.readFailed || this.discarded) { if (hadPreview) this.notify(); return }
    const hidden = new Set(state.hiddenImages)
    const removedNode = this.removed?.node
    if (removedNode?.kind === 'media') {
      const known = history.observedResult(removedNode.result.assistantMessageId)
      if (known !== undefined && !confirmedMedia(removedNode.result, removedNode.result.items[0], known)) this.removed = null
    }
    let nodes: CanvasNode[] = []
    for (const node of state.nodes) {
      if (node.kind === 'media') {
        const known = history.observedResult(node.result.assistantMessageId)
        if (known === undefined) { nodes.push(node); continue }
        const ref = confirmedMedia(node.result, node.result.items[0], known)
        if (ref) nodes.push(JSON.stringify(node.result) === JSON.stringify(ref.result) ? node : { ...node, ...ref })
        continue
      }
      if (node.kind !== 'image' || node.result.presentation !== 'generated-image') { nodes.push(node); continue }
      const known = history.observedResult(node.result.assistantMessageId)
      if (known === undefined) { nodes.push(node); continue } // A paged-out message retains its last verified card.
      if (known?.runId !== node.result.runId || known.presentation !== 'generated-image' || !known.items.some(item => item.kind === 'image')) continue
      const asset = (node.input ? known.imageInputs : known.items)?.find(item => item.assetId === node.result.items[0].assetId)
      const ref = asset && imageReference(known, asset, this.sessionId, !!node.input)
      if (!ref || !asset || (!node.input && !isGeneratedImageOutput(known,asset)) || !sameAssetContent(node.result.items[0], ref.items[0])) continue
      const upstream = node.input ? asset?.sourceImage : undefined
      nodes.push(JSON.stringify(node.result) === JSON.stringify(ref) && JSON.stringify(node.upstream) === JSON.stringify(upstream)
        ? node : { ...node, result: ref, upstream })
    }
    const loaded = [...history.values()].filter(result => result.sessionId === this.sessionId)
      .sort((a, b) => a.publishedAt - b.publishedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
    let omittedImages = 0, omittedMedia = 0
    for (const result of loaded) for (const item of result.items) {
      if (!isGeneratedImageOutput(result,item) || hidden.has(locatorKey(result.runId, item.assetId)) || (item.imageFrame && hidden.has(frameKey(result.runId, item.imageFrame.index)))) continue
      const ref = imageReference(result, item, this.sessionId)
      if (!ref) continue
      const candidate = [...nodes]
      const existing = candidate.find((n): n is CanvasImage => n.kind === 'image' && !n.input && sameImage(n.result, ref))
      if (existing && !sameAssetContent(existing.result.items[0], ref.items[0])) continue
      this.placeImage(candidate, ref, undefined, undefined, hidden)
      if (candidate.length > MAX_CANVAS_NODES) { omittedImages++; continue }
      nodes = candidate
    }
    const placed = new Set(nodes.flatMap(node => node.kind === 'media' ? [mediaNodeKey(node)] : []))
    for (const result of loaded) for (const item of result.items) {
      if (!publishedMediaFormat(item)) continue
      const key = mediaKey(result.runId, item.assetId)
      if (hidden.has(key) || placed.has(key)) continue
      const ref = mediaReference(result, item, this.sessionId)
      if (!ref) continue
      if (nodes.length >= MAX_CANVAS_NODES) { omittedMedia++; continue }
      nodes.push(this.mediaNode(ref, nodes)); placed.add(key)
    }
    const changed = nodes.length !== state.nodes.length || nodes.some((node, i) => state.nodes[i] !== node)
    if (!changed && state.omittedImages === omittedImages && state.omittedMedia === omittedMedia) { if (hadPreview) this.notify(); return }
    const fit = changed && !state.manualCamera && !state.selection && nodes.some(n => n.kind === 'image' || n.kind === 'media')
    this.update({ ...(changed ? { nodes } : {}), omittedImages, omittedMedia,
      ...(state.selection && !nodes.some(n => n.id === state.selection) ? { selection: null } : {}),
      ...(fit ? { reveal: state.reveal + 1, fitLineageOnReveal: state.reveal + 1 } : {}) }, changed)
  }
  rememberPrompt(result: FinalResult, item: FinalResultItem, text: string): void {
    const nodes = this.snapshot().nodes
    const index = nodes.findIndex(n => n.kind === 'image' && !n.input && n.result.sessionId === result.sessionId && n.result.runId === result.runId &&
      n.result.assistantMessageId === result.assistantMessageId && n.result.items[0].assetId === item.assetId && !n.result.items[0].imageFrame && sameAssetContent(n.result.items[0],item))
    const node = nodes[index]
    if (node?.kind !== 'image' || node.legacyPrompt === text) return
    this.update({ nodes: nodes.map((n,i) => i === index ? { ...node, legacyPrompt: text } : n) }, 'soon')
  }
  retryProjection(): void { if (this.projection) this.syncPublications(this.projection) }
  revealMedia(result: FinalResult, item: FinalResultItem): void {
    const state = this.snapshot()
    if (this.readFailed || this.discarded) throw new Error('暂时无法打开这张画布，请在会话中预览原件。')
    if (result.sessionId !== this.sessionId) throw new Error('只能查看当前会话已发布的媒体。')
    const known = this.projection?.observedResult(result.assistantMessageId)
    const ref = known === undefined ? mediaReference(result, item, this.sessionId) : confirmedMedia(result, item, known)
    if (!ref) throw new Error('这份媒体已不在本轮交付物中，请重新打开会话成果。')
    const key = mediaKey(ref.result.runId, ref.result.items[0].assetId)
    const existing = state.nodes.find((node): node is CanvasMedia => node.kind === 'media' && mediaNodeKey(node) === key)
    if (existing && !confirmedMedia(existing.result, existing.result.items[0], ref.result)) throw new Error('媒体的发布记录不一致，请重新打开会话成果。')
    if (!existing) this.capacity()
    const node = existing ?? this.mediaNode(ref, state.nodes)
    const hidden = state.hiddenImages.filter(id => id !== key)
    const restored = hidden.length !== state.hiddenImages.length
    this.update({ ...(!existing ? { nodes: [...state.nodes, node] } : {}), ...(restored ? { hiddenImages: hidden } : {}),
      selection: node.id, reveal: state.reveal + 1 }, !existing || restored)
    if (!existing && state.omittedMedia) this.retryProjection()
  }
  addImage(result: FinalResult, item: FinalResultItem, size?: Size, loaded: Iterable<FinalResult> = []): void {
    const ref = imageReference(result, item, this.sessionId)
    if (!ref) throw new Error('只能加入当前会话已发布的图片。')
    const state = this.snapshot()
    const hidden = new Set(state.hiddenImages)
    let restored = hidden.delete(locatorKey(ref.runId, item.assetId))
    if (item.imageFrame && hidden.delete(frameKey(ref.runId, item.imageFrame.index))) restored = true
    let nodes = [...state.nodes]
    const selected = this.placeImage(nodes, ref, size, undefined, hidden)
    if (nodes.length > MAX_CANVAS_NODES) throw new Error(`画布最多容纳 ${MAX_CANVAS_NODES} 项，剩余位置不足以放入图片及其来源。`)
    // Reserve the user's requested image and all its immediate inputs first. Each more distant
    // generation is all-or-nothing. No listener, camera or storage sees preliminary placements.
    const sources = loadedImageSources(loaded, this.sessionId), queue = [ref], visited = new Set([locatorKey(ref.runId, ref.items[0].assetId)])
    for (let i = 0; i < queue.length; i++) {
      const child = queue[i]
      for (const input of child.imageInputs ?? []) {
        const origin = input.sourceImage
        if (!origin) continue
        const key = locatorKey(origin.runId, origin.assetId), source = sources.get(key)
        if (!source || visited.has(key) || hidden.has(key) || hidden.has(locatorKey(child.runId, input.assetId)) || !precedes(source.publication, source.asset, child) || !sameAssetContent(source.asset, input)) continue
        visited.add(key)
        const parent = imageReference(source.publication, source.asset, this.sessionId, source.input)
        if (!parent || nodes.some(n => n.kind === 'image' && sameImage(n.result, parent) && !sameAssetContent(n.result.items[0], source.asset))) continue
        const candidate = [...nodes]
        this.placeImage(candidate, parent, undefined, source.input ? source.asset : undefined, hidden)
        if (candidate.length > MAX_CANVAS_NODES) continue
        nodes = candidate
        if (!source.input) queue.push(parent)
      }
    }
    const changed = nodes.length !== state.nodes.length || nodes.some((n, i) => n !== state.nodes[i])
    const reveal = state.reveal + 1
    this.update({ ...(changed ? { nodes } : {}), ...(restored ? { hiddenImages: [...hidden] } : {}), selection: selected.id, reveal,
      ...(state.nodes.length === 0 && nodes.length > 1 && ref.imageInputs?.length ? { fitLineageOnReveal: reveal } : {}) }, changed || restored)
    if (state.omittedImages && changed) this.retryProjection()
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
  setCamera(camera: CanvasCamera, automatic = false): void {
    const state = this.snapshot(), old = state.camera, next = readCamera(camera)
    if (old.zoom !== next.zoom || old.x !== next.x || old.y !== next.y) this.update({ camera: next, ...(!automatic ? { manualCamera: true } : {}) })
  }
  remove(id: string): void {
    const state = this.snapshot(), index = state.nodes.findIndex(n => n.id === id)
    if (index === -1) return
    const node = state.nodes[index]
    this.removed = { node, index }
    const hidden = new Set(state.hiddenImages)
    if (node.kind === 'image-frame') hidden.add(node.id)
    if (node.kind === 'media') hidden.add(mediaNodeKey(node))
    if (node.kind === 'image') {
      hidden.add(locatorKey(node.result.runId, node.result.items[0].assetId))
      if (node.upstream) hidden.add(locatorKey(node.upstream.runId, node.upstream.assetId))
    }
    this.update({ nodes: state.nodes.filter(n => n.id !== id), hiddenImages: [...hidden], selection: state.selection === id ? null : state.selection })
  }
  undoRemove(): void {
    const saved = this.removed
    if (!saved) return
    const state = this.snapshot()
    const { node, index } = saved
    let restored = node
    if (node.kind === 'media') {
      const key = mediaNodeKey(node), known = this.projection?.observedResult(node.result.assistantMessageId)
      if (state.nodes.some(other => other.kind === 'media' && mediaNodeKey(other) === key)) { this.removed = null; return }
      if (known !== undefined) {
        const ref = confirmedMedia(node.result, node.result.items[0], known)
        if (!ref) { this.removed = null; return }
        restored = { ...node, ...ref }
      }
    }
    if (node.kind === 'image' && node.result.presentation === 'generated-image') {
      const known = this.projection?.observedResult(node.result.assistantMessageId)
      const asset = (node.input ? known?.imageInputs : known?.items)?.find(item => item.assetId === node.result.items[0].assetId)
      if (known !== undefined && (known?.runId !== node.result.runId || !known.items.some(item => item.kind === 'image') || !asset || !sameAssetContent(asset, node.result.items[0]))) {
        this.removed = null; return
      }
    }
    if (node.kind === 'image' && state.nodes.some(n => n.kind === 'image' && sameImage(n.result, node.result))) { this.removed = null; return }
    this.capacity()
    const nodes = [...state.nodes]; nodes.splice(index, 0, restored); this.removed = null
    const hidden = new Set(state.hiddenImages)
    if (node.kind === 'image-frame') hidden.delete(node.id)
    if (node.kind === 'media') hidden.delete(mediaNodeKey(node))
    if (node.kind === 'image') {
      hidden.delete(locatorKey(node.result.runId, node.result.items[0].assetId))
      if (node.upstream) hidden.delete(locatorKey(node.upstream.runId, node.upstream.assetId))
    }
    this.update({ nodes, hiddenImages: [...hidden], selection: node.id, reveal: state.reveal + 1 })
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
