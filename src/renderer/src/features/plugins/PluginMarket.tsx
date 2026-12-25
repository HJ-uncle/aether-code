import { useCallback, useEffect, useState, type JSX } from 'react'
import {
  listPluginMarketCatalogue,
  previewMarketPlugin,
  savePluginMarketSources,
  type PluginImport,
  type PluginMarketCatalogue,
  type PluginMarketItem,
  type PluginMarketSource,
} from '@renderer/core/engine/plugins'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { permissionLabelOf } from './plugin-permission-groups'

const HOST_APP_VERSION = typeof __AETHER_APP_VERSION__ === 'string' && __AETHER_APP_VERSION__ ? __AETHER_APP_VERSION__ : '1.2.6'

export function PluginMarket({
  ready,
  busy,
  onBusyChange,
  onPreviewReady,
}: {
  ready: boolean
  busy: boolean
  onBusyChange: (busy: boolean) => void
  onPreviewReady: (job: PluginImport) => void
}): JSX.Element {
  const [catalogue, setCatalogue] = useState<PluginMarketCatalogue | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [managingSources, setManagingSources] = useState(false)
  const [sourceDrafts, setSourceDrafts] = useState<PluginMarketSource[]>([])
  const [newSourceId, setNewSourceId] = useState('')
  const [newSourceName, setNewSourceName] = useState('')
  const [newSourceUrl, setNewSourceUrl] = useState('')

  const load = useCallback(async (refresh = false): Promise<void> => {
    if (!ready) return
    setLoading(true)
    setError('')
    try {
      const next = await listPluginMarketCatalogue({ hostVersion: HOST_APP_VERSION, refresh })
      setCatalogue(next)
      setSourceDrafts(next.sources)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [ready])

  useEffect(() => { void load(false) }, [load])

  const handleInstallOrUpdate = async (item: PluginMarketItem): Promise<void> => {
    onBusyChange(true)
    setError('')
    try {
      const job = await previewMarketPlugin({
        sourceId: item.sourceId,
        pluginId: item.id,
        hostVersion: HOST_APP_VERSION,
      })
      onPreviewReady(job)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      onBusyChange(false)
    }
  }

  const handleAddSource = (): void => {
    const id = newSourceId.trim().toLowerCase()
    const name = newSourceName.trim()
    const url = newSourceUrl.trim()
    if (!id || !name || !url) {
      setError('请完整填写插件源 ID、名称与 index.json 地址。')
      return
    }
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
      setError('插件源 ID 只能包含小写字母、数字与连字符。')
      return
    }
    if (sourceDrafts.some(s => s.id === id)) {
      setError('插件源 ID 已存在。')
      return
    }
    setError('')
    setSourceDrafts(prev => [...prev, { id, name, url, enabled: true }])
    setNewSourceId('')
    setNewSourceName('')
    setNewSourceUrl('')
  }

  const handleSaveSources = async (): Promise<void> => {
    onBusyChange(true)
    setError('')
    try {
      await savePluginMarketSources(sourceDrafts)
      setManagingSources(false)
      await load(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      onBusyChange(false)
    }
  }

  const items = (catalogue?.items ?? []).filter(item => {
    const q = query.trim().toLocaleLowerCase()
    if (!q) return true
    return `${item.name} ${item.description} ${item.id} ${(item.tags ?? []).join(' ')}`.toLocaleLowerCase().includes(q)
  })

  return (
    <div className="work-plugins__market">
      <div className="work-plugins__toolbar">
        <input
          className="ui-input work-plugins__search"
          placeholder="搜索发现市场中的插件、标签…"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <button type="button" className="btn btn--ghost" disabled={busy || loading} onClick={() => { void load(true) }}>
          <Icon name="refresh" size={15} />刷新索引
        </button>
        <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => setManagingSources(v => !v)}>
          {managingSources ? '收起插件源' : '管理插件源'}
        </button>
      </div>

      {error ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
      {(catalogue?.errors ?? []).map(err => (
        <InlineNotice key={err.sourceId} className="work-plugins__feedback is-error" tone="error">
          插件源「{err.sourceName}」拉取失败：{err.message}
        </InlineNotice>
      ))}

      {managingSources ? (
        <div className="work-plugins__surface work-plugins__market-sources">
          <h3>静态插件源配置（index.json）</h3>
          <p className="work-plugins__note">支持官方或企业内网静态托管的 HTTPS <code>index.json</code> 地址（或本机离线索引路径）；安装仍会执行完整的权限审查与同源/异源校验。</p>
          {sourceDrafts.length ? (
            <ul className="work-plugins__source-list">
              {sourceDrafts.map(src => (
                <li key={src.id} className="work-plugins__source-row">
                  <label className="work-plugins__source-check">
                    <input
                      type="checkbox"
                      checked={src.enabled}
                      onChange={e => setSourceDrafts(prev => prev.map(item => item.id === src.id ? { ...item, enabled: e.target.checked } : item))}
                    />
                    <strong>{src.name}</strong>
                    <code>{src.id}</code>
                  </label>
                  <span className="work-plugins__source-url" title={src.url}>{src.url}</span>
                  <button type="button" className="btn btn--ghost" onClick={() => setSourceDrafts(prev => prev.filter(item => item.id !== src.id))}>移除</button>
                </li>
              ))}
            </ul>
          ) : <p className="work-plugins__note">尚未添加插件源。</p>}

          <div className="work-plugins__source-add">
            <input className="ui-input" placeholder="源 ID（如 corp-hub）" value={newSourceId} onChange={e => setNewSourceId(e.target.value)} />
            <input className="ui-input" placeholder="显示名称" value={newSourceName} onChange={e => setNewSourceName(e.target.value)} />
            <input className="ui-input" placeholder="https://example.com/plugins/index.json" value={newSourceUrl} onChange={e => setNewSourceUrl(e.target.value)} />
            <button type="button" className="btn" onClick={handleAddSource}>添加</button>
          </div>
          <div className="work-plugins__actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { void handleSaveSources() }}>保存并刷新</button>
          </div>
        </div>
      ) : null}

      {loading && !catalogue ? (
        <p className="work-plugins__empty" role="status">正在加载插件发现目录…</p>
      ) : !catalogue?.sources.length ? (
        <div className="work-plugins__surface work-plugins__market-empty">
          <p>尚未配置插件源。点击上方「管理插件源」添加官方或团队内网的静态 <code>index.json</code> 地址即可一键发现与更新插件。</p>
        </div>
      ) : !items.length ? (
        <p className="work-plugins__empty">没有匹配的发现市场插件。</p>
      ) : (
        <div className="work-plugins__grid">
          {items.map(item => (
            <article key={`${item.sourceId}:${item.id}`} className="work-plugins__card">
              <div className="work-plugins__card-head">
                <div>
                  <h3>{item.name}</h3>
                  <span className="work-plugins__meta">v{item.version} · {item.sourceName}{item.uiKind === 'native' ? ' · 原生界面' : ''}</span>
                </div>
                {item.status === 'update_available' ? <span className="work-plugins__badge is-warn">可更新 (v{item.installedVersion})</span> : null}
                {item.status === 'installed' ? <span className="work-plugins__badge">已安装</span> : null}
                {item.status === 'incompatible' ? <span className="work-plugins__badge is-error">版本不兼容</span> : null}
              </div>
              <p className="work-plugins__desc">{item.description}</p>
              {item.incompatibilityReason ? <p className="work-plugins__note is-error">{item.incompatibilityReason}</p> : null}
              {(item.requestedPermissions?.length ?? 0) > 0 ? (
                <div className="work-plugins__tags">
                  {item.requestedPermissions!.map(cap => (
                    <span key={cap} className="work-plugins__tag">{permissionLabelOf(cap).title}</span>
                  ))}
                </div>
              ) : null}
              <div className="work-plugins__card-actions">
                {item.status === 'incompatible' ? (
                  <button type="button" className="btn" disabled>需升级 Aether</button>
                ) : item.status === 'update_available' ? (
                  <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { void handleInstallOrUpdate(item) }}>一键更新</button>
                ) : item.status === 'installed' ? (
                  <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { void handleInstallOrUpdate(item) }}>重新安装</button>
                ) : (
                  <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { void handleInstallOrUpdate(item) }}>安装</button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  )
}
