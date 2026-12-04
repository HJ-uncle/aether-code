import type {
  EngineModel,
  ModelCapabilities,
  CapabilityOverridePatch,
  ModelApiFormat,
  UpdateModelInput
} from './models'
import { isImageModel, type ModelKind } from '../../../../shared/model-kind'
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

export function buildModelUpdate(model: EngineModel, form: ModelFormState): UpdateModelInput {
  const patch: UpdateModelInput = {}
  if (form.displayName.trim() !== (model.displayName ?? ''))
    patch.displayName = form.displayName.trim()
  if (form.baseUrl.trim() !== model.baseUrl) patch.baseUrl = form.baseUrl.trim()
  if (form.modelKind && isImageModel(form) !== isImageModel(model)) patch.modelKind = form.modelKind
  if (form.apiFormat !== (model.apiFormat ?? 'auto')) patch.apiFormat = form.apiFormat
  if (form.apiKey.trim()) patch.apiKey = form.apiKey.trim()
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
