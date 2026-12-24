import type { EngineMode } from '@shared/ipc'
import type { CodexCatalogModel } from '../../../../shared/codex-model-catalog'
import { isChatModel, isImageModel, type MediaModelConfig, type ModelKind } from '../../../../shared/model-kind'
import { gatewayModelKey, imageHostProblem } from './image-model-routing'
import { readActiveCodexGateway } from './codex-gateway-config'
import { imageHeaderLimit, requestHeaderName, requestHeaderValue } from './model-request-headers'
import { parseChatExtraParams, parseContextWindow, parseUltraReasoningEffort } from './model-form'
import type { ModelReasoningEffort } from './models'
import {
  normalizeReasoningEffort,
  SUPPORTED_REASONING_EFFORTS_MAX_ITEMS,
  validateSupportedReasoningEfforts,
} from '../../../../shared/reasoning-effort'

/**
 * 网关导入文件的本地、无副作用解析。这里的约束与引擎 v1 契约保持一致：
 * 预览前拒绝不明确或不安全的配置，但引擎仍是冲突和写入的最终裁决者。
 */
export const MODEL_GATEWAY_FILE_LIMIT_BYTES = 512 * 1024
export const MODEL_GATEWAY_LIMIT = 32
export const MODELS_PER_GATEWAY_LIMIT = 200
export const IMPORTED_MODELS_LIMIT = 1000

export type ModelGatewayApiFormat = 'openai-responses' | 'openai' | 'anthropic'
export type ModelGatewayAuthType = 'bearer' | 'api-key' | 'none'

export interface ModelGatewayDocument {
  kind: 'aether-model-gateways'
  schemaVersion: 1
  gateways: ModelGatewayInput[]
}
export interface ModelGatewayModelCapabilitiesInput {
  vision?: boolean
  thinking?: boolean
  toolCalling?: boolean
  streamUsage?: boolean
}

export interface ModelGatewayInput {
  key: string
  name: string
  apiFormat: ModelGatewayApiFormat
  baseUrl: string
  allowInsecureHttp?: boolean
  auth: { type: ModelGatewayAuthType; requiredHeaders?: string[] }
  models: Array<{
    modelId: string
    displayName?: string
    modelKind?: ModelKind
    imageHostModel?: string | null
    mediaConfig?: MediaModelConfig
    contextWindow?: number
    maxOutputTokens?: number
    capabilities?: ModelGatewayModelCapabilitiesInput
    defaultTemperature?: number
    defaultReasoningEffort?: ModelReasoningEffort
    supportedReasoningEfforts?: string[]
    ultraReasoningEffort?: ModelReasoningEffort
    extraParams?: Record<string, unknown>
  }>
}
export interface ModelGatewaySecrets {
  apiKey?: string
  extraHeaders?: Record<string, string>
}
export type ModelGatewayCredentials = Record<string, ModelGatewaySecrets>
export type ModelGatewayModelSelection = Record<string, string[]>
export type GatewayImageHostEdits = ReadonlyMap<string, string | null>
export type GatewayContextWindowEdits = ReadonlyMap<string, string>
export type GatewayHeaderDraft = ReadonlyMap<string, readonly { name: string; value: string }[]>
export interface ModelGatewayImportRequest {
  document: ModelGatewayDocument
  credentials: ModelGatewayCredentials
  models: ModelGatewayModelSelection
  importSource?: 'codex-toml'
}

