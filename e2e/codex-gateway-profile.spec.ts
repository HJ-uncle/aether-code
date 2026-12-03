/** Codex TOML import: the active profile decides what is imported; parser errors never echo source lines. */
import { expect, test } from '@playwright/test'
import { parseCodexGatewayConfig } from '../src/renderer/src/core/engine/model-gateway-import'

const config = `\uFEFFprofile = 'office'
model = 'root-model'
model_provider = 'other'
aliases = [
  'not a gateway',
]
[profiles."office"]
model = 'gpt-6.2-sol'
model_provider = 'custom'
[model_providers.other]
name = 'Other'
base_url = 'https://other.invalid'
experimental_bearer_token = 'unused-test-value'
[model_providers."custom"]
name = 'Sub2API'
base_url = 'http://localhost:5860'
wire_api = 'responses'
experimental_bearer_token = 'test#value'
[model_providers."custom".http_headers]
X-Team = 'fixture-team'
`

test('按活动 profile 导入模型和网关，只取所选提供方的凭据和请求头', () => {
  const draft = parseCodexGatewayConfig(config)
  expect(draft.document.gateways).toEqual([{
    key: 'codex-custom', name: 'Sub2API', baseUrl: 'http://localhost:5860', apiFormat: 'openai-responses',
    auth: { type: 'bearer', requiredHeaders: ['x-team'] }, models: [{ modelId: 'gpt-6.2-sol' }]
  }])
  expect(draft.credentials).toEqual({ 'codex-custom': { apiKey: 'test#value', extraHeaders: { 'x-team': 'fixture-team' } } })
  expect(JSON.stringify(draft.document)).not.toContain('test#value')
  const partial = parseCodexGatewayConfig(config.replace("model = 'gpt-6.2-sol'", ''))
  expect(partial.document.gateways[0].models).toEqual([{ modelId: 'root-model' }])
  expect(() => parseCodexGatewayConfig(config.replace("profile = 'office'", "profile = 'missing'"))).toThrow(/活动 profile/)
})

test('配置格式错误给出位置，不将同一行凭据带进界面；缺少间接认证不误报导入成功', () => {
  const parseBroken = () => parseCodexGatewayConfig(config.replace("'test#value'", "'private-synthetic-value' extra"))
  expect(parseBroken).toThrow(/第 \d+ 行/)
  expect(parseBroken).not.toThrow(/private-synthetic-value/)
  expect(() => parseCodexGatewayConfig(config.replace("experimental_bearer_token = 'test#value'", "env_key = 'SYNTHETIC_ENV_KEY'"))).toThrow(/环境变量/)
})
