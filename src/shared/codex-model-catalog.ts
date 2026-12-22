import { parse, TomlError, type TomlTable } from 'smol-toml'
import type { ModelKind } from './model-kind'
import {
  extractActiveReasoningEfforts,
  isActiveReasoningEffort,
  isDisableReasoningEffort,
  normalizeReasoningEffort,
} from './reasoning-effort'

export const CODEX_MODEL_CATALOG_MAX_BYTES = 8 * 1024 * 1024

export type CodexReasoningEffort = string

export function isCodexThinkingEffort(value: unknown): boolean {
  return isActiveReasoningEffort(value)
}

export function normalizeCodexReasoningEffort(value: unknown): CodexReasoningEffort | undefined {
  const normalized = normalizeReasoningEffort(value)
  if (!normalized || isDisableReasoningEffort(normalized)) return undefined
  return normalized
}

/** Only these fields are needed to build the import preview. Catalogs can contain large instructions. */
export interface CodexCatalogModel {
  slug: string
  displayName?: string
  visibility?: 'list' | 'hide' | 'none'
  supportedInApi?: boolean
  /** Explicit non-text output (e.g. speech); never suggest this entry as a Responses tool host. */
  nonTextOutput?: true
  modelKind?: ModelKind
  supportsThinking?: true
  defaultReasoningEffort?: CodexReasoningEffort
  supportedReasoningEfforts?: string[]
  /** Codex `multi_agent_reasoning_effort`: the wire effort used when the user selects the client-only `ultra` tier. */
  ultraReasoningEffort?: CodexReasoningEffort
}

export function codexConfigTable(value: unknown): TomlTable | undefined {
  if (value == null || typeof value !== 'object') return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype ? value as TomlTable : undefined
}

/** Both the main-process file lookup and the preview must resolve the very same active profile. */
export function readActiveCodexConfig(source: string): { config: TomlTable; active?: TomlTable; catalogReference?: string } {
  let config: TomlTable
  try {
    config = parse(source.replace(/^\uFEFF/, ''), { unsafeKeyBehaviour: 'throw', maxDepth: 128, integersAsBigInt: 'asNeeded' })
  } catch (error) {
    // TOML errors normally contain the source line, possibly including its bearer token.
    const where = error instanceof TomlError ? `（第 ${error.line} 行，第 ${error.column} 列）` : ''
    throw new Error(`config.toml 格式无效${where}，请检查文件后重新选择。`)
  }
  let active: TomlTable | undefined
  if (config.profile !== undefined) {
    if (typeof config.profile !== 'string' || !config.profile.trim()) throw new Error('所选配置缺少有效的 profile。')
    const profiles = codexConfigTable(config.profiles)
    active = profiles && Object.hasOwn(profiles, config.profile) ? codexConfigTable(profiles[config.profile]) : undefined
    if (!active) throw new Error('找不到 config.toml 指定的活动 profile，请检查 profiles 中是否有对应配置。')
  }
  const catalog = active?.model_catalog_json ?? config.model_catalog_json
  if (catalog !== undefined && (typeof catalog !== 'string' || !catalog.trim() || catalog.length > 4096 || /[\u0000-\u001f\u007f]/.test(catalog))) {
    throw new Error('模型清单路径无效，请检查配置中的 model_catalog_json。')
  }
  return { config, active, catalogReference: catalog }
}

export function readCodexModelCatalogReference(configText: string): string | undefined {
  return readActiveCodexConfig(configText).catalogReference
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function readCodexModelCatalog(source: string): CodexCatalogModel[] {
  if (source.length > CODEX_MODEL_CATALOG_MAX_BYTES || new TextEncoder().encode(source).byteLength > CODEX_MODEL_CATALOG_MAX_BYTES) {
    throw new Error('模型清单不能超过 8 MiB。')
  }
  let value: unknown
  try { value = JSON.parse(source.replace(/^\uFEFF/, '')) } catch { throw new Error('模型清单不是有效的 JSON 文件。') }
  if (!record(value) || !Array.isArray(value.models)) throw new Error('请选择包含 models 列表的 Codex 模型清单。')
  if (!value.models.length) throw new Error('模型清单为空，请选择列有模型的清单。')
  const bySlug = new Map<string, CodexCatalogModel>()
  for (const [index, row] of value.models.entries()) {
    if (!record(row) || typeof row.slug !== 'string' || !row.slug || row.slug.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(row.slug)) {
      throw new Error(`模型清单第 ${index + 1} 项缺少有效的模型 ID（slug）。`)
    }
    const { slug, display_name: label, visibility, supported_in_api: api } = row
    if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(label))) {
      throw new Error(`模型清单第 ${index + 1} 项的显示名称无效。`)
    }
    if (visibility !== undefined && visibility !== 'list' && visibility !== 'hide' && visibility !== 'none') {
      throw new Error(`模型清单第 ${index + 1} 项的可见性设置无效。`)
    }
    if (api !== undefined && typeof api !== 'boolean') throw new Error(`模型清单第 ${index + 1} 项的 API 支持标记无效。`)
    // Input modalities also include images on many text assistants. Only an explicit output declaration
    // can classify an unknown image-only alias; never use input_modalities or prose descriptions.
    const outputs = row.output_modalities
    const modelKind = Array.isArray(outputs) && outputs.length && outputs.every(x => x === 'image') ? 'image'
      : Array.isArray(outputs) && outputs.includes('text') ? 'chat' : undefined
    const nonTextOutput = Array.isArray(outputs) && outputs.length && !outputs.includes('text') && !modelKind
    const supportedLevels = Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels.map(item => typeof item === 'string' ? item : record(item) ? item.effort : undefined)
      : []
    const supportedReasoningEfforts = !nonTextOutput && modelKind !== 'image'
      ? extractActiveReasoningEfforts(supportedLevels)
      : []
    const supportsThinking = !nonTextOutput && modelKind !== 'image' && (
      supportedReasoningEfforts.length > 0 || isCodexThinkingEffort(row.default_reasoning_level)
    )
    const rawDefaultLevel = normalizeReasoningEffort(row.default_reasoning_level)
    const defaultReasoningEffort = !nonTextOutput && modelKind !== 'image'
      ? (rawDefaultLevel && isDisableReasoningEffort(rawDefaultLevel)
          ? (supportsThinking ? 'none' : undefined)
          : normalizeCodexReasoningEffort(row.default_reasoning_level))
      : undefined
    // A declared ultra target is only meaningful when it names another listed effort; Codex ignores it otherwise.
    const rawUltraTarget = normalizeCodexReasoningEffort(row.multi_agent_reasoning_effort)
    const ultraReasoningEffort = rawUltraTarget && rawUltraTarget !== 'ultra' && supportedReasoningEfforts.includes(rawUltraTarget)
      ? rawUltraTarget
      : undefined
    if (!bySlug.has(slug)) bySlug.set(slug, {
      ...(modelKind ? { modelKind } : {}),
      ...(nonTextOutput ? { nonTextOutput: true } : {}),
      ...(supportsThinking ? { supportsThinking: true } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
      ...(ultraReasoningEffort ? { ultraReasoningEffort } : {}),
      slug, ...(label !== undefined ? { displayName: label.trim() } : {}),
      ...(visibility !== undefined ? { visibility } : {}), ...(api !== undefined ? { supportedInApi: api } : {})
    })
  }
  return [...bySlug.values()]
}