/** 已经提交的 HTTP 请求必定经过本次确认；此时再要求勾选无法解决引擎的拒绝。 */
export function formatModelGatewayImportError(message: string, stage: 'draft' | 'submitted' = 'draft'): string {
  const detail = message.trim()
    .replace(/^(?:配置文件|(?:gateways|models|credentials)(?:\[\d+\]|\.[\w-]+)*)[：:]\s*/u, '')
    .replace(/\s*本地草稿已保留。?$/u, '')
  if (/明文网关只允许由可信本机引擎导入|远端引擎必须使用 HTTPS/u.test(detail)) {
    return '此引擎不接受内网 HTTP 网关。请使用客户端启动的本机引擎，或改用 HTTPS 地址。'
  }
  if (/不能使用公网 HTTP|只允许回环或私有网络地址/u.test(detail)) {
    return '这个网关没有解析到可用的内网地址。请改用 HTTPS，或检查所填地址是否指向内网。'
  }
  if (/无法解析网关|无法解析.*域名|ENOTFOUND|EAI_AGAIN/u.test(detail)) {
    return '找不到这个网关地址。请检查域名，并确认本机已经连上对应的内网。'
  }
  if (stage === 'submitted' && /allowInsecureHttp|必须使用 HTTPS.*明文内网|不支持字段.*明文/u.test(detail)) {
    return '本次已允许使用 HTTP，但引擎没有接受这个网关。请更新本机引擎后重试，或改用 HTTPS 地址。'
  }
  if (detail.includes('新建网关必须提供凭据')) return '首次导入这个网关需要填写 API Key。'
  if (detail.includes('Admin role required')) return '当前账户没有导入网关的权限，请使用管理员账户。'
  if (stage === 'submitted' && /contextWindow|maxOutputTokens|defaultTemperature|defaultReasoningEffort|supportedReasoningEfforts|extraParams|capabilities|不支持字段/u.test(detail)) {
    return '当前引擎不支持保存部分网关模型能力参数。请更新配套引擎，或移除高级能力配置后重试。'
  }
  return detail || '未能完成导入，请稍后重试。'
}

export class ModelGatewayImportError extends Error {
  constructor(message: string, readonly path?: string) {
    super(path ? `${path}：${message}` : message)
    this.name = 'ModelGatewayImportError'
  }
}

const formats = new Set<ModelGatewayApiFormat>(['openai-responses', 'openai', 'anthropic'])
const authTypes = new Set<ModelGatewayAuthType>(['bearer', 'api-key', 'none'])
const objectKeys = {
  root: ['kind', 'schemaVersion', 'gateways'],
  gateway: ['key', 'name', 'apiFormat', 'baseUrl', 'allowInsecureHttp', 'auth', 'models'],
  auth: ['type', 'requiredHeaders'],
  model: [
    'modelId',
    'displayName',
    'modelKind',
    'imageHostModel',
    'mediaConfig',
    'contextWindow',
    'maxOutputTokens',
    'capabilities',
    'defaultTemperature',
    'defaultReasoningEffort',
    'supportedReasoningEfforts',
    'ultraReasoningEffort',
    'extraParams'
  ],
  capabilities: ['vision', 'thinking', 'toolCalling', 'streamUsage']
}

function object(value: unknown, allowed: string[], path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ModelGatewayImportError('必须是对象。', path)
  }
  const source = value as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) throw new ModelGatewayImportError(`不支持字段「${key}」，请检查配置版本或拼写。`, path)
  }
  return source
}

function text(value: unknown, path: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ModelGatewayImportError(`必须是 1–${limit} 个字符，不能包含控制字符。`, path)
  }
  return value.trim()
}

