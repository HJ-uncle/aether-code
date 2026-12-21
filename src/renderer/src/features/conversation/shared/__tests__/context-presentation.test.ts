import { describe, expect, it } from 'vitest'
import type { EngineModel } from '@renderer/core/engine/models'
import { contextPresentationLimit } from '../context-presentation'

function makeModel(overrides: Partial<EngineModel> & Pick<EngineModel, 'id' | 'modelId'>): EngineModel {
  return {
    provider: 'openai',
    displayName: overrides.modelId,
    isEnabled: true,
    ...overrides,
  }
}

describe('contextPresentationLimit', () => {
  const models: EngineModel[] = [
    makeModel({
      id: 'standalone-gemini',
      modelId: 'gemini-4-neon',
      resolvedCapabilities: { contextWindow: 256_000 },
      effectiveContextWindow: 256_000,
    }),
    makeModel({
      id: 'gateway-gemini',
      modelId: 'gemini-4-neon',
      resolvedCapabilities: { contextWindow: 512_000 },
      effectiveContextWindow: 512_000,
    }),
    makeModel({
      id: 'other-model',
      modelId: 'claude-sonnet',
      resolvedCapabilities: { contextWindow: 200_000 },
      effectiveContextWindow: 200_000,
    }),
  ]

  it('matches the selected model by unique id before the first usage sample arrives', () => {
    expect(contextPresentationLimit(null, models, 'gateway-gemini', 268_000)).toBe(512_000)
    expect(contextPresentationLimit(null, models, 'standalone-gemini', 268_000)).toBe(256_000)
  })

  it('disambiguates duplicate modelId entries using the selected composer model id', () => {
    expect(contextPresentationLimit(
      { used: 30_000, contextWindow: 512_000, modelId: 'gemini-4-neon' },
      models,
      'gateway-gemini',
      268_000,
    )).toBe(512_000)
  })

  it('does not apply a different composer model limit to an earlier sample from another model', () => {
    expect(contextPresentationLimit(
      { used: 30_000, contextWindow: 512_000, modelId: 'gemini-4-neon' },
      models,
      'other-model',
      268_000,
    )).toBe(256_000)
  })
})
