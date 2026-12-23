/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function load() {
  const code = ts.transpileModule(readFileSync(new URL('../../../../../shared/git-error-state.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const exports = {}
  new vm.Script(`(function(exports){${code}\n})`).runInThisContext()(exports)
  return exports
}

const api = load()

test('classifies a removed workspace lstat failure as unavailable', () => {
  const message = "ENOENT: no such file or directory, lstat 'C:\\workspace\\removed'"
  assert.equal(api.classifyGitError(undefined, message), 'workspace-unavailable')
  assert.equal(api.gitErrorMessage('workspace-unavailable'), '工作区目录不可用：目录不存在或已被移除。')
})

test('does not confuse a missing git executable with a removed workspace', () => {
  const message = 'spawn git ENOENT'
  assert.equal(api.classifyGitError(undefined, message), 'git-not-installed')
  assert.equal(api.classifyGitError('git-not-installed', message), 'git-not-installed')
})

test('keeps ordinary non-repository failures out of the unavailable states', () => {
  assert.equal(api.classifyGitError(undefined, '当前目录不是 Git 仓库'), undefined)
  assert.equal(api.classifyGitError('git-busy', 'Resource is busy: workspace session'), undefined)
})

test('does not misclassify repository busy failures as workspace unavailable', () => {
  const leaseBusy = 'Git repository is busy: 仓库正在执行 commit'
  assert.equal(api.classifyGitError('git-busy', leaseBusy), undefined)
  assert.equal(api.classifyGitError(undefined, leaseBusy), undefined)
})