export function normalizeGatewayBaseUrl(value: unknown, path = 'baseUrl', allowInsecureHttp = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    throw new ModelGatewayImportError('必须是 HTTPS API 前缀，最长 2048 字符。', path)
  }
  let url: URL
  try { url = new URL(value) } catch { throw new ModelGatewayImportError('必须是有效的 HTTPS 地址。', path) }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ModelGatewayImportError('网关地址须以 https:// 或 http:// 开头。', path)
  }
  if (url.protocol === 'http:' && !allowInsecureHttp) {
    throw new ModelGatewayImportError('必须使用 HTTPS；可信本机引擎接入内网网关时，请显式允许明文内网连接。', path)
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash) {
    throw new ModelGatewayImportError('不能包含用户名、密码、查询或片段。', path)
  }
  if (!/^[a-z0-9.-]+$/i.test(url.hostname) || url.pathname.includes('//')
    || /(?:^|\/)\.{1,2}(?:\/|$)/.test(url.pathname) || url.pathname.includes('\\')) {
    throw new ModelGatewayImportError('地址或路径格式无效。', path)
  }
  if (/(?:^|\/)responses\/?$/i.test(url.pathname)) {
    throw new ModelGatewayImportError('请填写 API 前缀，不要填写完整的 /responses 调用端点。', path)
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

function normalizeGateway(value: unknown, index: number, preview: boolean): ModelGatewayInput {
  const path = `gateways[${index}]`
  const source = object(value, objectKeys.gateway, path)
  if (typeof source.key !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.key) || source.key.length > 64) {
    throw new ModelGatewayImportError('网关标识须为 1–64 个小写字母、数字或单连字符，不能以连字符开头或结尾。', `${path}.key`)
  }
  const name = text(source.name, `${path}.name`, 64)
  if (source.allowInsecureHttp !== undefined && source.allowInsecureHttp !== true && !(preview && source.allowInsecureHttp === false)) {
    throw new ModelGatewayImportError('明文内网连接须显式设置 allowInsecureHttp: true。', `${path}.allowInsecureHttp`)
  }
  if (typeof source.apiFormat !== 'string' || !formats.has(source.apiFormat as ModelGatewayApiFormat)) {
    throw new ModelGatewayImportError('协议须明确选择 openai-responses、openai 或 anthropic，不能自动切换。', `${path}.apiFormat`)
  }
  const auth = object(source.auth, objectKeys.auth, `${path}.auth`)
  if (typeof auth.type !== 'string' || !authTypes.has(auth.type as ModelGatewayAuthType)) {
    throw new ModelGatewayImportError('鉴权方式须为 bearer、api-key 或 none。', `${path}.auth.type`)
  }
  if (auth.type === 'api-key' && source.apiFormat !== 'anthropic') {
    throw new ModelGatewayImportError('api-key 鉴权只适用于 anthropic 协议。', `${path}.auth.type`)
  }
  if (auth.type !== 'api-key' && source.apiFormat === 'anthropic') {
    throw new ModelGatewayImportError('anthropic 协议请使用 api-key 鉴权。', `${path}.auth.type`)
  }
  if (source.apiFormat === 'openai-responses' && auth.type !== 'bearer') {
    throw new ModelGatewayImportError('openai-responses 首版使用 bearer 鉴权。', `${path}.auth.type`)
  }
  const headers = auth.requiredHeaders ?? []
  if (!Array.isArray(headers) || headers.length > imageHeaderLimit) {
    throw new ModelGatewayImportError('最多声明 16 个请求头名称。', `${path}.auth.requiredHeaders`)
  }
  const headerSet = new Set<string>()
  for (const header of headers) {
    let normalized: string
    // 保留头黑名单已移除：所有协议统一只做键名格式校验，鉴权头由用户显式配置时优先生效。
    try { normalized = requestHeaderName(header) }
    catch (error) {
      const reason = error instanceof Error ? error.message : '请求头名称无效。'
      throw new ModelGatewayImportError(reason, `${path}.auth.requiredHeaders`)
    }
    if (headerSet.has(normalized)) throw new ModelGatewayImportError('请求头名称不能重复（不区分大小写）。', `${path}.auth.requiredHeaders`)
    headerSet.add(normalized)
  }
  if (!Array.isArray(source.models) || source.models.length > MODELS_PER_GATEWAY_LIMIT) {
    throw new ModelGatewayImportError(`必须是包含最多 ${MODELS_PER_GATEWAY_LIMIT} 个模型的数组。`, `${path}.models`)
  }
  const modelSet = new Set<string>()
  const models = source.models.map((entry, modelIndex): ModelGatewayInput['models'][number] => {
    const model = object(entry, objectKeys.model, `${path}.models[${modelIndex}]`)
    const modelId = text(model.modelId, `${path}.models[${modelIndex}].modelId`, 256)
    if (/\s/.test(modelId)) throw new ModelGatewayImportError('模型 ID 不能包含空白字符。', `${path}.models[${modelIndex}].modelId`)
    if (modelSet.has(modelId)) throw new ModelGatewayImportError('与同一网关下其他模型重复。', `${path}.models[${modelIndex}].modelId`)
    modelSet.add(modelId)
    if (model.contextWindow !== undefined && (!Number.isSafeInteger(model.contextWindow) || (model.contextWindow as number) <= 0)) {
      throw new ModelGatewayImportError('必须为正的安全整数 token 数。', `${path}.models[${modelIndex}].contextWindow`)
    }
    if (model.displayName !== undefined && (typeof model.displayName !== 'string' || !model.displayName.trim()
      || model.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(model.displayName))) {
      throw new ModelGatewayImportError('填写时须为 1–128 个字符，不能包含控制字符。', `${path}.models[${modelIndex}].displayName`)
    }
    const modelKind = model.modelKind
    if (modelKind !== undefined && modelKind !== 'chat' && modelKind !== 'image' && modelKind !== 'video' && modelKind !== 'audio') {
      throw new ModelGatewayImportError('模型类型必须是 chat、image、video 或 audio。', `${path}.models[${modelIndex}].modelKind`)
    }
    const chat = isChatModel({ modelId, modelKind })
    const image = isImageModel({ modelId, modelKind })
    const host = model.imageHostModel
    if (host !== undefined && (!image || (host !== null && typeof host !== 'string'))) {
      throw new ModelGatewayImportError('仅图像模型可设置调用模型 ID 或 null。', `${path}.models[${modelIndex}].imageHostModel`)
    }
    let mediaConfig: MediaModelConfig | undefined
    if (Object.hasOwn(model, 'mediaConfig')) {
      if (chat) {
        throw new ModelGatewayImportError('仅图像、视频或音频模型可设置媒体默认参数。', `${path}.models[${modelIndex}].mediaConfig`)
      }
      if (!model.mediaConfig || typeof model.mediaConfig !== 'object' || Array.isArray(model.mediaConfig)) {
        throw new ModelGatewayImportError('媒体默认参数必须是对象。', `${path}.models[${modelIndex}].mediaConfig`)
      }
      mediaConfig = model.mediaConfig as MediaModelConfig
    }
    if (model.contextWindow !== undefined && !chat) {
      throw new ModelGatewayImportError('仅对话模型可设置上下文窗口。', `${path}.models[${modelIndex}].contextWindow`)
    }
    if (model.maxOutputTokens !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置单次最大输出。', `${path}.models[${modelIndex}].maxOutputTokens`)
      }
      if (!Number.isSafeInteger(model.maxOutputTokens) || (model.maxOutputTokens as number) <= 0 || (model.maxOutputTokens as number) > 10_000_000) {
        throw new ModelGatewayImportError('必须为 1–10000000 之间的正整数 token 数。', `${path}.models[${modelIndex}].maxOutputTokens`)
      }
    }
    let capabilities: ModelGatewayModelCapabilitiesInput | undefined
    if (model.capabilities !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置能力开关。', `${path}.models[${modelIndex}].capabilities`)
      }
      const capObj = object(model.capabilities, objectKeys.capabilities, `${path}.models[${modelIndex}].capabilities`)
      const parsedCaps: ModelGatewayModelCapabilitiesInput = {}
      for (const capKey of ['vision', 'thinking', 'toolCalling', 'streamUsage'] as const) {
        if (capObj[capKey] === undefined) continue
        if (typeof capObj[capKey] !== 'boolean') {
          throw new ModelGatewayImportError('能力开关必须是布尔值。', `${path}.models[${modelIndex}].capabilities.${capKey}`)
        }
        parsedCaps[capKey] = capObj[capKey]
      }
      if (Object.keys(parsedCaps).length) capabilities = parsedCaps
    }
    if (model.defaultTemperature !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置默认温度。', `${path}.models[${modelIndex}].defaultTemperature`)
      }
      if (typeof model.defaultTemperature !== 'number' || !Number.isFinite(model.defaultTemperature) || model.defaultTemperature < 0 || model.defaultTemperature > 2) {
        throw new ModelGatewayImportError('默认温度须为 0 至 2 之间的数字。', `${path}.models[${modelIndex}].defaultTemperature`)
      }
    }
    let defaultReasoningEffort: ModelReasoningEffort | undefined
    if (model.defaultReasoningEffort !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置默认思考强度。', `${path}.models[${modelIndex}].defaultReasoningEffort`)
      }
      const normalized = normalizeReasoningEffort(model.defaultReasoningEffort)
      if (!normalized) {
        throw new ModelGatewayImportError('默认思考强度须为 1–64 位字母、数字或 . _ : - 组成的标识。', `${path}.models[${modelIndex}].defaultReasoningEffort`)
      }
      defaultReasoningEffort = normalized
    }
    let supportedReasoningEfforts: string[] | undefined
    if (model.supportedReasoningEfforts !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置可选思考档位列表。', `${path}.models[${modelIndex}].supportedReasoningEfforts`)
      }
      try {
        const validated = validateSupportedReasoningEfforts(model.supportedReasoningEfforts)
        if (validated.length > 0) supportedReasoningEfforts = validated
      } catch (err) {
        throw new ModelGatewayImportError(err instanceof Error ? err.message : '可选思考档位列表无效。', `${path}.models[${modelIndex}].supportedReasoningEfforts`)
      }
    }
    let ultraReasoningEffort: ModelReasoningEffort | undefined
    if (model.ultraReasoningEffort !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置 ultra 对应的推理档位。', `${path}.models[${modelIndex}].ultraReasoningEffort`)
      }
      try {
        ultraReasoningEffort = parseUltraReasoningEffort(String(model.ultraReasoningEffort)) ?? undefined
      } catch (err) {
        throw new ModelGatewayImportError(err instanceof Error ? err.message : 'ultra 对应的推理档位无效。', `${path}.models[${modelIndex}].ultraReasoningEffort`)
      }
    }
    let extraParams: Record<string, unknown> | undefined
    if (model.extraParams !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError('仅对话模型可设置附加请求参数。', `${path}.models[${modelIndex}].extraParams`)
      }
      if (!model.extraParams || typeof model.extraParams !== 'object' || Array.isArray(model.extraParams)) {
        throw new ModelGatewayImportError('附加请求参数必须是对象。', `${path}.models[${modelIndex}].extraParams`)
      }
      try {
        extraParams = parseChatExtraParams(JSON.stringify(model.extraParams)) ?? undefined
      } catch (err) {
        throw new ModelGatewayImportError(err instanceof Error ? err.message : '附加请求参数无效。', `${path}.models[${modelIndex}].extraParams`)
      }
    }
    return {
      modelId,
      ...(modelKind ? { modelKind } : image ? { modelKind: 'image' } : {}),
      ...(model.displayName !== undefined ? { displayName: model.displayName.trim() } : {}),
      ...(host === null || typeof host === 'string' ? { imageHostModel: host } : {}),
      ...(mediaConfig ? { mediaConfig } : {}),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow as number } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens as number } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(model.defaultTemperature !== undefined ? { defaultTemperature: model.defaultTemperature as number } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts } : {}),
      ...(ultraReasoningEffort !== undefined ? { ultraReasoningEffort } : {}),
      ...(extraParams ? { extraParams } : {})
    }
  })
  for (const [modelIndex, model] of models.entries()) {
    const issue = imageHostProblem(model.modelId, model.imageHostModel, models)
    if (issue) throw new ModelGatewayImportError(issue, `${path}.models[${modelIndex}].imageHostModel`)
  }
  return {
    key: source.key,
    name,
    apiFormat: source.apiFormat as ModelGatewayApiFormat,
    baseUrl: normalizeGatewayBaseUrl(source.baseUrl, `${path}.baseUrl`, preview || source.allowInsecureHttp === true),
    ...(!preview && source.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    auth: { type: auth.type as ModelGatewayAuthType, ...(headers.length ? { requiredHeaders: [...headerSet].sort() } : {}) },
    models
  }
}

