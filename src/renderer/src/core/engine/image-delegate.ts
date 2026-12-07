import type { AppSettings } from '../../../../shared/ipc'
import {
  isAudioMusicModel,
  isAudioTranscriptionModel,
  isAudioTtsModel,
  isImageModel,
  isVideoModel
} from '../../../../shared/model-kind'
import type { EngineModel } from './models'

export type MediaDelegateSlot = 'image' | 'video' | 'audio-tts' | 'audio-transcription' | 'audio-music'
export type MediaDelegateSettingsKey =
  | 'imageDelegates'
  | 'videoDelegates'
  | 'audioTtsDelegates'
  | 'audioTranscriptionDelegates'
  | 'audioMusicDelegates'

export const MEDIA_DELEGATE_SETTINGS_KEY: Record<MediaDelegateSlot, MediaDelegateSettingsKey> = {
  image: 'imageDelegates',
  video: 'videoDelegates',
  'audio-tts': 'audioTtsDelegates',
  'audio-transcription': 'audioTranscriptionDelegates',
  'audio-music': 'audioMusicDelegates'
}

function scopedDelegateRef(map: Record<string, string> | undefined, source: string): string | undefined {
  const value = map && Object.hasOwn(map, source) ? map[source] : undefined
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** A model choice is a connection in one engine/account, never an upstream name. */
export function imageDelegateRef(
  settings: Pick<AppSettings, 'imageDelegates'>,
  source: string
): string | undefined {
  return scopedDelegateRef(settings.imageDelegates, source)
}

export function mediaDelegateRef(
  slot: MediaDelegateSlot,
  settings: Partial<Pick<AppSettings, MediaDelegateSettingsKey>>,
  source: string
): string | undefined {
  return scopedDelegateRef(settings[MEDIA_DELEGATE_SETTINGS_KEY[slot]], source)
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

export function canDelegateVideo(
  model: Pick<EngineModel, 'modelKind' | 'isEnabled' | 'credentialStatus'>
): boolean {
  return (
    model.modelKind === 'video' &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateAudioTts(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string }
): boolean {
  return (
    model.modelKind === 'audio' &&
    isAudioTtsModel(model) &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateAudioTranscription(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string }
): boolean {
  return (
    model.modelKind === 'audio' &&
    isAudioTranscriptionModel(model) &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateAudioMusic(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string }
): boolean {
  return (
    model.modelKind === 'audio' &&
    isAudioMusicModel(model) &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function mediaDelegateSlotOf(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig'> & { provider?: string }
): MediaDelegateSlot | null {
  if (isImageModel(model)) return 'image'
  if (isVideoModel(model)) return 'video'
  if (isAudioTranscriptionModel(model)) return 'audio-transcription'
  if (isAudioMusicModel(model)) return 'audio-music'
  if (isAudioTtsModel(model)) return 'audio-tts'
  return null
}

export function canDelegateMediaSlot(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string },
  slot: MediaDelegateSlot
): boolean {
  if (slot === 'image') return canDelegateImages(model)
  if (slot === 'video') return canDelegateVideo(model)
  if (slot === 'audio-tts') return canDelegateAudioTts(model)
  if (slot === 'audio-music') return canDelegateAudioMusic(model)
  return canDelegateAudioTranscription(model)
}

function matchesMediaSlot(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig'> & { provider?: string },
  slot: MediaDelegateSlot
): boolean {
  if (slot === 'image') return isImageModel(model)
  if (slot === 'video') return isVideoModel(model)
  if (slot === 'audio-tts') return isAudioTtsModel(model)
  if (slot === 'audio-music') return isAudioMusicModel(model)
  return isAudioTranscriptionModel(model)
}

type ImagePreference = Pick<AppSettings, 'imageDelegates'>
type MediaDelegatePreference = Partial<Pick<AppSettings, MediaDelegateSettingsKey>>
type MediaCandidate = Pick<
  EngineModel,
  'id' | 'modelId' | 'provider' | 'createdAt' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'
>

function compareKey(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1
}
function byAddition(a: MediaCandidate, b: MediaCandidate): number {
  const time = (m: MediaCandidate): number =>
    Number.isFinite(m.createdAt) ? m.createdAt : Infinity
  // A new import or a rename must not steal the default. Catalog order differs by store and after a bulk import.
  return (
    time(a) - time(b) ||
    compareKey(a.modelId, b.modelId) ||
    compareKey(a.provider, b.provider) ||
    compareKey(a.id, b.id)
  )
}

/** Every configured media role has one default. Only an explicit user choice is written to settings. */
export function resolveDefaultMediaModel<T extends MediaCandidate>(
  slot: MediaDelegateSlot,
  settings: MediaDelegatePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  const preferred = mediaDelegateRef(slot, settings, source)
  let first: T | undefined, preferredUnavailable: T | undefined, firstUsable: T | undefined
  for (const model of models) {
    if (!matchesMediaSlot(model, slot)) continue
    if (canDelegateMediaSlot(model, slot)) {
      if (model.id === preferred) return model
      if (!firstUsable || byAddition(model, firstUsable) < 0) firstUsable = model
    } else if (model.id === preferred) preferredUnavailable = model
    if (!first || byAddition(model, first) < 0) first = model
  }
  return firstUsable ?? preferredUnavailable ?? first
}

/** When all entries are disabled settings still has a default, but callers must never invoke it. */
export function resolveMediaDelegate<T extends MediaCandidate>(
  slot: MediaDelegateSlot,
  settings: MediaDelegatePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  const model = resolveDefaultMediaModel(slot, settings, source, models)
  return model && canDelegateMediaSlot(model, slot) ? model : undefined
}

/** Every configured image group has one default. Only an explicit user choice is written to settings. */
export function resolveDefaultImageModel<T extends MediaCandidate>(
  settings: ImagePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('image', settings, source, models)
}

/** When all entries are disabled settings still has a default, but chat and canvas must never call it. */
export function resolveImageDelegate<T extends MediaCandidate>(
  settings: ImagePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('image', settings, source, models)
}

export function resolveDefaultVideoModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'videoDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('video', settings, source, models)
}

export function resolveVideoDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'videoDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('video', settings, source, models)
}

export function resolveDefaultAudioTtsModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTtsDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('audio-tts', settings, source, models)
}

export function resolveAudioTtsDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTtsDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('audio-tts', settings, source, models)
}

export function resolveDefaultAudioTranscriptionModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTranscriptionDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('audio-transcription', settings, source, models)
}

export function resolveAudioTranscriptionDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTranscriptionDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('audio-transcription', settings, source, models)
}

export function resolveDefaultAudioMusicModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioMusicDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('audio-music', settings, source, models)
}

export function resolveAudioMusicDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioMusicDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('audio-music', settings, source, models)
}
