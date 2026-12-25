import type {
  CreateModelInput,
  EngineModel,
  ModelCapabilities,
  ModelReasoningEffort,
  CapabilityOverridePatch,
  ModelApiFormat,
  UpdateModelInput
} from './models'
import {
  isDisableReasoningEffort,
  normalizeReasoningEffort,
  parseReasoningEffortListInput,
  SUPPORTED_REASONING_EFFORTS_MAX_ITEMS,
} from '../../../../shared/reasoning-effort'
import {
  isChatModel,
  isImageModel,
  modelKindOf,
  VIDEO_ENDPOINT_BY_OPERATION,
  type AudioMediaConfig,
  type AudioProtocol,
  type ImageMediaConfig,
  type MediaModelConfig,
  type ModelKind,
  type VideoMediaConfig,
  type VideoOperation,
  type VideoProtocol
} from '../../../../shared/model-kind'
import { imageHeaderLimit, requestHeaderName, requestHeaderValue } from './model-request-headers'
import { readMediaResolutionDraft, type MediaResolutionDraft } from './media-resolution-contract'

export interface ModelHeaderDraft { id: number; name: string; value: string; saved?: true }

const FORBIDDEN_EXTRA_PARAM_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'api_key',
  'apikey',
  'xi-api-key',
  'image_url',
  'first_frame_url',
  'last_frame_url',
  'file'
])

export function parseMediaExtraParams(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('自定义额外参数须为合法的 JSON 对象（例如 {"cfg_scale": 0.7}）。')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('自定义额外参数必须是 JSON 对象（以 { } 包裹）。')
  }
  const obj = parsed as Record<string, unknown>
  const entries = Object.entries(obj)
  if (!entries.length) return undefined
  if (entries.length > 32) {
    throw new Error('自定义额外参数字段数量不能超过 32 个。')
  }
  for (const [key] of entries) {
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/u.test(key)) {
      throw new Error('自定义额外参数包含无效键名。')
    }
    if (FORBIDDEN_EXTRA_PARAM_KEYS.has(key.toLowerCase())) {
      throw new Error(`自定义额外参数不允许覆盖保留字段：${key}`)
    }
  }
  if (new TextEncoder().encode(JSON.stringify(obj)).byteLength > 16 * 1024) {
    throw new Error('自定义额外参数体积不能超过 16 KiB。')
  }
  return obj
}

const FORBIDDEN_CHAT_EXTRA_PARAM_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'api_key',
  'apikey',
  'x-api-key',
  'xi-api-key',
  'model',
  'messages',
  'input',
  'stream',
  'tools',
  'system',
  'instructions'
])

export function parseChatExtraParams(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('附加请求参数须为合法的 JSON 对象（例如 {"top_p": 0.9}）。')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('附加请求参数必须是 JSON 对象（以 { } 包裹）。')
  }
  const obj = parsed as Record<string, unknown>
  const entries = Object.entries(obj)
  if (!entries.length) return null
  if (entries.length > 32) {
    throw new Error('附加请求参数字段数量不能超过 32 个。')
  }
  for (const [key] of entries) {
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/u.test(key)) {
      throw new Error('附加请求参数包含无效键名。')
    }
    if (FORBIDDEN_CHAT_EXTRA_PARAM_KEYS.has(key.toLowerCase())) {
      throw new Error(`附加请求参数不允许覆盖保留字段：${key}`)
    }
  }
  if (new TextEncoder().encode(JSON.stringify(obj)).byteLength > 16 * 1024) {
    throw new Error('附加请求参数体积不能超过 16 KiB。')
  }
  return obj
}

export function parseMaxOutputTokens(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const message = '单次最大输出须为正整数 token 数（如 8192、64000、128000）'
  if (!/^\d+$/.test(trimmed)) throw new Error(message)
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0 || value > 10_000_000) throw new Error(message)
  return value
}

export function parseDefaultTemperature(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const message = '默认温度须为 0 至 2 之间的数字（如 0、0.3、0.7、1）'
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) throw new Error(message)
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0 || value > 2) throw new Error(message)
  return value
}

