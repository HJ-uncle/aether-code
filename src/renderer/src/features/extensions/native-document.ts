/** A small JSON UI vocabulary; no HTML, expressions, imports or executable host code. */
export type NativeStreamCapability = 'ai.run' | 'agents.manage'

export type NativeAction =
  | { command: string; args?: Record<string, unknown>; resultTarget?: string; tool?: never; stream?: never }
  | { tool: string; args?: Record<string, unknown>; resultTarget?: string; command?: never; stream?: never }
  | {
      stream: NativeStreamCapability
      args?: Record<string, unknown>
      target: string
      statusTarget?: string
      finalTarget?: string
      append?: boolean
      command?: never
      tool?: never
    }

export interface NativeStreamStatus {
  phase: 'idle' | 'streaming' | 'waiting' | 'completed' | 'cancelled' | 'error'
  runId?: string
  model?: string
  activeTool?: string
  error?: string
  updatedAt: number
}

export interface NativeVisibleWhen {
  stateKey: string
  equals?: string | number | boolean
  truthy?: boolean
}

export interface NativeTableColumn {
  key: string
  title: string
  width?: string
}

export interface NativeDetailField {
  label: string
  path: string
}

export interface NativeTabItem {
  id: string
  label: string
  content: NativeNode
}

export type NativeNodeType =
  | 'text' | 'heading' | 'stack' | 'row' | 'divider' | 'button' | 'input' | 'textarea' | 'select' | 'checkbox' | 'card' | 'image' | 'markdown'
  | 'list' | 'table' | 'detail' | 'tabs' | 'badge' | 'progress' | 'actionPanel' | 'streamMarkdown'

export interface NativeNode {
  type: NativeNodeType
  id?: string
  text?: string
  textFrom?: string
  label?: string
  value?: string | number | boolean
  valueFrom?: string
  bind?: string
  placeholder?: string
  options?: Array<{ label: string; value: string }>
  children?: NativeNode[]
  action?: NativeAction
  itemAction?: NativeAction
  variant?: 'primary' | 'secondary' | 'danger' | 'neutral' | 'info' | 'success' | 'warning'
  src?: string
  alt?: string
  visibleWhen?: NativeVisibleWhen
  itemsFrom?: string
  rowsFrom?: string
  titleKey?: string
  subtitleKey?: string
  badgeKey?: string
  searchable?: boolean
  emptyText?: string
  columns?: NativeTableColumn[]
  fields?: NativeDetailField[]
  tabs?: NativeTabItem[]
  max?: number
  statusFrom?: string
  cancellable?: boolean
}

export type NativeDocument =
  | { version: 1; root: NativeNode }
  | { version: 2; initialState?: Record<string, unknown>; onMount?: NativeAction; root: NativeNode }

export interface NativeFragmentDocument {
  version: 2
  initialState?: Record<string, unknown>
  root: NativeNode
}

export interface DiffAnnotationItem {
  side: 'modified' | 'original'
  line: number
  severity: 'info' | 'warning' | 'error'
  badge: string
  message: string
  command?: string
  args?: Record<string, unknown>
  pluginId: string
  contributionId: string
}

export const MAX_FRAGMENT_NODES = 64
export const MAX_FRAGMENT_DEPTH = 8
const MAX_FRAGMENT_IMAGE_DATA_URL_LEN = 90_000
export const MAX_DIFF_ANNOTATIONS = 50

export const COMMON_FENCE_LANGUAGES = new Set([
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'python', 'go', 'rs', 'rust', 'java', 'kt', 'kotlin',
  'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'csharp', 'rb', 'ruby', 'php', 'swift', 'scala', 'dart',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'powershell', 'bat', 'cmd',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'xml', 'ini', 'sql', 'graphql', 'dockerfile', 'makefile',
  'css', 'scss', 'less', 'html', 'htm', 'svg', 'md', 'markdown', 'diff', 'patch', 'text', 'txt', 'plain',
])

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SAFE_BIND_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
const SAFE_PATH_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){0,5}$/
const MAX_V2_NODES = 512

