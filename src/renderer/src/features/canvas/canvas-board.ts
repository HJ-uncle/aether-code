import type { ImageBatch, ImageBatchFrame, RootRun } from '../../../../shared/root-run'
import { imageInputsForItem, isGeneratedImageOutput, isImageSourceAttachment, normalizeFinalResult, type FinalResult, type FinalResultItem, type ImageSourceAttachment } from '../../../../shared/final-result'
import { publishedMediaFormat, publishedMediaKind, type PublishedMediaFormat } from '../artifacts/final-result-preview-format'
import { mediaPublicationToolCallId, type CanvasMediaTool, type CanvasMediaToolState } from './legacy-image-prompts'
import { placeCanvasGeneration, type CanvasGenerationBox, type CanvasGenerationPlacement } from './canvas-generation-placement'
import { CanvasSpatialIndex, placeSpatialCanvasBox } from './canvas-spatial-index'
import type { MediaAssetRecord, MediaJobRecord } from '../../core/engine/media'
import type { CanvasBoardPersistence } from './canvas-board-persistence'

export interface CanvasPoint { x: number; y: number }
interface Size { width: number; height: number }
export interface CanvasCamera extends CanvasPoint { zoom: number }
interface CanvasBox extends CanvasPoint, Size { id: string }
export interface CanvasNote extends CanvasBox { kind: 'note'; text: string }
export interface CanvasImage extends CanvasBox {
  kind: 'image'
  result: FinalResult
  runSeq?: number | null
  /** An input snapshot is readable even when the original upload is gone. */
  legacyPrompt?: string
  input?: true
  upstream?: { runId: string; assetId: string }
  sourceAttachment?: ImageSourceAttachment
}
export interface CanvasImageFrame extends CanvasBox, ImageBatchFrame { kind: 'image-frame'; runId: string; turnId?: string }
export function isRemovableImageFrame(node: Pick<CanvasImageFrame, 'state'>): boolean {
  return node.state === 'failed' || node.state === 'cancelled' || node.state === 'skipped'
}
export interface CanvasMediaFrame extends CanvasBox {
  kind: 'media-frame'
  runId: string
  turnId?: string
  toolCallId: string
  mediaKind: 'video' | 'audio'
  state: CanvasMediaToolState
  prompt?: string
  error?: string
}
export const isRemovableMediaFrame = (node: Pick<CanvasMediaFrame, 'state'>): boolean => node.state === 'failed' || node.state === 'cancelled' || node.state === 'interrupted'
export function isRemovableNode(node: CanvasNode): boolean {
  return node.kind === 'image-frame' ? isRemovableImageFrame(node) : node.kind === 'media-frame' ? isRemovableMediaFrame(node) : true
}
interface MediaReference { result: FinalResult; format: PublishedMediaFormat; mediaKind: 'video' | 'audio' }
export interface CanvasMedia extends CanvasBox, MediaReference { kind: 'media' }
export type CanvasNode = CanvasNote | CanvasImage | CanvasImageFrame | CanvasMediaFrame | CanvasMedia
export interface CanvasContentSummary {
  total: number
  generating: number
  images: number
  videos: number
  audios: number
  notes: number
  label: string
}
export function summarizeCanvasNodes(nodes: readonly CanvasNode[]): CanvasContentSummary {
  let generating = 0
  let images = 0
  let videos = 0
  let audios = 0
  let notes = 0
  for (const node of nodes) {
    if (node.kind === 'image') images += 1
    else if (node.kind === 'media') {
      if (node.mediaKind === 'video') videos += 1
      else audios += 1
    } else if (node.kind === 'note') notes += 1
    else if (node.kind === 'image-frame') {
      if (node.state === 'queued' || node.state === 'running') generating += 1
    } else if (node.kind === 'media-frame') {
      if (node.state === 'running') generating += 1
    }
  }
  const total = nodes.length
  let label = ''
  if (total > 0) {
    if (generating > 0) {
      const ready = total - generating
      label = ready > 0 ? `${generating} 生成中 · ${ready} 项` : `${generating} 生成中`
    } else if (images === total) label = `${images} 张图`
    else if (videos === total) label = `${videos} 个视频`
    else if (audios === total) label = `${audios} 段音频`
    else if (notes === total) label = `${notes} 条便签`
    else label = `${total} 项内容`
  }
  return { total, generating, images, videos, audios, notes, label }
}
const frameKey = (runId: string, index: number): string => 'frame:' + index + ':' + runId
const mediaFrameKey = (runId: string, toolCallId: string): string => 'media-frame:' + runId + ':' + toolCallId
interface CanvasSnapshot {
  nodes: readonly CanvasNode[]
  camera: CanvasCamera
  selection: string | null
  selectedIds: readonly string[]
  reveal: number
  fitLineageOnReveal?: number
  hiddenImages: readonly string[]
  manualCamera: boolean
  omittedImages: number
  omittedMedia: number
  saveError: string | null
}
interface StoredBoard {
  snapshot: CanvasSnapshot
  framePositions: Map<string, CanvasPoint>
}
interface PlaceImageOptions {
  size?: Size
  inputAsset?: FinalResultItem
  hidden?: ReadonlySet<string>
  preservedImages?: ReadonlyMap<string, CanvasImage>
  protectedSources?: ReadonlySet<string>
  batch?: CanvasProjectionBatch
  automatic?: boolean
}
interface CanvasProjectionBatch {
  sources: ImageSourceLookup
  spatial: CanvasSpatialIndex<CanvasGenerationBox & { id: string }>
  automatic: Set<string>
}

export const MIN_ZOOM = 0.05, MAX_ZOOM = 4, MAX_NOTE_LENGTH = 8192, MAX_CANVAS_NODES = 2000
const GAP = 20, ROW_GAP = 28, GROUP_GAP = 56, LINE_GAP = 72, NOTE_SIZE = { width: 240, height: 184 }, VIDEO_SIZE = { width: 288, height: 162 }, AUDIO_SIZE = { width: 320, height: 84 }

function visualBoxSize(naturalWidth: number, naturalHeight: number, maxDim = 288, minDim = 112): Size {
  const ratio = naturalWidth / naturalHeight
  let width = 196 * Math.sqrt(ratio)
  let height = width / ratio
  // Scale proportionally so small minor axes stay usable without distorting the true ratio.
  const minor = Math.min(width, height)
  if (minor < minDim) {
    const up = minDim / minor
    width *= up
    height *= up
  }
  const major = Math.max(width, height)
  if (major > maxDim) {
    const down = maxDim / major
    width *= down
    height *= down
  }
  return {
    width: Math.max(72, Math.round(width)),
    height: Math.max(72, Math.round(height))
  }
}

function mediaBoxSize(mediaKind: 'video' | 'audio', natural?: { width?: number; height?: number }): Size {
  if (mediaKind === 'audio') return AUDIO_SIZE
  const w = natural?.width, h = natural?.height
  if (finite(w) && finite(h) && w > 0 && h > 0) return visualBoxSize(w, h, 304, 156)
  return VIDEO_SIZE
}
const DEFAULT_CAMERA: CanvasCamera = { x: 0, y: 0, zoom: 1 }
const fresh = (): CanvasSnapshot => ({ nodes: [], camera: DEFAULT_CAMERA, selection: null, selectedIds: [], reveal: 0, hiddenImages: [], manualCamera: false, omittedImages: 0, omittedMedia: 0, saveError: null })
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
  const inputs = input ? [] : imageInputsForItem(result, owned)
  return normalizeFinalResult({ ...result, text: '', items: [asset], imageInputs: inputs.length ? inputs : undefined })
}
const sameImage = (a: FinalResult, b: FinalResult): boolean => a.runId === b.runId && a.turnId === b.turnId && a.items[0].assetId === b.items[0].assetId
const hash = (value: string): string => value.replace(/^sha256:/i, '').toLowerCase()
const sameAssetContent = (a: FinalResultItem, b: FinalResultItem): boolean => a.size === b.size && a.mimeType === b.mimeType && hash(a.sha256) === hash(b.sha256)

function sameUpstream(a?: { runId: string; assetId: string }, b?: { runId: string; assetId: string }): boolean {
  return a === b || (Boolean(a && b) && a!.runId === b!.runId && a!.assetId === b!.assetId)
}

function sameSourceAttachment(a?: ImageSourceAttachment, b?: ImageSourceAttachment): boolean {
  return a === b || (Boolean(a && b) && a!.messageId === b!.messageId && a!.attachmentId === b!.attachmentId)
}

function sameFinalResultItem(a: FinalResultItem, b: FinalResultItem): boolean {
  if (a === b) return true
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.name !== b.name ||
    a.path !== b.path ||
    a.assetId !== b.assetId ||
    a.mimeType !== b.mimeType ||
    a.size !== b.size ||
    a.sha256 !== b.sha256 ||
    a.toolCallId !== b.toolCallId ||
    a.mediaJobId !== b.mediaJobId ||
    a.mediaAssetId !== b.mediaAssetId ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.durationMs !== b.durationMs ||
    !sameUpstream(a.sourceImage, b.sourceImage) ||
    !sameSourceAttachment(a.sourceAttachment, b.sourceAttachment)
  ) return false
  const fa = a.imageFrame, fb = b.imageFrame
  if (fa === fb) return true
  return Boolean(
    fa && fb &&
    fa.index === fb.index &&
    fa.prompt === fb.prompt &&
    fa.durationMs === fb.durationMs
  )
}

function sameFinalResult(a: FinalResult, b: FinalResult): boolean {
  if (a === b) return true
  if (
    a.sessionId !== b.sessionId ||
    a.runId !== b.runId ||
    a.turnId !== b.turnId ||
    a.assistantMessageId !== b.assistantMessageId ||
    a.publishedAt !== b.publishedAt ||
    a.text !== b.text ||
    a.presentation !== b.presentation ||
    a.items.length !== b.items.length
  ) return false
  const ima = a.imageModel, imb = b.imageModel
  if (ima !== imb && (!ima || !imb || ima.modelId !== imb.modelId || ima.displayName !== imb.displayName || ima.imageHostModel !== imb.imageHostModel)) return false
  for (let i = 0; i < a.items.length; i++) if (!sameFinalResultItem(a.items[i], b.items[i])) return false
  const ia = a.imageInputs, ib = b.imageInputs
  if (ia === ib) return true
  if (!ia || !ib || ia.length !== ib.length) return false
  for (let i = 0; i < ia.length; i++) if (!sameFinalResultItem(ia[i], ib[i])) return false
  return true
}

function attachmentKey(sessionId: string, binding: ImageSourceAttachment | undefined, asset: FinalResultItem): string | undefined {
  if (!binding) return undefined
  return 'attachment:' + JSON.stringify([sessionId, binding.messageId, binding.attachmentId, asset.size, asset.mimeType, hash(asset.sha256)])
}

function attachmentNodeKey(node: CanvasImage): string | undefined {
  return node.input && !node.upstream ? attachmentKey(node.result.sessionId, node.sourceAttachment, node.result.items[0]) : undefined
}

function uniqueResultAttachmentBinding(result: FinalResult, input: FinalResultItem): ImageSourceAttachment | undefined {
  if (input.sourceImage || !input.sourceAttachment) return undefined
  const { messageId, attachmentId } = input.sourceAttachment
  const duplicate = (result.imageInputs ?? []).some(other => other.assetId !== input.assetId && !other.sourceImage &&
    other.sourceAttachment?.messageId === messageId && other.sourceAttachment.attachmentId === attachmentId)
  return duplicate ? undefined : input.sourceAttachment
}

function inputAttachmentKey(result: FinalResult, input: FinalResultItem): string | undefined {
  return attachmentKey(result.sessionId, uniqueResultAttachmentBinding(result, input), input)
}

function inputOrigin(asset: FinalResultItem, result?: FinalResult): Pick<CanvasImage, 'upstream' | 'sourceAttachment'> {
  if (asset.sourceImage) return { upstream: asset.sourceImage }
  const binding = result ? uniqueResultAttachmentBinding(result, asset) : asset.sourceAttachment
  return binding ? { sourceAttachment: { messageId: binding.messageId, attachmentId: binding.attachmentId } } : {}
}

function mediaReference(result: FinalResult, item: FinalResultItem, sessionId: string): MediaReference | undefined {
  if (result.sessionId !== sessionId) return undefined
  const owned = result.items.find(entry => entry.kind === item.kind && entry.id === item.id && entry.assetId === item.assetId && sameAssetContent(entry, item))
  if (!owned) return undefined
  const format = publishedMediaFormat(owned)
  const mediaKind = publishedMediaKind(owned)
  if (!format || !mediaKind) return undefined
  const scoped = normalizeFinalResult({ ...result, text: '', items: [owned], presentation: undefined, imageInputs: undefined, imageModel: undefined })
  return scoped ? { result: scoped, format, mediaKind } : undefined
}

function confirmedMedia(result: FinalResult, item: FinalResultItem, publication: FinalResult | null): MediaReference | undefined {
  if (!publication || publication.sessionId !== result.sessionId || publication.assistantMessageId !== result.assistantMessageId ||
    publication.runId !== result.runId || publication.turnId !== result.turnId) return undefined
  return mediaReference(publication, item, result.sessionId)
}

type PublicationMessage = { id: string; finalResult?: FinalResult; run?: Pick<RootRun, 'sessionId' | 'runId' | 'turnId' | 'seq'> }
type ImagePublication = Pick<CanvasImage, 'result' | 'runSeq'>
const imagePublication = (result: FinalResult, runSeq?: CanvasImage['runSeq']): ImagePublication =>
  runSeq === undefined ? { result } : { result, runSeq }
