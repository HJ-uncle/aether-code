import type { McpElicitationWireEvent, McpServerWireEvent } from '@shared/ipc'

export type McpElicitationFieldType = 'string' | 'number' | 'integer' | 'boolean'

export interface McpElicitationEnumOption {
  value: string | number | boolean
  label: string
}

export interface McpElicitationField {
  name: string
  type: McpElicitationFieldType
  title: string
  description?: string
  required: boolean
  defaultValue?: string | number | boolean
  enumOptions?: McpElicitationEnumOption[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  format?: string
}

export type McpElicitationDraftValues = Record<string, string | boolean>

export type McpElicitationValidationResult =
  | { ok: true; content: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string>; summary: string }

export interface McpProgressNotice {
  key: string
  serverId: string
  serverName?: string
  toolCallId?: string
  progressToken?: string | number
  progress?: number
  total?: number
  message?: string
  updatedAt: number
}

export interface McpServerNotice {
  id: string
  kind: McpServerWireEvent['kind']
  serverId: string
  serverName?: string
  message: string
  uri?: string
  level?: string
  logger?: string
  updatedAt: number
}

export interface McpEventState {
  progressByKey: Record<string, McpProgressNotice>
  latestNotice: McpServerNotice | null
  toolsChangedVersion: number
}

export const EMPTY_MCP_EVENT_STATE: McpEventState = {
  progressByKey: {},
  latestNotice: null,
  toolsChangedVersion: 0
}

const MAX_PROGRESS_ITEMS = 6
const SURFACED_LOG_LEVELS = new Set(['warning', 'warn', 'error', 'critical', 'alert', 'emergency'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

export function reduceMcpElicitations(
  current: McpElicitationWireEvent[],
  event: McpElicitationWireEvent
): McpElicitationWireEvent[] {
  if (!event || !event.requestId) return current
  if (event.phase === 'resolved' || event.phase === 'cancelled') {
    return removeMcpElicitation(current, event.requestId)
  }
  const index = current.findIndex((item) => item.requestId === event.requestId)
  if (index === -1) return [...current, event]
  const next = current.slice()
  next[index] = event
  return next
}

export function removeMcpElicitation(
  current: McpElicitationWireEvent[],
  requestId: string
): McpElicitationWireEvent[] {
  const index = current.findIndex((item) => item.requestId === requestId)
  if (index === -1) return current
  return current.filter((item) => item.requestId !== requestId)
}

export function pruneExpiredMcpElicitations(
  current: McpElicitationWireEvent[],
  now = Date.now()
): McpElicitationWireEvent[] {
  if (current.length === 0) return current
  let changed = false
  const next = current.filter((item) => {
    const expired = typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt <= now
    if (expired) changed = true
    return !expired
  })
  return changed ? next : current
}

export function cleanupMcpElicitationsOnStreamEnd(
  current: McpElicitationWireEvent[],
  now = Date.now()
): McpElicitationWireEvent[] {
  if (current.length === 0) return current
  const kept = current.filter(
    (item) => typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt > now
  )
  return kept.length === current.length ? current : kept
}

export function reduceMcpServerEvent(
  state: McpEventState,
  event: McpServerWireEvent,
  now = Date.now()
): McpEventState {
  if (!event || !event.serverId) return state
  const label = event.serverName?.trim() || event.serverId

  if (event.kind === 'progress') {
    const key = event.toolCallId
      || (event.progressToken !== undefined ? `${event.serverId}:${String(event.progressToken)}` : event.serverId)
    const updated: Record<string, McpProgressNotice> = {
      ...state.progressByKey,
      [key]: {
        key,
        serverId: event.serverId,
        serverName: event.serverName,
        toolCallId: event.toolCallId,
        progressToken: event.progressToken,
        progress: typeof event.progress === 'number' ? event.progress : undefined,
        total: typeof event.total === 'number' ? event.total : undefined,
        message: event.message,
        updatedAt: now
      }
    }
    const keys = Object.keys(updated)
    if (keys.length > MAX_PROGRESS_ITEMS) {
      keys
        .sort((a, b) => (updated[a]?.updatedAt ?? 0) - (updated[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_PROGRESS_ITEMS)
        .forEach((oldKey) => {
          delete updated[oldKey]
        })
    }
    return { ...state, progressByKey: updated }
  }

  if (event.kind === 'tools_changed') {
    return {
      ...state,
      toolsChangedVersion: state.toolsChangedVersion + 1,
      latestNotice: {
        id: `${event.kind}:${event.serverId}:${now}`,
        kind: event.kind,
        serverId: event.serverId,
        serverName: event.serverName,
        message: `${label} 工具列表已更新`,
        updatedAt: now
      }
    }
  }

  if (event.kind === 'resources_changed') {
    return {
      ...state,
      latestNotice: {
        id: `${event.kind}:${event.serverId}:${now}`,
        kind: event.kind,
        serverId: event.serverId,
        serverName: event.serverName,
        message: `${label} 资源列表已更新`,
        updatedAt: now
      }
    }
  }

  if (event.kind === 'prompts_changed') {
    return {
      ...state,
      latestNotice: {
        id: `${event.kind}:${event.serverId}:${now}`,
        kind: event.kind,
        serverId: event.serverId,
        serverName: event.serverName,
        message: `${label} 提示词列表已更新`,
        updatedAt: now
      }
    }
  }

  if (event.kind === 'resource_updated') {
    return {
      ...state,
      latestNotice: {
        id: `${event.kind}:${event.serverId}:${now}`,
        kind: event.kind,
        serverId: event.serverId,
        serverName: event.serverName,
        uri: event.uri,
        message: event.uri ? `${label} 资源已更新：${event.uri}` : `${label} 资源已更新`,
        updatedAt: now
      }
    }
  }

  if (event.kind === 'log') {
    const level = (event.level || '').toLowerCase()
    const text = event.message?.trim()
    if (!text || !SURFACED_LOG_LEVELS.has(level)) return state
    return {
      ...state,
      latestNotice: {
        id: `${event.kind}:${event.serverId}:${now}`,
        kind: event.kind,
        serverId: event.serverId,
        serverName: event.serverName,
        level: event.level,
        logger: event.logger,
        message: `${label}：${text}`,
        updatedAt: now
      }
    }
  }

  return state
}

function extractEnumOptions(prop: Record<string, unknown>): McpElicitationEnumOption[] | undefined {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const names = Array.isArray(prop.enumNames) ? prop.enumNames : []
    const options: McpElicitationEnumOption[] = []
    prop.enum.forEach((raw, idx) => {
      if (!isPrimitive(raw)) return
      const label = typeof names[idx] === 'string' && names[idx].trim() ? names[idx].trim() : String(raw)
      options.push({ value: raw, label })
    })
    return options.length > 0 ? options : undefined
  }
  const variants = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.anyOf) ? prop.anyOf : null
  if (variants && variants.length > 0) {
    const options: McpElicitationEnumOption[] = []
    variants.forEach((item) => {
      if (!isRecord(item) || !isPrimitive(item.const)) return
      const label = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : String(item.const)
      options.push({ value: item.const, label })
    })
    return options.length > 0 ? options : undefined
  }
  return undefined
}

function resolveFieldType(prop: Record<string, unknown>, enumOptions?: McpElicitationEnumOption[]): McpElicitationFieldType {
  const rawType = typeof prop.type === 'string'
    ? prop.type
    : Array.isArray(prop.type)
      ? prop.type.find((t): t is string => typeof t === 'string' && t !== 'null')
      : undefined
  if (rawType === 'boolean' || rawType === 'integer' || rawType === 'number' || rawType === 'string') {
    return rawType
  }
  if (enumOptions && enumOptions.length > 0) {
    const sample = enumOptions[0].value
    if (typeof sample === 'boolean') return 'boolean'
    if (typeof sample === 'number') return Number.isInteger(sample) ? 'integer' : 'number'
  }
  return 'string'
}

function extractDefaultValue(
  prop: Record<string, unknown>,
  type: McpElicitationFieldType
): string | number | boolean | undefined {
  const raw = prop.default
  if (raw === undefined || raw === null) return undefined
  if (type === 'boolean') return typeof raw === 'boolean' ? raw : undefined
  if (type === 'integer') return typeof raw === 'number' && Number.isInteger(raw) ? raw : undefined
  if (type === 'number') return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
  return typeof raw === 'string' ? raw : isPrimitive(raw) ? String(raw) : undefined
}

export function parseMcpElicitationSchema(schema?: Record<string, unknown>): McpElicitationField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return []
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : []
  )
  const fields: McpElicitationField[] = []
  for (const [name, rawProp] of Object.entries(schema.properties)) {
    if (!isRecord(rawProp)) continue
    const enumOptions = extractEnumOptions(rawProp)
    const type = resolveFieldType(rawProp, enumOptions)
    const title = typeof rawProp.title === 'string' && rawProp.title.trim() ? rawProp.title.trim() : name
    const description = typeof rawProp.description === 'string' && rawProp.description.trim()
      ? rawProp.description.trim()
      : undefined
    const defaultValue = extractDefaultValue(rawProp, type)
    fields.push({
      name,
      type,
      title,
      description,
      required: requiredSet.has(name),
      defaultValue,
      enumOptions,
      minimum: typeof rawProp.minimum === 'number' ? rawProp.minimum : undefined,
      maximum: typeof rawProp.maximum === 'number' ? rawProp.maximum : undefined,
      minLength: typeof rawProp.minLength === 'number' ? rawProp.minLength : undefined,
      maxLength: typeof rawProp.maxLength === 'number' ? rawProp.maxLength : undefined,
      format: typeof rawProp.format === 'string' ? rawProp.format : undefined
    })
  }
  return fields
}

export function buildInitialElicitationValues(fields: McpElicitationField[]): McpElicitationDraftValues {
  const initial: McpElicitationDraftValues = {}
  for (const field of fields) {
    if (field.type === 'boolean' && !field.enumOptions) {
      initial[field.name] = typeof field.defaultValue === 'boolean' ? field.defaultValue : false
    } else if (field.defaultValue !== undefined) {
      initial[field.name] = String(field.defaultValue)
    } else {
      initial[field.name] = ''
    }
  }
  return initial
}

export function validateAndConvertElicitationForm(
  fields: McpElicitationField[],
  draftValues: McpElicitationDraftValues
): McpElicitationValidationResult {
  const content: Record<string, unknown> = {}
  const fieldErrors: Record<string, string> = {}

  for (const field of fields) {
    const raw = draftValues[field.name]

    if (field.enumOptions && field.enumOptions.length > 0) {
      const str = typeof raw === 'string' ? raw : raw === undefined ? '' : String(raw)
      if (str === '') {
        if (field.required) fieldErrors[field.name] = '请选择一项'
        continue
      }
      const matched = field.enumOptions.find((opt) => String(opt.value) === str)
      if (!matched) {
        fieldErrors[field.name] = '选项值无效，请重新选择'
        continue
      }
      content[field.name] = matched.value
      continue
    }

    if (field.type === 'boolean') {
      if (typeof raw === 'boolean') {
        content[field.name] = raw
      } else if (raw === 'true' || raw === 'false') {
        content[field.name] = raw === 'true'
      } else if (field.required) {
        fieldErrors[field.name] = '此项为必填项'
      } else {
        content[field.name] = false
      }
      continue
    }

    if (field.type === 'number' || field.type === 'integer') {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (trimmed === '') {
        if (field.required) fieldErrors[field.name] = '此项为必填项'
        continue
      }
      const num = Number(trimmed)
      if (!Number.isFinite(num)) {
        fieldErrors[field.name] = field.type === 'integer' ? '请输入有效整数' : '请输入有效数字'
        continue
      }
      if (field.type === 'integer' && !Number.isInteger(num)) {
        fieldErrors[field.name] = '请输入整数'
        continue
      }
      if (field.minimum !== undefined && num < field.minimum) {
        fieldErrors[field.name] = `不能小于 ${field.minimum}`
        continue
      }
      if (field.maximum !== undefined && num > field.maximum) {
        fieldErrors[field.name] = `不能大于 ${field.maximum}`
        continue
      }
      content[field.name] = num
      continue
    }

    // string
    const text = typeof raw === 'string' ? raw : ''
    if (text.trim() === '') {
      if (field.required) fieldErrors[field.name] = '此项为必填项'
      continue
    }
    if (field.minLength !== undefined && text.length < field.minLength) {
      fieldErrors[field.name] = `至少需要 ${field.minLength} 个字符`
      continue
    }
    if (field.maxLength !== undefined && text.length > field.maxLength) {
      fieldErrors[field.name] = `不能超过 ${field.maxLength} 个字符`
      continue
    }
    content[field.name] = text
  }

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      fieldErrors,
      summary: '请修正标注错误的字段后再提交'
    }
  }
  return { ok: true, content }
}
