import type { EngineRequestInput, EngineRequestResult } from '@shared/ipc'
import { IMAGE_ENGINE_UPDATE_REQUIRED, isImageModel } from '../../../../shared/model-kind'
import { request } from './client'
import type { ModelGatewayImportRequest } from './model-gateway-import'
import { gatewayModelKey } from './image-model-routing'
import { assertEngineSource, getEngineSource, getExpectedEngine } from './source'

export class ImageHostCapabilityError extends Error {}

type ImageProtocol = 'chat' | 'images' | 'responses'
export function imageSettingsProtocol(image: boolean, host?: string | null): ImageProtocol {
  return image ? host ? 'responses' : 'images' : 'chat'
}

/** Engines with Images support only predate this field and cannot have a stored Responses host to clear. */
export function omitImageHostReset<T extends { imageHostModel?: string | null }>(input: T): T | Omit<T, 'imageHostModel'> {
  if (input.imageHostModel !== null) return input
  const { imageHostModel: _reset, ...rest } = input
  return rest
}

/** A catalog row can outlive a downgrade; only a capability response from this instance/account authorizes this protocol. */
export async function requireImageProtocol(protocol: 'images' | 'responses', source = getEngineSource(), expectedEngine = getExpectedEngine()): Promise<{ responsesImageGeneration: boolean }> {
  assertEngineSource(source)
  const result = await request<{ standaloneImageGeneration?: unknown; responsesImageGeneration?: unknown }>({ method: 'GET', path: '/model-gateways/capabilities', expectedEngine })
  assertEngineSource(source)
  if (!result.ok && ![404, 40400, 405, 40500, 501, 50100].includes(result.code)) {
    throw new ImageHostCapabilityError('未能确认当前引擎的图像生成能力。请检查引擎连接和登录状态后重试。')
  }
  if (!result.ok || result.data?.standaloneImageGeneration !== true) throw new ImageHostCapabilityError(IMAGE_ENGINE_UPDATE_REQUIRED)
  const responsesImageGeneration = result.data.responsesImageGeneration === true
  if (protocol === 'responses' && !responsesImageGeneration) throw new ImageHostCapabilityError('当前引擎不支持 Responses 出图工具，请更新配套引擎后再试。')
  return { responsesImageGeneration }
}

export async function modelSettingsRequest<T>(input: EngineRequestInput, protocol: ImageProtocol, source: number, imagesOnlyBody: () => unknown): Promise<EngineRequestResult<T>> {
  const expectedEngine = input.expectedEngine ?? getExpectedEngine()
  let body = input.body
  if (protocol !== 'chat') {
    const capabilities = await requireImageProtocol(protocol, source, expectedEngine)
    if (!capabilities.responsesImageGeneration) body = imagesOnlyBody()
    assertEngineSource(source)
  }
  return request<T>({ ...input, body, expectedEngine })
}

export interface ModelGatewayImportResult {
  gateways: Array<{
    created: Array<{ modelId: string }>
    existing: Array<{ modelId: string }>
    tombstoned: Array<{ modelId: string }>
  }>
}
export function submitModelGatewayImport(body: ModelGatewayImportRequest, expectedEngine: ReturnType<typeof getExpectedEngine>, source: number,
  savedModels: readonly { provider: string; modelId: string; modelKind?: 'image' | 'chat'; imageHostModel?: string | null }[] = []) {
  const savedByKey = new Map(savedModels.filter(model => model.provider.startsWith('gateway:')).map(model => [gatewayModelKey(model.provider.slice('gateway:'.length), model.modelId), model]))
  let protocol: ImageProtocol = 'chat'
  for (const gateway of body.document.gateways) {
    for (const model of gateway.models) {
      if (!body.models[gateway.key].includes(model.modelId)) continue
      const saved = savedByKey.get(gatewayModelKey(gateway.key, model.modelId))
      if (model.imageHostModel || saved?.imageHostModel) protocol = 'responses'
      else if (protocol === 'chat' && (isImageModel(model) || (saved && isImageModel(saved)) || isImageModel({ modelId: model.modelId }))) protocol = 'images'
    }
  }
  return modelSettingsRequest<ModelGatewayImportResult>({ method: 'POST', path: '/model-gateways/import', body, expectedEngine }, protocol, source, () => ({
    ...body, document: { ...body.document, gateways: body.document.gateways.map(gateway => ({ ...gateway, models: gateway.models.map(omitImageHostReset) })) }
  }))
}
