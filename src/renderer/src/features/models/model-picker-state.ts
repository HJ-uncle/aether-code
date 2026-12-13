import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'

import { isLegacyCatalogCredentialError, resolveCatalogModel, selectionValue } from '@renderer/core/engine/model-selection'

import { audioModelRole, type MediaModelConfig, type ModelKind } from '@shared/model-kind'

export interface ModelPickerPresentation {
  current?: EngineModel
  defaultModel?: EngineModel
  displayedModel?: EngineModel
  missingSelection: boolean
  needsCredential: boolean
  needsSelection: boolean
  selectedValue: string
  label: string
  selectedDescription: string
}

export function modelPickerPresentation(models: EngineModel[], value: string, defaultModelId = '', loaded = true): ModelPickerPresentation {
  const catalog = { models, loaded }
  const currentChoice = resolveCatalogModel(catalog, value), defaultChoice = resolveCatalogModel(catalog, defaultModelId.trim())
  const { model: current, unavailable: missingSelection, needsCredential } = currentChoice, defaultModel = defaultChoice.model
  const needsSelection = (value ? currentChoice : defaultChoice).needsSelection
  const displayedModel = current ?? (!value ? defaultModel : undefined)
  const selectedValue = displayedModel ? selectionValue(displayedModel, models) : ''
  const label = displayedModel?.displayName?.trim() || displayedModel?.modelId || (needsSelection ? '请重新选择模型' : needsCredential ? '密钥需更新' : missingSelection ? '模型未配置' : '选择模型')
  const provider = displayedModel
    ? PROVIDERS.find(item => item.value === displayedModel.provider)?.label || displayedModel.provider.trim() || '未提供供应商'
    : ''
  const selectedDescription = displayedModel
    ? `${label} · ${provider}`
    : needsSelection ? '仅凭已保存的名称无法确认模型连接，请重新选择。' : needsCredential ? '此模型的密钥需要更新，请在模型设置中处理' : missingSelection
      ? '当前会话引用的模型不可用，请选择已配置模型'
      : label
  return { current, defaultModel, displayedModel, missingSelection, needsCredential, needsSelection, selectedValue, label, selectedDescription }
}

export function modelPickerHint(options: { loading: boolean; loaded: boolean; error: string | null; missingSelection: boolean; modelCount: number; needsCredential?: boolean; needsSelection?: boolean; needsRepairCount?: number; directMediaAvailable?: boolean; directMediaCandidateCount?: number }): string | undefined {
  if (options.loading && !options.loaded) return '正在加载模型…'
  if (options.error && isLegacyCatalogCredentialError(options.error)) return '引擎读取旧模型密钥时中断。请使用配套新版引擎，再打开模型列表。'
  if (options.error) return options.modelCount ? '刷新失败，当前显示上次读取的模型。' : '模型列表未能读取，请重新加载。'
  if (options.needsCredential || (!options.modelCount && options.needsRepairCount)) return '已保存的模型密钥需要更新，可在「管理模型」中处理。'
  if (options.needsSelection) return '仅凭已保存的名称无法确认模型连接，请重新选择。'
  if (options.missingSelection) return '当前会话的模型不可用，请选择已配置模型。'
  if (options.directMediaAvailable === false && options.directMediaCandidateCount) return '视频、配音和音乐仍按对话委派使用；直接设为主模型需要配套新版引擎。'
  if (!options.modelCount) return '还没有配置模型，可在下方添加或管理。'
  return undefined
}

export function modelPickerTrigger(model: { modelKind?: ModelKind; modelId: string; provider?: string; mediaConfig?: MediaModelConfig | null } | undefined): { icon?: 'image' | 'video' | 'volume-high' | 'music'; compactLabel: string } {
  if (model?.modelKind === 'image') return { icon: 'image', compactLabel: '出图' }
  if (model?.modelKind === 'video') return { icon: 'video', compactLabel: '视频' }
  if (model?.modelKind === 'audio' && audioModelRole(model) === 'music') return { icon: 'music', compactLabel: '音乐' }
  if (model?.modelKind === 'audio') return { icon: 'volume-high', compactLabel: '配音' }
  return { compactLabel: '模型' }
}
