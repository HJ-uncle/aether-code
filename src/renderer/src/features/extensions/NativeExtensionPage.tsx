import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Select } from '@renderer/ui/Select'
import { Markdown } from '../conversation/shared/Markdown'
import { getPluginUiDocument, invokePluginDevelopment, type PluginDevelopmentSession } from '@renderer/core/engine/plugins'
import { invokeExtensionTool } from './host'
import { extensionRegistry } from './registry'
import { executeExtensionCommand, extensionHostContext } from './interactions'
import { withPluginJitConsent } from './jit-consent'
import {
  evaluateVisibleWhen,
  nativeInitialValues,
  parseNativeDocument,
  readSafeStatePath,
  resolveNativeArgs,
  setSafeStatePath,
  type NativeAction,
  type NativeNode,
} from './native-document'
import type { ExtensionContext, ExtensionPage } from './types'

const MAX_LIST_VISIBLE = 100

function unwrapInvocationResult(payload: unknown): unknown {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && Object.hasOwn(payload, 'result')) {
    return (payload as { result: unknown }).result
  }
  return payload
}

export function NativeExtensionPage({ page, context, development, onNavigate }: { page: ExtensionPage; context: ExtensionContext; development?: PluginDevelopmentSession; onNavigate: (id: string) => void }): JSX.Element {
  const inlineSource = page.application?.uiDocuments?.[page.localId]
  const [loadedSource, setLoadedSource] = useState<string | undefined>(inlineSource)
  const [docLoading, setDocLoading] = useState(() => inlineSource === undefined && !development)
  const [docError, setDocError] = useState('')
  useEffect(() => {
    if (inlineSource !== undefined) { setLoadedSource(inlineSource); setDocLoading(false); setDocError(''); return }
    if (development) { setLoadedSource(undefined); setDocLoading(false); return }
    let cancelled = false
    setLoadedSource(undefined); setDocLoading(true); setDocError('')
    void getPluginUiDocument(page.identity.pluginId, page.identity.revision, page.identity.hash, page.localId).then(doc => {
      if (!cancelled) { setLoadedSource(doc); setDocLoading(false) }
    }).catch(cause => {
      if (!cancelled) { setDocError(cause instanceof Error ? cause.message : String(cause)); setDocLoading(false) }
    })
    return () => { cancelled = true }
  }, [inlineSource, development, page.identity.pluginId, page.identity.revision, page.identity.hash, page.localId])
  const rawDocument = inlineSource ?? loadedSource
  const document = useMemo(() => {
    if (rawDocument === undefined) return null
    try { return parseNativeDocument(rawDocument) } catch { return null }
  }, [rawDocument])
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() => document ? nativeInitialValues(document.root) : {})
  const [pageState, setPageState] = useState<Record<string, unknown>>(() => document?.version === 2 && document.initialState ? { ...document.initialState } : {})
  const [activeTabs, setActiveTabs] = useState<Record<string, string>>({})
  const [listFilters, setListFilters] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [result, setResult] = useState<unknown>()
  const lock = useRef(false)
  const mountSeq = useRef(0)
  const stateRef = useRef(pageState)
  stateRef.current = pageState
  const valuesRef = useRef(values)
  valuesRef.current = values

  const executeAction = async (action: NativeAction, item?: Record<string, unknown>, seqGuard?: number): Promise<void> => {
    const registration = development
      ? { identity: page.identity, application: page.application, contributes: page.application?.manifest.contributes ?? {} }
      : extensionRegistry.getRegistration(page.identity.pluginId)
    if (!registration) throw new Error('插件已关闭。')
    const args = resolveNativeArgs(action.args ?? {}, valuesRef.current, stateRef.current, item)
    let output: unknown
    if (action.command) {
      output = await executeExtensionCommand(registration, action.command, context, args, development, onNavigate)
    } else {
      if (page.declaration?.kind !== 'native' || !page.declaration.tools.includes(action.tool!)) {
        throw new Error('此原生页面未声明该工具权限。')
      }
      output = development
        ? await invokePluginDevelopment(development, action.tool!, args, context.sessionId, extensionHostContext(context))
        : await withPluginJitConsent(
          () => invokeExtensionTool(registration, action.tool!, args, context),
          { pluginId: page.identity.pluginId, pluginName: page.title, revision: page.identity.revision, sessionId: context.sessionId, reexecutesTool: true },
        )
    }
    if (seqGuard !== undefined && seqGuard !== mountSeq.current) return
    if (action.resultTarget) {
      const value = unwrapInvocationResult(output)
      setPageState(prev => setSafeStatePath(prev, action.resultTarget!, value))
    } else if (document?.version === 1) {
      setResult(output)
    } else {
      setResult(output)
    }
  }

  useEffect(() => {
    if (!document) return
    const nextValues = nativeInitialValues(document.root)
    const nextState = document.version === 2 && document.initialState ? { ...document.initialState } : {}
    setValues(nextValues)
    setPageState(nextState)
    valuesRef.current = nextValues
    stateRef.current = nextState
    setResult(undefined)
    setError('')
    const seq = ++mountSeq.current
    if (document.version === 2 && document.onMount) {
      const onMountAction = document.onMount
      setBusy(true)
      void executeAction(onMountAction, undefined, seq)
        .catch(cause => { if (seq === mountSeq.current) setError(cause instanceof Error ? cause.message : String(cause)) })
        .finally(() => { if (seq === mountSeq.current) setBusy(false) })
    }
    return () => { mountSeq.current++ }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document, page.scope === 'session' ? context.sessionId : null, context.workspacePath])

  const run = async (action: NativeAction, item?: Record<string, unknown>): Promise<void> => {
    if (lock.current) return
    lock.current = true; setBusy(true); setError('')
    if (!action.resultTarget) setResult(undefined)
    try {
      await executeAction(action, item)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { lock.current = false; setBusy(false) }
  }

  const render = (node: NativeNode, key: string): JSX.Element | null => {
    if (node.visibleWhen && !evaluateVisibleWhen(node.visibleWhen, pageState)) return null
    const dynamicText = node.textFrom ? readSafeStatePath(pageState, node.textFrom) : undefined
    const resolvedText = dynamicText !== undefined && dynamicText !== null ? String(dynamicText) : (node.text ?? '')
    const value = node.bind ? values[node.bind] : (node.valueFrom ? readSafeStatePath(pageState, node.valueFrom) : node.value)
    const label = node.label ?? resolvedText ?? node.bind ?? node.id ?? '字段'
    const update = (next: string | boolean): void => { if (node.bind) setValues(previous => ({ ...previous, [node.bind!]: next })) }
    const children = node.children?.map((child, index) => render(child, `${key}.${index}`))

    if (node.type === 'heading') return <h2 key={key}>{resolvedText}</h2>
    if (node.type === 'divider') return <hr key={key} />
    if (node.type === 'badge') {
      const tone = node.variant ?? 'neutral'
      return <span key={key} className={`extension-native__badge extension-native__badge--${tone}`}>{resolvedText || label}</span>
    }
    if (node.type === 'progress') {
      const max = node.max ?? 100
      const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : undefined
      return (
        <div key={key} className="extension-native__progress" role="progressbar" aria-label={node.label ?? '进度'} aria-valuemin={0} aria-valuemax={max} aria-valuenow={numeric}>
          {node.label ? <div className="extension-native__progress-label"><span>{node.label}</span>{numeric !== undefined ? <span>{Math.round((numeric / max) * 100)}%</span> : null}</div> : null}
          <div className="extension-native__progress-track">
            <div className={`extension-native__progress-fill${numeric === undefined ? ' is-indeterminate' : ''}`} style={numeric !== undefined ? { width: `${(numeric / max) * 100}%` } : undefined} />
          </div>
        </div>
      )
    }
    if (node.type === 'actionPanel') {
      return <div key={key} className="extension-native__action-panel">{children}</div>
    }
    if (node.type === 'tabs' && node.tabs?.length) {
      const selectedId = activeTabs[key] && node.tabs.some(t => t.id === activeTabs[key]) ? activeTabs[key] : node.tabs[0].id
      const activeTab = node.tabs.find(t => t.id === selectedId) ?? node.tabs[0]
      return (
        <div key={key} className="extension-native__tabs">
          <div className="extension-native__tab-bar" role="tablist">
            {node.tabs.map(tab => (
              <button key={tab.id} type="button" role="tab" aria-selected={tab.id === activeTab.id} className={`extension-native__tab${tab.id === activeTab.id ? ' is-active' : ''}`} onClick={() => setActiveTabs(prev => ({ ...prev, [key]: tab.id }))}>
                {tab.label}
              </button>
            ))}
          </div>
          <div className="extension-native__tab-panel" role="tabpanel">{render(activeTab.content, `${key}.tab.${activeTab.id}`)}</div>
        </div>
      )
    }
    if (node.type === 'list') {
      const rawItems = node.itemsFrom ? readSafeStatePath(pageState, node.itemsFrom) : []
      const allItems = Array.isArray(rawItems) ? rawItems : []
      const query = (listFilters[key] ?? '').trim().toLocaleLowerCase()
      const filtered = query
        ? allItems.filter(entry => JSON.stringify(entry ?? '').toLocaleLowerCase().includes(query))
        : allItems
      const visible = filtered.slice(0, MAX_LIST_VISIBLE)
      return (
        <div key={key} className="extension-native__list-wrap">
          {node.label || node.searchable ? (
            <div className="extension-native__list-header">
              {node.label ? <strong>{node.label}</strong> : null}
              {node.searchable ? (
                <input className="ui-input extension-native__list-search" placeholder="筛选…" value={listFilters[key] ?? ''} onChange={e => setListFilters(prev => ({ ...prev, [key]: e.target.value }))} />
              ) : null}
            </div>
          ) : null}
          {visible.length === 0 ? (
            <p className="extension-native__empty">{node.emptyText ?? '暂无数据'}</p>
          ) : (
            <ul className="extension-native__list">
              {visible.map((entry, idx) => {
                const obj = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : { title: String(entry ?? '') }
                const title = String(readSafeStatePath(obj, node.titleKey ?? 'title') ?? readSafeStatePath(obj, 'name') ?? readSafeStatePath(obj, 'id') ?? `#${idx + 1}`)
                const subtitle = node.subtitleKey ? readSafeStatePath(obj, node.subtitleKey) : undefined
                const badge = node.badgeKey ? readSafeStatePath(obj, node.badgeKey) : undefined
                const clickable = Boolean(node.itemAction)
                return (
                  <li key={idx} className={`extension-native__list-item${clickable ? ' is-clickable' : ''}`} onClick={clickable ? () => { void run(node.itemAction!, obj) } : undefined}>
                    <div className="extension-native__list-main">
                      <span className="extension-native__list-title">{title}</span>
                      {subtitle !== undefined && subtitle !== null ? <span className="extension-native__list-sub">{String(subtitle)}</span> : null}
                    </div>
                    {badge !== undefined && badge !== null ? <span className="extension-native__badge extension-native__badge--neutral">{String(badge)}</span> : null}
                  </li>
                )
              })}
            </ul>
          )}
          {filtered.length > MAX_LIST_VISIBLE ? <p className="extension-native__empty">仅显示前 {MAX_LIST_VISIBLE} 条（共 {filtered.length} 条）</p> : null}
        </div>
      )
    }
    if (node.type === 'table') {
      const rawRows = node.rowsFrom ? readSafeStatePath(pageState, node.rowsFrom) : []
      const rows = Array.isArray(rawRows) ? rawRows.slice(0, MAX_LIST_VISIBLE) : []
      const columns = node.columns ?? []
      return (
        <div key={key} className="extension-native__table-wrap">
          {node.label ? <strong className="extension-native__section-title">{node.label}</strong> : null}
          {rows.length === 0 ? <p className="extension-native__empty">{node.emptyText ?? '暂无数据'}</p> : (
            <table className="extension-native__table">
              <thead><tr>{columns.map(col => <th key={col.key} style={col.width ? { width: col.width } : undefined}>{col.title}</th>)}</tr></thead>
              <tbody>
                {rows.map((row, idx) => {
                  const obj = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : {}
                  const clickable = Boolean(node.itemAction)
                  return (
                    <tr key={idx} className={clickable ? 'is-clickable' : undefined} onClick={clickable ? () => { void run(node.itemAction!, obj) } : undefined}>
                      {columns.map(col => {
                        const cell = readSafeStatePath(obj, col.key)
                        return <td key={col.key}>{cell === undefined || cell === null ? '—' : typeof cell === 'object' ? JSON.stringify(cell) : String(cell)}</td>
                      })}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      )
    }
    if (node.type === 'detail') {
      const fields = node.fields ?? []
      return (
        <div key={key} className="extension-native__card extension-native__detail">
          {node.label ? <strong>{node.label}</strong> : null}
          <dl className="extension-native__dl">
            {fields.map(field => {
              const val = readSafeStatePath(pageState, field.path)
              return (
                <div key={field.path} className="extension-native__dl-row">
                  <dt>{field.label}</dt>
                  <dd>{val === undefined || val === null ? '—' : typeof val === 'object' ? JSON.stringify(val) : String(val)}</dd>
                </div>
              )
            })}
          </dl>
        </div>
      )
    }
    if (node.type === 'button') return <button key={key} type="button" className={`btn${node.variant === 'primary' ? ' btn--primary' : node.variant === 'danger' ? ' btn--danger' : ''}`} disabled={busy || !node.action} onClick={() => { if (node.action) void run(node.action) }}>{label}</button>
    if (node.type === 'input' || node.type === 'textarea') return <label key={key} className="extension-native__field"><span>{label}</span>{node.type === 'input' ? <input className="ui-input" aria-label={label} value={String(value ?? '')} placeholder={node.placeholder} disabled={busy || !node.bind} onChange={event => update(event.target.value)} /> : <textarea className="ui-input" aria-label={label} value={String(value ?? '')} placeholder={node.placeholder} disabled={busy || !node.bind} onChange={event => update(event.target.value)} />}</label>
    if (node.type === 'select') return <label key={key} className="extension-native__field"><span>{label}</span><Select ariaLabel={label} value={String(value ?? '')} options={node.options ?? []} disabled={busy || !node.bind} onChange={update} /></label>
    if (node.type === 'checkbox') return <label key={key} className="extension-native__check"><input type="checkbox" checked={Boolean(value)} disabled={busy || !node.bind} onChange={event => update(event.target.checked)} /><span>{label}</span></label>
    if (node.type === 'image') return <img key={key} src={node.src} alt={node.alt ?? ''} className="extension-native__image" />
    if (node.type === 'markdown' || node.type === 'streamMarkdown') return <Markdown key={key} text={resolvedText} renderImages={false} readOnly />
    if (['stack', 'row', 'card'].includes(node.type)) return <div key={key} className={`extension-native__${node.type}`}>{node.label ? <strong>{node.label}</strong> : null}{children}</div>
    return <p key={key} className="extension-native__text">{resolvedText}</p>
  }
  if (docLoading) return <div className="extension-native" aria-busy="true"><div className="extension-page__loading" role="status">正在打开插件…</div></div>
  if (docError) return <div className="extension-native"><p role="alert"><ErrorText message={docError} /></p></div>
  if (!document) return <p className="extension-page__notice" role="alert">插件页面文件不可用。</p>
  return <div className="extension-native" aria-busy={busy}>{render(document.root, 'root')}{error ? <p role="alert"><ErrorText message={error} /></p> : null}{result !== undefined ? <pre className="extension-native__result" aria-label="插件操作结果">{JSON.stringify(result, null, 2)}</pre> : null}</div>
}
