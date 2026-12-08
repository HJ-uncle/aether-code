export const MAX_FINAL_RESULT_ASSET_BYTES = 32 * 1024 * 1024

/** A delivery is an explicit immutable publication, never a file-change receipt. */
export interface ImageAssetLocator { runId: string; assetId: string }
export function isImageAssetLocator(raw: unknown): raw is ImageAssetLocator {
  return record(raw) && Object.keys(raw).length === 2 && [raw.runId, raw.assetId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/\s/.test(id) && Array.from(id).every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127))
}
export interface ImageSourceAttachment { messageId: string; attachmentId: string }
export function isImageSourceAttachment(raw: unknown): raw is ImageSourceAttachment {
  return record(raw) && Object.keys(raw).length === 2 && identity(raw.messageId) && identity(raw.attachmentId) && raw.messageId.length <= 512 && raw.attachmentId.length <= 4096
}
export interface ImageFramePublication { index: number; prompt: string; inputAssetIds: string[]; durationMs?: number }
export interface FinalResultItem {
  /** The dispatched prompt and ordered input snapshots for this output alone. */
  imageFrame?: ImageFramePublication
  /** Original published image, when the engine reused it from this conversation. */
  sourceImage?: ImageAssetLocator
  /** An input snapshot recorded from this exact user message and attachment. */
  sourceAttachment?: ImageSourceAttachment
  producerChildSessionId?: string
  producerRunId?: string
  producerArtifactId?: string
  id: string
  name: string
  path: string
  mimeType: string
  size: number
  sha256: string
  assetId: string
  /** Session media asset backing streaming playback for generated video/audio (> 32 MiB safe). */
  mediaAssetId?: string
  mediaJobId?: string
  /** Exact ordinary-chat invocation that produced this media, including during replay. */
  toolCallId?: string
  durationMs?: number
  width?: number
  height?: number
  kind: 'image' | 'file'
}

export interface FinalResultImageModel {
  modelId: string
  displayName?: string
  imageHostModel?: string
}

export interface FinalResult {
  schemaVersion: 1
  /** The engine created an original image for this turn. */
  presentation?: 'generated-image'
  /** Verified per-file media publication, before the root's final delivery. */
  incremental?: 'generated-media'
  sessionId: string
  turnId: string
  runId: string
  assistantMessageId: string
  text: string
  items: FinalResultItem[]
  /** Ordered, immutable inputs to the edit. They are not additional deliverables. */
  imageInputs?: FinalResultItem[]
  /** Actual image model used to generate this turn's images (persisted for direct and delegated runs). */
  imageModel?: FinalResultImageModel
  publishedAt: number
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\u0000-\u001f]/.test(value)

/** A mixed publication can also carry a user-requested file; only generated outputs have a frame. */
export function isGeneratedImageOutput(result: FinalResult, item: FinalResultItem): boolean {
  return result.presentation === 'generated-image' && item.kind === 'image' && (Boolean(item.imageFrame) || !result.items.some(entry => entry.imageFrame))
}
export function imageInputsForItem(result: FinalResult, item: FinalResultItem): FinalResultItem[] {
  const pool = result.imageInputs ?? []
  return item.imageFrame ? item.imageFrame.inputAssetIds.flatMap(id => pool.find(ref => ref.assetId === id) ?? []) : isGeneratedImageOutput(result,item) ? pool : []
}

