import { useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { request } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import {
  buildModelGatewayImportRequest,
  formatModelGatewayImportError,
  gatewayHttpImportProblem,
  parseCodexGatewayConfig,
  parseModelGatewayFileText,
  type ModelGatewayCredentials,
  type ModelGatewayDocument,
  type ModelGatewayModelSelection
} from '@renderer/core/engine/model-gateway-import'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import type { ModelGatewayImportFile } from './model-gateway-import-file'
import './model-gateway-import.css'

interface ModelGatewayImportResult {
  gateways: Array<{
    created: Array<{ modelId: string }>
    existing: Array<{ modelId: string }>
    tombstoned: Array<{ modelId: string }>
  }>
}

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
  if (existing && !created && !tombstoned) return `${existing} 个模型已存在，未重复添加。`
  const messages: string[] = []
  if (created) messages.push(`已导入 ${created} 个新模型`)
  if (existing) messages.push(`${existing} 个模型已存在`)
  if (tombstoned) messages.push(`已跳过 ${tombstoned} 个此前删除的模型`)
  return messages.length ? messages.join('；') + '。' : noDetails
}

const formatLabel = (format: string): string => ({
  'openai-responses': 'OpenAI Responses',
  openai: 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages'
}[format] ?? format)

interface ModelGatewayImportDialogProps {
  file: ModelGatewayImportFile
  onChooseFile: () => void
  onChooseCatalog: () => void
  onClose: () => void
  onImported: (message: string) => void
}

/** 文件、凭据和选择只存在于本弹窗的内存中，关闭即由 React 卸载清空。 */
export function ModelGatewayImportDialog({ file, onChooseFile, onChooseCatalog, onClose, onImported }: ModelGatewayImportDialogProps): JSX.Element {
  const [document, setDocument] = useState<ModelGatewayDocument | null>(null)
  const [credentials, setCredentials] = useState<ModelGatewayCredentials>({})
  const [insecureConsent, setInsecureConsent] = useState<Record<string, boolean>>({})
  const [selection, setSelection] = useState<ModelGatewayModelSelection>({})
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
        gateway.apiFormat === 'openai-responses' && !(engine.mode === 'remote' && gateway.baseUrl.startsWith('http:'))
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

  const selectedGateways = document?.gateways.filter(gateway => selection[gateway.key]?.length) ?? []
  const importProblem = selectedGateways.map(gateway => gatewayHttpImportProblem(gateway, destination.engine.mode, insecureConsent)).find(Boolean)
  const canImport = Boolean(document && selectedGateways.length && !importProblem && !engineChanged && destination.file === file)

  const importSelected = async (): Promise<void> => {
    if (!document || !canImport || saveInFlight.current || destination.source !== getEngineSource()) return
    saveInFlight.current = true
    setBusy(true)
    setError(null)
    try {
      const body = buildModelGatewayImportRequest(document, credentials, selection, insecureConsent, destination.engine.mode)
      // 引擎契约：原子导入网关和所选模型；不以多条 /models POST 模拟此接口。
      const response = await request<ModelGatewayImportResult>({
        method: 'POST',
        path: '/model-gateways/import',
        body,
        expectedEngine: destination.engine
      })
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
          const supported = gateway.apiFormat === 'openai-responses'
          const plain = gateway.baseUrl.startsWith('http:')
          const remoteHttp = plain && destination.engine.mode === 'remote'
          return (
            <section key={gateway.key} className="model-gateway-import__gateway">
              <strong>{gateway.name} <span className="field__hint">（{gateway.key}）</span></strong>
              <div className="field__hint model-gateway-import__endpoint">
                API 前缀：{gateway.baseUrl}<br />协议：{formatLabel(gateway.apiFormat)} · 鉴权：{gateway.auth.type}
              </div>
              {!supported ? <div className="notice">当前桌面版本只启用 Responses，此网关不会导入。</div> : null}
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
                  <span>我信任此内网地址，允许通过 HTTP 明文发送 API Key。</span>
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
                {gateway.models.length ? gateway.models.map(model => (
                  <label key={model.modelId}>
                    <input
                      type="checkbox"
                      checked={selection[gateway.key]?.includes(model.modelId) ?? false}
                      onChange={event => {
                        const checked = event.currentTarget.checked
                        setSelection(previous => ({
                          ...previous,
                          [gateway.key]: checked
                            ? [...(previous[gateway.key] ?? []), model.modelId]
                            : (previous[gateway.key] ?? []).filter(id => id !== model.modelId)
                        }))
                        setError(null)
                      }}
                    />
                    <span>
                      {model.displayName || model.modelId}
                      {model.displayName && model.displayName !== model.modelId ? <> <span className="field__hint">{model.modelId}</span></> : null}
                    </span>
                  </label>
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
                    disabled={busy}
                    onChange={event => patchCredential(gateway.key, 'apiKey', '', event.target.value)}
                  />
                </label>
              ) : null}
              {!codexConfig && supported && !remoteHttp ? gateway.auth.requiredHeaders?.map(name => (
                <label key={name} className="field__hint">
                  请求头 {name}（必填）
                  <input
                    className="field__input"
                    style={{ display: 'block', width: '100%', marginTop: 4 }}
                    type="password"
                    autoComplete="off"
                    aria-label={`${gateway.name} ${name}`}
                    value={credentials[gateway.key]?.extraHeaders?.[name] ?? ''}
                    disabled={busy}
                    onChange={event => patchCredential(gateway.key, 'extraHeaders', name, event.target.value)}
                  />
                </label>
              )) : null}
            </section>
          )
        })}
        {engineChanged ? <div role="status" className="notice">引擎连接已变更，请重新选择配置文件后导入。</div> : null}
        {error ? <div role="alert" className="notice notice--error">{error}</div> : null}
      </div>
    </Dialog>
  )
}