export function formatMediaExtraParams(extra?: Record<string, unknown>): string {
  if (!extra || !Object.keys(extra).length) return ''
  return JSON.stringify(extra, null, 2)
}

export interface ModelFormState {
  /** An untouched category follows the supplied model ID; explicit choices also work for custom aliases. */
  modelKind?: ModelKind
  /** null: Images API; an empty string keeps an incomplete Responses selection editable. */
  imageHostModel: string | null
  provider: string
  displayName: string
  modelId: string
  baseUrl: string
  apiFormat: ModelApiFormat
  apiKey: string
  headersOnly: boolean
  requestHeaders: ModelHeaderDraft[]
  vision: boolean | null
  thinking: boolean | null
  toolCalling: boolean | null
  /** 上下文窗口（K，1K = 1000 token）文本框原样内容，空串表示不覆盖 */
  contextWindow: string
  /** 单次最大输出（token 整数），空串表示不覆盖 */
  maxOutputTokens: string
  /** 默认温度（0–2），空串表示跟随模型默认 */
  defaultTemperature: string
  /** 默认思考强度，空串表示自动；支持预设与自定义档位标识 */
  defaultReasoningEffort: ModelReasoningEffort | ''
  /** 可选思考档位列表文本（逗号或空格分隔，如 minimal, low, medium, high, xhigh），空串表示默认 */
  supportedReasoningEfforts: string
  /** 选择 ultra 时实际发送的推理档位（空串表示按降级链自动回落） */
  ultraReasoningEffort: ModelReasoningEffort | ''
  /** 对话模型附加请求参数 JSON 文本（留空不传） */
  chatExtraParams: string
  // Video mediaConfig fields (all free-form & optional; empty string / null = omit)
  videoProtocol: VideoProtocol
  videoOperation: VideoOperation
  videoDuration: string
  videoAspectRatio: string
  videoResolution: string
  videoGenerateAudio: boolean | null
  videoSeed: string
  // Audio mediaConfig fields (free-form & optional)
  audioProtocol: AudioProtocol
  audioVoiceId: string
  audioOutputFormat: string
  audioLanguageCode: string
  audioSpeed: string
  audioResponseFormat: string
  audioTimestamps: boolean | null
  audioDuration: string
  audioSeed: string
  // Image optional defaults (free-form & optional)
  imageAspectRatio: string
  imageSize: string
  imageQuality: string
  imageSeed: string
  /** 图像 / 视频 / 音频通用的自定义额外参数 JSON 文本（留空不传） */
  mediaExtraParams: string
}

/** The list is already tenant-scoped. Provider/model ID, not display name or
 * endpoint, identifies a record; retain the database's case-sensitive semantics. */
export function findModelConflict(
  models: readonly EngineModel[],
  identity: Pick<ModelFormState, 'provider' | 'modelId'>,
  excludeId?: string
): EngineModel | undefined {
  const modelId = identity.modelId.trim()
  if (!modelId) return undefined
  return models.find(model => model.id !== excludeId && model.provider === identity.provider && model.modelId === modelId)
}

const CHAT_CAPABILITY_SWITCHES = ['vision', 'thinking', 'toolCalling'] as const
type ChatCapabilitySwitch = (typeof CHAT_CAPABILITY_SWITCHES)[number]

export function canDiscoverCatalog(form: ModelFormState, saved?: EngineModel): boolean {
  if (!isChatModel(form) || form.apiFormat === 'google') return false
  // A saved connection follows the paired engine, including older engines without discovery.
  if (saved) return saved.supportsCatalogDiscovery === true
  // Mirror the engine's family precedence for unsaved drafts on shared gateways.
  const provider = form.provider.trim().toLowerCase()
  if (form.apiFormat === 'auto' && provider === 'ollama' && !/\/anthropic(\/|$)/i.test(form.baseUrl)) return false
  const id = form.modelId.trim()
  if (/deepseek/i.test(id)) return true
  if (/qwen|qwq|claude|gemini|kimi|minimax|glm|llama|mistral|(?:^|[/:])(?:gpt[-_]|o[1-9](?:[-_]|$))/i.test(id)) return false
  if (provider === 'deepseek') return true
  return /deepseek/i.test(form.baseUrl) && !['qwen', 'dashscope', 'google', 'gemini', 'minimax', 'glm', 'zhipu', 'moonshot', 'mistral'].includes(provider)
}

