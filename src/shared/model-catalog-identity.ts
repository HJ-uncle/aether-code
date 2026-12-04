import { isImageModel, type ModelIdentity } from './model-kind'

export interface CatalogConnection extends ModelIdentity { id: string; provider: string }

const ordinaryChat = (model: CatalogConnection): boolean => !model.provider.startsWith('gateway:') && !isImageModel(model)

/** Only an unambiguous ordinary chat model still uses its upstream name as a selection value. */
export function selectionValue(model: CatalogConnection, catalog: readonly CatalogConnection[] = []): string {
  if (!ordinaryChat(model)) return model.id
  const shared = catalog.some(other => other.id !== model.id && (other.modelId === model.modelId || other.id === model.modelId))
  return shared ? model.id : model.modelId
}

/** A bare legacy name can identify one ordinary chat connection. Image connections require their saved ID. */
export function matchCatalogConnection<T extends CatalogConnection>(models: readonly T[], reference: string): { model?: T; needsSelection: boolean } {
  if (!reference) return { needsSelection: false }
  const exact = models.filter(item => item.id === reference)
  if (exact.length) return exact.length === 1 ? { model: exact[0], needsSelection: false } : { needsSelection: true }
  const named = models.filter(item => item.modelId === reference)
  const ordinary = named.filter(ordinaryChat)
  if (ordinary.length === 1) return { model: ordinary[0], needsSelection: false }
  // Older gateway text runs can use the upstream name when it identifies exactly one connection.
  if (named.length === 1 && !isImageModel(named[0])) return { model: named[0], needsSelection: false }
  return { needsSelection: named.length > 0 }
}
