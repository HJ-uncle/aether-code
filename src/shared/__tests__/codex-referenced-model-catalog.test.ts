/** Codex file import: the referenced inventory is projected and attached only to its active gateway. */
import { expect, test } from 'vitest'
import { CODEX_MODEL_CATALOG_MAX_BYTES, readCodexModelCatalog, readCodexModelCatalogReference } from '../codex-model-catalog'
import { buildModelGatewayImportRequest, parseCodexGatewayConfig, parseModelGatewayFileText } from '../../renderer/src/core/engine/model-gateway-import'

const activeGateway = `model_provider = 'private-proxy'
[model_providers.private-proxy]
name = 'Office'
base_url = 'https://office.invalid/v1'
experimental_bearer_token = 'only-a-test-key'
[model_providers.backup]
name = 'Backup'
base_url = 'https://backup.invalid'
experimental_bearer_token = 'only-backup-test-key'`
const catalog = (models: unknown[]) => readCodexModelCatalog(JSON.stringify({ models }))
const config = (model = '') => `${model ? `model = '${model}'\n` : ''}model_catalog_json = 'catalog.json'\n${activeGateway}`

// Mirrors a 12-item catalog with a later active model, rich metadata, and a second unselected provider.
test('清单中的 12 项可选，活动项排在首位且不重复，最终只提交用户选中的 ID', () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({ slug: `sku-${i}`, display_name: `Model ${i}`, visibility: 'list', supported_in_api: true,
    base_instructions: 'must-not-cross-the-IPC', model_messages: { instructions_template: 'must-not-cross-the-IPC' }, api_key: 'must-not-cross-the-IPC' }))
  const projected = catalog([...entries, entries[7]])
  expect(projected).toHaveLength(12)
  expect(projected[7]).toEqual({ slug: 'sku-7', displayName: 'Model 7', visibility: 'list', supportedInApi: true })
  expect(JSON.stringify(projected)).not.toContain('must-not-cross-the-IPC')
  const { document, credentials } = parseCodexGatewayConfig(config('sku-7'), projected)
  expect(document.gateways).toHaveLength(1)
  const [gateway] = document.gateways
  expect(gateway.key).toBe('codex-private-proxy')
  expect(gateway.models).toEqual([entries[7], ...entries.filter(m => m.slug !== 'sku-7')].map(m => ({ modelId: m.slug, displayName: m.display_name })))
  const request = buildModelGatewayImportRequest(document, credentials, { [gateway.key]: ['sku-7', 'sku-2'] })
  expect(request.models).toEqual({ 'codex-private-proxy': ['sku-7', 'sku-2'] })
  expect(Object.keys(request.credentials)).toEqual(['codex-private-proxy'])
  expect(JSON.stringify(request.document)).not.toMatch(/must-not-cross|test-key|backup/)
})

// Codex stores the wire effort for the client-only `ultra` tier per model; only a listed, non-ultra value is meaningful.
test('multi_agent_reasoning_effort 映射为 ultraReasoningEffort，仅在它属于可选档位且不是 ultra 时保留', () => {
  const projected = catalog([
    { slug: 'gpt-6.3-astra', default_reasoning_level: 'low', multi_agent_reasoning_effort: 'xhigh',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }] },
    { slug: 'gpt-6-sol', default_reasoning_level: 'medium', multi_agent_reasoning_effort: null,
      supported_reasoning_levels: ['low', 'max', 'ultra'] },
    { slug: 'broken-target', multi_agent_reasoning_effort: 'banana', supported_reasoning_levels: ['low', 'ultra'] },
    { slug: 'self-target', multi_agent_reasoning_effort: 'ultra', supported_reasoning_levels: ['low', 'ultra'] },
  ])
  expect(projected.find(m => m.slug === 'gpt-6.3-astra')).toMatchObject({ ultraReasoningEffort: 'xhigh', supportedReasoningEfforts: ['low', 'xhigh', 'max', 'ultra'] })
  expect(projected.find(m => m.slug === 'gpt-6-sol')).not.toHaveProperty('ultraReasoningEffort')
  expect(projected.find(m => m.slug === 'broken-target')).not.toHaveProperty('ultraReasoningEffort')
  expect(projected.find(m => m.slug === 'self-target')).not.toHaveProperty('ultraReasoningEffort')

  const { document } = parseCodexGatewayConfig(config('gpt-6.3-astra'), projected)
  const astra = document.gateways[0].models.find(m => m.modelId === 'gpt-6.3-astra')
  expect(astra).toMatchObject({ capabilities: { thinking: true }, ultraReasoningEffort: 'xhigh', supportedReasoningEfforts: ['low', 'xhigh', 'max', 'ultra'] })
  expect(document.gateways[0].models.find(m => m.modelId === 'gpt-6-sol')).not.toHaveProperty('ultraReasoningEffort')
})

