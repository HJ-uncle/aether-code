/** Model picker state contract: unavailable historical selections never masquerade as configured models. */
import { expect, test } from '@playwright/test'
import type { EngineModel } from '../src/renderer/src/core/engine/models'
import { resolveSessionComposerModel } from '../src/renderer/src/features/conversation/shared/session-model-store'
import { resolveSubmissionModel, selectionValue, UnavailableSessionModelError } from '../src/renderer/src/core/engine/model-selection'
import { modelPickerHint, modelPickerPresentation } from '../src/renderer/src/features/models/model-picker-state'

const model = (id: string, modelId: string, provider = 'openai'): EngineModel => ({
  id, modelId, provider, tenantId: 'fixture', apiKey: 'redacted',
  baseUrl: 'https://example.invalid/v1', isEnabled: true, createdAt: 1, updatedAt: 1
})

test.describe('模型选择器状态', () => {
  test('空列表不会把历史 deepseek 模型显示成当前可用模型', () => {
    const presentation = modelPickerPresentation([], 'deepseek-v4.1-flash-1017')
    expect(presentation.selectedValue).toBe('')
    expect(presentation.label).toBe('模型未配置')
    expect(presentation.selectedDescription).toContain('不可用')
    expect(presentation.missingSelection).toBe(true)
    expect(modelPickerHint({ loading: false, loaded: true, error: null, missingSelection: true, modelCount: 0 }))
      .toBe('当前会话的模型不可用，请选择已配置模型。')
  })

  test('会话模型失效时不勾选另一个可用默认模型，也不显示它的名称或供应商', () => {
    const fallback = model('record-alternate', 'configured-model', 'gateway:alternate')
    const indicator = modelPickerPresentation([fallback], 'removed-model', fallback.id)
    expect(indicator.defaultModel).toBe(fallback)
    expect(indicator.label).toBe('模型未配置')
    expect(indicator.missingSelection).toBe(true)
    expect(indicator.displayedModel).toBeUndefined()
    expect(indicator.selectedValue).toBe('')
    expect(indicator.selectedDescription).not.toMatch(/gateway:alternate|configured-model|removed-model/)

    const followingDefault = modelPickerPresentation([fallback], '', fallback.id)
    expect(followingDefault.missingSelection).toBe(false)
    expect(followingDefault.label).toBe(fallback.modelId)
    expect(followingDefault.selectedValue).toBe(fallback.id)
    expect(followingDefault.displayedModel).toBe(fallback)
  })

  test('恢复草稿保留失效的显式模型；只有未选模型的新草稿才采用默认值', () => {
    const fallback = model('another-record', 'another-model')
    const stale = 'removed-draft-model'
    const restored = resolveSessionComposerModel({ draftModelId: stale, defaultModelId: fallback.id })
    expect(restored).toBe(stale)
    expect(modelPickerPresentation([fallback], restored, fallback.id).selectedValue).toBe('')
    expect(resolveSessionComposerModel({ defaultModelId: fallback.id })).toBe(fallback.id)
    // If the restored run did not identify a model, retain its engine default.
    expect(resolveSessionComposerModel({ runId: 'existing-run', draftModelId: stale, defaultModelId: fallback.id })).toBe('')
  })

  test('直接发送和入队不能把失效选择当成默认，显式重选、合法默认与尚未就绪各自解析', () => {
    const valid = model('next-record', 'next-model', 'gateway:fixture')
    const catalog = { models: [valid], loaded: true }
    expect(() => resolveSubmissionModel(catalog, 'removed-model', valid.id)).toThrow(UnavailableSessionModelError)
    expect(resolveSubmissionModel(catalog, valid.id, 'removed-model').value).toBe(valid.id)
    expect(resolveSubmissionModel(catalog, '', valid.id).value).toBe(valid.id)
    expect(resolveSubmissionModel(catalog, '', 'removed-default').value).toBe('')
    expect(resolveSubmissionModel({ models: [], loaded: true }, '').value).toBe('')
    expect(resolveSubmissionModel({ models: [], loaded: false }, 'loading-choice').unavailable).toBe(false)
    expect(modelPickerPresentation([], 'loading-choice', valid.id, false).missingSelection).toBe(false)
  })

  test('模型读取失败不泄露解密错误，也不伪装成正常空列表', () => {
    expect(modelPickerHint({ loading: false, loaded: true, error: '已保存的模型 API Key 无法解密', missingSelection: false, modelCount: 0 }))
      .toContain('请使用配套新版引擎')
    expect(modelPickerHint({ loading: false, loaded: true, error: 'network unavailable', missingSelection: false, modelCount: 0 }))
      .toBe('模型列表未能读取，请重新加载。')
    expect(modelPickerHint({ loading: false, loaded: true, error: 'temporary', missingSelection: false, modelCount: 1 }))
      .toBe('刷新失败，当前显示上次读取的模型。')
  })

  test('坏密钥只影响自己的选择，健康网关仍可用，修复后原选择可恢复', () => {
    const broken = { ...model('old-record', 'old-model', 'custom'), credentialStatus: 'unavailable' as const }
    const healthy = model('live-record', 'gpt-6.2-sol', 'gateway:codex-custom')
    const catalog = { models: [broken, healthy], loaded: true }
    const state = modelPickerPresentation(catalog.models, broken.modelId, healthy.id)
    expect(state.label).toBe('密钥需更新')
    expect(state.selectedValue).toBe('')
    expect(() => resolveSubmissionModel(catalog, broken.modelId, healthy.id)).toThrow(/密钥/)
    expect(resolveSubmissionModel(catalog, healthy.id).value).toBe(healthy.id)
    expect(resolveSubmissionModel({ models: [{ ...broken, credentialStatus: undefined }, healthy], loaded: true }, broken.modelId).value).toBe(broken.modelId)
  })

  test('已配置模型仍使用真实选择值，网关记录按记录 ID 区分', () => {
    const gateway = model('gateway-record', 'gpt-6.2-sol', 'gateway:codex-custom')
    const presentation = modelPickerPresentation([gateway], 'gpt-6.2-sol')
    expect(presentation.selectedValue).toBe('gateway-record')
    expect(selectionValue(gateway)).toBe('gateway-record')
    expect(presentation.label).toBe('gpt-6.2-sol')
  })
})
