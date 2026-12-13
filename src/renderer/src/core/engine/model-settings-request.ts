import type { EngineRequestInput, EngineRequestResult } from '@shared/ipc'
import { MEDIA_TURN_CAPABILITY, MEDIA_TURN_SLOTS_CAPABILITY, MEDIA_TURN_UNAVAILABLE, type MediaTurnSlot } from '@shared/media-turn-overrides-contract'
import { DIRECT_MEDIA_CAPABILITY, DIRECT_MEDIA_UNAVAILABLE } from '@shared/direct-media-contract'
import {
  IMAGE_ENGINE_UPDATE_REQUIRED,
  MULTIMODAL_ENGINE_UPDATE_REQUIRED,
  imageFeatureUnavailable,
  isImageModel,
  modelKindOf,
  type ImageEngineFeature,
  type ModelKind
} from '../../../../shared/model-kind'
import { request } from './client'
import type { ModelGatewayImportRequest } from './model-gateway-import'
import { gatewayModelKey } from './image-model-routing'
import { assertEngineSource, getEngineSource, getExpectedEngine } from './source'

export class ImageHostCapabilityError extends Error {}

export type ImageProtocol = 'chat' | 'images' | 'responses' | 'multimodal'
export function imageSettingsProtocol(kindOrImage: boolean | ModelKind, host?: string | null): ImageProtocol {
  if (kindOrImage === 'video' || kindOrImage === 'audio') return 'multimodal'
  const image = kindOrImage === true || kindOrImage === 'image'
  return image ? host ? 'responses' : 'images' : 'chat'
}

/** Engines with Images support only predate this field and cannot have a stored Responses host to clear. */
export function omitImageHostReset<T extends { imageHostModel?: string | null }>(input: T): T | Omit<T, 'imageHostModel'> {
  if (input.imageHostModel !== null) return input
  const rest = { ...input }
  delete rest.imageHostModel
  return rest
}

/** A catalog row can outlive a downgrade; only a capability response from this instance/account authorizes this protocol. */
export async function requireImageProtocol(
  protocol: 'images' | 'responses' | 'multimodal',
  source = getEngineSource(),
  expectedEngine = getExpectedEngine()
): Promise<{ responsesImageGeneration: boolean; imageRequestHeaders: boolean; multimodalCatalog: boolean }> {
  assertEngineSource(source)
  const result = await request<{
    standaloneImageGeneration?: unknown
    responsesImageGeneration?: unknown
    imageRequestHeaders?: unknown
    multimodalCatalog?: unknown
  }>({ method: 'GET', path: '/model-gateways/capabilities', expectedEngine })
  assertEngineSource(source)
  if (!result.ok && ![404, 40400, 405, 40500, 501, 50100].includes(result.code)) {
    throw new ImageHostCapabilityError('未能确认当前引擎的媒体模型能力。请检查引擎连接和登录状态后重试。')
  }
  const multimodalCatalog = result.ok && result.data?.multimodalCatalog === true
  if (protocol === 'multimodal') {
    if (!multimodalCatalog) throw new ImageHostCapabilityError(MULTIMODAL_ENGINE_UPDATE_REQUIRED)
    return { responsesImageGeneration: result.data?.responsesImageGeneration === true, imageRequestHeaders: result.data?.imageRequestHeaders === true, multimodalCatalog }
  }
  if (!result.ok || result.data?.standaloneImageGeneration !== true) throw new ImageHostCapabilityError(IMAGE_ENGINE_UPDATE_REQUIRED)
  const responsesImageGeneration = result.data.responsesImageGeneration === true
  if (protocol === 'responses' && !responsesImageGeneration) throw new ImageHostCapabilityError('当前引擎不支持 Responses 出图工具，请更新配套引擎后再试。')
  return { responsesImageGeneration, imageRequestHeaders: result.data.imageRequestHeaders === true, multimodalCatalog }
}

type MediaEngineFeature = ImageEngineFeature | typeof MEDIA_TURN_CAPABILITY | typeof DIRECT_MEDIA_CAPABILITY
let featureProbe: { source: number; features: ReadonlySet<MediaEngineFeature> } | undefined
let readingFeatures: { source: number; result: Promise<ReadonlySet<MediaEngineFeature>> } | undefined

