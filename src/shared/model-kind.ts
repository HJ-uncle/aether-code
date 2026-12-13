/** Output routing is independent of what a model can accept as input. */
export type ModelKind = 'chat' | 'image' | 'video' | 'audio'

export type VideoProtocol = 'fal-queue'
export type AudioProtocol = 'elevenlabs-tts' | 'openai-audio-transcription' | 'fal-queue'
export type VideoOperation = 'image-to-video' | 'text-to-video' | 'first-last-frame-to-video'
export type AudioOperation = 'text-to-speech' | 'audio-transcription' | 'text-to-music'
export type VideoDuration = string
export type VideoAspectRatio = string
export type VideoResolution = string
export type AudioOutputFormat = string
export type AudioTranscriptionFormat = string
export type ImageSizeOption = string
export type ModelVerificationLevel = 'inferred' | 'connection_verified' | 'live_tested'

export interface VideoMediaConfig {
  protocol: VideoProtocol
  operation: VideoOperation
  duration?: VideoDuration
  aspectRatio?: VideoAspectRatio
  resolution?: VideoResolution
  generateAudio?: boolean
  seed?: number
  extraParams?: Record<string, unknown>
}

export interface AudioMediaConfig {
  protocol: AudioProtocol
  operation: AudioOperation
  voiceId?: string
  outputFormat?: AudioOutputFormat
  languageCode?: string
  speed?: number
  responseFormat?: AudioTranscriptionFormat
  timestamps?: boolean
  duration?: VideoDuration
  seed?: number
  extraParams?: Record<string, unknown>
}

export interface ImageMediaConfig {
  aspectRatio?: string
  size?: ImageSizeOption
  quality?: string
  seed?: number
  extraParams?: Record<string, unknown>
}

export interface DeclaredMediaOperationCapability {
  operation: VideoOperation | AudioOperation | 'image-generation' | 'image-edit'
  durations?: VideoDuration[]
  aspectRatios?: VideoAspectRatio[]
  resolutions?: VideoResolution[]
  outputFormats?: AudioOutputFormat[]
  responseFormats?: AudioTranscriptionFormat[]
  supportsGenerateAudio?: boolean
  supportsSeed?: boolean
  supportsTimestamps?: boolean
  requiredImageInputs?: number
  maxImageInputs?: number
}

export interface DeclaredMediaCapabilities {
  protocol: string
  operations: DeclaredMediaOperationCapability[]
}

export const VIDEO_ENDPOINT_BY_OPERATION: Record<VideoOperation, string> = {
  'image-to-video': 'fal-ai/veo3.1/image-to-video',
  'text-to-video': 'fal-ai/veo3.1',
  'first-last-frame-to-video': 'fal-ai/veo3.1/first-last-frame-to-video'
}

export const VIDEO_OPERATION_CONSTRAINTS: Record<VideoOperation, {
  durations: VideoDuration[]
  aspectRatios: VideoAspectRatio[]
  resolutions: VideoResolution[]
  supportsGenerateAudio: boolean
  supportsSeed: boolean
}> = {
  'image-to-video': {
    durations: ['4s', '6s', '8s'],
    aspectRatios: ['auto', '16:9', '9:16'],
    resolutions: ['720p', '1080p'],
    supportsGenerateAudio: true,
    supportsSeed: true
  },
  'text-to-video': {
    durations: ['4s', '6s', '8s'],
    aspectRatios: ['16:9', '9:16'],
    resolutions: ['720p', '1080p'],
    supportsGenerateAudio: true,
    supportsSeed: true
  },
  'first-last-frame-to-video': {
    durations: ['4s', '6s', '8s'],
    aspectRatios: ['auto', '16:9', '9:16'],
    resolutions: ['720p', '1080p'],
    supportsGenerateAudio: true,
    supportsSeed: true
  }
}

export type MediaModelConfig = VideoMediaConfig | AudioMediaConfig | ImageMediaConfig

export interface ImageRequestRequirement {
  requiredModelKind?: 'image'
  /** Pin the selected Responses host across queue storage and explicit retries. */
  requiredImageHostModel?: string
}

export function isImageHostId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value)
}
export type ModelIdentity = { modelId: string; modelKind?: ModelKind }

export function modelKindOf(model: ModelIdentity): ModelKind {
  if (model.modelKind === 'chat' || model.modelKind === 'image' || model.modelKind === 'video' || model.modelKind === 'audio') {
    return model.modelKind
  }
  return /^(?:gpt-image(?:-|$)|dall-e-[23]$|chatgpt-image-latest$)/i.test(model.modelId) ? 'image' : 'chat'
}

export function isChatModel(model: ModelIdentity): boolean {
  return modelKindOf(model) === 'chat'
}

