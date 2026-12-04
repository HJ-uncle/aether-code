// Exercise the user-visible default, the connection used on the wire, and optional-tool compatibility without a provider.
import { expect, test } from '@playwright/test'
import {
  resolveDefaultImageModel,
  resolveImageDelegate
} from '../src/renderer/src/core/engine/image-delegate'
import {
  canOfferImageDelegation,
  requireImageFeature
} from '../src/renderer/src/core/engine/model-settings-request'
import { getEngineSource, publishEngineSource } from '../src/renderer/src/core/engine/source'
import type { EngineModel } from '../src/renderer/src/core/engine/models'

const row = (id: string, createdAt: number, patch: Partial<EngineModel> = {}): EngineModel => ({
  id,
  createdAt,
  updatedAt: createdAt,
  tenantId: 'owner',
  provider: 'local',
  modelId: 'image-studio',
  modelKind: 'image',
  isEnabled: true,
  apiKey: '',
  baseUrl: '',
  ...patch
})
const settings = (preferred?: string): { imageDelegates: Record<string, string> } => ({
  imageDelegates: preferred ? { remote: preferred } : {}
})
const first = row('old', 1),
  second = row('new', 2),
  chat = row('chat', 0, { modelKind: 'chat' })

test('默认出图连接：零配置、第一条、追加、调序、批量同一时间和重启都稳定', () => {
  expect(resolveDefaultImageModel(settings(), 'remote', [chat])).toBeUndefined()
  for (const catalog of [[first], [second, first, chat], [chat, first, second]]) {
    expect(resolveDefaultImageModel(settings(), 'remote', catalog)?.id).toBe('old')
    expect(resolveImageDelegate(settings(), 'remote', catalog)?.id).toBe('old')
  }
  const cohort = [
    row('x2', 8, { modelId: 'a', provider: 'b' }),
    row('x1', 8, { modelId: 'a', provider: 'a' }),
    row('x0', 8, { modelId: 'b', provider: 'a' })
  ]
  for (const catalog of [cohort, [...cohort].reverse()])
    expect(resolveImageDelegate(settings(), 'remote', catalog)?.id).toBe('x1')
})

test('手选的同名连接优先；不可用、改为对话或删除后回退，不窜到另一账户', () => {
  const pref = settings('new')
  expect(resolveImageDelegate(pref, 'remote', [chat, first, second])?.id).toBe('new')
  expect(resolveImageDelegate(pref, 'another-account', [chat, first, second])?.id).toBe('old')
  for (const replacement of [
    { ...second, isEnabled: false },
    { ...second, credentialStatus: 'unavailable' as const },
    { ...second, modelKind: 'chat' as const }
  ]) {
    expect(resolveDefaultImageModel(pref, 'remote', [replacement, first])?.id).toBe('old')
    expect(resolveImageDelegate(pref, 'remote', [replacement, first])?.id).toBe('old')
  }
  expect(resolveImageDelegate(pref, 'remote', [first])?.id).toBe('old')
})

test('列表非空但全部停用仍标一个默认，调用为空；删掉最后一个时不造默认', () => {
  const off = { ...first, isEnabled: false },
    broken = { ...second, credentialStatus: 'unavailable' as const }
  for (const [preference, expected] of [
    [undefined, 'old'],
    ['new', 'new']
  ] as const) {
    expect(resolveDefaultImageModel(settings(preference), 'remote', [chat, broken, off])?.id).toBe(
      expected
    )
    expect(
      resolveImageDelegate(settings(preference), 'remote', [chat, broken, off])
    ).toBeUndefined()
  }
  const legacy = row('legacy', 0, { modelId: 'gpt-image-legacy', modelKind: undefined })
  expect(resolveDefaultImageModel(settings(), 'remote', [legacy])?.id).toBe('legacy')
  expect(resolveImageDelegate(settings(), 'remote', [legacy])).toBeUndefined()
  expect(resolveDefaultImageModel(settings('old'), 'remote', [])).toBeUndefined()
})

test('自动出图不阻断旧引擎的纯文字回合；切源重新确认，短暂故障可恢复', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let calls = 0,
    response: { ok: boolean; code: number; data?: Record<string, boolean> } = {
      ok: false,
      code: 404
    }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      aether: {
        engine: {
          request: async () => {
            calls++
            return response
          }
        }
      }
    }
  })
  const source = (instanceId: string): number => {
    publishEngineSource({
      mode: 'embedded',
      phase: 'ready',
      baseUrl: 'http://localhost',
      instanceId
    })
    return getEngineSource()
  }
  try {
    const old = source('default-policy-old')
    expect(await Promise.all([canOfferImageDelegation(old), canOfferImageDelegation(old)])).toEqual(
      [false, false]
    )
    await expect(requireImageFeature('imageReferenceEditing', old)).rejects.toThrow(
      /不支持参考图编辑/
    )
    expect(calls).toBe(1)
    response = { ok: false, code: 503 }
    const updated = source('default-policy-new')
    expect(await canOfferImageDelegation(updated)).toBe(false)
    response = {
      ok: true,
      code: 0,
      data: { delegatedImageGeneration: true, imageReferenceEditing: true }
    }
    expect(await canOfferImageDelegation(updated)).toBe(true)
    expect(calls).toBe(3)
    await expect(canOfferImageDelegation(old)).rejects.toThrow(/引擎连接已变化/)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
    publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle' })
  }
})