async function readImageFeatures(source: number, expectedEngine: ReturnType<typeof getExpectedEngine>): Promise<ReadonlySet<MediaEngineFeature>> {
  assertEngineSource(source)
  if (featureProbe?.source === source) return featureProbe.features
  if (readingFeatures?.source === source) return readingFeatures.result
  const load = async (): Promise<ReadonlySet<MediaEngineFeature>> => {
    const result = await request<Partial<Record<MediaEngineFeature, unknown>>>({ method: 'GET', path: '/model-gateways/capabilities', expectedEngine })
    assertEngineSource(source)
    if (!result.ok && ![404, 40400, 405, 40500, 501, 50100].includes(result.code)) throw new ImageHostCapabilityError('未能确认媒体能力，请检查引擎连接和登录状态后重试。')
    const features = new Set((['delegatedImageGeneration', 'delegatedVideoGeneration', 'delegatedAudioGeneration', 'delegatedAudioTranscription', 'delegatedAudioMusicGeneration', 'imageReferenceEditing', 'imageEditBase', MEDIA_TURN_CAPABILITY, DIRECT_MEDIA_CAPABILITY] as const).filter(key => result.ok && result.data?.[key] === true))
    featureProbe = { source, features }
    return features
  }
  const run = { source, result: load() }
  readingFeatures = run
  try { return await run.result } finally { if (readingFeatures === run) readingFeatures = undefined }
}

/** A confirmed absence is stable for this engine instance/account. Transport failures are retried on the next turn. */
export async function requireImageFeature(feature: ImageEngineFeature, source = getEngineSource(), expectedEngine = getExpectedEngine()): Promise<void> {
  const features = await readImageFeatures(source, expectedEngine)
  assertEngineSource(source)
  if (!features.has(feature)) throw new ImageHostCapabilityError(imageFeatureUnavailable[feature])
}

/** An automatically assigned media tool must not prevent plain chat on an older or temporarily unreachable host. */
export async function canOfferMediaDelegation(
  feature: 'delegatedImageGeneration' | 'delegatedVideoGeneration' | 'delegatedAudioGeneration' | 'delegatedAudioTranscription' | 'delegatedAudioMusicGeneration',
  source: number
): Promise<boolean> {
  try { await requireImageFeature(feature, source); return true }
  catch { assertEngineSource(source); return false }
}

export async function requireMediaTurnOverrides(source: number, slot?: MediaTurnSlot): Promise<void> {
  assertEngineSource(source)
  const result = await request<Partial<Record<typeof MEDIA_TURN_CAPABILITY | typeof MEDIA_TURN_SLOTS_CAPABILITY, unknown>>>({
    method: 'GET', path: '/model-gateways/capabilities', expectedEngine: getExpectedEngine()
  })
  assertEngineSource(source)
  if (!result.ok || result.data?.[MEDIA_TURN_CAPABILITY] !== true ||
    (slot && (!Array.isArray(result.data?.[MEDIA_TURN_SLOTS_CAPABILITY]) || !result.data[MEDIA_TURN_SLOTS_CAPABILITY].includes(slot)))) {
    throw new ImageHostCapabilityError(MEDIA_TURN_UNAVAILABLE)
  }
}

export async function requireDirectMedia(source: number): Promise<void> {
  assertEngineSource(source)
  const result = await request<Partial<Record<typeof DIRECT_MEDIA_CAPABILITY, unknown>>>({
    method: 'GET', path: '/model-gateways/capabilities', expectedEngine: getExpectedEngine()
  })
  assertEngineSource(source)
  if (!result.ok || result.data?.[DIRECT_MEDIA_CAPABILITY] !== true) throw new ImageHostCapabilityError(DIRECT_MEDIA_UNAVAILABLE)
}

export async function canOfferDirectMedia(source: number): Promise<boolean> {
  try { return (await readImageFeatures(source, getExpectedEngine())).has(DIRECT_MEDIA_CAPABILITY) }
  catch { assertEngineSource(source); return false }
}

export async function canOfferMediaTurnOverrides(source: number, slot?: MediaTurnSlot): Promise<boolean> {
  try { await requireMediaTurnOverrides(source, slot); return true }
  catch { assertEngineSource(source); return false }
}

