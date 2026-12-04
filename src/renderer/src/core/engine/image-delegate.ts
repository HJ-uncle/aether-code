import type { AppSettings } from '../../../../shared/ipc'
import { isImageModel } from '../../../../shared/model-kind'
import type { EngineModel } from './models'

/** A model choice is a connection in one engine/account, never an upstream name. */
export function imageDelegateRef(
  settings: Pick<AppSettings, 'imageDelegates'>,
  source: string
): string | undefined {
  const value =
    settings.imageDelegates && Object.hasOwn(settings.imageDelegates, source)
      ? settings.imageDelegates[source]
      : undefined
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function canDelegateImages(
  model: Pick<EngineModel, 'modelKind' | 'isEnabled' | 'credentialStatus'>
): boolean {
  return (
    model.modelKind === 'image' &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

type ImagePreference = Pick<AppSettings, 'imageDelegates'>
type ImageCandidate = Pick<
  EngineModel,
  'id' | 'modelId' | 'provider' | 'createdAt' | 'modelKind' | 'isEnabled' | 'credentialStatus'
>

function compareKey(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1
}
function byAddition(a: ImageCandidate, b: ImageCandidate): number {
  const time = (m: ImageCandidate): number =>
    Number.isFinite(m.createdAt) ? m.createdAt : Infinity
  // A new import or a rename must not steal the default. Catalog order differs by store and after a bulk import.
  return (
    time(a) - time(b) ||
    compareKey(a.modelId, b.modelId) ||
    compareKey(a.provider, b.provider) ||
    compareKey(a.id, b.id)
  )
}

/** Every configured image group has one default. Only an explicit user choice is written to settings. */
export function resolveDefaultImageModel<T extends ImageCandidate>(
  settings: ImagePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  const preferred = imageDelegateRef(settings, source)
  let first: T | undefined, preferredUnavailable: T | undefined, firstUsable: T | undefined
  for (const model of models) {
    if (!isImageModel(model)) continue
    if (canDelegateImages(model)) {
      if (model.id === preferred) return model
      if (!firstUsable || byAddition(model, firstUsable) < 0) firstUsable = model
    } else if (model.id === preferred) preferredUnavailable = model
    if (!first || byAddition(model, first) < 0) first = model
  }
  return firstUsable ?? preferredUnavailable ?? first
}

/** When all entries are disabled settings still has a default, but chat and canvas must never call it. */
export function resolveImageDelegate<T extends ImageCandidate>(
  settings: ImagePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  const model = resolveDefaultImageModel(settings, source, models)
  return model && canDelegateImages(model) ? model : undefined
}
