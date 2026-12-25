import { Component, useMemo, useState, type JSX, type ReactNode } from 'react'
import { Markdown } from '@renderer/features/conversation/shared/Markdown'
import { toast } from '@renderer/core/toast'
import {
  evaluateVisibleWhen,
  parseNativeFragment,
  readSafeStatePath,
  resolveNativeArgs,
  type NativeAction,
  type NativeFragmentDocument,
  type NativeNode,
} from './native-document'
import { extensionRegistry } from './registry'
import { invokeExtensionTool } from './host'
import { executeExtensionCommand } from './interactions'
import type { ExtensionContext, ExtensionIdentity } from './types'
import './extensions.css'

const MAX_LIST_ITEMS = 20
const MAX_TABLE_ROWS = 20

function formatDisplayValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try { return JSON.stringify(value) } catch { return String(value) }
}

interface FragmentBoundaryProps {
  fallback: ReactNode
  children: ReactNode
}

class NativeFragmentErrorBoundary extends Component<FragmentBoundaryProps, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true } }
  override componentDidCatch(): void { /* Silently degrade to native host view */ }
  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

export interface NativeFragmentProps {
  /** Parsed NativeFragmentDocument or raw JSON string */
  document: NativeFragmentDocument | string
  /** Read-only local projection state ($state paths read from initialState merged with this data) */
  data: Record<string, unknown>
  /** Owning plugin identity for controlled button actions */
  identity: ExtensionIdentity
  /** Allowed local tool names declared by this slot contribution (defaults to []) */
  allowedTools?: readonly string[]
  context?: ExtensionContext
  /** Maximum card height in px (default 320, scrollable internally) */
  maxHeight?: number
  /** Fallback rendered whenever parsing or rendering fails */
  fallback?: ReactNode
  className?: string
}

/**
 * Compact, read-only NativeFragment renderer for high-frequency workbench slots
 * (markdownFences, toolRenderers). Zero iframe, zero scripts, zero form inputs,
 * zero onMount/stream actions, and automatic fallback on any error.
 */