/** Don't turn legacy form defaults or a copied connection's inferred values into manual overrides. */
export function catalogFormDefaults(draft: ModelFormState, source: EngineModel | undefined, touched: ReadonlySet<keyof ModelFormState>): ModelFormState {
  const form = { ...draft }
  for (const key of CHAT_CAPABILITY_SWITCHES) {
    if (!touched.has(key)) form[key] = source?.capabilityOverrides?.[key] ?? null
  }
  if (!source && !touched.has('contextWindow')) form.contextWindow = ''
  return form
}

function choice(value: boolean | undefined): boolean | null {
  return typeof value === 'boolean' ? value : null
}

/** Effective switch state reported by the engine; undefined when no rule matched. */
export function reportedChatCapability(
  model: EngineModel | undefined,
  key: ChatCapabilitySwitch
): boolean | undefined {
  return model?.resolvedCapabilities?.[key] ?? model?.capabilities?.[key]
}

/** Keep the two-state switch aligned with manual override, engine state, or default-on. */
export function chatCapabilitySwitchValue(
  model: EngineModel | undefined,
  key: ChatCapabilitySwitch
): boolean {
  const override = choice(model?.capabilityOverrides?.[key])
  if (override !== null) return override
  const reported = reportedChatCapability(model, key)
  if (typeof reported === 'boolean') return reported
  return true
}