/** 预览只允许读出 HTTP 地址；文件里的许可永远不能代替用户在当前窗口的确认。 */
function readGatewayDocument(value: unknown, stage: 'preview' | 'request'): ModelGatewayDocument {
  const root = object(value, objectKeys.root, '配置文件')
  if (root.kind !== 'aether-model-gateways') {
    throw new ModelGatewayImportError('kind 必须是 aether-model-gateways。', 'kind')
  }
  if (root.schemaVersion !== 1 || !Number.isInteger(root.schemaVersion)) {
    throw new ModelGatewayImportError('仅支持版本 1，请升级客户端或使用对应版本的配置。', 'schemaVersion')
  }
  if (!Array.isArray(root.gateways) || !root.gateways.length || root.gateways.length > MODEL_GATEWAY_LIMIT) {
    throw new ModelGatewayImportError(`须包含 1–${MODEL_GATEWAY_LIMIT} 个网关。`, 'gateways')
  }
  const gateways = root.gateways.map((entry, index) => normalizeGateway(entry, index, stage === 'preview'))
  if (gateways.reduce((count, gateway) => count + gateway.models.length, 0) > IMPORTED_MODELS_LIMIT) {
    throw new ModelGatewayImportError(`最多包含 ${IMPORTED_MODELS_LIMIT} 个模型。`, 'gateways')
  }
  const seen = new Map<string, number>()
  gateways.forEach((gateway, index) => {
    const previous = seen.get(gateway.key)
    if (previous !== undefined) {
      throw new ModelGatewayImportError(`网关标识 ${gateway.key} 在第 ${previous + 1} 和第 ${index + 1} 项重复。请合并这两条配置，或为其中一条使用不同标识。`, 'gateways')
    }
    seen.set(gateway.key, index)
  })
  return { kind: 'aether-model-gateways', schemaVersion: 1, gateways }
}

