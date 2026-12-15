/** 网关导入的纯函数契约：本地严格校验、模型选择和凭据边界。不读取真实配置、不调用引擎。 */
import { expect, test, describe } from 'vitest'
import { gatewayModelKey } from '../engine/image-model-routing'
import {
  MODEL_GATEWAY_FILE_LIMIT_BYTES,
  buildModelGatewayImportRequest,
  formatModelGatewayImportError,
  parseCodexGatewayConfig,
  parseModelGatewayDocument,
  parseModelGatewayFileText,
  type ModelGatewayDocument
} from '../engine/model-gateway-import'

const fixture = (): ModelGatewayDocument => ({
  kind: 'aether-model-gateways',
  schemaVersion: 1,
  gateways: [{
    key: 'work-gateway', name: '工作网关', apiFormat: 'openai-responses', baseUrl: 'https://gateway.example.invalid/v1/',
    auth: { type: 'bearer', requiredHeaders: ['X-Team'] },
    models: [{ modelId: 'Model-A', displayName: '大小写敏感 A' }, { modelId: 'model-a' }]
  }]
})

describe('网关导入本地校验', () => {
  test('规范化 API 前缀，并只发送所选模型和对应凭据', () => {
    const body = buildModelGatewayImportRequest(fixture(), {
      'work-gateway': { apiKey: '  disposable-secret  ', extraHeaders: { 'X-Team': 'fixture-team' } }
    }, { 'work-gateway': ['Model-A'] })
    expect(body.document.gateways[0].baseUrl).toBe('https://gateway.example.invalid/v1')
    expect(body.models).toEqual({ 'work-gateway': ['Model-A'] })
    expect(body.credentials).toEqual({ 'work-gateway': { apiKey: 'disposable-secret', extraHeaders: { 'x-team': 'fixture-team' } } })
    expect(JSON.stringify(body.document)).not.toContain('disposable-secret')
  })

  test('拒绝未选模型和未声明附加头，已有网关可沿用原凭据', () => {
    expect(() => buildModelGatewayImportRequest(fixture(), {}, { 'work-gateway': [] })).toThrow('至少选择一个模型')
    expect(buildModelGatewayImportRequest(fixture(), {}, { 'work-gateway': ['Model-A'] }).credentials).toEqual({})
    expect(() => buildModelGatewayImportRequest(fixture(), {
      'work-gateway': { apiKey: 'disposable-secret', extraHeaders: { 'x-team': 'team', authorization: 'not-allowed' } }
    }, { 'work-gateway': ['Model-A'] })).toThrow('未在配置中声明')
  })

  test('Images 网关从预览追加自定义头，凭据与导入文档保持分离', () => {
    const source = fixture(), key = source.gateways[0].key
    const image = { modelId: 'studio-draw', modelKind: 'image' as const }
    const rows = (name: string) => new Map([[key, [{ name, value: 'preview-fixture-value' }]]])
    const selected = { [key]: [image.modelId] }
    const build = (document: ModelGatewayDocument, name: string, apiKey?: string) => buildModelGatewayImportRequest(
      document, { [key]: { apiKey, extraHeaders: { 'x-team': 'declared-fixture-value' } } }, selected, {}, 'embedded', new Map(), rows(name)
    )
    for (const auth of ['none', 'bearer', 'api-key'] as const) {
      const gateway = { ...source.gateways[0], apiFormat: auth === 'api-key' ? 'anthropic' as const : 'openai' as const,
        auth: { type: auth, requiredHeaders: ['X-Team'] }, models: [image] }
      const document = { ...source, gateways: [gateway] }
      const apiKey = auth === 'none' ? undefined : 'fixture-gateway-key'
      const body = build(document, 'X-Workspace', apiKey)
      expect(body.document.gateways[0].auth).toEqual({ type: auth, requiredHeaders: ['x-team', 'x-workspace'] })
      expect(body.credentials[key]).toEqual({ ...(apiKey ? { apiKey } : {}), extraHeaders: { 'x-team': 'declared-fixture-value', 'x-workspace': 'preview-fixture-value' } })
      expect(JSON.stringify(body.document)).not.toMatch(/fixture-value|fixture-gateway-key/)
      expect(() => build(document, 'x-TEAM', apiKey)).toThrow('重复')
      expect(build(document, 'Authorization', apiKey).credentials[key].extraHeaders).toMatchObject({ authorization: 'preview-fixture-value' })
      expect(() => build({ ...document, gateways: [{ ...gateway, models: [image, { modelId: 'plain-chat' }] }] }, 'X-Workspace', apiKey)).toThrow('只能为 Images API')
    }
  })

  test('选中对话模型的上下文窗口按 K 精确转为 token，未选草稿不进入请求', () => {
    const selected = { 'work-gateway': ['Model-A'] }
    const edits = new Map([
      [gatewayModelKey('work-gateway', 'Model-A'), ' 123.456 '],
      // An invalid draft belongs to an unselected model and must not block this import.
      [gatewayModelKey('work-gateway', 'model-a'), 'not-a-number'],
      [gatewayModelKey('other-gateway', 'Model-A'), '512']
    ])
    const body = buildModelGatewayImportRequest(fixture(), {}, selected, {}, 'embedded', new Map(), new Map(), edits)
    expect(body.document.gateways[0].models).toEqual([{ modelId: 'Model-A', displayName: '大小写敏感 A', contextWindow: 123456 }])
    edits.set(gatewayModelKey('work-gateway', 'Model-A'), '128')
    expect(buildModelGatewayImportRequest(fixture(), {}, selected, {}, 'embedded', new Map(), new Map(), edits)
      .document.gateways[0].models[0].contextWindow).toBe(128000)
  })

  test('上下文窗口拒绝非法值，空输入与显式清空均不提交覆盖', () => {
    const selected = { 'work-gateway': ['Model-A'] }
    const key = gatewayModelKey('work-gateway', 'Model-A')
    const build = (value: string) => buildModelGatewayImportRequest(
      fixture(), {}, selected, {}, 'embedded', new Map(), new Map(), new Map([[key, value]])
    )
    for (const value of ['', '   ']) expect(build(value).document.gateways[0].models[0]).not.toHaveProperty('contextWindow')
    for (const value of ['0', '-1', '1.2345', '1e3', '128K', 'abc', '9007199254740.992']) {
      expect(() => build(value)).toThrow('上下文窗口须为正数')
    }
  })

  test('严格字段、HTTPS、key 与大小写敏感的模型 ID 校验', () => {
    expect(parseModelGatewayDocument(fixture()).gateways[0].models.map(model => model.modelId)).toEqual(['Model-A', 'model-a'])
    expect(() => parseModelGatewayDocument({ ...fixture(), extra: true })).toThrow('不支持字段')
    expect(() => parseModelGatewayDocument({ ...fixture(), schemaVersion: 2 })).toThrow('仅支持版本 1')
    const insecure = fixture(); insecure.gateways[0].baseUrl = 'http://gateway.example.invalid/v1'
    expect(() => parseModelGatewayDocument(insecure)).toThrow('必须使用 HTTPS')
    const badKey = fixture(); badKey.gateways[0].key = 'Bad_Key'
    expect(() => parseModelGatewayDocument(badKey)).toThrow('网关标识')
    const duplicate = fixture(); duplicate.gateways[0].models[1].modelId = 'Model-A'
    expect(() => parseModelGatewayDocument(duplicate)).toThrow('重复')
  })

  test('明文内网连接必须逐项显式允许，不允许悄悄关闭该限制', () => {
    const insecure = fixture(); insecure.gateways[0].baseUrl = 'http://10.20.30.40:5860'
    expect(() => parseModelGatewayDocument(insecure)).toThrow('必须使用 HTTPS')
    const allowed = parseModelGatewayDocument({ ...insecure, gateways: [{ ...insecure.gateways[0], allowInsecureHttp: true }] })
    expect(allowed.gateways[0].allowInsecureHttp).toBe(true)
    expect(allowed.gateways[0].baseUrl).toBe('http://10.20.30.40:5860')
    expect(() => parseModelGatewayDocument({ ...insecure, gateways: [{ ...insecure.gateways[0], allowInsecureHttp: false }] })).toThrow('allowInsecureHttp')
  })

  test('确认后被引擎拒绝时区分地址、引擎和版本，不再要求重复勾选', () => {
    const priorValidation = formatModelGatewayImportError('gateways[0].baseUrl：必须使用 HTTPS；可信本机引擎接入内网网关时，请显式设置 allowInsecureHttp 并确认内网地址。', 'submitted')
    expect(priorValidation).not.toMatch(/勾选|gateways|allowInsecureHttp/u)
    expect(priorValidation).toContain('更新')
    expect(formatModelGatewayImportError('gateways.baseUrl：明文网关只允许由可信本机引擎导入；远端引擎必须使用 HTTPS。', 'submitted')).toContain('本机引擎')
    const publicAddress = formatModelGatewayImportError('gateways.baseUrl：明文连接只允许回环或私有网络地址，不能使用公网 HTTP。', 'submitted')
    expect(publicAddress).toContain('内网地址')
    expect(publicAddress).not.toMatch(/勾选|gateways/u)
  })

  test('文件里写了许可仍须本人确认；撤回、远端模式和未选网关都不会送出凭据', () => {
    const native = fixture()
    native.gateways[0].baseUrl = 'http://10.20.30.40:5860'
    const gateway = native.gateways[0].key
    const models = { [gateway]: ['Model-A'] }
    for (const preset of [undefined, false, true]) {
      native.gateways[0].allowInsecureHttp = preset
      const preview = parseModelGatewayFileText(JSON.stringify(native))
      expect(preview.gateways[0].baseUrl).toBe('http://10.20.30.40:5860')
      expect(preview.gateways[0].allowInsecureHttp).toBeUndefined()
      expect(() => buildModelGatewayImportRequest(native, {}, models, {})).toThrow('确认')
      expect(() => buildModelGatewayImportRequest(native, {}, models, { [gateway]: false })).toThrow('确认')
      expect(buildModelGatewayImportRequest(native, {}, models, { [gateway]: true }).document.gateways[0].allowInsecureHttp).toBe(true)
      expect(() => buildModelGatewayImportRequest(native, {}, models, { [gateway]: true }, 'remote')).toThrow('远端')
    }
    native.gateways.push({ ...fixture().gateways[0], key: 'secure' })
    const submitted = buildModelGatewayImportRequest(native, { [gateway]: { apiKey: 'discarded' } }, { secure: ['Model-A'] }, {}, 'remote')
    expect(submitted.document.gateways.map(item => item.key)).toEqual(['secure'])
    expect(submitted.credentials).toEqual({})
  })

  test('最终请求构造会保留用户明确允许的本机 HTTP 网关', () => {
    const insecure = fixture()
    insecure.gateways[0].baseUrl = 'http://10.20.30.40:5860'
    const body = buildModelGatewayImportRequest(insecure, {}, { 'work-gateway': ['Model-A'] }, { 'work-gateway': true })
    expect(body.document.gateways[0]).toMatchObject({
      baseUrl: 'http://10.20.30.40:5860',
      allowInsecureHttp: true
    })
  })

  test('未明确允许时仍拒绝本机 HTTP 网关', () => {
    const insecure = fixture()
    insecure.gateways[0].baseUrl = 'http://10.20.30.40:5860'
    expect(() => buildModelGatewayImportRequest(insecure, {}, { 'work-gateway': ['Model-A'] })).toThrow('确认')
  })

  test('允许声明标准鉴权与转发头，统一小写且仍拦截非法键名', () => {
    for (const name of ['Authorization', 'x-api-key', 'x-forwarded-for', 'x-aether-instance-token']) {
      const document = fixture(); document.gateways[0].auth.requiredHeaders = [name]
      expect(parseModelGatewayDocument(document).gateways[0].auth.requiredHeaders).toEqual([name.toLowerCase()])
    }
    const invalid = fixture(); invalid.gateways[0].auth.requiredHeaders = ['bad name']
    expect(() => parseModelGatewayDocument(invalid)).toThrow('请求头名称')
  })

  test('Codex config.toml 直接带出当前模型和已有凭据，不产生中转密钥文档', () => {
    const source = [
      'model = "gpt-test"',
      'model_provider = "custom_provider"',
      '[model_providers.custom_provider]',
      'name = "Codex fixture"',
      'base_url = "https://gateway.example.invalid/tenant/v1"',
      'wire_api = "responses"',
      'experimental_bearer_token = "disposable-secret"',
      'http_headers = { "X-Team" = "synthetic-team" } # comment',
      '[desktop]',
      'ignored = true',
      '[marketplaces.openai-bundled]',
      'source_type = "local"',
      '[marketplaces.openai-primary-runtime]',
      'source_type = "local"',
      '[marketplaces.mattpocock]',
      'source_type = "git"',
      '[plugins."browser@openai-bundled"]',
      'enabled = true',
    ].join('\n')
    const parsed = parseCodexGatewayConfig(source)
    expect(parsed.document.gateways[0]).toMatchObject({
      key: 'codex-custom-provider', apiFormat: 'openai-responses',
      baseUrl: 'https://gateway.example.invalid/tenant/v1',
      auth: { type: 'bearer', requiredHeaders: ['x-team'] },
      models: [{ modelId: 'gpt-test' }],
    })
    expect(JSON.stringify(parsed.document)).not.toContain('disposable-secret')
    expect(parsed.credentials).toEqual({
      'codex-custom-provider': { apiKey: 'disposable-secret', extraHeaders: { 'x-team': 'synthetic-team' } },
    })
    expect(buildModelGatewayImportRequest(parsed.document, parsed.credentials, {
      'codex-custom-provider': ['gpt-test'],
    }).credentials).toEqual(parsed.credentials)
  })

  test('Codex 配置只接受完整的当前 Responses 连接，不回显无效凭据', () => {
    const base = 'model = "gpt-test"\nmodel_provider = "custom"\n[model_providers.custom]\nname = "Codex"\nbase_url = "https://gateway.example.invalid"\nwire_api = "responses"\nexperimental_bearer_token = "secret"\n'
    const plain = parseCodexGatewayConfig(base.replace('https://', 'http://'))
    expect(plain.document.gateways[0].allowInsecureHttp).toBeUndefined()
    const models = { 'codex-custom': ['gpt-test'] }
    expect(() => buildModelGatewayImportRequest(plain.document, plain.credentials, models)).toThrow('确认')
    const confirmed = buildModelGatewayImportRequest(plain.document, plain.credentials, models, { 'codex-custom': true })
    expect(confirmed.document.gateways[0].allowInsecureHttp).toBe(true)
    expect(confirmed.credentials['codex-custom'].apiKey).toBe('secret')
    expect(() => parseCodexGatewayConfig(base.replace('wire_api = "responses"', 'wire_api = "chat"'))).toThrow('responses')
    expect(() => parseCodexGatewayConfig(base.replace('experimental_bearer_token = "secret"\n', ''))).toThrow('experimental_bearer_token')
    expect(() => parseCodexGatewayConfig(base.replace('base_url', 'missing_base_url'))).toThrow('base_url')
    expect(() => parseCodexGatewayConfig(base.replace('model = "gpt-test"\n', ''))).toThrow('model')
    expect(() => parseCodexGatewayConfig(base.replace('http_headers', 'x'))).not.toThrow('密钥')
  })

  test('文件大小在本地限制为 512 KiB', () => {
    expect(() => parseModelGatewayFileText(' '.repeat(MODEL_GATEWAY_FILE_LIMIT_BYTES + 1))).toThrow('512 KiB')
    expect(() => parseModelGatewayFileText('{broken')).toThrow('有效的 JSON')
  })

  test('网关 JSON 支持对话模型 maxOutputTokens、capabilities、默认温度、默认思考强度与 extraParams，并拒绝非法或敏感键', () => {
    const draft = parseModelGatewayFileText(JSON.stringify({
      kind: 'aether-model-gateways',
      schemaVersion: 1,
      gateways: [{
        key: 'team-gw',
        name: 'Team Gateway',
        apiFormat: 'openai-responses',
        baseUrl: 'https://gateway.example.invalid/v1',
        auth: { type: 'bearer' },
        models: [{
          modelId: 'gpt-5.2',
          maxOutputTokens: 32768,
          capabilities: { vision: true, thinking: true, toolCalling: false, streamUsage: false },
          defaultTemperature: 0.4,
          defaultReasoningEffort: 'high',
          extraParams: { top_p: 0.9 }
        }]
      }]
    }))
    const built = buildModelGatewayImportRequest(
      draft,
      { 'team-gw': { apiKey: 'test-key' } },
      { 'team-gw': ['gpt-5.2'] }
    )
    expect(built.document.gateways[0].models[0]).toEqual({
      modelId: 'gpt-5.2',
      maxOutputTokens: 32768,
      capabilities: { vision: true, thinking: true, toolCalling: false, streamUsage: false },
      defaultTemperature: 0.4,
      defaultReasoningEffort: 'high',
      extraParams: { top_p: 0.9 }
    })

    expect(() => parseModelGatewayFileText(JSON.stringify({
      kind: 'aether-model-gateways',
      schemaVersion: 1,
      gateways: [{
        key: 'team-gw',
        name: 'Team Gateway',
        apiFormat: 'openai-responses',
        baseUrl: 'https://gateway.example.invalid/v1',
        auth: { type: 'bearer' },
        models: [{ modelId: 'gpt-5.2', extraParams: { api_key: 'bad' } }]
      }]
    }))).toThrow('保留字段')

    expect(() => parseModelGatewayFileText(JSON.stringify({
      kind: 'aether-model-gateways',
      schemaVersion: 1,
      gateways: [{
        key: 'team-gw',
        name: 'Team Gateway',
        apiFormat: 'openai-responses',
        baseUrl: 'https://gateway.example.invalid/v1',
        auth: { type: 'bearer' },
        models: [{ modelId: 'gpt-image-1', modelKind: 'image', maxOutputTokens: 4096 }]
      }]
    }))).toThrow('仅对话模型')
  })
})