const v1Types = new Set(['text', 'heading', 'stack', 'row', 'divider', 'button', 'input', 'textarea', 'select', 'checkbox', 'card', 'image', 'markdown'])
const v2Types = new Set([...v1Types, 'list', 'table', 'detail', 'tabs', 'badge', 'progress', 'actionPanel', 'streamMarkdown'])
const v1Fields = new Set(['type', 'id', 'text', 'label', 'value', 'bind', 'placeholder', 'options', 'children', 'action', 'variant', 'src', 'alt'])
const v2Fields = new Set([
  ...v1Fields, 'textFrom', 'valueFrom', 'itemAction', 'visibleWhen',
  'itemsFrom', 'rowsFrom', 'titleKey', 'subtitleKey', 'badgeKey', 'searchable', 'emptyText',
  'columns', 'fields', 'tabs', 'max', 'statusFrom', 'cancellable',
])
const v1Variants = new Set(['primary', 'secondary', 'danger'])
const v2Variants = new Set(['primary', 'secondary', 'danger', 'neutral', 'info', 'success', 'warning'])
const fragmentTypes = new Set([
  'text', 'heading', 'stack', 'row', 'divider', 'button', 'card', 'image', 'markdown',
  'list', 'table', 'detail', 'tabs', 'badge', 'progress', 'actionPanel',
])
const fragmentFields = new Set([
  'type', 'id', 'text', 'textFrom', 'label', 'value', 'valueFrom', 'children', 'action', 'itemAction',
  'variant', 'src', 'alt', 'visibleWhen', 'itemsFrom', 'rowsFrom', 'titleKey', 'subtitleKey', 'badgeKey',
  'emptyText', 'columns', 'fields', 'tabs', 'max',
])

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

export function isSafeNativeStatePath(path: string): boolean {
  return SAFE_PATH_RE.test(path) && path.split('.').every(seg => !FORBIDDEN_KEYS.has(seg))
}