export function NativeFragment({
  document: inputDoc,
  data,
  identity,
  allowedTools = [],
  context = {},
  maxHeight = 320,
  fallback = null,
  className = '',
}: NativeFragmentProps): JSX.Element | null {
  const parsed = useMemo(() => {
    try {
      return typeof inputDoc === 'string' ? parseNativeFragment(inputDoc) : parseNativeFragment(inputDoc)
    } catch {
      return null
    }
  }, [inputDoc])

  const state = useMemo<Record<string, unknown>>(() => ({
    ...(parsed?.initialState ?? {}),
    ...data,
  }), [parsed, data])

  const [busy, setBusy] = useState(false)
  const [activeTabs, setActiveTabs] = useState<Record<string, string>>({})

  if (!parsed) return <>{fallback}</>

  const allowedToolSet = new Set(allowedTools)

  const runAction = async (action: NativeAction | undefined, item?: Record<string, unknown>): Promise<void> => {
    if (!action || busy) return
    const registration = extensionRegistry.getRegistration(identity.pluginId)
    if (!registration || registration.identity.instanceId !== identity.instanceId) {
      toast.error('插件版本已变化，请刷新后再试。')
      return
    }
    setBusy(true)
    try {
      const resolvedArgs = action.args ? resolveNativeArgs(action.args, {}, state, item) : {}
      if ('tool' in action && action.tool) {
        if (!allowedToolSet.has(action.tool)) {
          throw new Error(`此轻量卡片未声明工具白名单：${action.tool}`)
        }
        await invokeExtensionTool(registration, action.tool, resolvedArgs, context)
        toast.success(`已执行「${action.tool}」`)
      } else if ('command' in action && action.command) {
        await executeExtensionCommand(registration, action.command, context, resolvedArgs)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const renderNode = (node: NativeNode, path: string): ReactNode => {
    if (!evaluateVisibleWhen(node.visibleWhen, state)) return null
    const key = node.id ? `${path}:${node.id}` : path
    const resolvedText = node.textFrom !== undefined ? formatDisplayValue(readSafeStatePath(state, node.textFrom)) : (node.text ?? '')

    switch (node.type) {
      case 'text':
        return <p key={key} className="native-fragment__text">{resolvedText}</p>
      case 'heading':
        return <h4 key={key} className="native-fragment__heading">{resolvedText}</h4>
      case 'markdown':
        return <div key={key} className="native-fragment__markdown"><Markdown text={resolvedText} readOnly renderImages={false} /></div>
      case 'image':
        return node.src ? <img key={key} className="native-fragment__image" src={node.src} alt={node.alt ?? ''} loading="lazy" /> : null
      case 'divider':
        return <hr key={key} className="native-fragment__divider" />
      case 'badge': {
        const variant = node.variant ?? 'neutral'
        return <span key={key} className={`extension-native__badge extension-native__badge--${variant}`}>{resolvedText || node.label || ''}</span>
      }
      case 'progress': {
        const raw = node.valueFrom !== undefined ? readSafeStatePath(state, node.valueFrom) : node.value
        const numeric = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(raw ?? 0)
        const max = node.max ?? 100
        const pct = Math.max(0, Math.min(100, Number.isFinite(numeric) ? (numeric / max) * 100 : 0))
        return (
          <div key={key} className="extension-native__progress" aria-label={node.label ?? '进度'}>
            {node.label ? <div className="extension-native__progress-header"><span>{node.label}</span><span>{Math.round(pct)}%</span></div> : null}
            <div className="extension-native__progress-track"><div className="extension-native__progress-fill" style={{ width: `${pct}%` }} /></div>
          </div>
        )
      }
      case 'detail': {
        const fields = node.fields ?? []
        return (
          <dl key={key} className="extension-native__detail native-fragment__detail">
            {fields.map((field, index) => (
              <div key={`${key}:f:${index}`} className="extension-native__detail-row">
                <dt>{field.label}</dt>
                <dd>{formatDisplayValue(readSafeStatePath(state, field.path)) || '—'}</dd>
              </div>
            ))}
          </dl>
        )
      }
      case 'list': {
        const rawItems = node.itemsFrom ? readSafeStatePath(state, node.itemsFrom) : []
        const items = (Array.isArray(rawItems) ? rawItems : []).slice(0, MAX_LIST_ITEMS)
        const titleKey = node.titleKey ?? 'title'
        const subtitleKey = node.subtitleKey ?? 'subtitle'
        const badgeKey = node.badgeKey ?? 'badge'
        return (
          <div key={key} className="extension-native__list">
            {items.length === 0 ? <p className="extension-native__empty">{node.emptyText ?? '暂无数据'}</p> : (
              <ul className="extension-native__list-items">
                {items.map((item, idx) => {
                  const rec = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : { title: formatDisplayValue(item) }
                  const title = formatDisplayValue(readSafeStatePath(rec, titleKey)) || formatDisplayValue(rec)
                  const subtitle = node.subtitleKey ? formatDisplayValue(readSafeStatePath(rec, subtitleKey)) : ''
                  const badge = node.badgeKey ? formatDisplayValue(readSafeStatePath(rec, badgeKey)) : ''
                  return (
                    <li key={`${key}:li:${idx}`} className="extension-native__list-item">
                      {node.itemAction ? (
                        <button type="button" className="extension-native__list-btn" disabled={busy} onClick={() => { void runAction(node.itemAction, rec) }}>
                          <div className="extension-native__list-main"><strong>{title}</strong>{subtitle ? <span>{subtitle}</span> : null}</div>
                          {badge ? <span className="extension-native__badge extension-native__badge--neutral">{badge}</span> : null}
                        </button>
                      ) : (
                        <div className="extension-native__list-row">
                          <div className="extension-native__list-main"><strong>{title}</strong>{subtitle ? <span>{subtitle}</span> : null}</div>
                          {badge ? <span className="extension-native__badge extension-native__badge--neutral">{badge}</span> : null}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )
      }
      case 'table': {
        const columns = (node.columns ?? []).slice(0, 8)
        const rawRows = node.rowsFrom ? readSafeStatePath(state, node.rowsFrom) : []
        const rows = (Array.isArray(rawRows) ? rawRows : []).slice(0, MAX_TABLE_ROWS)
        return (
          <div key={key} className="extension-native__table-wrap">
            {rows.length === 0 ? <p className="extension-native__empty">{node.emptyText ?? '暂无表格数据'}</p> : (
              <table className="extension-native__table">
                <thead><tr>{columns.map(col => <th key={col.key} style={col.width ? { width: col.width } : undefined}>{col.title}</th>)}</tr></thead>
                <tbody>
                  {rows.map((row, idx) => {
                    const rec = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : {}
                    return <tr key={`${key}:tr:${idx}`}>{columns.map(col => <td key={col.key}>{formatDisplayValue(readSafeStatePath(rec, col.key))}</td>)}</tr>
                  })}
                </tbody>
              </table>
            )}
          </div>
        )
      }
      case 'tabs': {
        const tabs = (node.tabs ?? []).slice(0, 4)
        if (!tabs.length) return null
        const currentTabId = activeTabs[key] && tabs.some(t => t.id === activeTabs[key]) ? activeTabs[key] : tabs[0].id
        const currentTab = tabs.find(t => t.id === currentTabId) ?? tabs[0]
        return (
          <div key={key} className="extension-native__tabs">
            <div className="extension-native__tab-list" role="tablist">
              {tabs.map(tab => (
                <button key={tab.id} type="button" role="tab" aria-selected={tab.id === currentTab.id}
                  className={`extension-native__tab${tab.id === currentTab.id ? ' is-active' : ''}`}
                  onClick={() => setActiveTabs(prev => ({ ...prev, [key]: tab.id }))}>{tab.label}</button>
              ))}
            </div>
            <div className="extension-native__tab-panel" role="tabpanel">{renderNode(currentTab.content, `${key}:tab:${currentTab.id}`)}</div>
          </div>
        )
      }
      case 'actionPanel':
        return <div key={key} className="extension-native__action-panel">{(node.children ?? []).map((child, idx) => renderNode(child, `${key}.${idx}`))}</div>
      case 'button': {
        const variantClass = node.variant === 'primary' ? 'btn--primary' : node.variant === 'danger' ? 'btn--danger' : 'btn--ghost'
        return (
          <button key={key} type="button" className={`btn btn--sm ${variantClass}`} disabled={busy || !node.action}
            onClick={() => { void runAction(node.action) }}>{node.label || resolvedText || '执行'}</button>
        )
      }
      case 'stack':
      case 'row':
      case 'card':
        return (
          <div key={key} className={`extension-native__${node.type} native-fragment__${node.type}`}>
            {node.label ? <div className="extension-native__group-label">{node.label}</div> : null}
            {(node.children ?? []).map((child, idx) => renderNode(child, `${key}.${idx}`))}
          </div>
        )
      default:
        return null
    }
  }

  return (
    <NativeFragmentErrorBoundary fallback={fallback}>
      <div
        className={`native-fragment${className ? ` ${className}` : ''}`}
        style={{ maxHeight: Math.max(80, Math.min(480, maxHeight)) }}
        data-plugin-id={identity.pluginId}
      >
        {renderNode(parsed.root, 'root')}
      </div>
    </NativeFragmentErrorBoundary>
  )
}
