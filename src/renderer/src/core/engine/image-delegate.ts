import type { AppSettings } from '../../../../shared/ipc'
import {
  isAudioMusicModel,
  isAudioTranscriptionModel,
  isAudioTtsModel,
  isImageModel,
  isVideoModel,
  type ImageEngineFeature
} from '../../../../shared/model-kind'
import type { EngineModel } from './models'

export type MediaDelegateSlot = 'image' | 'video' | 'audio-tts' | 'audio-transcription' | 'audio-music'
export type ComposerMediaDelegateSlot = 'image' | 'video' | 'audio-tts' | 'audio-music'
export const COMPOSER_MEDIA_DELEGATE_SLOTS: readonly ComposerMediaDelegateSlot[] = ['image', 'video', 'audio-tts', 'audio-music']

export type ComposerMediaSlotSelection =
  | { kind: 'default' }
  | { kind: 'explicit'; connectionId: string }
  | { kind: 'off' }

export type ComposerMediaSelections = Partial<Record<ComposerMediaDelegateSlot, ComposerMediaSlotSelection>>

export const COMPOSER_MEDIA_SLOT_LABELS: Record<ComposerMediaDelegateSlot, string> = {
  image: '图像',
  video: '视频',
  'audio-tts': '配音',
  'audio-music': '音乐'
}

export const MEDIA_DELEGATE_ENGINE_FEATURE: Record<MediaDelegateSlot, ImageEngineFeature> = {
  image: 'delegatedImageGeneration',
  video: 'delegatedVideoGeneration',
  'audio-tts': 'delegatedAudioGeneration',
  'audio-transcription': 'delegatedAudioTranscription',
  'audio-music': 'delegatedAudioMusicGeneration'
}

export type MediaDelegateFailureReason =
  | 'loading'
  | 'missing'
  | 'disabled'
  | 'credential'
  | 'wrong-slot'
  | 'tool-calling-unsupported'
  | 'engine-unsupported'

export function mediaDelegateErrorMessage(slot: ComposerMediaDelegateSlot, reason: MediaDelegateFailureReason): string {
  const label = COMPOSER_MEDIA_SLOT_LABELS[slot]
  switch (reason) {
    case 'loading':
      return `模型列表尚未就绪，暂时无法确认当前${label}模型连接，请稍后重试。草稿已保留。`
    case 'missing':
      return `当前会话选择的${label}模型已不可用。请在「管理模型 → 当前会话 · 对话委派」中重新选择，或切回「跟随设置默认」/「本轮不使用」。草稿已保留。`
    case 'disabled':
      return `当前会话选择的${label}模型已停用。请在模型设置中启用，或在输入栏模型菜单中切换其他连接。草稿已保留。`
    case 'credential':
      return `当前会话选择的${label}模型密钥需要更新。请在模型设置中修复，或在输入栏模型菜单中切换其他连接。草稿已保留。`
    case 'wrong-slot':
      return `当前会话选择的连接已不再属于${label}模型。请在「管理模型 → 当前会话 · 对话委派」中重新选择，或切回「跟随设置默认」。草稿已保留。`
    case 'tool-calling-unsupported':
      return `当前对话模型不支持工具调用，无法使用本会话指定的${label}模型。请切换支持工具调用的对话模型，或在「管理模型 → 当前会话 · 对话委派」中改回「跟随设置默认」/「本轮不使用」。草稿已保留。`
    case 'engine-unsupported':
      return `当前引擎不支持在对话中调用${label}生成工具。请更新配套引擎，或在「管理模型 → 当前会话 · 对话委派」中改回「跟随设置默认」/「本轮不使用」。草稿已保留。`
  }
}

export class UnavailableMediaDelegateError extends Error {
  readonly slot: ComposerMediaDelegateSlot
  readonly reason: MediaDelegateFailureReason
  constructor(slot: ComposerMediaDelegateSlot, reason: MediaDelegateFailureReason, message?: string) {
    super(message ?? mediaDelegateErrorMessage(slot, reason))
    this.slot = slot
    this.reason = reason
  }
}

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

export function isComposerMediaDelegateSlot(slot: MediaDelegateSlot | null): slot is ComposerMediaDelegateSlot {
  return slot === 'image' || slot === 'video' || slot === 'audio-tts' || slot === 'audio-music'
}

export function composerMediaSelectionOf(
  selections: ComposerMediaSelections | undefined,
  slot: ComposerMediaDelegateSlot
): ComposerMediaSlotSelection {
  const entry = selections?.[slot]
  if (!entry) return { kind: 'default' }
  if (entry.kind === 'off') return { kind: 'off' }
  if (entry.kind === 'explicit' && entry.connectionId.trim()) {
    return { kind: 'explicit', connectionId: entry.connectionId.trim() }
  }
  return { kind: 'default' }
}

export interface ExplicitMediaDelegateLookup<T extends MediaCandidate> {
  model?: T
  matched?: T
  reason?: Exclude<MediaDelegateFailureReason, 'tool-calling-unsupported' | 'engine-unsupported'>
}

/** Explicit session media overrides must match the exact connection ID without silently switching to another connection. */
export function resolveExplicitMediaDelegate<T extends MediaCandidate>(
  slot: ComposerMediaDelegateSlot,
  connectionId: string,
  catalog: { models: readonly T[]; loaded: boolean }
): ExplicitMediaDelegateLookup<T> {
  const trimmed = connectionId.trim()
  if (!trimmed) return { reason: 'missing' }
  const matched = catalog.models.find(model => model.id === trimmed)
  if (!matched) return { reason: catalog.loaded ? 'missing' : 'loading' }
  if (!matchesMediaSlot(matched, slot)) return { matched, reason: 'wrong-slot' }
  if (matched.credentialStatus === 'unavailable') return { matched, reason: 'credential' }
  if (matched.isEnabled === false) return { matched, reason: 'disabled' }
  return { model: matched, matched }
}

export type ComposerMediaCandidateResult<T extends MediaCandidate> =
  | { mode: 'explicit'; model: T }
  | { mode: 'default'; model?: T }
  | { mode: 'off' | 'omitted' }

export function resolveComposerMediaCandidate<T extends MediaCandidate>(params: {
  slot: ComposerMediaDelegateSlot
  selection: ComposerMediaSlotSelection
  settings: MediaDelegatePreference
  source: string
  catalog: { models: readonly T[]; loaded: boolean }
  isImageMainModel: boolean
  isDirectMediaMainModel?: boolean
  canCallTools: boolean | undefined
}): ComposerMediaCandidateResult<T> {
  const { slot, selection, settings, source, catalog, isImageMainModel, isDirectMediaMainModel, canCallTools } = params
  if (isImageMainModel || isDirectMediaMainModel) return { mode: 'omitted' }
  if (selection.kind === 'off') return { mode: 'off' }
  if (selection.kind === 'explicit') {
    if (canCallTools === false) throw new UnavailableMediaDelegateError(slot, 'tool-calling-unsupported')
    const lookup = resolveExplicitMediaDelegate(slot, selection.connectionId, catalog)
    if (!lookup.model) throw new UnavailableMediaDelegateError(slot, lookup.reason ?? 'missing')
    return { mode: 'explicit', model: lookup.model }
  }
  if (canCallTools === false) return { mode: 'omitted' }
  return { mode: 'default', model: resolveMediaDelegate(slot, settings, source, catalog.models) }
}

export function composerMediaScopeKey(
  epoch: number,
  source: string,
  sessionId: string | null | undefined,
  canonicalWorkspaceKey: string
): string {
  return JSON.stringify([epoch, source, sessionId || 'home', canonicalWorkspaceKey])
}