/** K values keep three decimal places so every valid token count remains editable. */
export function parseContextWindow(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const message = '上下文窗口须为正数，单位 K，最多三位小数（如 128 或 123.456）'
  if (!/^\d+(?:\.\d{1,3})?$/.test(trimmed)) throw new Error(message)
  const [whole, fraction = ''] = trimmed.split('.')
  const tokens = BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'))
  if (tokens <= 0n || tokens > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(message)
  return Number(tokens)
}

export function contextWindowText(value: number): string {
  const tokens = BigInt(value)
  const whole = tokens / 1000n
  const fraction = String(tokens % 1000n).padStart(3, '0').replace(/0+$/, '')
  return fraction ? String(whole) + '.' + fraction : String(whole)
}

/** Form choices describe manual overrides, never inferred/resolved defaults. */
export function initialModelForm(model?: EngineModel): ModelFormState {
  const videoCfg = model?.modelKind === 'video' ? (model.mediaConfig as VideoMediaConfig | null | undefined) : undefined
  const audioCfg = model?.modelKind === 'audio' ? (model.mediaConfig as AudioMediaConfig | null | undefined) : undefined
  const imageCfg = model?.modelKind === 'image' ? (model.mediaConfig as ImageMediaConfig | null | undefined) : undefined
  return {
    ...(model?.modelKind ? { modelKind: model.modelKind } : {}),
    imageHostModel: model?.imageHostModel ?? null,
    provider: model ? (model.provider ?? '') : 'openai',
    displayName: model?.displayName ?? '',
    modelId: model?.modelId ?? '',
    baseUrl: model ? (model.baseUrl ?? '') : 'https://api.openai.com/v1',
    apiFormat: model?.apiFormat ?? 'auto',
    apiKey: '',
    headersOnly: Boolean(model?.extraHeaderNames?.length && !model.apiKey),
    requestHeaders: model?.extraHeaderNames?.map((name, id) => ({ id, name, value: '', saved: true })) ?? [],
    vision: chatCapabilitySwitchValue(model, 'vision'),
    thinking: chatCapabilitySwitchValue(model, 'thinking'),
    toolCalling: chatCapabilitySwitchValue(model, 'toolCalling'),
    // The default applies only to new records; editing must preserve existing
    // overrides (including automatic inference) without silently replacing them.
    contextWindow: model
      ? model.capabilityOverrides?.contextWindow
        ? contextWindowText(model.capabilityOverrides.contextWindow)
        : ''
      : '256',
    maxOutputTokens: model?.capabilityOverrides?.maxOutputTokens ? String(model.capabilityOverrides.maxOutputTokens) : '',
    defaultTemperature: model?.capabilityOverrides?.defaultTemperature !== undefined ? String(model.capabilityOverrides.defaultTemperature) : '',
    defaultReasoningEffort: model?.capabilityOverrides?.defaultReasoningEffort ?? '',
    supportedReasoningEfforts: model?.capabilityOverrides?.supportedReasoningEfforts?.join(', ') ?? '',
    ultraReasoningEffort: model?.capabilityOverrides?.ultraReasoningEffort ?? '',
    chatExtraParams: formatMediaExtraParams(model?.capabilityOverrides?.extraParams),
    videoProtocol: videoCfg?.protocol ?? 'fal-queue',
    videoOperation: videoCfg?.operation ?? (model ? falPresetOperation(model.provider, model.modelId) : undefined) ?? 'image-to-video',
    videoDuration: videoCfg?.duration ?? '',
    videoAspectRatio: videoCfg?.aspectRatio ?? '',
    videoResolution: videoCfg?.resolution ?? '',
    videoGenerateAudio: choice(videoCfg?.generateAudio),
    videoSeed: videoCfg?.seed !== undefined ? String(videoCfg.seed) : '',
    audioProtocol:
      audioCfg?.protocol ??
      (model?.provider === 'fal'
        ? 'fal-queue'
        : model?.provider === 'openai'
          ? 'openai-audio-transcription'
          : 'elevenlabs-tts'),
    audioVoiceId: audioCfg?.voiceId ?? '',
    audioOutputFormat: audioCfg?.outputFormat ?? '',
    audioLanguageCode: audioCfg?.languageCode ?? '',
    audioSpeed: audioCfg?.speed !== undefined ? String(audioCfg.speed) : '',
    audioResponseFormat: audioCfg?.responseFormat ?? '',
    audioTimestamps: choice(audioCfg?.timestamps),
    audioDuration: audioCfg?.duration ?? '',
    audioSeed: audioCfg?.seed !== undefined ? String(audioCfg.seed) : '',
    imageAspectRatio: imageCfg?.aspectRatio ?? '',
    imageSize: imageCfg?.size ?? '',
    imageQuality: imageCfg?.quality ?? '',
    imageSeed: imageCfg?.seed !== undefined ? String(imageCfg.seed) : '',
    mediaExtraParams: formatMediaExtraParams(videoCfg?.extraParams ?? audioCfg?.extraParams ?? imageCfg?.extraParams)
  }
}

function parseOptionalSeed(raw: string, label: string): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const seed = Number(trimmed)
  if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647) {
    throw new Error(`${label}须为 0 至 2147483647 之间的整数。`)
  }
  return seed
}

function falPresetOperation(provider: string, modelId: string): VideoOperation | undefined {
  if (provider !== 'fal') return undefined
  const id = modelId.trim()
  return (Object.keys(VIDEO_ENDPOINT_BY_OPERATION) as VideoOperation[])
    .find(operation => VIDEO_ENDPOINT_BY_OPERATION[operation] === id)
}

export function videoEndpointProblem(form: ModelFormState): string | undefined {
  const presetOperation = falPresetOperation(form.provider, form.modelId)
  if (presetOperation && presetOperation !== form.videoOperation) {
    return `视频端点与所选任务不匹配。请使用 ${VIDEO_ENDPOINT_BY_OPERATION[form.videoOperation]}，或为该任务添加新模型。`
  }
  return undefined
}

export function mediaResolutionDraftFromForm(form: ModelFormState, model?: EngineModel): MediaResolutionDraft | undefined {
  const kind = modelKindOf(form)
  if (kind !== 'image' && kind !== 'video') return undefined
  const isImage = kind === 'image'
  const aspectRatio = isImage ? form.imageAspectRatio : form.videoAspectRatio
  const resolution = isImage ? form.imageSize : form.videoResolution
  const saved = model?.mediaConfig
  if (model && saved && modelKindOf(model) === kind) {
    const savedAspect = 'aspectRatio' in saved ? saved.aspectRatio : undefined
    const savedSize = isImage ? ('size' in saved ? saved.size : undefined) : ('resolution' in saved ? saved.resolution : undefined)
    // Leave legacy values alone when an edit does not change either field.
    if (aspectRatio === (savedAspect ?? '') && resolution === (savedSize ?? '')) return { aspectRatio, resolution }
  }
  return readMediaResolutionDraft(aspectRatio, resolution)
}

