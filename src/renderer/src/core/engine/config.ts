import { request, requestOrThrow } from './client'
import { assertEngineSource, getEngineSource } from './source'
export const AETHER_CONFIG_CONTRACT_ID = 'aether.engine.config'
export const AETHER_CONFIG_CONTRACT_VERSION = 1
export const AETHER_CONFIG_CONTRACT_SCHEMA = `aether://config-contract/v${AETHER_CONFIG_CONTRACT_VERSION}`

/** A provenance label is intentionally open-ended: the Engine may add sources. */
export type EngineConfigSource = string

/**
 * One effective configuration field as reported by the Engine.
 *
 * The optional shape keeps Desktop compatible with older Engines which only
 * returned `{ source, locked }` in `launchContract.sources`.
 */
export interface EngineConfigFieldSummary {
  value?: unknown
  source?: EngineConfigSource
  locked?: boolean
  lockedBy?: string
  phase?: string
  mergePolicy?: string
  requirementKind?: string
  [key: string]: unknown
}

export interface EngineConfigWorkspace {
  scope?: string
  sessionId?: string
  workspaceRoot?: string
  bindingEpoch?: string
  bound?: boolean
  [key: string]: unknown
}

export interface EngineConfigContract {
  id?: string
  version?: number
  schema?: string
  [key: string]: unknown
}
export interface EngineConfigSourceFile {
  file?: string
  scope?: string
  directory?: string
  id?: string
  valid?: boolean
  warning?: string
  bytes?: number
  truncated?: boolean
  [key: string]: unknown
}

export interface EngineConfigDiagnostic {
  file?: string
  scope?: string
  kind?: string
  key?: string
  message?: string
  [key: string]: unknown
}

