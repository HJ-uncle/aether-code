import type {
  CreateModelInput,
  EngineModel,
  ModelCapabilities,
  CapabilityOverridePatch,
  ModelApiFormat,
  UpdateModelInput
} from './models'
import { isImageModel, type ModelKind } from '../../../../shared/model-kind'
import { imageHeaderLimit, requestHeaderName, requestHeaderValue } from './model-request-headers'

export interface ModelHeaderDraft { id: number; name: string; value: string; saved?: true }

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
  /** 上下文窗口（K，1K = 1000 token）文本框原样内容，空串表示不覆盖 */
  contextWindow: string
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

function choice(value: boolean | undefined): boolean | null {
  return typeof value === 'boolean' ? value : null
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

function contextWindowText(value: number): string {
  const tokens = BigInt(value)
  const whole = tokens / 1000n
  const fraction = String(tokens % 1000n).padStart(3, '0').replace(/0+$/, '')
  return fraction ? String(whole) + '.' + fraction : String(whole)
}

/** Form choices describe manual overrides, never inferred/resolved defaults. */
export function initialModelForm(model?: EngineModel): ModelFormState {
  return {
    ...(model?.modelKind ? { modelKind: model.modelKind } : {}),
    imageHostModel: model?.imageHostModel ?? null,
    provider: model?.provider ?? '',
    displayName: model?.displayName ?? '',
    modelId: model?.modelId ?? '',
    baseUrl: model?.baseUrl ?? '',
    apiFormat: model?.apiFormat ?? 'auto',
    apiKey: '',
    headersOnly: Boolean(model?.extraHeaderNames?.length && !model.apiKey),
    requestHeaders: model?.extraHeaderNames?.map((name, id) => ({ id, name, value: '', saved: true })) ?? [],
    vision: choice(model?.capabilityOverrides?.vision),
    thinking: choice(model?.capabilityOverrides?.thinking),
    // The default applies only to new records; editing must preserve existing
    // overrides (including automatic inference) without silently replacing them.
    contextWindow: model
      ? model.capabilityOverrides?.contextWindow
        ? contextWindowText(model.capabilityOverrides.contextWindow)
        : ''
      : '256'
  }
}

export function draftModelCredentials(form: ModelFormState, model?: EngineModel): Pick<UpdateModelInput, 'apiKey' | 'extraHeaders'> {
  const patch = new Map<string, string | null>()
  const names = new Set<string>()
  if (form.requestHeaders.length > imageHeaderLimit) throw new Error('最多配置 16 个自定义请求头。')
  if (form.requestHeaders.length && (!isImageModel(form) || form.imageHostModel !== null)) {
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

export function newModelCredentials(form: ModelFormState): Pick<CreateModelInput, 'apiKey' | 'extraHeaders'> {
  const { apiKey, extraHeaders } = draftModelCredentials(form)
  const values = Object.entries(extraHeaders ?? {}).flatMap(([name, value]) => value === null ? [] : [[name, value] as const])
  return { ...(apiKey ? { apiKey } : {}), ...(values.length ? { extraHeaders: Object.fromEntries(values) } : {}) }
}

export function buildModelUpdate(model: EngineModel, form: ModelFormState): UpdateModelInput {
  const patch: UpdateModelInput = { ...draftModelCredentials(form, model) }
  if (form.displayName.trim() !== (model.displayName ?? ''))
    patch.displayName = form.displayName.trim()
  if (form.baseUrl.trim() !== model.baseUrl) patch.baseUrl = form.baseUrl.trim()
  if (form.modelKind && isImageModel(form) !== isImageModel(model)) patch.modelKind = form.modelKind
  if (form.apiFormat !== (model.apiFormat ?? 'auto')) patch.apiFormat = form.apiFormat
  if (isImageModel(form)) {
    const host = form.imageHostModel?.trim() || null
    if (host !== (model.imageHostModel ?? null)) patch.imageHostModel = host
    return patch
  }
  const capabilities: CapabilityOverridePatch = {}
  for (const key of ['vision', 'thinking'] as const) {
    if (form[key] !== choice(model.capabilityOverrides?.[key])) capabilities[key] = form[key]
  }
  const contextWindow = parseContextWindow(form.contextWindow)
  if (contextWindow !== (model.capabilityOverrides?.contextWindow ?? null)) {
    capabilities.contextWindow = contextWindow
  }
  if (Object.keys(capabilities).length) patch.capabilityOverrides = capabilities
  return patch
}

export function newModelOverrides(form: ModelFormState): ModelCapabilities | undefined {
  if (isImageModel(form)) return undefined
  const overrides: ModelCapabilities = {}
  if (form.vision !== null) overrides.vision = form.vision
  if (form.thinking !== null) overrides.thinking = form.thinking
  const contextWindow = parseContextWindow(form.contextWindow)
  if (contextWindow !== null) overrides.contextWindow = contextWindow
  return Object.keys(overrides).length ? overrides : undefined
}