export function buildMediaConfigFromForm(form: ModelFormState, model?: EngineModel): MediaModelConfig | undefined {
  const kind = modelKindOf(form)
  if (kind === 'chat') return undefined
  const dimensions = mediaResolutionDraftFromForm(form, model)
  if (dimensions?.problem) throw new Error(dimensions.problem.message)
  const extraParams = parseMediaExtraParams(form.mediaExtraParams)
  if (kind === 'video') {
    const endpointProblem = videoEndpointProblem(form)
    if (endpointProblem) throw new Error(endpointProblem)
    const cfg: VideoMediaConfig = {
      protocol: form.videoProtocol,
      operation: form.videoOperation
    }
    if (form.videoDuration.trim()) cfg.duration = form.videoDuration.trim()
    if (dimensions?.aspectRatio) cfg.aspectRatio = dimensions.aspectRatio
    if (dimensions?.resolution) cfg.resolution = dimensions.resolution
    if (typeof form.videoGenerateAudio === 'boolean') cfg.generateAudio = form.videoGenerateAudio
    const seed = parseOptionalSeed(form.videoSeed, '视频随机种子')
    if (seed !== undefined) cfg.seed = seed
    if (extraParams) cfg.extraParams = extraParams
    return cfg
  }
  if (kind === 'audio') {
    if (form.audioProtocol === 'elevenlabs-tts') {
      const cfg: AudioMediaConfig = {
        protocol: 'elevenlabs-tts',
        operation: 'text-to-speech'
      }
      if (form.audioVoiceId.trim()) cfg.voiceId = form.audioVoiceId.trim()
      if (form.audioOutputFormat.trim()) cfg.outputFormat = form.audioOutputFormat.trim()
      if (form.audioLanguageCode.trim()) cfg.languageCode = form.audioLanguageCode.trim()
      if (form.audioSpeed.trim()) {
        const speed = Number(form.audioSpeed.trim())
        if (!Number.isFinite(speed) || speed < 0.1 || speed > 4) {
          throw new Error('语速须在 0.1 至 4.0 之间（如 1.0）。')
        }
        cfg.speed = Math.round(speed * 100) / 100
      }
      if (extraParams) cfg.extraParams = extraParams
      return cfg
    }
    if (form.audioProtocol === 'fal-queue') {
      const cfg: AudioMediaConfig = {
        protocol: 'fal-queue',
        operation: 'text-to-music'
      }
      if (form.audioDuration.trim()) cfg.duration = form.audioDuration.trim()
      if (form.audioOutputFormat.trim()) cfg.outputFormat = form.audioOutputFormat.trim()
      const seed = parseOptionalSeed(form.audioSeed, '音乐随机种子')
      if (seed !== undefined) cfg.seed = seed
      if (extraParams) cfg.extraParams = extraParams
      return cfg
    }
    const cfg: AudioMediaConfig = {
      protocol: 'openai-audio-transcription',
      operation: 'audio-transcription'
    }
    if (form.audioResponseFormat.trim()) cfg.responseFormat = form.audioResponseFormat.trim()
    if (typeof form.audioTimestamps === 'boolean') cfg.timestamps = form.audioTimestamps
    if (form.audioLanguageCode.trim()) cfg.languageCode = form.audioLanguageCode.trim()
    if (extraParams) cfg.extraParams = extraParams
    return cfg
  }
  // kind === 'image'
  const cfg: ImageMediaConfig = {}
  if (dimensions?.aspectRatio) cfg.aspectRatio = dimensions.aspectRatio
  if (dimensions?.resolution) cfg.size = dimensions.resolution
  if (form.imageQuality.trim()) cfg.quality = form.imageQuality.trim()
  const seed = parseOptionalSeed(form.imageSeed, '图像随机种子')
  if (seed !== undefined) cfg.seed = seed
  if (extraParams) cfg.extraParams = extraParams
  return Object.keys(cfg).length ? cfg : undefined
}