export function readSafeStatePath(source: unknown, path: string | undefined): unknown {
  if (!path || !isSafeNativeStatePath(path)) return undefined
  let current: unknown = source
  for (const segment of path.split('.')) {
    if (!record(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

export function setSafeStatePath(state: Record<string, unknown>, path: string, nextValue: unknown): Record<string, unknown> {
  if (!isSafeNativeStatePath(path)) return state
  const segments = path.split('.')
  const root: Record<string, unknown> = { ...state }
  let cursor = root
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    const existing = cursor[seg]
    cursor[seg] = record(existing) ? { ...existing } : {}
    cursor = cursor[seg] as Record<string, unknown>
  }
  cursor[segments[segments.length - 1]] = nextValue
  return root
}

export function evaluateVisibleWhen(rule: NativeVisibleWhen | undefined, state: Record<string, unknown>): boolean {
  if (!rule) return true
  const val = readSafeStatePath(state, rule.stateKey)
  if (rule.equals !== undefined) return val === rule.equals
  if (rule.truthy !== undefined) return Boolean(val) === rule.truthy
  return Boolean(val)
}

function validateArgs(args: unknown): void {
  const pending: Array<{ value: unknown; exit?: boolean }> = [{ value: args }], ancestors = new Set<object>()
  while (pending.length) {
    const { value, exit } = pending.pop()!
    if (!value || typeof value !== 'object') continue
    if (exit) { ancestors.delete(value); continue }
    if (ancestors.has(value)) throw new Error('原生动作参数不能循环引用。')
    ancestors.add(value); pending.push({ value, exit: true })
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error('原生动作参数包含保留字段。')
      pending.push({ value: item })
    }
  }
}

function validateAction(action: unknown, version: 1 | 2, options: { allowStream?: boolean } = {}): void {
  if (!record(action)) throw new Error('原生页面操作无效。')
  const hasCommand = action.command !== undefined
  const hasTool = action.tool !== undefined
  const hasStream = action.stream !== undefined
  const kindCount = Number(hasCommand) + Number(hasTool) + Number(hasStream)
  if (kindCount !== 1) throw new Error('原生页面操作无效。')
  if (hasStream) {
    if (version !== 2 || options.allowStream === false) throw new Error('原生页面不支持在此处启动流式能力。')
    const allowedStreamKeys = ['stream', 'args', 'target', 'statusTarget', 'finalTarget', 'append']
    if ((action.stream !== 'ai.run' && action.stream !== 'agents.manage')
      || Object.keys(action).some(key => !allowedStreamKeys.includes(key))
      || typeof action.target !== 'string' || !isSafeNativeStatePath(action.target)
      || (action.args !== undefined && !record(action.args))
      || (action.statusTarget !== undefined && (typeof action.statusTarget !== 'string' || !isSafeNativeStatePath(action.statusTarget)))
      || (action.finalTarget !== undefined && (typeof action.finalTarget !== 'string' || !isSafeNativeStatePath(action.finalTarget)))
      || (action.append !== undefined && typeof action.append !== 'boolean')) {
      throw new Error('原生页面流式动作无效。')
    }
    validateArgs(action.args)
    return
  }
  const allowedActionKeys = version === 2 ? ['command', 'tool', 'args', 'resultTarget'] : ['command', 'tool', 'args']
  if ((action.command !== undefined && typeof action.command !== 'string')
    || (action.tool !== undefined && typeof action.tool !== 'string')
    || Object.keys(action).some(key => !allowedActionKeys.includes(key))
    || (action.args !== undefined && !record(action.args))) {
    throw new Error('原生页面操作无效。')
  }
  if (action.resultTarget !== undefined && (typeof action.resultTarget !== 'string' || !isSafeNativeStatePath(action.resultTarget))) {
    throw new Error('原生页面 resultTarget 路径无效。')
  }
  validateArgs(action.args)
}

export function parseNativeDocument(source: string): NativeDocument {
  const document: unknown = JSON.parse(source)
  if (!record(document) || (document.version !== 1 && document.version !== 2)) {
    throw new Error('原生页面版本无效。')
  }
  const version = document.version as 1 | 2
  const allowedRootKeys = version === 2 ? ['version', 'root', 'initialState', 'onMount'] : ['version', 'root']
  if (Object.keys(document).some(key => !allowedRootKeys.includes(key))) {
    throw new Error('原生页面顶层字段无效。')
  }
  if (version === 2) {
    if (document.initialState !== undefined) {
      if (!record(document.initialState)) throw new Error('原生页面 initialState 必须是对象。')
      validateArgs(document.initialState)
    }
    if (document.onMount !== undefined) validateAction(document.onMount, 2, { allowStream: false })
  }

  const allowedTypes = version === 2 ? v2Types : v1Types
  const allowedFields = version === 2 ? v2Fields : v1Fields
  const allowedVariants = version === 2 ? v2Variants : v1Variants
  const binds = new Set<string>(), pending: unknown[] = [document.root]
  let visited = 0
  while (pending.length) {
    if (version === 2 && ++visited > MAX_V2_NODES) throw new Error('原生页面节点过多。')
    const value = pending.pop()
    if (!record(value) || !allowedTypes.has(String(value.type)) || Object.keys(value).some(key => !allowedFields.has(key))) {
      throw new Error('原生页面包含未知组件或字段。')
    }
    for (const field of ['id', 'text', 'label', 'bind', 'placeholder', 'src', 'alt', 'emptyText']) {
      if (value[field] !== undefined && typeof value[field] !== 'string') throw new Error('原生页面字段无效。')
    }
    for (const pathField of ['textFrom', 'valueFrom', 'itemsFrom', 'rowsFrom', 'titleKey', 'subtitleKey', 'badgeKey', 'statusFrom']) {
      if (value[pathField] !== undefined && (typeof value[pathField] !== 'string' || !isSafeNativeStatePath(String(value[pathField])))) {
        throw new Error(`原生页面数据路径 ${pathField} 无效。`)
      }
    }
    if (value.value !== undefined && !['string', 'number', 'boolean'].includes(typeof value.value)) throw new Error('原生组件值无效。')
    if (value.max !== undefined && (typeof value.max !== 'number' || !Number.isFinite(value.max) || value.max <= 0)) throw new Error('进度条上限无效。')
    if (value.searchable !== undefined && typeof value.searchable !== 'boolean') throw new Error('searchable 必须是布尔值。')
    if (value.cancellable !== undefined && typeof value.cancellable !== 'boolean') throw new Error('cancellable 必须是布尔值。')
    if (value.variant !== undefined && !allowedVariants.has(String(value.variant))) throw new Error('原生组件样式无效。')
    if (value.bind !== undefined) {
      if (!SAFE_BIND_RE.test(String(value.bind)) || FORBIDDEN_KEYS.has(String(value.bind)) || binds.has(String(value.bind))) {
        throw new Error('表单字段标识无效或重复。')
      }
      binds.add(String(value.bind))
    }
    if (value.src !== undefined && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(String(value.src))) {
      throw new Error('原生图片只支持内嵌位图。')
    }
    if (value.options !== undefined && (!Array.isArray(value.options) || value.options.some(item => !record(item) || typeof item.label !== 'string' || typeof item.value !== 'string' || Object.keys(item).some(key => !['label', 'value'].includes(key))))) {
      throw new Error('下拉选项无效。')
    }
    if (value.visibleWhen !== undefined) {
      const vw = value.visibleWhen
      if (!record(vw) || typeof vw.stateKey !== 'string' || !isSafeNativeStatePath(vw.stateKey)
        || Object.keys(vw).some(k => !['stateKey', 'equals', 'truthy'].includes(k))) {
        throw new Error('visibleWhen 条件无效。')
      }
    }
    if (value.columns !== undefined) {
      if (!Array.isArray(value.columns) || value.columns.some(col => !record(col) || typeof col.key !== 'string' || !isSafeNativeStatePath(col.key) || typeof col.title !== 'string')) {
        throw new Error('表格列配置无效。')
      }
    }
    if (value.fields !== undefined) {
      if (!Array.isArray(value.fields) || value.fields.some(f => !record(f) || typeof f.label !== 'string' || typeof f.path !== 'string' || !isSafeNativeStatePath(f.path))) {
        throw new Error('详情字段配置无效。')
      }
    }
    if (value.tabs !== undefined) {
      if (!Array.isArray(value.tabs) || !value.tabs.length || value.tabs.some(t => !record(t) || typeof t.id !== 'string' || typeof t.label !== 'string' || t.content === undefined)) {
        throw new Error('标签页配置无效。')
      }
      for (const tab of value.tabs) pending.push((tab as Record<string, unknown>).content)
    }
    if (value.action !== undefined) validateAction(value.action, version)
    if (value.itemAction !== undefined) validateAction(value.itemAction, version)
    if (value.children !== undefined) {
      if (!Array.isArray(value.children)) throw new Error('原生子组件无效。')
      for (const child of value.children) pending.push(child)
    }
  }
  return document as unknown as NativeDocument
}

export function nativeInitialValues(node: NativeNode, result: Record<string, string | number | boolean> = {}): Record<string, string | number | boolean> {
  const pending = [node]
  while (pending.length) {
    const current = pending.pop()!
    if (current.bind) result[current.bind] = current.value ?? (current.type === 'checkbox' ? false : '')
    if (current.children) for (let i = current.children.length - 1; i >= 0; i--) pending.push(current.children[i])
    if (current.tabs) for (let i = current.tabs.length - 1; i >= 0; i--) pending.push(current.tabs[i].content)
  }
  return result
}

export function resolveNativeArgs(
  args: Record<string, unknown>,
  values: Record<string, unknown>,
  state: Record<string, unknown> = {},
  item?: Record<string, unknown>,
): Record<string, unknown> {
  validateArgs(args)
  const result: Record<string, unknown> = {}
  const pending: Array<{ value: unknown; target: Record<string, unknown> | unknown[]; key: string | number }> = [{ value: args, target: result, key: 'value' }]
  while (pending.length) {
    const { value, target, key } = pending.pop()!
    const assign = (next: unknown): void => { if (Array.isArray(target)) target[Number(key)] = next; else target[String(key)] = next }
    if (Array.isArray(value)) {
      const items: unknown[] = []; assign(items)
      value.forEach((next, index) => pending.push({ value: next, target: items, key: index }))
    } else if (record(value)) {
      const keys = Object.keys(value)
      if (keys.length === 1 && typeof value.$field === 'string') {
        if (!Object.hasOwn(values, value.$field)) throw new Error(`表单字段不存在：${value.$field}`)
        assign(values[value.$field]); continue
      }
      if (keys.length === 1 && typeof value.$state === 'string') {
        assign(readSafeStatePath(state, value.$state)); continue
      }
      if (keys.length === 1 && typeof value.$item === 'string') {
        assign(readSafeStatePath(item ?? {}, value.$item)); continue
      }
      const nextObj: Record<string, unknown> = {}; assign(nextObj)
      for (const [name, child] of Object.entries(value)) pending.push({ value: child, target: nextObj, key: name })
    } else assign(value)
  }
  return result.value as Record<string, unknown>
}

export function parseNativeFragment(source: string | unknown): NativeFragmentDocument {
  const document: unknown = typeof source === 'string' ? JSON.parse(source) : source
  if (!record(document) || document.version !== 2) {
    throw new Error('NativeFragment 必须是 version: 2 文档。')
  }
  const allowedRootKeys = ['version', 'root', 'initialState']
  if (Object.keys(document).some(key => !allowedRootKeys.includes(key))) {
    throw new Error('NativeFragment 不允许 onMount 或未知顶层字段。')
  }
  if (document.initialState !== undefined) {
    if (!record(document.initialState)) throw new Error('NativeFragment initialState 必须是对象。')
    validateArgs(document.initialState)
  }
  const pending: Array<{ value: unknown; depth: number }> = [{ value: document.root, depth: 1 }]
  let visited = 0
  while (pending.length) {
    const entry = pending.pop()!
    if (entry.depth > MAX_FRAGMENT_DEPTH) throw new Error('NativeFragment 嵌套层级超限。')
    if (++visited > MAX_FRAGMENT_NODES) throw new Error('NativeFragment 节点数超限。')
    const value = entry.value
    if (!record(value) || !fragmentTypes.has(String(value.type)) || Object.keys(value).some(key => !fragmentFields.has(key))) {
      throw new Error('NativeFragment 包含不受支持的组件或属性。')
    }
    for (const field of ['id', 'text', 'label', 'src', 'alt', 'emptyText']) {
      if (value[field] !== undefined && typeof value[field] !== 'string') throw new Error('NativeFragment 字符串字段无效。')
    }
    if (typeof value.text === 'string' && value.text.length > 16_384) throw new Error('NativeFragment 文本超长。')
    for (const pathField of ['textFrom', 'valueFrom', 'itemsFrom', 'rowsFrom', 'titleKey', 'subtitleKey', 'badgeKey']) {
      if (value[pathField] !== undefined && (typeof value[pathField] !== 'string' || !isSafeNativeStatePath(String(value[pathField])))) {
        throw new Error(`NativeFragment 数据路径 ${pathField} 无效。`)
      }
    }
    if (value.value !== undefined && !['string', 'number', 'boolean'].includes(typeof value.value)) throw new Error('NativeFragment 值无效。')
    if (value.max !== undefined && (typeof value.max !== 'number' || !Number.isFinite(value.max) || value.max <= 0)) throw new Error('进度条上限无效。')
    if (value.variant !== undefined && !v2Variants.has(String(value.variant))) throw new Error('NativeFragment 样式无效。')
    if (value.src !== undefined) {
      const src = String(value.src)
      if (src.length > MAX_FRAGMENT_IMAGE_DATA_URL_LEN || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(src)) {
        throw new Error('NativeFragment 图片仅支持 ≤64KiB 内嵌位图。')
      }
    }
    if (value.visibleWhen !== undefined) {
      const vw = value.visibleWhen
      if (!record(vw) || typeof vw.stateKey !== 'string' || !isSafeNativeStatePath(vw.stateKey)
        || Object.keys(vw).some(k => !['stateKey', 'equals', 'truthy'].includes(k))) {
        throw new Error('visibleWhen 条件无效。')
      }
    }
    if (value.columns !== undefined) {
      if (!Array.isArray(value.columns) || value.columns.length > 8
        || value.columns.some(col => !record(col) || typeof col.key !== 'string' || !isSafeNativeStatePath(col.key) || typeof col.title !== 'string')) {
        throw new Error('NativeFragment 表格列配置无效。')
      }
    }
    if (value.fields !== undefined) {
      if (!Array.isArray(value.fields) || value.fields.length > 20
        || value.fields.some(f => !record(f) || typeof f.label !== 'string' || typeof f.path !== 'string' || !isSafeNativeStatePath(f.path))) {
        throw new Error('NativeFragment 详情字段配置无效。')
      }
    }
    if (value.tabs !== undefined) {
      if (!Array.isArray(value.tabs) || !value.tabs.length || value.tabs.length > 4
        || value.tabs.some(t => !record(t) || typeof t.id !== 'string' || typeof t.label !== 'string' || t.content === undefined)) {
        throw new Error('NativeFragment 标签页配置无效。')
      }
      for (const tab of value.tabs) pending.push({ value: (tab as Record<string, unknown>).content, depth: entry.depth + 1 })
    }
    if (value.action !== undefined) {
      if (!record(value.action) || 'resultTarget' in value.action || 'stream' in value.action) {
        throw new Error('NativeFragment 仅允许 tool 或 command 按钮动作。')
      }
      validateAction(value.action, 1)
    }
    if (value.itemAction !== undefined) {
      if (!record(value.itemAction) || 'resultTarget' in value.itemAction || 'stream' in value.itemAction) {
        throw new Error('NativeFragment 列表项仅允许 tool 或 command 动作。')
      }
      validateAction(value.itemAction, 1)
    }
    if (value.children !== undefined) {
      if (!Array.isArray(value.children)) throw new Error('NativeFragment 子组件无效。')
      for (const child of value.children) pending.push({ value: child, depth: entry.depth + 1 })
    }
  }
  return document as unknown as NativeFragmentDocument
}

/** Safe mustache interpolation for collapsed tool-row summaries. No JS expressions. */
export function resolveSlotSummaryTemplate(template: string, root: Record<string, unknown>): string {
  const rendered = template.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g, (_match, path: string) => {
    const val = readSafeStatePath(root, path)
    if (val === undefined || val === null) return ''
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return String(val)
    return ''
  })
  return rendered.replace(/[\r\n]+/g, ' ').trim().slice(0, 120)
}

/** Linear glob/suffix matcher (supports `*` and `**` without regex backtracking). */
export function matchDiffFilePatterns(filePath: string, patterns?: readonly string[]): boolean {
  if (!patterns?.length) return true
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
  const baseName = normalized.slice(normalized.lastIndexOf('/') + 1)
  return patterns.some(rawPattern => {
    const pattern = rawPattern.trim().replace(/\\/g, '/').toLowerCase()
    if (!pattern) return false
    const target = pattern.includes('/') ? normalized : baseName
    return simpleGlobMatch(target, pattern)
  })
}

function simpleGlobMatch(text: string, pattern: string): boolean {
  let ti = 0, pi = 0, starIdx = -1, matchIdx = 0
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      ti++; pi++
    } else if (pi < pattern.length && pattern[pi] === '*') {
      while (pi < pattern.length && pattern[pi] === '*') pi++
      starIdx = pi - 1
      matchIdx = ti
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx++
      ti = matchIdx
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++
  return pi === pattern.length
}

export function parseDiffAnnotationOutput(
  raw: unknown,
  pluginId: string,
  contributionId: string,
  allowedCommands?: ReadonlySet<string>,
): { annotations: DiffAnnotationItem[]; truncated: boolean } {
  if (!record(raw) || !Array.isArray(raw.annotations)) return { annotations: [], truncated: false }
  const items: DiffAnnotationItem[] = []
  let truncated = false
  for (const entry of raw.annotations) {
    if (items.length >= MAX_DIFF_ANNOTATIONS) { truncated = true; break }
    if (!record(entry)) continue
    const side = entry.side === 'original' ? 'original' : entry.side === 'modified' ? 'modified' : null
    const line = typeof entry.line === 'number' && Number.isInteger(entry.line) && entry.line >= 1 ? entry.line : null
    const severity = entry.severity === 'info' || entry.severity === 'warning' || entry.severity === 'error' ? entry.severity : null
    const badge = typeof entry.badge === 'string' ? entry.badge.trim().slice(0, 24) : ''
    const message = typeof entry.message === 'string' ? entry.message.trim().slice(0, 400) : ''
    if (!side || !line || !severity || !badge || !message) continue
    const command = typeof entry.command === 'string' && (!allowedCommands || allowedCommands.has(entry.command)) ? entry.command : undefined
    let args: Record<string, unknown> | undefined
    if (command && record(entry.args)) {
      try { validateArgs(entry.args); args = entry.args } catch { args = undefined }
    }
    items.push({ side, line, severity, badge, message, command, args, pluginId, contributionId })
  }
  return { annotations: items, truncated }
}
