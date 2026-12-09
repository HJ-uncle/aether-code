/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function load(imports) {
  const code = ts.transpileModule(readFileSync(new URL('./config.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const exports = {}
  new vm.Script(`(function(require,exports){${code}\n})`).runInThisContext()((name) => {
    if (!(name in imports)) throw new Error(`Unexpected import: ${name}`)
    return imports[name]
  }, exports)
  return exports
}

test('config client sends the workspace sessionId and rejects stale engine responses', async () => {
  const requests = []
  const api = load({
    './client': {
      requestOrThrow: async (input) => {
        requests.push(input)
        return { workspace: { scope: 'session' } }
      }
    },
    './source': {
      getEngineSource: () => 7,
      assertEngineSource: (source) => assert.equal(source, 7)
    }
  })
  const result = await api.getEngineConfig({ sessionId: 'session-a' })
  assert.deepEqual(requests, [
    { method: 'GET', path: '/config', query: { sessionId: 'session-a' } }
  ])
  assert.deepEqual(result.workspace, { scope: 'session' })
})

test('config fields merge legacy source metadata with effective values and new field metadata', () => {
  const api = load({ './client': {}, './source': {} })
  const fields = api.collectEngineConfigFields({
    launchContract: {
      sources: {
        maxIterations: { source: 'default', locked: false },
        osmMode: { source: 'managed', locked: true }
      },
      fields: { maxIterations: { phase: 'runtime', mergePolicy: 'replace' } }
    },
    effective: { environment: { maxIterations: 12, osmMode: 'strict' } }
  })
  assert.deepEqual(fields, [
    [
      'maxIterations',
      { source: 'default', locked: false, phase: 'runtime', mergePolicy: 'replace', value: 12 }
    ],
    ['osmMode', { source: 'managed', locked: true, value: 'strict' }]
  ])
})
test('contract warnings are only raised for incompatible advertised descriptors', () => {
  const api = load({ './client': {}, './source': {} })
  assert.equal(api.engineConfigContractWarning({ contract: { id: 'aether.engine.config', version: 1, schema: 'aether://config-contract/v1' } }), undefined)
  assert.match(api.engineConfigContractWarning({ contract: { id: 'other.engine', version: 1, schema: 'other://v1' } }), /未知配置合同/)
  assert.match(api.engineConfigContractWarning({ launchContract: { configContract: { id: 'aether.engine.config', version: 2, schema: 'aether://config-contract/v2' } } }), /不支持的配置合同版本/)
  assert.equal(api.engineConfigContractWarning({ workspace: { scope: 'engine' } }), undefined)
})

test('config file client reads and saves user/project aether.json and propagates structured validation issues', async () => {
  const requests = []
  let nextResponse = {
    ok: true,
    code: 200,
    message: 'ok',
    data: {
      scope: 'user',
      file: '/tmp/aether.json',
      exists: true,
      canEdit: true,
      projectConfigMode: 'trusted',
      effective: true,
      config: { osmMode: 'balanced' },
      parseError: null,
      redactedEnvKeys: [],
      allowedKeys: ['osmMode'],
      allowedAgentKeys: ['contextWindowBudget'],
      allowedAgentsKeys: ['enabled'],
      allowedEnvKeys: ['REASONING_EFFORT'],
      diagnostics: []
    }
  }
  const api = load({
    './client': {
      request: async (input) => {
        requests.push(input)
        return nextResponse
      },
      requestOrThrow: async () => ({})
    },
    './source': {
      getEngineSource: () => 9,
      assertEngineSource: (source) => assert.equal(source, 9)
    }
  })

  const loaded = await api.getEngineConfigFile('user', { sessionId: 'sess-1' })
  assert.equal(loaded.file, '/tmp/aether.json')
  assert.deepEqual(requests[0], {
    method: 'GET',
    path: '/config/file',
    query: { scope: 'user', sessionId: 'sess-1' }
  })

  nextResponse = {
    ok: false,
    code: 400,
    message: 'env.OPENAI_API_KEY is forbidden',
    data: {
      issues: [{ path: 'env.OPENAI_API_KEY', code: 'forbidden-env-key', message: '不允许写入凭据环境变量' }]
    }
  }
  await assert.rejects(
    () => api.saveEngineConfigFile({ scope: 'user', rawText: '{"env":{"OPENAI_API_KEY":"x"}}' }),
    (err) => {
      assert.equal(err.name, 'EngineConfigFileError')
      assert.equal(err.code, 400)
      assert.deepEqual(err.issues, [{ path: 'env.OPENAI_API_KEY', code: 'forbidden-env-key', message: '不允许写入凭据环境变量' }])
      return true
    }
  )
  assert.deepEqual(requests[1], {
    method: 'PUT',
    path: '/config/file',
    body: { scope: 'user', rawText: '{"env":{"OPENAI_API_KEY":"x"}}' }
  })
})