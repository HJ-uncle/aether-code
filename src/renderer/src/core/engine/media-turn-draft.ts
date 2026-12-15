import {
  MEDIA_TURN_CONNECTION_CHANGED, MEDIA_TURN_FIELDS, MEDIA_TURN_INVALID, MEDIA_TURN_SLOTS, readMediaTurnOverrides,
  type MediaTurnField, type MediaTurnOverrides, type MediaTurnSlot
} from '@shared/media-turn-overrides-contract'
import { readMediaResolutionDraft } from '@shared/media-resolution'
import { DIRECT_MEDIA_OPERATIONS, readDirectMedia, type DirectMediaRequest } from '@shared/direct-media-contract'
import { directMediaSlotOf, isMediaConnectionRef, isImageModel } from '@shared/model-kind'
import { composerMediaSelectionOf, resolveExplicitMediaDelegate, type ComposerMediaSelections } from './image-delegate'
import { resolveCatalogModel } from './model-selection'
import type { EngineModel } from './models'

interface DraftSlot {
  connectionId: string
  values: Partial<Record<MediaTurnField, string>>
}
export type MediaTurnDraft = Partial<Record<MediaTurnSlot, DraftSlot>>
export type MediaTurnModels = Partial<Record<MediaTurnSlot, EngineModel>>

export const mediaTurnFieldLimit = (field: MediaTurnField): number => field === 'voiceId' ? 128 : 64
export const MEDIA_TURN_DELEGATES = { image: 'image', video: 'video', 'audio-tts': 'audioTts', 'audio-music': 'audioMusic' } as const

export function persistedMediaTurnDraft(value: unknown): MediaTurnDraft | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const result: MediaTurnDraft = {}
  for (const slot of MEDIA_TURN_SLOTS) {
    const item: unknown = (value as Record<string, unknown>)[slot]
    if (!item || typeof item !== 'object' || !('connectionId' in item) || !isMediaConnectionRef(item.connectionId) ||
      !('values' in item) || !item.values || typeof item.values !== 'object' || Array.isArray(item.values)) continue
    const values: DraftSlot['values'] = {}
    for (const field of MEDIA_TURN_FIELDS[slot]) {
      const fieldValue: unknown = (item.values as Record<string, unknown>)[field]
      if (typeof fieldValue === 'string' && fieldValue.trim() && fieldValue.length <= mediaTurnFieldLimit(field)) values[field] = fieldValue
    }
    if (Object.keys(values).length) result[slot] = { connectionId: item.connectionId, values }
  }
  return Object.keys(result).length ? result : undefined
}

export function editMediaTurnDraft(
  draft: MediaTurnDraft | undefined, slot: MediaTurnSlot, connectionId: string, field: MediaTurnField, value: string
): MediaTurnDraft | undefined {
  if (!(MEDIA_TURN_FIELDS[slot] as readonly MediaTurnField[]).includes(field) ||
    !isMediaConnectionRef(connectionId) || value.length > mediaTurnFieldLimit(field)) return draft
  const prior = draft?.[slot]
  if (prior?.connectionId === connectionId && (prior.values[field] ?? '') === value) return draft
  const values = prior?.connectionId === connectionId ? { ...prior.values } : {}
  if (value.trim()) values[field] = value
  else delete values[field]
  const next = { ...draft }
  if (Object.keys(values).length) next[slot] = { connectionId, values }
  else delete next[slot]
  return Object.keys(next).length ? next : undefined
}

export function retainMediaTurnSlot(
  draft: MediaTurnDraft | undefined, slot: MediaTurnSlot, connectionId?: string
): MediaTurnDraft | undefined {
  if (!draft?.[slot] || draft[slot].connectionId === connectionId) return draft
  const next = { ...draft }
  delete next[slot]
  return Object.keys(next).length ? next : undefined
}

