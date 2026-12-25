import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Select } from '@renderer/ui/Select'
import { Markdown } from '../conversation/shared/Markdown'
import { getPluginUiDocument, invokePluginCapability, invokePluginDevelopment, respondPluginAgent, streamPluginCapability, type PluginCapabilityStreamEvent, type PluginDevelopmentSession } from '@renderer/core/engine/plugins'
import { getEngineSource } from '@renderer/core/engine/source'
import { invokeExtensionTool } from './host'
import { extensionRegistry } from './registry'
import { executeExtensionCommand, extensionHostContext } from './interactions'
import { withPluginJitConsent } from './jit-consent'
import { PluginRunInteraction, type PluginRunDecision, type PluginRunPending } from './PluginRunInteraction'
import {
  evaluateVisibleWhen,
  nativeInitialValues,
  parseNativeDocument,
  readSafeStatePath,
  resolveNativeArgs,
  setSafeStatePath,
  type NativeAction,
  type NativeNode,
  type NativeStreamCapability,
  type NativeStreamStatus,
} from './native-document'
import type { ExtensionContext, ExtensionPage } from './types'

const MAX_LIST_VISIBLE = 100
const MAX_NATIVE_STREAM_CHARS = 512 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readStreamStatus(value: unknown): NativeStreamStatus | null {
  if (!isRecord(value) || typeof value.phase !== 'string') return null
  return value as unknown as NativeStreamStatus
}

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
  const [streamDecision, setStreamDecision] = useState<PluginRunDecision | null>(null)
  const [activeStreamTarget, setActiveStreamTarget] = useState<string | null>(null)
  const lock = useRef(false)
  const mountSeq = useRef(0)
  const stateRef = useRef(pageState)
  stateRef.current = pageState
  const valuesRef = useRef(values)
  valuesRef.current = values
  const activeStreamRef = useRef<{ controller: AbortController; capability: NativeStreamCapability; runId?: string; target: string } | null>(null)

  const cancelActiveStream = useCallback((): void => {
    const active = activeStreamRef.current
    if (!active) return
    active.controller.abort()
  }, [])

  const updateStreamStatus = useCallback((statusTarget: string | undefined, status: NativeStreamStatus): void => {
    if (!statusTarget) return
    setPageState(prev => setSafeStatePath(prev, statusTarget, status))
  }, [])

  const executeStreamAction = async (
    action: Extract<NativeAction, { stream: NativeStreamCapability }>,
    args: Record<string, unknown>,
    seqGuard: number,
  ): Promise<void> => {
    cancelActiveStream()
    const controller = new AbortController()
    const source = getEngineSource()
    const identity = {
      pluginId: page.identity.pluginId,
      revision: page.identity.revision,
      hash: page.identity.hash,
      devSessionId: development?.devSessionId,
      sessionId: context.sessionId,
    }
    const streamHandle: { controller: AbortController; capability: NativeStreamCapability; runId?: string; target: string } = {
      controller,
      capability: action.stream,
      target: action.target,
    }
    activeStreamRef.current = streamHandle
    setActiveStreamTarget(action.target)
    setStreamDecision(null)

    const initialExisting = action.append ? String(readSafeStatePath(stateRef.current, action.target) ?? '') : ''
    let buffer = initialExisting
    let truncated = false
    let rafId: number | null = null
    let pendingFlush = false
    let parked: PluginRunPending | undefined
    let terminal = false
    let lastStatus: NativeStreamStatus = { phase: 'streaming', updatedAt: Date.now() }

    const valid = (): boolean => seqGuard === mountSeq.current && activeStreamRef.current === streamHandle && source === getEngineSource()
    const commitBuffer = (): void => {
      pendingFlush = false
      rafId = null
      if (!valid()) return
      setPageState(prev => setSafeStatePath(prev, action.target, buffer))
    }
    const scheduleFlush = (): void => {
      if (pendingFlush) return
      pendingFlush = true
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(commitBuffer)
      } else {
        queueMicrotask(commitBuffer)
      }
    }
    const flushNow = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      if (pendingFlush) commitBuffer()
    }

    if (!action.append) {
      setPageState(prev => setSafeStatePath(prev, action.target, ''))
    }
    updateStreamStatus(action.statusTarget, lastStatus)

    const dispatch = async (event: PluginCapabilityStreamEvent): Promise<void> => {
      if (!valid()) throw new Error('插件会话或页面已变化。')
      if (event.type === 'started') {
        if (event.runId) streamHandle.runId = event.runId
        parked = undefined
        setStreamDecision(null)
        lastStatus = {
          phase: 'streaming',
          runId: event.runId ?? lastStatus.runId,
          model: event.model ?? lastStatus.model,
          updatedAt: Date.now(),
        }
        updateStreamStatus(action.statusTarget, lastStatus)
        return
      }
      if (event.type === 'text-delta') {
        if (truncated) return
        const remaining = MAX_NATIVE_STREAM_CHARS - buffer.length
        if (event.text.length >= remaining) {
          buffer += event.text.slice(0, Math.max(0, remaining)) + '\n\n> [输出已达到单次流式上限，已停止接收后续内容]'
          truncated = true
          flushNow()
          controller.abort()
          return
        }
        buffer += event.text
        scheduleFlush()
        return
      }
      if (event.type === 'tool-start') {
        lastStatus = { ...lastStatus, phase: 'streaming', activeTool: event.toolName, updatedAt: Date.now() }
        updateStreamStatus(action.statusTarget, lastStatus)
        return
      }
      if (event.type === 'tool-end') {
        lastStatus = { ...lastStatus, phase: 'streaming', activeTool: undefined, updatedAt: Date.now() }
        updateStreamStatus(action.statusTarget, lastStatus)
        return
      }
      if (event.type === 'pending') {
        flushNow()
        streamHandle.runId = event.runId
        parked = event
        lastStatus = { ...lastStatus, phase: 'waiting', runId: event.runId, activeTool: undefined, updatedAt: Date.now() }
        updateStreamStatus(action.statusTarget, lastStatus)
        setStreamDecision({
          event,
          ready: false,
          respond: async () => { throw new Error('正在准备确认请求。') },
          cancel: () => controller.abort(),
        })
        return
      }
      if (event.type === 'error') {
        flushNow()
        lastStatus = { ...lastStatus, phase: 'error', activeTool: undefined, error: event.error.message, updatedAt: Date.now() }
        updateStreamStatus(action.statusTarget, lastStatus)
      }
    }

    try {
      let finalOutput = await withPluginJitConsent(
        () => streamPluginCapability(
          { ...identity, capability: action.stream, method: 'stream', args },
          { signal: controller.signal, onEvent: dispatch },
        ),
        {
          pluginId: page.identity.pluginId,
          pluginName: page.title,
          revision: page.identity.revision,
          sessionId: context.sessionId,
          disabled: Boolean(development),
        },
      )

      while (isRecord(finalOutput) && finalOutput.status === 'blocked') {
        if (!parked) throw new Error('插件任务已暂停，但未提供可确认的请求。')
        const request = parked
        controller.signal.throwIfAborted()
        finalOutput = await new Promise<unknown>((resolve, reject) => {
          let responding = false
          const onCancel = (): void => {
            controller.signal.removeEventListener('abort', onCancel)
            reject(controller.signal.reason ?? new Error('插件任务已取消。'))
          }
          controller.signal.addEventListener('abort', onCancel, { once: true })
          setStreamDecision({
            event: request,
            ready: true,
            cancel: () => controller.abort(),
            respond: async output => {
              if (!valid() || responding || parked !== request) throw new Error('当前确认请求已结束或变化。')
              responding = true
              let resumed = false
              try {
                const next = await respondPluginAgent(
                  { ...identity, runId: request.runId, requestId: request.pending.requestId, toolCallId: request.pending.toolCallId, output },
                  {
                    signal: controller.signal,
                    onEvent: async value => {
                      if (value.type === 'started') resumed = true
                      if (value.type === 'error' && !resumed) return
                      await dispatch(value)
                    },
                  },
                )
                controller.signal.removeEventListener('abort', onCancel)
                resolve(next)
              } catch (cause) {
                responding = false
                if (resumed || !valid()) {
                  controller.signal.removeEventListener('abort', onCancel)
                  reject(cause)
                }
                throw cause
              }
            },
          })
        })
      }

      terminal = true
      flushNow()
      if (!valid()) return
      // If provider returned a final string without text-delta frames, still populate target.
      if (!buffer && isRecord(finalOutput) && typeof finalOutput.text === 'string') {
        buffer = finalOutput.text
        setPageState(prev => setSafeStatePath(prev, action.target, buffer))
      }
      if (action.finalTarget) {
        setPageState(prev => setSafeStatePath(prev, action.finalTarget!, finalOutput))
      }
      lastStatus = { ...lastStatus, phase: 'completed', activeTool: undefined, error: undefined, updatedAt: Date.now() }
      updateStreamStatus(action.statusTarget, lastStatus)
    } catch (cause) {
      flushNow()
      if (valid()) {
        if (truncated) {
          lastStatus = { ...lastStatus, phase: 'completed', activeTool: undefined, updatedAt: Date.now() }
          updateStreamStatus(action.statusTarget, lastStatus)
        } else if (controller.signal.aborted) {
          lastStatus = { ...lastStatus, phase: 'cancelled', activeTool: undefined, updatedAt: Date.now() }
          updateStreamStatus(action.statusTarget, lastStatus)
        } else {
          const message = cause instanceof Error ? cause.message : String(cause)
          lastStatus = { ...lastStatus, phase: 'error', activeTool: undefined, error: message, updatedAt: Date.now() }
          updateStreamStatus(action.statusTarget, lastStatus)
          throw cause
        }
      }
    } finally {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (!terminal && action.stream === 'agents.manage' && streamHandle.runId && source === getEngineSource()) {
        void invokePluginCapability({ ...identity, capability: 'agents.manage', method: 'cancel', args: { runId: streamHandle.runId } }).catch(() => {})
      }
      controller.abort()
      if (activeStreamRef.current === streamHandle) {
        activeStreamRef.current = null
        setActiveStreamTarget(null)
        setStreamDecision(null)
      }
    }
  }

  const executeAction = async (action: NativeAction, item?: Record<string, unknown>, seqGuard?: number): Promise<void> => {
    const registration = development
      ? { identity: page.identity, application: page.application, contributes: page.application?.manifest.contributes ?? {} }
      : extensionRegistry.getRegistration(page.identity.pluginId)
    if (!registration) throw new Error('插件已关闭。')
    const args = resolveNativeArgs(action.args ?? {}, valuesRef.current, stateRef.current, item)
    if (action.stream) {
      await executeStreamAction(action, args, seqGuard ?? mountSeq.current)
      return
    }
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
    return () => { mountSeq.current++; cancelActiveStream() }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document, page.scope === 'session' ? context.sessionId : null, context.workspacePath])

    const run = async (action: NativeAction, item?: Record<string, unknown>): Promise<void> => {
    if (lock.current) return
    lock.current = true; setBusy(true); setError('')
    if (!action.stream && !action.resultTarget) setResult(undefined)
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
    if (node.type === 'markdown') return <Markdown key={key} text={resolvedText} renderImages={false} readOnly />
    if (node.type === 'streamMarkdown') {
      const status = node.statusFrom ? readStreamStatus(readSafeStatePath(pageState, node.statusFrom)) : null
      const isStreamingHere = (node.textFrom && activeStreamTarget === node.textFrom) || status?.phase === 'streaming' || status?.phase === 'waiting'
      const statusLabel = status?.phase === 'waiting'
        ? '等待确认…'
        : status?.phase === 'streaming'
          ? (status.activeTool ? `正在调用工具：${status.activeTool}` : '正在生成…')
          : status?.phase === 'cancelled'
            ? '已停止生成'
            : status?.phase === 'error'
              ? (status.error ?? '流式生成失败')
              : isStreamingHere
                ? '正在生成…'
                : ''
      return (
        <div key={key} className={`extension-native__stream${isStreamingHere ? ' is-streaming' : ''}`} aria-live="polite">
          {(statusLabel || (isStreamingHere && node.cancellable !== false)) ? (
            <div className="extension-native__stream-bar">
              <span className={`extension-native__stream-status${status?.phase === 'error' ? ' is-error' : ''}`}>{statusLabel}</span>
              {isStreamingHere && node.cancellable !== false ? (
                <button type="button" className="btn btn--sm btn--ghost" onClick={cancelActiveStream}>停止生成</button>
              ) : null}
            </div>
          ) : null}
          {resolvedText
            ? <Markdown text={resolvedText} renderImages={false} readOnly />
            : (node.placeholder ? <p className="extension-native__empty">{node.placeholder}</p> : null)}
        </div>
      )
    }
    if (['stack', 'row', 'card'].includes(node.type)) return <div key={key} className={`extension-native__${node.type}`}>{node.label ? <strong>{node.label}</strong> : null}{children}</div>
    return <p key={key} className="extension-native__text">{resolvedText}</p>
  }
  if (docLoading) return <div className="extension-native" aria-busy="true"><div className="extension-page__loading" role="status">正在打开插件…</div></div>
  if (docError) return <div className="extension-native"><p role="alert"><ErrorText message={docError} /></p></div>
  if (!document) return <p className="extension-page__notice" role="alert">插件页面文件不可用。</p>
  return <div className="extension-native" aria-busy={busy}>
    {streamDecision ? <div className="extension-native__interaction"><PluginRunInteraction decision={streamDecision} pluginName={page.title} /></div> : null}
    {render(document.root, 'root')}
    {error ? <p role="alert"><ErrorText message={error} /></p> : null}
    {result !== undefined ? <pre className="extension-native__result" aria-label="插件操作结果">{JSON.stringify(result, null, 2)}</pre> : null}
  </div>
}
