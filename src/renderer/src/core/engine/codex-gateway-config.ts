import {
  codexConfigTable as table,
  isCodexThinkingEffort,
  normalizeCodexReasoningEffort,
  readActiveCodexConfig,
  type CodexReasoningEffort
} from '../../../../shared/codex-model-catalog'
import { isDisableReasoningEffort } from '../../../../shared/reasoning-effort'

interface ActiveCodexGateway {
  providerId: string
  name: string
  model?: string
  usesResponses: boolean
  catalogReference?: string
  reasoningEffort?: CodexReasoningEffort
  reasoningPreference?: 'on' | 'off'
  baseUrl: string
  apiKey: string
  headers: Record<string, string>
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`所选配置缺少有效的 ${field}。`)
  return value
}

/** Resolve only the provider selected by this file. A profile may override the model and provider independently. */
export function readActiveCodexGateway(source: string): ActiveCodexGateway {
  const { config, active, catalogReference } = readActiveCodexConfig(source)
  const configuredModel = active?.model ?? config.model
  const model = configuredModel === undefined ? undefined : requiredString(configuredModel, 'model').trim()
  const configuredEffort = active?.model_reasoning_effort ?? config.model_reasoning_effort
  const rawEffort = typeof configuredEffort === 'string' ? configuredEffort.trim() : ''
  const reasoningPreference = rawEffort
    ? (isDisableReasoningEffort(rawEffort) ? 'off' : isCodexThinkingEffort(rawEffort) ? 'on' : undefined)
    : undefined
  const reasoningEffort = normalizeCodexReasoningEffort(configuredEffort)
  const providerId = requiredString(active?.model_provider ?? config.model_provider, 'model_provider')
  const provider = table(table(active?.model_providers ?? config.model_providers)?.[providerId])
  if (!provider) throw new Error('找不到所选 model_provider 对应的自定义网关，请检查 model_providers 配置。')
  if (provider.wire_api !== undefined && provider.wire_api !== 'responses') throw new Error('当前仅支持 wire_api = "responses" 的 Codex 网关。')
  for (const key of ['env_http_headers', 'query_params'] as const) {
    if (provider[key] === undefined) continue
    const fields = table(provider[key])
    if (!fields || Object.keys(fields).length) throw new Error('此网关使用了环境变量请求头或额外查询参数，当前无法完整导入这类连接。')
  }
  if (provider.experimental_bearer_token === undefined) {
    throw new Error('此文件没有可导入的 Bearer 凭据（experimental_bearer_token）。若凭据由环境变量或登录提供，请改用「导入网关 JSON」或使用支持手动添加的协议配置连接信息。')
  }
  const headers = provider.http_headers === undefined ? {} : table(provider.http_headers)
  if (!headers) throw new Error('所选网关的 http_headers 必须是 TOML 表。')
  return {
    providerId, model, catalogReference,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(reasoningPreference ? { reasoningPreference } : {}),
    usesResponses: provider.wire_api === 'responses', name: requiredString(provider.name, 'name'), baseUrl: requiredString(provider.base_url, 'base_url'),
    apiKey: requiredString(provider.experimental_bearer_token, 'experimental_bearer_token'),
    headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, requiredString(value, 'http_headers 请求头值')]))
  }
}