const validRunSeq = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const mergeRunSeq = (a: CanvasImage['runSeq'], b: CanvasImage['runSeq']): CanvasImage['runSeq'] =>
  a === undefined ? b : b === undefined || a === b ? a : null

/** A loaded empty/revoked publication supersedes its old metadata; an absent page does not.
 * This object is ephemeral and belongs to a single engine owner and conversation. */
export class CanvasPublicationHistory {
  private readonly recent = new Map<string, { messageId: string; publication: FinalResult; runSeq?: number | null }>()
  private visible = new Map<string, FinalResult>()
  private runSequences = new Map<string, number | null>()
  private observed: Map<string, FinalResult | undefined> | null = null
  private observedSignature: readonly { id: string; finalResult?: FinalResult }[] | null = null
  constructor(private readonly sessionId: string) {}
  observe(messages: readonly PublicationMessage[]): boolean {
    const sequences = new Map<string, number | null>()
    for (const { run } of messages) {
      if (run?.sessionId !== this.sessionId || !validRunSeq(run.seq)) continue
      const key = locatorKey(run.runId, run.turnId), seen = sequences.get(key)
      sequences.set(key, seen === undefined || seen === run.seq ? run.seq : null)
    }
    // Text/tool streaming leaves both the publication and its ordering evidence intact.
    if (this.observedSignature && this.observedSignature.length === messages.length && sequences.size === this.runSequences.size &&
      [...sequences].every(([key, seq]) => this.runSequences.get(key) === seq) &&
      messages.every((m, i) => this.observedSignature![i].id === m.id && this.observedSignature![i].finalResult === m.finalResult)) return false
    this.runSequences = sequences
    this.observedSignature = messages.map(m => ({ id: m.id, finalResult: m.finalResult }))
    const observed = new Map<string, FinalResult | undefined>()
    for (const m of messages) observed.set(m.id, m.finalResult)
    // Continuation replay may rename a rendered message to assistantSegmentId while
    // FinalResult retains the durable row id. Index both so saved cards stay matched.
    for (const m of messages) {
      if (m.finalResult && m.finalResult.sessionId === this.sessionId && m.finalResult.assistantMessageId !== m.id) {
        observed.set(m.finalResult.assistantMessageId, m.finalResult)
      }
    }
    this.observed = observed
    const visible = new Map<string, FinalResult>()
    for (const [key, seen] of this.recent) {
      const superseded = [seen.messageId, seen.publication.assistantMessageId].some(id => {
        const current = this.observedResult(id)
        return current === null || (current !== undefined && current.runId !== key)
      })
      if (superseded) this.recent.delete(key)
      else seen.runSeq = this.runSequence(seen.publication)
    }
    for (const { id, finalResult: r } of messages) {
      if (!r || r.sessionId !== this.sessionId) continue
      const runSeq = this.runSequence(r)
      this.recent.delete(r.runId)
      if (!r.items.some(item => item.kind === 'image' || publishedMediaFormat(item))) { visible.delete(r.runId); continue }
      const publication = { ...r, text: '' }
      this.recent.set(r.runId, { messageId: id, publication, runSeq }); visible.set(r.runId, publication)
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
  runSequence(result: FinalResult): CanvasImage['runSeq'] {
    if (result.sessionId !== this.sessionId) return undefined
    const seen = this.recent.get(result.runId)
    return mergeRunSeq(seen?.publication.turnId === result.turnId ? seen.runSeq : undefined,
      this.runSequences.get(locatorKey(result.runId, result.turnId)))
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

function precedes(source: ImagePublication, item: FinalResultItem, child: ImagePublication): boolean {
  const from = source.result, to = child.result
  if (from.sessionId !== to.sessionId) return false
  if (from.runId === to.runId) {
    const before = item.imageFrame?.index, after = to.items[0]?.imageFrame?.index
    return from.turnId === to.turnId && before !== undefined && after !== undefined && before < after
  }
  if (source.runSeq === null || child.runSeq === null) return false
  // Appending later frames refreshes the whole manifest; it does not make its first frame newer.
  return source.runSeq !== undefined && child.runSeq !== undefined
    ? source.runSeq < child.runSeq
    : from.publishedAt <= to.publishedAt
}

function verifiedImageSource(source: ImagePublication, asset: FinalResultItem, child: ImagePublication, input: FinalResultItem): boolean {
  return input.sourceImage?.runId === source.result.runId && input.sourceImage.assetId === asset.assetId &&
    sameAssetContent(asset, input) && precedes(source, asset, child)
}

function imageContentKey(sessionId: string, runId: string, assetId: string, asset: FinalResultItem): string {
  return JSON.stringify([sessionId, runId, assetId, asset.size, asset.mimeType, hash(asset.sha256)])
}

type InputReceipt = { owner: CanvasImage; item: FinalResultItem; attachment?: string }

function inputReceipts(nodes: readonly CanvasNode[]): Map<string, InputReceipt | null> {
  const receipts = new Map<string, InputReceipt | null>()
  for (const node of nodes) {
    if (node.kind !== 'image' || node.input) continue
    const { result } = node
    for (const item of result.imageInputs ?? []) {
      const key = imageContentKey(result.sessionId, result.runId, item.assetId, item)
      const attachment = inputAttachmentKey(result, item), previous = receipts.get(key)
      if (previous === undefined) receipts.set(key, { owner: node, item, attachment })
      else if (previous && (previous.attachment !== attachment || previous.owner.result.turnId !== result.turnId ||
        previous.owner.result.assistantMessageId !== result.assistantMessageId || previous.owner.result.publishedAt !== result.publishedAt)) {
        receipts.set(key, null)
      }
    }
  }
  return receipts
}

type ReadInputReceipts = () => ReadonlyMap<string, InputReceipt | null>

function inputReceiptLookup(nodes: readonly CanvasNode[]): ReadInputReceipts {
  let receipts: ReturnType<typeof inputReceipts> | undefined
  return () => receipts ??= inputReceipts(nodes)
}

function referenceAttachmentKey(child: ImagePublication, input: FinalResultItem, receipts: ReadInputReceipts): string | undefined {
  const source = input.sourceImage
  if (!source) return inputAttachmentKey(child.result, input)
  const receipt = receipts().get(imageContentKey(child.result.sessionId, source.runId, source.assetId, input))
  return receipt && verifiedImageSource(receipt.owner, receipt.item, child, input) ? receipt.attachment : undefined
}

function hiddenInput(hidden: ReadonlySet<string>, child: ImagePublication, input: FinalResultItem, receipts: ReadInputReceipts): boolean {
  if (!hidden.size) return false
  const source = input.sourceImage
  if (hidden.has(locatorKey(child.result.runId, input.assetId)) || (source && hidden.has(locatorKey(source.runId, source.assetId)))) return true
  const attachment = referenceAttachmentKey(child, input, receipts)
  return attachment !== undefined && hidden.has(attachment)
}

const imageLocatorKey = (sessionId: string, runId: string, assetId: string): string => JSON.stringify([sessionId, runId, assetId])
const nodeImageLocator = ({ result }: ImagePublication): string => imageLocatorKey(result.sessionId, result.runId, result.items[0].assetId)

interface ImageSourceLookup {
  assets: Map<string, CanvasImage | null>
  inputs: Map<string, CanvasImage>
  proxies: Map<string, CanvasImage>
  attachments: Map<string, CanvasImage>
  identities: Map<string, CanvasImage>
  identity: (node: CanvasImage) => string
  receipts: ReadInputReceipts
  remember: (node: CanvasImage) => void
}

function imageSourceLookup(nodes: readonly CanvasNode[]): ImageSourceLookup {
  const assets = new Map<string, CanvasImage | null>(), inputs = new Map<string, CanvasImage>(), proxies = new Map<string, CanvasImage>()
  const attachments = new Map<string, CanvasImage>(), identities = new Map<string, CanvasImage>()
  const identity = (node: CanvasImage): string => JSON.stringify([!!node.input, node.result.runId, node.result.turnId, node.result.items[0].assetId])
  const remember = (node: CanvasImage): void => {
    const ownIdentity = identity(node)
    if (identities.get(ownIdentity) === node) return
    identities.set(ownIdentity, node)
    const { sessionId, runId } = node.result, item = node.result.items[0], locator = nodeImageLocator(node)
    assets.set(locator, assets.has(locator) ? null : node)
    if (!node.input) return
    const own = imageContentKey(sessionId, runId, item.assetId, item)
    if (!inputs.has(own)) inputs.set(own, node)
    if (node.upstream) {
      const upstream = imageContentKey(sessionId, node.upstream.runId, node.upstream.assetId, item)
      if (!proxies.has(upstream)) proxies.set(upstream, node)
    }
    const attachment = attachmentNodeKey(node)
    if (attachment && !attachments.has(attachment)) attachments.set(attachment, node)
  }
  for (const node of nodes) if (node.kind === 'image') remember(node)
  return { assets, inputs, proxies, attachments, identities, identity, receipts: inputReceiptLookup(nodes), remember }
}


function exactImageSource(sources: ImageSourceLookup, child: ImagePublication, input: FinalResultItem): CanvasImage | undefined {
  const source = input.sourceImage
  if (!source) return undefined
  const candidate = sources.assets.get(imageLocatorKey(child.result.sessionId, source.runId, source.assetId))
  return candidate && verifiedImageSource(candidate, candidate.result.items[0], child, input) ? candidate : undefined
}

function createsImageCycle(sources: ImageSourceLookup, source: CanvasImage, child: ImagePublication): boolean {
  if (source.input) return false
  const from = source.result, to = child.result
  // Any cycle must include an edge that goes backwards against this ordering. This matters
  // when only some of the runs have a sequence and the rest fall back to manifest times.
  if (from.publishedAt < to.publishedAt || (from.publishedAt === to.publishedAt && from.runId <= to.runId)) return false
  const queue = [source], visited = new Set([source.id])
  for (const current of queue) for (const input of current.result.imageInputs ?? []) {
    if (verifiedImageSource(child, to.items[0], current, input)) return true
    const parent = exactImageSource(sources, current, input)
    if (parent && !parent.input && !visited.has(parent.id)) { queue.push(parent); visited.add(parent.id) }
  }
  return false
}

/** Bytes validate a claimed source; they cannot identify an independently uploaded file. */
function parentFor(sources: ImageSourceLookup, child: ImagePublication, input: FinalResultItem): CanvasImage | undefined {
  const { sessionId, runId, turnId } = child.result
  const exact = exactImageSource(sources, child, input)
  if (exact && !createsImageCycle(sources, exact, child)) return exact
  const own = sources.inputs.get(imageContentKey(sessionId, runId, input.assetId, input))
  if (own?.result.turnId === turnId) return own
  const source = input.sourceImage
  if (source) {
    const proxy = sources.proxies.get(imageContentKey(sessionId, source.runId, source.assetId, input))
    if (proxy) return proxy
  }
  const binding = referenceAttachmentKey(child, input, sources.receipts)
  return binding ? sources.attachments.get(binding) : undefined
}

function* resolvedImageInputs(nodes: readonly CanvasNode[], sources = imageSourceLookup(nodes)): Generator<{ from: CanvasImage; to: CanvasImage; input: FinalResultItem }> {
  for (const to of nodes) if (to.kind === 'image' && !to.input) {
    for (const input of to.result.imageInputs ?? []) {
      const from = parentFor(sources, to, input)
      if (from && from.id !== to.id) yield { from, to, input }
    }
  }
}

function explicitImageSources(nodes: readonly CanvasNode[], publications: readonly FinalResult[], sessionId: string): Set<string> {
  const protectedSources = new Set<string>()
  for (const publication of publications) {
    if (publication.sessionId !== sessionId) continue
    for (const { sourceImage } of publication.imageInputs ?? []) {
      if (sourceImage) protectedSources.add(imageLocatorKey(sessionId, sourceImage.runId, sourceImage.assetId))
    }
  }
  for (const node of nodes) {
    const inputs = node.kind === 'image' && node.result.sessionId === sessionId ? node.result.imageInputs
      : node.kind === 'image-frame' && node.state === 'running' ? node.confirmedInputs : undefined
    for (const { sourceImage } of inputs ?? []) {
      if (sourceImage) protectedSources.add(imageLocatorKey(sessionId, sourceImage.runId, sourceImage.assetId))
    }
  }
  return protectedSources
}

function replaceableImageProxy(nodes: readonly CanvasNode[], publication: ImagePublication, protectedSources: ReadonlySet<string>): CanvasImage | undefined {
  const { result } = publication, item = result.items[0]
  const candidates = nodes.filter((node): node is CanvasImage => node.kind === 'image' && node.input === true &&
    node.result.sessionId === result.sessionId && node.upstream?.runId === result.runId && node.upstream.assetId === item.assetId &&
    sameAssetContent(node.result.items[0], item) && !protectedSources.has(nodeImageLocator(node)))
  if (!candidates.length) return undefined
  const sources = imageSourceLookup(nodes), uses = [...resolvedImageInputs(nodes, sources)]
  return candidates.find(proxy => {
    const dependents = uses.filter(({ from }) => from === proxy)
    if (!dependents.length) return false
    const candidate = { ...proxy, ...publication, input: undefined }
    return dependents.every(({ to, input }) => verifiedImageSource(candidate, item, to, input) && !createsImageCycle(sources, candidate, to))
  })
}

function collapseImageInputs<T extends CanvasNode>(nodes: T[], protectedSources: ReadonlySet<string>): T[] {
  if (!nodes.some(node => node.kind === 'image' && node.input && node.upstream && !protectedSources.has(nodeImageLocator(node)))) return nodes
  const sources = imageSourceLookup(nodes), redundant = new Set<string>(), inUse = new Set<string>()
  for (const { from, to, input } of resolvedImageInputs(nodes, sources)) {
    if (from.input) inUse.add(from.id)
    if (!verifiedImageSource(from, from.result.items[0], to, input)) continue
    const { sessionId, runId, turnId } = to.result
    const snapshot = sources.inputs.get(imageContentKey(sessionId, runId, input.assetId, input))
    if (snapshot?.upstream && snapshot.result.turnId === turnId && sameUpstream(snapshot.upstream, input.sourceImage) &&
      !protectedSources.has(nodeImageLocator(snapshot))) redundant.add(snapshot.id)
  }
  for (const id of inUse) redundant.delete(id)
  return redundant.size ? nodes.filter(node => !redundant.has(node.id)) : nodes
}

export function canvasPublishedImageLinks(nodes: readonly CanvasNode[]): { from: CanvasImage; to: CanvasImage }[] {
  const links: { from: CanvasImage; to: CanvasImage }[] = [], seen = new Set<string>()
  for (const { from, to } of resolvedImageInputs(nodes)) {
    const key = JSON.stringify([from.id, to.id])
    if (!seen.has(key)) { seen.add(key); links.push({ from, to }) }
  }
  return links
}

type ImageCanvasLink = { from: CanvasImage; to: CanvasImage | CanvasImageFrame }
/** Moving cards changes endpoint coordinates, never their publication lineage. */
export function canvasLinksAfterMove(previous: readonly CanvasNode[], nodes: readonly CanvasNode[], links: readonly ImageCanvasLink[]): ImageCanvasLink[] | null {
  if (previous.length !== nodes.length || !links.length) return null
  const current = new Map(nodes.map(node => [node.id, node]))
  for (let index = 0; index < nodes.length; index++) {
    const before = previous[index], after = nodes[index]
    if (before.id !== after.id || before.kind !== after.kind) return null
    const beforeKeys = Object.keys(before) as (keyof CanvasNode)[], afterKeys = Object.keys(after)
    if (beforeKeys.length !== afterKeys.length) return null
    for (const key of beforeKeys) if (key !== 'x' && key !== 'y' && !Object.is(before[key], after[key])) return null
  }
  const moved: ImageCanvasLink[] = []
  for (const { from, to } of links) {
    const nextFrom = current.get(from.id), nextTo = current.get(to.id)
    if (nextFrom?.kind !== 'image' || nextTo?.kind !== 'image' && nextTo?.kind !== 'image-frame') return null
    moved.push({ from: nextFrom, to: nextTo })
  }
  return moved
}

export function canvasImageLinks(nodes: readonly CanvasNode[]): ImageCanvasLink[] {
  const published = canvasPublishedImageLinks(nodes), links: ImageCanvasLink[] = [...published]
  const images = nodes.filter((node): node is CanvasImage => node.kind === 'image')
  for (const node of nodes) {
    if (node.kind !== 'image-frame' || node.state !== 'running') continue
    const seen = new Set(published.filter(link => link.to.id === node.id).map(link => link.from.id))
    for (const input of node.confirmedInputs ?? []) {
      const parent = input.sourceImage ? confirmedImageSource(images, input.sourceImage, node)
        : input.sourceAttachment ? confirmedAttachmentSource(images, input.sourceAttachment) : undefined
      if (parent && parent.id !== node.id && !seen.has(parent.id)) { seen.add(parent.id); links.push({ from: parent, to: node }) }
    }
  }
  return links
}

function confirmedAttachmentSource(images: readonly CanvasImage[], source: { messageId: string; attachmentId: string }): CanvasImage | undefined {
  return images.find(image => image.input && !image.upstream && image.sourceAttachment?.messageId === source.messageId &&
    image.sourceAttachment.attachmentId === source.attachmentId)
}

function confirmedImageSource(images: readonly CanvasImage[], source: { runId: string; assetId: string }, frame: CanvasImageFrame): CanvasImage | undefined {
  const match = images.find(node => node.result.runId === source.runId && node.result.items[0].assetId === source.assetId)
    ?? images.find(node => node.input && node.upstream?.runId === source.runId && node.upstream.assetId === source.assetId)
  if (!match) return undefined
  if (match.result.runId === frame.runId) {
    const from = match.result.items[0].imageFrame?.index
    if (match.result.turnId !== frame.turnId || from === undefined || from >= frame.index) return undefined
  }
  return match
}

type ImagePreviewLink = ReturnType<typeof canvasPublishedImageLinks>[number]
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
  links: readonly ImagePreviewLink[] = canvasPublishedImageLinks(nodes)): CanvasImage[] {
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
  const matching = images.find(own)
  if (matching) return matching
  const sources = imageSourceLookup(images)
  for (const child of images) {
    if (child.input || child.result.runId !== ref.runId) continue
    const input = child.result.imageInputs?.find(item => item.assetId === ref.assetId)
    if (input) {
      const parent = parentFor(sources, child, input)
      if (parent) return parent
    }
  }
  return images.find(node => node.input && node.upstream?.runId === ref.runId && node.upstream.assetId === ref.assetId)
}
function readFramePositions(value: unknown): Map<string, CanvasPoint> {
  const positions = new Map<string, CanvasPoint>()
  if (!record(value)) return positions
  for (const [id, point] of Object.entries(value)) {
    if (positions.size >= MAX_CANVAS_NODES) break
    if (!id || id.length > 8300 || !record(point) || !finite(point.x) || !finite(point.y)) continue
    positions.set(id, { x: point.x, y: point.y })
  }
  return positions
}

function readBoard(serialized: string | null, sessionId: string): StoredBoard {
  if (!serialized) return { snapshot: fresh(), framePositions: new Map() }
  const value: unknown = JSON.parse(serialized)
  if (!record(value) || value.v !== 1 || !Array.isArray(value.nodes)) throw new Error('未知画布格式')
  const nodes: CanvasNode[] = [], ids = new Set<string>(), images = new Set<string>(), attachments = new Set<string>(), media = new Set<string>()
  const imageKey = (node: CanvasImage): string => JSON.stringify([!!node.input, node.result.runId, node.result.turnId, node.result.items[0].assetId])
  for (const n of value.nodes.slice(0, MAX_CANVAS_NODES)) {
    if (!record(n) || typeof n.id !== 'string' || !n.id || n.id.length > 8300 || ids.has(n.id) || !finite(n.x) || !finite(n.y) || !finite(n.width) || !finite(n.height)) continue
    const box = { id: n.id, x: n.x, y: n.y, width: clamp(n.width, 100, 600), height: clamp(n.height, 80, 600) }
    if (n.kind === 'note' && typeof n.text === 'string') nodes.push({ ...box, kind: 'note', text: n.text.slice(0, MAX_NOTE_LENGTH) })
    else if (n.kind === 'image') {
      const result = normalizeFinalResult(n.result)
      if (!result || result.items.length !== 1) continue
      const owned = imageReference(result, result.items[0], sessionId)
      if (!owned || images.has(JSON.stringify([n.input === true, owned.runId, owned.turnId, owned.items[0].assetId]))) continue
      const origin = n.input === true && record(n.upstream) && typeof n.upstream.runId === 'string' && typeof n.upstream.assetId === 'string'
        ? { runId: n.upstream.runId, assetId: n.upstream.assetId } : undefined
      const binding = n.input === true && !origin && isImageSourceAttachment(n.sourceAttachment) ? n.sourceAttachment : undefined
      const imageNode: CanvasImage = { ...box, kind: 'image', result: owned,
        ...(n.runSeq === null || validRunSeq(n.runSeq) ? { runSeq: n.runSeq } : {}),
        ...(n.input !== true && typeof n.legacyPrompt === 'string' && n.legacyPrompt.length <= 32000 ? { legacyPrompt: n.legacyPrompt } : {}),
        ...(n.input === true ? { input: true } : {}), ...(origin ? { upstream: origin } : {}),
        ...(binding ? { sourceAttachment: { messageId: binding.messageId, attachmentId: binding.attachmentId } } : {}) }
      const attachment = attachmentNodeKey(imageNode)
      if (attachment && attachments.has(attachment)) continue
      nodes.push(imageNode); images.add(imageKey(imageNode)); if (attachment) attachments.add(attachment)
    } else if (n.kind === 'media') {
      const result = normalizeFinalResult(n.result)
      if (result?.items.length !== 1) continue
      const owned = mediaReference(result, result.items[0], sessionId)
      if (!owned || media.has(mediaKey(result.runId, result.items[0].assetId))) continue
      nodes.push({ ...box, kind: 'media', ...owned }); media.add(mediaKey(result.runId, result.items[0].assetId))
    } else continue
    ids.add(n.id)
  }
  const camera = readCamera(value.camera)
  const manualCamera = typeof value.manualCamera === 'boolean' ? value.manualCamera : camera.zoom !== 1 || camera.x !== 0 || camera.y !== 0
  const autoFit = !manualCamera && nodes.some(n => n.kind === 'media' || (n.kind === 'image' && n.result.presentation === 'generated-image'))
  return {
    snapshot: { ...fresh(), nodes, camera, manualCamera, hiddenImages: Array.isArray(value.hiddenImages) ? value.hiddenImages.filter((id): id is string => typeof id === 'string') : [],
      ...(autoFit ? { reveal: 1, fitLineageOnReveal: 1 } : {}) },
    framePositions: readFramePositions(value.framePositions)
  }
}

function nodeFrameIndex(node: CanvasNode): number | undefined {
  if (node.kind === 'image-frame') return node.index
  if (node.kind === 'image' && !node.input) return node.result.items[0].imageFrame?.index
  return undefined
}

function nodePublishedAt(node: CanvasNode): number | undefined {
  if (node.kind === 'image' || node.kind === 'media') return node.result.publishedAt
  return undefined
}

function layoutGridBand(items: readonly CanvasNode[], startY: number, maxCols = 4): { positions: Map<string, CanvasPoint>; height: number } {
  const positions = new Map<string, CanvasPoint>()
  if (!items.length) return { positions, height: 0 }
  const cols = Math.min(maxCols, Math.max(1, items.length))
  const colWidths = Array.from({ length: cols }, () => 0)
  for (let i = 0; i < items.length; i++) {
    const col = i % cols
    colWidths[col] = Math.max(colWidths[col], items[i].width)
  }
  const colX: number[] = []
  let xCursor = 0
  for (let c = 0; c < cols; c++) {
    colX.push(xCursor)
    xCursor += colWidths[c] + GAP
  }
  let yCursor = startY
  for (let rowStart = 0; rowStart < items.length; rowStart += cols) {
    let rowHeight = 0
    for (let c = 0; c < cols && rowStart + c < items.length; c++) {
      const node = items[rowStart + c]
      positions.set(node.id, { x: colX[c], y: yCursor })
      rowHeight = Math.max(rowHeight, node.height)
    }
    yCursor += rowHeight + (rowStart + cols < items.length ? ROW_GAP : 0)
  }
  return { positions, height: yCursor - startY }
}

/** Arrange cards by lineage and batch context: workflows flow left-to-right in bands,
 * while standalone images, media and notes group cleanly underneath without overlap. */
function computeArrangedPositions(nodes: readonly CanvasNode[]): Map<string, CanvasPoint> {
  const positions = new Map<string, CanvasPoint>()
  if (!nodes.length) return positions

  const byId = new Map(nodes.map(node => [node.id, node]))
  const orderIndex = new Map(nodes.map((node, index) => [node.id, index]))
  const outgoing = new Map<string, string[]>()
  const incoming = new Map<string, string[]>()
  const edgeSet = new Set<string>()
  const addDirectedEdge = (fromId: string, toId: string): void => {
    if (fromId === toId || !byId.has(fromId) || !byId.has(toId)) return
    const key = fromId + '\0' + toId
    if (edgeSet.has(key)) return
    // Guard against cycles so topological layering always terminates cleanly.
    const stack = [toId], seen = new Set<string>()
    while (stack.length) {
      const current = stack.pop()!
      if (current === fromId) return
      if (seen.has(current)) continue
      seen.add(current)
      for (const next of outgoing.get(current) ?? []) stack.push(next)
    }
    edgeSet.add(key)
    const out = outgoing.get(fromId) ?? []
    out.push(toId)
    outgoing.set(fromId, out)
    const inc = incoming.get(toId) ?? []
    inc.push(fromId)
    incoming.set(toId, inc)
  }

  // 1. Explicit verified image lineage links (references, edits, merges, forks).
  for (const { from, to } of canvasImageLinks(nodes)) addDirectedEdge(from.id, to.id)

  // 2. Same-batch storyboard / frame continuity when no explicit parent edge overrides it.
  const batches = new Map<string, CanvasNode[]>()
  for (const node of nodes) {
    const index = nodeFrameIndex(node)
    if (index === undefined) continue
    const runId = node.kind === 'image-frame' ? node.runId : (node as CanvasImage).result.runId
    const list = batches.get(runId) ?? []
    list.push(node)
    batches.set(runId, list)
  }
  const latestOtherOutput = (runId: string): CanvasImage | undefined => nodes
    .filter((n): n is CanvasImage => n.kind === 'image' && !n.input && n.result.runId !== runId && isGeneratedImageOutput(n.result, n.result.items[0]))
    .sort((a, b) => b.result.publishedAt - a.result.publishedAt || (b.result.items[0].imageFrame?.index ?? 0) - (a.result.items[0].imageFrame?.index ?? 0))[0]

  for (const [runId, members] of batches) {
    members.sort((a, b) => (nodeFrameIndex(a) ?? 0) - (nodeFrameIndex(b) ?? 0) || (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0))
    for (let i = 0; i < members.length; i++) {
      const current = members[i]
      if ((incoming.get(current.id)?.length ?? 0) > 0) continue
      if (i > 0) addDirectedEdge(members[i - 1].id, current.id)
      else if (current.kind === 'image-frame' && current.useLastImage) {
        const previous = latestOtherOutput(runId)
        if (previous) addDirectedEdge(previous.id, current.id)
      }
    }
  }

  // 3. Find weakly connected components among visual/image-frame nodes.
  const visualNodes = nodes.filter((n): n is CanvasImage | CanvasImageFrame => n.kind === 'image' || n.kind === 'image-frame')
  const visualSet = new Set(visualNodes.map(n => n.id))
  const visited = new Set<string>()
  const linkedComponents: (CanvasImage | CanvasImageFrame)[][] = []
  const standaloneVisual: (CanvasImage | CanvasImageFrame)[] = []

  const compareNode = (a: CanvasNode, b: CanvasNode): number => {
    const ta = nodePublishedAt(a) ?? Number.MAX_SAFE_INTEGER
    const tb = nodePublishedAt(b) ?? Number.MAX_SAFE_INTEGER
    if (ta !== tb) return ta - tb
    const fa = nodeFrameIndex(a) ?? Number.MAX_SAFE_INTEGER
    const fb = nodeFrameIndex(b) ?? Number.MAX_SAFE_INTEGER
    if (fa !== fb) return fa - fb
    return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0)
  }

  for (const node of visualNodes) {
    if (visited.has(node.id)) continue
    const component: (CanvasImage | CanvasImageFrame)[] = []
    const queue = [node.id]
    visited.add(node.id)
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i]
      const current = byId.get(id)
      if (current && (current.kind === 'image' || current.kind === 'image-frame')) component.push(current)
      for (const neighbor of [...(outgoing.get(id) ?? []), ...(incoming.get(id) ?? [])]) {
        if (visualSet.has(neighbor) && !visited.has(neighbor)) {
          visited.add(neighbor)
          queue.push(neighbor)
        }
      }
    }
    if (component.length >= 2) linkedComponents.push(component)
    else standaloneVisual.push(component[0])
  }