export function restoreMediaTurnDelegates(
  delegates: ComposerMediaSelections | undefined, draft: Partial<Record<MediaTurnSlot, { connectionId: string }>> | undefined
): ComposerMediaSelections | undefined {
  let selections = delegates
  for (const slot of ['video', 'audio-tts', 'audio-music'] as const) {
    const connectionId = draft?.[MEDIA_TURN_DELEGATES[slot]]?.connectionId
    if (connectionId && !selections?.[slot]) selections = { ...selections, [slot]: { kind: 'explicit', connectionId } }
  }
  return selections
}

export function retainMediaTurnPrimary(draft: MediaTurnDraft | undefined, model: EngineModel | undefined, explicitImage?: string): MediaTurnDraft | undefined {
  const directSlot = model && model.isEnabled !== false ? directMediaSlotOf(model) : null
  if (model && directSlot) {
    const retained = retainMediaTurnSlot(draft, directSlot, model.id)
    if (!retained?.[directSlot]) return undefined
    return Object.keys(retained).length === 1 ? retained : { [directSlot]: retained[directSlot] }
  }
  if (model && isImageModel(model)) {
    if (explicitImage !== model.id || draft?.image?.connectionId !== model.id) return undefined
    return Object.keys(draft).length === 1 ? draft : { image: draft.image }
  }
  if ((model?.resolvedCapabilities?.toolCalling ?? model?.capabilities?.toolCalling) === false) return undefined
  return retainMediaTurnSlot(draft, 'image')
}

export function retainMediaTurnDelegates(draft: MediaTurnDraft | undefined, delegates: ComposerMediaSelections | undefined): MediaTurnDraft | undefined {
  for (const slot of ['image', 'video', 'audio-tts', 'audio-music'] as const) {
    const selection = composerMediaSelectionOf(delegates, slot)
    draft = retainMediaTurnSlot(draft, MEDIA_TURN_DELEGATES[slot], selection.kind === 'explicit' ? selection.connectionId : undefined)
  }
  return draft
}

export function mediaTurnOverridesFromDraft(draft: MediaTurnDraft | undefined): MediaTurnOverrides | undefined {
  if (!draft) return undefined
  const overrides: Record<string, unknown> = { version: 1 }
  for (const slot of MEDIA_TURN_SLOTS) {
    const item = draft[slot]
    if (!item) continue
    const raw = { ...item.values }
    if (slot === 'image' || slot === 'video') {
      const dimension = slot === 'image' ? 'size' : 'resolution'
      const checked = readMediaResolutionDraft(raw.aspectRatio ?? '', raw[dimension] ?? '')
      if (checked.problem) throw new Error(checked.problem.message)
      raw.aspectRatio = checked.aspectRatio
      raw[dimension] = checked.resolution
    }
    const fields = MEDIA_TURN_FIELDS[slot].flatMap(field => {
      const value = raw[field]?.trim()
      if (!value) return []
      if (field === 'speed' && !/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error('语速须为 0.1 到 4 之间的倍率，最多两位小数。')
      return [[field, field === 'speed' ? Number(value) : value]]
    })
    overrides[slot] = { connectionId: item.connectionId, ...Object.fromEntries(fields) }
  }
  return readMediaTurnOverrides(overrides)
}

export function mediaTurnDraftFromDirectMedia(request: DirectMediaRequest | undefined): MediaTurnDraft | undefined {
  if (!request) return undefined
  const values = Object.fromEntries(Object.entries(request.params).map(([field, value]) => [field, String(value)]))
  return Object.keys(values).length ? { [request.slot]: { connectionId: request.connectionId, values } } : undefined
}

export function mediaTurnDraftForHistory(
  direct: DirectMediaRequest | null | undefined,
  overrides: MediaTurnOverrides | null | undefined,
  previous?: MediaTurnDraft
): MediaTurnDraft | undefined {
  if (direct) return mediaTurnDraftFromDirectMedia(direct)
  if (overrides !== undefined) return mediaTurnDraftFromOverrides(overrides ?? undefined)
  return previous
}

export function mediaTurnDraftFromOverrides(request: MediaTurnOverrides | undefined): MediaTurnDraft | undefined {
  if (!request) return undefined
  const draft: MediaTurnDraft = {}
  for (const slot of MEDIA_TURN_SLOTS) {
    const item = request[slot]
    if (!item) continue
    const values = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'connectionId').map(([key, value]) => [key, String(value)]))
    draft[slot] = { connectionId: item.connectionId, values }
  }
  return Object.keys(draft).length ? draft : undefined
}

