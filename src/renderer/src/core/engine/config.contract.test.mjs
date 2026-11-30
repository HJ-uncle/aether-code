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