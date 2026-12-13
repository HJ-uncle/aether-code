import { DIRECT_MEDIA_OPERATIONS, DIRECT_MEDIA_UNAVAILABLE, type DirectMediaRequest } from '../../../../shared/direct-media-contract'
import { IMAGE_ENGINE_UPDATE_REQUIRED, directMediaSlotOf, modelKindOf, requiresImageEngineUpgrade, type ImageRequestRequirement } from '../../../../shared/model-kind'
import { matchCatalogConnection, selectionValue } from '../../../../shared/model-catalog-identity'
import type { QueueModelSelection } from '../../../../shared/next-turn-queue'
import type { EngineModel } from './models'

export interface ModelCatalog {
  models: readonly EngineModel[]
  loaded: boolean
}

/** Older engines aborted the aggregate catalog if one stored credential could not be read. */
export function isLegacyCatalogCredentialError(message: string): boolean {
  return /MODEL_CREDENTIAL_UNREADABLE|无法解密|cannot (?:be )?decrypt|decryption failed/i.test(message)
}

export function isSelectableModel(model: EngineModel): boolean {
  return model.credentialStatus !== 'unavailable'
}

export { selectionValue }

/** Keep the historical reference outside this lookup. Once loaded, a missing record is not a usable request model. */
export function resolveCatalogModel({ models, loaded }: ModelCatalog, reference: string) {
  const { model: matched, needsSelection } = matchCatalogConnection(models, reference)
  const needsCredential = matched?.credentialStatus === 'unavailable'
  const model = needsCredential ? undefined : matched
  return {
    model, needsCredential, needsSelection,
    value: model ? (model.id === reference ? model.id : selectionValue(model, models)) : loaded || needsSelection ? '' : reference,
    unavailable: Boolean(reference && loaded && !model)
  }
}

export function resolveUtilityChatModel(
  catalog: ModelCatalog,
  candidates: readonly (string | undefined)[],
  options?: { requireEnabled?: boolean }
): string | undefined {
  if (options?.requireEnabled && !catalog.loaded) return undefined
  for (const raw of candidates) {
    const candidate = raw?.trim()
    if (!candidate) continue
    const resolved = resolveCatalogModel(catalog, candidate)
    if (resolved.model) {
      if (modelKindOf(resolved.model) !== 'chat' || options?.requireEnabled && resolved.model.isEnabled === false) continue
      return resolved.model.provider.startsWith('gateway:') ? resolved.model.id : resolved.value || resolved.model.modelId
    }
    if (!catalog.loaded && !resolved.unavailable) return candidate
  }
  return undefined
}

/** Ordinary chat requests retain their historical slug; gateway credentials are addressed by a separate record ID. */
export function imageRequestRequirement(model: EngineModel | undefined): ImageRequestRequirement {
  return model?.modelKind === 'image' ? { requiredModelKind: 'image', ...(model.imageHostModel ? { requiredImageHostModel: model.imageHostModel } : {}) } : {}
}

export function requestModelFields(reference: ReturnType<typeof resolveCatalogModel>): { model?: string; modelRef?: string } & ImageRequestRequirement {
  if (!reference.value) return {}
  if (!reference.model) throw new UnavailableSessionModelError('loading')
  const model = reference.model
  return {
    ...(model.provider.startsWith('gateway:') ? { model: model.modelId, modelRef: reference.value } : { model: reference.value }),
    ...imageRequestRequirement(model)
  }
}

/** A queued turn can outlive the picker. Store its exact connection before serializing the draft. */
export function queueModelSelection({ model, modelRef, requiredModelKind, requiredImageHostModel }: { model?: string; modelRef?: string } & ImageRequestRequirement): QueueModelSelection {
  const selected = modelRef ?? model
  return selected ? { kind: 'explicit', modelId: selected, ...(requiredModelKind ? { requiredModelKind } : {}),
    ...(requiredImageHostModel ? { requiredImageHostModel } : {}) } : { kind: 'engine-default' }
}

const modelSelectionErrors = {
  missing: '当前模型不可用。请在输入框旁重新选择模型，草稿已保留。',
  loading: '模型列表尚未就绪，请稍后重试。草稿已保留。',
  selection: '仅凭模型名称无法确认使用哪个连接，请在输入框旁重新选择模型。草稿已保留。',
  credential: '此模型的密钥需要更新。请在模型设置中更新密钥，或选择其他模型。草稿已保留。',
  'image-engine': IMAGE_ENGINE_UPDATE_REQUIRED,
  'image-changed': '原先选择的连接已不再用于出图，请重新选择图像模型。草稿已保留。',
  'host-changed': '出图接口或调用模型已变更，请重新选择图像模型。草稿已保留。',
  'media-not-chat': '视频或音频生成模型不能用于普通对话，请在画布媒体节点中使用或切换对话模型。草稿已保留。',
  'direct-media-engine': DIRECT_MEDIA_UNAVAILABLE,
  'direct-media-operation': '此连接不支持直接媒体生成。文生视频、文本配音和文生音乐以外的模型仍只能通过对话委派使用。草稿已保留。'
}

export class UnavailableSessionModelError extends Error {
  constructor(reason: keyof typeof modelSelectionErrors = 'missing') { super(modelSelectionErrors[reason]) }
}

/** An explicit selection and an inherited default have different admission rules. */
export function resolveSubmissionModel(catalog: ModelCatalog, explicit: string, inherited = '', requiredModelKind?: 'image', requiredImageHostModel?: string,
  options?: { directMedia?: boolean }) {
  const resolved = resolveCatalogModel(catalog, explicit || inherited)
  if (resolved.needsSelection) throw new UnavailableSessionModelError('selection')
  if (requiredModelKind === 'image') {
    if (!resolved.model || resolved.model.id !== explicit || resolved.model.isEnabled === false) throw new UnavailableSessionModelError(resolved.needsCredential ? 'credential' : 'missing')
    if (resolved.model.modelKind !== 'image') throw new UnavailableSessionModelError(resolved.model.modelKind === 'chat' ? 'image-changed' : 'image-engine')
    if (requiredImageHostModel !== undefined && resolved.model.imageHostModel !== requiredImageHostModel) throw new UnavailableSessionModelError('host-changed')
  }
  if (explicit && resolved.unavailable) throw new UnavailableSessionModelError(resolved.needsCredential ? 'credential' : 'missing')
  if (resolved.model && (resolved.model.modelKind === 'video' || resolved.model.modelKind === 'audio')) {
    if (!options?.directMedia || !explicit || resolved.model.id !== explicit || resolved.model.isEnabled === false) {
      throw new UnavailableSessionModelError('media-not-chat')
    }
    const slot = directMediaSlotOf(resolved.model)
    if (!slot) throw new UnavailableSessionModelError('direct-media-operation')
    const directMedia: DirectMediaRequest = {
      version: 1,
      slot,
      connectionId: resolved.model.id,
      operation: DIRECT_MEDIA_OPERATIONS[slot],
      params: {}
    }
    return { ...resolved, directMedia }
  }
  if (resolved.model && requiresImageEngineUpgrade(resolved.model)) throw new UnavailableSessionModelError('image-engine')
  return resolved
}
