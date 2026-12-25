/**
 * 全局 toast 服务
 *
 * 模块级 store + 顶层 ToastHost 渲染：任何模块（含非组件环境的 clone-hooks、
 * store 层）都能直接调 toast.error('...')，不必层层传回调。
 * 语义对齐 wuzu-client 的 stores/toast.ts：success / error / warning / info，
 * 默认 3000ms 自动消失，error 稍长（5000ms）。
 */
import { useSyncExternalStore } from 'react'

export type ToastKind = 'success' | 'error' | 'warning' | 'info'

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastOptions {
  durationMs?: number
  action?: ToastAction
}

export interface ToastItem {
  id: number
  kind: ToastKind
  message: string
  action?: ToastAction
  /** Incremented when an identical active toast refreshes instead of stacking. */
  pulse?: number
}

interface ToastState {
  items: ToastItem[]
}

let state: ToastState = { items: [] }
let nextId = 1
/** 每条 toast 自持 timer；dismiss 时清掉避免与队列淘汰竞速 */
const timers = new Map<number, ReturnType<typeof setTimeout>>()

const listeners = new Set<() => void>()

function setState(patch: Partial<ToastState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

export function getToastState(): ToastState {
  return state
}

export function onToastChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useToasts(): ToastItem[] {
  return useSyncExternalStore(onToastChanged, getToastState).items
}

/** 上限与淘汰：同屏最多 4 条，超出丢最旧的，长队列不会把屏幕糊满 */
const MAX_VISIBLE = 4

function push(kind: ToastKind, message: string, durationMs: number, options?: ToastOptions): number {
  const timeoutMs = options?.durationMs ?? durationMs
  // Deduplicate identical action-less toasts so repeated clicks (e.g. copy)
  // refresh the visible pill with a subtle pulse instead of jumping the stack.
  if (!options?.action) {
    const existing = state.items.find(item => item.kind === kind && item.message === message && !item.action)
    if (existing) {
      const oldTimer = timers.get(existing.id)
      if (oldTimer) clearTimeout(oldTimer)
      const nextPulse = (existing.pulse ?? 0) + 1
      setState({
        items: state.items.map(item => item.id === existing.id ? { ...item, pulse: nextPulse } : item)
      })
      timers.set(existing.id, setTimeout(() => dismissToast(existing.id), timeoutMs))
      return existing.id
    }
  }
  const item: ToastItem = { id: nextId++, kind, message, ...(options?.action ? { action: options.action } : {}) }
  const items = [...state.items, item]
  setState({ items: items.length > MAX_VISIBLE ? items.slice(-MAX_VISIBLE) : items })
  const timer = setTimeout(() => dismissToast(item.id), timeoutMs)
  timers.set(item.id, timer)
  return item.id
}

// Keep diagnostics readable until the user collapses or dismisses them.
export function setToastExpanded(id: number, expanded: boolean): void {
  if (!state.items.some(item => item.id === id)) return
  clearTimeout(timers.get(id))
  timers.delete(id)
  if (!expanded) timers.set(id, setTimeout(() => dismissToast(id), 5000))
}

export function dismissToast(id: number): void {
  const timer = timers.get(id)
  if (timer) {
    clearTimeout(timer)
    timers.delete(id)
  }
  if (!state.items.some((item) => item.id === id)) return
  setState({ items: state.items.filter((item) => item.id !== id) })
}

export function pushToast(kind: ToastKind, message: string, options?: ToastOptions): number {
  const defaultDuration = kind === 'error' ? 5000 : kind === 'warning' ? 4000 : 3000
  return push(kind, message, defaultDuration, options)
}

export const toast = {
  success: (message: string, options?: ToastOptions): void => { push('success', message, 3000, options) },
  error: (message: string, options?: ToastOptions): void => { push('error', message, 5000, options) },
  warning: (message: string, options?: ToastOptions): void => { push('warning', message, 4000, options) },
  info: (message: string, options?: ToastOptions): void => { push('info', message, 3000, options) },
  dismiss: (id: number): void => dismissToast(id)
}
