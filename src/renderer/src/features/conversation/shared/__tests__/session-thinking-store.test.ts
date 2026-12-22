import { beforeEach, describe, expect, test } from 'vitest'
import {
  loadModelThinkingMode,
  resolveModelThinkingMode,
  saveModelThinkingMode,
} from '../session-thinking-store'

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, String(value))
    },
  }
}

describe('model-bound thinking mode store', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    })
  })

  test('defaults unconfigured models to medium (high) and respects custom tiers', () => {
    expect(loadModelThinkingMode('qwen-4-max', 'embedded')).toBeNull()
    expect(resolveModelThinkingMode('qwen-4-max', undefined, 'embedded')).toBe('high')
    expect(resolveModelThinkingMode('qwen-4-max', ['low', 'high', 'max'], 'embedded')).toBe('high')
    expect(resolveModelThinkingMode('custom-model', ['minimal', 'medium', 'xhigh'], 'embedded')).toBe('medium')
    expect(resolveModelThinkingMode('custom-three', ['fast', 'balanced', 'deep'], 'embedded')).toBe('balanced')
  })

  test('persists thinking mode per model and isolates different models and engine sources', () => {
    saveModelThinkingMode('qwen-4-max', 'max', 'embedded')
    saveModelThinkingMode('claude-sonnet', 'off', 'embedded')
    saveModelThinkingMode('gpt-low', 'low', 'embedded')
    saveModelThinkingMode('qwen-4-max', 'low', 'remote:https://example.test')

    expect(resolveModelThinkingMode('qwen-4-max', undefined, 'embedded')).toBe('max')
    expect(resolveModelThinkingMode('claude-sonnet', undefined, 'embedded')).toBe('off')
    expect(resolveModelThinkingMode('gpt-low', undefined, 'embedded')).toBe('low')
    expect(resolveModelThinkingMode('unconfigured-model', undefined, 'embedded')).toBe('high')
    expect(resolveModelThinkingMode('qwen-4-max', undefined, 'remote:https://example.test')).toBe('low')
  })

  test('ignores invalid or retired auto modes and normalizes disable aliases to off', () => {
    saveModelThinkingMode('qwen-4-max', 'none', 'embedded')
    expect(loadModelThinkingMode('qwen-4-max', 'embedded')).toBe('off')

    saveModelThinkingMode('qwen-4-max', 'auto', 'embedded')
    expect(loadModelThinkingMode('qwen-4-max', 'embedded')).toBe('off')

    saveModelThinkingMode('legacy-auto', 'auto', 'embedded')
    expect(loadModelThinkingMode('legacy-auto', 'embedded')).toBeNull()
    expect(resolveModelThinkingMode('legacy-auto', undefined, 'embedded')).toBe('high')

    saveModelThinkingMode('qwen-4-max', 'bad tier!', 'embedded')
    expect(loadModelThinkingMode('qwen-4-max', 'embedded')).toBe('off')
  })
})