export async function canOfferImageDelegation(source: number): Promise<boolean> {
  return canOfferMediaDelegation('delegatedImageGeneration', source)
}

export async function canOfferVideoDelegation(source: number): Promise<boolean> {
  return canOfferMediaDelegation('delegatedVideoGeneration', source)
}

export async function canOfferAudioTtsDelegation(source: number): Promise<boolean> {
  return canOfferMediaDelegation('delegatedAudioGeneration', source)
}

export async function canOfferAudioTranscriptionDelegation(source: number): Promise<boolean> {
  return canOfferMediaDelegation('delegatedAudioTranscription', source)
}

export async function canOfferAudioMusicDelegation(source: number): Promise<boolean> {
  return canOfferMediaDelegation('delegatedAudioMusicGeneration', source)
}

export async function modelSettingsRequest<T>(
  input: EngineRequestInput,
  protocol: ImageProtocol,
  source: number,
  imagesOnlyBody: () => unknown,
  requiresImageHeaders = false,
  requiresResponsesImage = false
): Promise<EngineRequestResult<T>> {
  const expectedEngine = input.expectedEngine ?? getExpectedEngine()
  let body = input.body
  if (protocol !== 'chat' || requiresImageHeaders || requiresResponsesImage) {
    const capabilities = await requireImageProtocol(
      protocol === 'multimodal' ? 'multimodal' : (protocol === 'responses' || requiresResponsesImage) ? 'responses' : 'images',
      source,
      expectedEngine
    )
    if (requiresResponsesImage && !capabilities.responsesImageGeneration) {
      throw new ImageHostCapabilityError('当前引擎不支持 Responses 出图工具，请更新配套引擎后再试。')
    }
    if (requiresImageHeaders && !capabilities.imageRequestHeaders) throw new ImageHostCapabilityError('当前引擎不支持此图像请求头配置，请更新配套引擎后再试。')
    if (!capabilities.responsesImageGeneration) body = imagesOnlyBody()
    assertEngineSource(source)
  }
  return request<T>({ ...input, body, expectedEngine })
}

export interface ModelGatewayImportResult {
  models?: Array<{ id: string; provider: string; modelId: string }>
  gateways: Array<{
    created: Array<{ modelId: string }>
    existing: Array<{ modelId: string }>
    tombstoned: Array<{ modelId: string }>
  }>
}
export function submitModelGatewayImport(body: ModelGatewayImportRequest, expectedEngine: ReturnType<typeof getExpectedEngine>, source: number,
  savedModels: readonly { provider: string; modelId: string; modelKind?: ModelKind; imageHostModel?: string | null }[] = []): Promise<EngineRequestResult<ModelGatewayImportResult>> {
  const savedByKey = new Map(savedModels.filter(model => model.provider.startsWith('gateway:')).map(model => [gatewayModelKey(model.provider.slice('gateway:'.length), model.modelId), model]))
  let protocol: ImageProtocol = 'chat'
  let requiresResponsesImage = false
  for (const gateway of body.document.gateways) {
    for (const model of gateway.models) {
      if (!body.models[gateway.key].includes(model.modelId)) continue
      const saved = savedByKey.get(gatewayModelKey(gateway.key, model.modelId))
      const kind = modelKindOf({ modelId: model.modelId, modelKind: model.modelKind ?? saved?.modelKind })
      if (model.imageHostModel || saved?.imageHostModel) requiresResponsesImage = true
      if (kind === 'video' || kind === 'audio') protocol = 'multimodal'
      else if (protocol !== 'multimodal' && (model.imageHostModel || saved?.imageHostModel)) protocol = 'responses'
      else if (protocol === 'chat' && (isImageModel(model) || (saved && isImageModel(saved)) || isImageModel({ modelId: model.modelId }))) protocol = 'images'
    }
  }
  const requiresImageHeaders = body.document.gateways.some(gateway => gateway.apiFormat !== 'openai-responses')
  return modelSettingsRequest<ModelGatewayImportResult>({ method: 'POST', path: '/model-gateways/import', body, expectedEngine }, protocol, source, () => ({
    ...body, document: { ...body.document, gateways: body.document.gateways.map(gateway => ({ ...gateway, models: gateway.models.map(omitImageHostReset) })) }
  }), requiresImageHeaders, requiresResponsesImage)
}