export function parseModelGatewayDraft(value: unknown): ModelGatewayDocument {
  return readGatewayDocument(value, 'preview')
}

export function parseModelGatewayDocument(value: unknown): ModelGatewayDocument {
  return readGatewayDocument(value, 'request')
}

export interface CodexGatewayImport {
  document: ModelGatewayDocument
  credentials: ModelGatewayCredentials
}

/** A file can describe an HTTP endpoint, but cannot authorize sending credentials to it. */
export function parseCodexGatewayConfig(source: string, catalog?: readonly CodexCatalogModel[]): CodexGatewayImport {
  if (new TextEncoder().encode(source).byteLength > MODEL_GATEWAY_FILE_LIMIT_BYTES) throw new ModelGatewayImportError('配置文件不能超过 512 KiB。')
  const provider = readActiveCodexGateway(source)
  if (provider.catalogReference && !catalog) throw new ModelGatewayImportError('请先选择配置引用的模型清单，再确认导入。')
  if (!provider.catalogReference && catalog) throw new ModelGatewayImportError('这份配置没有引用模型清单，请重新选择配置。')

  const models: ModelGatewayInput['models'] = []
  const current = provider.model
  const currentEntry = current ? catalog?.find(entry => entry.slug === current) : undefined
  // Only a user-selected conversation model can supply a real host. List order or the ability to read images says nothing about tool execution.
  const conversation = current && !isImageModel({ modelId: current, modelKind: currentEntry?.modelKind }) && !currentEntry?.nonTextOutput
    && (currentEntry?.modelKind === 'chat' || !/^(?:whisper-|tts-|(?:.+-)?(?:mini-)?tts(?:-|$)|text-embedding-|(?:omni|text)-moderation-)/i.test(current))
  const host = provider.usesResponses && conversation && currentEntry?.supportedInApi !== false ? current : undefined
  const add = (modelId: string, entry?: CodexCatalogModel): void => {
    const identity = { modelId, ...(entry?.modelKind ? { modelKind: entry.modelKind } : {}) }
    const chatModel = isChatModel(identity) && !entry?.nonTextOutput
    const isActive = modelId === current
    const supportsThinking = chatModel && Boolean(entry?.supportsThinking || (isActive && provider.reasoningPreference === 'on'))
    const defaultReasoningEffort = !chatModel
      ? undefined
      : isActive && provider.reasoningPreference === 'off'
        ? (supportsThinking ? 'none' : undefined)
        : (isActive ? provider.reasoningEffort : undefined) ?? entry?.defaultReasoningEffort
    const baseSupportedEfforts = chatModel ? (entry?.supportedReasoningEfforts ?? []) : []
    const supportedReasoningEfforts = chatModel
      ? (() => {
          const merged = [...baseSupportedEfforts]
          if (
            isActive
            && provider.reasoningEffort
            && merged.length > 0
            && !merged.includes(provider.reasoningEffort)
            && merged.length < SUPPORTED_REASONING_EFFORTS_MAX_ITEMS
          ) {
            merged.push(provider.reasoningEffort)
          }
          return merged.length > 0 ? merged : undefined
        })()
      : undefined
    models.push({
      ...identity,
      ...(entry?.displayName ? { displayName: entry.displayName } : {}),
      ...(host && isImageModel(identity) ? { imageHostModel: host } : {}),
      ...(supportsThinking ? { capabilities: { thinking: true } } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts ? { supportedReasoningEfforts } : {}),
      ...(entry?.ultraReasoningEffort ? { ultraReasoningEffort: entry.ultraReasoningEffort } : {})
    })
  }
  // An explicitly configured model remains selectable even if hidden from the default picker.
  // A catalog's explicit “not supported in API” also applies to an API gateway's active model.
  if (current && currentEntry?.supportedInApi !== false) add(current, currentEntry)
  for (const item of catalog ?? []) {
    if (item.slug !== current && item.supportedInApi !== false && (!item.visibility || item.visibility === 'list')) add(item.slug, item)
  }
  if (!models.length) throw new ModelGatewayImportError(catalog ? '模型清单中没有可通过此 API 网关导入的模型。' : '配置中没有指定 model，也没有引用模型清单。')
  const key = 'codex-' + provider.providerId.toLowerCase().replaceAll('_', '-')
  const headers = Object.keys(provider.headers)
  const document = parseModelGatewayDraft({
    kind: 'aether-model-gateways', schemaVersion: 1,
    gateways: [{ key, name: provider.name, apiFormat: 'openai-responses', baseUrl: provider.baseUrl,
      auth: { type: 'bearer', ...(headers.length ? { requiredHeaders: headers } : {}) }, models }]
  })
  const checked = validateModelGatewaySecrets(document.gateways[0], { apiKey: provider.apiKey, extraHeaders: provider.headers })
  return { document, credentials: { [key]: { ...checked, apiKey: provider.apiKey } } }
}