export function draftModelCredentials(form: ModelFormState, model?: EngineModel): Pick<UpdateModelInput, 'apiKey' | 'extraHeaders'> {
  const patch = new Map<string, string | null>()
  const names = new Set<string>()
  if (form.requestHeaders.length > imageHeaderLimit) throw new Error('最多配置 16 个自定义请求头。')
  const allowsHeaders = isChatModel(form) || (isImageModel(form) && form.imageHostModel === null)
  if (form.requestHeaders.length && !allowsHeaders) {
    throw new Error('请先移除自定义请求头，再切换出图方式或模型类型。')
  }
  const endpoint = (url: string): string => url.trim().replace(/\/+$/, '')
  const changed = model && endpoint(form.baseUrl) !== endpoint(model.baseUrl)
  for (const row of form.requestHeaders) {
    const name = requestHeaderName(row.name.trim())
    if (names.has(name)) throw new Error('请求头名称不能重复（不区分大小写）。')
    names.add(name)
    if (row.saved && row.value === '') {
      if (changed) throw new Error('接口地址已变更，请重新填写或移除原有请求头。')
    } else patch.set(name, requestHeaderValue(row.value))
  }
  for (const name of model?.extraHeaderNames ?? []) {
    if (!names.has(name)) patch.set(name, null)
  }
  if (names.size) {
    const url = new URL(form.baseUrl.trim())
    if (url.search || url.hash || url.username || url.password || !(url.protocol === 'https:' ||
      url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      throw new Error('自定义请求头需要不含凭据或查询参数的 HTTPS 地址，或本机回环 HTTP 地址。')
    }
  }
  const key = form.apiKey.trim()
  if (changed && model?.apiKey && (names.size || model.extraHeaderNames?.length) && !key && !form.headersOnly) {
    throw new Error('接口地址已变更，请重新填写 API Key，或改为仅使用自定义请求头。')
  }
  if (form.headersOnly && !names.size) throw new Error('仅使用自定义请求头时，至少要配置一个请求头。')
  if (!form.headersOnly && !key && (!model || model.credentialStatus === 'unavailable' || model.extraHeaderNames?.length && !model.apiKey)) {
    throw new Error('请填写 API Key')
  }
  if (!form.headersOnly && key && key.length < 16) throw new Error('API Key 至少 16 个字符')
  const apiKey = form.headersOnly ? (model && (model.apiKey || model.credentialStatus === 'unavailable') ? null : undefined) : key || undefined
  return { ...(apiKey !== undefined ? { apiKey } : {}), ...(patch.size ? { extraHeaders: Object.fromEntries(patch) } : {}) }
}

/** 新建模型时可传入复制来源：凭据沿用来源记录，无需用户重新输入。 */
export function newModelCredentials(form: ModelFormState, copyFrom?: EngineModel): Pick<CreateModelInput, 'apiKey' | 'extraHeaders'> {
  const { apiKey, extraHeaders } = draftModelCredentials(form, copyFrom)
  const values = Object.entries(extraHeaders ?? {}).flatMap(([name, value]) => value === null ? [] : [[name, value] as const])
  return { ...(apiKey ? { apiKey } : {}), ...(values.length ? { extraHeaders: Object.fromEntries(values) } : {}) }
}

export function parseDefaultReasoningEffort(text: string): ModelReasoningEffort | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const normalized = normalizeReasoningEffort(trimmed)
  if (!normalized) {
    throw new Error('默认思考强度须为 1–64 位字母、数字或 . _ : - 组成的标识')
  }
  return normalized
}

/** The ultra target must name a real effort; "ultra" itself and off switches are rejected like the engine does. */
export function parseUltraReasoningEffort(text: string): ModelReasoningEffort | null {
  const normalized = parseDefaultReasoningEffort(text)
  if (normalized === null) return null
  if (normalized === 'ultra' || isDisableReasoningEffort(normalized)) {
    throw new Error('ultra 对应的推理档位不能是 ultra、none 或 disabled')
  }
  return normalized
}

