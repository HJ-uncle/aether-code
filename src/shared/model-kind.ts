/** Output routing is independent of what a model can accept as input. */
export type ModelKind = 'chat' | 'image'

export interface ImageRequestRequirement {
  requiredModelKind?: 'image'
  /** Pin the selected Responses host across queue storage and explicit retries. */
  requiredImageHostModel?: string
}

export function isImageHostId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value)
}
export type ModelIdentity = { modelId: string; modelKind?: ModelKind }

/** Legacy records and Codex catalogs without an output declaration only use known image-only families. */
export function isImageModel(model: ModelIdentity): boolean {
  if (model.modelKind) return model.modelKind === 'image'
  return /^(?:gpt-image(?:-|$)|dall-e-[23]$|chatgpt-image-latest$)/i.test(model.modelId)
}

export const IMAGE_ENGINE_UPDATE_REQUIRED = '当前引擎不支持图像生成，请更新配套引擎后再试。'

/** The updated model API declares a kind even for old database entries. A name alone cannot prove the host can generate. */
export function requiresImageEngineUpgrade(model: { modelId: string; modelKind?: unknown }): boolean {
  return model.modelKind !== 'image' && model.modelKind !== 'chat' && isImageModel({ modelId: model.modelId })
}

export function groupModelsByKind<T extends ModelIdentity>(models: readonly T[]): { kind: ModelKind; label: string; models: T[] }[] {
  const chat: T[] = [], image: T[] = []
  for (const model of models) (isImageModel(model) ? image : chat).push(model)
  return [
    { kind: 'chat' as const, label: '对话模型', models: chat },
    { kind: 'image' as const, label: '图像生成模型', models: image }
  ].filter(group => group.models.length)
}