/** Legacy records and Codex catalogs without an output declaration only use known image-only families. */
export function isImageModel(model: ModelIdentity): boolean {
  return modelKindOf(model) === 'image'
}

export function isVideoModel(model: ModelIdentity): boolean {
  return modelKindOf(model) === 'video'
}

export function isAudioModel(model: ModelIdentity): boolean {
  return modelKindOf(model) === 'audio'
}

export type AudioModelRole = 'tts' | 'transcription' | 'music'

export function audioModelRole(
  model: ModelIdentity & { provider?: string; mediaConfig?: MediaModelConfig | null }
): AudioModelRole | null {
  if (!isAudioModel(model)) return null
  const cfg = model.mediaConfig as AudioMediaConfig | null | undefined
  if (cfg?.protocol === 'openai-audio-transcription' || cfg?.operation === 'audio-transcription') return 'transcription'
  if (cfg?.protocol === 'fal-queue' || cfg?.operation === 'text-to-music') return 'music'
  if (cfg?.protocol === 'elevenlabs-tts' || cfg?.operation === 'text-to-speech') return 'tts'
  if (model.provider === 'fal' || /music|ace-step|cassetteai|suno|udio/i.test(model.modelId)) return 'music'
  if (model.provider === 'openai' || /whisper|transcribe/i.test(model.modelId)) return 'transcription'
  return 'tts'
}

export function isAudioTtsModel(
  model: ModelIdentity & { provider?: string; mediaConfig?: MediaModelConfig | null }
): boolean {
  return audioModelRole(model) === 'tts'
}

export function isAudioTranscriptionModel(
  model: ModelIdentity & { provider?: string; mediaConfig?: MediaModelConfig | null }
): boolean {
  return audioModelRole(model) === 'transcription'
}

export function isAudioMusicModel(
  model: ModelIdentity & { provider?: string; mediaConfig?: MediaModelConfig | null }
): boolean {
  return audioModelRole(model) === 'music'
}

export type DirectMediaSlot = 'video' | 'audioTts' | 'audioMusic'

/** Only the frozen directMediaV1 operations can bypass the ordinary chat/delegation route. */
export function directMediaSlotOf(
  model: ModelIdentity & { provider?: string; mediaConfig?: MediaModelConfig | null }
): DirectMediaSlot | null {
  const operation = model.mediaConfig && 'operation' in model.mediaConfig ? model.mediaConfig.operation : undefined
  if (isVideoModel(model)) return operation === 'text-to-video' ? 'video' : null
  if (audioModelRole(model) === 'tts') return operation === 'text-to-speech' ? 'audioTts' : null
  if (audioModelRole(model) === 'music') return operation === 'text-to-music' ? 'audioMusic' : null
  return null
}

export function isDirectMediaModel(
  model: ModelIdentity & { provider?: string; mediaConfig?: MediaModelConfig | null }
): boolean {
  return directMediaSlotOf(model) !== null
}

export function isMediaModel(model: ModelIdentity): boolean {
  return modelKindOf(model) !== 'chat'
}

export const IMAGE_REFERENCE_ACCEPT = 'image/png,image/jpeg,image/webp'
const imageReferenceMimes = new Set(IMAGE_REFERENCE_ACCEPT.split(','))
export function isImageReferenceMime(value: unknown): boolean {
  return typeof value === 'string' && imageReferenceMimes.has(value.toLowerCase())
}
export function imageDraftProblem(files: readonly { type: string; size: number }[], hasMentions: boolean): string {
  if (hasMentions) return '图像模型只接受已有的图片附件引用。请重新选择图片；其他引用需要切换到对话模型。'
  if (files.some(file => !isImageReferenceMime(file.type))) return '参考图仅支持 PNG、JPEG 和 WebP。'
  if (files.length > 4 || files.reduce((bytes, file) => bytes + file.size, 0) > 32 * 1024 * 1024) return '最多使用 4 张参考图，合计不能超过 32 MiB。'
  return ''
}

export interface ImageEditBase { attachmentId: string; sha256: string }
export const INVALID_IMAGE_EDIT_BASE = '本轮底图已不可用或原件已改变，请重新指定或解除底图。'

/** Missing means no selection; invalid saved intent must not become an ordinary reference. */
export function storedImageEditBase(value: unknown): ImageEditBase | null | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return null
  const { attachmentId, sha256 } = value as Record<string, unknown>
  return typeof attachmentId === 'string' && attachmentId.trim() === attachmentId && attachmentId.length > 0 && attachmentId.length <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(attachmentId) && typeof sha256 === 'string' && sha256.length === 64 && /^[a-f0-9]{64}$/u.test(sha256)
    ? { attachmentId, sha256 } : null
}