/** 解析的文件内容只进入内存草稿；不会读取路径、自动目录或任何密钥存储。 */
export function parseModelGatewayFileText(source: string): ModelGatewayDocument {
  if (new TextEncoder().encode(source).byteLength > MODEL_GATEWAY_FILE_LIMIT_BYTES) {
    throw new ModelGatewayImportError('配置文件不能超过 512 KiB。')
  }
  let value: unknown
  try { value = JSON.parse(source) } catch { throw new ModelGatewayImportError('不是有效的 JSON 配置文件。') }
  return parseModelGatewayDraft(value)
}

export function validateModelGatewaySecrets(input: ModelGatewayInput, secrets?: ModelGatewaySecrets, preserveApiKey = false): ModelGatewaySecrets {
  const result: ModelGatewaySecrets = {}
  if (secrets?.apiKey !== undefined) {
    if (typeof secrets.apiKey !== 'string' || !secrets.apiKey.trim() ||
      (preserveApiKey ? secrets.apiKey : secrets.apiKey.trim()).length > 4096 || /[\r\n\u0000]/.test(secrets.apiKey)) {
      throw new ModelGatewayImportError('API Key 须为 1–4096 个字符，不能含换行。', 'credentials.apiKey')
    }
    if (input.auth.type === 'none') throw new ModelGatewayImportError('无鉴权网关不需要 API Key。', 'credentials.apiKey')
    result.apiKey = preserveApiKey ? secrets.apiKey : secrets.apiKey.trim()
  }
  if (secrets?.extraHeaders !== undefined) {
    if (!secrets.extraHeaders || typeof secrets.extraHeaders !== 'object' || Array.isArray(secrets.extraHeaders)) {
      throw new ModelGatewayImportError('附加请求头格式无效。', 'credentials.extraHeaders')
    }
    const expected = new Set(input.auth.requiredHeaders ?? [])
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(secrets.extraHeaders)) {
      const key = name.toLowerCase()
      if (!expected.has(key)) throw new ModelGatewayImportError('附加头未在配置中声明。', 'credentials.extraHeaders')
      if (Object.hasOwn(headers, key)) throw new ModelGatewayImportError('请求头名称不能重复（不区分大小写）。', 'credentials.extraHeaders')
      if (input.apiFormat === 'openai-responses') {
        if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
          throw new ModelGatewayImportError('附加头的值无效。', 'credentials.extraHeaders')
        }
        headers[key] = value
      } else {
        try { headers[key] = requestHeaderValue(value) }
        catch (error) { throw new ModelGatewayImportError((error as Error).message, 'credentials.extraHeaders') }
      }
    }
    if (Object.keys(headers).length) result.extraHeaders = headers
  }
  return result
}