/** Reject the whole manifest on ambiguity rather than mixing verified and foreign assets. */
export function normalizeFinalResult(value: unknown): FinalResult | undefined {
  if (!record(value) || value.schemaVersion !== 1 || !identity(value.sessionId) || !identity(value.turnId) ||
    !identity(value.runId) || !identity(value.assistantMessageId) || typeof value.text !== 'string' ||
    !Array.isArray(value.items) || typeof value.publishedAt !== 'number' ||
    !Number.isFinite(value.publishedAt) || value.publishedAt <= 0) return undefined
  const ids = new Set<string>(), assets = new Set<string>(), indices = new Set<number>()
  const maxInputsPerFrame = 4
  const parse = (entries: unknown[], inputs = false): FinalResultItem[] | undefined => {
    const items: FinalResultItem[] = []
    let unframedCount = 0
    for (const item of entries) {
      if (!record(item) || !identity(item.id) || !identity(item.assetId) || !identity(item.name) || !identity(item.path) ||
        !identity(item.mimeType) || !/^[a-z\d.+-]+\/[a-z\d.+-]+$/i.test(item.mimeType) ||
        typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0 ||
        typeof item.sha256 !== 'string' || !/^(?:sha256:)?[a-f\d]{64}$/i.test(item.sha256) ||
        !['image', 'file'].includes(String(item.kind)) || ids.has(item.id) || assets.has(item.assetId)) return undefined
      if (item.kind === 'image' && !item.mimeType.startsWith('image/')) return undefined
      const producerKeys = ['producerChildSessionId', 'producerRunId', 'producerArtifactId'] as const
      if (producerKeys.some(key => item[key] !== undefined && !identity(item[key]))) return undefined
      if (producerKeys.some(key => item[key] !== undefined) && producerKeys.some(key => item[key] === undefined)) return undefined
      const source = item.sourceImage
      if (source !== undefined && (!inputs || !isImageAssetLocator(source))) return undefined
      const binding = item.sourceAttachment
      if (binding !== undefined && (!inputs || !isImageSourceAttachment(binding))) return undefined
      let imageFrame: ImageFramePublication | undefined
      if (item.imageFrame !== undefined) {
        const f = item.imageFrame
        if (!record(f) || inputs || item.kind !== 'image' || value.presentation !== 'generated-image' ||
          typeof f.index !== 'number' || !Number.isSafeInteger(f.index) || f.index < 1 || indices.has(f.index) ||
          typeof f.prompt !== 'string' || !f.prompt.trim() || f.prompt.length > 32000 || !Array.isArray(f.inputAssetIds) ||
          f.inputAssetIds.length > maxInputsPerFrame || !f.inputAssetIds.every(identity) || new Set(f.inputAssetIds).size !== f.inputAssetIds.length) return undefined
        indices.add(f.index); imageFrame = { index: f.index, prompt: f.prompt, inputAssetIds: [...f.inputAssetIds] }
        if (f.durationMs !== undefined && (typeof f.durationMs !== 'number' || !Number.isFinite(f.durationMs) || f.durationMs <= 0)) return undefined
        if (typeof f.durationMs === 'number') imageFrame.durationMs = f.durationMs
      } else if (!inputs) {
        unframedCount += 1
        if (unframedCount > 64) return undefined
      }
      if (inputs && item.kind !== 'image') return undefined
      if (item.mediaAssetId !== undefined && !identity(item.mediaAssetId)) return undefined
      if (item.mediaJobId !== undefined && !identity(item.mediaJobId)) return undefined
      if (item.toolCallId !== undefined && !identity(item.toolCallId)) return undefined
      for (const metric of ['durationMs', 'width', 'height'] as const) {
        const val = item[metric]
        if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) return undefined
      }
      ids.add(item.id); assets.add(item.assetId)
      items.push({ ...(imageFrame ? { imageFrame } : {}), id: item.id, name: item.name, path: item.path, mimeType: item.mimeType, size: item.size,
        sha256: item.sha256, assetId: item.assetId, kind: item.kind as FinalResultItem['kind'],
        ...(item.mediaAssetId ? { mediaAssetId: String(item.mediaAssetId) } : {}),
        ...(item.mediaJobId ? { mediaJobId: String(item.mediaJobId) } : {}),
        ...(item.toolCallId ? { toolCallId: String(item.toolCallId) } : {}),
        ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        ...(typeof item.width === 'number' ? { width: item.width } : {}),
        ...(typeof item.height === 'number' ? { height: item.height } : {}),
        ...(isImageSourceAttachment(binding) ? {sourceAttachment: {messageId:binding.messageId,attachmentId:binding.attachmentId}} : {}),
        ...(isImageAssetLocator(source) ? { sourceImage: { runId: source.runId, assetId: source.assetId } } : {}),
        ...(item.producerChildSessionId ? { producerChildSessionId: String(item.producerChildSessionId),
          producerRunId: String(item.producerRunId), producerArtifactId: String(item.producerArtifactId) } : {}) })
    }
    return items
  }
  const items = parse(value.items)
  if (!items) return undefined
  const rawInputs = value.imageInputs
  const maxInputs = indices.size ? Math.max(12, indices.size * maxInputsPerFrame) : maxInputsPerFrame
  if (rawInputs !== undefined && (value.presentation !== 'generated-image' || !Array.isArray(rawInputs) || rawInputs.length > maxInputs)) return undefined
  const imageInputs = Array.isArray(rawInputs) ? parse(rawInputs, true) : undefined
  if (rawInputs !== undefined && !imageInputs) return undefined
  const pool = new Set(imageInputs?.map(i => i.assetId))
  if (items.some(item => item.imageFrame?.inputAssetIds.some(id => !pool.has(id)))) return undefined
  let imageModel: FinalResultImageModel | undefined
  if (value.imageModel !== undefined) {
    const raw = value.imageModel
    const shortId = (v: unknown): v is string => identity(v) && v.trim().length > 0 && v.length <= 256
    if (value.presentation !== 'generated-image' || !record(raw) || !shortId(raw.modelId) ||
      (raw.displayName !== undefined && !shortId(raw.displayName)) ||
      (raw.imageHostModel !== undefined && !shortId(raw.imageHostModel))) return undefined
    imageModel = {
      modelId: raw.modelId.trim(),
      ...(raw.displayName !== undefined ? { displayName: raw.displayName.trim() } : {}),
      ...(raw.imageHostModel !== undefined ? { imageHostModel: raw.imageHostModel.trim() } : {})
    }
  }
  return { schemaVersion: 1, ...(value.presentation === 'generated-image' ? { presentation: value.presentation } : {}),
    ...(value.incremental === 'generated-media' ? { incremental: value.incremental } : {}), sessionId: value.sessionId, turnId: value.turnId, runId: value.runId,
    assistantMessageId: value.assistantMessageId, text: value.text, items, ...(imageInputs?.length ? { imageInputs } : {}), ...(imageModel ? { imageModel } : {}), publishedAt: value.publishedAt }
}
