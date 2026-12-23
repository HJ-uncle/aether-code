import { describe, expect, it } from 'vitest'
import type { EngineModel } from '@renderer/core/engine/models'
import { resolveNotePolishModel } from '../polish'

const models: EngineModel[] = [
  { id: 'chat-utility', tenantId: 't', provider: 'openai', modelId: 'gpt-4o-mini', modelKind: 'chat', isEnabled: true } as EngineModel,
  { id: 'chat-active', tenantId: 't', provider: 'openai', modelId: 'gemini-4-neon', modelKind: 'chat', isEnabled: true } as EngineModel,
  { id: 'gw-default', tenantId: 't', provider: 'gateway:corp', modelId: 'claude-sonnet', modelKind: 'chat', isEnabled: true } as EngineModel,
  { id: 'chat-last', tenantId: 't', provider: 'deepseek', modelId: 'deepseek-chat', modelKind: 'chat', isEnabled: true } as EngineModel,
  { id: 'img-1', tenantId: 't', provider: 'openai', modelId: 'gpt-image-1', modelKind: 'image', isEnabled: true } as EngineModel,
  { id: 'chat-disabled', tenantId: 't', provider: 'openai', modelId: 'old-model', modelKind: 'chat', isEnabled: false } as EngineModel
]

const catalog = { models, loaded: true }

describe('resolveNotePolishModel', () => {
  it('prefers the configured utility model when enabled', () => {
    expect(resolveNotePolishModel(catalog, {
      utilityModelId: 'gpt-4o-mini',
      composerModel: { modelId: 'gemini-4-neon', defaultModelId: 'gw-default' },
      lastModelId: 'deepseek-chat'
    })).toBe('gpt-4o-mini')
  })

  it('falls back to the active composer model, then composer default, then lastModelId', () => {
    expect(resolveNotePolishModel(catalog, {
      utilityModelId: '',
      composerModel: { modelId: 'gemini-4-neon', defaultModelId: 'gw-default' },
      lastModelId: 'deepseek-chat'
    })).toBe('gemini-4-neon')

    expect(resolveNotePolishModel(catalog, {
      utilityModelId: '',
      composerModel: { modelId: '', defaultModelId: 'gw-default' },
      lastModelId: 'deepseek-chat'
    })).toBe('gw-default')

    expect(resolveNotePolishModel(catalog, {
      utilityModelId: '',
      composerModel: null,
      lastModelId: 'deepseek-chat'
    })).toBe('deepseek-chat')
  })

  it('skips non-chat, disabled, or missing models and falls back safely', () => {
    expect(resolveNotePolishModel(catalog, {
      utilityModelId: 'old-model',
      composerModel: { modelId: 'gpt-image-1', defaultModelId: 'missing-model' },
      lastModelId: 'deepseek-chat'
    })).toBe('deepseek-chat')

    expect(resolveNotePolishModel(catalog, {
      utilityModelId: '',
      composerModel: { modelId: 'gpt-image-1', defaultModelId: '' },
      lastModelId: ''
    })).toBeUndefined()
  })

  it('retains the first non-empty candidate while the model catalog has not loaded yet', () => {
    expect(resolveNotePolishModel({ models: [], loaded: false }, {
      utilityModelId: '',
      composerModel: { modelId: 'gemini-4-neon', defaultModelId: '' },
      lastModelId: 'deepseek-chat'
    })).toBe('gemini-4-neon')

    expect(resolveNotePolishModel({ models: [], loaded: false }, {
      utilityModelId: '',
      composerModel: null,
      lastModelId: 'deepseek-chat'
    })).toBe('deepseek-chat')
  })
})
