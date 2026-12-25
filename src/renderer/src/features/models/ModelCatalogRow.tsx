import { useState, type JSX } from 'react'
import { draftModelCredentials, type ModelFormState } from '@renderer/core/engine/model-form'
import { refreshCatalogCapabilities, type CapabilityDiscovery, type CatalogCapabilities, type EngineModel } from '@renderer/core/engine/models'
import { refreshModels } from '@renderer/core/engine/model-store'
import { assertEngineSource } from '@renderer/core/engine/source'
import { SettingsRow } from '../settings/SettingsGroup'

function describeCatalog(facts?: CatalogCapabilities): string {
  if (!facts) return '暂无上游声明，自动项按内置规则判断。'
  const items: string[] = []
  for (const [key, name] of [['vision', '图片'], ['thinking', '思考'], ['toolCalling', '工具']] as const) {
    if (typeof facts[key] === 'boolean') items.push(`${name}${facts[key] ? '支持' : '不支持'}`)
  }
  if (facts.contextWindow) items.push(`上下文 ${facts.contextWindow.toLocaleString('zh-CN')}`)
  if (facts.maxOutputTokens) items.push(`输出上限 ${facts.maxOutputTokens.toLocaleString('zh-CN')}`)
  return `上游声明：${items.join(' · ')}。自动项优先采用声明，手动开关不变。`
}

function connectionChanged(form: ModelFormState, model: EngineModel): boolean {
  if (model.provider.startsWith('gateway:')) return false
  if (form.baseUrl.trim() !== model.baseUrl || form.apiFormat !== (model.apiFormat ?? 'auto')) return true
  try { return Object.keys(draftModelCredentials(form, model)).length > 0 }
  catch { return true }
}

export function ModelCatalogRow({ model, form, draftSource, saving }: {
  model?: EngineModel; form: ModelFormState; draftSource: number; saving: boolean
}): JSX.Element {
  const [result, setResult] = useState<CapabilityDiscovery>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!model) return <SettingsRow label="模型能力发现" description="保存时读取当前服务的模型目录，不发送对话。自动项优先使用上游声明；未声明时按内置规则判断。" />

  const changed = connectionChanged(form, model)
  const refresh = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      assertEngineSource(draftSource)
      const next = await refreshCatalogCapabilities(model.id)
      assertEngineSource(draftSource)
      setResult(next)
      await refreshModels(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '刷新失败，请重试。')
    } finally { setBusy(false) }
  }
  const message = result?.status === 'unavailable' ? '读取失败，保留原有能力。'
    : result?.status === 'unsupported' ? '当前连接无法读取目录。' : result?.status === 'updated' ? '已刷新。' : ''
  return (
    <SettingsRow label="模型能力发现" description={
      <span role="status">{changed ? '连接信息已变更，请先保存，再重新打开刷新。'
        : error || message + describeCatalog(result ? result.discoveredCapabilities : model.discoveredCapabilities)}</span>
    }>
      <button type="button" className="btn btn--sm" disabled={saving || busy || changed} onClick={() => void refresh()}
        title="使用已保存的连接读取模型目录并更新自动项，不发送对话">
        {busy ? '刷新中…' : '刷新上游能力'}
      </button>
    </SettingsRow>
  )
}