  const componentRank = (component: readonly CanvasNode[]): { time: number; order: number } => {
    let minOutputTime = Number.MAX_SAFE_INTEGER
    let minAnyTime = Number.MAX_SAFE_INTEGER
    let minOrder = Number.MAX_SAFE_INTEGER
    for (const node of component) {
      const time = nodePublishedAt(node)
      if (time !== undefined) {
        minAnyTime = Math.min(minAnyTime, time)
        if (node.kind === 'image' && !node.input) minOutputTime = Math.min(minOutputTime, time)
      }
      minOrder = Math.min(minOrder, orderIndex.get(node.id) ?? 0)
    }
    return { time: minOutputTime !== Number.MAX_SAFE_INTEGER ? minOutputTime : minAnyTime, order: minOrder }
  }
  linkedComponents.sort((a, b) => {
    const ra = componentRank(a), rb = componentRank(b)
    return ra.time - rb.time || ra.order - rb.order
  })

  // 4. Layout each connected workflow component left-to-right by topological depth.
  let cursorY = 0
  for (const component of linkedComponents) {
    const compIds = new Set(component.map(n => n.id))
    const inDeg = new Map<string, number>()
    const compOut = new Map<string, string[]>()
    const compIn = new Map<string, string[]>()
    for (const node of component) {
      const inc = (incoming.get(node.id) ?? []).filter(id => compIds.has(id))
      const out = (outgoing.get(node.id) ?? []).filter(id => compIds.has(id))
      compIn.set(node.id, inc)
      compOut.set(node.id, out)
      inDeg.set(node.id, inc.length)
    }

    const layerOf = new Map<string, number>()
    const ready = component.filter(n => (inDeg.get(n.id) ?? 0) === 0).sort(compareNode).map(n => n.id)
    const topo: string[] = []
    for (let i = 0; i < ready.length; i++) {
      const id = ready[i]
      topo.push(id)
      const depth = layerOf.get(id) ?? 0
      layerOf.set(id, depth)
      for (const next of compOut.get(id) ?? []) {
        layerOf.set(next, Math.max(layerOf.get(next) ?? 0, depth + 1))
        const remaining = (inDeg.get(next) ?? 1) - 1
        inDeg.set(next, remaining)
        if (remaining === 0) ready.push(next)
      }
    }
    for (const node of component) if (!layerOf.has(node.id)) { layerOf.set(node.id, 0); topo.push(node.id) }

    // Pull source inputs right to sit immediately before their earliest consumer
    // (e.g. an uploaded secondary reference feeding a later merge node).
    for (let i = topo.length - 1; i >= 0; i--) {
      const id = topo[i]
      if ((compIn.get(id)?.length ?? 0) > 0) continue
      const children = compOut.get(id) ?? []
      if (!children.length) continue
      const minChildLayer = Math.min(...children.map(childId => layerOf.get(childId) ?? 0))
      if (minChildLayer > 0) layerOf.set(id, minChildLayer - 1)
    }

    const maxLayer = Math.max(...layerOf.values())
    const layers: (CanvasImage | CanvasImageFrame)[][] = Array.from({ length: maxLayer + 1 }, () => [])
    for (const node of component) layers[layerOf.get(node.id) ?? 0].push(node)

    // Order each layer by parent barycenter to minimize crossings and keep branches grouped.
    layers[0].sort(compareNode)
    const rankInLayer = new Map<string, number>()
    const recordRanks = (layer: readonly CanvasNode[]): void => {
      layer.forEach((node, index) => rankInLayer.set(node.id, index))
    }
    recordRanks(layers[0])

    const receipts = inputReceiptLookup(nodes)
    const inputOrderHint = (parentId: string, childId: string): number => {
      const child = byId.get(childId), parent = byId.get(parentId)
      if (child?.kind !== 'image' || parent?.kind !== 'image') return 0
      const inputs = child.result.imageInputs ?? []
      const parentAttachment = attachmentNodeKey(parent)
      const idx = inputs.findIndex(item =>
        (item.sourceImage && item.sourceImage.runId === parent.result.runId && item.sourceImage.assetId === parent.result.items[0].assetId) ||
        (parent.input && parent.result.runId === child.result.runId && parent.result.items[0].assetId === item.assetId) ||
        (parent.input && parent.upstream && item.sourceImage && parent.upstream.runId === item.sourceImage.runId && parent.upstream.assetId === item.sourceImage.assetId) ||
        (parentAttachment !== undefined && referenceAttachmentKey(child, item, receipts) === parentAttachment)
      )
      return idx >= 0 ? idx : inputs.length
    }

    for (let l = 1; l <= maxLayer; l++) {
      layers[l].sort((a, b) => {
        const pa = compIn.get(a.id) ?? [], pb = compIn.get(b.id) ?? []
        const ba = pa.length ? pa.reduce((sum, id) => sum + (rankInLayer.get(id) ?? 0), 0) / pa.length : Number.MAX_SAFE_INTEGER
        const bb = pb.length ? pb.reduce((sum, id) => sum + (rankInLayer.get(id) ?? 0), 0) / pb.length : Number.MAX_SAFE_INTEGER
        if (ba !== bb) return ba - bb
        return compareNode(a, b)
      })
      recordRanks(layers[l])
    }

    // One backward pass aligns pulled-right sources (and multi-parent inputs) beside their consumer.
    for (let l = maxLayer - 1; l >= 0; l--) {
      layers[l].sort((a, b) => {
        const ca = compOut.get(a.id) ?? [], cb = compOut.get(b.id) ?? []
        const ba = ca.length ? ca.reduce((sum, id) => sum + (rankInLayer.get(id) ?? 0), 0) / ca.length : Number.MAX_SAFE_INTEGER
        const bb = cb.length ? cb.reduce((sum, id) => sum + (rankInLayer.get(id) ?? 0), 0) / cb.length : Number.MAX_SAFE_INTEGER
        if (ba !== bb) return ba - bb
        if (ca.length === 1 && cb.length === 1 && ca[0] === cb[0]) {
          const hintDiff = inputOrderHint(a.id, ca[0]) - inputOrderHint(b.id, cb[0])
          if (hintDiff !== 0) return hintDiff
        }
        return compareNode(a, b)
      })
      recordRanks(layers[l])
    }

    // Forward pass once more after source alignment so children follow their settled parents.
    for (let l = 1; l <= maxLayer; l++) {
      layers[l].sort((a, b) => {
        const pa = compIn.get(a.id) ?? [], pb = compIn.get(b.id) ?? []
        const ba = pa.length ? pa.reduce((sum, id) => sum + (rankInLayer.get(id) ?? 0), 0) / pa.length : Number.MAX_SAFE_INTEGER
        const bb = pb.length ? pb.reduce((sum, id) => sum + (rankInLayer.get(id) ?? 0), 0) / pb.length : Number.MAX_SAFE_INTEGER
        if (ba !== bb) return ba - bb
        return compareNode(a, b)
      })
      recordRanks(layers[l])
    }

    // Compute column X offsets with LINE_GAP spacing for horizontal lineage arrows.
    const colWidth = layers.map(layer => layer.reduce((max, node) => Math.max(max, node.width), 0))
    const colX: number[] = []
    let xAcc = 0
    for (let l = 0; l <= maxLayer; l++) {
      colX.push(xAcc)
      xAcc += colWidth[l] + LINE_GAP
    }

    // Assign Y per layer aligned with parents' vertical center, enforcing ROW_GAP separation.
    const localPos = new Map<string, CanvasPoint>()
    for (let l = 0; l <= maxLayer; l++) {
      let minNextY = -Infinity
      for (const node of layers[l]) {
        const parents = (compIn.get(node.id) ?? []).map(id => localPos.get(id) ? { pos: localPos.get(id)!, node: byId.get(id)! } : null).filter((entry): entry is { pos: CanvasPoint; node: CanvasNode } => Boolean(entry))
        const desiredY = parents.length
          ? parents.reduce((sum, entry) => sum + entry.pos.y + entry.node.height / 2, 0) / parents.length - node.height / 2
          : Number.isFinite(minNextY) ? minNextY : 0
        const y = Number.isFinite(minNextY) ? Math.max(desiredY, minNextY) : desiredY
        const x = colX[l] + Math.round((colWidth[l] - node.width) / 2)
        localPos.set(node.id, { x, y })
        minNextY = y + node.height + ROW_GAP
      }
    }

    // Gently center single-parent forks toward their children without colliding with siblings.
    for (let l = maxLayer - 1; l >= 0; l--) {
      const layer = layers[l]
      for (let i = layer.length - 1; i >= 0; i--) {
        const node = layer[i]
        const children = (compOut.get(node.id) ?? []).map(id => localPos.get(id) ? { pos: localPos.get(id)!, node: byId.get(id)! } : null).filter((entry): entry is { pos: CanvasPoint; node: CanvasNode } => Boolean(entry))
        if (!children.length) continue
        const targetY = children.reduce((sum, entry) => sum + entry.pos.y + entry.node.height / 2, 0) / children.length - node.height / 2
        const current = localPos.get(node.id)!
        const lowerBound = i > 0 ? localPos.get(layer[i - 1].id)!.y + layer[i - 1].height + ROW_GAP : -Infinity
        const upperBound = i + 1 < layer.length ? localPos.get(layer[i + 1].id)!.y - node.height - ROW_GAP : Infinity
        const clamped = Math.max(lowerBound, Math.min(upperBound, targetY))
        if (Number.isFinite(clamped)) localPos.set(node.id, { x: current.x, y: clamped })
      }
    }

    const minX = Math.min(...[...localPos.values()].map(p => p.x))
    const minY = Math.min(...[...localPos.values()].map(p => p.y))
    let maxBottom = 0
    for (const node of component) {
      const p = localPos.get(node.id)!
      const finalX = p.x - minX
      const finalY = cursorY + (p.y - minY)
      positions.set(node.id, { x: finalX, y: finalY })
      maxBottom = Math.max(maxBottom, finalY + node.height)
    }
    cursorY = maxBottom + GROUP_GAP
  }

