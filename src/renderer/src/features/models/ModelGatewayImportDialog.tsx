import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { submitModelGatewayImport, type ModelGatewayImportResult } from '@renderer/core/engine/model-settings-request'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import {
  buildModelGatewayImportRequest,
  formatModelGatewayImportError,
  gatewayHttpImportProblem,
  isImagesOnlyGateway,
  parseCodexGatewayConfig,
  parseModelGatewayFileText,
  type ModelGatewayCredentials,
  type ModelGatewayDocument,
  type ModelGatewayInput,
  type ModelGatewayModelSelection
} from '@renderer/core/engine/model-gateway-import'
import { Dialog } from '@renderer/ui/Dialog'
import { gatewayModelKey, imageHostProblem, imageProtocolOptions } from '@renderer/core/engine/image-model-routing'
import type { EngineModel } from '@renderer/core/engine/models'
import { imageHeaderLimit } from '@renderer/core/engine/model-request-headers'
import { Select } from '@renderer/ui/Select'
import { groupModelsByKind, isImageModel } from '@shared/model-kind'
import { Icon } from '@renderer/ui/icons'
import type { ModelGatewayImportFile } from './model-gateway-import-file'
import './model-gateway-import.css'

function importNotice(result: ModelGatewayImportResult | null | undefined): string {
  // models 是账户的完整目录；只有各网关的处理明细属于本次导入。
  const noDetails = '引擎已完成导入，未返回模型明细。'
  if (!Array.isArray(result?.gateways)) return noDetails
  const counts = { created: 0, existing: 0, tombstoned: 0 }
  for (const gateway of result.gateways) {
    for (const state of ['created', 'existing', 'tombstoned'] as const) {
      if (!Array.isArray(gateway?.[state])) return noDetails
      counts[state] += gateway[state].length
    }
  }
  const { created, existing, tombstoned } = counts
  if (existing && !created && !tombstoned) return `已确认 ${existing} 个已有模型。`
  const messages: string[] = []
  if (created) messages.push(`已导入 ${created} 个新模型`)
  if (existing) messages.push(`已确认 ${existing} 个已有模型`)
  if (tombstoned) messages.push(`已跳过 ${tombstoned} 个此前删除的模型`)
  return messages.length ? messages.join('；') + '。' : noDetails
}

const formatLabel = (format: string): string => ({
  'openai-responses': 'OpenAI Responses',
  openai: 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages'
}[format] ?? format)

type ImportModel = ModelGatewayInput['models'][number]

function ImportModelRow({ model, host, issue, checked, disabled, onToggle, onHost, initialHost, imagesOnly }: {
  model: ImportModel; host: string | null; initialHost?: string | null; issue: string | null; checked: boolean; disabled: boolean; imagesOnly: boolean
  onToggle: (checked: boolean) => void; onHost: (host: string | null) => void
}): JSX.Element {
  const labelId = useId(), issueId = useId(), image = isImageModel(model)
  return <div className="model-gateway-import__model-row">
    <label className="model-gateway-import__choice">
      <input type="checkbox" checked={checked} onChange={event => onToggle(event.currentTarget.checked)} />
      <span>{model.displayName || model.modelId}{model.displayName && model.displayName !== model.modelId ? <> <span className="field__hint">{model.modelId}</span></> : null}</span>
    </label>
    {image && imagesOnly && <span className="field__hint">Images API</span>}
    {image && !imagesOnly && <Select className="model-gateway-import__route" panelClassName="model-form__popover" align="end"
      ariaLabel={`${model.modelId} 出图方式`} value={host === null ? 'images' : 'responses'} triggerLabel={host === null ? 'Images API' : 'Responses 工具'}
      options={imageProtocolOptions} disabled={disabled || !checked} onChange={value => onHost(value === 'images' ? null : host ?? initialHost ?? '')} />}
    {image && checked && host !== null && <div className="model-gateway-import__host">
      <label htmlFor={labelId}>调用模型</label>
      <input id={labelId} className="field__input" aria-label={`${model.modelId} 调用模型 ID`} aria-describedby={issue ? issueId : undefined}
        aria-invalid={Boolean(issue && host) || undefined} required disabled={disabled} value={host} placeholder="此网关的对话模型 ID" onChange={event => onHost(event.target.value)} />
      {issue && <span id={issueId} className="field__hint">{issue}</span>}
    </div>}
  </div>
}

