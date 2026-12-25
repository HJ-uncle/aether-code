import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { request, requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, isRemoteEngine } from '@renderer/core/engine/source'
import { exportPluginArchiveZip, getPluginTemplate, installPluginImport, listPluginTemplates, listPlugins, parsePluginDraft, pluginExampleArgs, pluginPath, type PluginRecord, type PluginImport, type PluginTemplate, type PluginTemplateSummary } from '@renderer/core/engine/plugins'
import { requestExtensionPage } from '../extensions/navigation'
import { notifyResourceCatalogueChanged, subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { toast } from '@renderer/core/toast'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SelectionCheckbox } from '@renderer/ui/SelectionCheckbox'
import { Toggle } from '../settings/SettingsGroup'
import { PluginRunner } from './PluginRunner'
import { PluginArchiveImport } from './PluginArchiveImport'
import { PluginDevelopmentMode } from './PluginDevelopmentMode'
import { PluginPermissions } from './PluginPermissions'
import { PluginSettingsForm } from './PluginSettingsForm'
import { PluginDiagnostics } from './PluginDiagnostics'
import { defaultImportPermissions, groupCapabilitiesByRisk, permissionLabelOf } from './plugin-permission-groups'
import './plugin-manager.css'

type Editor = { id?: string; revision?: number; template?: PluginTemplate; manifest: string; files: Record<string, string>; baseline: string; record?: PluginRecord }
type Tab = 'overview' | 'code' | 'test'
type ImportSource = 'github' | 'directory' | 'archive'
const importStatus: Record<string, string> = { preparing: '正在准备', prepared: '可安装', installing: '正在安装', installed: '已安装', failed: '失败', cancelled: '已取消' }
const fingerprint = (manifest: string, files: Record<string, string>): string => JSON.stringify([manifest, files])
const firstSource = (files: Record<string, string>): string => Object.keys(files).find(path => /\.(?:ts|mts|mjs)$/i.test(path)) ?? Object.keys(files)[0] ?? ''
const ROOT_MANIFEST = 'aether-plugin.json'