test('引用、模型和网关分别按活动 profile 覆盖或继承，不使用其他 profile 的清单', () => {
  const source = `\uFEFFprofile = 'office'\n${config('base-model')}\n[profiles.office]\nmodel = 'office-model'\nmodel_provider = 'backup'\nmodel_catalog_json = 'office.json'\n[profiles.unselected]\nmodel_catalog_json = 'other.json'`
  const projected = catalog([{ slug: 'office-model' }, { slug: 'extra' }])
  expect(readCodexModelCatalogReference(source)).toBe('office.json')
  const { document, credentials } = parseCodexGatewayConfig(source, projected)
  expect(document.gateways.map(g => [g.key, g.models])).toEqual([['codex-backup', [{ modelId: 'office-model' }, { modelId: 'extra' }]]])
  expect(Object.keys(credentials)).toEqual(['codex-backup'])
  const inherited = source.replace("model_catalog_json = 'office.json'", '').replace("model = 'office-model'", '')
  expect(readCodexModelCatalogReference(inherited)).toBe('catalog.json')
  expect(parseCodexGatewayConfig(inherited, projected).document.gateways[0].models[0]).toEqual({ modelId: 'base-model' })
  expect(() => readCodexModelCatalogReference(source.replace("profile = 'office'", "profile = 'missing'"))).toThrow(/活动 profile/)
})

test('有清单时 model 可省略；隐藏项仅在显式选择时显示，明确不支持 API 的项不冒充可用模型', () => {
  const projected = catalog([{ slug: 'hidden', display_name: 'Hidden', visibility: 'hide' }, { slug: 'sku' }, { slug: 'SKU' },
    { slug: 'unlisted', visibility: 'none' }, { slug: 'not-api', supported_in_api: false }, { slug: 'codex-auto-review', visibility: 'list', supported_in_api: true }])
  const modelsFor = (model?: string) => parseCodexGatewayConfig(config(model), projected).document.gateways[0].models.map(m => m.modelId)
  expect(modelsFor()).toEqual(['sku', 'SKU', 'codex-auto-review'])
  expect(modelsFor('hidden')).toEqual(['hidden', 'sku', 'SKU', 'codex-auto-review'])
  expect(modelsFor('not-api')).toEqual(['sku', 'SKU', 'codex-auto-review'])
  expect(modelsFor('explicit-outside-catalog')).toEqual(['explicit-outside-catalog', 'sku', 'SKU', 'codex-auto-review'])
  expect(() => parseCodexGatewayConfig(config('not-api'), catalog([{ slug: 'not-api', supported_in_api: false }]))).toThrow(/没有可通过此 API/)
})

test('声明清单却未读取时提示手动选择；没有声明的旧配置不从其他文件或预设推测模型', () => {
  expect(() => parseCodexGatewayConfig(config('only'))).toThrow(/选择.*模型清单/)
  const legacy = `model = 'only'\n${activeGateway}`
  expect(readCodexModelCatalogReference(legacy)).toBeUndefined()
  expect(parseCodexGatewayConfig(legacy).document.gateways[0].models).toEqual([{ modelId: 'only' }])
  expect(() => parseCodexGatewayConfig(legacy, catalog([{ slug: 'unrelated' }]))).toThrow(/没有引用/)
  expect(() => parseCodexGatewayConfig(activeGateway)).toThrow(/没有指定 model/)
  expect(() => readCodexModelCatalogReference(`model_catalog_json = []`)).toThrow(/路径无效/)
  const invalid = () => readCodexModelCatalogReference("token = 'do-not-echo-secret' extra")
  expect(invalid).toThrow(/第 1 行/)
  expect(invalid).not.toThrow(/do-not-echo/)
})