export function parseSupportedReasoningEfforts(text: string): string[] | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const { efforts, invalid, tooMany } = parseReasoningEffortListInput(trimmed)
  if (invalid.length > 0) {
    throw new Error(`可选思考档位包含无效项「${invalid[0]}」：须为 1–64 位字母、数字或 . _ : -，且不包含 none/disabled`)
  }
  if (tooMany) {
    throw new Error(`可选思考档位最多设置 ${SUPPORTED_REASONING_EFFORTS_MAX_ITEMS} 项`)
  }
  return efforts.length > 0 ? efforts : null
}

export function validateChatCapabilityForm(form: ModelFormState): void {
  parseContextWindow(form.contextWindow)
  parseMaxOutputTokens(form.maxOutputTokens)
  parseDefaultTemperature(form.defaultTemperature)
  parseDefaultReasoningEffort(form.defaultReasoningEffort)
  parseSupportedReasoningEfforts(form.supportedReasoningEfforts)
  parseUltraReasoningEffort(form.ultraReasoningEffort)
  parseChatExtraParams(form.chatExtraParams)
}

export function buildChatCapabilityPatch(model: EngineModel, form: ModelFormState): CapabilityOverridePatch {
  const capabilities: CapabilityOverridePatch = {}
  for (const key of CHAT_CAPABILITY_SWITCHES) {
    const previous = choice(model.capabilityOverrides?.[key])
    const next = form[key]
    if (previous !== null) {
      if (next !== previous) capabilities[key] = next
    } else if (next !== null && (model.supportsCatalogDiscovery || next !== reportedChatCapability(model, key))) {
      capabilities[key] = next
    }
  }
  const contextWindow = parseContextWindow(form.contextWindow)
  if (contextWindow !== (model.capabilityOverrides?.contextWindow ?? null)) {
    capabilities.contextWindow = contextWindow
  }
  const maxOutputTokens = parseMaxOutputTokens(form.maxOutputTokens)
  if (maxOutputTokens !== (model.capabilityOverrides?.maxOutputTokens ?? null)) {
    capabilities.maxOutputTokens = maxOutputTokens
  }
  const defaultTemperature = parseDefaultTemperature(form.defaultTemperature)
  if (defaultTemperature !== (model.capabilityOverrides?.defaultTemperature ?? null)) {
    capabilities.defaultTemperature = defaultTemperature
  }
  const defaultReasoningEffort = parseDefaultReasoningEffort(form.defaultReasoningEffort)
  if (defaultReasoningEffort !== (model.capabilityOverrides?.defaultReasoningEffort ?? null)) {
    capabilities.defaultReasoningEffort = defaultReasoningEffort
  }
  const supportedReasoningEfforts = parseSupportedReasoningEfforts(form.supportedReasoningEfforts)
  const prevSupportedEfforts = model.capabilityOverrides?.supportedReasoningEfforts?.length
    ? model.capabilityOverrides.supportedReasoningEfforts
    : null
  if (JSON.stringify(supportedReasoningEfforts) !== JSON.stringify(prevSupportedEfforts)) {
    capabilities.supportedReasoningEfforts = supportedReasoningEfforts
  }
  const ultraReasoningEffort = parseUltraReasoningEffort(form.ultraReasoningEffort)
  if (ultraReasoningEffort !== (model.capabilityOverrides?.ultraReasoningEffort ?? null)) {
    capabilities.ultraReasoningEffort = ultraReasoningEffort
  }
  const extraParams = parseChatExtraParams(form.chatExtraParams)
  const prevExtraParams = model.capabilityOverrides?.extraParams && Object.keys(model.capabilityOverrides.extraParams).length
    ? model.capabilityOverrides.extraParams
    : null
  if (JSON.stringify(extraParams) !== JSON.stringify(prevExtraParams)) {
    capabilities.extraParams = extraParams
  }
  return capabilities
}