/** Plugin content stays on the selected engine; the renderer only edits text and invokes explicit actions. */
export function PluginManager({ ready, onCreateWithAI, menuRequest, requestRevision = 0 }: { ready: boolean; onCreateWithAI: () => void; menuRequest?: 'new-plugin' | 'import-plugin' | 'plugin-development'; requestRevision?: number }): JSX.Element {
  const source = getEngineSource(), mounted = useRef(true), generation = useRef(0)
  const [plugins, setPlugins] = useState<PluginRecord[]>([]), [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const loadedOnce = useRef(false)
  const togglingIds = useRef(new Set<string>())
  const showNotice = useCallback((message: string): void => { if (message) toast.success(message) }, [])
  const [editor, setEditor] = useState<Editor | null>(null), [tab, setTab] = useState<Tab>('overview'), [file, setFile] = useState('')
  const [application, setApplication] = useState<{ id: string; name: string; revision: number } | null>(null)
  const [development, setDevelopment] = useState(false)
  const [selectionMode, setSelectionMode] = useState<'delete' | 'permissions' | null>(null), [selection, setSelection] = useState<string[]>([])
  const deleting = useRef(false), catalogueDirty = useRef(false)
  const [templates, setTemplates] = useState<PluginTemplateSummary[]>([])
  const [testTool, setTestTool] = useState(''), [testArgs, setTestArgs] = useState('{}'), [testOutput, setTestOutput] = useState('')
  const [importing, setImporting] = useState(false), [importSource, setImportSource] = useState<ImportSource>('github')
  const [importUrl, setImportUrl] = useState(''), [importRef, setImportRef] = useState(''), [importSubdir, setImportSubdir] = useState('')
  const [importPreview, setImportPreview] = useState<PluginImport | null>(null)
  const [importFormat, setImportFormat] = useState<'native' | 'remark'>('native')
  const [importGrants, setImportGrants] = useState<string[]>([])
  const [importAutoInvoke, setImportAutoInvoke] = useState(false)
  const [importConfirmOrigin, setImportConfirmOrigin] = useState(false)
  const [studioMode, setStudioMode] = useState(false)
  const [editorCodeMode, setEditorCodeMode] = useState(false)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const current = useCallback(() => mounted.current && source === getEngineSource(), [source])
  const updateBusy = useCallback((value: boolean): void => { if (current()) setBusy(value) }, [current])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++ } }, [])
  const refresh = useCallback(async (preserveFeedback = false, silent = false): Promise<void> => {
    if (!ready) { setLoading(false); return }
    const epoch = ++generation.current
    if (!silent && !loadedOnce.current) setLoading(true)
    if (!preserveFeedback) setError('')
    try {
      const result = await listPlugins()
      if (current() && epoch === generation.current) {
        loadedOnce.current = true
        setPlugins(result)
      }
    }
    catch (cause) { if (current() && epoch === generation.current) setError(previous => [preserveFeedback ? previous : '', cause instanceof Error ? cause.message : String(cause)].filter(Boolean).join(' ')) }
    finally { if (current() && epoch === generation.current) setLoading(false) }
  }, [ready, current])
  useEffect(() => { loadedOnce.current = false; void refresh() }, [refresh])
  useEffect(() => subscribeResourceCatalogueChanges(['plugin'], () => { if (deleting.current) catalogueDirty.current = true; else void refresh(true, true) }), [refresh])
  useEffect(() => { setSelection(ids => ids.filter(id => plugins.some(plugin => plugin.id === id))) }, [plugins])
  const endSelection = (): void => { setSelectionMode(null); setSelection([]) }
  const toggleSelection = (id: string): void => setSelection(ids => ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id])
  const changed = editor && fingerprint(editor.manifest, editor.files) !== editor.baseline
  const leave = async (): Promise<boolean> => !changed || await confirmDialog({ title: '放弃修改？', body: '尚未保存的插件内容将丢失。', confirmText: '放弃修改', danger: true })
  const open = async (plugin?: PluginRecord): Promise<void> => {
    if (busy || !await leave() || !current()) return
    setBusy(true); setError('')
    try {
      const record = plugin ? (await requestOrThrow<{ plugin: PluginRecord }>({ method: 'GET', path: pluginPath(plugin.id) })).plugin : undefined
      let template: PluginTemplate | undefined
      if (!record) {
        const options = await listPluginTemplates()
        template = await getPluginTemplate(options.find(item => item.id === 'native-dashboard')?.id ?? options.find(item => item.id === 'json-tool')?.id ?? options[0].id)
        if (current()) setTemplates(options)
      }
      if (!current()) return
      const value = record ?? template!, manifest = JSON.stringify(value.manifest, null, 2), files = value.files ?? {}
      setEditor({ id: record?.id, revision: record?.revision, record, template, manifest, files, baseline: fingerprint(manifest, files) })
      setEditorCodeMode(!record || studioMode)
      endSelection()
      setApplication(null)
      const tool = value.manifest.tools[0]?.name ?? ''
      setFile(firstSource(files) || ROOT_MANIFEST); setTab('overview'); setTestTool(tool); setTestOutput(''); setTestArgs(pluginExampleArgs(files, tool)); setImporting(false)
    } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) setBusy(false) }
  }
  // A completed engine mutation still changes global contributions after this page unmounts.
  const announce = (action: string, id: string): void => notifyResourceCatalogueChanged({ kind: 'plugin', action, id }, source)
  const refreshAll = (): void => { if (current()) announce('refresh', '*') }
  const permissionsUpdated = (plugin: PluginRecord): void => {
    announce('permissions', plugin.id)
    if (!current()) return
    setPlugins(values => values.map(value => value.id === plugin.id ? plugin : value))
    setEditor(value => value?.id === plugin.id ? { ...value, record: plugin } : value)
  }
  const launch = (plugin: PluginRecord): void => {
    if (busy || !current()) return
    if (!plugin.enabled || !plugin.publishedRevision) { void open(plugin); return }
    const primaryCustomPage = plugin.manifest?.contributes?.pages?.find(page => page.kind === 'native' || page.kind === 'webview')
    if (primaryCustomPage) {
      endSelection()
      requestExtensionPage(`plugin:${plugin.id}:${primaryCustomPage.id}`)
      return
    }
    endSelection(); setApplication({ id: plugin.id, name: plugin.name, revision: plugin.publishedRevision }); setEditor(null); setError('')
  }
  useEffect(() => {
    if (!menuRequest || !ready || busy) return
    if (menuRequest === 'new-plugin') void open()
    else if (menuRequest === 'import-plugin') setImporting(true)
    else if (isRemoteEngine()) showNotice('开发模式仅支持连接本地引擎时打开本地工程目录。')
    else setDevelopment(true)
  }, [menuRequest, ready, requestRevision])
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy || !current()) return
    setBusy(true); setError('')
    try { await action() } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) setBusy(false) }
  }
  const changeTemplate = async (id: string): Promise<void> => {
    if (busy || editor?.id || editor?.template?.id === id || !await leave() || !current()) return
    await run(async () => {
      const template = await getPluginTemplate(id)
      if (!current()) return
      const manifest = JSON.stringify(template.manifest, null, 2), files = template.files
      setEditor({ template, manifest, files, baseline: fingerprint(manifest, files) })
      const tool = template.manifest.tools[0]?.name ?? ''
      setFile(firstSource(files)); setTestTool(tool); setTestOutput(''); setTestArgs(pluginExampleArgs(files, tool))
    })
  }
  const exportArchive = async (): Promise<void> => {
    if (!editor?.id || changed) throw new Error('请先保存当前草稿，再导出。')
    const archive = await exportPluginArchiveZip(editor.id, editor.revision)
    if (!current()) return
    const bytes = Uint8Array.from(atob(archive.base64), character => character.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' })), anchor = document.createElement('a')
    anchor.href = url; anchor.download = archive.fileName.replace(/[/\\]/g, '_'); anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    showNotice(`已导出 r${archive.revision} 插件 ZIP。`)
  }
  const save = async (): Promise<void> => {
    if (!editor) return
    const payload = parsePluginDraft(editor.manifest, editor.files)
    const response = await requestOrThrow<{ plugin: PluginRecord }>({ method: editor.id ? 'PUT' : 'POST', path: editor.id ? pluginPath(editor.id) : '/plugins',
      body: { ...payload, ...(editor.id ? { expectedRevision: editor.revision } : {}) } })
    announce(editor.id ? 'update' : 'create', response.plugin.id)
    if (!current()) return
    const record = response.plugin, manifest = JSON.stringify(record.manifest, null, 2), files = record.files ?? payload.files
    setEditor({ id: record.id, revision: record.revision, record, manifest, files, baseline: fingerprint(manifest, files) })
    showNotice('草稿已保存')
  }
  const publish = async (): Promise<void> => {
    if (!editor?.id || changed) throw new Error('请先保存当前草稿，再发布。')
    const { plugin } = await requestOrThrow<{ plugin: PluginRecord }>({ method: 'POST', path: `${pluginPath(editor.id)}/publish`, body: { expectedRevision: editor.revision } })
    announce('publish', plugin.id)
    if (!current()) return
    setEditor(value => value ? { ...value, record: plugin, revision: plugin.revision } : value)
    showNotice(`版本 ${plugin.manifest.version} 已发布并启用，可在 @ 中选择。`)
  }
  const publishPlugin = (plugin: PluginRecord): void => { void run(async () => {
    const { plugin: updated } = await requestOrThrow<{ plugin: PluginRecord }>({
      method: 'POST',
      path: `${pluginPath(plugin.id)}/publish`,
      body: { expectedRevision: plugin.revision },
    })
    announce('publish', updated.id)
    if (current()) {
      setPlugins(values => values.map(item => item.id === updated.id ? { ...item, ...updated } : item))
      setEditor(value => value?.id === updated.id ? { ...value, record: updated, revision: updated.revision } : value)
      showNotice(`「${updated.name}」v${updated.manifest.version} 已发布并启用。`)
    }
  }) }
  const toggle = (plugin: PluginRecord, enabled: boolean): void => {
    if (togglingIds.current.has(plugin.id) || !current()) return
    togglingIds.current.add(plugin.id)
    setError('')
    // Optimistically flip switch & status dot immediately to avoid full-page busy flash and layout jump.
    const previousEnabled = plugin.enabled
    setPlugins(values => values.map(item => item.id === plugin.id ? { ...item, enabled } : item))
    setEditor(value => value?.id === plugin.id && value.record ? { ...value, record: { ...value.record, enabled } } : value)
    void (async () => {
      try {
        const response = await requestOrThrow<{ plugin?: PluginRecord }>({ method: 'PATCH', path: pluginPath(plugin.id), body: { enabled } })
        const updated = response?.plugin ?? { ...plugin, enabled }
        announce('set_enabled', plugin.id)
        if (current()) {
          setPlugins(values => values.map(item => item.id === plugin.id ? { ...item, ...updated } : item))
          setEditor(value => value?.id === plugin.id && value.record ? { ...value, record: { ...value.record, ...updated } } : value)
        }
      } catch (cause) {
        if (current()) {
          setPlugins(values => values.map(item => item.id === plugin.id ? { ...item, enabled: previousEnabled } : item))
          setEditor(value => value?.id === plugin.id && value.record ? { ...value, record: { ...value.record, enabled: previousEnabled } } : value)
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        togglingIds.current.delete(plugin.id)
      }
    })()
  }
  const remove = async (plugin: PluginRecord): Promise<void> => {
    if (!await confirmDialog({ title: '删除插件', body: `删除「${plugin.name}」及其本地版本？`, confirmText: '删除', danger: true }) || !current()) return
    await run(async () => { await requestOrThrow({ method: 'DELETE', path: pluginPath(plugin.id) }); announce('delete', plugin.id); if (current()) { if (editor?.id === plugin.id) setEditor(null); showNotice('插件已删除') } })
  }
  const removeSelected = async (): Promise<void> => {
    const targets = plugins.filter(plugin => selection.includes(plugin.id))
    if (busy || deleting.current || !targets.length || !current()) return
    deleting.current = true
    setBusy(true)
    try {
      const names = targets.slice(0, 5).map(plugin => `「${plugin.name}」`).join('、')
      if (!await confirmDialog({ title: `删除 ${targets.length} 个插件？`, body: `将删除${names}${targets.length > 5 ? `等 ${targets.length} 个插件` : ''}及其本地版本。此操作无法撤销。`, confirmText: '删除', danger: true }) || !current()) return
      setError('')
      // Older catalogue responses must not put deleted rows back. Our own
      // receipts refresh other surfaces; this list reconciles once at the end.
      generation.current++
      setLoading(false)
      const failed: string[] = []
      let removed = 0
      for (const plugin of targets) {
        if (!current()) return
        try {
          await requestOrThrow({ method: 'DELETE', path: pluginPath(plugin.id), body: { expectedRevision: plugin.revision } })
          announce('delete', plugin.id)
          if (!current()) return
          removed++
          setPlugins(values => values.filter(value => value.id !== plugin.id))
          setSelection(ids => ids.filter(id => id !== plugin.id))
        } catch (cause) {
          if (!current()) return
          failed.push(`${plugin.name}：${cause instanceof Error ? cause.message : String(cause)}`)
        }
      }
      catalogueDirty.current = false
      await refresh()
      if (!current()) return
      if (failed.length) setError(previous => [`已删除 ${removed} 个插件，${failed.length} 个删除失败。${failed.join('；')}`, previous].filter(Boolean).join(' '))
      else { endSelection(); showNotice(`已删除 ${removed} 个插件`) }
    } finally {
      deleting.current = false
      if (current()) {
        setBusy(false)
        if (catalogueDirty.current) { catalogueDirty.current = false; void refresh(true) }
      }
    }
  }
  const patchManifest = (key: string, value: string): void => {
    setEditor(previous => {
      if (!previous) return previous
      try { const manifest = JSON.parse(previous.manifest) as Record<string, unknown>; return { ...previous, manifest: JSON.stringify({ ...manifest, [key]: value }, null, 2) } }
      catch { return previous }
    })
  }
  const syncImportSelection = (preview: PluginImport | null): void => {
    setImportPreview(preview)
    setImportConfirmOrigin(false)
    setImportAutoInvoke(false)
    if (!preview?.manifest) { setImportGrants([]); return }
    const requested = preview.manifest.permissions?.requested ?? []
    if (preview.upgradeInfo?.sameOrigin) {
      setImportGrants([...new Set([...preview.upgradeInfo.diff.retained, ...defaultImportPermissions(preview.upgradeInfo.diff.added)])])
    } else {
      setImportGrants(defaultImportPermissions(requested))
    }
  }
  const pickImportFolder = async (): Promise<void> => {
    const picked = await window.aether.fs.pickFolder()
    if (picked && current()) {
      setImportUrl(picked)
      syncImportSelection(null)
    }
  }
  const previewImport = async (): Promise<void> => {
    if (!current()) return
    const response = await request<{ import: PluginImport }>({ method: 'POST', path: '/plugins/imports/preview', body: { source: importSource, format: importFormat,
      ...(importSource === 'github' ? { url: importUrl, ...(importRef ? { ref: importRef } : {}), ...(importSubdir ? { subdir: importSubdir } : {}) } : {}),
      ...(importSource === 'directory' ? { path: importUrl } : {}) } })
    if (current() && response.data?.import) syncImportSelection(response.data.import)
    if (!response.ok) {
      // A failed import still has a durable job receipt. Keep it visible in the
      // preview card so the user can refresh or retry without a duplicate banner.
      if (response.data?.import) return
      throw new Error(response.message || '插件预览失败，请查看导入状态。')
    }
  }
  const install = async (mode: 'enable' | 'draft' = 'enable'): Promise<void> => {
    if (!importPreview) return
    const isUpgrade = Boolean(importPreview.upgradeInfo)
    const plugin = await installPluginImport(importPreview.jobId, {
      mode,
      ...(mode === 'enable' ? { grantedPermissions: importGrants, allowAiAutoInvoke: importAutoInvoke } : {}),
      ...(isUpgrade ? { allowUpgrade: true } : {}),
      ...(importConfirmOrigin ? { confirmOriginChange: true } : {}),
    })
    announce('import_install', plugin.id)
    if (current()) {
      setImporting(false)
      syncImportSelection(null)
      showNotice(mode === 'enable'
        ? `「${plugin.name}」已${isUpgrade ? '升级' : '安装'}并启用。`
        : `「${plugin.name}」已导入为草稿，可查看后发布。`)
    }
  }
  let manifest: Record<string, unknown> | null = null
  try { const parsed: unknown = editor ? JSON.parse(editor.manifest) : null; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown> } catch { /* Preserve invalid editor JSON. */ }
  const tools = Array.isArray(manifest?.tools) ? manifest.tools.filter((tool): tool is { name: string; entry?: string } => Boolean(tool && typeof tool === 'object' && typeof tool.name === 'string')) : []
  const filtered = plugins.filter(plugin => `${plugin.name} ${plugin.description} ${plugin.id}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  const selectedPlugins = plugins.filter(plugin => selection.includes(plugin.id))
  const selectedVisible = filtered.filter(plugin => selection.includes(plugin.id)).length
  const toggleAll = (): void => setSelection(ids => selectedVisible === filtered.length ? ids.filter(id => !filtered.some(plugin => plugin.id === id)) : [...new Set([...ids, ...filtered.map(plugin => plugin.id)])])
  if (development) return <PluginDevelopmentMode ready={ready} onBack={() => setDevelopment(false)} />
  if (application) return <PluginRunner key={`${source}:${application.id}:${application.revision}`} {...application} onBack={() => setApplication(null)} onEdit={() => { const plugin = plugins.find(item => item.id === application.id); if (plugin) void open(plugin) }} />
  return <section className="work-plugins" aria-label="插件管理">
    <header className={`work-plugins__heading${editor || importing ? ' work-plugins__heading--detail' : ''}`}>
      <div className="work-plugins__title">{editor || importing ? <button type="button" className="btn btn--ghost" aria-label="返回插件列表" disabled={busy} onClick={() => { void (async () => { if (await leave() && current()) { setEditor(null); setEditorCodeMode(false); setImporting(false); setError('') } })() }}><Icon name="chevron-left" size={18} /></button> : null}
        <div><h1>{importing ? '导入插件' : editor ? editor.id ? (editorCodeMode ? `编辑插件 · ${editor.record?.name ?? editor.id}` : `${editor.record?.name ?? editor.id}`) : '新建插件' : '插件'}</h1><p>{importing ? '从仓库或本地文件添加能力。' : editor && editor.id && !editorCodeMode ? (editor.record?.description ?? '管理此插件的开关、权限与调用方式。') : '安装或创建工具，按需用于对话。'}</p></div></div>
      {!editor && !importing ? <div className="work-plugins__actions">
        <button type="button" className="btn btn--primary" disabled={!ready || busy} onClick={() => { setImporting(true); syncImportSelection(null); setImportUrl(''); setImportRef(''); setImportSubdir(''); setError('') }}>导入插件</button>
        <button type="button" className="btn btn--ghost" aria-pressed={studioMode} disabled={!ready || busy} onClick={() => setStudioMode(value => !value)}><Icon name="file-edit-outline" size={16} />{studioMode ? '收起工作室' : '插件工作室'}</button>
        {studioMode ? <>
          <button type="button" className="btn btn--ghost" disabled={!ready || busy} onClick={onCreateWithAI}><Icon name="model" size={16} />AI 创建</button>
          {!isRemoteEngine() ? <button type="button" className="btn btn--ghost" disabled={!ready || busy} onClick={() => setDevelopment(true)}><Icon name="file" size={16} />开发模式</button> : null}
          <button type="button" className="btn btn--ghost" aria-pressed={showDiagnostics} disabled={!ready || busy} onClick={() => setShowDiagnostics(v => !v)}><Icon name="activity" size={16} />{showDiagnostics ? '收起诊断' : '运行诊断'}</button>
          <button type="button" className="btn" disabled={!ready || busy} onClick={() => { void open() }}><Icon name="plus" size={16} />新建插件</button>
        </> : null}
      </div> : null}
    </header>
    {error ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
    {ready && studioMode && showDiagnostics && !editor && !importing ? <PluginDiagnostics ready={ready} /> : null}
    {!ready ? <p className="work-plugins__empty" role="status">连接引擎后管理插件。</p> : importing ? <div className="work-plugins__import work-plugins__surface">
      <div className="work-plugins__segments" role="tablist" aria-label="插件来源">{(['github', 'directory', 'archive'] as const).map(value => <button key={value} type="button" role="tab" aria-selected={importSource === value} disabled={busy} onClick={() => { setImportSource(value); setImportPreview(null); setImportUrl(''); setImportRef(''); setImportSubdir('') }}>{({ github: 'GitHub', directory: '本地目录', archive: 'ZIP 文件' })[value]}</button>)}</div>
      <label className="work-plugins__field"><span>插件格式</span><Select ariaLabel="插件格式" value={importFormat} disabled={busy} options={[{ value: 'native', label: 'Aether 原生插件' }, { value: 'remark', label: 'remark · Markdown 处理插件' }]} onChange={value => { setImportFormat(value as 'native' | 'remark'); setImportPreview(null) }} /></label><p className="work-plugins__note">{importFormat === 'native' ? '目录中需要 aether-plugin.json 与自包含源码。' : '支持 ESM remark 插件；安装时下载依赖，禁用 npm 安装脚本。'}</p>
      {importSource === 'archive' ? <PluginArchiveImport key={importFormat} format={importFormat} plugins={plugins} onBusyChange={updateBusy} onInstalled={plugin => { announce('import_install', plugin.id); if (current()) showNotice(`「${plugin.name}」已安装。`) }} onDone={() => { if (current()) { setBusy(false); setImporting(false) } }} />
        : <label className="work-plugins__field"><span>{importSource === 'github' ? '仓库地址' : '引擎所在电脑的目录'}</span><div className="work-plugins__path-row"><input className="ui-input" value={importUrl} disabled={busy} placeholder={importSource === 'github' ? 'https://github.com/owner/repository' : 'D:\\plugins\\my-plugin'} onChange={event => { setImportUrl(event.target.value); syncImportSelection(null) }} />{importSource === 'directory' && !isRemoteEngine() ? <button type="button" className="btn" disabled={busy} onClick={() => { void pickImportFolder() }}>选择目录</button> : null}</div></label>}
      {importSource === 'github' ? <div className="work-plugins__two"><label className="work-plugins__field"><span>分支或版本 <small>可选</small></span><input className="ui-input" value={importRef} disabled={busy} onChange={event => { setImportRef(event.target.value); syncImportSelection(null) }} /></label><label className="work-plugins__field"><span>插件子目录 <small>可选</small></span><input className="ui-input" value={importSubdir} disabled={busy} onChange={event => { setImportSubdir(event.target.value); syncImportSelection(null) }} /></label></div> : null}
      {importSource !== 'archive' ? <button type="button" className="btn" disabled={busy || !importUrl.trim()} onClick={() => { void run(previewImport) }}>{busy ? '读取中…' : '预览插件'}</button> : null}
      {importSource !== 'archive' && importPreview ? <div className="work-plugins__preview">
        <div className="work-plugins__preview-heading"><span className="work-plugins__preview-icon"><Icon name="puzzle" size={19} /></span><div><h2>{importPreview.manifest?.name ?? '导入信息'}</h2><p>{importPreview.manifest?.description}</p></div></div>
        <dl><dt>版本</dt><dd>{importPreview.upgradeInfo ? `v${importPreview.upgradeInfo.existingVersion} → v${importPreview.manifest?.version ?? '—'}` : (importPreview.manifest?.version ?? '—')}</dd><dt>工具</dt><dd>{importPreview.manifest?.tools?.map(tool => tool.name).join('、') || '—'}</dd><dt>状态</dt><dd><span className={`work-plugins__status work-plugins__status--${importPreview.status}`}>{importStatus[importPreview.status] ?? importPreview.status}</span><button type="button" className="btn btn--icon btn--ghost" aria-label="刷新导入状态" title="刷新导入状态" disabled={busy} onClick={() => { void run(async () => { const response = await requestOrThrow<{ import: PluginImport }>({ method: 'GET', path: `/plugins/imports/${encodeURIComponent(importPreview.jobId)}` }); if (current()) syncImportSelection(response.import) }) }}><Icon name="refresh" size={16} /></button></dd></dl>
        {importPreview.upgradeInfo ? <div className={`work-plugins__upgrade-box${importPreview.upgradeInfo.sameOrigin ? '' : ' is-foreign'}`}>
          <strong>{importPreview.upgradeInfo.sameOrigin ? '同源原地升级' : '异源同名替换警示'}</strong>
          <p>{importPreview.upgradeInfo.sameOrigin ? '与已安装插件来源一致，已授权的未变更权限将自动保留。' : '来源与当前已安装插件不一致，继续安装将重置旧版全部授权。'}</p>
          <div className="work-plugins__diff-row">
            {importPreview.upgradeInfo.diff.retained.length ? <span className="work-plugins__diff-tag">保留 {importPreview.upgradeInfo.diff.retained.length} 项</span> : null}
            {importPreview.upgradeInfo.diff.added.length ? <span className="work-plugins__diff-tag is-added">新增 {importPreview.upgradeInfo.diff.added.length} 项</span> : null}
            {importPreview.upgradeInfo.diff.removed.length ? <span className="work-plugins__diff-tag is-removed">移除 {importPreview.upgradeInfo.diff.removed.length} 项</span> : null}
          </div>
          {!importPreview.upgradeInfo.sameOrigin ? <label className="work-plugins__confirm-origin"><input type="checkbox" checked={importConfirmOrigin} disabled={busy} onChange={event => setImportConfirmOrigin(event.target.checked)} /><span>我确认替换异源插件并重置旧版授权</span></label> : null}
        </div> : null}
        {importPreview.manifest?.permissions?.requested?.length ? <div className="work-plugins__perm-groups">
          <h3>平台权限（可按需调整，未勾选的高风险权限使用时将弹窗确认）</h3>
          {groupCapabilitiesByRisk(importPreview.manifest.permissions.requested).map(({ bucket, items }) => <div key={bucket.id} className={`work-plugins__perm-bucket work-plugins__perm-bucket--${bucket.tone}`}>
            <div className="work-plugins__perm-bucket-head"><strong>{bucket.title}</strong><span>{bucket.description}</span></div>
            <div className="work-plugins__perm-items">{items.map(cap => {
              const info = permissionLabelOf(cap)
              const checked = importGrants.includes(cap)
              const isAdded = importPreview.upgradeInfo?.diff.added.includes(cap)
              return <label key={cap} className="work-plugins__perm-item"><input type="checkbox" checked={checked} disabled={busy} onChange={event => setImportGrants(prev => event.target.checked ? [...new Set([...prev, cap])] : prev.filter(id => id !== cap))} /><span><strong>{info.title}{isAdded ? '（新增）' : ''}</strong><small>{info.summary}</small></span></label>
            })}</div>
          </div>)}
        </div> : null}
        {importPreview.manifest ? <label className="work-plugins__auto-invoke"><input type="checkbox" checked={importAutoInvoke} disabled={busy} onChange={event => setImportAutoInvoke(event.target.checked)} /><span>允许 AI 在对话中按需自动调用此插件工具（通过 load_tools 延迟加载，不占用首轮 Token）</span></label> : null}
        {importPreview.error ? <p className="work-plugins__inline-error" role="alert"><ErrorText message={importPreview.error} fallback="插件导入失败，请检查导入状态。" /></p> : null}
        {importPreview.requirements ? <details><summary>运行要求</summary><pre>{JSON.stringify(importPreview.requirements, null, 2)}</pre></details> : null}
        <div className="work-plugins__preview-actions">
          <button type="button" className="btn btn--primary" disabled={busy || !importPreview.manifest || Boolean(importPreview.upgradeInfo && !importPreview.upgradeInfo.sameOrigin && !importConfirmOrigin) || (importPreview.status !== 'prepared' && !(importPreview.status === 'failed' && importPreview.failureStage === 'install'))} onClick={() => { void run(() => install('enable')) }}>{importPreview.upgradeInfo ? '升级并启用' : '安装并启用'}</button>
          <button type="button" className="btn btn--ghost" disabled={busy || !importPreview.manifest || Boolean(importPreview.upgradeInfo && !importPreview.upgradeInfo.sameOrigin && !importConfirmOrigin) || (importPreview.status !== 'prepared' && !(importPreview.status === 'failed' && importPreview.failureStage === 'install'))} onClick={() => { void run(() => install('draft')) }}>仅保存为草稿</button>
        </div>
      </div> : null}
    </div> : editor ? !editorCodeMode && editor.record ? (
      <div className="work-plugins__editor-shell">
        <div className="work-plugins__editor-bar">
          <span className={`work-plugins__editor-state${editor.record.publishedRevision && editor.record.enabled ? '' : ' is-inactive'}`}>
            <i aria-hidden="true" />
            {`v${editor.record.manifest.version}`}
            {editor.record.publishedRevision ? (editor.record.enabled ? ' · 已启用' : ' · 已停用') : ' · 草稿'}
          </span>
          <div className="work-plugins__actions">
            {!editor.record.publishedRevision ? (
              <button type="button" className="btn btn--primary" disabled={busy} onClick={() => publishPlugin(editor.record!)}>发布并启用</button>
            ) : <>
              {editor.record.revision > editor.record.publishedRevision ? (
                <button type="button" className="btn btn--primary" disabled={busy} onClick={() => publishPlugin(editor.record!)}>发布 r{editor.record.revision}</button>
              ) : null}
              <Toggle label={`启用插件 ${editor.record.name}`} checked={editor.record.enabled} disabled={busy} onChange={enabled => toggle(editor.record!, enabled)} />
            </>}
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { void run(exportArchive) }}><Icon name="download" size={15} />导出 ZIP</button>
            <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { setEditorCodeMode(true); setTab('code') }}><Icon name="file-edit-outline" size={15} />编辑代码</button>
          </div>
        </div>
        <div className="work-plugins__editor">
          {tools.length > 0 ? <p className="work-plugins__note">包含工具：{tools.map(t => t.name).join('、')}</p> : null}
          {editor.record.manifest?.settingsSchema ? <PluginSettingsForm key={`settings:${editor.id}:${editor.record.revision}`} pluginId={editor.id!} pluginName={editor.record.name} /> : null}
          <PluginPermissions key={editor.id} plugins={[editor.record]} onUpdated={permissionsUpdated} onBusyChange={updateBusy} />
          <details style={{ marginTop: 18 }}>
            <summary>版本与来源（r{editor.record.revision}）</summary>
            <ul className="work-plugins__versions">{(editor.record.revisions ?? []).map(version => <li key={version.revision}><strong>r{version.revision}</strong><span>{version.revision === editor.record?.publishedRevision ? '已发布' : '草稿'}</span><code title={version.hash}>{version.hash.slice(0, 22)}</code></li>)}</ul>
            {editor.record.source ? <pre>{JSON.stringify(editor.record.source, null, 2)}</pre> : null}
          </details>
        </div>
      </div>
    ) : <>
      <div className="work-plugins__editor-shell"><div className="work-plugins__editor-bar"><span className="work-plugins__editor-state"><i aria-hidden="true" />{editor.record?.publishedRevision ? `已发布 r${editor.record.publishedRevision}${editor.record.enabled ? ' · 已启用' : ' · 已停用'}` : '尚未发布'}{changed ? ' · 有未保存修改' : ''}</span><div className="work-plugins__actions">{editor.id ? <button type="button" className="btn btn--ghost" disabled={busy || Boolean(changed)} onClick={() => setEditorCodeMode(false)}>返回简洁设置</button> : null}<button type="button" className="btn btn--icon btn--ghost" aria-label="导出插件 ZIP" title={!editor.id || changed ? '先保存草稿，再导出 ZIP' : `导出 r${editor.revision} 插件 ZIP`} disabled={busy || !editor.id || Boolean(changed)} onClick={() => { void run(exportArchive) }}><Icon name="download" size={17} /></button><button type="button" className="btn" disabled={busy || (!changed && Boolean(editor.id))} onClick={() => { void run(save) }}>保存草稿</button><button type="button" className="btn btn--primary" disabled={busy || !editor.id || Boolean(changed)} onClick={() => { void run(publish) }}>发布并启用</button></div></div>
      <div className="work-plugins__segments" role="tablist" aria-label="插件开发">{(['overview', 'code', 'test'] as const).map(value => <button key={value} type="button" role="tab" aria-selected={tab === value} disabled={busy} onClick={() => setTab(value)}>{({ overview: '设置与权限', code: '代码', test: '测试' })[value]}</button>)}</div>
      <div className="work-plugins__editor" role="tabpanel" aria-label={{ overview: '设置与权限', code: '代码', test: '测试' }[tab]}>
        {tab === 'overview' ? <>{!editor.id && editor.template ? <><label className="work-plugins__field"><span>官方模板</span><Select ariaLabel="官方模板" value={editor.template.id} disabled={busy} options={templates.map(template => ({ value: template.id, label: template.name, description: template.description }))} onChange={value => { void changeTemplate(value) }} /></label><p className="work-plugins__note">{editor.template.description}</p></> : null}{!manifest ? <p role="alert">清单 JSON 无效，请在「代码 → aether-plugin.json」中修正。</p> : <><div className="work-plugins__two">{[['name', '名称'], ['id', '标识'], ['version', '版本']].map(([key, label]) => <label className="work-plugins__field" key={key}><span>{label}</span><input className="ui-input" value={String(manifest[key] ?? '')} disabled={busy || (key === 'id' && Boolean(editor.id))} onChange={event => patchManifest(key, event.target.value)} /></label>)}</div><label className="work-plugins__field"><span>用途</span><textarea className="ui-input" rows={2} value={String(manifest.description ?? '')} disabled={busy} onChange={event => patchManifest('description', event.target.value)} /></label></>}{editor.record?.manifest?.settingsSchema ? <PluginSettingsForm key={`code-settings:${editor.id}:${editor.record.revision}`} pluginId={editor.id!} pluginName={editor.record.name} disabled={Boolean(changed)} /> : null}{editor.record ? <div style={{ marginTop: 14 }}><PluginPermissions key={editor.id} plugins={[editor.record]} disabled={Boolean(changed)} onUpdated={permissionsUpdated} onBusyChange={updateBusy} />{changed ? <p className="work-plugins__note">先保存草稿，再调整权限。</p> : null}</div> : null}{editor.record ? <details style={{ marginTop: 16 }}><summary>版本历史（r{editor.record.revision}）</summary><ul className="work-plugins__versions">{(editor.record.revisions ?? []).map(version => <li key={version.revision}><strong>r{version.revision}</strong><span>{version.revision === editor.record?.publishedRevision ? '已发布' : '草稿'}</span><code title={version.hash}>{version.hash.slice(0, 22)}</code></li>)}</ul>{editor.record.source ? <pre>{JSON.stringify(editor.record.source, null, 2)}</pre> : null}</details> : null}</> : null}
        {tab === 'code' ? <><div className="work-plugins__source-bar"><label><span className="sr-only">文件</span><Select ariaLabel="选择文件" value={file} disabled={busy} options={[{ value: ROOT_MANIFEST, label: `${ROOT_MANIFEST}（插件清单）` }, ...Object.keys(editor.files).filter(path => path !== ROOT_MANIFEST).map(path => ({ value: path, label: path }))]} onChange={setFile} /></label><button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { let index = 1; while (editor.files[`tools/tool-${index}.ts`] !== undefined) index++; const path = `tools/tool-${index}.ts`; setEditor({ ...editor, files: { ...editor.files, [path]: '' } }); setFile(path) }}>添加文件</button><button type="button" className="btn btn--ghost" disabled={busy || !file || file === ROOT_MANIFEST || Object.keys(editor.files).length < 1} onClick={() => { const files = { ...editor.files }; delete files[file]; setEditor({ ...editor, files }); setFile(firstSource(files) || ROOT_MANIFEST) }}>移除文件</button></div><textarea className="ui-input work-plugins__code" aria-label={`代码 ${file}`} spellCheck={false} value={file === ROOT_MANIFEST ? editor.manifest : editor.files[file] ?? ''} disabled={busy || !file} onChange={event => { if (file === ROOT_MANIFEST) setEditor({ ...editor, manifest: event.target.value }); else setEditor({ ...editor, files: { ...editor.files, [file]: event.target.value } }) }} /><p className="work-plugins__note">{file === ROOT_MANIFEST ? '直接编辑插件清单 JSON，保存草稿后同步生效。' : '支持 Node 24 原生 TypeScript（.ts/.mts）与 $AE.defineTools() 单文件多工具。'}</p></> : null}
        {tab === 'test' ? <><p className="work-plugins__note">测试会运行已保存的插件代码（独立进程）。</p><label className="work-plugins__field"><span>测试工具</span><Select ariaLabel="测试工具" value={testTool} disabled={busy} options={tools.map(tool => ({ value: tool.name, label: tool.name }))} onChange={value => { setTestTool(value); setTestArgs(pluginExampleArgs(editor.files, value)); setTestOutput('') }} /></label><label className="work-plugins__field"><span>参数 JSON</span><textarea className="ui-input work-plugins__args" aria-label="测试参数 JSON" value={testArgs} disabled={busy} onChange={event => setTestArgs(event.target.value)} /></label><button type="button" className="btn" disabled={busy || !editor.id || Boolean(changed) || !testTool || !tools.some(tool => tool.name === testTool)} onClick={() => { void run(async () => { const result = await requestOrThrow({ method: 'POST', path: `${pluginPath(editor.id!)}/test`, body: { revision: editor.revision, tool: testTool, args: JSON.parse(testArgs) } }); if (current()) setTestOutput(JSON.stringify(result, null, 2)) }) }}>运行测试</button>{testOutput ? <pre className="work-plugins__result" aria-label="插件测试结果">{testOutput}</pre> : null}</> : null}
      </div></div>
    </> : <>
      <div className="work-plugins__toolbar">
      <label className="work-plugins__search ui-input-shell"><Icon name="search" size={16} /><input className="ui-input-field" aria-label="搜索插件" value={query} placeholder="搜索插件" disabled={busy} onChange={event => { setQuery(event.target.value); setSelection([]) }} /></label>
      <div className="work-plugins__actions">
        {selectionMode ? <>
          <label className="work-plugins__selection"><SelectionCheckbox label="全选当前结果" checked={Boolean(filtered.length) && selectedVisible === filtered.length} mixed={selectedVisible > 0 && selectedVisible < filtered.length} disabled={busy || loading || !filtered.length} onChange={toggleAll} /><span>已选择 {selectedPlugins.length} 个插件</span></label>
          {selectionMode === 'delete' ? <button type="button" className="btn btn--icon btn--ghost work-plugins__delete" aria-label="删除所选插件" title="删除所选插件" disabled={busy || loading || !selectedPlugins.length} onClick={() => { void removeSelected() }}><Icon name="trash" size={16} /></button> : null}
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={endSelection}>完成</button>
        </> : <>
          {plugins.length > 1 ? <>
            <button type="button" className="btn btn--ghost" disabled={busy || loading} onClick={() => { setSelectionMode('permissions'); setSelection([]) }}><Icon name="shield" size={16} />权限管理</button>
            <button type="button" className="btn btn--ghost" disabled={busy || loading} onClick={() => { setSelectionMode('delete'); setSelection([]) }}><Icon name="checkbox-multiple-marked-outline" size={16} />批量删除</button>
          </> : null}
        </>}
        <button type="button" className="btn btn--icon btn--ghost work-plugins__refresh" aria-label="刷新插件" title="刷新插件" disabled={loading || busy} onClick={refreshAll}><Icon name="refresh" size={16} /></button>
      </div>
    </div>
      {loading ? <p className="work-plugins__empty" role="status">正在读取插件…</p> : filtered.length ? <ul className="work-plugins__list" aria-label="已安装插件">{filtered.map(plugin => <li key={plugin.id} className={selectionMode && selection.includes(plugin.id) ? 'is-selected' : undefined}>
        {selectionMode ? <SelectionCheckbox label={`选择插件 ${plugin.name}`} checked={selection.includes(plugin.id)} disabled={busy} onChange={() => toggleSelection(plugin.id)} /> : null}
        <button type="button" className="work-plugins__row" aria-label={`${selectionMode ? '勾选插件' : '打开插件'} ${plugin.name}`} aria-pressed={selectionMode ? selection.includes(plugin.id) : undefined} disabled={busy} onClick={() => selectionMode ? toggleSelection(plugin.id) : launch(plugin)}><Icon name="puzzle" size={20} /><span className="work-plugins__copy"><strong>{plugin.name}</strong><span>{plugin.description}</span></span><small>{plugin.publishedRevision ? plugin.enabled ? '已启用' : '已停用' : '草稿'}</small></button>
        {!selectionMode ? <>{plugin.publishedRevision ? <>{plugin.revision > plugin.publishedRevision ? <button type="button" className="btn btn--sm work-plugins__publish" disabled={busy} onClick={() => publishPlugin(plugin)}>发布 r{plugin.revision}</button> : null}<Toggle label={`启用插件 ${plugin.name}`} checked={plugin.enabled} disabled={busy} onChange={enabled => toggle(plugin, enabled)} /></> : <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={() => publishPlugin(plugin)}>发布并启用</button>}<button type="button" className="btn btn--ghost" aria-label={`设置插件 ${plugin.name}`} title={studioMode ? '编辑插件' : '插件设置与权限'} disabled={busy} onClick={() => { void open(plugin) }}><Icon name={studioMode ? 'file-edit-outline' : 'settings'} size={16} /></button><button type="button" className="btn btn--ghost work-plugins__delete" aria-label={`删除插件 ${plugin.name}`} title="删除插件" disabled={busy} onClick={() => { void remove(plugin) }}><Icon name="trash" size={16} /></button></> : null}
      </li>)}</ul>
        : <div className="work-plugins__empty"><Icon name="puzzle" size={32} /><h2>{query ? '没有匹配的插件' : '添加你的第一项能力'}</h2><p>{query ? '尝试其他名称或用途。' : '导入本地插件、从 GitHub 安装，或交给 AI 一句话生成。'}</p></div>}
      {selectionMode === 'permissions' && selectedPlugins.length > 0 ? <div className="work-plugins__surface" style={{ marginTop: 14 }}><PluginPermissions key={selectedPlugins.map(p => p.id).join(',')} plugins={selectedPlugins} onUpdated={permissionsUpdated} onBusyChange={updateBusy} /></div> : null}
    </>}
  </section>
}
