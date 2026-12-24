import { describe, expect, test } from 'vitest'
import {
  DEFAULT_REASONING_EFFORT_TIERS,
  DEFAULT_THINKING_MODE,
  formatReasoningEffortLabel,
  isDisableReasoningEffort,
  normalizeReasoningEffort,
  parseReasoningEffortListInput,
  resolveDefaultReasoningEffort,
} from '../reasoning-effort'
import {
  composerThinkingMode,
  requestedThinkingMode,
} from '../../renderer/src/features/conversation/shared/session-request-config'
import {
  buildChatCapabilityPatch,
  initialModelForm,
  newModelOverrides,
} from '../../renderer/src/core/engine/model-form'
import type { EngineModel } from '../../renderer/src/core/engine/models'

describe('reasoning-effort contract and frontend round-trip', () => {
  test('validates custom tiers and parses supportedReasoningEfforts lists', () => {
    expect(normalizeReasoningEffort(' xhigh ')).toBe('xhigh')
    expect(normalizeReasoningEffort('custom.tier_1:fast-2')).toBe('custom.tier_1:fast-2')
    expect(normalizeReasoningEffort('bad tier!')).toBeUndefined()
    expect(normalizeReasoningEffort('off')).toBeUndefined()
    expect(normalizeReasoningEffort('on')).toBeUndefined()
    expect(normalizeReasoningEffort('auto')).toBeUndefined()
    expect(isDisableReasoningEffort('NONE')).toBe(true)
    expect(isDisableReasoningEffort('disabled')).toBe(true)
    expect(DEFAULT_REASONING_EFFORT_TIERS).toEqual(['low', 'high', 'max'])
    expect(DEFAULT_THINKING_MODE).toBe('high')
    expect(resolveDefaultReasoningEffort(undefined)).toBe('high')
    expect(resolveDefaultReasoningEffort([])).toBe('high')
    expect(resolveDefaultReasoningEffort(['low', 'high', 'max'])).toBe('high')
    expect(resolveDefaultReasoningEffort(['minimal', 'medium', 'xhigh'])).toBe('medium')
    expect(resolveDefaultReasoningEffort(['fast', 'balanced', 'deep'])).toBe('balanced')
    expect(formatReasoningEffortLabel('low')).toBe('Low')
    expect(formatReasoningEffortLabel('high')).toBe('High')
    expect(formatReasoningEffortLabel('max')).toBe('Max')
    expect(formatReasoningEffortLabel('xhigh')).toBe('XHigh')
    expect(formatReasoningEffortLabel('turbo_think')).toBe('TurboThink')
    expect(formatReasoningEffortLabel('extended-analysis')).toBe('ExtendedAnalysis')

    expect(parseReasoningEffortListInput('minimal, low, medium, high, xhigh, low')).toEqual({
      efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      invalid: [],
      tooMany: false,
    })
    expect(parseReasoningEffortListInput('low, none, bad!tier')).toEqual({
      efforts: ['low'],
      invalid: ['none', 'bad!tier'],
      tooMany: false,
    })
  })

  test('requestedThinkingMode and composerThinkingMode are 1:1 reversible', () => {
    expect(requestedThinkingMode('auto')).toBeUndefined()
    expect(composerThinkingMode(undefined)).toBe('auto')

    expect(requestedThinkingMode('off')).toBe(false)
    expect(composerThinkingMode(false)).toBe('off')

    expect(requestedThinkingMode('on')).toBe(true)
    expect(composerThinkingMode(true)).toBe('on')

    for (const tier of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'custom_deep']) {
      expect(requestedThinkingMode(tier)).toBe(tier)
      expect(composerThinkingMode(tier)).toBe(tier)
    }

    expect(requestedThinkingMode('none')).toBe(false)
    expect(requestedThinkingMode('disabled')).toBe(false)
  })

  test('model form supports custom defaultReasoningEffort and supportedReasoningEfforts', () => {
    const draft = {
      ...initialModelForm(),
      defaultReasoningEffort: 'xhigh',
      supportedReasoningEfforts: 'minimal, low, medium, high, xhigh, custom_pro',
    }
    expect(newModelOverrides(draft)).toMatchObject({
      defaultReasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'custom_pro'],
    })

    const saved: EngineModel = {
      id: 'm1',
      tenantId: 't1',
      provider: 'openai',
      modelId: 'gpt-5.4',
      baseUrl: 'https://api.openai.com/v1',
      isEnabled: true,
      createdAt: 1,
      updatedAt: 1,
      resolvedCapabilities: {
        vision: true,
        thinking: true,
        toolCalling: true,
      },
      capabilityOverrides: {
        thinking: true,
        defaultReasoningEffort: 'xhigh',
        supportedReasoningEfforts: ['low', 'high', 'xhigh'],
      },
    }
    const edit = initialModelForm(saved)
    expect(edit.defaultReasoningEffort).toBe('xhigh')
    expect(edit.supportedReasoningEfforts).toBe('low, high, xhigh')
    expect(buildChatCapabilityPatch(saved, edit)).toEqual({})
    expect(buildChatCapabilityPatch(saved, { ...edit, defaultReasoningEffort: '', supportedReasoningEfforts: '' })).toEqual({
      defaultReasoningEffort: null,
      supportedReasoningEfforts: null,
    })
  })
})