test('旧网关模型数限制继续生效；超大、空、坏清单不会产生部分预览或暴露文件内容', () => {
  expect(() => readCodexModelCatalog('{broken-secret')).toThrow(/JSON/)
  expect(() => readCodexModelCatalog('{broken-secret')).not.toThrow(/broken-secret/)
  expect(() => readCodexModelCatalog('{"data":[{"id":"other-format"}]}')).toThrow(/models 列表/)
  expect(() => catalog([])).toThrow(/为空/)
  expect(() => catalog([{ slug: 'ok' }, { slug: 'bad id', api_key: 'do-not-echo-secret' }])).toThrow(/第 2 项/)
  expect(() => catalog([{ slug: 'bad id', api_key: 'do-not-echo-secret' }])).not.toThrow(/do-not-echo/)
  expect(() => catalog([{ slug: 'broken', supported_in_api: 'false' }])).toThrow(/API 支持标记/)
  expect(() => readCodexModelCatalog('界'.repeat(Math.ceil(CODEX_MODEL_CATALOG_MAX_BYTES / 3)))).toThrow(/8 MiB/)
  const tooMany = catalog(Array.from({ length: 201 }, (_, i) => ({ slug: `sku-${i}` })))
  expect(() => parseCodexGatewayConfig(config(), tooMany)).toThrow(/最多 200/)
})

test('Aether JSON 中多个网关与分网关选择仍独立，漏选的网关不随导入写入', () => {
  const base = parseCodexGatewayConfig(config(), catalog([{ slug: 'one' }, { slug: 'two' }])).document.gateways[0]
  const doc = parseModelGatewayFileText(JSON.stringify({ kind: 'aether-model-gateways', schemaVersion: 1, gateways: [base, { ...base, key: 'other', models: [{ modelId: 'two' }] }] }))
  const request = buildModelGatewayImportRequest(doc, {}, { [base.key]: ['one'], other: [] })
  expect(request.document.gateways.map(g => g.key)).toEqual([base.key])
  expect(request.models).toEqual({ [base.key]: ['one'] })
})

test('清单中的推理档位元数据映射为 thinking 能力、完整可选档位与原始默认强度，非对话模型不写入', () => {
  const projected = catalog([
    {
      slug: 'gpt-5.5',
      display_name: 'GPT-5.5',
      supported_reasoning_levels: [{ effort: 'low', description: 'fast' }, { effort: 'xhigh', description: 'deep' }],
      default_reasoning_level: 'xhigh'
    },
    {
      slug: 'gpt-5-mini',
      supported_reasoning_levels: ['minimal', 'medium'],
      default_reasoning_level: 'minimal'
    },
    {
      slug: 'gpt-default-off',
      supported_reasoning_levels: ['none', 'low', 'high'],
      default_reasoning_level: 'none'
    },
    {
      slug: 'gpt-plain',
      supported_reasoning_levels: [{ effort: 'none' }],
      default_reasoning_level: 'none'
    },
    {
      slug: 'img-gen',
      output_modalities: ['image'],
      supported_reasoning_levels: [{ effort: 'high' }],
      default_reasoning_level: 'high'
    }
  ])
  expect(projected).toEqual([
    { slug: 'gpt-5.5', displayName: 'GPT-5.5', supportsThinking: true, defaultReasoningEffort: 'xhigh', supportedReasoningEfforts: ['low', 'xhigh'] },
    { slug: 'gpt-5-mini', supportsThinking: true, defaultReasoningEffort: 'minimal', supportedReasoningEfforts: ['minimal', 'medium'] },
    { slug: 'gpt-default-off', supportsThinking: true, defaultReasoningEffort: 'none', supportedReasoningEfforts: ['low', 'high'] },
    { slug: 'gpt-plain' },
    { slug: 'img-gen', modelKind: 'image' }
  ])
  const { document } = parseCodexGatewayConfig(config('gpt-5.5'), projected)
  expect(document.gateways[0].models).toEqual([
    { modelId: 'gpt-5.5', displayName: 'GPT-5.5', capabilities: { thinking: true }, defaultReasoningEffort: 'xhigh', supportedReasoningEfforts: ['low', 'xhigh'] },
    { modelId: 'gpt-5-mini', capabilities: { thinking: true }, defaultReasoningEffort: 'minimal', supportedReasoningEfforts: ['minimal', 'medium'] },
    { modelId: 'gpt-default-off', capabilities: { thinking: true }, defaultReasoningEffort: 'none', supportedReasoningEfforts: ['low', 'high'] },
    { modelId: 'gpt-plain' },
    { modelId: 'img-gen', modelKind: 'image' }
  ])
})