export function sameImageEditBase(left: ImageEditBase | null | undefined, right: ImageEditBase | null | undefined): boolean {
  return left === right || Boolean(left && right && left.attachmentId === right.attachmentId && left.sha256 === right.sha256)
}

export function requireImageEditBaseAttachment<T>(base: ImageEditBase, attachments: readonly T[]): T & Record<string, unknown> {
  const matches = attachments.filter((item): item is T & Record<string, unknown> =>
    !!item && typeof item === 'object' && !Array.isArray(item) && 'attachmentId' in item && item.attachmentId === base.attachmentId)
  if (matches.length !== 1) throw new Error(INVALID_IMAGE_EDIT_BASE)
  return matches[0]
}

export function requireImageEditBaseRoute(requiredModelKind: unknown, imageGenerationModelRef: unknown): void {
  if (!(requiredModelKind === 'image' && imageGenerationModelRef === undefined ||
    requiredModelKind === undefined && isImageConnectionRef(imageGenerationModelRef)))
    throw new Error('本轮已指定底图，请选择图像模型，或为当前对话配置出图模型后再发送。')
}

export function imageEditBaseForChat(body: Record<string, unknown>): ImageEditBase | undefined {
  const base = storedImageEditBase(body.imageEditBase)
  if (base === undefined) return undefined
  if (!base || body.toolResponse !== undefined || body.continuation !== undefined ||
    typeof body.message !== 'string' || !Array.isArray(body.attachments)) throw new Error(INVALID_IMAGE_EDIT_BASE)
  requireImageEditBaseRoute(body.requiredModelKind, body.imageGenerationModelRef)
  requireImageEditBaseAttachment(base, body.attachments)
  return base
}

export type ImageEngineFeature =
  | 'delegatedImageGeneration'
  | 'delegatedVideoGeneration'
  | 'delegatedAudioGeneration'
  | 'delegatedAudioTranscription'
  | 'delegatedAudioMusicGeneration'
  | 'imageReferenceEditing'
  | 'imageEditBase'
export const imageFeatureUnavailable: Record<ImageEngineFeature, string> = {
  delegatedImageGeneration: '当前引擎不支持在对话中调用出图工具。普通对话仍可使用；如需此功能，请更新配套引擎。',
  delegatedVideoGeneration: '当前引擎不支持在对话中调用视频生成工具。普通对话仍可使用；如需此功能，请更新配套引擎。',
  delegatedAudioGeneration: '当前引擎不支持在对话中调用配音生成工具。普通对话仍可使用；如需此功能，请更新配套引擎。',
  delegatedAudioTranscription: '当前引擎不支持在对话中调用音频转写工具。普通对话仍可使用；如需此功能，请更新配套引擎。',
  delegatedAudioMusicGeneration: '当前引擎不支持在对话中调用音乐生成工具。普通对话仍可使用；如需此功能，请更新配套引擎。',
  imageReferenceEditing: '当前引擎不支持参考图编辑，请更新配套引擎后再试。',
  imageEditBase: '当前引擎不支持指定本轮底图，消息尚未发送。请更新配套引擎，或解除底图后按普通参考图发送。'
}
export function isImageConnectionRef(value: unknown): value is string {
  return isImageHostId(value)
}
export function isMediaConnectionRef(value: unknown): value is string {
  return isImageHostId(value)
}

export const IMAGE_ENGINE_UPDATE_REQUIRED = '当前引擎不支持图像生成，请更新配套引擎后再试。'
export const MULTIMODAL_ENGINE_UPDATE_REQUIRED = '当前引擎不支持视频或音频模型配置，请更新配套引擎后再试。'

/** The updated model API declares a kind even for old database entries. A name alone cannot prove the host can generate. */
export function requiresImageEngineUpgrade(model: { modelId: string; modelKind?: unknown }): boolean {
  return model.modelKind !== 'image' && model.modelKind !== 'chat' && model.modelKind !== 'video' && model.modelKind !== 'audio' && isImageModel({ modelId: model.modelId })
}

export function groupModelsByKind<T extends ModelIdentity>(models: readonly T[]): { kind: ModelKind; label: string; models: T[] }[] {
  const chat: T[] = [], image: T[] = [], video: T[] = [], audio: T[] = []
  for (const model of models) {
    const kind = modelKindOf(model)
    if (kind === 'image') image.push(model)
    else if (kind === 'video') video.push(model)
    else if (kind === 'audio') audio.push(model)
    else chat.push(model)
  }
  return [
    { kind: 'chat' as const, label: '对话模型', models: chat },
    { kind: 'image' as const, label: '图像模型', models: image },
    { kind: 'video' as const, label: '视频模型', models: video },
    { kind: 'audio' as const, label: '音频模型', models: audio }
  ].filter(group => group.models.length)
}