export interface EngineConfigSummary {
  contract?: EngineConfigContract
  launchContract?: {
    configContract?: EngineConfigContract
    contractVersion?: string | number
    profile?: string
    configProfile?: string
    workspaceRoot?: string
    configFiles?: unknown
    storage?: unknown
    features?: unknown
    instructionPolicy?: unknown
    projectConfigMode?: unknown
    workspaceBindingMode?: unknown
    precedence?: unknown
    /** Newer Engines may expose complete fields separately from provenance. */
    fields?: Record<string, unknown>
    sources?: Record<string, unknown>
    [key: string]: unknown
  }
  workspace?: EngineConfigWorkspace
  effective?: {
    environment?: Record<string, unknown> & { diagnostics?: EngineConfigDiagnostic[] }
    config?: Record<string, unknown>
    [key: string]: unknown
  }
  agents?: {
    directory?: string
    sources?: EngineConfigSourceFile[]
    items?: unknown[]
    [key: string]: unknown
  }
  policy?: {
    mode?: string
    directory?: string
    sources?: EngineConfigSourceFile[]
    rules?: unknown[]
    [key: string]: unknown
  }
  instructions?: {
    textBytes?: number
    truncated?: boolean
    sources?: EngineConfigSourceFile[]
    text?: string
    [key: string]: unknown
  }
  resources?: {
    mcp?: {
      globalFile?: string
      projectFile?: string
      servers?: unknown[]
      [key: string]: unknown
    }
    skills?: {
      globalRoot?: string | null
      projectRoots?: string[]
      items?: unknown[]
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface EngineConfigRequestOptions {
  /** Prefer the current workspace session when the app has one selected. */
  sessionId?: string
}

/** Fetch the Engine-owned configuration snapshot for the current connection. */
export async function getEngineConfig(
  options: EngineConfigRequestOptions = {}
): Promise<EngineConfigSummary> {
  const source = getEngineSource()
  const sessionId = options.sessionId?.trim()
  const result = await requestOrThrow<EngineConfigSummary>({
    method: 'GET',
    path: '/config',
    ...(sessionId ? { query: { sessionId } } : {})
  })
  // Do not let a delayed response from a previous connection update Settings.
  assertEngineSource(source)
  return result
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Return a user-facing warning only when a connected Engine advertises an incompatible contract. */
export function engineConfigContractWarning(summary: EngineConfigSummary): string | undefined {
  const direct = record(summary.contract) ? summary.contract : undefined
  const launch = record(summary.launchContract) && record(summary.launchContract.configContract)
    ? summary.launchContract.configContract
    : undefined
  const contract = direct ?? launch
  if (!contract) return undefined
  if (contract.id !== AETHER_CONFIG_CONTRACT_ID) return `未知配置合同：${String(contract.id ?? 'missing')}`
  if (contract.version !== AETHER_CONFIG_CONTRACT_VERSION) return `不支持的配置合同版本：${String(contract.version ?? 'missing')}`
  if (contract.schema !== AETHER_CONFIG_CONTRACT_SCHEMA) return `配置合同 schema 不匹配：${String(contract.schema ?? 'missing')}`
  return undefined
}

/** Normalize both the legacy `{ source, locked }` and the full field shape. */
export function normalizeEngineConfigField(
  value: unknown,
  fallbackValue?: unknown
): EngineConfigFieldSummary {
  if (!record(value)) return fallbackValue === undefined ? {} : { value: fallbackValue }
  const normalized: EngineConfigFieldSummary = { ...value }
  if (normalized.value === undefined && fallbackValue !== undefined)
    normalized.value = fallbackValue
  return normalized
}

/**
 * Return the fields Desktop should render without inventing precedence rules.
 * Values come from Engine effective data; source/lock/phase/mergePolicy come
 * from Engine provenance data when present.
 */
export function collectEngineConfigFields(
  summary: EngineConfigSummary
): Array<[string, EngineConfigFieldSummary]> {
  const contract = summary.launchContract
  const sources = record(contract?.sources) ? contract.sources : {}
  const fields = record(contract?.fields) ? contract.fields : {}
  const effective = summary.effective
  const effectiveConfig = record(effective?.config) ? effective.config : {}
  const environmentSummary = record(effective?.environment) ? effective.environment : {}
  const environmentValues = record(environmentSummary.values)
    ? environmentSummary.values
    : environmentSummary
  const environmentFields = record(environmentSummary.fields) ? environmentSummary.fields : {}
  const names = new Set([
    ...Object.keys(sources),
    ...Object.keys(fields),
    ...Object.keys(effectiveConfig),
    ...Object.keys(environmentValues),
    ...Object.keys(environmentFields)
  ])
  return [...names].sort().map((name) => {
    const fromSource = normalizeEngineConfigField(sources[name])
    const fromField = normalizeEngineConfigField(fields[name] ?? environmentFields[name])
    const fallback =
      effectiveConfig[name] !== undefined ? effectiveConfig[name] : environmentValues[name]
    return [
      name,
      {
        ...fromSource,
        ...fromField,
        ...(fromField.value === undefined &&
        fromSource.value === undefined &&
        fallback !== undefined
          ? { value: fallback }
          : {})
      }
    ]
  })
}

export function engineConfigValueLabel(value: unknown): string {
  if (value === undefined) return '—'
  if (typeof value === 'string') return value || '空字符串'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null) return 'null'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export type EditableAetherConfigScope = 'user' | 'project'

export interface AetherConfigValidationIssue {
  path: string
  code: string
  message: string
}

export interface EngineConfigFileResponse {
  scope: EditableAetherConfigScope
  file: string
  exists: boolean
  canEdit: boolean
  projectConfigMode: string
  effective: boolean
  config: Record<string, unknown>
  parseError: string | null
  redactedEnvKeys: string[]
  allowedKeys: string[]
  allowedAgentKeys: string[]
  allowedAgentsKeys: string[]
  allowedEnvKeys: string[]
  diagnostics: EngineConfigDiagnostic[]
}

export interface SaveEngineConfigFileInput {
  scope: EditableAetherConfigScope
  sessionId?: string
  rawText?: string
  config?: Record<string, unknown>
}

export interface SaveEngineConfigFileResponse {
  scope: EditableAetherConfigScope
  file: string
  exists: boolean
  canEdit: boolean
  projectConfigMode: string
  effective: boolean
  config: Record<string, unknown>
  parseError: string | null
  redactedEnvKeys: string[]
  changed: boolean
  requiresRestart: boolean
  restartKeys: string[]
  diagnostics: EngineConfigDiagnostic[]
}

export class EngineConfigFileError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly issues: AetherConfigValidationIssue[] = []
  ) {
    super(message)
    this.name = 'EngineConfigFileError'
  }
}

function readValidationIssues(data: unknown): AetherConfigValidationIssue[] {
  if (!record(data) || !Array.isArray(data.issues)) return []
  return data.issues
    .filter(record)
    .map((issue) => ({
      path: typeof issue.path === 'string' ? issue.path : '',
      code: typeof issue.code === 'string' ? issue.code : 'invalid',
      message: typeof issue.message === 'string' ? issue.message : '配置项无效'
    }))
}

export async function getEngineConfigFile(
  scope: EditableAetherConfigScope,
  options: EngineConfigRequestOptions = {}
): Promise<EngineConfigFileResponse> {
  const source = getEngineSource()
  const sessionId = options.sessionId?.trim()
  const result = await request<EngineConfigFileResponse>({
    method: 'GET',
    path: '/config/file',
    query: { scope, ...(sessionId ? { sessionId } : {}) }
  })
  assertEngineSource(source)
  if (!result.ok || !result.data) {
    throw new EngineConfigFileError(
      result.code === 404
        ? '当前引擎暂不支持在线编辑 aether.json，请更新配套引擎后重试。'
        : result.message || '无法读取 aether.json 配置文件。',
      result.code,
      readValidationIssues(result.data)
    )
  }
  return result.data
}

export async function saveEngineConfigFile(
  input: SaveEngineConfigFileInput
): Promise<SaveEngineConfigFileResponse> {
  const source = getEngineSource()
  const sessionId = input.sessionId?.trim()
  const result = await request<SaveEngineConfigFileResponse>({
    method: 'PUT',
    path: '/config/file',
    body: {
      scope: input.scope,
      ...(sessionId ? { sessionId } : {}),
      ...(input.rawText !== undefined ? { rawText: input.rawText } : { config: input.config })
    }
  })
  assertEngineSource(source)
  if (!result.ok || !result.data) {
    throw new EngineConfigFileError(
      result.code === 404
        ? '当前引擎暂不支持在线保存 aether.json，请更新配套引擎后重试。'
        : result.message || '保存 aether.json 失败。',
      result.code,
      readValidationIssues(result.data)
    )
  }
  return result.data
}

export function engineConfigSourceFiles(sources: unknown): EngineConfigSourceFile[] {
  if (!Array.isArray(sources)) return []
  return sources.filter(record).map((source) => source as EngineConfigSourceFile)
}