  // 5. Place standalone images/frames, media deliverables, and notes in clean sections below.
  standaloneVisual.sort(compareNode)
  if (standaloneVisual.length) {
    const band = layoutGridBand(standaloneVisual, cursorY, 4)
    for (const [id, point] of band.positions) positions.set(id, point)
    cursorY += band.height + GROUP_GAP
  }

  const mediaNodes = nodes.filter((n): n is CanvasMedia => n.kind === 'media').sort(compareNode)
  if (mediaNodes.length) {
    const band = layoutGridBand(mediaNodes, cursorY, 4)
    for (const [id, point] of band.positions) positions.set(id, point)
    cursorY += band.height + GROUP_GAP
  }

  const noteNodes = nodes.filter((n): n is CanvasNote => n.kind === 'note')
  if (noteNodes.length) {
    const band = layoutGridBand(noteNodes, cursorY, 4)
    for (const [id, point] of band.positions) positions.set(id, point)
  }

  return positions
}

function boxesOverlap(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }, gap: number): boolean {
  return a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y
}

/** Keep a locally arranged subset intact as a rigid block, nudging it past unselected cards if needed. */
function placeArrangedSubset(subset: readonly CanvasNode[], others: readonly CanvasNode[]): Map<string, CanvasPoint> {
  const local = computeArrangedPositions(subset)
  const anchorX = Math.min(...subset.map(n => n.x))
  const anchorY = Math.min(...subset.map(n => n.y))
  const rel = subset.map(node => {
    const pos = local.get(node.id) ?? { x: 0, y: 0 }
    return { id: node.id, rx: pos.x, ry: pos.y, width: node.width, height: node.height }
  })
  const blockWidth = Math.max(...rel.map(item => item.rx + item.width))
  const blockHeight = Math.max(...rel.map(item => item.ry + item.height))

  let ox = anchorX, oy = anchorY
  if (others.length) {
    const collides = (tx: number, ty: number): CanvasNode | undefined => {
      for (const item of rel) {
        const moved = { x: tx + item.rx, y: ty + item.ry, width: item.width, height: item.height }
        const hit = others.find(other => boxesOverlap(moved, other, GAP))
        if (hit) return hit
      }
      return undefined
    }
    const maxShiftX = Math.max(650, blockWidth + GAP * 2)
    let placed = false
    for (let i = 0; i <= others.length * 2 + 2; i++) {
      const hit = collides(ox, oy)
      if (!hit) { placed = true; break }
      let nextRight = ox + GAP
      for (const item of rel) {
        const moved = { x: ox + item.rx, y: oy + item.ry, width: item.width, height: item.height }
        if (boxesOverlap(moved, hit, GAP)) nextRight = Math.max(nextRight, hit.x + hit.width + GAP - item.rx)
      }
      if (nextRight - anchorX <= maxShiftX) {
        ox = nextRight
      } else {
        let nextBottom = oy + GAP
        for (const item of rel) {
          const moved = { x: ox + item.rx, y: oy + item.ry, width: item.width, height: item.height }
          if (boxesOverlap(moved, hit, GAP)) nextBottom = Math.max(nextBottom, hit.y + hit.height + GAP - item.ry)
        }
        ox = anchorX
        oy = Math.max(oy + GAP, nextBottom)
      }
    }
    if (!placed) {
      ox = anchorX
      oy = Math.max(...others.map(other => other.y + other.height)) + GROUP_GAP
    }
  }

  const placedPositions = new Map<string, CanvasPoint>()
  for (const item of rel) placedPositions.set(item.id, { x: ox + item.rx, y: oy + item.ry })
  void blockHeight
  return placedPositions
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

function pruneSelection(state: CanvasSnapshot, nodes: readonly CanvasNode[]): Pick<CanvasSnapshot, 'selection' | 'selectedIds'> {
  if (!state.selection && !state.selectedIds.length) return { selection: null, selectedIds: [] }
  const existing = new Set(nodes.map(n => n.id))
  const selectedIds = state.selectedIds.filter(id => existing.has(id))
  if (state.selection && existing.has(state.selection)) {
    return { selection: state.selection, selectedIds: selectedIds.includes(state.selection) ? selectedIds : [...selectedIds, state.selection] }
  }
  return { selection: selectedIds[selectedIds.length - 1] ?? null, selectedIds }
}

/** One live board per mounted session. Only committed geometry and content go to disk. */
export class CanvasBoard {
  private state: CanvasSnapshot | null = null
  private framePositions = new Map<string, CanvasPoint>()
  private frameBoxes = new Map<string, CanvasPoint & Size>()
  private frameTurns = new Map<string, string>()
  private mediaHints = new Map<string, { runId: string; assetId: string }>()
  private automaticBoxes = new Set<string>()


  private readonly key: string
  private readonly listeners = new Set<() => void>()
  private consumedReveal = 0
  private dirty = false
  private discarded = false
  private readFailed = false
  private loaded = true
  private readTicket = 0
  private revision = 0
  private writeActive = false
  private writeTimer?: ReturnType<typeof setTimeout>
  private writeIdle?: number
  private pendingWrite: { revision: number; payload: Record<string, unknown> } | null = null
  private projection: CanvasPublicationHistory | null = null
  private mediaTools: readonly CanvasMediaTool[] = []
  private previewCache?: { nodes: readonly CanvasNode[]; images: readonly CanvasImage[] }
  private timer?: ReturnType<typeof setTimeout>
  get unsaved(): boolean { return this.dirty }
  get ready(): boolean { return this.loaded }
  private removed: { items: readonly { node: CanvasNode; index: number }[] } | null = null
  constructor(private readonly storage: Storage, source: string, private readonly sessionId: string, private readonly persistence?: CanvasBoardPersistence) {
    this.key = canvasStorageKey(source, sessionId)
    if (persistence) {
      this.loaded = false
      this.state = fresh()
      void this.reload()
    }
  }
  readonly snapshot = (): CanvasSnapshot => {
    if (!this.state) {
      try {
        const stored = readBoard(this.storage.getItem(this.key), this.sessionId)
        this.state = stored.snapshot
        this.framePositions = stored.framePositions
      } catch {
        this.readFailed = true
        this.framePositions = new Map()
        this.state = { ...fresh(), saveError: '未能读取这份画布。会话中的原件仍可查看。' }
      }
    }
    return this.state
  }
  private async reload(): Promise<void> {
    if (!this.persistence) {
      try {
        const stored = readBoard(this.storage.getItem(this.key), this.sessionId)
        this.state = stored.snapshot
        this.framePositions = stored.framePositions
        this.readFailed = false
        if (this.projection) this.syncPublications(this.projection)
        this.notify()
      } catch { /* keep the original visible error */ }
      return
    }
    const ticket = ++this.readTicket
    this.loaded = false
    try {
      let legacy: string | null = null
      try { legacy = this.storage.getItem(this.key) } catch { /* the file store remains available */ }
      const result = await this.persistence.read(this.key, legacy)
      if (this.discarded || ticket !== this.readTicket) return
      const stored = readBoard(result.serialized, this.sessionId)
      this.state = { ...stored.snapshot, ...(result.error ? { saveError: result.error } : {}) }
      this.framePositions = stored.framePositions
      this.readFailed = Boolean(result.error)
      this.loaded = true
      if (result.removedLegacy) {
        try { this.storage.removeItem(this.key) } catch { /* the migrated file is authoritative */ }
      }
      if (this.projection && !this.readFailed) this.syncPublications(this.projection)
    } catch {
      if (this.discarded || ticket !== this.readTicket) return
      this.state = { ...fresh(), saveError: '未能读取这份画布。会话中的原件仍可查看。' }
      this.framePositions = new Map()
      this.readFailed = true
      this.loaded = true
    }
    this.notify()
  }
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private rememberFramePosition(id: string, point: CanvasPoint): void {
    this.framePositions.delete(id)
    this.framePositions.set(id, { x: point.x, y: point.y })
    const box = this.frameBoxes.get(id)
    if (box) this.frameBoxes.set(id, { ...box, x: point.x, y: point.y })
    while (this.framePositions.size > MAX_CANVAS_NODES) {
      const oldest = this.framePositions.keys().next().value!
      this.framePositions.delete(oldest)
      this.frameBoxes.delete(oldest)
      this.frameTurns.delete(oldest)
    }
  }
  private releaseFrame(id: string): void {
    this.framePositions.delete(id)
    this.frameBoxes.delete(id)
    this.frameTurns.delete(id)
  }
  private persist(immediate = false): boolean {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const state = this.snapshot()
    let error: string | null = null
    try {
      const payload = {
        v: 1,
        nodes: state.nodes.filter(n => n.kind !== 'image-frame' && n.kind !== 'media-frame'),
        camera: state.camera,
        manualCamera: state.manualCamera,
        hiddenImages: state.hiddenImages,
        ...(this.framePositions.size ? { framePositions: Object.fromEntries(this.framePositions) } : {})
      }
      if (this.persistence) {
        this.pendingWrite = { revision: ++this.revision, payload }
        this.startWrites(immediate)
        return false
      }
      this.storage.setItem(this.key, JSON.stringify(payload))
      this.dirty = false; this.readFailed = false
    } catch { error = '本机未能保存画布。请保留当前窗口，释放存储空间后重试。' }
    if (error === state.saveError) return false
    this.state = { ...state, saveError: error }; return true
  }
  private cancelScheduledWrite(): void {
    if (this.writeTimer !== undefined) clearTimeout(this.writeTimer)
    this.writeTimer = undefined
    if (this.writeIdle !== undefined && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(this.writeIdle)
    }
    this.writeIdle = undefined
  }
  private startWrites(immediate: boolean): void {
    if (immediate) this.cancelScheduledWrite()
    if (this.writeActive || !this.persistence) return
    if (immediate) { void this.drainWrites(); return }
    // A new revision supersedes an idle callback from an in-flight older write.
    this.cancelScheduledWrite()
    // Ordinary edits use an idle budget so a large snapshot does not occupy the
    // first interactive frame. Lifecycle callers explicitly flush immediately.
    if (this.writeTimer !== undefined || this.writeIdle !== undefined) return
    if (typeof globalThis.requestIdleCallback === 'function') {
      this.writeIdle = globalThis.requestIdleCallback(() => {
        this.writeIdle = undefined
        void this.drainWrites()
      }, { timeout: 1000 })
    } else {
      this.writeTimer = setTimeout(() => {
        this.writeTimer = undefined
        void this.drainWrites()
      }, 32)
    }
  }
  private async drainWrites(): Promise<void> {
    if (this.writeActive || !this.persistence) return
    this.writeActive = true
    try {
      while (this.pendingWrite && !this.discarded) {
        const { revision, payload } = this.pendingWrite
        this.pendingWrite = null
        try {
          await this.persistence.write(this.key, payload)
        } catch {
          if (!this.discarded && revision === this.revision) {
            this.dirty = true
            this.state = { ...this.snapshot(), saveError: '本机未能保存画布。请保留当前窗口，释放存储空间后重试。' }
            this.notify()
          }
          continue
        }
        if (this.discarded || revision !== this.revision) continue
        this.dirty = false
        this.readFailed = false
        if (this.snapshot().saveError) {
          this.state = { ...this.snapshot(), saveError: null }
          this.notify()
        }
      }
    } finally {
      this.writeActive = false
      // A synchronous completion may install a newer snapshot before cleanup.
      if (this.pendingWrite && !this.discarded) this.startWrites(false)
    }
  }
  private notify(): void { for (const listener of this.listeners) listener() }
  private update(patch: Partial<CanvasSnapshot>, save: boolean | 'soon' = true): void {
    if (this.discarded || !this.loaded) return
    this.state = { ...this.snapshot(), ...patch }
    if (save) {
      this.dirty = true
      if (save === true || (save === 'soon' && !this.persistence)) this.persist()
      else if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), 220)
    }
    this.notify()
  }
  flush(immediate = true): void {
    if (this.discarded) return
    // Component cleanup runs inside React's commit; IPC serialization needs a separate task.
    if (this.dirty) { if (this.persist(immediate || !this.persistence)) this.notify() }
    else if (this.readFailed) void this.reload()
  }
  discard(): void {
    this.discarded = true; this.readTicket++; this.dirty = false; this.pendingWrite = null; this.projection = null; this.mediaTools = []; this.previewCache = undefined; this.framePositions.clear(); this.frameBoxes.clear(); this.frameTurns.clear(); this.mediaHints.clear(); this.automaticBoxes.clear()
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.cancelScheduledWrite()
  }
  private capacity(): void {
    if (this.snapshot().nodes.length >= MAX_CANVAS_NODES) throw new Error(`这张画布已放满 ${MAX_CANVAS_NODES} 项，请先移除不用的内容。`)
  }
  private occupied(nodes: readonly CanvasNode[]): (CanvasGenerationBox & { id: string })[] {
    const visible: (CanvasGenerationBox & { id: string })[] = nodes.map(node => node.kind === 'image' || node.kind === 'media'
      ? { ...node, turnId: node.result.turnId } : node)
    const reserved = [...this.frameBoxes].filter(([id]) => !nodes.some(node => node.id === id))
      .map(([id, box]) => ({ ...box, id, turnId: this.frameTurns.get(id) }))
    return [...visible, ...reserved]
  }
  private automaticPoint(size: Size, nodes: readonly CanvasNode[], placement: CanvasGenerationPlacement = {}, spatial?: CanvasProjectionBatch['spatial']): CanvasPoint {
    const { camera } = this.snapshot()
    const origin = { x: (24 - camera.x) / camera.zoom, y: (66 - camera.y) / camera.zoom }
    return spatial ? placeSpatialCanvasBox(spatial, size, origin, placement) : placeCanvasGeneration(size, this.occupied(nodes), origin, placement)
  }
  private reserveFrame(id: string, box: CanvasPoint & Size, turnId?: string): void {
    this.frameBoxes.set(id, { x: box.x, y: box.y, width: box.width, height: box.height })
    if (turnId) this.frameTurns.set(id, turnId)
    this.rememberFramePosition(id, box)
  }
  private reference(nodes: readonly CanvasNode[], hint?: { runId: string; assetId: string }): CanvasGenerationPlacement['reference'] {
    const node = hint && nodes.find(node => node.kind === 'image' && !node.input &&
      node.result.runId === hint.runId && node.result.items[0].assetId === hint.assetId)
    return node
  }
  private freePoint(size: Size, preferred?: CanvasPoint, nodes = this.snapshot().nodes, keepColumn = false, spatial?: CanvasProjectionBatch['spatial']): CanvasPoint {
    const { camera } = this.snapshot()
    const origin = preferred && finite(preferred.x) && finite(preferred.y) ? preferred : { x: (24 - camera.x) / camera.zoom, y: (66 - camera.y) / camera.zoom }
    if (spatial) return placeSpatialCanvasBox(spatial, size, origin, preferred ? { preferred: { ...origin, keepColumn } } : {})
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
    this.setSelection(id ? [id] : [], id)
  }
  setSelection(ids: readonly string[], primaryId?: string | null): void {
    const state = this.snapshot()
    const existing = new Set(state.nodes.map(n => n.id))
    const seen = new Set<string>()
    const nextIds: string[] = []
    for (const id of ids) {
      if (!existing.has(id) || seen.has(id)) continue
      seen.add(id)
      nextIds.push(id)
    }
    const nextPrimary = primaryId && seen.has(primaryId) ? primaryId : (nextIds[nextIds.length - 1] ?? null)
    if (nextPrimary === state.selection && sameIds(nextIds, state.selectedIds)) return
    this.update({ selection: nextPrimary, selectedIds: nextIds }, false)
  }
  toggleSelection(id: string): void {
    const state = this.snapshot()
    if (!state.nodes.some(n => n.id === id)) return
    if (state.selectedIds.includes(id)) {
      const next = state.selectedIds.filter(item => item !== id)
      const nextPrimary = state.selection === id ? (next[next.length - 1] ?? null) : state.selection
      this.setSelection(next, nextPrimary)
    } else {
      this.setSelection([...state.selectedIds, id], id)
    }
  }
  selectAll(): void {
    const state = this.snapshot()
    if (!state.nodes.length) return
    const all = state.nodes.map(n => n.id)
    const primary = state.selection && all.includes(state.selection) ? state.selection : all[all.length - 1]
    this.setSelection(all, primary)
  }
  consumeReveal(revision: number): boolean {
    if (revision <= this.consumedReveal || revision !== this.snapshot().reveal) return false
    this.consumedReveal = revision
    return true
  }
  syncMediaTools(tools: readonly CanvasMediaTool[]): void {
    this.mediaTools = tools
    const state = this.snapshot()
    if (!this.loaded || this.readFailed || this.discarded) return
    let nodes = [...state.nodes]
    const hidden = new Set(state.hiddenImages)
    let changed = false, added = false
    let spatial: CanvasProjectionBatch['spatial'] | undefined
    const frames = new Map(nodes.flatMap(node => node.kind === 'media-frame' ? [[node.id, node] as const] : []))
    const published = new Set(nodes.flatMap(node => {
      if (node.kind !== 'media') return []
      const id = mediaPublicationToolCallId(tools, node.result, node.result.items[0])
      return id ? [mediaFrameKey(node.result.runId, id)] : []
    }))
    for (const tool of tools) {
      const id = mediaFrameKey(tool.runId, tool.toolCallId)
      const failedVideo = tool.mediaKind === 'video' && tool.state === 'failed'
      if (published.has(id) || hidden.has(id) || failedVideo) {
        if (frames.has(id)) {
          const index = nodes.findIndex(node => node.id === id)
          if (index >= 0) {
            const [removed] = nodes.splice(index, 1)
            spatial?.remove(removed.id)
            changed = true
          }
          frames.delete(id)
        }
        if (failedVideo) this.releaseFrame(id)
        continue
      }
      const old = frames.get(id)
      if (old) {
        if (old.state !== tool.state || old.prompt !== tool.prompt || old.error !== tool.error) {
          const index = nodes.findIndex(node => node.id === id)
          if (index >= 0) nodes[index] = { ...old, state: tool.state, prompt: tool.prompt, error: tool.error }
          changed = true
        }
      } else if (nodes.length < MAX_CANVAS_NODES) {
        if (tool.state === 'succeeded' && this.frameBoxes.has(id)) continue
        const dimensions = mediaBoxSize(tool.mediaKind), remembered = this.framePositions.get(id)
        // Restored publications already occupy the board; initialize collision indexing before the first new frame.
        if (!remembered && !spatial && nodes.length > 200) {
          spatial = new CanvasSpatialIndex<CanvasGenerationBox & { id: string }>()
          spatial.setNodes(this.occupied(nodes))
        }
        const point = remembered ?? this.automaticPoint(dimensions, nodes, { turnId: tool.turnId, reference: this.reference(nodes, this.mediaHints.get(id)) }, spatial)
        const node = { kind: 'media-frame' as const, id, runId: tool.runId, turnId: tool.turnId, toolCallId: tool.toolCallId, mediaKind: tool.mediaKind,
          state: tool.state, ...dimensions, ...point, ...(tool.prompt ? { prompt: tool.prompt } : {}), ...(tool.error ? { error: tool.error } : {}) }
        nodes.push(node)
        if (!remembered) {
          spatial ??= new CanvasSpatialIndex<CanvasGenerationBox & { id: string }>()
          if (spatial.size === 0) spatial.setNodes(this.occupied(nodes.slice(0, -1)))
          spatial.upsert({ ...node, turnId: node.turnId })
        }
        this.reserveFrame(id, node, tool.turnId)
        changed = true; added = true
      }
    }
    const active = new Set(tools.map(tool => mediaFrameKey(tool.runId, tool.toolCallId)))
    const removed = nodes.filter(node => node.kind === 'media-frame' && node.state === 'succeeded' &&
      this.frameBoxes.has(node.id) && !active.has(node.id))
    if (removed.length) {
      const ids = new Set(removed.map(node => node.id))
      nodes = nodes.filter(node => !ids.has(node.id))
      changed = true
    }
    if (!changed) return
    const pruned = pruneSelection(state, nodes)
    this.update({ nodes, ...(pruned.selection !== state.selection || !sameIds(pruned.selectedIds, state.selectedIds) ? pruned : {}),
      ...(added && !state.manualCamera && !state.selection ? { reveal: state.reveal + 1, fitLineageOnReveal: state.reveal + 1 } : {}) }, false)
  }
  /** Pending cards come from the live or restored run. Only published originals belong in local storage. */
  syncFrames(runId: string, batch: ImageBatch, terminal = false, turnId?: string): void {
    const state = this.snapshot()
    if (!this.loaded || this.readFailed || this.discarded) return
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
        if (old.turnId !== turnId) { nodes[i] = { ...old, turnId }; changed = true }
        if (old.state !== frame.state || old.prompt !== frame.prompt || old.error !== frame.error || old.assetId !== frame.assetId ||
          JSON.stringify(old.confirmedInputs) !== JSON.stringify(frame.confirmedInputs)) {
          nodes[i] = { ...nodes[i], ...old, ...frame, turnId }; changed = true
        }
      } else if (nodes.length < MAX_CANVAS_NODES) {
        const size = { width: 272, height: 215 }
        const remembered = this.framePositions.get(id)
        const previous = frame.useLastImage && nodes.filter((n): n is CanvasImage => n.kind === 'image' && !n.input && n.result.runId !== runId && isGeneratedImageOutput(n.result,n.result.items[0]))
          .sort((a,b) => b.result.publishedAt - a.result.publishedAt || (b.result.items[0].imageFrame?.index ?? 0) - (a.result.items[0].imageFrame?.index ?? 0))[0]
        const point = remembered ?? this.automaticPoint(size, nodes, { turnId, reference: previous || undefined })
        const node = { kind: 'image-frame' as const, id, runId, turnId, ...frame, ...size, ...point }
        nodes.push(node)
        this.reserveFrame(id, node, turnId)
        changed = true; added = true
      }
    }
    if (changed) {
      const pruned = pruneSelection(state, nodes)
      const selectionChanged = pruned.selection !== state.selection || !sameIds(pruned.selectedIds, state.selectedIds)
      this.update({ nodes, ...(selectionChanged ? pruned : {}),
        ...(added && !state.manualCamera && !state.selection ? { reveal: state.reveal + 1, fitLineageOnReveal: state.reveal + 1 } : {}) }, false)
    }
  }
  private placeImage(nodes: CanvasNode[], publication: ImagePublication, options: PlaceImageOptions = {}): CanvasImage {
    const { result: ref } = publication
    const { size, inputAsset, hidden = new Set(), preservedImages, protectedSources, automatic, batch } = options
    const ownAsset = ref.items[0]
    const ownAttachment = inputAsset ? inputAttachmentKey(ref, inputAsset) : undefined
    const markAutomatic = (id: string): void => { if (batch) batch.automatic.add(id); else this.automaticBoxes.add(id) }
    let existing = batch ? batch.sources.identities.get(JSON.stringify([!!inputAsset, ref.runId, ref.turnId, ownAsset.assetId]))
      : nodes.find((n): n is CanvasImage => n.kind === 'image' && !!n.input === !!inputAsset && sameImage(n.result, ref))
    if (!existing && ownAttachment) {
      existing = batch ? batch.sources.attachments.get(ownAttachment)
        : nodes.find((n): n is CanvasImage => n.kind === 'image' && attachmentNodeKey(n) === ownAttachment)
    }
    if (existing && !sameAssetContent(existing.result.items[0], ownAsset)) throw new Error('该图片的来源记录不一致，请重新打开会话成果。')
    const frameId = !inputAsset && ownAsset.imageFrame ? frameKey(ref.runId, ownAsset.imageFrame.index) : undefined
    if (!existing && frameId) {
      const slot = nodes.findIndex(node => node.kind === 'image-frame' && node.id === frameId)
      if (slot >= 0) {
        const { id, x, y, width, height } = nodes[slot]
        existing = { kind: 'image', id, x, y, width, height, ...publication }; nodes[slot] = existing
        markAutomatic(id)
      } else {
        const reserved = this.frameBoxes.get(frameId)
        if (reserved) {
          existing = { kind: 'image', ...reserved, id: frameId, ...publication }
          nodes.push(existing)
          markAutomatic(frameId)
        }
      }
    }
    if (!existing && preservedImages) {
      const saved = preservedImages.get((inputAsset ? 'in:' : 'out:') + locatorKey(ref.runId, ownAsset.assetId))
        ?? (ownAttachment ? preservedImages.get(ownAttachment) : undefined)
      if (saved && sameAssetContent(saved.result.items[0], ownAsset)) {
        existing = { kind: 'image', id: saved.id, x: saved.x, y: saved.y, width: saved.width, height: saved.height, ...publication,
          ...(saved.legacyPrompt && !inputAsset ? { legacyPrompt: saved.legacyPrompt } : {}),
          ...(inputAsset ? { input: true as const, ...inputOrigin(inputAsset, ref) } : {}) }
        nodes.push(existing)
      }
    }
    if (!existing && !inputAsset && protectedSources) {
      // A late original takes over a used proxy only when every dependent can still follow
      // its own verified source receipt. Other references to that exact snapshot stay put.
      const proxy = replaceableImageProxy(nodes, publication, protectedSources)
      if (proxy) {
        existing = { kind: 'image', id: proxy.id, x: proxy.x, y: proxy.y, width: proxy.width, height: proxy.height, ...publication }
        nodes[nodes.indexOf(proxy)] = existing
        // A replaced proxy changes more than its own identity: downstream source receipts must be re-derived.
        if (batch) batch.sources = imageSourceLookup(nodes)
      }
    }
    const parents: CanvasImage[] = [], inputs = ref.imageInputs ?? []
    const sources = batch?.sources ?? imageSourceLookup(nodes)
    if (batch) sources.receipts = inputReceiptLookup(nodes)
    for (const input of inputs) {
      if (hiddenInput(hidden, publication, input, sources.receipts)) continue
      let parent = parentFor(sources, publication, input)
      if (!parent) {
        const inputRef = imageReference(ref, input, this.sessionId, true)
        if (!inputRef) throw new Error('无法确认这张图的来源，请重新打开会话成果。')
        const attachment = referenceAttachmentKey(publication, input, sources.receipts)
        const savedInput = preservedImages?.get('in:' + locatorKey(ref.runId, input.assetId))
          ?? (attachment ? preservedImages?.get(attachment) : undefined)
        if (savedInput && sameAssetContent(savedInput.result.items[0], input)) {
          parent = { kind: 'image', input: true, ...inputOrigin(input, ref),
            id: savedInput.id, x: savedInput.x, y: savedInput.y, width: savedInput.width, height: savedInput.height, result: inputRef }
        } else {
          const dimensions = { width: 210, height: 158 }, first = parents[0]
          // When an already-placed result gains its own parents, grow the lineage to its left.
          // Preserve the existing node's position even if the user has dragged it since pinning.
          const preferred = first ? { x: first.x, y: Math.max(...parents.map(node => node.y + node.height)) + GAP }
            : existing ? { x: existing.x - dimensions.width - LINE_GAP, y: existing.y + (existing.height - inputs.length * dimensions.height - (inputs.length - 1) * GAP) / 2 } : undefined
          parent = { kind: 'image', input: true, ...inputOrigin(input, ref), id: crypto.randomUUID(),
            ...this.freePoint(dimensions, preferred, nodes, !!preferred, batch?.spatial), ...dimensions, result: inputRef }
        }
        nodes.push(parent)
        batch?.spatial.upsert({ ...parent, turnId: parent.result.turnId })
      }
      sources.remember(parent)
      parents.push(parent)
    }
    const ratio = size && finite(size.width) && finite(size.height) && size.width > 0 && size.height > 0 ? size.width / size.height : 1.5
    const dimensions = automatic ? { width: 272, height: 215 }
      : { width: clamp(190 * ratio, 156, 272), height: clamp(272 / ratio, 108, 224) }
    const centerY = parents.reduce((sum, p) => sum + p.y + p.height / 2, 0) / Math.max(1, parents.length)
    const preferred = parents.length ? { x: Math.max(...parents.map(n => n.x + n.width)) + LINE_GAP, y: centerY - dimensions.height / 2 } : undefined
    const node: CanvasImage = existing ?? { kind: 'image', id: frameId ?? crypto.randomUUID(),
      ...(automatic ? this.automaticPoint(dimensions, nodes, { turnId: ref.turnId, ...(parents[0] ? { reference: parents[0] } : {}) }, batch?.spatial)
        : this.freePoint(dimensions, preferred, nodes, !!preferred, batch?.spatial)), ...dimensions, ...publication,
      ...(inputAsset ? { input: true as const, ...inputOrigin(inputAsset, ref) } : {}) }
    if (!existing) {
      nodes.push(node)
      if (automatic) markAutomatic(node.id)
    }
    if (batch) {
      batch.sources.remember(node)
      batch.spatial.upsert({ ...node, turnId: node.result.turnId })
    }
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
    const history = this.projection
    const loaded = history ? [...history.values()].filter(result => result.sessionId === this.sessionId) : []
    const protectedSources = explicitImageSources(nodes, loaded, this.sessionId)
    const previewNode = (publication: ImagePublication): CanvasImage => ({ kind: 'image', ...publication,
      id: 'preview:' + locatorKey(publication.result.runId, publication.result.items[0].assetId), x: 0, y: 0, width: 0, height: 0 })
    for (const publication of loaded) {
      for (const item of publication.items) {
        if (!isGeneratedImageOutput(publication, item)) continue
        const key = locatorKey(publication.runId, item.assetId)
        if (byAsset.has(key)) continue
        const ref = imageReference(publication, item, this.sessionId)
        if (!ref) continue
        byAsset.set(key, images.length)
        images.push(previewNode(imagePublication(ref, history?.runSequence(publication))))
      }
    }
    // Resolve outputs first: a saved copy of a reference only stands in for a missing original.
    const sources = imageSourceLookup(images)
    for (const node of [...images]) {
      if (node.input) continue
      for (const input of node.result.imageInputs ?? []) {
        if (parentFor(sources, node, input)) continue
        const ref = imageReference(node.result, input, this.sessionId, true)
        if (ref) {
          const parent = { ...previewNode(node), input: true as const, result: ref, ...inputOrigin(input, node.result) }
          images.push(parent); sources.remember(parent)
        }
      }
    }
    const collapsed = collapseImageInputs(images, protectedSources)
    for (const publication of loaded) for (const item of publication.items) {
      if (!isGeneratedImageOutput(publication, item)) continue
      const key = locatorKey(publication.runId, item.assetId)
      if (collapsed.some(node => nodeImageLocator(node) === key)) continue
      const ref = imageReference(publication, item, this.sessionId)
      if (!ref) continue
      const candidate = imagePublication(ref, history?.runSequence(publication))
      const proxy = replaceableImageProxy(collapsed, candidate, protectedSources)
      if (proxy) collapsed[collapsed.indexOf(proxy)] = { ...previewNode(candidate), id: proxy.id }
    }
    this.previewCache = { nodes, images: collapsed }
    return collapsed
  }
  private mediaNode(ref: MediaReference, nodes: readonly CanvasNode[], frameId?: string, automatic = false, spatial?: CanvasProjectionBatch['spatial']): CanvasMedia {
    const item = ref.result.items[0]
    const reserved = frameId ? this.frameBoxes.get(frameId) : undefined
    const dims = mediaBoxSize(ref.mediaKind, { width: item.width, height: item.height })
    const id = reserved ? frameId! : crypto.randomUUID()
    const point = reserved ?? (automatic ? this.automaticPoint(dims, nodes, { turnId: ref.result.turnId,
      reference: this.reference(nodes, frameId ? this.mediaHints.get(frameId) : undefined) }, spatial) : this.freePoint(dims, undefined, nodes, false, spatial))
    if (reserved) this.automaticBoxes.add(id)
    return { kind: 'media', id, ...dims, ...point, ...ref }
  }
  syncMediaReferences(tools: readonly CanvasMediaTool[], jobs: readonly MediaJobRecord[], assets: readonly MediaAssetRecord[]): void {
    const hints = new Map<string, { runId: string; assetId: string }>()
    for (const tool of tools) {
      if (tool.mediaKind !== 'video') continue
      let output: unknown
      try { output = JSON.parse(tool.receipt.result) } catch { continue }
      if (!record(output) || typeof output.jobId !== 'string') continue
      const matches = jobs.filter(job => job.sessionId === this.sessionId && job.kind === 'video' && job.jobId === output.jobId)
      if (matches.length !== 1) continue
      for (const port of ['first_frame', 'last_frame'] as const) {
        const inputs = matches[0].snapshot?.inputs.filter(input => input.port === port) ?? []
        if (inputs.length !== 1) continue
        const originals = assets.filter(asset => asset.sessionId === this.sessionId && asset.kind === 'image' &&
          asset.assetId === inputs[0].assetId && asset.sha256 === inputs[0].sha256 && asset.sourceResultRunId && asset.sourceResultAssetId)
        if (originals.length === 1) {
          hints.set(mediaFrameKey(tool.runId, tool.toolCallId), { runId: originals[0].sourceResultRunId!, assetId: originals[0].sourceResultAssetId! })
          break
        }
      }
    }
    this.mediaHints = hints
  }
  fitVisualAspect(id: string, width: number, height: number): void {
    this.fitVisualAspects(new Map([[id, { width, height }]]))
  }
  fitVisualAspects(sizes: ReadonlyMap<string, Size>): void {
    let changed = false
    const nodes = this.snapshot().nodes.map(node => {
      const size = sizes.get(node.id)
      if (!size || (node.kind !== 'image' && !(node.kind === 'media' && node.mediaKind === 'video'))) return node
      const { width, height } = size
      if (!finite(width) || !finite(height) || width <= 0 || height <= 0) return node
      const box = node.kind === 'media' ? mediaBoxSize('video', size) : visualBoxSize(width, height, node.input ? 240 : 288, 112)
      if (Math.abs(node.width - box.width) <= 2 && Math.abs(node.height - box.height) <= 2) return node
      changed = true
      return { ...node, ...box }
    })
    if (changed) this.update({ nodes }, 'soon')
  }
  /** Project published originals without taking the selection, focus, tab, or user's camera. */
  syncPublications(history: CanvasPublicationHistory): void {
    const hadPreview = Boolean(this.previewCache)
    this.previewCache = undefined
    this.projection = history
    const state = this.snapshot()
    if (!this.loaded || this.readFailed || this.discarded) { if (hadPreview) this.notify(); return }
    const hidden = new Set(state.hiddenImages)
    if (this.removed) {
      const kept = this.removed.items.filter(({ node }) => {
        if (node.kind !== 'media') return true
        const known = history.observedResult(node.result.assistantMessageId)
        return known === undefined || Boolean(confirmedMedia(node.result, node.result.items[0], known))
      })
      this.removed = kept.length ? { items: kept } : null
    }
    let nodes: CanvasNode[] = []
    const droppedImages = new Map<string, CanvasImage>()
    const droppedMedia = new Map<string, CanvasMedia>()
    const recordDroppedImage = (node: CanvasImage): void => {
      droppedImages.set((node.input ? 'in:' : 'out:') + locatorKey(node.result.runId, node.result.items[0].assetId), node)
      const attachment = attachmentNodeKey(node)
      if (attachment && !droppedImages.has(attachment)) droppedImages.set(attachment, node)
    }
    const seenAttachments = new Set<string>()
    for (const node of state.nodes) {
      if (node.kind === 'media') {
        const known = history.observedResult(node.result.assistantMessageId)
        if (known === undefined) { nodes.push(node); continue }
        const ref = confirmedMedia(node.result, node.result.items[0], known)
        if (ref) nodes.push(sameFinalResult(node.result, ref.result) ? node : { ...node, ...ref })
        else droppedMedia.set(mediaNodeKey(node), node)
        continue
      }
      if (node.kind !== 'image' || node.result.presentation !== 'generated-image') { nodes.push(node); continue }
      const known = history.observedResult(node.result.assistantMessageId)
      if (known === undefined) {
        const attachment = attachmentNodeKey(node)
        if (attachment) {
          if (seenAttachments.has(attachment)) continue
          seenAttachments.add(attachment)
        }
        nodes.push(node)
        continue
      } // A paged-out message retains its last verified card.
      if (known?.runId !== node.result.runId || known.presentation !== 'generated-image' || !known.items.some(item => item.kind === 'image')) {
        recordDroppedImage(node)
        continue
      }
      const asset = (node.input ? known.imageInputs : known.items)?.find(item => item.assetId === node.result.items[0].assetId)
      const ref = asset && imageReference(known, asset, this.sessionId, !!node.input)
      const contentConflict = ref && asset && sameImage(node.result, ref) && (node.input || isGeneratedImageOutput(known, asset)) &&
        !sameAssetContent(node.result.items[0], ref.items[0])
      if (!ref || !asset || (!node.input && !isGeneratedImageOutput(known,asset)) || !sameAssetContent(node.result.items[0], ref.items[0])) {
        // A conflicting redelivery must not revoke the last verified card; the publication pass below skips it.
        if (!contentConflict) { recordDroppedImage(node); continue }
        nodes.push(node)
        const attachment = attachmentNodeKey(node)
        if (attachment) seenAttachments.add(attachment)
        continue
      }
      const origin = node.input ? inputOrigin(asset, known) : {}
      const runSeq = history.runSequence(known)
      const updated: CanvasImage = sameFinalResult(node.result, ref) && node.runSeq === runSeq &&
        sameUpstream(node.upstream, origin.upstream) &&
        sameSourceAttachment(node.sourceAttachment, origin.sourceAttachment)
        ? node
        : {
            ...node,
            result: ref, runSeq,
            ...(origin.upstream ? { upstream: origin.upstream } : { upstream: undefined }),
            ...(origin.sourceAttachment ? { sourceAttachment: origin.sourceAttachment } : { sourceAttachment: undefined })
          }
      if (!updated.upstream) delete updated.upstream
      if (!updated.sourceAttachment) delete updated.sourceAttachment
      const attachment = attachmentNodeKey(updated)
      if (attachment) {
        if (seenAttachments.has(attachment)) {
          recordDroppedImage(updated)
          continue
        }
        seenAttachments.add(attachment)
      }
      nodes.push(updated)
    }
    const loaded = [...history.values()].filter(result => result.sessionId === this.sessionId)
      .sort((a, b) => {
        const before = history.runSequence(a), after = history.runSequence(b)
        return before !== undefined && after !== undefined && before !== null && after !== null && before !== after
          ? before - after
          : a.publishedAt - b.publishedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)
      })
    const protectedSources = explicitImageSources(state.nodes, loaded, this.sessionId)
    nodes = collapseImageInputs(nodes, protectedSources)
    const makeBatch = (items: readonly CanvasNode[]): CanvasProjectionBatch => {
      const spatial = new CanvasSpatialIndex<CanvasGenerationBox & { id: string }>()
      spatial.setNodes(this.occupied(items))
      return { sources: imageSourceLookup(items), spatial, automatic: new Set() }
    }
    let omittedImages = 0, omittedMedia = 0
    let batch = makeBatch(nodes)
    for (const result of loaded) for (const item of result.items) {
      if (!isGeneratedImageOutput(result,item) || hidden.has(locatorKey(result.runId, item.assetId)) || (item.imageFrame && hidden.has(frameKey(result.runId, item.imageFrame.index)))) continue
      const ref = imageReference(result, item, this.sessionId)
      if (!ref) continue
      const existing = batch.sources.identities.get(JSON.stringify([false, ref.runId, ref.turnId, ref.items[0].assetId]))
      if (existing && !sameAssetContent(existing.result.items[0], ref.items[0])) continue
      const candidate = [...nodes]
      this.placeImage(candidate, imagePublication(ref, history.runSequence(result)),
        { hidden, preservedImages: droppedImages, protectedSources, batch, automatic: true })
      if (candidate.length > MAX_CANVAS_NODES) { omittedImages++; batch = makeBatch(nodes); continue }
      if (item.imageFrame) this.releaseFrame(frameKey(result.runId, item.imageFrame.index))
      nodes = candidate
      for (const id of batch.automatic) this.automaticBoxes.add(id)
    }
    const placed = new Set(nodes.flatMap(node => node.kind === 'media' ? [mediaNodeKey(node)] : []))
    for (const result of loaded) for (const item of result.items) {
      if (!publishedMediaFormat(item)) continue
      const key = mediaKey(result.runId, item.assetId)
      if (hidden.has(key) || placed.has(key)) continue
      const ref = mediaReference(result, item, this.sessionId)
      if (!ref) continue
      const savedMedia = droppedMedia.get(key)
      const toolCallId = mediaPublicationToolCallId(this.mediaTools, result, item)
      const frameId = toolCallId ? mediaFrameKey(result.runId, toolCallId) : undefined
      const frameIndex = frameId ? nodes.findIndex(node => node.kind === 'media-frame' && node.id === frameId) : -1
      const frame = frameIndex >= 0 ? nodes[frameIndex] as CanvasMediaFrame : undefined
      const reserved = frameId ? this.frameBoxes.get(frameId) : undefined
      const nextMedia = savedMedia && sameAssetContent(savedMedia.result.items[0], ref.result.items[0])
        ? { kind: 'media' as const, id: savedMedia.id, x: savedMedia.x, y: savedMedia.y, width: savedMedia.width, height: savedMedia.height, ...ref }
        : frame ? { kind: 'media' as const, id: frame.id, x: frame.x, y: frame.y,
          ...mediaBoxSize(ref.mediaKind, { width: ref.result.items[0].width, height: ref.result.items[0].height }), ...ref }
        : this.mediaNode(ref, nodes, frameId, true, batch.spatial)
      if (frame) {
        nodes[frameIndex] = nextMedia
        this.automaticBoxes.add(nextMedia.id)
      } else {
        if (nodes.length >= MAX_CANVAS_NODES) { omittedMedia++; continue }
        nodes.push(nextMedia)
      }
      if (frameId && (frame || reserved)) this.releaseFrame(frameId)
      batch.spatial.upsert({ ...nextMedia, turnId: nextMedia.result.turnId })
      placed.add(key)
    }
    nodes = collapseImageInputs(nodes, protectedSources)
    const changed = nodes.length !== state.nodes.length || nodes.some((node, i) => state.nodes[i] !== node)
    if (!changed && state.omittedImages === omittedImages && state.omittedMedia === omittedMedia) { if (hadPreview) this.notify(); return }
    const fit = changed && !state.manualCamera && !state.selection && nodes.some(n => n.kind === 'image' || n.kind === 'media')
    const pruned = pruneSelection(state, nodes)
    const selectionChanged = pruned.selection !== state.selection || !sameIds(pruned.selectedIds, state.selectedIds)
    this.update({ ...(changed ? { nodes } : {}), omittedImages, omittedMedia,
      ...(selectionChanged ? pruned : {}),
      ...(fit ? { reveal: state.reveal + 1, fitLineageOnReveal: state.reveal + 1 } : {}) }, changed ? 'soon' : false)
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
    if (!this.loaded || this.readFailed || this.discarded) throw new Error('暂时无法打开这张画布，请在会话中预览原件。')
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
      selection: node.id, selectedIds: [node.id], reveal: state.reveal + 1 }, !existing || restored)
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
    const publications = [...loaded], protectedSources = explicitImageSources(state.nodes, publications, this.sessionId)
    const selected = this.placeImage(nodes, imagePublication(ref, this.projection?.runSequence(result)),
      { size, hidden, protectedSources })
    if (nodes.length > MAX_CANVAS_NODES) throw new Error(`画布最多容纳 ${MAX_CANVAS_NODES} 项，剩余位置不足以放入图片及其来源。`)
    // Reserve the user's requested image and all its immediate inputs first. Each more distant
    // generation is all-or-nothing. No listener, camera or storage sees preliminary placements.
    const sources = loadedImageSources(publications, this.sessionId),
      queue = [imagePublication(ref, this.projection?.runSequence(result))],
      visited = new Set([locatorKey(ref.runId, ref.items[0].assetId)])
    for (let i = 0; i < queue.length; i++) {
      const child = queue[i]
      const receipts = inputReceiptLookup(nodes)
      for (const input of child.result.imageInputs ?? []) {
        const origin = input.sourceImage
        if (!origin) continue
        const key = locatorKey(origin.runId, origin.assetId), source = sources.get(key)
        if (!source || visited.has(key) || hiddenInput(hidden, child, input, receipts)) continue
        const sourcePublication = imagePublication(source.publication, this.projection?.runSequence(source.publication))
        if (!verifiedImageSource(sourcePublication, source.asset, child, input)) continue
        visited.add(key)
        const parent = imageReference(source.publication, source.asset, this.sessionId, source.input)
        if (!parent || nodes.some(n => n.kind === 'image' && sameImage(n.result, parent) && !sameAssetContent(n.result.items[0], source.asset))) continue
        const candidate = [...nodes]
        this.placeImage(candidate, source.input ? imagePublication(parent) : sourcePublication,
          { inputAsset: source.input ? source.asset : undefined, hidden, protectedSources })
        if (candidate.length > MAX_CANVAS_NODES) continue
        nodes = candidate
        if (!source.input) queue.push(sourcePublication)
      }
    }
    nodes = collapseImageInputs(nodes, protectedSources)
    const changed = nodes.length !== state.nodes.length || nodes.some((n, i) => n !== state.nodes[i])
    const reveal = state.reveal + 1
    this.update({ ...(changed ? { nodes } : {}), ...(restored ? { hiddenImages: [...hidden] } : {}), selection: selected.id, selectedIds: [selected.id], reveal,
      ...(state.nodes.length === 0 && nodes.length > 1 && ref.imageInputs?.length ? { fitLineageOnReveal: reveal } : {}) }, changed || restored)
    if (state.omittedImages && changed) this.retryProjection()
  }
  addNote(point?: CanvasPoint): void {
    this.capacity()
    const state = this.snapshot(), id = crypto.randomUUID()
    this.update({ nodes: [...state.nodes, { kind: 'note', id, ...this.freePoint(NOTE_SIZE, point), ...NOTE_SIZE, text: '' }], selection: id, selectedIds: [id], reveal: state.reveal + 1 })
  }
  editNote(id: string, text: string): void { this.setText(id, text, true) }
  typeNote(id: string, text: string): void { this.setText(id, text, 'soon') }
  private setText(id: string, text: string, save: true | 'soon'): void {
    const { nodes } = this.snapshot(), next = text.slice(0, MAX_NOTE_LENGTH)
    if (nodes.some(n => n.id === id && n.kind === 'note' && n.text !== next))
      this.update({ nodes: nodes.map(n => n.id === id && n.kind === 'note' ? { ...n, text: next } : n) }, save)
  }
  move(id: string, point: CanvasPoint): void {
    this.moveMany(new Map([[id, point]]))
  }
  moveMany(updates: ReadonlyMap<string, CanvasPoint>): void {
    if (!updates.size) return
    const { nodes } = this.snapshot()
    let changed = false
    const next = nodes.map(node => {
      const point = updates.get(node.id)
      if (!point || !finite(point.x) || !finite(point.y) || (node.x === point.x && node.y === point.y)) return node
      changed = true
      if (node.kind === 'image-frame' || node.kind === 'media-frame') this.rememberFramePosition(node.id, point)
      return { ...node, x: point.x, y: point.y }
    })
    if (changed) this.update({ nodes: next, manualCamera: true })
  }
  setCamera(camera: CanvasCamera, automatic = false): void {
    const state = this.snapshot(), old = state.camera, next = readCamera(camera)
    if (old.zoom !== next.zoom || old.x !== next.x || old.y !== next.y) {
      this.update({ camera: next, ...(!automatic ? { manualCamera: true } : {}) }, automatic ? 'soon' : true)
    }
  }
  remove(id: string): void {
    this.removeMany([id])
  }
  removeMany(ids: readonly string[]): { removed: number; skipped: number } {
    if (!ids.length) return { removed: 0, skipped: 0 }
    const state = this.snapshot(), wanted = new Set(ids)
    const items: { node: CanvasNode; index: number }[] = []
    let skipped = 0
    for (let index = 0; index < state.nodes.length; index++) {
      const node = state.nodes[index]
      if (!wanted.has(node.id)) continue
      if (!isRemovableNode(node)) { skipped++; continue }
      items.push({ node, index })
    }
    if (!items.length) return { removed: 0, skipped }
    this.removed = { items }
    const removedSet = new Set(items.map(item => item.node.id))
    const hidden = new Set(state.hiddenImages)
    for (const { node } of items) {
      if (node.kind === 'image-frame' || node.kind === 'media-frame') { hidden.add(node.id); this.releaseFrame(node.id) }
      if (node.kind === 'media') hidden.add(mediaNodeKey(node))
      if (node.kind === 'image') {
        hidden.add(locatorKey(node.result.runId, node.result.items[0].assetId))
        if (node.upstream) hidden.add(locatorKey(node.upstream.runId, node.upstream.assetId))
        const attachment = attachmentNodeKey(node)
        if (attachment) hidden.add(attachment)
      }
    }
    const nextNodes = state.nodes.filter(n => !removedSet.has(n.id))
    const nextSelection = pruneSelection(state, nextNodes)
    this.update({ nodes: nextNodes, hiddenImages: [...hidden], ...nextSelection })
    return { removed: items.length, skipped }
  }
  undoRemove(): number {
    const saved = this.removed
    if (!saved || !saved.items.length) return 0
    const state = this.snapshot()
    const restorable: { restored: CanvasNode; index: number }[] = []
    const seenIds = new Set(state.nodes.map(n => n.id))
    const seenMedia = new Set(state.nodes.flatMap(n => n.kind === 'media' ? [mediaNodeKey(n)] : []))
    const seenImages = state.nodes.filter((n): n is CanvasImage => n.kind === 'image')
    for (const { node, index } of saved.items) {
      let restored = node
      if (node.kind === 'image-frame' || node.kind === 'media-frame') {
        if (seenIds.has(node.id)) continue
      } else if (node.kind === 'media') {
        const key = mediaNodeKey(node), known = this.projection?.observedResult(node.result.assistantMessageId)
        if (seenMedia.has(key)) continue
        if (known !== undefined) {
          const ref = confirmedMedia(node.result, node.result.items[0], known)
          if (!ref) continue
          restored = { ...node, ...ref }
        }
        seenMedia.add(key)
      } else if (node.kind === 'image') {
        const attachment = attachmentNodeKey(node)
        if (node.result.presentation === 'generated-image') {
          const known = this.projection?.observedResult(node.result.assistantMessageId)
          const asset = (node.input ? known?.imageInputs : known?.items)?.find(item => item.assetId === node.result.items[0].assetId)
          const carrierValid = known === undefined || Boolean(known && known.runId === node.result.runId && known.items.some(item => item.kind === 'image') && asset && sameAssetContent(asset, node.result.items[0]))
          if (!carrierValid) {
            // If the original carrier run was withdrawn, a shared attachment card can still be restored
            // under a surviving publication that references the same verified sourceAttachment.
            let rebound: CanvasImage | undefined
            if (attachment && this.projection) {
              for (const pub of this.projection.values()) {
                if (pub.sessionId !== this.sessionId || pub.presentation !== 'generated-image') continue
                const surviving = pub.imageInputs?.find(item => inputAttachmentKey(pub, item) === attachment)
                const ref = surviving && imageReference(pub, surviving, this.sessionId, true)
                if (surviving && ref && sameAssetContent(surviving, node.result.items[0])) {
                  rebound = { ...node, result: ref, ...inputOrigin(surviving, pub) }
                  break
                }
              }
            }
            if (!rebound) continue
            restored = rebound
          }
        }
        const restoredImage = restored as CanvasImage
        const restoredAttachment = attachmentNodeKey(restoredImage)
        if (seenImages.some(n => sameImage(n.result, restoredImage.result) || (restoredAttachment !== undefined && attachmentNodeKey(n) === restoredAttachment))) continue
        seenImages.push(restoredImage)
      } else if (seenIds.has(node.id)) {
        continue
      }
      seenIds.add(restored.id)
      restorable.push({ restored, index })
    }
    if (!restorable.length) { this.removed = null; return 0 }
    if (state.nodes.length + restorable.length > MAX_CANVAS_NODES) {
      throw new Error(`画布最多容纳 ${MAX_CANVAS_NODES} 项，请先移走不再使用的内容。`)
    }
    const nodes = [...state.nodes]
    for (const { restored, index } of restorable) {
      nodes.splice(Math.min(index, nodes.length), 0, restored)
    }
    this.removed = null
    const hidden = new Set(state.hiddenImages)
    for (const { restored } of restorable) {
      if (restored.kind === 'image-frame' || restored.kind === 'media-frame') { hidden.delete(restored.id); this.reserveFrame(restored.id, restored, restored.turnId) }
      if (restored.kind === 'media') hidden.delete(mediaNodeKey(restored))
      if (restored.kind === 'image') {
        hidden.delete(locatorKey(restored.result.runId, restored.result.items[0].assetId))
        if (restored.upstream) hidden.delete(locatorKey(restored.upstream.runId, restored.upstream.assetId))
        const attachment = attachmentNodeKey(restored)
        if (attachment) hidden.delete(attachment)
      }
    }
    const restoredIds = restorable.map(item => item.restored.id)
    this.update({ nodes, hiddenImages: [...hidden], selection: restoredIds[0], selectedIds: restoredIds, reveal: state.reveal + 1 })
    return restorable.length
  }
  arrange(ids?: readonly string[]): void {
    const { nodes } = this.snapshot()
    if (!nodes.length) return
    let positions: Map<string, CanvasPoint>
    if (ids && ids.length) {
      const wanted = new Set(ids)
      const subset = nodes.filter(node => wanted.has(node.id))
      if (subset.length < 2) return
      const others = nodes.filter(node => !wanted.has(node.id))
      positions = others.length ? placeArrangedSubset(subset, others) : computeArrangedPositions(nodes)
    } else {
      positions = computeArrangedPositions(nodes)
    }
    const arranged = nodes.map(node => {
      const point = positions.get(node.id)
      if (!point) return node
      if (node.kind === 'image-frame' || node.kind === 'media-frame') this.rememberFramePosition(node.id, point)
      return { ...node, x: point.x, y: point.y }
    })
    this.update({ nodes: arranged, manualCamera: true })
  }
}

// The same session may reconnect with a new transport identity. Reuse local metadata by owner;
// failed writes stay in memory even if the user opens another session before retrying.
const registries = new WeakMap<Storage, Map<string, CanvasBoard>>()
export function sessionCanvasBoard(storage: Storage, source: string, sessionId: string, persistence?: CanvasBoardPersistence): CanvasBoard {
  let registry = registries.get(storage)
  if (!registry) { registry = new Map(); registries.set(storage, registry) }
  const key = canvasStorageKey(source, sessionId), board = registry.get(key) ?? new CanvasBoard(storage, source, sessionId, persistence)
  registry.delete(key); registry.set(key, board)
  if (registry.size > 8) for (const [other, value] of registry) {
    if (other !== key && value.ready && !value.unsaved) registry.delete(other)
    if (registry.size <= 8) break
  }
  return board
}
export function forgetCanvasBoard(storage: Storage, source: string, sessionId: string, persistence?: CanvasBoardPersistence): void {
  const key = canvasStorageKey(source, sessionId), registry = registries.get(storage)
  registry?.get(key)?.discard(); registry?.delete(key)
  storage.removeItem(key)
  if (persistence) void persistence.remove(key).catch(error => console.error('画布本地数据未能清理。', error))
}