interface ModelGatewayImportDialogProps {
  file: ModelGatewayImportFile
  savedModels: readonly EngineModel[]
  onChooseFile: () => void
  onChooseCatalog: () => void
  onClose: () => void
  onImported: (message: string) => void
}

/** 文件、凭据和选择只存在于本弹窗的内存中，关闭即由 React 卸载清空。 */
export function ModelGatewayImportDialog({ file, savedModels, onChooseFile, onChooseCatalog, onClose, onImported }: ModelGatewayImportDialogProps): JSX.Element {
  const [parsedDocument, setDocument] = useState<ModelGatewayDocument | null>(null)
  const [credentials, setCredentials] = useState<ModelGatewayCredentials>({})
  const [insecureConsent, setInsecureConsent] = useState<Record<string, boolean>>({})
  const [selection, setSelection] = useState<ModelGatewayModelSelection>({})
  const [hostEdits, setHostEdits] = useState(() => new Map<string, string | null>())
  const [headerDrafts, setHeaderDrafts] = useState(() => new Map<string, Array<{ id: number; name: string; value: string }>>())
  const nextHeaderId = useRef(0)
  const savedByKey = useMemo(() => new Map(savedModels.filter(model => model.provider.startsWith('gateway:'))
    .map(model => [gatewayModelKey(model.provider.slice('gateway:'.length), model.modelId), model])), [savedModels])
  const document = useMemo(() => parsedDocument && ({ ...parsedDocument, gateways: parsedDocument.gateways.map(gateway => ({ ...gateway,
    models: gateway.models.map(model => {
      const saved = savedByKey.get(gatewayModelKey(gateway.key, model.modelId))
      return model.modelKind === undefined && saved && isImageModel(saved) ? { ...model, modelKind: 'image' as const } : model
    }) })) }), [parsedDocument, savedByKey])
  const [codexConfig, setCodexConfig] = useState(false)
  const [status, setStatus] = useState('正在读取配置…')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const saveInFlight = useRef(false)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [destination, setDestination] = useState(() => ({ file, source: getEngineSource(), engine: getExpectedEngine() }))
  const engineChanged = source !== destination.source

  useEffect(() => {
    const engine = getExpectedEngine()
    setDestination({ file, source: getEngineSource(), engine })
    setError(null)
    setDocument(null)
    setCredentials({})
    setInsecureConsent({})
    setSelection({})
    setHostEdits(new Map())
    setHeaderDrafts(new Map())
    setCodexConfig(false)
    if (file.reading) {
      setStatus('正在读取配置…')
      return
    }
    if (file.catalog?.status === 'choose') {
      setStatus(`配置引用了模型清单 ${file.catalog.name}。`)
      return
    }
    if (file.error) {
      setStatus('文件未解析。')
      setError(file.error)
      return
    }
    if (!file.text?.trim()) {
      setStatus('文件为空，请重新选择。')
      return
    }

    try {
      const codex = file.fileName.toLowerCase() === 'config.toml' || file.fileName.toLowerCase().endsWith('.toml')
      const parsed = codex ? parseCodexGatewayConfig(file.text, file.catalog?.status === 'loaded' ? file.catalog.models : undefined) : undefined
      const document = parsed?.document ?? parseModelGatewayFileText(file.text)
      setDocument(document)
      setCodexConfig(Boolean(parsed))
      if (parsed) setCredentials(parsed.credentials)
      setSelection(Object.fromEntries(document.gateways.map(gateway => [
        gateway.key,
        (gateway.apiFormat === 'openai-responses' || isImagesOnlyGateway(gateway)) && !(engine.mode === 'remote' && gateway.baseUrl.startsWith('http:'))
          ? gateway.models.map(model => model.modelId) : []
      ])))
      setStatus(parsed && file.catalog?.status === 'loaded'
        ? `已读取 ${file.catalog.name}，共 ${document.gateways[0].models.length} 个可导入模型。`
        : parsed ? '已读取当前模型、网关和已有凭据。密钥不会显示，确认导入后才交给引擎保存。'
        : `已解析 ${document.gateways.length} 个网关，确认导入后才会保存所选模型和凭据。`)
    } catch (cause) {
      setStatus('文件未解析。')
      setError(formatModelGatewayImportError(cause instanceof Error ? cause.message : String(cause)))
    }
  }, [file])

  const patchCredential = (key: string, field: 'apiKey' | 'extraHeaders', name: string, value: string): void => {
    setCredentials(previous => {
      const current = previous[key] ?? {}
      if (field === 'apiKey') return { ...previous, [key]: { ...current, apiKey: value } }
      return { ...previous, [key]: { ...current, extraHeaders: { ...current.extraHeaders, [name]: value } } }
    })
    setError(null)
  }

  function updateHeaderDrafts(key: string, update: (rows: Array<{ id: number; name: string; value: string }>) => Array<{ id: number; name: string; value: string }>): void {
    setHeaderDrafts(previous => new Map(previous).set(key, update(previous.get(key) ?? [])))
    setError(null)
  }

  function initialHost(key: string, model: ImportModel): string | null {
    return model.imageHostModel === undefined ? savedByKey.get(gatewayModelKey(key, model.modelId))?.imageHostModel ?? null : model.imageHostModel
  }
  function chosenHost(key: string, model: ImportModel): string | null {
    const edited = hostEdits.get(gatewayModelKey(key, model.modelId))
    return edited === undefined ? initialHost(key, model) : edited
  }
  const selectedGateways = document?.gateways.filter(gateway => selection[gateway.key]?.length) ?? []
  const importProblem = selectedGateways.map(gateway => gatewayHttpImportProblem(gateway, destination.engine.mode, insecureConsent)
    ?? gateway.models.filter(model => selection[gateway.key].includes(model.modelId) && isImageModel(model))
      .map(model => imageHostProblem(model.modelId, chosenHost(gateway.key, model), gateway.models)).find(Boolean)).find(Boolean)
  const canImport = Boolean(document && selectedGateways.length && !importProblem && !engineChanged && destination.file === file)

  const importSelected = async (): Promise<void> => {
    if (!document || !canImport || saveInFlight.current || destination.source !== getEngineSource()) return
    saveInFlight.current = true
    setBusy(true)
    setError(null)
    try {
      const body = buildModelGatewayImportRequest(document, credentials, selection, insecureConsent, destination.engine.mode, hostEdits, headerDrafts)
      // 引擎契约：原子导入网关和所选模型；不以多条 /models POST 模拟此接口。
      const response = await submitModelGatewayImport(body, destination.engine, destination.source, savedModels)
      if (response.ok) {
        // 写入成功即关闭这份草稿；后续列表读取失败不能变成重新提交的入口。
        onImported(importNotice(response.data))
        return
      }
      if ([404, 40400, 501, 50100].includes(response.code)) {
        setError('当前引擎不支持网关导入。请升级引擎，或关闭后使用「添加模型」。')
      } else {
        setError(formatModelGatewayImportError(response.message || '引擎未能完成导入，请稍后重试。', 'submitted'))
      }
    } catch (cause) {
      setError(formatModelGatewayImportError(cause instanceof Error ? cause.message : String(cause)))
    }
    saveInFlight.current = false
    setBusy(false)
  }

  return (
    <Dialog
      title="导入网关"
      className="model-gateway-import"
      width={680}
      closeDisabled={busy}
      onClose={onClose}
      footer={<>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="btn btn--primary" disabled={!canImport || busy} title={importProblem || undefined} onClick={() => void importSelected()}>
          {busy ? '导入中…' : '导入所选模型'}
        </button>
      </>}
    >
      <div className="model-gateway-import__content">
        <div className="model-gateway-import__file" aria-label="当前配置文件">
          <span className="model-gateway-import__file-icon" aria-hidden="true"><Icon name="file" size={18} /></span>
          <div className="model-gateway-import__file-copy">
            <strong title={file.fileName}>{file.fileName}</strong>
            <span role="status">{status}</span>
          </div>
          <button type="button" className="btn btn--sm" disabled={busy} onClick={onChooseFile}>重新选择</button>
        </div>
        {file.catalog?.status === 'choose' && !file.reading ? (
          <div className="model-gateway-import__catalog-recovery">
            <span role="status">{file.catalog.message}</span>
            <button type="button" className="btn btn--sm" onClick={onChooseCatalog}>选择模型清单</button>
          </div>
        ) : null}
        {document?.gateways.map(gateway => {
          const imagesOnly = isImagesOnlyGateway(gateway)
          const supported = gateway.apiFormat === 'openai-responses' || imagesOnly
          const groups = groupModelsByKind(gateway.models)
          const protocol = imagesOnly ? '图像接口（Images API）' : groups.some(group => group.kind === 'chat') ? '对话协议：' + formatLabel(gateway.apiFormat) : '用途：图像生成'
          const auth = gateway.auth.type === 'none' ? '仅自定义请求头' : gateway.auth.type === 'api-key' ? 'x-api-key' : 'Bearer'
          const plain = gateway.baseUrl.startsWith('http:')
          const remoteHttp = plain && destination.engine.mode === 'remote'
          const locked = busy || engineChanged
          const additions = headerDrafts.get(gateway.key) ?? []
          return (
            <section key={gateway.key} className="model-gateway-import__gateway">
              <strong>{gateway.name} <span className="field__hint">（{gateway.key}）</span></strong>
              <div className="field__hint model-gateway-import__endpoint">
                API 前缀：{gateway.baseUrl}<br />{protocol} · 鉴权：{auth}
              </div>
              {!supported ? <div className="notice">此导入器支持 Responses 网关，或只包含 Images API 图像模型的网关。这个网关不会导入。</div> : null}
              {supported && remoteHttp ? <div className="field__hint" role="status">{gatewayHttpImportProblem(gateway, 'remote', {})}</div> : null}
              {supported && plain && !remoteHttp ? (
                <label className="field__hint model-gateway-import__consent">
                  <input
                    type="checkbox"
                    aria-label={`允许 ${gateway.name} 使用明文内网连接`}
                    checked={insecureConsent[gateway.key] ?? false}
                    disabled={busy || engineChanged}
                    onChange={event => {
                      const checked = event.currentTarget.checked
                      setInsecureConsent(previous => ({ ...previous, [gateway.key]: checked }))
                      setError(null)
                    }}
                  />
                  <span>我信任此内网地址，允许通过 HTTP 明文发送网关凭据。</span>
                </label>
              ) : null}
              <fieldset disabled={!supported || remoteHttp || engineChanged || busy} className="model-gateway-import__models">
                <legend>选择模型</legend>
                {gateway.models.length > 1 ? <div className="model-gateway-import__selection-summary">
                  <span>已选 {selection[gateway.key]?.length ?? 0} / {gateway.models.length}</span>
                  <button type="button" className="btn btn--sm" onClick={() => {
                    const all = selection[gateway.key]?.length === gateway.models.length
                    setSelection(previous => ({ ...previous, [gateway.key]: all ? [] : gateway.models.map(m => m.modelId) }))
                    setError(null)
                  }}>{selection[gateway.key]?.length === gateway.models.length ? '取消全选' : '全选'}</button>
                </div> : null}
                <div className="model-gateway-import__model-list">
                  {gateway.models.length ? groups.map(group => (
                    <div key={group.kind} role="group" aria-label={group.label} className="model-gateway-import__model-group">
                      <div className="model-gateway-import__group-title">{group.label} <span>{group.models.length}</span></div>
                      {group.models.map(model => {
                        const host = chosenHost(gateway.key, model)
                        return <ImportModelRow key={model.modelId} model={model} host={host} initialHost={initialHost(gateway.key, model)} imagesOnly={imagesOnly} issue={imageHostProblem(model.modelId, host, gateway.models)}
                          checked={selection[gateway.key]?.includes(model.modelId) ?? false} disabled={!supported || remoteHttp || engineChanged || busy}
                          onToggle={checked => {
                            setSelection(previous => ({ ...previous, [gateway.key]: checked ? [...(previous[gateway.key] ?? []), model.modelId] : (previous[gateway.key] ?? []).filter(id => id !== model.modelId) }))
                            setError(null)
                          }}
                          onHost={value => { setHostEdits(previous => new Map(previous).set(gatewayModelKey(gateway.key, model.modelId), value)); setError(null) }}
                        />
                      })}
                    </div>
                  )) : <div className="field__hint">此网关未声明模型。</div>}
                </div>
              </fieldset>
              {!codexConfig && supported && !remoteHttp && gateway.auth.type !== 'none' ? (
                <label className="field__hint">
                  API Key（首次导入必填）
                  <input
                    className="field__input"
                    style={{ display: 'block', width: '100%', marginTop: 4 }}
                    type="password"
                    autoComplete="off"
                    aria-label={`${gateway.name} API Key`}
                    value={credentials[gateway.key]?.apiKey ?? ''}
                    disabled={locked}
                    onChange={event => patchCredential(gateway.key, 'apiKey', '', event.target.value)}
                  />
                </label>
              ) : null}
              {!codexConfig && supported && !remoteHttp ? gateway.auth.requiredHeaders?.map(name => (
                <label key={name} className="field__hint">
                  请求头 {name}（未配置时必填，留空保留原值）
                  <input
                    className="field__input"
                    style={{ display: 'block', width: '100%', marginTop: 4 }}
                    type="password"
                    autoComplete="off"
                    aria-label={`${gateway.name} ${name}`}
                    value={credentials[gateway.key]?.extraHeaders?.[name] ?? ''}
                    disabled={locked}
                    onChange={event => patchCredential(gateway.key, 'extraHeaders', name, event.target.value)}
                  />
                </label>
              )) : null}
              {imagesOnly && !remoteHttp && <>
                <span className="field__hint">请求头值只提交给引擎保存，不会写入配置文件。再次导入时，可填写同名请求头以更新已保存的值。</span>
                {additions.map((row, index) => <div key={row.id} className="model-gateway-import__header">
                  <input className="field__input" aria-label={`${gateway.name} 请求头名称 ${index + 1}`} placeholder="例如 X-Project"
                    value={row.name} disabled={locked} autoComplete="off" spellCheck={false}
                    onChange={event => updateHeaderDrafts(gateway.key, rows => rows.map(item => item.id === row.id ? { ...item, name: event.target.value } : item))} />
                  <input className="field__input" aria-label={`${gateway.name} 请求头值 ${index + 1}`} placeholder="请求头值"
                    type="password" autoComplete="off" value={row.value} disabled={locked}
                    onChange={event => updateHeaderDrafts(gateway.key, rows => rows.map(item => item.id === row.id ? { ...item, value: event.target.value } : item))} />
                  <button type="button" className="btn btn--sm" aria-label={`${gateway.name} 移除请求头 ${index + 1}`} disabled={locked}
                    onClick={() => updateHeaderDrafts(gateway.key, rows => rows.filter(item => item.id !== row.id))}>移除</button>
                </div>)}
                <button type="button" className="btn btn--sm model-gateway-import__add-header"
                  disabled={locked || additions.length + (gateway.auth.requiredHeaders?.length ?? 0) >= imageHeaderLimit}
                  onClick={() => {
                    const row = { id: nextHeaderId.current++, name: '', value: '' }
                    updateHeaderDrafts(gateway.key, rows => [...rows, row])
                  }}>添加请求头</button>
              </>}
            </section>
          )
        })}
        {engineChanged ? <div role="status" className="notice">引擎连接已变更，请重新选择配置文件后导入。</div> : null}
        {error ? <div role="alert" className="notice notice--error">{error}</div> : null}
      </div>
    </Dialog>
  )
}