export function isImagesOnlyGateway(gateway: ModelGatewayInput): boolean {
  return gateway.apiFormat !== 'openai-responses' && gateway.models.length > 0
    && gateway.models.every(model => isImageModel(model) && !model.imageHostModel)
}

export function gatewayHttpImportProblem(gateway: ModelGatewayInput, mode: EngineMode, consent: Record<string, boolean>): string | null {
  if (!gateway.baseUrl.startsWith('http:')) return null
  if (mode === 'remote') return '远端引擎不能使用 HTTP 网关。请改用 HTTPS 地址，或切换到本机引擎。'
  return consent[gateway.key] === true ? null : `请先确认信任「${gateway.name}」的内网地址。`
}

export function buildModelGatewayImportRequest(
  document: ModelGatewayDocument,
  credentials: ModelGatewayCredentials,
  models: ModelGatewayModelSelection,
  insecureConsent: Record<string, boolean> = {},
  mode: EngineMode = 'embedded',
  imageHostEdits: GatewayImageHostEdits = new Map(),
  headerDrafts: GatewayHeaderDraft = new Map(),
  contextWindowEdits: GatewayContextWindowEdits = new Map(),
  importSource?: ModelGatewayImportRequest['importSource']
): ModelGatewayImportRequest {
  const localCodex = mode === 'embedded' && importSource === 'codex-toml'
  const draft = parseModelGatewayDraft(document)
  const gateways: ModelGatewayInput[] = []
  const selected: ModelGatewayModelSelection = {}
  const checkedCredentials: ModelGatewayCredentials = {}
  for (const gateway of draft.gateways) {
    const ids = Object.hasOwn(models, gateway.key) ? models[gateway.key] : []
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !gateway.models.some(model => model.modelId === id))) {
      throw new ModelGatewayImportError('所选模型不属于对应网关或存在重复。', `models.${gateway.key}`)
    }
    // 引擎会在缺少 modelIds 时导入该网关的所有模型，因此未选网关必须从文档中省略。
    if (!ids.length) continue
    const problem = gatewayHttpImportProblem(gateway, mode, insecureConsent)
    if (problem) throw new ModelGatewayImportError(problem)
    // Legacy engines validate the whole submitted catalog. An unselected image or a redundant
    // chat marker must not prevent importing the user's selected, ordinary conversation models.
    const included = new Set(ids)
    const selectedModels = gateway.models.filter(model => included.has(model.modelId)).map(model => {
      const host = imageHostEdits.get(gatewayModelKey(gateway.key, model.modelId))
      const context = contextWindowEdits.get(gatewayModelKey(gateway.key, model.modelId)) ?? ''
      const contextWindow = context.trim() ? parseContextWindow(context) : null
      if (contextWindow !== null && !isChatModel(model)) throw new ModelGatewayImportError('仅对话模型可设置上下文窗口。', model.modelId)
      const withContext = contextWindow === null ? model : { ...model, contextWindow }
      if (host !== undefined && isImageModel(model)) {
        const problem = imageHostProblem(model.modelId, host, gateway.models)
        if (problem) throw new ModelGatewayImportError(problem, model.modelId)
        return { ...withContext, imageHostModel: host }
      }
      if (model.modelKind !== 'chat' || isImageModel({ modelId: model.modelId })) return withContext
      const { modelKind: _redundant, ...chat } = withContext
      return chat
    })
    const additions = headerDrafts.get(gateway.key) ?? []
    if (additions.length && !isImagesOnlyGateway(gateway)) throw new ModelGatewayImportError('只能为 Images API 网关添加额外的请求头。')
    const names = new Set(gateway.auth.requiredHeaders ?? [])
    const values = new Map<string, string>()
    for (const row of additions) {
      const name = requestHeaderName(row.name.trim())
      if (names.has(name)) throw new ModelGatewayImportError('请求头名称不能重复（不区分大小写）。')
      names.add(name)
      values.set(name, requestHeaderValue(row.value))
    }
    if (names.size > imageHeaderLimit) throw new ModelGatewayImportError('最多配置 16 个自定义请求头。')
    const submitted = { ...gateway, models: selectedModels,
      auth: { ...gateway.auth, ...(names.size ? { requiredHeaders: [...names].sort() } : {}) },
      ...(gateway.baseUrl.startsWith('http:') ? { allowInsecureHttp: true } : {}) }
    if (submitted.apiFormat !== 'openai-responses' && !isImagesOnlyGateway(submitted)) {
      throw new ModelGatewayImportError('此网关只能导入使用图像接口（Images API）的模型。')
    }
    gateways.push(submitted)
    selected[gateway.key] = [...ids]
    const draftCredential = credentials[gateway.key]
    const extraHeaders = Object.fromEntries([
      ...Object.entries(draftCredential?.extraHeaders ?? {}).filter(([, value]) => value !== ''),
      ...values
    ])
    const credential = validateModelGatewaySecrets(submitted, {
      apiKey: draftCredential?.apiKey === '' ? undefined : draftCredential?.apiKey,
      extraHeaders
    }, localCodex)
    if (credential.apiKey || credential.extraHeaders) checkedCredentials[gateway.key] = credential
  }
  if (!gateways.length) throw new ModelGatewayImportError('请至少选择一个模型。')
  return { document: parseModelGatewayDocument({ ...draft, gateways }), credentials: checkedCredentials, models: selected,
    ...(localCodex ? { importSource } : {}) }
}