export function buildGatewayModelUpdate(model: EngineModel, form: ModelFormState): UpdateModelInput {
  const patch: UpdateModelInput = {}
  const trimmedName = form.displayName.trim()
  if (trimmedName !== (model.displayName ?? '')) {
    patch.displayName = trimmedName
  }
  const kind = modelKindOf(model)
  if (kind === 'chat') {
    const capabilities = buildChatCapabilityPatch(model, form)
    if (Object.keys(capabilities).length) patch.capabilityOverrides = capabilities
    return patch
  }
  if (kind === 'image') {
    const host = form.imageHostModel?.trim() || null
    if (host !== (model.imageHostModel ?? null)) patch.imageHostModel = host
  }
  const nextMedia = buildMediaConfigFromForm(form, model) ?? null
  if (JSON.stringify(nextMedia) !== JSON.stringify(model.mediaConfig ?? null)) {
    patch.mediaConfig = nextMedia
  }
  return patch
}

export function buildModelUpdate(model: EngineModel, form: ModelFormState): UpdateModelInput {
  const patch: UpdateModelInput = { ...draftModelCredentials(form, model) }
  const nextKind = modelKindOf(form)
  const prevKind = modelKindOf(model)
  if (form.displayName.trim() !== (model.displayName ?? ''))
    patch.displayName = form.displayName.trim()
  if (form.baseUrl.trim() !== model.baseUrl) patch.baseUrl = form.baseUrl.trim()
  if (form.modelKind && nextKind !== prevKind) patch.modelKind = form.modelKind
  if (form.apiFormat !== (model.apiFormat ?? 'auto')) patch.apiFormat = form.apiFormat
  if (nextKind === 'image') {
    const host = form.imageHostModel?.trim() || null
    if (host !== (model.imageHostModel ?? null)) patch.imageHostModel = host
    const nextMedia = buildMediaConfigFromForm(form, model) ?? null
    if (JSON.stringify(nextMedia) !== JSON.stringify(model.mediaConfig ?? null)) {
      patch.mediaConfig = nextMedia
    }
    return patch
  }
  if (nextKind === 'video' || nextKind === 'audio') {
    const nextMedia = buildMediaConfigFromForm(form, model) ?? null
    if (JSON.stringify(nextMedia) !== JSON.stringify(model.mediaConfig ?? null)) {
      patch.mediaConfig = nextMedia
    }
    return patch
  }
  const capabilities = buildChatCapabilityPatch(model, form)
  if (Object.keys(capabilities).length) patch.capabilityOverrides = capabilities
  return patch
}

export function newModelOverrides(form: ModelFormState): ModelCapabilities | undefined {
  if (!isChatModel(form)) return undefined
  const overrides: ModelCapabilities = {}
  if (form.vision !== null) overrides.vision = form.vision
  if (form.thinking !== null) overrides.thinking = form.thinking
  if (form.toolCalling !== null) overrides.toolCalling = form.toolCalling
  const contextWindow = parseContextWindow(form.contextWindow)
  if (contextWindow !== null) overrides.contextWindow = contextWindow
  const maxOutputTokens = parseMaxOutputTokens(form.maxOutputTokens)
  if (maxOutputTokens !== null) overrides.maxOutputTokens = maxOutputTokens
  const defaultTemperature = parseDefaultTemperature(form.defaultTemperature)
  if (defaultTemperature !== null) overrides.defaultTemperature = defaultTemperature
  const defaultReasoningEffort = parseDefaultReasoningEffort(form.defaultReasoningEffort)
  if (defaultReasoningEffort !== null) overrides.defaultReasoningEffort = defaultReasoningEffort
  const supportedReasoningEfforts = parseSupportedReasoningEfforts(form.supportedReasoningEfforts)
  if (supportedReasoningEfforts !== null) overrides.supportedReasoningEfforts = supportedReasoningEfforts
  const ultraReasoningEffort = parseUltraReasoningEffort(form.ultraReasoningEffort)
  if (ultraReasoningEffort !== null) overrides.ultraReasoningEffort = ultraReasoningEffort
  const extraParams = parseChatExtraParams(form.chatExtraParams)
  if (extraParams !== null) overrides.extraParams = extraParams
  return Object.keys(overrides).length ? overrides : undefined
}