/** Direct media has no delegated route; project only this primary model's slot into the frozen request. */
export function directMediaFromDraft(draft: MediaTurnDraft | undefined, request: DirectMediaRequest): DirectMediaRequest {
  const slotDraft = draft?.[request.slot]
  const draftForSlot = slotDraft?.connectionId === request.connectionId ? { [request.slot]: slotDraft } : undefined
  const overrides = mediaTurnOverridesFromDraft(draftForSlot)
  const { connectionId: _, ...params } = overrides?.[request.slot] ?? { connectionId: request.connectionId }
  return readDirectMedia({ ...request, params })
}

export function selectedMediaTurnModels(
  catalog: { models: readonly EngineModel[]; loaded: boolean },
  primaryChoice: string, explicitImage: string | undefined, delegates: ComposerMediaSelections | undefined
): MediaTurnModels {
  const primary = resolveCatalogModel(catalog, primaryChoice).model
  const directSlot = primary && primary.isEnabled !== false ? directMediaSlotOf(primary) : null
  if (primary && directSlot) return { [directSlot]: primary }
  if (primary && isImageModel(primary)) {
    return explicitImage === primary.id && primary.modelKind === 'image' && primary.isEnabled !== false &&
      primary.credentialStatus !== 'unavailable' ? { image: primary } : {}
  }
  if (primaryChoice && (!primary || primary.isEnabled === false) ||
    (primary?.resolvedCapabilities?.toolCalling ?? primary?.capabilities?.toolCalling) === false) return {}
  const result: MediaTurnModels = {}
  for (const slot of ['image', 'video', 'audio-tts', 'audio-music'] as const) {
    const selection = composerMediaSelectionOf(delegates, slot)
    if (selection.kind !== 'explicit') continue
    const { model } = resolveExplicitMediaDelegate(slot, selection.connectionId, catalog)
    if (model) result[MEDIA_TURN_DELEGATES[slot]] = model
  }
  return result
}

export function mediaTurnDraftIssue(draft: MediaTurnDraft | undefined, models: MediaTurnModels, directMedia = false): string {
  const direct = directMedia ? Object.entries(models).find(([, model]) => directMediaSlotOf(model)) as [MediaTurnSlot, EngineModel] | undefined : undefined
  if (draft && MEDIA_TURN_SLOTS.some(slot => draft[slot] && draft[slot].connectionId !== models[slot]?.id)) return MEDIA_TURN_CONNECTION_CHANGED
  try {
    if (direct) {
      const model = direct[1]
      const slot = directMediaSlotOf(model)
      if (!slot || model.isEnabled === false) return MEDIA_TURN_CONNECTION_CHANGED
      const request = directMediaFromDraft(draft, {
        version: 1, slot, connectionId: model.id, operation: DIRECT_MEDIA_OPERATIONS[slot], params: {}
      })
      const mediaConfig = model.mediaConfig && 'operation' in model.mediaConfig ? {
        operation: model.mediaConfig.operation,
        ...('voiceId' in model.mediaConfig ? { voiceId: model.mediaConfig.voiceId } : {}),
        ...('speed' in model.mediaConfig ? { speed: model.mediaConfig.speed } : {})
      } : undefined
      readDirectMedia(request, { model: model.id, mediaConfig })
    } else mediaTurnOverridesFromDraft(draft)
    return ''
  } catch (error) { return error instanceof Error ? error.message : MEDIA_TURN_INVALID }
}
