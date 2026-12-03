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

export function selectionValue(model: EngineModel): string {
  return model.provider.startsWith('gateway:') ? model.id : model.modelId
}

/** Keep the historical reference outside this lookup. Once loaded, a missing record is not a usable request model. */
export function resolveCatalogModel({ models, loaded }: ModelCatalog, reference: string) {
  const matched = reference ? models.find(item => item.id === reference) ?? models.find(item => item.modelId === reference) : undefined
  const needsCredential = matched?.credentialStatus === 'unavailable'
  const model = needsCredential ? undefined : matched
  return {
    model, needsCredential,
    value: model ? selectionValue(model) : loaded ? '' : reference,
    unavailable: Boolean(reference && loaded && !model)
  }
}

export class UnavailableSessionModelError extends Error {
  constructor(needsCredential = false) {
    super(needsCredential ? '此模型的密钥需要更新。请在模型设置中更新密钥，或选择其他模型。草稿已保留。' : '当前模型不可用。请在输入框旁重新选择模型，草稿已保留。')
  }
}

/** An explicit selection and an inherited default have different admission rules. */
export function resolveSubmissionModel(catalog: ModelCatalog, explicit: string, inherited = '') {
  const resolved = resolveCatalogModel(catalog, explicit || inherited)
  if (explicit && resolved.unavailable) throw new UnavailableSessionModelError(resolved.needsCredential)
  return resolved
}
