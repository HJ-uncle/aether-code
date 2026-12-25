/** A small JSON UI vocabulary; no HTML, expressions, imports or executable host code. */
export type NativeAction =
  | { command: string; args?: Record<string, unknown>; resultTarget?: string; tool?: never }
  | { tool: string; args?: Record<string, unknown>; resultTarget?: string; command?: never }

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
}

export type NativeDocument =
  | { version: 1; root: NativeNode }
  | { version: 2; initialState?: Record<string, unknown>; onMount?: NativeAction; root: NativeNode }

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
  'columns', 'fields', 'tabs', 'max',
])
const v1Variants = new Set(['primary', 'secondary', 'danger'])
const v2Variants = new Set(['primary', 'secondary', 'danger', 'neutral', 'info', 'success', 'warning'])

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

function validateAction(action: unknown, version: 1 | 2): void {
  const allowedActionKeys = version === 2 ? ['command', 'tool', 'args', 'resultTarget'] : ['command', 'tool', 'args']
  if (!record(action) || Boolean(action.command) === Boolean(action.tool)
    || (action.command !== undefined && typeof action.command !== 'string')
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
    if (document.onMount !== undefined) validateAction(document.onMount, 2)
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
    for (const pathField of ['textFrom', 'valueFrom', 'itemsFrom', 'rowsFrom', 'titleKey', 'subtitleKey', 'badgeKey']) {
      if (value[pathField] !== undefined && (typeof value[pathField] !== 'string' || !isSafeNativeStatePath(String(value[pathField])))) {
        throw new Error(`原生页面数据路径 ${pathField} 无效。`)
      }
    }
    if (value.value !== undefined && !['string', 'number', 'boolean'].includes(typeof value.value)) throw new Error('原生组件值无效。')
    if (value.max !== undefined && (typeof value.max !== 'number' || !Number.isFinite(value.max) || value.max <= 0)) throw new Error('进度条上限无效。')
    if (value.searchable !== undefined && typeof value.searchable !== 'boolean') throw new Error('searchable 必须是布尔值。')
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
